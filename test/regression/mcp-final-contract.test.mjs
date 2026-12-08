import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addDevice, DATA_DIR } from '../../lib/auth.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { catalogActionDescriptions, dispatchCompact, eventToolDefinitions, forwardedToolDefinitions,
  hubToolDefinitions } from '../../server/integrations/ra-mcp/compact.mjs';
import { dispatchHubFrame } from '../../server/integrations/ra-mcp/hub-adapter.mjs';
import { REQUEST_BINDING_DIR, writeOperationRecord } from '../../server/integrations/ra-mcp/operation-archive.mjs';
import { getStoredTask, taskOutputPreview } from '../../server/integrations/ra-mcp/tasks.mjs';
import { runTool } from '../../server/integrations/ra-mcp/tools.mjs';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
assert.match(path.basename(home), /^\.test-/);
const { device } = addDevice('Final MCP contract');
const access = { device, client: 'public-final-contract', scope: 'ra:read ra:control' };
const eventCall = async () => { throw Error('fixture must not create event subscriptions'); };
const local = (tool, action, params = {}, options = {}) =>
  dispatchCompact(access, tool, { action, params }, { eventCall, ...options });
const read = (action, params) => local('ra_read', action, params).then(toolPayload);
const write = (action, params) => local('ra_control', action, params).then(toolPayload);
const removed = {
  ra_read: ['list_agents', 'list_dispatch_capacity', 'read_task_diagnostics', 'list_task_unknown_sources',
    'read_session_summary', 'read_session_setting', 'read_session_queue', 'list_session_actions'],
  ra_control: ['create_task', 'start_task', 'reconcile_task', 'reconcile_operation'],
};
const removedActions = Object.values(removed).flat();
function assertPublicGuidance(result) {
  const suggestions = [result.hint, result.next_action, result.recovery?.action].filter(Boolean).join(' ');
  for (const action of removedActions) assert(!new RegExp('\\b' + action + '\\b').test(suggestions), suggestions);
}
const taskLedger = path.join(DATA_DIR, 'ra-mcp-tasks-v1');
const ids = {
  legacy: randomUUID(), wait: randomUUID(), unknown: randomUUID(), complete: randomUUID(),
  cancelled: randomUUID(), failed: randomUUID(),
};
const baseTask = { app: 'agy', device: device.id, project: home, project_scope: home, prompt: 'isolated fixture',
  created: Date.now(), updated: Date.now(), when: 'idle', thread_id: '', window_id: '', mode: 'new_native_session' };
fs.mkdirSync(taskLedger, { recursive: true });
for (const [key, fields] of Object.entries({
  wait: { state: 'WAITING', pending: { kind: 'permission', id: 'fixture-approval' } },
  unknown: { state: 'UNKNOWN', note: 'native_submit_unconfirmed' },
  complete: { state: 'COMPLETED', output: 'fixture terminal output' },
  cancelled: { state: 'CANCELLED', note: 'native_turn_interruption_confirmed' },
  failed: { state: 'FAILED', error: 'agy_wrapper_unavailable' },
})) {
  const task_id = ids[key];
  fs.writeFileSync(path.join(taskLedger, task_id + '.json'), JSON.stringify({ ...baseTask, ...fields, task_id }));
}

