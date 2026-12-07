import { randomUUID } from 'node:crypto';
import { dispatchLimit, dispatchSeatKey } from '../agent/dispatch-policy.mjs';
import { ledgerDigest } from './ledger-migration.mjs';

const relaySource = 'relay';
const maxReportAge = 5000;
const claimLifetime = 4000;
const waiterOrder = (a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const validSource = (authority, action) => authority?.principal_id === 'local-relay'
  && authority.action === action && authority.authorization_ref === 'kernel-dispatch';
const failure = reason => Object.assign(Error(reason), { code: reason });
const claimKey = (source, id) => JSON.stringify([source, id]);

export function createDispatchSeats({ capacityRows, readTask, limitFor = dispatchLimit, now = Date.now }) {
  const reports = new Map();
  const claims = new Map();

  function snapshot(app, computerId) {
    const at = now();
    const rows = capacityRows(app);
    const occupied = new Set(rows.map(row => dispatchSeatKey(app, row, 'mcp')));
    const currentReports = [];
    const sources = [{ source: 'kernel-tasks', fresh: true }];
    for (const { value } of reports.values()) {
      if (value.app !== app) continue;
      const fresh = at - value.observed_at <= maxReportAge && value.complete;
      sources.push({ source: value.source, fresh });
      if (!fresh) continue;
      currentReports.push(value);
      for (const holder of value.holders) {
        if (holder.expires_at <= at) continue;
        occupied.add(holder.seat_key ?? (holder.native_ref
          ? dispatchSeatKey(app, holder.native_ref, value.source)
          : JSON.stringify([value.source, holder.claim_id])));
      }
    }
    const activeIds = new Set(rows.map(row => claimKey('mcp', row.task_id)));
    for (const [taskId, claim] of claims) {
      if (claim.expires_at <= at || activeIds.has(taskId)) {
        claims.delete(taskId);
      } else if (claim.app === app) {
        occupied.add(claim.seat_key);
      }
    }
    const complete = currentReports.some(value => value.source === relaySource) && sources.every(source => source.fresh);
    const limit = limitFor(app), in_use = occupied.size;
    if (!sources.some(source => source.source === relaySource)) sources.push({ source: relaySource, fresh: false });
    return { currentReports, occupied, capacity: { computer_id: computerId, app, limit, in_use,
      available: complete ? Math.max(0, limit - in_use) : 0, unconfirmed: sources.filter(source => !source.fresh).length,
      complete, observed_at: at, sources } };
  }

  function report(params) {
    const { authority, source, source_generation, revision, observed_at, app } = params;
    if (!validSource(authority, 'capacity_report') || source !== relaySource) throw failure('scope_denied');
    if (Math.abs(now() - observed_at) > maxReportAge) throw failure('capacity_report_expired');
    const key = JSON.stringify([app, source]), previous = reports.get(key), digest = ledgerDigest(params);
    const currentGeneration = source_generation === previous?.value.source_generation;
    if (previous?.retired.has(source_generation) || currentGeneration && revision < previous.value.revision)
      throw failure('capacity_report_stale');
    if (currentGeneration && revision === previous.value.revision) {
      if (previous.digest !== digest) throw failure('capacity_report_conflict');
      return { recorded: false, capacity: snapshot(app, authority.computer_id).capacity };
    }
    const retired = previous?.retired ?? new Set();
    if (previous && !currentGeneration) retired.add(previous.value.source_generation);
    reports.set(key, { value: params, digest, retired });
    return { recorded: true, capacity: snapshot(app, authority.computer_id).capacity };
  }

  function claim(params) {
    const { authority, client_request_id, app, source, action } = params;
    if (!validSource(authority, 'dispatch_claim')) throw failure('scope_denied');
    const view = snapshot(app, authority.computer_id);
    const reject = reason => ({ admitted: false, reason, capacity: view.capacity });
    if (action === 'release') {
      const entry = [...claims].find(([, value]) => value.claim_id === params.claim_id);
      if (!entry || entry[1].device !== authority.device_id || entry[1].app !== app || entry[1].source !== source) return reject('dispatch_claim_not_found');
      claims.delete(entry[0]);
      return { admitted: true, capacity: snapshot(app, authority.computer_id).capacity };
    }
    const id = params.waiter_id, key = claimKey(source, id);
    const row = source === 'mcp' ? readTask(id) : null;
    if (source === 'mcp' && (!row || row.owner !== 'kernel' || row.state !== 'QUEUED'
        || row.task_id !== id || row.app !== app || row.device !== authority.device_id))
      throw failure('invalid_kernel_seat_request');
    const previous = claims.get(key);
    if (previous) {
      if (previous.request_id !== client_request_id || previous.device !== authority.device_id || previous.app !== app)
        return reject('dispatch_claim_pending');
      return { admitted: true, claim_id: previous.claim_id, expires_at: previous.expires_at, capacity: view.capacity };
    }
    if (!view.capacity.complete) return reject('dispatch_capacity_unconfirmed');
    if (!view.capacity.available) return reject('dispatch_capacity_full');
    const first = view.currentReports.flatMap(value => value.waiters).sort(waiterOrder)[0];
    const selected = first && first.source === source && first.id === id && first.owner_device_id === authority.device_id;
    if (!selected && (first || source !== 'mcp' && source !== 'native-peer')) return reject('dispatch_queue_pending');
    const seat_key = row ? dispatchSeatKey(app, row, source)
      : params.seat_key ?? dispatchSeatKey(app, { ...params.native_ref, id }, source);
    if (view.occupied.has(seat_key)) return reject('session_busy_or_waiting');
    const reservation = { request_id: client_request_id, claim_id: randomUUID(), expires_at: now() + claimLifetime,
      app, device: authority.device_id, source, seat_key };
    claims.set(key, reservation);
    return { admitted: true, claim_id: reservation.claim_id, expires_at: reservation.expires_at,
      capacity: snapshot(app, authority.computer_id).capacity };
  }

  function assertStart(row) {
    const reservation = claims.get(claimKey('mcp', row.task_id));
    if (!reservation || reservation.expires_at <= now() || reservation.device !== row.device
        || reservation.app !== row.app || reservation.claim_id !== row.dispatch_boundary?.claim_id)
      throw failure('dispatch_claim_required');
  }

  function describe(apps, authority) {
    if (!validSource(authority, 'capacity_snapshot')) throw failure('scope_denied');
    return { capacity: apps.map(app => snapshot(app, authority.computer_id).capacity) };
  }

  return { report, claim, describe, assertStart, releaseTask: id => claims.delete(claimKey('mcp', id)) };
}
