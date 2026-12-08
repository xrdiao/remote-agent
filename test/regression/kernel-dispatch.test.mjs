import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { dispatchCapacity, registerDispatchActivity, registerDispatchWaiters } from '../../server/agent/dispatch-capacity.mjs';
import { coordinateDispatchSeat, dispatchAdmission } from '../../server/kernel/dispatch.mjs';
import { data, device, home, id, seed } from './fixtures/kernel-daemon.mjs';

const app = 'opencode';
const shared = { app, threadId: 'native-a', windowId: home, project: home, owner: device, boundAt: Date.now() };
const req = (source, n, binding = {}) => ({ app, source, id: id(n), device, binding });

test('one live registry deduplicates a native session and follows cross-source waiter order', t => {
  seed(path.join(data, 'config.json'), { dispatchConcurrency: 2 });
  t.after(registerDispatchActivity('pwa', () => [{ ...shared, status: 'RUNNING', id: 'pwa' }]));
  t.after(registerDispatchActivity('driver', () => [{ ...shared, status: 'RUNNING', id: 'driver' }]));
  t.after(registerDispatchWaiters('mcp', () => [{ id: id(2), owner: device, order: 6 }]));
  let earlier = true;
  t.after(registerDispatchWaiters('fusion', () => earlier ? [{ id: id(4), owner: device, order: 4 }] : []));
  assert.equal(dispatchCapacity(app).inUse, 1);
  assert.equal(dispatchAdmission(req('mcp', 2)).reason, 'dispatch_queue_pending');
  earlier = false;
  assert.equal(dispatchAdmission(req('mcp', 2)).admitted, true);
});

test('a managed source publishes its holder before a second source can admit the same conversation', t => {
  seed(path.join(data, 'config.json'), { dispatchConcurrency: 2 });
  const holders = [];
  let first = 'native-queue';
  t.after(registerDispatchActivity('native-queue', () => holders));
  t.after(registerDispatchWaiters('native-queue', () => first === 'native-queue' ? [{ id: id(8), owner: device, order: 1 }] : []));
  t.after(registerDispatchWaiters('mcp', () => [{ id: id(2), owner: device, order: 2 }]));
  const incoming = req('native-queue', 8, shared);
  assert.equal(dispatchAdmission(req('mcp', 2, shared)).admitted, false);
  assert.equal(coordinateDispatchSeat(incoming, () => holders.push({ ...shared, id: id(8), status: 'RUNNING' })).admitted, true);
  first = 'mcp';
  assert.equal(dispatchAdmission(req('mcp', 2, shared)).reason, 'session_busy_or_waiting');
  assert.equal(dispatchAdmission(req('native-peer', 4)).reason, 'dispatch_queue_pending');
  assert.equal(dispatchCapacity(app).inUse, 1);
});

test('three durable seats fill and released seats drain the same queue in order', t => {
  seed(path.join(data, 'config.json'), { dispatchConcurrency: 3 });
  const holders = new Map(), pending = [1, 2, 3, 4, 5];
  t.after(registerDispatchActivity('mcp', () => [...holders.values()]));
  t.after(registerDispatchWaiters('mcp', () => pending.map(n => ({ id: id(n), owner: device, order: n }))));
  const take = n => coordinateDispatchSeat(req('mcp', n), () => {
    assert.equal(pending.shift(), n);
    holders.set(n, { app, id: id(n), status: 'STARTING', boundAt: Date.now() });
  });
  assert.equal(take(2).reason, 'dispatch_queue_pending');
  for (const n of [1, 2, 3]) assert.equal(take(n).admitted, true);
  assert.equal(take(4).reason, 'dispatch_capacity_full');
  holders.delete(2);
  assert.equal(take(4).admitted, true);
  holders.delete(1);
  assert.equal(take(5).admitted, true);
  assert.equal(dispatchCapacity(app).inUse, 3);
  holders.clear();
  assert.equal(dispatchCapacity(app).inUse, 0);
});

test('a failed activity read remains visible and admission uses verified holders', t => {
  t.after(registerDispatchActivity('broken-source', () => { throw Error('fixture_invalid_record'); }));
  const answer = dispatchAdmission(req('mcp', 7));
  assert.equal(answer.admitted, true);
  assert.equal(answer.capacity.complete, false);
  assert.equal(answer.capacity.sources.find(row => row.source === 'broken-source').error, 'fixture_invalid_record');
});
