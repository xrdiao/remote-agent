import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { dispatchCapacity, registerDispatchActivity } from '../../server/agent/dispatch-capacity.mjs';
import { listLedger, pathFor } from '../../server/kernel/ledger.mjs';
import { data, device, home, id, seed } from './fixtures/kernel-daemon.mjs';

test('live capacity reports current outstanding work instead of retaining old observations', t => {
  seed(path.join(data, 'config.json'), { dispatchConcurrency: 2 });
  const holders = [{ app: 'codex', id: 'one', status: 'RUNNING', boundAt: Date.now() }];
  t.after(registerDispatchActivity('fixture', () => holders));
  assert.equal(dispatchCapacity('codex').available, 1);
  holders[0] = { ...holders[0], status: 'UNKNOWN' };
  assert.equal(dispatchCapacity('codex').available, 2);
  assert.equal(dispatchCapacity('codex', { details: true }).isolated.length, 1);
});

test('old owner metadata stays readable and does not partition task or capacity identities', t => {
  const row = { app: 'codex', device, project: home, prompt: 'fixture', state: 'RUNNING', thread_id: 'same' };
  seed(pathFor('task', id(1)), { ...row, task_id: id(1), owner: 'relay' });
  seed(pathFor('task', id(2)), { ...row, task_id: id(2), owner: 'kernel' });
  const saved = listLedger('task');
  assert.deepEqual(saved.map(entry => entry.row.task_id).sort(), [id(1), id(2)]);
  t.after(registerDispatchActivity('fixture', () => saved.map(({ row }) =>
    ({ ...row, id: row.task_id, owner: row.device, boundAt: Date.now() }))));
  assert.equal(dispatchCapacity('codex').inUse, 1);
});
