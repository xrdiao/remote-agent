import { readConfig } from '../../lib/auth.mjs';
import { taskSessionKey } from '../agents/definitions.mjs';

const activity = new Map();
const waiters = new Map();
const reconciliations = new Map();
const listeners = new Set();

export function dispatchObservationInterval() {
  const value = Number(process.env.RA_DISPATCH_OBSERVATION_INTERVAL_MS);
  return Number.isSafeInteger(value) && value > 0 && value <= 1073741823 ? value : 30000;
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
  return () => { if (waiters.get(source) === read) waiters.delete(source); };
}

export function nextDispatchWaiter(app) {
  let first;
  for (const [source, read] of waiters) {
    for (const row of read(app)) {
      if (!first || row.order < first.order
          || row.order === first.order && row.id < first.id) first = { ...row, source };
    }
  }
  return first;
}

export function dispatchCapacity(app, { details = false } = {}) {
  const config = readConfig();
  const limit = config.dispatchConcurrencyByApp?.[app] ?? config.dispatchConcurrency ?? 3;
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error('invalid_dispatch_concurrency');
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
      // Reserve one seat for the unreadable source itself.
      active.set(Symbol(source), [{ source, id: 'source-read-failed', app, threadId: '', owner: '', project: '',
        status: 'UNKNOWN', reason: 'source_read_failed', updatedAt: 0, invalid: true }]);
      continue;
    }
    let holderCount = 0, invalidCount = 0;
    for (const row of rows || []) {
      if (row.app !== app) continue;
      if (row.invalid) invalidCount++;
      // UNKNOWN is retained as audit detail only. It never reserves a worker
      // seat, regardless of which activity source reported it.
      if (row.status === 'UNKNOWN' || row.state === 'UNKNOWN' || row.occupies === false) {
        if (details) isolated.push({ source, ...row, occupies: false });
        continue;
      }
      holderCount++;
      const key = taskSessionKey(app, row) || JSON.stringify(['activity', source, row.id]);
      if (!active.has(key)) active.set(key, []);
      active.get(key).push({ source, ...row });
    }
    sources.push({ source, observedAt: sourceObservedAt, fresh: !invalidCount, holderCount, invalidCount });
  }
  const inUse = active.size;
  return { app, limit, inUse,
    available: Math.max(0, limit - inUse),
    ...(details ? { observedAt: Date.now(), holders: [...active.values()], isolated, sources,
      complete: !unknownInUse && sources.every(source => !source.invalidCount), unknownInUse } : {}) };
}

export function otherDispatchHolder(binding) {
  const { app } = binding, key = taskSessionKey(app, binding);
  return [...activity].some(([source, { read }]) => source !== 'mcp' && source !== 'fusion'
    && read(app).some(row => row.app === app && taskSessionKey(app, row) === key));
}

export function reconcileDispatchClaims(hint) {
  const key = hint ? JSON.stringify([hint.app, hint.threadId, hint.windowId, hint.project, hint.occupancy]) : '';
  let pending = reconciliations.get(key);
  if (!pending) {
    pending = Promise.allSettled([...activity.values()].filter(source => source.reconcile)
      .map(source => Promise.resolve().then(() => source.reconcile(hint))))
      .finally(() => reconciliations.delete(key));
    reconciliations.set(key, pending);
  }
  return pending;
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