test('the public catalog and detailed describe share the exact callable action boundary', async () => {
  for (const tools of [eventToolDefinitions, hubToolDefinitions, forwardedToolDefinitions]) {
    assert.deepEqual(tools.map(tool => tool.name), ['ra_read', 'ra_control']);
    const records = catalogActionDescriptions(tools);
    for (const tool of tools) {
      const actions = tool.inputSchema.properties.action.enum;
      assert.deepEqual(actions.filter(action => removed[tool.name].includes(action)), []);
      for (const action of actions) {
        const schema = records.find(row => row.action === action)?.inputSchema;
        assert(schema, action);
        if (tool.name === 'ra_control') {
          assert(schema.required.includes('client_request_id'), action);
          assert(!Object.hasOwn(schema.properties, 'operation_id'), action);
        }
      }
    }
  }

  for (const [tool, actions] of Object.entries(removed)) {
    for (const action of actions) {
      const description = await read('describe', { action, detail: true });
      assert.equal(description.error, 'unknown_action', action);
      const direct = await local(tool, action);
      assert.equal(direct.isError, true, action);
      assert.equal(toolPayload(direct).error, 'unknown_action', action);
      const target = await dispatchHubFrame({ type: 'call', tool, arguments: { action, params: {} } },
        { access, authorized: () => true });
      assert.equal(target.error || toolPayload(target.result)?.error, 'unsupported_tool_action', action);
    }
  }
  const quick = await read('describe', {});
  assert(quick.quick_start.every(({ action }) => !removedActions.includes(action)));
  const session = (await read('describe', { action: 'read_session', detail: true })).inputSchema;
  assert.deepEqual(session.properties.view.enum, ['history', 'summary', 'settings', 'queue', 'actions']);
  assert(!Object.hasOwn(session.properties, 'summary'));
  const retry = await read('describe', { action: 'retry_task', detail: true });
  assert.doesNotMatch(retry.description, /\bstart_task\b/);
  const submit = (await read('describe', { action: 'submit_task', detail: true })).inputSchema;
  assert.deepEqual(submit.allOf[0].anyOf, [{ required: ['app', 'project_path'] }, { required: ['continue_task_id'] }]);
  assert(!Object.hasOwn(submit.properties, 'new_session'));

  let forwarded = 0;
  const pairedHub = { invokePeer() { forwarded++; throw Error('unexpected internal action forwarding'); } };
  const computer_id = '1234567890abcdef';
  for (const [tool, actions] of Object.entries(removed)) {
    for (const action of actions) {
      const response = await dispatchCompact(access, tool, { action, computer_id, params: {} }, { pairedHub });
      assert(response.isError, action);
      assert(['unknown_action', 'unsupported_peer_action'].includes(toolPayload(response).error), action);
    }
  }
  assert.equal(forwarded, 0);
});

test('public writes require caller request identity and removed parameter aliases are rejected', async () => {
  const file = { path: 'identity.txt', content: 'one write' };
  const missing = await write('create_file', file);
  assert.equal(missing.error, 'client_request_id_required');
  const explicit = await write('create_file', { ...file, operation_id: randomUUID(), client_request_id: 'public-identity' });
  assert.deepEqual([explicit.error, explicit.fields], ['invalid_args', ['operation_id']]);
  assert(!fs.existsSync(path.join(home, file.path)));
  const params = { ...file, client_request_id: 'public-identity' };
  const accepted = await write('create_file', params);
  assert.equal(accepted.state, 'SUCCEEDED');
  assert.equal((await write('create_file', { ...params, path: path.join(home, file.path) })).operation_id, accepted.operation_id);
  const conflict = await write('create_file', { ...params, content: 'different' });
  assert.equal(conflict.error, 'operation_id_conflict');
  assertPublicGuidance(conflict);
  for (const ref of [{ operation_id: accepted.operation_id }, { action: 'create_file', client_request_id: params.client_request_id }])
    assert.equal((await read('operation_status', ref)).operation_id, accepted.operation_id);
  const address = { app: 'agy', project_path: home, thread_id: randomUUID() };
  assert.deepEqual((await read('read_session', { ...address, summary: true })).fields, ['summary']);
  assert.equal((await read('read_session', { ...address, view: 'settings' })).error, 'invalid_kind');
  assert.equal((await read('read_session', { ...address, view: 'actions', limit: 1 })).error, 'invalid_view');
  const obsolete = await write('submit_task', { app: 'agy', project_path: home, prompt: 'fixture',
    client_request_id: 'no-new-session-alias', new_session: true });
  assert.deepEqual([obsolete.error, obsolete.fields], ['invalid_args', ['new_session']]);
});

test('phone and event control take caller request IDs while receipts keep server IDs', async () => {
  const phone = { phone_id: '1234abcd' };
  assert.equal((await write('phone_release_lease', phone)).error, 'client_request_id_required');
  const rejectedPhone = await write('phone_release_lease', {
    ...phone, client_request_id: 'phone-id-validation', operation_id: randomUUID(),
  });
  assert.deepEqual([rejectedPhone.error, rejectedPhone.fields], ['invalid_args', ['operation_id']]);

  const action = 'update_event_subscription';
  const params = { action: 'subscribe', name: 'task.completed', project_path: home };
  let updates = 0;
  const event = args => local('ra_control', action, args, { eventCall: async (name, input) => {
    assert.equal(name, action);
    assert.equal(input.project_path, home);
    updates++;
    return { id: 'sub_' + '1'.repeat(64) };
  }}).then(toolPayload);
  assert.equal((await event(params)).error, 'client_request_id_required');
  const withIdentity = { ...params, client_request_id: 'subscribe-once' };
  assert.deepEqual((await event({ ...withIdentity, operation_id: randomUUID() })).fields, ['operation_id']);
  assert.equal(updates, 0);
  const original = await event(withIdentity);
  assert.equal(original.state, 'SUCCEEDED', JSON.stringify(original));
  assert.equal((await event(withIdentity)).operation_id, original.operation_id);
  const recovered = await read('operation_status', { action, client_request_id: withIdentity.client_request_id });
  assert.equal(recovered.operation_id, original.operation_id);
  assert.equal(updates, 1);
});

