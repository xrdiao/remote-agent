import { taskCatalogAgentIds as apps } from '../../agents/definitions.mjs';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { DATA_DIR, computerId } from '../../../lib/auth.mjs';
import { localFilePath, samePath } from '../../../lib/platform.mjs';
import { subscribeTaskEvents } from '../../core/driver.mjs';
import { allFusionRuns } from '../../fusion/state.mjs';
import { fusionOutboxEvent, recordFusionOutboundDelivery } from '../../fusion/task-events.mjs';
import { hasControl, hasRead } from './compact.mjs';
import { projectRoot, projectScope, taskEventId as eventIdFor } from '../../core/mcp.mjs';
import { callbackDelivery } from './action-guidance.mjs';
import { CallbackError, callbackUrl, createWebhookDelivery, webhookSecret } from './webhook.mjs';
import { WORK_WAKEUP, WAKEUP_RECEIPT } from './work-wakeup.mjs';

export const TASK_TERMINALS = ['task.completed', 'task.failed', 'task.cancelled'];
export const FUSION_MAIN_TERMINAL = 'fusion.main_terminal';

const events = {
  [FUSION_MAIN_TERMINAL]: 'A Fusion main agent reaches a confirmed native terminal state. Select the work by task_id and run_id, optionally restricting it to one attempt_id.',
  'task.integration_finished': 'An isolated task completed its Git integration or received a final integration failure.',
  'task.completed': 'A tracked RD task has a confirmed completion.',
  'task.failed': 'A tracked RD task has a confirmed failure.',
  'task.cancelled': 'A tracked RD task has a confirmed native interruption.',
  'task.question_required': 'A tracked RD task is waiting on a verified native user question.',
  'task.approval_required': 'A tracked RD task is waiting on a verified native approval request.',
  'task.blocked': 'A tracked RD task cannot proceed because of capacity or a confirmed prerequisite.',
  'feedback.resolved': 'A submitted RD feedback report has a maintainer outcome. Select it by feedback_id in task_id.',
  'feedback.batch_ready': 'A batch is ready by count, age or an authorized early flush. Load it with rd_control feedback_batch and report outcomes for the original feedback IDs.',
};
const string = { type: 'string' };
const inputSchema = { type: 'object', additionalProperties: false, required: ['target'],
  anyOf: [{ required: ['project_path'] }, { required: ['task_id'] }],
  properties: {
    target: { ...string, description: 'Computer ID returned by rd_read list_devices.' },
    project_path: { ...string, description: 'Absolute path within an authorized local checkout. Linked worktrees are separate projects.' },
    project_match: { ...string, enum: ['workspace', 'directory'], default: 'workspace' },
    replay: { ...string, enum: ['retained', 'from_now'], default: 'retained' },
    app: { ...string, enum: apps },
    task_id: { ...string, description: 'An owned RD MCP or Fusion task ID.' },
  } };
const payloadSchema = { type: 'object', additionalProperties: false,
  required: ['computer_id', 'source', 'app', 'task_id', 'state'],
  properties: { computer_id: string, source: { ...string, enum: ['mcp', 'fusion', 'feedback'] }, app: { ...string, enum: apps },
    task_id: string, thread_id: string, state: string, run_id: string, work_id: string, attempt_id: string, feedback_id: string, batch_id: string, summary: string } };
const definitions = Object.entries(events).map(([name, description]) =>
  ({ name, description, delivery: ['webhook', 'pull'], inputSchema: name === FUSION_MAIN_TERMINAL
    ? { type: 'object', additionalProperties: false, required: ['target', 'task_id', 'run_id'],
      properties: { target: inputSchema.properties.target, project_path: inputSchema.properties.project_path,
        replay: inputSchema.properties.replay, task_id: { ...string, description: 'Fusion work ID.' },
        run_id: string, attempt_id: string } } : inputSchema, payloadSchema }));
definitions.push({
  name: WORK_WAKEUP, description: 'A local RD operator requests a Work scheduling review. This event has no task status.',
  delivery: ['webhook', 'pull'],
  inputSchema: { type: 'object', additionalProperties: false, required: ['target', 'project_path'],
    properties: { target: inputSchema.properties.target, project_path: inputSchema.properties.project_path } },
  payloadSchema: { type: 'object', additionalProperties: false, required: ['computer_id', 'source', 'project_path', 'request_id'],
    properties: { computer_id: string, source: { ...string, enum: ['manual'] }, project_path: string, request_id: string } },
});
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const validFields = (value, fields) => object(value) && Object.keys(value).every(key => fields.includes(key));
const ref = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const invalid = () => { throw new McpError(-32602, 'Invalid event parameters'); };
const forbidden = data => { throw new McpError(-32024, 'Event access denied', data); };
const quota = () => { throw new McpError(-32025, 'Event subscription limit reached'); };
const backoff = [1000, 5000, 30000, 120000];
const ttlMax = 7 * 86400000;
const pullWaitMax = 25000;
const proofWindow = 5 * 60000;

function filtersFor(args, name) {
  const fusionMain = name === FUSION_MAIN_TERMINAL;
  const fields = fusionMain ? ['target', 'project_path', 'replay', 'task_id', 'run_id', 'attempt_id']
    : ['target', 'project_path', 'project_match', 'replay', 'app', 'task_id'];
  if (!validFields(args, fields) || !ref(args.target, 80)
      || args.app !== undefined && !apps.includes(args.app)
      || args.task_id !== undefined && !ref(args.task_id, 128)
      || args.project_path !== undefined && (!ref(args.project_path, 1024) || !path.isAbsolute(localFilePath(args.project_path)))
      || args.project_match !== undefined && (!args.project_path || !['workspace', 'directory'].includes(args.project_match))
      || args.replay !== undefined && !['retained', 'from_now'].includes(args.replay)
      || args.project_path === undefined && args.task_id === undefined) invalid();
  if (fusionMain && (!args.task_id || !ref(args.run_id, 100)
      || args.attempt_id !== undefined && !ref(args.attempt_id, 100))) invalid();
  if (name === WORK_WAKEUP && (!args.project_path || args.app !== undefined || args.task_id !== undefined
      || args.project_match !== undefined || args.replay !== undefined)) invalid();
  return { target: args.target, ...(args.project_path === undefined ? {} : { project_path: path.normalize(localFilePath(args.project_path)) }),
    ...(args.app === undefined ? {} : { app: args.app }), ...(args.task_id === undefined ? {} : { task_id: args.task_id }),
    ...(fusionMain && { run_id: args.run_id, ...(args.attempt_id !== undefined && { attempt_id: args.attempt_id }) }),
    ...(args.project_match === 'directory' && { project_match: 'directory' }),
    ...(args.replay === 'from_now' && { replay: 'from_now' }) };
}

