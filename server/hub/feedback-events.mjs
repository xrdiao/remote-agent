import path from 'node:path';
import { hubDigest } from './protocol.mjs';
import { createMcpEvents, FUSION_MAIN_TERMINAL, TASK_TERMINALS } from '../integrations/ra-mcp/events.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { scheduleEventFeed } from './schedule-events.mjs';
import { mailboxEventFeed } from './agent-mailbox-events.mjs';

const subscriptionNames = new Set(['feedback.batch_ready', 'feedback.resolved', FUSION_MAIN_TERMINAL, ...TASK_TERMINALS]);
const sourceNames = new Set([...subscriptionNames, 'feedback.received']);

export function createHubFeedbackEvents({ auth, store, router, dataDir, delivery }) {
  const feeds = [mailboxEventFeed(store, router.events), scheduleEventFeed(store, router.events)];
  const records = new Map();
  const byCursor = new Map();
  let consumer, oldest = 1, trimming;
  const isWebhookEvent = event => event.type === 'task_event' && sourceNames.has(event.data?.name)
    && (!TASK_TERMINALS.includes(event.data.name) || (!event.data.run_id && !event.data.attempt_id
      && event.data.name === 'task.' + event.data.state))
    && event.source_key && event.data.hub_event_owner && event.data.project_path
    && event.data.app && Number.isSafeInteger(event.data.at);
  const scopeKey = (node, task) => JSON.stringify([node, task]);
  const remember = event => {
    const data = event.data;
    const fusion = data.name === FUSION_MAIN_TERMINAL;
    const source = fusion ? 'fusion' : TASK_TERMINALS.includes(data.name) ? 'mcp' : 'feedback';
    const task = { owner: data.hub_event_owner, reporter: data.hub_event_owner, source,
      taskId: data.task_id, name: data.name, state: data.state, occurrence: fusion ? data.attempt_id : source === 'mcp' ? data.state : data.name,
      summary: data.summary, app: data.app, project: data.project_path, at: data.at, sourceKey: event.source_key,
      computerId: event.computer_id, cursor: event.event_seq, ...(fusion && { runId: data.run_id, attemptId: data.attempt_id }) };
    const key = scopeKey(task.computerId, task.taskId);
    const entries = records.get(key) ?? new Map();
    records.set(key, entries);
    const occurrenceKey = fusion ? JSON.stringify([task.name, task.attemptId]) : task.name;
    const previous = entries.get(occurrenceKey);
    if (previous && previous.cursor >= task.cursor) return previous;
    if (previous) byCursor.delete(previous.cursor);
    entries.set(occurrenceKey, task);
    byCursor.set(task.cursor, { task, key, occurrenceKey });
    return task;
  };
  const deliverable = task => subscriptionNames.has(task.name)
    && (task.name !== 'feedback.batch_ready' || !records.get(scopeKey(task.computerId, task.taskId))?.has('feedback.resolved'));
  const trim = () => trimming ??= Promise.resolve().then(async () => {
    oldest = await router.events.oldest;
    for (const [cursor, { key, occurrenceKey }] of byCursor) {
      if (cursor >= oldest) break;
      byCursor.delete(cursor);
      const entries = records.get(key);
      entries.delete(occurrenceKey);
      if (!entries.size) records.delete(key);
    }
  }).finally(() => { trimming = undefined; });
  const loaded = (async () => {
    let cursor = 0;
    while (true) {
      const page = await router.events.replay(cursor, isWebhookEvent, 128);
      for (const event of page.events) remember(event);
      if (page.events.length < 128 || cursor === page.cursor) return;
      cursor = page.cursor;
    }
  })();
  const unsubscribe = router.events.subscribe(event => {
    const feed = feeds.find(item => item.accepts(event));
    if (feed) {
      try { consumer?.publish(feed.project(event)); }
      catch { console.warn('[ra-events] Hub event projection unavailable'); }
      return;
    }
    if (!isWebhookEvent(event)) return;
    void loaded.then(trim).then(() => {
      if (event.event_seq < oldest) return;
      const task = remember(event);
      if (deliverable(task)) consumer?.publish(task);
    }).catch(() => console.warn('[ra-events] Hub event projection unavailable'));
  });

  return createMcpEvents({
    auth, delivery, file: path.join(dataDir, 'feedback-webhooks.json'), taskScopes: () => [], fusionRuns: () => [],
    taskEventPort: {
      async pendingEvents(only) {
        await loaded;
        await trim();
        const filters = only?.filters;
        const source = filters?.task_id
          ? records.get(scopeKey(filters.target, filters.task_id))?.values() ?? []
          : (function* () { for (const { task } of byCursor.values()) yield task; })();
        const result = [];
        for (const task of source) {
          if (!deliverable(task) || only && (task.name !== only.name || task.owner !== only.owner.device
              || task.computerId !== filters.target || filters.project_path && task.project !== filters.project_path
              || filters.run_id && task.runId !== filters.run_id || filters.attempt_id && task.attemptId !== filters.attempt_id)) continue;
          result.push(task);
        }
        return result;
      },
      async resolveTaskScopes(owner, id, node) {
        await loaded;
        await trim();
        const found = [...(records.get(scopeKey(node, id))?.values() ?? [])].filter(task => task.owner === owner);
        if (found.length) return found;
        // The reporter can subscribe before the Relay's signed event batch arrives.
        const computer = store.computer(node);
        if (!computer?.root) return [];
        const routes = await store.routeReceipt(owner, 'feedback', id, undefined);
        if (!routes.some(route => route.computer_id === node && !route.ticket_required)) return [];
        return [{ owner, reporter: owner, source: 'feedback', name: 'feedback.received', app: 'codex',
          taskId: id, project: computer.root, sourceKey: hubDigest(computer.public), computerId: node }];
      },
    },
    eventFeed: {
      names: subscriptionNames,
      extra: new Map(feeds.map(feed => [feed.definition.name,feed])),
      async authorizeTask(access, { target, task_id }, options) {
        await loaded;
        await trim();
        const owner = access.device.id;
        const node = store.computer(target);
        if (!node?.public) return false;
        // Retained signed records work offline. A live read covers the interval before first ingestion.
        const retained = records.get(scopeKey(target, task_id));
        if ([...(retained?.values() ?? [])].some(task => task.source === 'mcp'
          && task.owner === owner && task.sourceKey === hubDigest(node.public))) return true;
        const result = toolPayload(await router.dispatch(access, 'ra_read', {
          action: 'get_task', target, params: { task_id },
        }, options));
        return result?.task_id === task_id && Boolean(result.app && result.state);
      },
      async authorizeFusionWork(access, filters, options) {
        await loaded;
        await trim();
        const target = filters.target, owner = access.device.id;
        const retained = records.get(scopeKey(target, filters.task_id));
        if ([...(retained?.values() ?? [])].some(task => task.name === FUSION_MAIN_TERMINAL
          && task.owner === owner && task.runId === filters.run_id
          && (!filters.attempt_id || task.attemptId === filters.attempt_id)
          && (!filters.project_path || task.project === filters.project_path)
          && store.computer(target)?.public && hubDigest(store.computer(target).public) === task.sourceKey)) return true;
        const result = toolPayload(await router.dispatch(access, 'ra_read', { action: 'fusion_status', target,
          params: { run_id: filters.run_id, work_id: filters.task_id,
            ...(filters.project_path && { project_path: filters.project_path }) } }, options));
        if (result?.run_id === filters.run_id && result.works?.some(work => work.id === filters.task_id)) return true;
        return { data: { stage: 'fusion_work_lookup',
          reason: ['target_offline', 'device_disconnected', 'device_busy'].includes(result?.error)
            ? 'target_unavailable' : 'work_not_confirmed',
          next_call: { name: 'ra_read', arguments: { action: 'fusion_status', target,
            params: { run_id: filters.run_id, work_id: filters.task_id } } },
        } };
      },
      checkedProject: ({ project, projectScope }) => project && (!projectScope || project === projectScope) ? project : null,
      allowedTarget(owner, node, name, sourceKey) {
        const actor = store.principal(owner.device);
        const required = name === 'feedback.batch_ready' ? 'control' : 'read';
        return !!actor && (required === 'read' || auth.canDispatch(owner) === true)
          && !router.nodeAccess(actor, store.computer(node), required, { historical: true, sourceKey });
      },
      subscribe(listener) {
        consumer = listener;
        return unsubscribe;
      },
    },
  });
}
