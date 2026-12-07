import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { connectKernel } from '../../server/kernel/ipc.mjs';
import { diskRecord, ownerOf, pathFor, writeLocalRecord } from '../../server/kernel/ledger-owners.mjs';
import { newTaskOwner } from '../../server/kernel/relay-ledger.mjs';
import { createTaskStore } from '../../server/integrations/ra-mcp/task-store.mjs';
import { readOperationRecord, readClientRequestBinding } from '../../server/integrations/ra-mcp/operation-archive.mjs';

const home = process.env.RA_MCP_TEST_ROOT;
assert.equal(home, process.env.HOME);
const fixture = fs.mkdtempSync('/tmp/ra-kernel-b2-');
const socketPath = path.join(fixture, 'kernel.sock');
process.env.RA_KERNEL_SOCKET = socketPath;
process.env.RA_KERNEL_B2 = '1';

const id = index => '00000000-0000-4000-8000-' + String(index).padStart(12, '0');
const relayTask = id(1), taskId = id(2), opId = id(3), key = 'f'.repeat(64);
const timestamp = Date.now();
const base = { device: 'fixture-device', app: 'opencode', project: home, prompt: 'fixture',
  created: timestamp, updated: timestamp };
const operation = { owner: 'kernel', id: opId, task_id: taskId, name: 'submit_task', device: base.device,
  hash: 'a'.repeat(64), at: timestamp, state: 'STARTED' };
const binding = { owner: 'kernel', id: opId, fingerprint: 'b'.repeat(64) };
const task = { ...base, owner: 'kernel', task_id: taskId, operation_id: opId, operation_input_sha256: operation.hash, state: 'QUEUED' };
const launchPath = path.join(process.env.CANDIDATE, 'server/kernel/index.mjs');
let kernel, client;

async function start() {
  kernel = spawn(process.execPath, [launchPath], { env: process.env, stdio: ['ignore', 'ignore', 'ignore'] });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { client = await connectKernel({ socketPath }); return; }
    catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
      await delay(12);
    }
  }
  throw Error('kernel did not start');
}

async function kill(signal) {
  client?.close();
  if (!kernel || kernel.exitCode !== null || kernel.signalCode !== null) return;
  const exited = once(kernel, 'exit', { signal: AbortSignal.timeout(4000) });
  kernel.kill(signal);
  await exited;
}

const cut = step => client.request('ledger_cutover', { step });
const write = (kind, identity, row, create = false, createsTask = false) =>
  client.request('ledger_write', { kind, id: identity, row, create, creates_task: createsTask,
    expected_revision: create ? undefined : diskRecord(pathFor(kind, identity))?.revision });

before(async () => {
  await start();
  writeLocalRecord(pathFor('task', relayTask), 'task', relayTask,
    { ...base, task_id: relayTask, state: 'RUNNING' }, true);
});

after(async () => {
  await kill('SIGTERM');
  fs.rmSync(fixture, { force: true, recursive: true });
});

test('both writers reject records belonging to the other owner', async () => {
  assert.equal(ownerOf(diskRecord(pathFor('task', relayTask)).row), 'relay');
  await assert.rejects(write('task', relayTask, { ...base, owner: 'kernel', task_id: relayTask, state: 'COMPLETED' }),
    /ledger_owner_mismatch/);
  assert.throws(() => writeLocalRecord(pathFor('task', taskId), 'task', taskId, task, true), /ledger_owner_mismatch/);
  assert.equal(diskRecord(pathFor('task', taskId)), null);
  assert.equal(diskRecord(pathFor('task', relayTask)).row.state, 'RUNNING');
});

test('pause rejects new requests without reserving their keys and the same key succeeds after cutover', async () => {
  const paused = await cut('pause');
  assert.equal(paused.mode, 'paused');
  assert.throws(newTaskOwner, error => error.message === 'kernel_unavailable' && error.retry === 'same_request');
  await assert.rejects(write('binding', key, binding, true, true), /kernel_unavailable/);
  assert.equal(diskRecord(pathFor('binding',key)), null);
  const active = await cut('activate');
  assert.equal(active.cutover_at >= paused.paused_at, true);
  assert.equal(active.boot_generation, client.hello.boot_generation);
  assert.equal(newTaskOwner(), 'kernel');
  await write('binding', key, binding, true, true);
  await write('operation', opId, operation, true, true);
  await write('task', taskId, task, true, true);
  assert.equal(readClientRequestBinding(pathFor('binding',key)).id, opId);
});

