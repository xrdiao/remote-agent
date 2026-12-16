import { timing } from '../task-timing.mjs';
import { taskAgentIds } from '../agents/definitions.mjs';
import { workspaceAllowsSession } from '../agent/task-workspace.mjs';
import { dispatchLimit, fusionWorkerLimit } from './dispatch-policy.mjs';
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
  const entry = { read, reconcile };
  activity.set(source, entry);
  return () => { if (activity.get(source) === entry) activity.delete(source); };
}

export function onDispatchQueueChanged(callback) {
  listeners.add(callback);
  return () => listeners.delete(callback);
}

export function dispatchQueueChanged(app) {
  for (const callback of listeners) queueMicrotask(() => callback(app));
}

export function registerDispatchWaiters(source, read, pool = 'ordinary') {
  const entry = { read, pool };
  waiters.set(source, entry);
  waiterErrors.delete(source);
  return () => {
    if (waiters.get(source) !== entry) return;
    waiters.delete(source);
    waiterErrors.delete(source);
  };
}

export function compareDispatchWaiters(left, right) {
  return left.order - right.order || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

export function dispatchWaiterHeads(app, pool = 'ordinary') {
  const rows = [];
  let complete = true;
  for (const [source, entry] of waiters) {
    if (entry.pool !== pool) continue;
    const { read } = entry;
    let candidate;
    try {
      for (const row of read(app)) {
        if (!candidate || compareDispatchWaiters(row, candidate) < 0) candidate = row;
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
  return dispatchWaiterHeads(app).rows.sort(compareDispatchWaiters)[0];
}

function holderState(row, now = Date.now()) {
  const interval = dispatchObservationInterval();
  const observed = row.nativeObservedAt || 0;
  const stale = !row.reserved && (observed < Math.max(startedAt, row.boundAt || 0) || now - observed >= interval);
  const lease = Math.max(startedAt, observed, row.boundAt || row.updatedAt || 0);
  const expired = !row.reserved && now - lease >= 3 * interval;
  const unknown = String(row.status || row.state || '').toUpperCase() === 'UNKNOWN';
  // Fusion and remote Worker activity is journaled in Rust. The adapter must
  // clear that durable holder before Node opens another seat in the same pool.
  const durable = row.pool === 'fusion' || row.pool === 'main';
  return { stale, expired, occupies: row.occupies !== false && !unknown && (durable || !expired) };
}

export function dispatchCapacity(app, { details = false, pool = 'ordinary' } = {}) {
  const limit = pool === 'fusion' ? fusionWorkerLimit() : dispatchLimit(app);
  const active = new Map(), sources = [], isolated = [], sessionHolders = [];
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
    let holderCount = 0, invalidCount = 0, staleCount = 0, expiredCount = 0;
    for (const row of rows || []) {
      if (row.app !== app) continue;
      const state = holderState(row, sourceObservedAt);
      if (details && row.occupies !== false && String(row.status || row.state).toUpperCase() !== 'UNKNOWN')
        sessionHolders.push({ source, ...row });
      if ((row.pool ?? 'ordinary') !== pool) continue;
      if (row.invalid) invalidCount++;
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
    ...(details ? { observedAt: Date.now(), holders: [...active.values()], sessionHolders, isolated, sources,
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
  const options = { pool: hint.pool };
  const capacity = dispatchCapacity(hint.app, options);
  if (capacity.available) return capacity;
  await reconcileDispatchClaims({ ...hint, occupancy: true });
  return dispatchCapacity(hint.app, options);
}

export function signalDispatchTerminal(app, threadId, windowId) {
  if (threadId) reconcileDispatchClaims({ app, threadId, windowId }).catch(() => {});
}

export function publicFusionWorkerSlots({ limit, inUse, available, complete }) {
  return { limit, in_use: inUse, remaining_slots: available, complete, capacity_scope: 'host_app' };
}

export function publicDispatchSlots({ app, limit, hostInUse, hostComplete, inUse, available, complete, fusionWorkers, seatSources }) {
  return { app, limit, in_use: hostInUse, complete: hostComplete,
    capacity_scope: 'host_app', limit_scope: 'device_app', caller_in_use: seatSources ? seatSources.caller_tasks ?? 0 : hostInUse ? undefined : 0,
    ...(seatSources && { device_in_use: inUse, seat_sources: seatSources }),
    remaining_slots: available, caller_complete: complete,
    ...(fusionWorkers && { fusion_workers: publicFusionWorkerSlots(fusionWorkers) }) };
}

export function listDispatchCapacity(device, app, { summary = false } = {}) {
  const scoped = row => row.owner === device.id
    && (!row.project || workspaceAllowsSession({ workspace: row.project }));
  const holder = row => !scoped(row) ? { source: row.source, binding: { redacted: true }, state: row.status,
    native_observed_at: row.nativeObservedAt ?? null, stale: row.stale, expired: row.expired, occupies: row.occupies,
  } : { source: row.source, owner: row.owner, task_id: row.taskId,
    attempt_id: row.attemptId || (row.runId ? row.id : undefined),
    project_path: row.project, thread_id: row.threadId, state: row.status, reason: row.reason,
    binding: { id: row.bindingId, thread_id: row.threadId, window_id: row.windowId,
      native_message_id: row.nativeMessageId, native_turn_id: row.nativeTurnId, native_queue_id: row.nativeQueueId,
      connection_generation: row.connectionGeneration },
    state_source: row.source, state_observed_at: row.nativeObservedAt ?? null,
    native_observed_at: row.nativeObservedAt ?? null, fresh: !row.stale && !row.invalid,
    stale: row.stale, expired: row.expired, occupies: row.occupies, invalid_record: row.invalid ? row.record : undefined };
  return { capacity_kind: 'dispatch_slots', capacity_scope: 'host_app', capacity: (app ? [app] : taskAgentIds).map(appId => {
    const result = dispatchCapacity(appId, { details: true });
    const fusion = dispatchCapacity(appId, { details: true, pool: 'fusion' });
    const counts = { app: appId, limit: result.limit, in_use: result.inUse, remaining_slots: result.available,
      complete: result.complete, unknown_in_use: result.unknownInUse, observed_at: result.observedAt,
      fusion_workers: publicFusionWorkerSlots(fusion) };
    if (summary) return counts;
    return { ...counts, sources: result.sources.map(source => ({ source: source.source, observed_at: source.observedAt, fresh: source.fresh,
        holder_count: source.holderCount, invalid_count: source.invalidCount, stale_count: source.staleCount,
        expired_count: source.expiredCount, error: source.error })),
      holders: result.holders.map(group => ({ entries: group.map(holder),
        other_owner_count: group.filter(row => !scoped(row)).length })),
      isolated: result.isolated.map(holder) };
  }) };
}
