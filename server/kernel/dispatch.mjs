import { dispatchCapacity, dispatchWaiterHeads } from '../agent/dispatch-capacity.mjs';
import { dispatchSeatKey } from '../agent/dispatch-policy.mjs';

export function dispatchAdmission({ app, source, id, device, binding }) {
  const capacity = dispatchCapacity(app, { details: true });
  const waiters = dispatchWaiterHeads(app);
  const reject = reason => ({ admitted: false, reason, capacity });
  if (!waiters.complete) return reject('dispatch_capacity_unconfirmed');
  if (!capacity.available) return reject('dispatch_capacity_full');
  const first = waiters.rows.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  if (first && (first.id !== id || first.source !== source || first.owner && first.owner !== device))
    return reject('dispatch_queue_pending');
  const key = dispatchSeatKey(app, { ...binding, id }, source);
  if (capacity.holders.some(group => group.some(row => dispatchSeatKey(app, row, row.source) === key)))
    return reject('session_busy_or_waiting');
  return { admitted: true, capacity };
}

// The admission check and publication are synchronous. Every source publishes
// into the same capacity registry before another applicant can take a seat.
export function coordinateDispatchSeat(request, publishHolder) {
  const result = dispatchAdmission(request);
  if (result.admitted) publishHolder();
  return result;
}