test('an existing historical action remains addressable through both receipt selectors', async () => {
  const client_request_id = 'historical-create-only';
  const created = await runTool(device, access.scope, 'create_task', {
    app: 'agy', project_path: home, prompt: 'historical create only', operation_id: ids.legacy,
  }, { compact: true, sessionPolicy: 'new', controllerClient: access.client });
  assert.equal(created.state, 'QUEUED');
  // Persist the prior public binding format for a receipt whose write action is now internal.
  const hash = createHash('sha256').update(JSON.stringify([
    'remote-agent-mcp-operation-v2', access.client, device.id, 'create_task', client_request_id,
  ])).digest('hex');
  fs.mkdirSync(REQUEST_BINDING_DIR, { recursive: true });
  fs.writeFileSync(path.join(REQUEST_BINDING_DIR, hash), JSON.stringify({ id: ids.legacy, fingerprint: '0'.repeat(64) }));
  for (const ref of [{ operation_id: ids.legacy }, { action: 'create_task', client_request_id }]) {
    const original = await read('operation_status', ref);
    assert.equal(original.operation_id, ids.legacy);
    assert.equal(original.task_id, created.result.task_id);
    assert.equal(original.current_task.state, 'QUEUED');
    assert.notEqual(original.current_task.next_action, 'start_task');
  }
});

test('retry watches original terminal proof and creates just one attempt on its stable request ID', async t => {
  const oldBin = process.env.RA_AGY_BIN;
  process.env.RA_AGY_BIN = path.join(home, 'missing-agy-wrapper');
  t.after(() => {
    if (oldBin === undefined) delete process.env.RA_AGY_BIN;
    else process.env.RA_AGY_BIN = oldBin;
  });
  const initialLedger = fs.readdirSync(taskLedger).sort();
  for (const key of ['unknown', 'wait', 'complete']) {
    const rejected = await write('retry_task', { task_id: ids[key], client_request_id: 'reject-' + key });
    assert.equal(rejected.error, 'task_retry_not_safe', key);
    assertPublicGuidance(rejected);
    assert.deepEqual(fs.readdirSync(taskLedger).sort(), initialLedger, key);
  }
  for (const key of ['failed', 'cancelled']) {
    const params = { task_id: ids[key], client_request_id: 'retry-' + key, detail: true };
    const attempt = await write('retry_task', params);
    assert(attempt.task_id && attempt.task_id !== ids[key], JSON.stringify(attempt));
    assert.equal(attempt.result.retry_of, ids[key]);
    assert.equal(attempt.state, 'FAILED', 'fixture attempts native preflight and the isolated wrapper is missing');
    assert.equal(attempt.result.error, 'agy_wrapper_unavailable');
    assert.equal((await write('retry_task', params)).task_id, attempt.task_id);
    const original = await read('get_task', { task_id: ids[key] });
    assert.equal(original.state, key.toUpperCase());
    const recovery = await read('operation_status', { action: 'retry_task', client_request_id: params.client_request_id, detail: true });
    assert.equal(recovery.operation_id, attempt.operation_id);
    assert.equal(recovery.current_task.retry_of, ids[key]);
  }
});

test('waiting and unknown retain their original identities and public suggestions, and terminal output is conditional', async () => {
  const { tasks } = await read('list_tasks', { app: 'agy' });
  const pending = tasks.find(row => row.task_id === ids.wait);
  assert.deepEqual([pending.state, pending.pending.kind, pending.pending.id], ['WAITING', 'permission', 'fixture-approval']);
  const unknown = await read('get_task', { task_id: ids.unknown, detail: true });
  assert.equal(unknown.state, 'UNKNOWN');
  assert.equal(unknown.task_id, ids.unknown);
  assert.equal(unknown.occupancy_release, undefined);
  for (const task of [unknown, pending]) assertPublicGuidance(task);
  const terminal = await read('get_task', { task_id: ids.complete });
  assert.equal(terminal.state, 'COMPLETED');
  assert.match(JSON.stringify(terminal.output_preview), /fixture terminal output/);
  const output = await read('read_task_output', { task_id: ids.complete, detail: true });
  const repeated = await read('read_task_output', { task_id: ids.complete, if_version: output.version });
  assert.equal(repeated.unchanged, true);
  assert.equal(repeated.output, undefined);
});

