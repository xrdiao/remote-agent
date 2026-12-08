import { seedExistingLedger } from '../contract/sqlite-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { data, device, home, id, launch, portOnLoopback, seed } from './fixtures/kernel-daemon.mjs';
import { renderService } from '../../scripts/deploy/render-service.mjs';

const root = path.join(data, 'ra-mcp-tasks-v1');
const task = (n, extra = {}) => ({ task_id: id(n), device, project: home, app: 'codex',
  prompt: 'fixture', state: 'COMPLETED', created: 20, updated: 30, ...extra });
let server;

test('one daemon serves HTTP and denies a second writer for the same state directory', async t => {
  const isolated = fs.mkdtempSync(path.join(home, 'single-writer-'));
  const first = launch(t, await portOnLoopback(), { root: isolated });
  await first.ready();
  assert.deepEqual((await first.http('/url.json')).body, { self: true });
  const duplicate = launch(t, await portOnLoopback(), { credentials: false, root: isolated });
  const [code] = await duplicate.exited;
  assert.notEqual(code, 0);
  assert.match(duplicate.log(), /kernel_data_directory_already_in_use/);
  assert.deepEqual((await first.http('/url.json')).body, { self: true });
});

test('authenticated HTTP filters hot tasks, rejects other owners, and reads the archived receipt', async t => {
  seed(path.join(root, id(1) + '.json'), task(1));
  seed(path.join(root, id(2) + '.json'), task(2, { device: 'different-device' }));
  seed(path.join(root, 'archive-unknown-v1', id(4) + '.json'), task(4, { state: 'UNKNOWN' }));
  const archived = path.join(data, 'ra-mcp-operations-archive-v1', '00', id(3) + '.json');
  const receipt = { id: id(3), name: 'submit_task', device, hash: 'a'.repeat(64), at: 20, state: 'COMPLETED', task_id: id(1) };
  seed(archived, receipt);
  seed(archived + '.receipt', receipt);
  seedExistingLedger(data, ledger => {
    ledger.task(task(1));
    ledger.task(task(2, { device: 'different-device' }));
    ledger.task(task(4, { state: 'UNKNOWN' }), true);
    ledger.operation(receipt);
  });
  server = launch(t, await portOnLoopback());
  await server.ready();
  const list = await server.mcp('list_tasks', { app: 'codex', limit: 10 });
  assert(list.tasks.some(row => row.task_id === id(1)));
  assert(!list.tasks.some(row => row.task_id === id(2) || row.task_id === id(4)));
  const foreign = await server.mcp('get_task', { task_id: id(2) });
  assert.equal(foreign.error, 'task_not_found');
  const original = await server.mcp('operation_status', { operation_id: id(3) });
  assert.equal(original.operation_id, id(3));
});

test('direct list and get agree on public state, with archived UNKNOWN retained for exact lookup', async t => {
  const file = path.join(root, 'archive-unknown-v1', id(4) + '.json');
  const bytes = fs.readFileSync(file);
  const current = launch(t, await portOnLoopback());
  await current.ready();
  const listed = (await current.mcp('list_tasks', { app: 'codex' })).tasks.find(row => row.task_id === id(1));
  const hot = await current.mcp('get_task', { task_id: id(1) });
  const cold = await current.mcp('get_task', { task_id: id(4), detail: true });
  assert.equal(listed.state, hot.state);
  assert.equal(cold.state, 'UNKNOWN');
  assert.equal(cold.archived, true);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('SIGKILL releases the same HTTP endpoint and an operation replay retains its ID and single effect', async t => {
  const port = await portOnLoopback();
  const first = launch(t, port);
  await first.ready();
  const params = { cwd: home, command: "printf 'once\\n' >> kill.log", client_request_id: 'kill-stable' };
  const sent = await first.mcp('run_command', params, 'ra_control');
  assert.equal(sent.state, 'SUCCEEDED');
  const [, signal] = await first.stop('SIGKILL');
  assert.equal(signal, 'SIGKILL');
  const recovered = launch(t, port, { credentials: false });
  await recovered.ready();
  const queried = await recovered.mcp('operation_status', { action: 'run_command', client_request_id: 'kill-stable' });
  assert.equal(queried.operation_id, sent.operation_id);
  const repeated = await recovered.mcp('run_command', params, 'ra_control');
  assert.equal(repeated.operation_id, sent.operation_id);
  assert.equal(fs.readFileSync(path.join(home, 'kill.log'), 'utf8'), 'once\n');
});

test('the systemd unit starts the kernel with one-second unconditional recovery', () => {
  const unit = renderService('kernel', { node: process.execPath, worktree: process.env.CANDIDATE,
    launcher: path.join(process.env.CANDIDATE, 'scripts/deploy/service-env.mjs'), config: path.join(data, 'deployment.json') });
  assert.match(unit, /" kernel "/);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^RestartSec=1s$/m);
});
