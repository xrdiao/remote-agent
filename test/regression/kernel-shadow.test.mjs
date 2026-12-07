import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { createHash } from 'node:crypto';
import { connectKernel, readFrames, writeFrame } from '../../server/kernel/ipc.mjs';
import { kernelShadowDiff } from '../../server/integrations/ra-mcp/kernel-shadow-diff.mjs';
import { renderService } from '../../scripts/deploy/render-service.mjs';

const home = process.env.RA_MCP_TEST_ROOT;
assert.equal(home, homedir());
const data = path.join(home, '.agent-remote');
const ledger = path.join(data, 'ra-mcp-tasks-v1');
const project = path.join(home, 'project');
const owner = 'fixture-owner', principal = 'fixture-principal';
const key = Buffer.alloc(32, 42);
const computer_id = createHash('sha256').update(key).digest().subarray(0, 8).toString('hex');
const authority = { principal_id: principal, device_id: owner, computer_id,
  action: 'event_read', authorization_ref: 'fixture-grant' };
const uid = index => '00000000-0000-4000-8000-' + String(index).padStart(12, '0');
const at = Date.now();
const frame = (method, params, schema_version = 1) => ({ id: 'n1', method, params, schema_version });
const shadow = task_id => ({ task_id, device: owner, project, app: 'codex', prompt: 'fixture',
  created: at, updated: at, state: 'COMPLETED' });
const childEntry = path.join(process.env.CANDIDATE, 'server/kernel/index.mjs');
let directory, socketPath, kernel;
const snapshotFiles = new Map();

function seed(target, data, observe = true) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const bytes = JSON.stringify(data);
  fs.writeFileSync(target, bytes);
  if (observe) snapshotFiles.set(target, bytes);
}
function addEvent(task, occurrence) {
  return { ...task, outbound_events: [{ owner: task.device, source: 'mcp', taskId: task.task_id,
    app: task.app, name: 'task.completed', state: 'completed', occurrence, at: at + 1 }] };
}
function launch() {
  const child = spawn(process.execPath, [childEntry], { env: { ...process.env, RA_KERNEL_SOCKET: socketPath },
    stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', () => {});
  return child;
}
async function ready() {
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    try { return await connectKernel({ socketPath }); }
    catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
      await delay(15);
    }
  }
  throw Error('kernel startup timed out');
}
async function halt(signal = 'SIGTERM') {
  if (!kernel || kernel.exitCode !== null || kernel.signalCode !== null) return;
  const exited = once(kernel, 'exit', { signal: AbortSignal.timeout(4000) });
  kernel.kill(signal);
  await exited;
}

before(async () => {
  directory = fs.mkdtempSync('/tmp/ra-kernel-test-');
  socketPath = path.join(directory, 'kernel.sock');
  fs.mkdirSync(project);
  seed(path.join(ledger, uid(3) + '.json'), addEvent({ ...shadow(uid(3)), operation_id: uid(20) }, 'completed'));
  seed(path.join(ledger, uid(4) + '.json'), { ...shadow(uid(4)), state: 'UNKNOWN', note: 'native_submit_unconfirmed' });
  seed(path.join(ledger, 'archive-unknown-v1', uid(5) + '.json'), { ...shadow(uid(5)), state: 'UNKNOWN' });
  seed(path.join(ledger, 'archive-unknown-v1', uid(3) + '.json'), { ...shadow(uid(3)), state: 'UNKNOWN' });
  seed(path.join(ledger, uid(6) + '.json'), { ...shadow(uid(6)), device: 'other-owner' });
  seed(path.join(ledger, uid(7) + '.json'), { ...shadow(uid(7)), project: home });
  const operation = { id: uid(20), name: 'submit_task', device: owner, controller_client: principal,
    hash: 'a'.repeat(64), at, state: 'COMPLETED', task_id: uid(3), result: { output: 'never transport output in a shadow snapshot' } };
  const archive = path.join(data, 'ra-mcp-operations-archive-v1', '00', uid(20) + '.json');
  seed(archive, operation);
  seed(archive + '.receipt', operation);
  seed(path.join(data, 'ra-mcp-operations', uid(21) + '.json'), {
    ...operation, id: uid(21), task_id: uid(4), state: 'STARTED',
  });
  const binding = 'b'.repeat(64);
  seed(path.join(data, 'ra-mcp-request-ids-archive-v2', 'bb', binding), { id: uid(20), fingerprint: 'c'.repeat(64) });
  seed(path.join(data, 'ra-mcp-request-ids-v2', 'd'.repeat(64)), { id: uid(21), fingerprint: 'd'.repeat(64) });
  fs.writeFileSync(path.join(data, 'url-key'), key.toString('base64url'));
  kernel = launch();
  const client = await ready();
  client.close();
});

