import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { addDevice, computerId } from '../../lib/auth.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { createRustTaskEvents } from '../../server/core/rust-events.mjs';
import { createRustMcpTaskPort } from '../../server/core/rust-mcp.mjs';
import { publishTaskEvent, signalNativeTaskChange } from '../../server/core/task-events.mjs';
import { outputPreview, storedTaskOutput } from '../../server/core/task-projection.mjs';
import { acpTaskPermission } from '../../server/drivers/shared/acp-task-view.mjs';
import { dispatchCompact } from '../../server/integrations/ra-mcp/compact.mjs';
import { createFixture } from '../contract/rust-fixture.mjs';

const home = homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
assert.match(path.basename(home), /^\.test-/);
const { device } = addDevice('AF628 isolated tracking');
const access = { device, client: 'af628-tracker', scope: 'ra:read ra:control' };

async function invoke(taskPort, action, params, options = {}, name = 'ra_read') {
  const packet = await dispatchCompact(access, name, { action, params }, { taskPort, ...options });
  assert.ok(!packet.isError, packet.content[0].text);
  return { row: toolPayload(packet), bytes: Buffer.byteLength(packet.content[0].text) };
}

function fixture() {
  let row = { task_id: randomUUID(), app: 'codex', project: home, state: 'RUNNING',
    phase: 'executing', thread_id: 'thread', window_id: 'backend', native_turn_id: 'turn',
    updated: 1, worker_result: { status: 'succeeded', source: 'worker', summary: 'work '.repeat(750) },
    worker_health: { phase: 'watching', reason: 'idle', since: 1, episode: 'one' } };
  const counts = { native: 0, stored: 0 };
  const port = {
    handles: () => true,
    async run() { counts.native++; return row; },
    async storedTask() { counts.stored++; return row; },
  };
  const patch = fields => { row = { ...row, ...fields }; };
  const event = (name, fields) => publishTaskEvent({ name, owner: device.id, taskId: row.task_id, ...fields });
  const native = (fields, windowId = row.window_id) => signalNativeTaskChange(row.app, row.thread_id, windowId, fields);
  const params = { task_id: row.task_id };
  const read = (args = {}, options) => invoke(port, 'get_task', { ...params, ...args }, options);
  return { params, port, read, patch, event, native, counts };
}

test('tracking comparison accounts for churn, native reads, and response bytes', async t => {
  const task = fixture();
  const responses = [await task.read()];
  const first = responses[0].row;
  const idle = await task.read({ if_version: first.version, wait_ms: 1250 });
  assert.equal(idle.row.unchanged, true);
  assert.equal(idle.row.timed_out, true);
  const idleNativeReads = task.counts.native - 1;
  const idleStoredReads = task.counts.stored;

  const started = performance.now();
  const stream = (async () => {
    for (let i = 1; i <= 8; i++) {
      await delay(125);
      task.patch({ updated: i + 1, progress: 'tokens '.repeat(i),
        worker_health: { phase: 'watching', reason: 'idle', since: i + 1, episode: 'sample-' + i } });
      task.native({ binding: {}, terminal: false, captureLocal: true });
    }
    task.patch({ state: 'COMPLETED', phase: 'finished', worker_result: undefined,
      worker_health: undefined, output_preview: { available: true, preview: 'done', truncated: false } });
    task.event('task.completed');
  })();
  let row = first;
  while (row.state !== 'COMPLETED') {
    assert(responses.length < 14, 'tracking loop produced too many replies');
    const reply = await task.read({ if_version: row.version, wait_ms: 2000 });
    responses.push(reply);
    row = reply.row;
  }
  await stream;
  const metrics = { tracking_calls: responses.length, tracking_payload_bytes: responses.reduce((total, reply) => total + reply.bytes, 0),
    first_running_bytes: responses[0].bytes, terminal_bytes: responses.at(-1).bytes,
    idle_payload_bytes: idle.bytes, idle_native_reads: idleNativeReads, idle_stored_reads: idleStoredReads,
    native_reads_total: task.counts.native, stored_reads_total: task.counts.stored,
    stream_ms: Math.round(performance.now() - started) };
  t.diagnostic(JSON.stringify(metrics));
  assert.equal(row.output_preview.preview, 'done');
  if (process.env.RD_TRACK_BEFORE === '1') {
    assert(responses.length > 2);
    assert(idleNativeReads >= 2);
  } else {
    assert.equal(responses.length, 2);
    assert(first.worker_result.summary === undefined && first.worker_health === undefined);
    assert(metrics.first_running_bytes < 700);
    assert.equal(idleNativeReads, 0);
    assert.equal(task.counts.native, 1);
  }
});

