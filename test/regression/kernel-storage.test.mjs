import { seedExistingLedger } from '../contract/sqlite-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createFixture } from '../contract/rust-fixture.mjs';
import { data, device, home, id, seed } from './fixtures/kernel-daemon.mjs';
import { gatePath, pathFor, storageRoot, taskDirectory } from '../../server/core/ledger.mjs';
import { unknownArchivePath } from '../../server/core/retention-policy.mjs';

test('Rust reads an existing SQLite archive, receipt and request key without writing the old generation', async () => {
  const root = path.join(data, 'kernel-ledger-v1', id(99));
  const gate = seed(gatePath, { mode: 'kernel', storage_generation: id(99), cutover_at: 10 });
  assert.equal(storageRoot(), root);
  const row = { device, app: 'opencode', project: home, prompt: 'fixture', task_id: id(1), state: 'RUNNING',
    operation_id: id(3), thread_id: 'legacy-thread', native_request_id: id(1),
    native_message_id: 'msg_legacy', created: 1, updated: 2 };
  const live = pathFor('task', row.task_id, root);
  const liveBytes = seed(live, row);
  const archived = unknownArchivePath(taskDirectory(), id(2));
  const archivedBytes = seed(archived, { ...row, task_id: id(2), state: 'UNKNOWN' });
  const legacy = pathFor('operation', id(3), null);
  const receipt = { id: id(3), device, name: 'submit_task', state: 'UNKNOWN', hash: 'b'.repeat(64),
    task_id: row.task_id, rust_managed: true, dispatch_attempt_id: id(4) };
  const prior = seed(legacy, receipt);
  const binding = pathFor('binding', 'a'.repeat(64), null);
  seed(binding, { id: id(3), fingerprint: 'd'.repeat(64) });
  seedExistingLedger(data, ledger => {
    ledger.task(row);
    ledger.task({ ...row, task_id: id(2), state: 'UNKNOWN' }, true);
    ledger.operation(receipt);
    ledger.binding('a'.repeat(64), { id: id(3), fingerprint: 'd'.repeat(64) });
  });
  const fixture = await createFixture({ transport: 'stdio', fixtureHome: home, driverRequest({ method, params }) {
    assert.equal(method, 'driver_observe');
    assert.equal(params.operation_id, receipt.id);
    assert.equal(params.attempt_id, receipt.dispatch_attempt_id);
    assert.equal(params.task_id, row.task_id);
    assert.equal(params.task.native_message_id, row.native_message_id);
    return { operation_id: params.operation_id, attempt_id: params.attempt_id, task_id: params.task_id,
      thread_id: row.thread_id, native_message_id: row.native_message_id, native_request_id: row.native_request_id,
      exact: true, state: 'COMPLETED' };
  } });
  const call = (action, args) => fixture.call(action, { ...args, mcp_v3: true,
    authority: { principal_id: 'fixture', device_id: device, computer_id: 'fixture',
      authorization_ref: 'fixture', action } });
  try {
    const { task: old } = await call('get_task', { task_id: id(2) });
    assert.equal(old.archived, true);
    const { operation } = await call('operation_status', { operation_id: id(3) });
    assert.equal(operation.task_id, row.task_id);
    const database = new DatabaseSync(path.join(data, 'core.sqlite'), { readOnly: true });
    try {
      const stored = database.prepare('SELECT payload FROM request_keys WHERE id=?').get('a'.repeat(64));
      assert.equal(JSON.parse(stored.payload).id, id(3));
    } finally { database.close(); }
    assert.equal((await call('get_task', { task_id: row.task_id, observe: false })).task.state, 'RUNNING');
    const { task } = await call('get_task', { task_id: row.task_id });
    assert.equal(task.native_message_id, 'msg_legacy');
    assert.equal(task.state, 'COMPLETED');
    assert.equal(fs.readFileSync(live, 'utf8'), liveBytes);
    assert.equal(fs.readFileSync(legacy, 'utf8'), prior);
    assert.equal(fs.readFileSync(archived, 'utf8'), archivedBytes);
    assert.equal(fs.readFileSync(gatePath, 'utf8'), gate);
  } finally { await fixture.close(); }
});
