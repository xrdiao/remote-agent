import { randomUUID } from 'node:crypto';
import { computerId } from '../../lib/auth.mjs';
import { dispatchCapacity, dispatchWaiterHeads } from '../agent/dispatch-capacity.mjs';
import { dispatchSeatKey } from '../agent/dispatch-policy.mjs';
import { storageRoot } from './ledger-owners.mjs';
import { kernelLedgerCall } from './relay-ledger.mjs';

const source_generation = randomUUID();
let revision = 0;
const authority = (row, action) => ({ principal_id: 'local-relay', device_id: row.device, computer_id: computerId(),
  action, authorization_ref: 'kernel-dispatch' });

function claimSeat(row, source, seat_key) {
  const app = row.app;
  const observed_at = Date.now();
  // The registered native sources provide observations. The kernel's own
  // Task rows are read at admission and are never supplied by this report.
  const observed = dispatchCapacity(app, { details: true, kernelTasks: [] });
  const waiters = dispatchWaiterHeads(app);
  kernelLedgerCall('capacity_report', {
    authority: authority(row, 'capacity_report'), source: 'relay', source_generation, revision: ++revision, app, observed_at,
    complete: observed.complete && waiters.complete,
    holders: observed.holders.flatMap(group => group.map(holder => {
      const seat_key = dispatchSeatKey(app, holder, holder.source);
      return { claim_id: seat_key, owner_device_id: holder.owner || 'local-relay', basis: holder.source,
        seat_key, observed_at, expires_at: observed_at + 5000 };
    })),
    waiters: waiters.rows.map(({ id, owner, order, source }) => ({ id, owner_device_id: owner || 'local-relay', order, source })),
  });
  return kernelLedgerCall('dispatch_claim', { authority: authority(row, 'dispatch_claim'), client_request_id: row.task_id,
    app, source, action: 'reserve', waiter_id: row.task_id, ...(seat_key && { seat_key }) });
}

export function claimKernelSeat(row) { return claimSeat(row, 'mcp'); }

export function releaseKernelSeat(row, claim_id, source = 'mcp') {
  try {
    kernelLedgerCall('dispatch_claim', { authority: authority(row, 'dispatch_claim'), client_request_id: row.task_id,
      app: row.app, source, action: 'release', claim_id });
  } catch { /* The unused reservation expires and has no native side effect. */ }
}

// Other managed queues still persist their execution intents in the relay.
// Publish the holder synchronously before releasing the short-lived reservation.
export function coordinateDispatchSeat({ app, source, id, device, binding }, publishHolder) {
  if (!storageRoot()) return null;
  const row = { app, device, task_id: id };
  let answer;
  try { answer = claimSeat(row, source, dispatchSeatKey(app, { ...binding, id }, source)); }
  catch (error) {
    if (error.message !== 'kernel_unavailable') throw error;
    return { admitted: false, reason: 'dispatch_queue_pending' };
  }
  if (!answer.admitted) return answer;
  try { publishHolder(); }
  finally { releaseKernelSeat(row, answer.claim_id, source); }
  return answer;
}