function ownedTaskScopes(device, taskId, identity) {
  if (identity && identity.source !== 'fusion') return [];
  return allFusionRuns().filter(run => run.deviceId === device && (!identity || run.id === identity.runId)).flatMap(run =>
    run.tasks.filter(task => task.id === taskId && task.executor !== 'main').flatMap(task => {
      const work = run.works.find(work => work.id === task.workId);
      if (!work || work.project.host) return [];
      if (identity) {
        const attempt = run.attempts.find(row => row.id === identity.attemptId
          && row.kind === 'task' && row.taskId === taskId && row.workId === work.id);
        if (!attempt) return [];
        const binding = run.bindings.find(row => row.id === attempt.bindingId);
        if (binding && (binding.remote || binding.host || binding.project.id !== work.project.id || binding.app !== attempt.app)) return [];
        return [{ owner: device, source: 'fusion', app: attempt.app, project: work.project.root,
          taskId, threadId: binding?.threadId, runId: run.id, attemptId: attempt.id,
          nativeMessageId: attempt.native?.messageId, nativeTurnId: attempt.native?.turnId }];
      }
      const app = run.assignments.findLast(assignment => assignment.taskId === task.id)?.app;
      return [{ project: work.project.root, app }];
    }));
}

function checkLocalProject({ project, projectScope: storedScope, filters }) {
  try {
    const current = filters?.project_match === 'directory' ? projectRoot(project) : projectScope(project);
    return !storedScope || current === storedScope ? current : null;
  } catch { return null; }
}

function subscriptionScope(row, requested = row.requestedProject) {
  const mode = Number.isFinite(row.replayAfter) ? 'from_now' : 'retained';
  return {
    ...(row.project && { scope: { project: row.project, match: row.filters.project_match ?? 'workspace',
      ...(requested && requested !== row.project && { requested_project: requested }) } }),
    replay: { mode, ...(mode === 'from_now' && { from_at: new Date(row.replayAfter).toISOString() }) },
  };
}
const inReplay = (row, task) => !Number.isFinite(row.replayAfter)
  || (Number.isFinite(task.at) && task.at >= row.replayAfter);
const isPull = row => row?.mode === 'pull';
const pullPending = 'pull_pending';
const allTaskEvents = 'task.*';
const matchesEvent = (row, name) => row.name === name || row.name === allTaskEvents && name.startsWith('task.') && Object.hasOwn(events, name);
const heldLimit = 128, overflowLimit = 1024;
const capabilities = Object.freeze({ webhook: true, pull: true, ack: true, run_now: false, platform_wake: 'not_observable' });