test('a native cancellation acknowledgement stays actionable when the Task is still UNKNOWN', async () => {
  const action = 'cancel_task';
  for (const acknowledged of [true, false]) {
    const task_id = randomUUID(), operation_id = randomUUID();
    const client_request_id = 'historical-cancel-' + acknowledged;
    const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
    const result = { task_id, state: 'UNKNOWN', cancel_operation_id: operation_id, cancel_acknowledged: acknowledged };
    fs.writeFileSync(path.join(taskLedger, task_id + '.json'), JSON.stringify({ ...baseTask, ...result, app: 'opencode' }));
    writeOperationRecord(operation_id, { id: operation_id, name: action, device: device.id,
      controller_client: access.client, hash: digest([device.id, action, { task_id, operation_id }]),
      task_id, state: 'UNKNOWN', completedAt: Date.now(), result }, true);
    const binding = digest(['remote-agent-mcp-operation-v2', access.client, device.id, action, client_request_id]);
    fs.mkdirSync(REQUEST_BINDING_DIR, { recursive: true });
    fs.writeFileSync(path.join(REQUEST_BINDING_DIR, binding), JSON.stringify({ id: operation_id, fingerprint: digest([{ task_id }]) }));
    const expected = acknowledged ? 'ACKNOWLEDGED' : 'UNKNOWN';
    const replay = await local('ra_control', action, { task_id, client_request_id, detail: true });
    assert.equal(Boolean(replay.isError), !acknowledged);
    const projected = toolPayload(replay);
    assert.equal(projected.operation_id, operation_id);
    assert.equal(projected.state, expected);
    assert.equal(projected.result.state, 'UNKNOWN');
    const recovered = await read('operation_status', { action, client_request_id, detail: true });
    assert.equal(recovered.state, expected);
    assert.equal(recovered.current_task.state, 'UNKNOWN');
    assert.equal(recovered.result.cancel_acknowledged, acknowledged);
  }
});

test('only current task reads act on a complete output preview from the same snapshot', async () => {
  const lengths = [12, 0, 1537, 16000];
  for (const length of lengths) {
    const task_id = randomUUID(), operation_id = randomUUID();
    const hash = createHash('sha256').update(operation_id).digest('hex');
    const output = 'A'.repeat(length);
    const ledger = { ...baseTask, task_id, operation_id, operation_input_sha256: hash, state: 'COMPLETED', output };
    fs.writeFileSync(path.join(taskLedger, task_id + '.json'), JSON.stringify(ledger));
    writeOperationRecord(operation_id, { id: operation_id, hash, device: device.id, controller_client: access.client,
      name: 'submit_task', state: 'ACKNOWLEDGED', task_id,
      result: { task_id, state: 'ACKNOWLEDGED', next_action: 'get_task' } }, true);
    const expected = length === 12 ? 'verify_included_output' : 'read_task_output';
    for (const detail of [false, true]) {
      const task = await read('get_task', { task_id, detail });
      const receipt = await read('operation_status', { operation_id, detail });
      assert.equal(receipt.state, 'ACKNOWLEDGED');
      assert.equal(receipt.result.next_action, 'get_task');
      for (const view of [task, receipt.current_task]) {
        assert.equal(view.state, 'COMPLETED');
        assert.equal(view.next_action, expected);
        assert.equal(view.output_preview.available, length > 0);
        if (length) {
          assert.equal(view.output_preview.truncated, length > 1536);
          assert.equal(view.output_preview.stored_at_limit, length === 16000);
        }
      }
    }
    const same = getStoredTask(device, task_id);
    assert.equal(taskOutputPreview(device, { ...same, output: 'changed within the same millisecond' }), undefined);
    assert.equal(taskOutputPreview(device, { ...same, updated: same.updated + 1 }), undefined);
    assert.equal(same.next_action, 'verify_task_output');
    const stored = await read('read_task_output', { task_id });
    assert.equal(stored.next_action, 'verify_task_output');
  }
  const brief = await read('get_task', { task_id: ids.complete, wait_ms: 1000 });
  assert.equal(brief.next_action, 'verify_included_output');
  assert.equal((await read('get_task', { task_id: ids.failed })).next_action, 'review_failure');
  assert.equal((await read('get_task', { task_id: ids.cancelled })).next_action, 'review_cancellation');
});
