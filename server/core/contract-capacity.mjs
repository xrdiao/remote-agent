import { randomUUID } from 'node:crypto';
import { taskAgentIds } from '../agents/definitions.mjs';
import { dispatchCapacity, dispatchQueueChanged, registerDispatchActivity, registerDispatchWaiters } from './dispatch-capacity.mjs';
import { coordinateDispatchSeat } from './dispatch.mjs';

export function createCapacityPort() {
  const reports = new Map(), reservations = new Map(), recentClaims = new Map();
  const source = 'contract:' + randomUUID();
  const scopeKey = (authority, params) => JSON.stringify([authority.principal_id, authority.device_id, params.app, params.source]);
  const stopActivity = registerDispatchActivity(source, app => [
    ...[...reports.values()].filter(report => report.app === app).flatMap(report => report.holders),
    ...[...reservations.values()].filter(row => row.app === app && row.expires_at > Date.now()),
  ]);
  const stopWaiters = registerDispatchWaiters(source, app => {
    const current = [...reports.values()].filter(report => report.app === app);
    if (current.some(report => !report.complete)) throw Error('source_report_incomplete');
    return current.flatMap(report => report.waiters);
  });

  const snapshot = app => ({ capacity: taskAgentIds.filter(id => !app || id === app)
    .map(id => dispatchCapacity(id, { details: true })) });

  function report(authority, params) {
    const { app, source: publisher, source_generation: generation, revision, holders, waiters, complete, observed_at: at } = params;
    if (!taskAgentIds.includes(app) || typeof publisher !== 'string' || !publisher || typeof generation !== 'string' ||
        !Number.isSafeInteger(revision) || revision < 0 || !Number.isSafeInteger(at) ||
        typeof complete !== 'boolean' || !Array.isArray(holders) || !Array.isArray(waiters))
      throw Error('invalid_capacity_report');
    const key = scopeKey(authority, params);
    const previous = reports.get(key);
    if (previous && (previous.generation === generation ? previous.revision >= revision : previous.at >= at))
      return { recorded: false, ...snapshot(app) };
    const owned = row => ({ ...row, owner: authority.device_id, app,
      nativeObservedAt: at, boundAt: at, threadId: row.threadId || row.thread_id, source });
    reports.set(key, { app, generation, revision, at, complete, holders: holders.map(owned), waiters: waiters.map(owned) });
    dispatchQueueChanged(app);
    return { recorded: true, ...snapshot(app) };
  }

  function claim(authority, params) {
    const { app, action, waiter_id: waiter, claim_id: id, client_request_id: request } = params;
    if (!taskAgentIds.includes(app) || !['reserve', 'release'].includes(action) || typeof request !== 'string')
      throw Error('invalid_dispatch_claim');
    const key = scopeKey(authority, params);
    const intent = JSON.stringify([key, action, waiter, id, params.native_ref, params.seat_key]);
    const replayKey = JSON.stringify([key, request]);
    const old = recentClaims.get(replayKey);
    if (old) {
      if (old.intent !== intent) throw Error('operation_id_conflict');
      return old.result;
    }
    let result;
    if (action === 'release') {
      const saved = reservations.get(id);
      if (!saved || saved.key !== key) throw Error('dispatch_claim_not_found');
      reservations.delete(id);
      dispatchQueueChanged(app);
      result = { admitted: true, claim_id: id, ...snapshot(app) };
    } else {
      if (typeof waiter !== 'string' || !waiter) throw Error('invalid_dispatch_claim');
      const binding = { app, threadId: params.native_ref?.thread_id, windowId: params.native_ref?.window_id,
        project: params.native_ref?.project_path };
      const lease = { ...binding, id: randomUUID(), key, owner: authority.device_id, reserved: true, expires_at: Date.now() + 20000 };
      const admission = coordinateDispatchSeat({ app, source, id: waiter, device: authority.device_id, binding },
        () => reservations.set(lease.id, lease));
      result = { admitted: admission.admitted, ...(admission.admitted
        ? { claim_id: lease.id, expires_at: lease.expires_at } : { reason: admission.reason }), ...snapshot(app) };
    }
    recentClaims.set(replayKey, { intent, result });
    return result;
  }

  return { snapshot, report, claim, close() { stopActivity(); stopWaiters(); } };
}