after(async () => {
  await halt();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

test('hello negotiates v1 on a private socket and a second listener cannot displace the kernel', async () => {
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  const original = await connectKernel({ socketPath });
  assert.equal(original.hello.selected_version, 1);
  await assert.rejects(original.request('dispatch_claim', {}), /method_not_supported/);
  const second = launch();
  assert.deepEqual(await once(second, 'exit'), [1, null]);
  const after = await connectKernel({ socketPath });
  assert.equal(after.hello.boot_generation, original.hello.boot_generation);
  original.close();
  after.close();

  const raw = net.createConnection(socketPath);
  const replies = readFrames(raw);
  await once(raw, 'connect');
  await writeFrame(raw, frame('hello', { role: 'relay', supported_versions: [2] }));
  assert.equal((await replies.next()).value.error.code, 'unsupported_schema_version');
  assert.equal((await replies.next()).done, true);
  raw.destroy();
});

test('event_read uses a scoped, frozen snapshot including hot and archived records and request bindings', async () => {
  const client = await connectKernel({ socketPath });
  try {
    await assert.rejects(client.request('event_read', { authority: { ...authority, computer_id: 'wrong' } }), /scope_denied/);
    const first = await client.request('event_read', { authority, limit: 1 });
    assert.equal(first.cursor_reset, true);
    assert.equal(first.snapshot.tasks[0].task_id, uid(3));
    const token = first.next_snapshot_token;
    await assert.rejects(client.request('event_read', { authority: { ...authority, device_id: 'other-owner' },
      snapshot_token: token }), /snapshot_token_expired/);
    const newFile = path.join(ledger, uid(8) + '.json');
    seed(newFile, addEvent(shadow(uid(8)), 'after-snapshot'));
    const last = await client.request('event_read', { authority, snapshot_token: token });
    assert.equal(last.cursor, first.cursor);
    assert.deepEqual(last.snapshot.tasks.map(task => [task.task_id, task.state, task.archived]), [
      [uid(4), 'UNCONFIRMED', false], [uid(5), 'UNCONFIRMED', true], [uid(7), 'SUCCEEDED', false],
    ]);
    assert.equal(last.snapshot.tasks[0].legacy.note, 'native_submit_unconfirmed');
    assert.deepEqual(last.snapshot.operations.map(op => [op.operation_id, op.state, op.legacy.state]),
      [[uid(20), 'SUCCEEDED', 'COMPLETED'], [uid(21), 'UNCONFIRMED', 'STARTED']]);
    assert(!JSON.stringify(last).includes('never transport output'));
    assert.equal(last.snapshot.request_bindings.length, 2);
    assert.equal(last.has_more, false);
    const since = await client.request('event_read', { authority, cursor: first.cursor });
    assert.equal(since.cursor_reset, false);
    assert.deepEqual(since.events.map(event => event.task_id), [uid(8)]);
    const scoped = await client.request('event_read', { authority: { ...authority, workspace_scope: project } });
    assert(!scoped.snapshot.tasks.some(task => task.task_id === uid(7)));
    const otherPrincipal = await client.request('event_read', { authority: { ...authority, principal_id: 'other' } });
    assert.deepEqual(otherPrincipal.snapshot.operations, []);
  } finally { client.close(); }
});

test('shadow diff matches relay list and get projections, including an explained archived list omission', async () => {
  const result = await kernelShadowDiff({ deviceId: owner, principalId: principal, socketPath });
  assert.deepEqual(result.differences, []);
  assert.deepEqual(result.shadow_issues, {});
  assert.deepEqual(result.expected, [{ task_id: uid(5), reason: 'archived_unknown_is_get_only' }]);
  assert.deepEqual(result.counts, { shadow_tasks: 5, relay_list_tasks: 4,
    shadow_operations: 2, shadow_request_bindings: 2 });
  for (const [file, bytes] of snapshotFiles) assert.equal(fs.readFileSync(file, 'utf8'), bytes, file);
});

test('SIGKILL leaves a recoverable socket and resets a previous generation cursor', async () => {
  const client = await connectKernel({ socketPath });
  const prior = await client.request('event_read', { authority });
  client.close();
  await halt('SIGKILL');
  assert.equal(fs.lstatSync(socketPath).isSocket(), true);
  kernel = launch();
  const next = await ready();
  try {
    assert.notEqual(next.hello.boot_generation, client.hello.boot_generation);
    const reset = await next.request('event_read', { authority, cursor: prior.cursor });
    assert.equal(reset.cursor_reset, true);
    assert.equal(reset.snapshot.tasks.length, prior.snapshot.tasks.length);
    const replay = await next.request('event_read', { authority, cursor: next.hello.boot_generation + ':0' });
    assert.equal(replay.events.find(event => event.task_id === uid(8)).occurrence, 'after-snapshot');
    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  } finally { next.close(); }
});

test('the kernel user unit starts the independent process with one-second unconditional recovery', () => {
  const service = renderService('kernel', { worktree: process.env.CANDIDATE });
  assert.match(service, /^ExecStart=.* server\/kernel\/index\.mjs$/m);
  assert.match(service, /^Restart=always$/m);
  assert.match(service, /^RestartSec=1s$/m);
  assert.doesNotMatch(service, /remote-agent\.service/);
});