test('detail carries evidence and the long wait wakes on a gate or the selected approval', async () => {
  const task = fixture();
  const initial = await task.read({ detail: true });
  assert.equal(initial.row.native_turn_id, 'turn');
  assert.equal(initial.row.worker_result.summary.length, 3750);
  assert.equal((await task.read({ if_version: initial.row.version })).row.unchanged, undefined);

  const waitingGate = task.read({ wait_ms: 1500 });
  await delay(40);
  const beforeForeignEvent = task.counts.native;
  task.patch({ gate_pending: true });
  task.native({ terminal: true }, 'different-window');
  task.event('task.completed', { owner: 'other-device' });
  await delay(40);
  assert.equal(task.counts.native, beforeForeignEvent, 'foreign wakeups caused a native read');
  task.event('gate.requires_human');
  const gate = (await waitingGate).row;
  assert.equal(gate.gate_pending, true);
  assert.equal(gate.timed_out, undefined);
  assert.deepEqual(gate.next_call.arguments, { action: 'gate_status', params: task.params });

  task.patch({ gate_pending: false });
  const live = (await task.read()).row;
  const waitingApproval = task.read({ if_version: live.version, wait_ms: 1500 });
  await delay(30);
  task.patch({ state: 'WAITING', phase: 'waiting',
    pending: { id: 'approval-1', kind: 'permission', command: 'pwd' } });
  task.native({ captureLocal: true });
  const approval = (await waitingApproval).row;
  assert.equal(approval.state, 'WAITING');
  assert.equal(approval.pending.command, 'pwd');
  assert.equal(approval.next_call.arguments.params.request_id, 'approval-1');
  assert.equal((await task.read({ if_version: approval.version })).row.next_call.arguments.action, 'approve_task');
});

