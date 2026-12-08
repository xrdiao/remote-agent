import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { data, device, home, id, launch, portOnLoopback, seed } from './fixtures/kernel-daemon.mjs';
import { diskRecord, gatePath, pathFor, storageRoot, writeTaskBinding, writeTaskRecord } from '../../server/core/ledger.mjs';
import { readClientRequestBinding, readOperationRecord, writeOperationRecord } from '../../server/core/operation-archive.mjs';
import { publishTaskEvent, subscribeTaskEvents, taskEventId } from '../../server/core/task-events.mjs';

const at = Date.now();
const generation = id(90);
seed(gatePath, { mode: 'kernel', storage_generation: generation, cutover_at: at });
const root = path.join(data, 'kernel-ledger-v1', generation);
const base = { app: 'opencode', device, project: home, prompt: 'fixture', created: at, updated: at };
const task = (n, extra = {}) => ({ ...base, task_id: id(n), state: 'QUEUED', ...extra });

test('single writer protects immutable task identity and refuses duplicate durable reservations', () => {
  const row = task(1);
  writeTaskRecord(row.task_id, row, true);
  assert.throws(() => writeTaskRecord(row.task_id, row, true), { code: 'EEXIST' });
  assert.throws(() => writeTaskRecord(row.task_id, { ...row, device: 'another-device' }), /ledger_identity_changed/);
  assert.throws(() => writeTaskRecord(row.task_id, { ...row, prompt: 'changed intent' }), /ledger_identity_changed/);
  assert.equal(diskRecord(pathFor('task', row.task_id)).row.prompt, 'fixture');
});

test('a rejected request has no side effect and the same request key subsequently executes once', async t => {
  const isolated = fs.mkdtempSync(path.join(home, 'reject-before-admission-'));
  const server = launch(t, await portOnLoopback(), { root: isolated });
  await server.ready();
  const params = { cwd: isolated, command: "printf 'one\\n' >> effect.log", client_request_id: 'resume-original-key' };
  const denied = await server.http('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'ra_control', arguments: { action: 'run_command', params } } }, 'invalid-fixture-token');
  assert(denied.code === 401 || denied.body?.result?.isError);
  assert(!fs.existsSync(path.join(isolated, 'effect.log')));
  const accepted = await server.mcp('run_command', params, 'ra_control');
  assert.equal(accepted.state, 'SUCCEEDED', JSON.stringify(accepted));
  const repeat = await server.mcp('run_command', params, 'ra_control');
  assert.equal(repeat.operation_id, accepted.operation_id);
  assert.equal(fs.readFileSync(path.join(isolated, 'effect.log'), 'utf8'), 'one\n');
});

test('a pre-existing task can finish through the single writer with its old storage fields intact', () => {
  const old = task(2, { state: 'RUNNING' });
  seed(pathFor('task', old.task_id), old);
  writeTaskRecord(old.task_id, { ...old, state: 'COMPLETED' });
  assert.deepEqual(diskRecord(pathFor('task', old.task_id)).row, { ...old, state: 'COMPLETED' });
});

test('SIGKILL preserves a task submission fence and rereads the original operation and key', async t => {
  const port = await portOnLoopback();
  const row = task(3, { state: 'UNKNOWN', operation_id: id(4), operation_input_sha256: 'a'.repeat(64),
    native_request_id: id(3), note: 'native_submit_unconfirmed',
    dispatch_boundary: { phase: 'submitting', message_id: 'msg_fixture_restart' } });
  seed(pathFor('task', row.task_id), row);
  writeOperationRecord(id(4), { id: id(4), device, hash: row.operation_input_sha256, name: 'submit_task', state: 'STARTED',
    task_id: row.task_id, at }, true);
  const key = 'b'.repeat(64);
  writeTaskBinding(key, { id: id(4), fingerprint: 'c'.repeat(64) });
  const first = launch(t, port);
  await first.ready();
  const before = await first.mcp('operation_status', { operation_id: id(4), detail: true });
  assert.equal(before.state, 'UNKNOWN');
  await first.stop('SIGKILL');
  const restored = launch(t, port, { credentials: false });
  await restored.ready();
  const after = await restored.mcp('operation_status', { operation_id: id(4), detail: true });
  assert.equal(after.operation_id, before.operation_id);
  assert.equal(after.current_task.task_id, row.task_id);
  assert.equal(after.current_task.dispatch_boundary.message_id, 'msg_fixture_restart');
  assert.equal(readClientRequestBinding(path.join(data, 'ra-mcp-request-ids-v2', key)).id, id(4));
});

test('a local event consumer receives the original stable outbox identity from the task record', t => {
  const event = { owner: device, source: 'mcp', taskId: id(5), name: 'task.completed', state: 'completed',
    at, occurrence: 'terminal', deliveries: {} };
  const row = task(5, { state: 'COMPLETED', outbound_events: [event] });
  seed(pathFor('task', row.task_id), row);
  const received = [];
  t.after(subscribeTaskEvents({ publish: current => received.push(taskEventId(current)) }));
  for (const item of diskRecord(pathFor('task', row.task_id)).row.outbound_events) publishTaskEvent(item);
  assert.deepEqual(received, [taskEventId(event)]);
});

test('the pinned layout keeps task, request and operation files readable through the existing record interfaces', () => {
  assert.equal(storageRoot(), root);
  const row = task(8, { operation_id: id(9), operation_input_sha256: 'f'.repeat(64) });
  const op = { device, id: id(9), task_id: id(8), name: 'submit_task', hash: 'f'.repeat(64), state: 'STARTED', at };
  writeOperationRecord(op.id, op, true);
  writeTaskRecord(row.task_id, row, true);
  writeTaskBinding('d'.repeat(64), { id: op.id, fingerprint: 'c'.repeat(64) });
  assert.equal(readOperationRecord(op.id).task_id, row.task_id);
  assert.equal(diskRecord(path.join(root, 'tasks', row.task_id + '.json')).row.operation_id, op.id);
  assert.equal(diskRecord(path.join(root, 'requests', 'd'.repeat(64))).row.id, op.id);
});
