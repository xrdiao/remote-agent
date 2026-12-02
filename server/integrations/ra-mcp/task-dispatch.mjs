import { dispatchCapacity, dispatchQueueChanged, nextDispatchWaiter, onDispatchQueueChanged,
  reconcileDispatchCapacity, reconcileDispatchClaims, registerDispatchWaiters } from '../../agent/dispatch-capacity.mjs';
import { taskSessionKey } from '../../agents/definitions.mjs';

export const limitedDispatch = row => row.automatic_route || row.reason === 'explicit_new' || row.session_policy === 'new';
export const dispatchInProgress = new Set(['STARTING', 'CREATED', 'SUBMITTING']);
const queuedForDispatch = row => !!(row?.state === 'QUEUED' && row.dispatch_intent);

export function dispatchIsolation(row, nativeOccupancy, basis, canRelease = () => true) {
  const previous = row.dispatch_isolation;
  const status = nativeOccupancy === 'clear' && canRelease() ? 'released'
    : nativeOccupancy === 'occupied' ? 'occupied' : previous?.status ?? 'unconfirmed';
  return previous?.status === status ? previous : { status, observed_at: Date.now(), basis };
}

const reportFailure = () => console.error('[ra-mcp] durable task dispatch failed');

export function createTaskDispatch({ apps, activeRows, settled, locked, canReconcile, reconcileTask, recoverTask }) {
  const occupies = row => !!row && row.state !== 'QUEUED' && row.state !== 'UNKNOWN' && !settled.has(row.state);
  // UNKNOWN is an audit state, not a live worker claim. Keep it queryable, but
  // never let it reserve capacity or trigger automatic reconciliation/recovery.
  const shouldReconcile = (row, threadId) => row?.state !== 'UNKNOWN' && canReconcile(row)
    && (!row.dispatch_isolation || row.dispatch_isolation.status === 'occupied' || !!threadId);

  function activity(app, { details = false } = {}) {
    return activeRows(app).flatMap(row => {
      const holdsSeat = occupies(row);
      if (row.state === 'UNKNOWN' && !details) return [];
      if (!holdsSeat && !(details && row.state === 'UNKNOWN')) return [];
      return [{ id: row.task_id, taskId: row.task_id, app: row.app, threadId: row.thread_id, owner: row.device,
        windowId: row.window_id, project: row.project, projectScope: row.project_scope, status: row.state, reason: row.note || row.error || row.reason,
        updatedAt: row.updated, occupies: holdsSeat }];
    });
  }

  function taskSaved(previous, row) {
    const held = occupies(previous), holds = occupies(row);
    if (held !== holds || held && previous.thread_id !== row.thread_id
        || queuedForDispatch(previous) !== queuedForDispatch(row)) dispatchQueueChanged(row.app);
  }

  function intentFor(app, intent) {
    let order = Date.now();
    for (const row of activeRows(app)) {
      if (queuedForDispatch(row)) order = Math.max(order, row.dispatch_intent.order + 1);
    }
    return { ...intent, order };
  }

  function firstWaiter(app) {
    let first;
    for (const row of activeRows(app)) {
      if (!queuedForDispatch(row)) continue;
      const order = row.dispatch_intent.order;
      if (!first || order < first.order || order === first.order && row.task_id < first.id)
        first = { id: row.task_id, owner: row.device, order };
    }
    return first ? [first] : [];
  }

  function admission(row) {
    const capacity = dispatchCapacity(row.app);
    if (!capacity.available) return { capacity, reason: 'dispatch_capacity_full' };
    const next = nextDispatchWaiter(row.app);
    if (next && (next.source !== 'mcp' || next.id !== row.task_id)) return { reason: 'dispatch_queue_pending' };
    return {};
  }

  async function reconcile({ app, threadId, windowId, project } = {}) {
    const addressed = threadId && windowId !== undefined ? taskSessionKey(app, { threadId, windowId }) : null;
    return Promise.allSettled(activeRows(app).filter(row => !locked(row)
      && (!threadId || row.thread_id === threadId) && (!project || row.project === project)
      && (!addressed || taskSessionKey(app, row) === addressed)
      && shouldReconcile(row, threadId)).map(reconcileTask));
  }

  function scheduleReconciliation({ app, thread_id: threadId }) {
    setImmediate(() => reconcile({ app, threadId }).catch(reportFailure));
  }

  function watch(start) {
    let scheduled, closed = false, recovering = true;
    const starting = new Set(), pending = new Set();
    const unregister = registerDispatchWaiters('mcp', firstWaiter);
    const wake = app => {
      if (closed) return;
      for (const key of app ? [app] : apps) pending.add(key);
      scheduled ??= setImmediate(drain);
    };
    function drain() {
      scheduled = null;
      const appsToDrain = [...pending];
      pending.clear();
      for (const app of appsToDrain) try {
        if (recovering) {
          const rows = activeRows(app);
          for (const row of rows) {
            if (!locked(row) && dispatchInProgress.has(row.state)) recoverTask(row);
          }
          if (rows.some(row => queuedForDispatch(row) || shouldReconcile(row))) {
            // Native turns may settle while the relay is offline.
            reconcileDispatchClaims({ app }).then(() => wake(app), reportFailure);
          }
        }
        const next = nextDispatchWaiter(app);
        if (next?.source !== 'mcp' || starting.has(next.id) || !dispatchCapacity(app).available) continue;
        starting.add(next.id);
        Promise.resolve().then(() => start({ id: next.owner }, next.id))
          .catch(reportFailure).finally(() => starting.delete(next.id));
      } catch { reportFailure(); }
      recovering = false;
    }
    const unsubscribe = onDispatchQueueChanged(wake);
    wake();
    return { close() { closed = true; clearImmediate(scheduled); unsubscribe(); unregister(); } };
  }

  return { activity, taskSaved, intentFor, admission, reconcileCapacity: reconcileDispatchCapacity,
    reconcile, scheduleReconciliation, watch };
}