export function createMcpEvents({ auth, delivery = createWebhookDelivery(), targetId = computerId,
  file = path.join(DATA_DIR, 'ra-mcp-events.json'), taskScopes = ownedTaskScopes, retry = backoff,
  pendingEvents = () => [], recordOutbound = () => { throw Error('kernel_unavailable'); },
  taskEventPort, continuations = taskEventPort?.continuations || (() => []), fusionRuns = allFusionRuns, eventFeed } = {}) {
  const extraEvent = name => eventFeed?.extra?.get(name);
  const definitionsForFeed = definitions.filter(row => eventFeed ? eventFeed.names.has(row.name) : !['feedback.batch_ready', FUSION_MAIN_TERMINAL].includes(row.name))
    .map(row => eventFeed ? { ...row, delivery: ['webhook'],
      ...(TASK_TERMINALS.includes(row.name) && { inputSchema: {
        type: 'object', additionalProperties: false, required: ['target','task_id'],
        properties: { target: inputSchema.properties.target, task_id: inputSchema.properties.task_id,
          replay: inputSchema.properties.replay },
      } }),
    } : row).concat([...(eventFeed?.extra?.values() ?? [])].map(event => event.definition));
  const checkedProject = eventFeed?.checkedProject ?? checkLocalProject;
  const allowedTarget = (owner, filters, name, sourceKey) => eventFeed
    ? eventFeed.allowedTarget(owner, filters.target, name, sourceKey ?? filters.source_key) : filters.target === targetId();
  const reporterMatches = (owner, task) => task.source !== 'feedback'
    || task.reporter === (eventFeed ? owner.device : owner.client);
  const subscriptions = new Map();
  const wakeups = new Map();
  let stored;
  try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw Error('Invalid MCP event store'); }
  if (stored && !Array.isArray(stored)) throw Error('Invalid MCP event store');
  for (const row of stored || []) {
    if (row.kind === WAKEUP_RECEIPT) wakeups.set(row.request_id, row);
    else if (row.expiresAt > Date.now()) {
      for (const item of row.queue) if (item.desktop) {
        item.outbound = true;
        delete item.desktop;
      }
      subscriptions.set(row.id, row);
    }
  }
  for (const record of wakeups.values())
    if (!subscriptions.has(record.subscription_id)) endRemovedWakeup(record);
  const verifications = new Map(), verifyRates = new Map(), requests = new Map(), active = new Map();
  const pendingOutbound = new Map();
  const pullWaiters = new Map();
  let timer, closed = false;
  const recordDelivery = async (owner, event, subscriptionId, outcome) => {
    if (event.data.source === 'fusion') {
      const run = fusionRuns().find(row => row.id === event.data.run_id && row.deviceId === owner);
      return recordFusionOutboundDelivery(run, event, subscriptionId, outcome);
    }
    return (taskEventPort?.recordOutbound || recordOutbound)(owner, event.data.task_id, event, subscriptionId, outcome);
  };
  function assignCursor(row) {
    row.cursorAt = (row.cursorAt || 0) + 1;
    return String(row.cursorAt);
  }
  function retain(row, event, task, reason, extra = {}) {
    if (isPull(row) && row.held?.length >= heldLimit && row.overflow?.length >= overflowLimit) {
      row.retentionExhausted = { at: Date.now(), reason };
      return null;
    }
    const cursor = assignCursor(row);
    const entry = { event, project: task.project || '', reason, cursor, at: Date.now(),
      attempt: extra.attempt || 0, continuation: task.continuation || extra.continuation || null,
      nativeRefs: task.nativeRefs || null,
      ...(isPull(row) && task.deliveries && { outbound: true }),
      ...(task.verification ? { verification: task.verification, handledAt: task.handledAt } : {}),
      ...(Number.isInteger(extra.httpStatus) ? { httpStatus: extra.httpStatus } : {}),
      ...(extra.errorReason ? { errorReason: String(extra.errorReason).slice(0, 80) } : {}),
      ...(extra.settlement ? { settlement: extra.settlement } : {}) };
    row.held ||= [];
    const index = row.held.findIndex(item => item.event.eventId === event.eventId);
    let stored = 'held';
    if (index >= 0) row.held[index] = entry;
    else if (row.held.length < heldLimit) row.held.push(entry);
    else {
      row.overflow ||= [];
      if (row.overflow.length >= overflowLimit) {
        row.retentionExhausted = { at: Date.now(), reason };
        return null;
      }
      row.overflow.push(isPull(row) ? entry : { eventId: event.eventId, name: event.name, task_id: event.data.task_id,
        project: entry.project, thread_id: event.data.thread_id || '', reason, cursor, at: entry.at,
        continuation: entry.continuation });
      stored = 'overflow';
    }
    let oldSeen = null, pushed = false;
    if (!row.seen.includes(event.eventId)) {
      row.seen.push(event.eventId);
      pushed = true;
      if (row.seen.length > 1024) oldSeen = row.seen.shift();
    }
    return { oldSeen, pushed, stored };
  }
  function undoRetention(row, { stored, pushed, oldSeen }) {
    row[stored].pop();
    if (pushed) row.seen.pop();
    if (oldSeen) row.seen.unshift(oldSeen);
    if (isPull(row)) row.cursorAt--;
  }
  const persist = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify([...subscriptions.values(), ...wakeups.values()]), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally { fs.rmSync(tmp, { force: true }); }
  };
  const allowed = owner => {
    try { return auth.canSubscribe(owner) === true; } catch { return false; }
  };
  const fits = (subscription, task, scope) => !!scope && subscription.owner.device === task.owner
    && reporterMatches(subscription.owner, task)
    && (!eventFeed || task.computerId === subscription.filters.target
      && allowedTarget(subscription.owner, subscription.filters, subscription.name, task.sourceKey))
    && (!subscription.project || samePath(checkedProject(subscription),
      subscription.filters.project_match === 'directory' ? task.project : scope))
    && (!subscription.filters.app || subscription.filters.app === task.app)
    && (!subscription.filters.task_id || subscription.filters.task_id === (task.taskId ?? task.task_id))
    && (!subscription.filters.run_id || subscription.filters.run_id === task.runId)
    && (!subscription.filters.attempt_id || subscription.filters.attempt_id === task.attemptId);
  const sameTask = (row, task) => row.source === task.source && row.app === task.app && row.project === task.project
    && (!task.threadId || row.threadId === task.threadId);
  const rustTask = task => taskEventPort && ['mcp', 'pwa', 'feedback'].includes(task.source);
  const originalTask = task => eventFeed || rustTask(task) && task.deliveries ? task
    : taskScopes(task.owner, task.taskId, task).find(row => sameTask(row, task));
  const live = row => !closed && subscriptions.get(row.id) === row && row.expiresAt > Date.now()
    && allowed(row.owner) && allowedTarget(row.owner, row.filters, row.name);
  function wakePulls(row) {
    for (const finish of pullWaiters.get(row) || []) finish();
  }
  function waitForPullChange(row, timeout, signal) {
    return new Promise(resolve => {
      if (signal?.aborted) return resolve();
      const waiters = pullWaiters.get(row) ?? new Set();
      const finish = () => {
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', finish);
        waiters.delete(finish);
        if (!waiters.size) pullWaiters.delete(row);
        resolve();
      };
      const timeoutId = setTimeout(finish, timeout);
      waiters.add(finish);
      pullWaiters.set(row, waiters);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }
  function endRemovedWakeup(record) {
    if (record?.state === 'queued' || record?.state === 'sending') {
      record.state = record.state === 'queued' ? 'cancelled' : 'unconfirmed';
      record.finished_at = new Date().toISOString();
      record.reason = 'subscription_unavailable';
    }
  }
  function remove(id) {
    const row = subscriptions.get(id);
    active.get(id)?.abort();
    if (row?.name === WORK_WAKEUP) {
      const pending = isPull(row) ? [...(row.held || []), ...(row.overflow || [])] : row.queue;
      for (const item of pending) endRemovedWakeup(wakeups.get(item.event.data.request_id));
    }
    const removed = subscriptions.delete(id);
    if (removed) wakePulls(row);
    return removed;
  }
  function manualWakeup(params, uid) {
    if (!params || !['wake', 'status'].includes(params.action)
        || !validFields(params, params.action === 'wake' ? ['action', 'request_id', 'subscription_id', 'project_path'] : ['action', 'request_id'])
        || typeof params.request_id !== 'string' || !/^[A-Za-z0-9_.:-]{4,128}$/.test(params.request_id))
      return { error: 'invalid_work_wakeup_parameters' };
    const prior = wakeups.get(params.request_id);
    if (params.action === 'status') {
      if (!prior) return { error: 'work_wakeup_not_found' };
      const subscription = subscriptions.get(prior.subscription_id);
      if (prior.state === 'queued' && subscription && isPull(subscription) && !live(subscription)) {
        endRemovedWakeup(prior);
        persist();
      }
      return { ...prior };
    }
    if (!ref(params.subscription_id, 80) || !ref(params.project_path, 1024))
      return { error: 'invalid_work_wakeup_parameters' };
    const project = checkedProject({ project: params.project_path });
    if (!project) return { error: 'work_wakeup_project_unavailable' };
    if (prior) return prior.project === project && prior.subscription_id === params.subscription_id
      ? { ...prior } : { error: 'work_wakeup_request_id_conflict' };
    const row = subscriptions.get(params.subscription_id);
    if (!row || row.name !== WORK_WAKEUP || !live(row) || checkedProject(row) !== project)
      return { error: 'work_wakeup_subscription_unavailable' };
    if (!isPull(row) && row.queue.length >= 64) return { error: 'work_wakeup_queue_full' };
    const request_id = params.request_id, computer_id = row.filters.target;
    const event_id = 'evt_' + hash([WORK_WAKEUP, computer_id, request_id]);
    const requested_at = new Date().toISOString();
    const record = { kind: WAKEUP_RECEIPT, name: WORK_WAKEUP, request_id, event_id, subscription_id: row.id,
      computer_id, project, requested_at, actor: { type: 'local_operator', uid }, state: 'queued',
      platform_wake: 'not_observable' };
    const event = { name: WORK_WAKEUP, eventId: event_id, timestamp: requested_at, cursor: null,
      data: { computer_id, source: 'manual', project_path: project, request_id } };
    const pull = isPull(row);
    const retained = pull ? retain(row, event, { project }, pullPending) : null;
    if (pull && !retained) {
      persist();
      return { error: 'work_wakeup_queue_full' };
    }
    if (!pull) row.queue.push({ event, project, nextAt: Date.now() });
    wakeups.set(request_id, record);
    try { persist(); } catch (error) {
      wakeups.delete(request_id);
      if (pull) undoRetention(row, retained);
      else row.queue.pop();
      throw error;
    }
    if (retained) wakePulls(row);
    schedule();
    return { ...record };
  }
  function prune() {
    let changed = false;
    for (const row of subscriptions.values()) {
      if (!live(row)) changed = remove(row.id) || changed;
      else if (row.oldSecret && row.rotateUntil <= Date.now()) {
        delete row.oldSecret;
        delete row.rotateUntil;
        changed = true;
      }
    }
    if (changed) persist();
  }
  function schedule() {
    clearTimeout(timer);
    if (closed || active.size >= 4) return;
    let nextAt = Infinity;
    for (const row of subscriptions.values()) if (!isPull(row) && row.queue.length && !active.has(row.id))
      nextAt = Math.min(nextAt, row.queue[0].nextAt);
    if (Number.isFinite(nextAt)) {
      timer = setTimeout(pump, Math.max(0, nextAt - Date.now()));
      timer.unref?.();
    }
  }
  function pump() {
    try {
      prune();
      for (const row of subscriptions.values()) {
        if (active.size >= 4) break;
        const item = row.queue[0];
        if (isPull(row) || !item || item.nextAt > Date.now() || active.has(row.id)) continue;
        const controller = new AbortController();
        active.set(row.id, controller);
        void deliver(row, item, controller.signal).catch(() => {
          console.warn('[ra-events] delivery settlement failed');
        }).finally(() => { active.delete(row.id); schedule(); });
      }
      schedule();
    } catch { console.warn('[ra-events] delivery state unavailable'); }
  }
  async function deliver(row, item, signal) {
    if (row.name === WORK_WAKEUP) return deliverWakeup(row, item, signal);
    const extra = extraEvent(row.name);
    const { computer_id, source, app, task_id, thread_id, run_id, attempt_id } = item.event.data;
    const task = { owner: row.owner.device, source, app, taskId: task_id, threadId: thread_id,
      runId: run_id, attemptId: attempt_id, project: item.project };
    const persistedOriginal = rustTask(task) || eventFeed && row.name === FUSION_MAIN_TERMINAL;
    const queuedOriginal = eventFeed && item.sourceKey && { ...task, sourceKey: item.sourceKey,
      computerId: computer_id, reporter: task.owner };
    const originalEvent = queuedOriginal || (persistedOriginal
      ? (await taskEventPort.resolveTaskScopes(task.owner, task.taskId, computer_id))
        .find(value => sameTask(value, task) && (!eventFeed || value.name === item.event.name)
          && (row.name !== FUSION_MAIN_TERMINAL || value.runId === task.runId && value.attemptId === task.attemptId))
      : undefined);
    const authorized = () => {
      if (!live(row) || computer_id !== row.filters.target) return false;
      if (extra) return extra.matches(row.filters, item.event.data) && item.sourceKey === row.filters.source_key;
      const original = persistedOriginal ? originalEvent : originalTask(task);
      const scope = original && checkedProject(original);
      return (!item.projectScope || item.projectScope === scope)
        && fits(row, eventFeed ? original : task.source === 'feedback' ? { ...task, ...original } : task, scope);
    };
    let status, failure, transient;
    if (!item.settlement) {
      try {
        if (authorized()) {
          const result = await delivery.send(row, item.event, signal, authorized, item.egressRoute);
          status = result.status;
          if (!item.egressRoute && result.routeRef) item.egressRoute = result.routeRef;
          transient = [408, 425, 429].includes(status) || status >= 500;
        }
      } catch (error) {
        failure = error;
        transient = error instanceof CallbackError && error.transient;
      }
    }
    const stillSubscribed = subscriptions.get(row.id) === row && !closed;
    const accepted = status >= 200 && status < 300;
    const settle = () => {
      item.settlement ||= { state: accepted ? 'accepted' : failure?.unknown ? 'unconfirmed' : 'failed',
        ...(Number.isInteger(status) ? { httpStatus: status } : {}), at: Date.now() };
    };
    if (item.outbound && (item.settlement || status !== undefined || failure)) {
      if (stillSubscribed && !item.settlement && transient && item.attempt < retry.length) {
        item.nextAt = Date.now() + retry[item.attempt++];
        persist();
        return;
      }
      settle();
      try {
        if (stillSubscribed) persist();
        await recordDelivery(row.owner.device, item.event, row.id, item.settlement);
      } catch (error) {
        item.nextAt = Date.now() + backoff.at(-1);
        throw error;
      }
    }
    if (closed || subscriptions.get(row.id) !== row) return;
    let retained;
    if (status === 410 || item.settlement?.httpStatus === 410 || !live(row)) remove(row.id);
    else if (!item.settlement && transient && item.attempt < retry.length) item.nextAt = Date.now() + retry[item.attempt++];
    else if (accepted || item.settlement?.state === 'accepted') {
      row.acceptedEvidence ||= [];
      row.acceptedEvidence.push({ event: item.event, project: item.project, nativeRefs: item.nativeRefs,
        ...(item.verification ? { verification: item.verification, handledAt: item.handledAt } : {}) });
      if (row.acceptedEvidence.length > 1024) row.acceptedEvidence.shift();
      row.accepted ||= [];
      if (!row.accepted.includes(item.event.eventId)) row.accepted.push(item.event.eventId);
      if (row.accepted.length > 1024) row.accepted.shift();
      row.queue.shift();
    } else {
      const reason = item.settlement?.state === 'unconfirmed' ? 'unconfirmed'
        : transient ? 'retry_exhausted' : failure ? 'disconnected' : 'delivery_failed';
      retained = retain(row, item.event, { project: item.project, continuation: item.continuation, nativeRefs: item.nativeRefs,
        verification: item.verification, handledAt: item.handledAt }, reason, {
        attempt: item.attempt, httpStatus: status ?? item.settlement?.httpStatus, errorReason: failure?.reason,
        settlement: item.settlement });
      if (retained) row.queue.shift();
      else item.nextAt = Date.now() + backoff.at(-1);
    }
    persist();
    if (retained) wakePulls(row);
    flushOutbound();
  }

  async function deliverWakeup(row, item, signal) {
    const data = item.event.data;
    const record = wakeups.get(data.request_id);
    const authorized = () => live(row) && checkedProject(row) === record?.project
      && record?.project === data.project_path && item.event.name === WORK_WAKEUP
      && record?.event_id === item.event.eventId && record?.subscription_id === row.id
      && row.filters.target === data.computer_id;
    if (record?.state === 'queued' && authorized()) {
      record.state = 'sending';
      record.attempted_at = new Date().toISOString();
      try { persist(); }
      catch (error) {
        record.state = 'queued';
        delete record.attempted_at;
        item.nextAt = Date.now() + backoff.at(-1);
        throw error;
      }
      let status, failure;
      try { status = (await delivery.send(row, item.event, signal, authorized)).status; }
      catch (error) { failure = error; }
      if (closed) return;
      record.state = status >= 200 && status < 300 ? 'accepted'
        : !live(row) || failure?.unknown || status === 408 || status >= 500 ? 'unconfirmed' : 'failed';
      record.finished_at = new Date().toISOString();
      if (Number.isInteger(status)) record.http_status = status;
      record.reason = record.state === 'accepted' ? 'http_accepted'
        : failure instanceof CallbackError ? failure.reason : status ? 'http_rejected' : 'delivery_disconnected';
      if (status === 410) remove(row.id);
    } else if (record?.state === 'sending' || record?.state === 'queued') {
      record.state = record.state === 'sending' ? 'unconfirmed' : 'cancelled';
      record.reason = record.attempted_at ? 'interrupted_delivery' : 'authorization_unavailable';
      record.finished_at = new Date().toISOString();
    }
    const retained = subscriptions.get(row.id) === row;
    if (retained) row.queue.shift();
    try { persist(); } catch (error) {
      if (retained) {
        item.nextAt = Date.now() + backoff.at(-1);
        row.queue.unshift(item);
      }
      throw error;
    }
  }

  const consumer = {
    observes: app => [...subscriptions.values()].some(row => row.name !== 'task.blocked' && row.name !== WORK_WAKEUP && live(row)
      && (!row.filters.app || row.filters.app === app)),
    wants(task) {
      const scope = checkedProject(task);
      return [...subscriptions.values()].some(row => row.name !== WORK_WAKEUP && live(row) && fits(row, task, scope));
    },
    publish(task, only) {
      const extra = extraEvent(task.name);
      if (!extra && (!Object.hasOwn(events, task.name) || !apps.includes(task.app) || !ref(task.taskId, 128))) return;
      const original = originalTask(task);
      const scope = !extra && original && checkedProject(original);
      if (!extra && !scope) return;
      const eventId = task.event?.eventId ?? eventIdFor(task);
      const pendingKey = !only && task.deliveries && eventId;
      if (pendingKey) pendingOutbound.set(pendingKey, task);
      prune();
      const added = [], exhausted = new Map();
      const nativeRefs = task.threadId ? {
        ...(task.nativeMessageId ? { native_message_id: String(task.nativeMessageId) } : {}),
        ...(task.nativeTurnId !== undefined && task.nativeTurnId !== null ? { native_turn_id: String(task.nativeTurnId) } : {}),
      } : {};
      for (const row of only ? [only] : subscriptions.values()) {
        if (!matchesEvent(row, task.name) || !live(row) || !inReplay(row, task)) continue;
        if (extra ? row.owner.device !== task.owner || row.filters.source_key !== task.sourceKey ||
          !extra.matches(row.filters, task.event.data) : !fits(row, task, scope)) continue;
        const prior = task.deliveries?.[row.id];
        const queued = row.queue.some(item => item.event.eventId === eventId)
          || row.held?.some(item => item.event.eventId === eventId)
          || row.overflow?.some(item => (item.event?.eventId || item.eventId) === eventId);
        if (prior?.state === 'accepted' || row.accepted?.includes(eventId) || queued) continue;
        const pull = isPull(row);
        if (pull && (prior?.state === 'handled' || row.pullHandled?.some(item => item.event.eventId === eventId))) continue;
        const data = { computer_id: row.filters.target, source: task.source, app: task.app, task_id: task.taskId, state: task.state,
          ...(ref(task.threadId, 256) ? { thread_id: task.threadId } : {}),
          ...(task.name === 'feedback.batch_ready' && { batch_id: task.taskId }),
          ...(task.name === 'feedback.resolved' && { feedback_id: task.taskId, summary: task.summary }),
          ...(task.source === 'fusion' ? { run_id: task.runId, attempt_id: task.attemptId } : {}),
          ...(task.name === FUSION_MAIN_TERMINAL && { work_id: task.taskId }) };
        const event = extra ? task.event
          : { eventId, name: task.name, timestamp: new Date(task.at ?? Date.now()).toISOString(), data, cursor: null };
        if (row.seen.includes(eventId) && !prior) continue;
        if (pull || prior || row.queue.length >= 64) {
          const previousExhausted = row.retentionExhausted;
          const retained = retain(row, event, { ...task, nativeRefs }, pull ? pullPending : prior ? 'delivery_failed' : 'queue_full',
            pull ? undefined : { settlement: prior });
          if (retained) added.push({ row, ...retained });
          else if (pull) exhausted.set(row, previousExhausted);
          continue;
        }
        if (row.seen.includes(eventId)) continue;
        row.queue.push({ event, project: task.project, projectScope: scope, nativeRefs, attempt: 0, nextAt: Date.now(),
          ...(eventFeed && task.sourceKey && { sourceKey: task.sourceKey }),
          continuation: task.continuation || null,
          ...(task.deliveries ? { outbound: true } : {}) });
        row.seen.push(eventId);
        added.push({ row, stored: 'queue', oldSeen: row.seen.length > 1024 ? row.seen.shift() : null, pushed: true });
      }
      if (added.length || exhausted.size) {
        try { persist(); }
        catch (error) {
          for (const change of added) undoRetention(change.row, change);
          for (const [row, previous] of exhausted) row.retentionExhausted = previous;
          throw error;
        }
        for (const change of added) if (change.stored !== 'queue') wakePulls(change.row);
        for (const row of exhausted.keys()) wakePulls(row);
      }
      if (pendingKey) pendingOutbound.delete(pendingKey);
      if (added.some(change => !isPull(change.row))) schedule();
    },
  };
  function flushOutbound() {
    for (const [key, task] of pendingOutbound) {
      try {
        consumer.publish(task);
        pendingOutbound.delete(key);
      } catch { console.warn('[ra-events] durable event enqueue failed'); }
    }
  }
  async function recoverDurableEvents(only) {
    try {
      const extra = only && extraEvent(only.name);
      if (extra) {
        for await (const event of extra.pending([only])) consumer.publish(event, only);
        return;
      }
      const pending = only ? new Map() : pendingOutbound;
      for (const task of await (taskEventPort?.pendingEvents || pendingEvents)(only)) pending.set(eventIdFor(task), task);
      for (const run of fusionRuns()) {
        for (const attempt of run.attempts || []) {
          const task = fusionOutboxEvent(run, attempt);
          if (task) pending.set(eventIdFor(task), task);
        }
      }
      if (closed) return;
      if (only) for (const task of pending.values()) consumer.publish(task, only);
      else {
        flushOutbound();
        for (const [name, feed] of eventFeed?.extra ?? []) {
          const rows = [...subscriptions.values()].filter(row => row.name === name && live(row));
          for await (const event of feed.pending(rows)) consumer.publish(event);
        }
      }
    } catch { console.warn('[ra-events] durable event recovery failed'); }
  }
  const unsubscribeSource = (eventFeed?.subscribe ?? subscribeTaskEvents)(consumer);
  void recoverDurableEvents();
  schedule();

  async function verify(row, url, authorized, note) {
    const now = Date.now(), key = hash([row.owner, row.url]);
    const secret = hash(row.secret);
    for (const [id, proof] of verifications) if (proof.expires <= now) verifications.delete(id);
    const cached = verifications.get(key);
    if (cached?.secret === secret) {
      note?.('proof_reused');
      return cached.pending;
    }
    for (const [host, rate] of verifyRates) if (rate.until <= now) verifyRates.delete(host);
    if (verifications.size >= 256 || verifyRates.size >= 256) quota();
    const rate = verifyRates.get(url.hostname) || { until: now + 60000, count: 0 };
    if (++rate.count > 8) quota();
    verifyRates.set(url.hostname, rate);
    const proof = { secret, expires: now + proofWindow };
    proof.pending = Promise.resolve().then(() => {
      note?.('verification_started');
      return delivery.verify(row, authorized, note);
    }).catch(error => {
      if (!error?.unknown && verifications.get(key) === proof) verifications.delete(key);
      const reason = error instanceof CallbackError ? error.reason : 'challenge_failed';
      throw new McpError(-32015, 'CallbackEndpointError', { reason });
    });
    verifications.set(key, proof);
    return proof.pending;
  }

  function refreshOf(row) {
    if (Number.isFinite(row.refreshBefore)) return row.refreshBefore;
    const remaining = Math.max(0, row.expiresAt - Date.now());
    return row.expiresAt - Math.min(3600000, Math.max(1000, Math.floor(remaining / 5) || 1000));
  }
  function ownedSubscription(method, params, owner) {
    if (!validFields(params, methodFields(method, params)) || !ref(params.id, 80)) invalid();
    const row = subscriptions.get(params.id);
    if (!row || row.owner.device !== owner.device || row.owner.client !== owner.client || !live(row)) forbidden();
    return row;
  }
  function methodFields(method, params) {
    const fields = params.event_id !== undefined ? ['id', 'event_id', 'verification', '_meta']
      : params.cursor !== undefined ? ['id', 'cursor', '_meta'] : ['id', '_meta'];
    if (method === 'events/pull') fields.push('wait_ms');
    return fields;
  }
  function heldView(item, pull) {
    return { event_id: item.event?.eventId || item.eventId, name: item.event?.name || item.name,
      task_id: item.event?.data.task_id || item.task_id, thread_id: item.event?.data.thread_id || item.thread_id || '',
      project: item.project, reason: item.reason, cursor: item.cursor, at: new Date(item.at).toISOString(),
      attempt: item.attempt || 0, ...(item.httpStatus ? { http_status: item.httpStatus } : {}),
      ...(item.errorReason ? { error_reason: item.errorReason } : {}),
      ...(item.settlement ? { delivery: item.settlement.state } : {}),
      handled: Boolean(item.handledAt), continuation: item.continuation || null,
      ...(item.verification ? { verification: item.verification } : {}),
      ...(item.event ? { timestamp: item.event.timestamp, computer_id: item.event.data.computer_id,
        ...(item.nativeRefs || {}) } : {}),
      ...(pull && { data: item.event.data }),
      platform_wake: 'not_observable' };
  }
  async function continuationView(row) {
    if (row.name === WORK_WAKEUP) return [];
    let rows = [];
    try { rows = await continuations(row.owner.device); } catch { return []; }
    return rows.filter(item => fits(row, item, checkedProject(item)))
      .map(item => ({ source: item.source, task_id: item.task_id, project: item.project,
      thread_id: item.thread_id || '', waiting_reason: item.waiting_reason || '', next_action: item.next_action,
      at: Number.isFinite(item.at) ? new Date(item.at).toISOString() : null }));
  }
  function eventIdentity(item) {
    return { name: item.event.name, timestamp: item.event.timestamp,
      computer_id: item.event.data.computer_id, project: item.project, task_id: item.event.data.task_id,
      thread_id: item.event.data.thread_id, native_message_id: item.nativeRefs?.native_message_id,
      native_turn_id: item.nativeRefs?.native_turn_id };
  }
  // The reference binds the retained event and exact native identity to this subscription.
  const ackReference = (row, item, identity = eventIdentity(item)) =>
    hash(['pull-ack-v1', row.id, item.event.eventId, identity]).slice(0, 32);
  async function pullSnapshot(row, after, limit, includeContinuations) {
    const pull = isPull(row);
    const entries = [...(row.held || []), ...(row.overflow || [])].filter(item => Number(item.cursor) > after);
    if (pull) entries.sort((a, b) => Number(a.cursor) - Number(b.cursor));
    const cursor = String(row.cursorAt || 0), truncated = Boolean(row.retentionExhausted);
    if (limit !== undefined) {
      const page = entries.slice(0, limit);
      const has_more = entries.length > page.length;
      return { id: row.id, cursor: has_more ? page.at(-1).cursor : cursor, has_more, truncated,
        events: page.map(item => ({ event_id: item.event.eventId, cursor: item.cursor, name: item.event.name,
          project: item.project, timestamp: item.event.timestamp, ...item.nativeRefs, ack_ref: ackReference(row, item), data: item.event.data })),
        ...(includeContinuations && { continuations: await continuationView(row) }) };
    }
    return { id: row.id, cursor, events: entries.map(item => heldView(item, pull)),
      continuations: await continuationView(row), truncated };
  }
  async function waitForPull(row, after, wait, authorized, signal, limit, includeContinuations) {
    const deadline = performance.now() + wait;
    while (true) {
      if (signal?.aborted || !authorized() || !live(row)) forbidden();
      const hasEvents = [row.held, row.overflow].some(items => items?.some(item => Number(item.cursor) > after));
      const remaining = deadline - performance.now();
      if (hasEvents || remaining <= 0 || limit !== undefined && row.retentionExhausted)
        return pullSnapshot(row, after, limit, includeContinuations);
      await waitForPullChange(row, Math.min(Math.ceil(remaining), row.expiresAt - Date.now()), signal);
    }
  }
  async function retention(method, params, owner, authorized, signal, fromTool) {
    const row = ownedSubscription(method, params, owner);
    const pull = isPull(row);
    if (method === 'events/status') {
      const last = !pull && (row.held?.at(-1) || row.overflow?.at(-1));
      return { id: row.id, ...callbackDelivery(pull, row.id), expiresAt: new Date(row.expiresAt).toISOString(),
        refreshBefore: new Date(refreshOf(row)).toISOString(), cursor: String(row.cursorAt || 0),
        queue: row.queue.length, held: row.held?.length || 0, overflow: row.overflow?.length || 0,
        accepted: row.accepted?.length || 0,
        handled: pull ? row.pullHandled?.length || 0
          : [...(row.held || []), ...(row.overflow || []), ...(row.acceptedEvidence || [])].filter(item => item.handledAt).length,
        ...(pull && { mode: 'pull' }),
        lastFailure: last ? { reason: last.reason, cursor: last.cursor, at: new Date(last.at).toISOString() } : null,
        retentionExhausted: row.retentionExhausted || null, continuations: await continuationView(row), capabilities };
    }
    if (method === 'events/pull') {
      if (params.cursor != null && (typeof params.cursor !== 'string' || !/^[0-9]{1,15}$/.test(params.cursor))) invalid();
      const after = params.cursor == null ? 0 : Number(params.cursor);
      const wait = Object.hasOwn(params, 'wait_ms') ? params.wait_ms : 0;
      if (!Number.isInteger(wait) || wait < 0 || wait > pullWaitMax)
        throw new McpError(-32602, 'wait_ms must be an integer from 0 to 25000', { reason: 'invalid_wait_ms' });
      return wait ? waitForPull(row, after, wait, authorized, signal) : pullSnapshot(row, after);
    }
    if (!ref(params.event_id, 80)) invalid();
    const item = (pull ? [...(row.held || []), ...(row.overflow || []), ...(row.pullHandled || [])]
      : [...row.queue, ...(row.held || []), ...(row.acceptedEvidence || [])]).find(entry => entry.event?.eventId === params.event_id);
    if (!item) throw Object.assign(new McpError(-32602, 'Original event verification evidence is not retained'),
      { eventReason: 'event_receipt_unavailable' });
    const proof = params.verification;
    const shortProof = fromTool && pull;
    const expected = eventIdentity(item);
    const fields = shortProof ? ['ack_ref', 'evidence'] : [...Object.keys(expected), 'evidence'];
    if (!validFields(proof, fields) || !ref(proof.evidence, 512)) invalid();
    if (shortProof ? proof.ack_ref !== ackReference(row, item, expected)
      : Object.entries(expected).some(([key, value]) => proof[key] !== value)) forbidden();
    if (item.handledAt && item.verification?.evidence !== proof.evidence)
      throw Object.assign(new McpError(-32602, 'Event already has a different handling receipt'),
        { eventReason: 'event_receipt_conflict' });
    if (!item.handledAt) {
      item.handledAt = Date.now();
      item.verification = { ...expected, evidence: proof.evidence };
      const previous = pull && { held: row.held, overflow: row.overflow, pullHandled: row.pullHandled };
      const wakeup = pull && item.event.name === WORK_WAKEUP && wakeups.get(item.event.data.request_id);
      const previousWakeup = wakeup && { ...wakeup };
      if (pull) {
        row.held = row.held?.filter(entry => entry !== item);
        row.overflow = row.overflow?.filter(entry => entry !== item);
        row.pullHandled = [...(row.pullHandled || []), item].slice(-1024);
        if (wakeup) Object.assign(wakeup, { state: 'handled', reason: 'pull_acknowledged',
          finished_at: new Date(item.handledAt).toISOString() });
      }
      try { persist(); }
      catch {
        if (previous) Object.assign(row, previous);
        if (previousWakeup) wakeups.set(wakeup.request_id, previousWakeup);
        delete item.handledAt;
        delete item.verification;
        throw new McpError(-32603, 'Event subscription storage unavailable');
      }
      if (pull && item.outbound) {
        void recordDelivery(row.owner.device, item.event, row.id,
          { state: 'handled', at: item.handledAt }).catch(() => console.warn('[ra-events] pull handling receipt could not be indexed'));
      }
    }
    const receipt = { id: row.id, event_id: params.event_id, handled: true, handledAt: new Date(item.handledAt).toISOString() };
    if (shortProof) return { ...receipt, delivery: 'handled' };
    return { ...receipt, verification: item.verification, platform_wake: 'not_observable',
      delivery: pull ? 'handled' : row.accepted?.includes(params.event_id) ? 'accepted'
        : item.settlement?.state || 'pending_or_unconfirmed',
      run_now: false };
  }

  function unsubscribe(id) {
    const row = subscriptions.get(id), pending = requests.get(id), cancelled = pending?.cancelled;
    const savedWakeups = isPull(row) && row.name === WORK_WAKEUP
      ? [...(row.held || []), ...(row.overflow || [])].map(item => wakeups.get(item.event.data.request_id))
        .filter(Boolean).map(record => ({ ...record })) : [];
    if (pending) pending.cancelled = true;
    try {
      if (remove(id)) persist();
    } catch (error) {
      if (row && isPull(row)) {
        subscriptions.set(id, row);
        for (const record of savedWakeups) wakeups.set(record.request_id, record);
        if (pending) pending.cancelled = cancelled;
      }
      throw error;
    }
    schedule();
    return {};
  }

  async function handle(method, params = {}, access, authorized, note, signal, fromTool = false) {
    if (!access || !hasRead(access.scope) || !authorized()) forbidden();
    if (method === 'events/list') {
      if (!validFields(params, ['cursor', '_meta']) || params.cursor != null) invalid();
      return { events: definitionsForFeed };
    }
    if (method === 'events/status' || method === 'events/pull' || method === 'events/ack')
      return retention(method, params, { device: access.device.id, client: access.client }, authorized, signal, fromTool);
    const subscribing = method === 'events/subscribe';
    if (!validFields(params, subscribing ? ['name', 'arguments', 'delivery', 'cursor', 'ttlMs', '_meta']
      : ['name', 'arguments', 'delivery', '_meta'])) invalid();
    if (typeof params.name !== 'string') invalid();
    if (!definitionsForFeed.some(row => row.name === params.name) && !(fromTool && !eventFeed && params.name === allTaskEvents))
      throw new McpError(-32023, 'Unknown event', { kind: 'event' });
    const hubTask = eventFeed && TASK_TERMINALS.includes(params.name);
    if (hubTask && (!validFields(params.arguments, ['target','task_id','replay']) || !params.arguments.task_id)) invalid();
    const extra = extraEvent(params.name);
    const filters = extra ? extra.filters(params.arguments) : filtersFor(params.arguments, params.name);
    if (!filters) invalid();
    const owner = { device: access.device.id, client: access.client };
    if (!allowed(owner) || !allowedTarget(owner, filters, params.name))
      forbidden(params.name === FUSION_MAIN_TERMINAL ? { stage: 'target_access', reason: 'same_principal_target_read_required' } : undefined);
    if (eventFeed && params.name === 'feedback.resolved' && !filters.task_id) invalid();
    if (!validFields(params.delivery, subscribing ? ['mode', 'url', 'secret'] : ['mode', 'url'])) invalid();
    const { mode } = params.delivery;
    if (mode !== 'webhook' && (eventFeed || mode !== 'pull')) throw new McpError(-32026, 'Unsupported delivery mode');
    const pull = mode === 'pull';
    if (pull && !validFields(params.delivery, ['mode'])) invalid();
    const url = pull ? null : callbackUrl(params.delivery.url);
    if (!pull && !url) invalid();
    let project, requestedProject;
    if (filters.project_path) {
      try {
        requestedProject = eventFeed ? filters.project_path : projectRoot(filters.project_path);
        project = eventFeed || filters.project_match === 'directory' ? requestedProject : projectScope(requestedProject);
      } catch { if (subscribing) forbidden(); }
    }
    const canonical = project ? { ...filters, project_path: project } : filters;
    const keyFor = value => 'sub_' + hash([owner, pull ? mode : url.href, params.name, value]);
    const canonicalId = keyFor(canonical);
    const requestedId = keyFor(filters);
    const existing = project && [...subscriptions.values()].find(row => row.owner.device === owner.device
      && row.owner.client === owner.client && isPull(row) === pull && (pull || row.url === url.href) && row.name === params.name
      && row.filters.target === filters.target && row.filters.app === filters.app && row.filters.task_id === filters.task_id
      && row.filters.project_match === filters.project_match && row.filters.replay === filters.replay
      && row.filters.run_id === filters.run_id && row.filters.attempt_id === filters.attempt_id
      && checkedProject(row) === project);
    const id = existing?.id || (!subscribing && subscriptions.has(requestedId) ? requestedId : canonicalId);
    const authorizedExtra = extra && await extra.authorize(owner, filters, params.arguments);
    if (extra && (!authorizedExtra || !authorized() || !allowed(owner) || !allowedTarget(owner, filters, params.name)))
      forbidden();
    if (!subscribing) return unsubscribe(id);
    if ((!pull && !webhookSecret(params.delivery.secret))
        || params.cursor != null || params.ttlMs != null && (!Number.isSafeInteger(params.ttlMs) || params.ttlMs <= 0)) invalid();
    const rustScopes = !hubTask && params.name !== FUSION_MAIN_TERMINAL && filters.task_id && taskEventPort
      ? await taskEventPort.resolveTaskScopes(owner.device, filters.task_id, filters.target) : [];
    const fusionMain = params.name === FUSION_MAIN_TERMINAL;
    const authorizedWork = fusionMain && await eventFeed?.authorizeFusionWork(access, filters, { authorized, signal });
    const owned = hubTask && await eventFeed.authorizeTask(access, filters, { authorized, signal });
    const taskAllowed = () => extra ? authorizedExtra : hubTask ? owned : fusionMain ? authorizedWork === true
      : !filters.task_id || [...rustScopes, ...taskScopes(owner.device, filters.task_id)]
      .some(task => {
        const scope = checkedProject(task);
        return scope && (!eventFeed || task.source === 'feedback') && reporterMatches(owner, task) && (!eventFeed || allowedTarget(owner, filters, params.name, task.sourceKey))
          && (!project || samePath(filters.project_match === 'directory' ? task.project : scope, project))
          && (!filters.app || task.app === filters.app);
      });
    if (!taskAllowed()) forbidden(fusionMain ? authorizedWork?.data ?? { stage: 'fusion_work_lookup', reason: 'work_not_confirmed' } : undefined);
    prune();
    if (requests.size >= 16 || !subscriptions.has(id) && (subscriptions.size >= 128 ||
        [...subscriptions.values()].filter(row => row.owner.device === owner.device && row.owner.client === owner.client).length >= 16)) quota();
    const operation = requests.get(id) || { count: 0, cancelled: false };
    operation.count++;
    requests.set(id, operation);
    const stillAllowed = () => !closed && !operation.cancelled && authorized() && allowed(owner) && allowedTarget(owner, filters, params.name) && taskAllowed();
    const requested = { id, owner, filters: canonical, project, projectScope: project, requestedProject, name: params.name,
      ...(filters.replay === 'from_now' && { replayAfter: Date.now() }),
      ...(pull ? { mode } : { url: url.href, secret: params.delivery.secret }) };
    try {
      if (!pull) {
        try { await verify(requested, url, stillAllowed, note); }
        catch (error) {
          if (error instanceof McpError && error.code === -32015) {
            note?.('verification_failed');
            if (hubTask || fusionMain) throw new McpError(error.code, error.message, { stage: 'webhook_challenge', reason: 'callback_not_verified' });
          }
          throw error;
        }
        note?.('verification_passed');
      }
      if (!stillAllowed()) {
        note?.('authorization_lost');
        forbidden();
      }
      const previous = subscriptions.get(id);
      const row = previous || { ...requested, queue: [], seen: [] };
      const rollback = previous && { ...previous };
      if (project) {
        row.project = project;
        row.projectScope = project;
      }
      if (!pull && row.secret !== requested.secret) {
        row.oldSecret = row.secret;
        row.rotateUntil = Date.now() + proofWindow;
        row.secret = requested.secret;
      }
      const ttl = Math.min(ttlMax, params.ttlMs ?? 86400000);
      row.expiresAt = Date.now() + ttl;
      row.refreshBefore = row.expiresAt - Math.min(3600000, Math.max(1000, Math.floor(ttl / 5)));
      subscriptions.set(id, row);
      try { persist(); }
      catch {
        note?.('persistence_failed');
        if (!rollback) subscriptions.delete(id);
        else {
          delete row.oldSecret;
          delete row.rotateUntil;
          Object.assign(row, rollback);
        }
        throw new McpError(-32603, 'Event subscription storage unavailable');
      }
      if (previous) wakePulls(row);
      note?.('persisted');
      void recoverDurableEvents(pull || eventFeed ? row : undefined);
      if (!pull) schedule();
      // The client keeps its consumption cursor across subscription renewals.
      return { id, ...callbackDelivery(pull, id), refreshBefore: new Date(row.refreshBefore).toISOString(), cursor: null, truncated: false,
        capabilities: eventFeed ? { ...capabilities, pull: false, ack: false } : capabilities,
        ...subscriptionScope(row, requestedProject) };
    } finally {
      if (--operation.count === 0) requests.delete(id);
    }
  }
  async function callTool(name, params, access, authorized, signal) {
    const owner = { device: access.device.id, client: access.client };
    const visible = row => row && isPull(row) && row.owner.device === owner.device && row.owner.client === owner.client
      && live(row) && (!row.project || checkedProject(row));
    try {
      if (!authorized() || !hasRead(access.scope)) forbidden();
      if (name === 'list_event_subscriptions') {
        return { subscriptions: [...subscriptions.values()].filter(visible).map(row => ({
          id: row.id, ...callbackDelivery(true, row.id), name: row.name, ...row.filters, ...subscriptionScope(row), latest_cursor: String(row.cursorAt || 0),
          pending: (row.held?.length || 0) + (row.overflow?.length || 0), truncated: Boolean(row.retentionExhausted),
          expires_at: new Date(row.expiresAt).toISOString(), refresh_before: new Date(refreshOf(row)).toISOString(),
        })) };
      }
      if (name === 'pull_events') {
        const row = subscriptions.get(params.id);
        if (!visible(row)) forbidden();
        const { limit = 50, include_continuations: includeContinuations } = params;
        const after = Number(params.cursor ?? 0);
        if (after > (row.cursorAt || 0)) invalid();
        return params.wait_ms ? await waitForPull(row, after, params.wait_ms, () => authorized() && visible(row), signal, limit, includeContinuations)
          : pullSnapshot(row, after, limit, includeContinuations);
      }
      if (name !== 'update_event_subscription' || !hasControl(access.scope)) forbidden();
      // Use the RPC subscription store and proof checks for writes.
      const { action, id, event_id, verification, name: selection = allTaskEvents, ttl_ms, ...filters } = params;
      if (action === 'subscribe') {
        if (id !== undefined || event_id !== undefined || verification !== undefined) invalid();
        const result = await handle('events/subscribe', { name: selection, arguments: { ...filters, target: targetId() },
          delivery: { mode: 'pull' }, ttlMs: ttl_ms }, access, authorized, undefined, signal, true);
        return { id: result.id, ...callbackDelivery(true, result.id), refresh_before: result.refreshBefore, ...(result.scope && { scope: result.scope }), replay: result.replay };
      }
      if (Object.keys(filters).length || params.name !== undefined || ttl_ms !== undefined || !id) invalid();
      if (action === 'unsubscribe' && (event_id !== undefined || verification !== undefined)) invalid();
      const row = subscriptions.get(id);
      if (!visible(row)) forbidden();
      if (action === 'unsubscribe') {
        unsubscribe(id);
        return { id, unsubscribed: true };
      }
      return await handle('events/ack', { id, event_id, verification }, access, authorized, undefined, signal, true);
    } catch (error) {
      if (error.code === -32024) throw Error('event_access_denied');
      if (error.code === -32025) throw Error('event_subscription_limit');
      if (error.eventReason) throw Error(error.eventReason);
      if ([-32602, -32023, -32026].includes(error.code)) throw Error('invalid_event_parameters');
      throw Error('event_store_unavailable');
    }
  }

  return { handle, callTool, manualWakeup, close() {
    closed = true;
    clearTimeout(timer);
    unsubscribeSource();
    for (const row of pullWaiters.keys()) wakePulls(row);
    for (const controller of active.values()) controller.abort();
  } };
}
