import { dispatchCapacity, dispatchQueueChanged, nextDispatchWaiter, onDispatchQueueChanged,
  dispatchObservationInterval, reconcileDispatchCapacity, reconcileDispatchClaims, registerDispatchWaiters } from '../../agent/dispatch-capacity.mjs';
import { agentDefinitions, taskSessionKey, waitsForIdleQueue } from '../../agents/definitions.mjs';

export const limitedDispatch = row => row.automatic_route || row.reason === 'explicit_new' || row.session_policy === 'new';
export const dispatchInProgress = new Set(['STARTING', 'CREATED', 'SUBMITTING']);
export const idleQueueWait = 'session_busy_or_waiting';
const idleQueueRetryMs = 2000;
const queuedForDispatch = row => !!(row?.state === 'QUEUED' && row.dispatch_intent);
const deferredIdleQueue = row => queuedForDispatch(row) && waitsForIdleQueue(row) && row.note === idleQueueWait;
const dispatchOrder = (a, b) => a.dispatch_intent.order - b.dispatch_intent.order || a.task_id.localeCompare(b.task_id);

export function dispatchIsolation(row, nativeOccupancy, basis, canRelease = () => true) {
  const previous = row.dispatch_isolation;
  const status = nativeOccupancy === 'clear' && canRelease() ? 'released'
    : nativeOccupancy === 'occupied' ? 'occupied' : previous?.status ?? 'unconfirmed';
  return previous?.status === status ? previous : { status, observed_at: Date.now(), basis };
}

const reportFailure = () => console.error('[ra-mcp] durable task dispatch failed');

export function createTaskDispatch({ apps, activeRows, settled, locked, canReconcile, reconcileTask, recoverTask, observeTask }) {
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
        nativeMessageId: row.native_message_id, nativeTurnId: row.native_turn_id ?? row.native_submission?.turnId,
        nativeQueueId: row.native_queue_id, nativeObservedAt: row.dispatch_native_observed_at,
        boundAt: row.submitted || row.created, updatedAt: row.updated, occupies: holdsSeat }];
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
    const now = Date.now(), heads = new Map();
    let first;
    const consider = row => {
      if (deferredIdleQueue(row) && row.updated + idleQueueRetryMs > now) return;
      if (!first || dispatchOrder(row, first) < 0) first = row;
    };
    for (const row of activeRows(app)) {
      if (!queuedForDispatch(row)) continue;
      const key = waitsForIdleQueue(row) && taskSessionKey(app, row);
      if (!key) consider(row);
      else if (!heads.has(key) || dispatchOrder(row, heads.get(key)) < 0) heads.set(key, row);
    }
    for (const row of heads.values()) consider(row);
    return first ? [{ id: first.task_id, owner: first.device, order: first.dispatch_intent.order }] : [];
  }

  function idleQueuePredecessor(row) {
    const key = taskSessionKey(row.app, row);
    return key && activeRows(row.app).some(other => queuedForDispatch(other) && waitsForIdleQueue(other)
      && taskSessionKey(row.app, other) === key && dispatchOrder(other, row) < 0);
  }

  function admission(row) {
    if (deferredIdleQueue(row) && row.updated + idleQueueRetryMs > Date.now()) return { reason: idleQueueWait };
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

  function observe({ app } = {}) {
    return Promise.allSettled(activeRows(app).filter(row => !locked(row) && occupies(row)).map(observeTask));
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
    const retry = setInterval(() => {
      for (const app of apps) {
        if (!agentDefinitions[app]?.task?.waitForIdleQueue) continue;
        try { if (activeRows(app).some(deferredIdleQueue)) wake(app); }
        catch { reportFailure(); }
      }
    }, idleQueueRetryMs);
    retry.unref();
    let scan;
    const observation = setInterval(() => {
      scan ??= reconcileDispatchClaims({ occupancy: true }).finally(() => { scan = null; });
    }, dispatchObservationInterval());
    observation.unref();
    wake();
    return { close() {
      closed = true;
      clearImmediate(scheduled);
      clearInterval(retry);
      clearInterval(observation);
      unsubscribe();
      unregister();
    } };
  }

  return { activity, taskSaved, intentFor, admission, idleQueuePredecessor, reconcileCapacity: reconcileDispatchCapacity,
    reconcile, observe, scheduleReconciliation, watch };
}
