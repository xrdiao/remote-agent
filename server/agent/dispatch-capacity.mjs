import { timing } from '../task-timing.mjs';
import { dispatchLimit } from './dispatch-policy.mjs';
import { nativeConversationKey } from '../session/identity.mjs';

const activity = new Map();
const waiters = new Map();
const waiterErrors = new Map();
const reconciliations = new Map();
const startupRecoveries = new Map();
const listeners = new Set();
const startedAt = Date.now();

export function dispatchObservationInterval() {
  return timing('dispatch_observation');
}

export function registerDispatchActivity(source, read, reconcile) {
  activity.set(source, { read, reconcile });
}

export function onDispatchQueueChanged(callback) {
  listeners.add(callback);
  return () => listeners.delete(callback);
}

export function dispatchQueueChanged(app) {
  for (const callback of listeners) queueMicrotask(() => callback(app));
}

export function registerDispatchWaiters(source, read) {
  waiters.set(source, read);
  waiterErrors.delete(source);
  return () => {
    if (waiters.get(source) !== read) return;
    waiters.delete(source);
    waiterErrors.delete(source);
  };
}

export function dispatchWaiterHeads(app) {
  const rows = [];
  let complete = true;
  for (const [source, read] of waiters) {
    let candidate;
    try {
      for (const row of read(app)) {
        if (!candidate || row.order < candidate.order
            || row.order === candidate.order && row.id < candidate.id) candidate = row;
      }
      waiterErrors.get(source)?.delete(app);
    } catch (error) {
      candidate = undefined;
      complete = false;
      const reason = error?.code || error?.name || 'queue_read_failed';
      let errors = waiterErrors.get(source);
      if (!errors) waiterErrors.set(source, errors = new Map());
      if (errors.get(app) !== reason) console.warn('[dispatch] queue source unavailable', source, app, reason);
      errors.set(app, reason);
    }
    if (candidate) rows.push({ ...candidate, owner: candidate.owner ?? candidate.binding?.deviceId, source });
  }
  return { complete, rows };
}

export function nextDispatchWaiter(app) {
  return dispatchWaiterHeads(app).rows.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
}

function holderState(row, now = Date.now()) {
  const interval = dispatchObservationInterval();
  const observed = row.nativeObservedAt || 0;
  const stale = !row.reserved && (observed < Math.max(startedAt, row.boundAt || 0) || now - observed >= interval);
  const lease = Math.max(startedAt, observed, row.boundAt || row.updatedAt || 0);
  const expired = !row.reserved && now - lease >= 3 * interval;
  const unknown = String(row.status || row.state || '').toUpperCase() === 'UNKNOWN';
  return { stale, expired, occupies: row.occupies !== false && !unknown && !expired };
}

export function dispatchCapacity(app, { details = false, kernelTasks } = {}) {
  const limit = dispatchLimit(app);
  const active = new Map(), sources = [], isolated = [];
  let unknownInUse = false;
  for (const [source, { read }] of activity) {
    const sourceObservedAt = Date.now();
    let rows;
    try { rows = read(app, { details }); }
    catch (error) {
      unknownInUse = true;
      const reason = String(error?.code || error?.message || error || 'source_read_failed').slice(0, 240);
      sources.push({ source, observedAt: sourceObservedAt, fresh: false, error: reason });
      continue;
    }
    if (source === 'mcp' && kernelTasks) rows = (rows || []).filter(row => row.ledgerOwner !== 'kernel').concat(kernelTasks);
    let holderCount = 0, invalidCount = 0, staleCount = 0, expiredCount = 0;
    for (const row of rows || []) {
      if (row.app !== app) continue;
      if (row.invalid) invalidCount++;
      const state = holderState(row, sourceObservedAt);
      if (!state.occupies) {
        if (state.expired && row.occupies !== false) expiredCount++;
        if (details) isolated.push({ source, ...row, ...state });
        continue;
      }
      holderCount++;
      if (state.stale) staleCount++;
      const key = nativeConversationKey(row) || JSON.stringify(['activity', source, row.id]);
      if (!active.has(key)) active.set(key, []);
      active.get(key).push({ source, ...row, ...state });
    }
    sources.push({ source, observedAt: sourceObservedAt, fresh: !invalidCount && !staleCount && !expiredCount,
      holderCount, invalidCount, staleCount, expiredCount });
  }
  const inUse = active.size;
  return { app, limit, inUse,
    available: Math.max(0, limit - inUse),
    ...(details ? { observedAt: Date.now(), holders: [...active.values()], isolated, sources,
      complete: !unknownInUse && sources.every(source => !source.invalidCount), unknownInUse } : {}) };
}

export function otherDispatchHolder(binding) {
  const { app } = binding, key = nativeConversationKey(binding);
  if (!key) return false;
  for (const [source, { read }] of activity) {
    if (source === 'mcp' || source === 'fusion') continue;
    let rows;
    try { rows = read(app); } catch { continue; }
    if (rows?.some(row => row.app === app && holderState(row).occupies && nativeConversationKey(row) === key)) return true;
  }
  return false;
}

export function reconcileDispatchClaims(hint) {
  const key = hint ? JSON.stringify([hint.app, hint.threadId, hint.windowId, hint.project, hint.occupancy, hint.startup]) : '';
  let pending = reconciliations.get(key);
  if (!pending) {
    pending = Promise.allSettled([...activity.values()].filter(source => source.reconcile)
      .map(source => Promise.resolve().then(() => source.reconcile(hint))))
      .finally(() => reconciliations.delete(key));
    reconciliations.set(key, pending);
  }
  return pending;
}

export const dispatchRecovery = app => startupRecoveries.get(app);

export function startDispatchRecovery(apps) {
  return Promise.all([...apps].map(app => {
    const recovery = reconcileDispatchClaims({ app, occupancy: true, startup: true }).finally(() => {
      startupRecoveries.delete(app);
      dispatchQueueChanged(app);
    });
    startupRecoveries.set(app, recovery);
    return recovery;
  }));
}

export function watchDispatchOccupancy() {
  let pending, closed = false;
  const timer = setInterval(() => {
    pending ??= reconcileDispatchClaims({ occupancy: true }).finally(() => {
      pending = null;
      if (!closed) dispatchQueueChanged();
    });
  }, dispatchObservationInterval());
  timer.unref();
  return () => { closed = true; clearInterval(timer); };
}

export async function reconcileDispatchCapacity(hint) {
  const capacity = dispatchCapacity(hint.app);
  if (capacity.available) return capacity;
  await reconcileDispatchClaims(hint);
  return dispatchCapacity(hint.app);
}

export function signalDispatchTerminal(app, threadId, windowId) {
  if (threadId) reconcileDispatchClaims({ app, threadId, windowId }).catch(() => {});
}