test('a pre-cutover relay task can complete while the new writer is active', () => {
  const store = createTaskStore(path.dirname(pathFor('task', relayTask)),
    { attentionFor: () => undefined, resolveScope: value => value });
  const completed = { ...store.read(relayTask), state: 'COMPLETED' };
  store.write(completed, false);
  assert.equal(store.read(relayTask).state, 'COMPLETED');
  assert.equal(ownerOf(store.read(relayTask)), 'relay');
  assert.equal(ownerOf(store.read(taskId)), 'kernel');
});

test('SIGKILL preserves the dispatch fence, request key, and operation identity for recovery', async () => {
  const starting = { ...task, state: 'STARTING' };
  const fenced = { ...starting, state: 'SUBMITTING',
    dispatch_boundary: { phase: 'submitting', at: timestamp, request_id: taskId, message_id: 'native-message' } };
  await write('task', taskId, starting);
  await write('task', taskId, fenced);
  const first = client.hello.boot_generation;
  await kill('SIGKILL');
  await start();
  assert.notEqual(client.hello.boot_generation, first);
  const [recovered] = await client.request('ledger_read', { kind: 'task', ids: [taskId] });
  assert.deepEqual(recovered.dispatch_boundary, fenced.dispatch_boundary);
  await assert.rejects(write('binding', key, { ...binding, id: id(99) }, true, true), /ledger_already_exists/);
  await assert.rejects(write('task', taskId, task, true, true), /ledger_already_exists/);
  const outbox = { owner: base.device, source: 'mcp', taskId, app: base.app, project: base.project,
    name: 'task.completed', state: 'completed', occurrence: 'completed', at: timestamp + 1, deliveries: {} };
  const settled = { ...recovered, state: 'COMPLETED', native_message_id: 'native-message', outbound_events: [outbox] };
  const report = { operation_id: opId, observation_id: 'driver-result', task_id: taskId, kind: 'succeeded',
    evidence: { source: 'driver', observed_at: timestamp + 1 },
    legacy_update: { kind: 'task', id: taskId, row: settled, create: false,
      expected_revision: diskRecord(pathFor('task', taskId)).revision } };
  assert.equal((await client.request('driver_report', report)).duplicate, false);
  assert.equal((await client.request('driver_report', report)).duplicate, true);
  await write('operation', opId, { ...operation, state: 'COMPLETED', completedAt: timestamp + 1 });
});

test('the kernel outbox delivers one stable event to the relay and advances its cursor', async () => {
  const authority = { principal_id: 'local-relay', device_id: 'local-relay', computer_id: 'fixture-computer',
    action: 'event_read', authorization_ref: 'kernel-outbox' };
  const args = { authority, relay_outbox: true };
  const first = await client.request('event_read', args);
  assert.equal(first.cursor_reset, true);
  assert.equal(first.snapshot.outbox.length, 1);
  assert.equal(first.snapshot.outbox[0].delivery.taskId, taskId);
  const next = await client.request('event_read', { ...args, cursor: first.cursor });
  assert.deepEqual(next.events, []);
});

test('a verified rollback export lets existing ledger readers see all merged records', async () => {
  const orphan = 'e'.repeat(64);
  await write('binding', orphan, { ...binding, id: id(400) }, true, true);
  await cut('rollback_pause');
  const paused = await cut('status');
  assert.equal(paused.mode, 'paused');
  await assert.rejects(cut('rollback'), /kernel_export_incomplete/);
  assert.equal((await cut('status')).mode, 'paused');
  assert.equal(ownerOf(readOperationRecord(opId)), 'kernel');
  fs.unlinkSync(pathFor('binding', orphan));
  const rolled = await cut('rollback');
  assert.equal(rolled.mode, 'relay');
  assert.deepEqual(rolled.counts, { task: 1, operation: 1, binding: 1 });
  assert.equal(fs.existsSync(rolled.export_file), true);
  const store = createTaskStore(path.dirname(pathFor('task', taskId)),
    { attentionFor: () => undefined, resolveScope: value => value });
  assert.equal(store.list(base.device, {}).rows.length, 2);
  assert.equal(ownerOf(store.read(taskId)), 'relay');
  assert.equal(ownerOf(readOperationRecord(opId)), 'relay');
  assert.equal(ownerOf(readClientRequestBinding(pathFor('binding',key))), 'relay');
  assert.equal(readOperationRecord(opId).task_id, taskId);
  store.write({ ...store.read(taskId), note: 'relay reads and can write after rollback' }, false);
  assert.equal(store.read(taskId).note, 'relay reads and can write after rollback');
});
