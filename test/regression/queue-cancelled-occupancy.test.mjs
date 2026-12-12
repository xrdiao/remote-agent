import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { addDevice, computerId, DATA_DIR } from '../../lib/auth.mjs';
import { rustDriverHandler } from '../../server/core/rust-driver-host.mjs';
import { GROK_THREAD_PREFIX } from '../../server/drivers/cursor/acp/client.mjs';
import { grokAcp, grokBinding } from '../../server/drivers/cursor/acp/state.mjs';
import { createFixture } from '../contract/rust-fixture.mjs';
import { seedExistingLedger } from '../contract/sqlite-fixture.mjs';

test('Cursor releases an acknowledged queue seat only on exact cancellation before native message creation', async t => {
  const home = os.homedir();
  assert.equal(home, process.env.RA_MCP_TEST_ROOT);
  assert.match(path.basename(home), /^\.test-/);
  const { device } = addDevice('Queue observation');
  const authority = { principal_id: 'pwa:' + device.id, device_id: device.id,
    computer_id: computerId(), action: 'submit_task', authorization_ref: 'pwa' };
  const rows = [], cases = {};
  seedExistingLedger(DATA_DIR, ledger => {
    for (const kind of ['cancelled', 'pending', 'missing', 'otherBinding', 'busy', 'otherRequest', 'manual']) {
      const thread = GROK_THREAD_PREFIX + randomUUID();
      const binding = grokBinding(device.id, home, thread, 'pwa');
      const id = randomUUID(), opId = randomUUID(), request = randomUUID().replaceAll('-', '');
      const task = { task_id: id, operation_id: opId, device: device.id, app: 'cursor', transport: binding.transportId,
        thread_id: thread, window_id: binding.windowId, project: home, project_scope: home, state: 'ACKNOWLEDGED',
        when: 'queue', mode: 'existing_session', execution_source: 'pwa', prompt: 'fixture',
        native_request_id: request, native_queue_id: request, native_queued: true, created: Date.now(), updated: Date.now(),
        rust_dispatch: { authority } };
      const op = { id: opId, device: device.id, name: 'send_message', request_id: request, task_id: id, rust_managed: true,
        dispatch_attempt_id: randomUUID(), state: 'ACKNOWLEDGED', source: 'pwa', at: Date.now(), hash: 'a'.repeat(64) };
      const row = { id: request, state: 'CANCELLED', binding, text: 'fixture', createdAt: Date.now() };
      if (kind === 'pending') row.state = 'QUEUED';
      if (kind === 'otherBinding') row.binding.projectPath = path.join(home, 'other');
      if (kind === 'otherRequest') op.request_id = randomUUID();
      if (kind === 'busy' || kind === 'manual') {
        grokAcp.active.set(thread, { terminal: false });
        t.after(() => grokAcp.active.delete(thread));
      }
      if (kind !== 'missing') rows.push(row);
      ledger.task(task);
      ledger.operation(op);
      cases[kind] = task;
    }
  });
  writeFileSync(path.join(DATA_DIR, 'grok-acp-next-turn.json'), JSON.stringify(rows));
  let core, executions = 0;
  const host = rustDriverHandler((method, input) => core.call(method, input), () => true);
  core = await createFixture({ transport: 'stdio', fixtureHome: home, phaseFences: true,
    async driverRequest(frame) {
      if (frame.method === 'driver_execute') { executions++; throw Error('unexpected execution'); }
      const reply = await host(frame);
      if (reply.error) throw Error(reply.error.code);
      return reply.result;
    },
  });
  t.after(() => core.close());
  const db = new DatabaseSync(path.join(DATA_DIR, 'core.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const get = (table, id) => JSON.parse(db.prepare('SELECT payload FROM ' + table + ' WHERE id=?').get(id).payload);
  const read = kind => get('tasks', cases[kind].task_id);
  const settle = kind => core.call('settle_task_occupancy', { task_id: cases[kind].task_id,
    client_request_id: 'settle-' + kind }, 'local', 'mcp-oauth');
  const until = Date.now() + 4500;
  while (read('cancelled').state === 'ACKNOWLEDGED' && Date.now() < until) await delay(60);
  const cancelled = read('cancelled');
  assert.equal(cancelled.state, 'CANCELLED');
  assert.equal(cancelled.native_queued, false);
  assert.equal(cancelled.occupancy_release.reason, 'native_queue_cancelled');
  assert.equal(cancelled.occupancy_release.native_queue_id, cases.cancelled.native_queue_id);
  assert.equal(get('operations', cancelled.operation_id).state, 'ACKNOWLEDGED');
  for (const kind of ['pending', 'missing', 'otherBinding', 'busy', 'otherRequest']) {
    const receipt = await settle(kind);
    assert.equal(receipt.error, 'task_occupancy_unconfirmed', kind);
    assert.equal(read(kind).state, 'ACKNOWLEDGED', kind);
  }
  grokAcp.active.delete(cases.manual.thread_id);
  const receipt = await settle('manual');
  assert.equal(receipt.state, 'SUCCEEDED');
  assert.equal(read('manual').state, 'CANCELLED');
  assert.deepEqual(await settle('manual'), receipt);
  const { occupancy } = await core.call('list_task_occupancy', { app: 'cursor' }, 'local', 'mcp-oauth');
  assert.equal(executions, 0);
  for (const kind of ['manual', 'cancelled']) {
    const events = db.prepare("SELECT count(*) AS n FROM outbox WHERE task_id=? AND json_extract(payload,'$.name')='task.cancelled'");
    assert.equal(events.get(cases[kind].task_id).n, 1);
  }
  assert.ok(!occupancy.some(item => [cases.cancelled.task_id, cases.manual.task_id].includes(item.task_id)));
});