test('a real Core keeps the original ACP request while public MCP shows the permission once', async t => {
  const title = JSON.stringify({ action: 'review', file: 'approval-fixture.txt', reason: 'test '.repeat(30) });
  const request = acpTaskPermission({ title, command: 'pwd', options: [
    { optionId: 'allow', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' },
  ] }, 'permission-1', { requestId: 'permission-1', turnId: 'approval-turn', messageId: 'approval-message' });
  const pending = { ...request.native, kind: request.kind };
  assert.equal(pending.action, pending.permission);
  let approved;
  const rust = await createFixture({ transport: 'stdio', async driverRequest({ method, params }) {
    if (method === 'driver_report') return { accepted: true };
    const { task_id, operation_id, attempt_id, task } = params;
    const ids = { task_id, operation_id, attempt_id, exact: true, app: task.app, project_path: task.project,
      thread_id: 'approval-thread', window_id: '', native_request_id: task_id,
      native_message_id: 'approval-message', native_turn_id: 'approval-turn' };
    if (method === 'driver_execute' && params.action === 'approve_task') {
      approved = task.pending;
      return { ...ids, acknowledged: true, request_id: pending.id };
    }
    return approved ? { ...ids, state: 'COMPLETED', output: 'done' } : { ...ids, state: 'WAITING', pending };
  } });
  t.after(() => rust.close());
  const { listDevices } = await import('../../lib/auth.mjs');
  const caller = { ...access, device: listDevices().find(row => row.name === 'Core contract owner') };
  const taskPort = createRustMcpTaskPort({ request: rust.call }, computerId);
  async function call(name, args) {
    const packet = await dispatchCompact(caller, name, args, { taskPort });
    assert.ok(!packet.isError, packet.content[0].text);
    return toolPayload(packet);
  }
  const sent = await call('ra_control', { action: 'submit_task', params: { app: 'devin', project_path: rust.project,
    prompt: 'isolated approval', session_policy: 'new', client_request_id: 'isolated-approval' } });
  const params = { task_id: sent.task_id };
  const view = await call('ra_read', { action: 'get_task', params });
  const detail = await call('ra_read', { action: 'get_task', params: { ...params, detail: true } });
  const decision = { ...pending };
  delete decision.action;
  assert.deepEqual(detail.pending, pending);
  assert.deepEqual(view.pending, decision);
  assert.deepEqual(sent.result.pending, decision);
  const receipt = await call('ra_read', { action: 'operation_status', params: { operation_id: sent.operation_id } });
  assert.deepEqual(receipt.current_task.pending, decision);
  assert.equal(receipt.result?.pending, undefined);
  const evidence = await call('ra_read', { action: 'operation_status', params: { operation_id: sent.operation_id, detail: true } });
  assert.deepEqual(evidence.result.pending, pending);
  assert.deepEqual(evidence.current_task.pending, pending);
  assert.equal(view.next_call.arguments.params.request_id, pending.id);
  await call(view.next_call.name, view.next_call.arguments);
  assert.deepEqual(approved, pending);
  assert.equal((await call('ra_read', { action: 'get_task', params })).state, 'COMPLETED');
  const history = await call('ra_read', { action: 'operation_status', params: { operation_id: sent.operation_id } });
  assert.deepEqual(history.result.pending, decision);
  assert.equal(history.current_task.pending, undefined);
});

test('Codex approvals keep distinct labels and any scope missing from the bounded preview', async () => {
  const task = fixture();
  const params = { cwd: home, command: 'pwd', reason: 'a '.repeat(120) };
  const scope = JSON.stringify(params);
  const permissionKey = JSON.stringify({ id: 0, method: 'item/commandExecution/requestApproval', params });
  const pending = { id: 'permission-2', kind: 'permission', permission: 'commandExecution',
    action: 'command', command: params.command, scope, options: ['once', 'reject'] };
  task.patch({ state: 'WAITING', pending: { ...pending, permissionKey } });
  assert.deepEqual((await task.read()).row.pending, pending);
  assert.equal((await task.read({ detail: true })).row.pending.permissionKey, permissionKey);
  const incomplete = { ...pending, scope: scope.slice(0, 80), permissionKey };
  task.patch({ pending: incomplete });
  assert.deepEqual((await task.read()).row.pending, incomplete);
  task.patch({ pending: { ...pending, permissionKey: '{' } });
  assert.equal((await task.read()).row.pending.permissionKey, '{');
});

test('a task waiter rechecks authorization and cancels independently of the retry timer', async () => {
  const task = fixture();
  const { row } = await task.read();
  const controller = new AbortController();
  const options = { taskPort: task.port, signal: controller.signal };
  const argumentsFor = { action: 'get_task', params: { ...task.params, if_version: row.version, wait_ms: 2000 } };
  const waiting = dispatchCompact(access, 'ra_read', argumentsFor, options);
  await delay(20);
  controller.abort();
  assert.equal(toolPayload(await waiting).error, 'request_cancelled');

  let allowed = true;
  const revoked = dispatchCompact(access, 'ra_read', argumentsFor, { ...options, signal: undefined, authorized: () => allowed });
  await delay(20);
  allowed = false;
  assert.equal(toolPayload(await revoked).error, 'device_pairing_revoked');
});

test('missing native notifications fall back to a bounded observation', async () => {
  const previous = process.env.RA_TASK_TIMING;
  process.env.RA_TASK_TIMING = '{"task_observation_retry":80}';
  try {
    const task = fixture();
    const initial = await task.read();
    const waiting = task.read({ if_version: initial.row.version, wait_ms: 1500 });
    await delay(30);
    task.patch({ state: 'UNKNOWN', phase: 'unknown' });
    const { row } = await waiting;
    assert.equal(row.state, 'UNKNOWN');
    assert.equal(row.timed_out, undefined);
    assert.equal(task.counts.native, 2);
  } finally {
    if (previous === undefined) delete process.env.RA_TASK_TIMING;
    else process.env.RA_TASK_TIMING = previous;
  }
});

test('Rust task tracking returns a short result or a directly callable bounded output read', async t => {
  let output = 'native-short-output';
  let state = 'ACKNOWLEDGED';
  const rust = await createFixture({ transport: 'stdio', async driverRequest({ method, params }) {
    if (method === 'driver_report') return { accepted: true };
    const { task_id, operation_id, attempt_id, task } = params;
    if (method === 'driver_observe' && state === 'ACKNOWLEDGED') return { task_id, exact: false };
    return { task_id, operation_id, attempt_id, exact: true, app: task.app, project_path: task.project,
      thread_id: 'isolated-task-track', window_id: '', transport: 'opencode:api', native_request_id: task_id,
      native_message_id: 'isolated-native-message-' + task_id,
      state: method === 'driver_execute' ? 'ACKNOWLEDGED' : state, output };
  } });
  let events;
  t.after(async () => { events?.close(); await rust.close(); });
  const { listDevices } = await import('../../lib/auth.mjs');
  const owner = listDevices().find(row => row.name === 'Core contract owner');
  const caller = { ...access, device: owner };
  let observeRequests = 0;
  const runtime = { request(method, params) {
    if (method === 'get_task' && params.observe) observeRequests++;
    return rust.call(method, params);
  } };
  const port = createRustMcpTaskPort(runtime, computerId);
  events = await createRustTaskEvents(runtime, computerId());
  const call = async (action, params, name = 'ra_read') => {
    const packet = await dispatchCompact(caller, name, { action, params }, { taskPort: port });
    assert.ok(!packet.isError, packet.content[0].text);
    return toolPayload(packet);
  };
  async function submit(key) {
    const receipt = await call('submit_task', { app: 'opencode', project_path: rust.project,
      prompt: 'isolated tracking test', session_policy: 'new', client_request_id: key }, 'ra_control');
    assert.equal(receipt.state, 'ACKNOWLEDGED');
    return { task_id: receipt.task_id };
  }
  const shortTask = await submit('track-short');
  state = 'COMPLETED';
  const short = await call('get_task', { ...shortTask, wait_ms: 800, detail: true });
  assert.equal(short.state, 'COMPLETED');
  assert.equal(short.output_preview.preview, output);
  assert.equal(short.next_call, undefined);
  assert.match(short.native_message_id, /^isolated-native-message-/);
  const beforeTerminalRead = observeRequests;
  assert.equal((await call('get_task', { ...shortTask, detail: true, if_version: short.version })).unchanged, true);
  assert.equal(observeRequests, beforeTerminalRead);

  state = 'ACKNOWLEDGED';
  const longTask = await submit('track-long');
  const live = await call('get_task', longTask);
  const nativeReadsBeforeWait = observeRequests;
  const waiting = call('get_task', { ...longTask, if_version: live.version, wait_ms: 2200 });
  await delay(30);
  output = '截'.repeat(600) + 'tail';
  state = 'COMPLETED';
  const long = await waiting;
  assert.equal(long.state, 'COMPLETED');
  assert.equal(long.timed_out, undefined);
  assert.equal(observeRequests, nativeReadsBeforeWait, 'the Rust outbox wakes the original task without a second live read');
  assert.equal(long.output_preview.truncated, true);
  assert.equal(long.output_preview.preview, undefined);
  assert.deepEqual(long.next_call.arguments, { action: 'read_task_output', params: longTask });
  const extracted = await call(long.next_call.arguments.action, long.next_call.arguments.params);
  assert.equal(extracted.output, output);
  assert.equal(extracted.version, long.output_preview.version);
  const delta = await call('read_task_output', { ...longTask, if_version: extracted.version });
  assert.equal(delta.unchanged, true);
  assert.equal(delta.output, undefined);
  const detail = await call('get_task', { ...longTask, detail: true });
  assert.equal(detail.output_preview.preview, '截'.repeat(512));
});

test('a cancellation with a terminal output snapshot still exposes bounded extraction', async () => {
  const task = fixture();
  const row = { ...task.params, state: 'CANCELLED', output: 'λ'.repeat(800) };
  task.patch({ ...row, output_preview: outputPreview(storedTaskOutput(row)), next_action: 'review_cancellation' });
  const { row: result } = await task.read();
  assert.equal(result.next_action, 'review_cancellation');
  assert.equal(result.next_call.arguments.action, 'read_task_output');
});

test('an upstream retry wakes the first wait and remains versioned until recovery', async () => {
  const task = fixture();
  const reason = 'native_model_unavailable_retry';
  task.patch({ retry_reason: reason, waiting_reason: reason, next_action: 'await_task_update' });
  const {row} = await task.read({wait_ms: 500});
  assert.equal(row.waiting_reason, reason);
  assert.ok(!row.timed_out);
  assert.equal(row.next_call.arguments.params.if_version, row.version);
  const {row: idle} = await task.read({wait_ms: 40, if_version: row.version});
  assert.equal(idle.unchanged, true);
  task.patch({retry_reason: undefined, waiting_reason: undefined, next_action:'get_task'});
  const {row: recovered} = await task.read({wait_ms: 500, if_version: row.version});
  assert.ok(!recovered.unchanged && !recovered.timed_out);
  assert.equal(recovered.waiting_reason, undefined);
});
