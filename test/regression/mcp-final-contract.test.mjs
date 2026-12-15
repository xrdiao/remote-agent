import { seedExistingLedger } from '../contract/sqlite-fixture.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { addDevice, computerId, DATA_DIR } from '../../lib/auth.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { catalogActionDescriptions, dispatchCompact, eventToolDefinitions, forwardedToolDefinitions,
  hostToolSurface, hubToolDefinitions } from '../../server/integrations/ra-mcp/compact.mjs';
import { dispatchHubFrame } from '../../server/integrations/ra-mcp/hub-adapter.mjs';
import { REQUEST_BINDING_DIR } from '../../server/core/operation-archive.mjs';
import { matchingTaskOutputPreview, storedTaskOutput, storedTaskView } from '../../server/core/task-projection.mjs';
import { createRustMcpTaskPort } from '../../server/core/rust-mcp.mjs';
import { installRustHostJournal } from '../../server/core/rust-host-journal.mjs';
import { rustDriverHandler } from '../../server/core/rust-driver-host.mjs';
import { createFixture } from '../contract/rust-fixture.mjs';
import { startSelfAdaptation } from '../../server/core/self-adaptation.mjs';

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
const rows = { tasks: [], operations: [], bindings: [] };
const ids = {
  legacy: randomUUID(), wait: randomUUID(), unknown: randomUUID(), complete: randomUUID(),
  cancelled: randomUUID(), interrupted: randomUUID(), failed: randomUUID(),
};
const baseTask = { app: 'agy', device: device.id, project: home, project_scope: home, prompt: 'isolated fixture',
  created: Date.now(), updated: Date.now(), when: 'idle', thread_id: '', window_id: '', mode: 'new_native_session' };
for (const [key, fields] of Object.entries({
  wait: { state: 'WAITING', pending: { kind: 'permission', id: 'fixture-approval' } },
  unknown: { state: 'UNKNOWN', note: 'native_submit_unconfirmed' },
  complete: { state: 'COMPLETED', output: 'fixture terminal output' },
  cancelled: { state: 'CANCELLED', note: 'native_turn_interruption_confirmed' },
  interrupted: { state: 'CANCELLED', cancel_operation_id: randomUUID(), worker_native_state: 'CANCELLED' },
  failed: { state: 'FAILED', error: 'agy_wrapper_unavailable' },
})) {
  const task_id = ids[key];
  rows.tasks.push({ ...baseTask, ...fields, task_id });
}

test('list_files returns globally sorted pages through the public contract', async () => {
  const directory = path.join(home, 'paging');
  fs.mkdirSync(directory);
  const names = ['zeta', 'beta', 'Alpha', 'epsilon', 'delta', 'Beta', 'gamma', 'eta'];
  for (const name of names) fs.writeFileSync(path.join(directory, name), name);
  const seen = [];
  let cursor;
  do {
    const page = await read('list_files', { path: 'paging', limit: 3, ...(cursor && { cursor }) });
    assert.equal(page.error, undefined, JSON.stringify(page));
    assert(page.entries.length <= 3);
    seen.push(...page.entries.map(row => row.name));
    cursor = page.next_cursor;
    assert.equal(page.truncated, Boolean(cursor));
  } while (cursor);
  assert.deepEqual(seen, names.sort());
});

test('the public catalog and detailed describe share the exact callable action boundary', async () => {
  for (const tools of [eventToolDefinitions, hubToolDefinitions, forwardedToolDefinitions,
      hostToolSurface(new Set(['read_file', 'run_command']))]) {
    assert.deepEqual(tools.map(tool => tool.name), ['ra_read', 'ra_control']);
    const records = catalogActionDescriptions(tools);
    for (const tool of tools) {
      const actions = tool.inputSchema.properties.action.enum;
      for (const [signature, action] of tool.description.matchAll(/\b([a-z]+(?:_[a-z]+)+|describe)\(/g))
        assert(actions.includes(action), signature);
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
      assert.equal(description.status, 'retired', action);
      assert(description.replacement && description.hint);
      assert.equal(description.next_call.name, 'ra_read');
      assert.equal((await read('describe', { action: description.replacement })).action, description.replacement);
      const direct = await local(tool, action);
      assert.equal(direct.isError, false, action);
      assert.deepEqual(toolPayload(direct), description);
      const target = await dispatchHubFrame({ type: 'call', tool, arguments: { action, params: {} } },
        { access, authorized: () => true });
      assert.deepEqual(toolPayload(target.result), description);
    }
  }
  const quick = await read('describe', {});
  assert(quick.quick_start.every(({ action }) => !removedActions.includes(action)));
  for (const { action, inputSchema } of catalogActionDescriptions(eventToolDefinitions)) {
    const description = await read('describe', { action });
    if (description.error === 'unknown_action') continue;
    assert.deepEqual(description.required, inputSchema.required, action);
    assert.deepEqual(description.optional, Object.keys(inputSchema.properties)
      .filter(key => !inputSchema.required.includes(key)), action);
  }
  const submitGuide = await read('describe', { action: 'submit_task' });
  assert.match(submitGuide.description, /omit approval_mode/);
  assert.match(submitGuide.description, /Do not combine continue_task_id with session_policy=new/);
  const settingsGuide = await read('describe', { action: 'read_session' });
  assert.match(settingsGuide.description, /kind is required/);
  const directReceipt = (await read('describe', { action: 'operation_status', detail: true })).inputSchema;
  assert(Object.hasOwn(directReceipt.properties, 'issue_receipt_ticket'));
  for (const tools of [hubToolDefinitions, forwardedToolDefinitions]) {
    const entry = catalogActionDescriptions(tools).find(row => row.action === 'operation_status');
    for (const field of ['issue_receipt_ticket', 'issue_cancel_ticket', 'prepare_write', 'task_id'])
      assert(!Object.hasOwn(entry.inputSchema.properties, field), field);
    assert(Object.hasOwn(entry.inputSchema.properties, 'receipt_ticket'));
    assert.equal(entry.inputSchema.oneOf.length, 3);
    assert.match(entry.description, /Ticket issuance is direct-only/);
  }
  assert.deepEqual(submitGuide.conditions.allOf[0].anyOf, [{ required: ['app', 'project_path'] }, { required: ['continue_task_id'] }, { required: ['session_id'] }]);
  const wrong = toolPayload(await local('ra_control', 'send_terminal', {
    terminal_id: 'fixture', input: 'text', client_request_id: 'wrong-terminal-argument',
  }));
  assert.equal(wrong.error, 'invalid_args');
  assert.deepEqual(wrong.allowed_fields, ['terminal_id', 'command', 'client_request_id']);
  assert.deepEqual(wrong.required_fields, ['terminal_id', 'command', 'client_request_id']);
  assert.equal(wrong.next_action, undefined);
  const session = (await read('describe', { action: 'read_session', detail: true })).inputSchema;
  assert.deepEqual(session.properties.view.enum, ['history', 'summary', 'settings', 'queue', 'actions']);
  assert(!Object.hasOwn(session.properties, 'summary'));
  const retry = await read('describe', { action: 'retry_task', detail: true });
  assert.doesNotMatch(retry.description, /\bstart_task\b/);
  const submit = (await read('describe', { action: 'submit_task', detail: true })).inputSchema;
  assert.deepEqual(submit.allOf[0].anyOf, [{ required: ['app', 'project_path'] }, { required: ['continue_task_id'] }, { required: ['session_id'] }]);
  assert(!Object.hasOwn(submit.properties, 'new_session'));

  let forwarded = 0;
  const pairedHub = { invokePeer() { forwarded++; throw Error('unexpected internal action forwarding'); } };
  const computer_id = '1234567890abcdef';
  for (const [tool, actions] of Object.entries(removed)) {
    for (const action of actions) {
      const response = await dispatchCompact(access, tool, { action, computer_id, params: {} }, { pairedHub });
      assert.equal(response.isError, false, action);
      assert.equal(toolPayload(response).status, 'retired', action);
      assert.equal(toolPayload(response).next_call.name, 'ra_read');
    }
  }
  assert.equal(forwarded, 0);
});

test('public writes require caller request identity and removed parameter aliases are rejected', async () => {
  const file = { path: 'identity.txt', content: 'one write' };
  const missing = await write('create_file', file);
  assert.equal(missing.error, 'client_request_id_required');
  const explicit = await write('create_file', { ...file, operation_id: randomUUID(), client_request_id: 'public-identity-rejected' });
  assert.deepEqual([explicit.error, explicit.fields], ['invalid_args', ['operation_id']]);
  assert(!fs.existsSync(path.join(home, file.path)));
  assert.equal((await read('operation_status', { action: 'create_file', client_request_id: 'public-identity-rejected' })).state, 'FAILED');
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
  const pagination = await read('read_session', { ...address, view: 'summary', limit: 1, before: 'cursor' });
  assert.deepEqual([pagination.error, pagination.fields], ['invalid_view', ['before', 'limit']]);
  assert.deepEqual(pagination.next_call, { name: 'ra_read', arguments: { action: 'read_session', params: { ...address, view: 'summary' } } });
  const invalidCheck = await read('list_app_capabilities', { app: 'codex', settings_check: { unknown: 'value' } });
  assert.deepEqual([invalidCheck.error, invalidCheck.fields], ['invalid_args', ['settings_check']]);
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
  assert.deepEqual((await event({ ...withIdentity, client_request_id: 'subscribe-rejected', operation_id: randomUUID() })).fields, ['operation_id']);
  assert.equal(updates, 0);
  const original = await event(withIdentity);
  assert.equal(original.state, 'SUCCEEDED', JSON.stringify(original));
  assert.equal((await event(withIdentity)).operation_id, original.operation_id);
  const recovered = await read('operation_status', { action, client_request_id: withIdentity.client_request_id });
  assert.equal(recovered.operation_id, original.operation_id);
  assert.equal(updates, 1);
});

const legacyRequestId = 'historical-create-only';
const legacyTask = randomUUID();
const legacyHash = '0'.repeat(64);
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function seedTaskReceipt(task, receipt, clientRequestId, fingerprint) {
  rows.tasks.push(task);
  rows.operations.push({ ...receipt, task_id: task.task_id, device: device.id,
    controller_client: access.client, at: Date.now() });
  if (clientRequestId) {
    const key = digest(['remote-agent-mcp-operation-v2', access.client, device.id, receipt.name, clientRequestId]);
    rows.bindings.push([key, { id: receipt.id, fingerprint }]);
  }
}

const historicalCancels = [true, false].map(acknowledged => ({
  acknowledged, task_id: randomUUID(), operation_id: randomUUID(), client_request_id: 'historical-cancel-' + acknowledged,
}));
const previewCases = [12, 0, 1537, 16000].map(length => ({ length, task_id: randomUUID(), operation_id: randomUUID() }));
let historicalCore, historicalTaskPort;
test.after(() => historicalCore?.close());

async function historicalPort() {
  if (historicalTaskPort) return historicalTaskPort;
  seedTaskReceipt({ ...baseTask, task_id: legacyTask, operation_id: ids.legacy, operation_input_sha256: legacyHash,
    state: 'QUEUED' }, { id: ids.legacy, name: 'create_task', hash: legacyHash, state: 'QUEUED',
      result: { task_id: legacyTask, state: 'QUEUED' } }, legacyRequestId, legacyHash);
  for (const { acknowledged, task_id, operation_id, client_request_id } of historicalCancels) {
    const result = { task_id, state: 'UNKNOWN', cancel_operation_id: operation_id, cancel_acknowledged: acknowledged };
    seedTaskReceipt({ ...baseTask, ...result, app: 'opencode' }, { id: operation_id, name: 'cancel_task',
      hash: digest([device.id, 'cancel_task', { task_id, operation_id }]),
      state: 'UNKNOWN', completedAt: Date.now(), result }, client_request_id, digest([{ task_id }]));
  }
  for (const item of previewCases) {
    const { length, task_id, operation_id } = item;
    const hash = createHash('sha256').update(operation_id).digest('hex');
    item.ledger = { ...baseTask, task_id, operation_id, operation_input_sha256: hash,
      state: 'COMPLETED', output: 'A'.repeat(length) };
    seedTaskReceipt(item.ledger, { id: operation_id, hash, name: 'submit_task', state: 'ACKNOWLEDGED',
      result: { task_id, state: 'ACKNOWLEDGED', next_action: 'get_task' } });
  }
  seedExistingLedger(DATA_DIR, ledger => {
    rows.tasks.forEach(row => ledger.task(row));
    rows.operations.forEach(row => ledger.operation(row));
    rows.bindings.forEach(args => ledger.binding(...args));
  });
  const host = rustDriverHandler((method, input) => historicalCore.call(method, input), () => true);
  historicalCore = await createFixture({ transport: 'stdio', fixtureHome: home, phaseFences: true,
    async driverRequest(frame) {
      const reply = await host(frame);
      if (reply.error) throw Error(reply.error.code);
      return reply.result;
    },
  });
  historicalTaskPort = createRustMcpTaskPort({ request: historicalCore.call }, computerId);
  return historicalTaskPort;
}
const readRust = async (action, params) => toolPayload(await local('ra_read', action, params,
  { taskPort: await historicalPort() }));

test('a forwarded feedback flush reuses its receipt and emits one batch and one scoped result', async t => {
  const taskPort = await historicalPort();
  const core = { request: historicalCore.call };
  const maintainer = 'work-maintainer';
  const reporter = 'original-reporter';
  t.after(installRustHostJournal(core));
  t.after(startSelfAdaptation(core, { deviceId: device.id, projectPath: home, app: 'codex', workPrincipal: maintainer }, computerId, () => true));
  const invoke = async (owner, action, params, tool = 'ra_control') => {
    const { result, error } = await dispatchHubFrame({ type: 'call', tool, arguments: { action, params } },
      { access: { ...access, client: owner, hub_event_owner: owner }, authorized: () => true, pairedAuthority: true, taskPort });
    assert.equal(error, undefined);
    return toolPayload(result);
  };
  const initial = await invoke(reporter, 'feedback', { description: 'Observed RA feedback friction', client_request_id: 'flush-fixture-report' });
  const id = initial.result.feedback_id;
  assert.equal(initial.next_call_kind, 'poll_receipt');
  assert.equal(initial.callback_available, 'unknown');
  assert.equal(initial.callback_reason, 'host_subscription_unconfirmed');
  assert.equal(initial.next_call.name, 'ra_read');
  assert.equal(initial.next_call.arguments.action, 'operation_status');
  assert.equal(initial.next_call.arguments.params.operation_id, initial.operation_id);
  assert.equal(initial.callback_available, 'unknown');
  assert.equal(initial.callback_reason, 'host_subscription_unconfirmed');
  assert.equal(initial.host_subscription.triggers[0].event, 'feedback.resolved');
  assert.equal(initial.feedback_subscription.arguments.action, 'update_event_subscription');
  assert.equal(initial.feedback_subscription.arguments.target, computerId());
  assert.equal(initial.feedback_subscription.arguments.params.target, undefined);
  assert.equal(initial.feedback_subscription.arguments.params.task_id, id);
  assert.equal(initial.feedback_subscription.arguments.params.replay, 'retained');
  const recovered = await invoke(reporter, 'operation_status', { operation_id: id }, 'ra_read');
  assert.deepEqual(recovered.feedback_subscription, initial.feedback_subscription);
  assert.equal(recovered.next_call.arguments.action, 'operation_status');
  assert.equal(recovered.next_call.arguments.params.operation_id, initial.operation_id);
  assert.equal(recovered.next_call.arguments.params.if_version, recovered.version);
  const flush = { op: 'flush', client_request_id: 'flush-fixture-start' };
  const denied = await invoke(reporter, 'feedback_batch', flush);
  assert.equal(denied.error, 'feedback_maintainer_required');
  assert.match(denied.hint, /designated Work maintainer/);

  const accepted = await invoke(maintainer, 'feedback_batch', flush);
  assert.deepEqual(accepted.result, { batch_id: id, report_count: 1, processing_state: 'awaiting_work' });
  assert.equal((await invoke(maintainer, 'feedback_batch', flush)).operation_id, accepted.operation_id);
  const status = async () => (await invoke(reporter, 'operation_status', { operation_id: id }, 'ra_read')).result;
  const ready = await status();
  assert.equal(ready.processing_state, 'awaiting_work');
  assert.ok(Number.isSafeInteger(ready.batch.ready_at));
  assert.equal(ready.batch.review_after_at, ready.batch.ready_at + 24 * 60 * 60 * 1000);
  assert.equal(ready.batch.review_due, false);
  const query = { op: 'status', client_request_id: 'flush-fixture-find-batch' };
  assert.equal((await invoke(reporter, 'feedback_batch', query)).error, 'feedback_maintainer_required');
  const inspect = params => invoke(maintainer, 'get_feedback_batch', params, 'ra_read');
  const pending = await inspect({});
  assert.equal(pending.batch_id, id, JSON.stringify(pending));
  assert.equal(pending.batch.first_read_at, undefined);
  assert.equal(pending.operation_id, undefined);
  assert.equal((await inspect({ op: 'flush' })).error, 'invalid_op');
  const active = await invoke(maintainer, 'feedback_batch', query);
  assert.equal(active.result.processing_state, 'awaiting_work');
  assert.equal(active.result.batch_id, id);
  assert.equal((await status()).processing_state, 'awaiting_work');
  const readBatch = pending.next_call.arguments.params;
  assert.equal(pending.next_call.arguments.action, 'feedback_batch');
  assert.equal(active.next_call.arguments.action, 'feedback_batch');
  assert.equal(readBatch.op, 'read');
  assert.equal(readBatch.batch_id, id);
  const lookup = await invoke(maintainer, 'operation_status', { operation_id: active.operation_id }, 'ra_read');
  assert.deepEqual(lookup.next_call, active.next_call);
  const opened = await invoke(maintainer, 'feedback_batch', readBatch);
  assert.equal(opened.result.processing_state, 'work_batch_read');
  assert.equal((await invoke(maintainer, 'feedback_batch', readBatch)).operation_id, opened.operation_id);
  const progress = await status();
  assert.equal(progress.processing_state, 'work_batch_read');
  assert.deepEqual(progress.batch, opened.result.batch);
  assert.ok(Number.isSafeInteger(progress.batch.first_read_at));
  assert.equal(progress.batch.review_after_at, progress.batch.first_read_at + 24 * 60 * 60 * 1000);
  assert.equal(progress.batch.review_due, false);
  const complete = { op: 'complete', batch_id: id, client_request_id: 'flush-fixture-complete',
    results: [{ id, disposition: 'blocked', summary: 'Original maintenance run did not deliver' }] };
  assert.equal((await invoke(maintainer, 'feedback_batch', complete)).result.processing_state, 'results_received');

  let delivered;
  for (let i = 0; i < 30; i++) {
    delivered = (await core.request('delivery_list', { hub: true })).events
      .filter(event => event.taskId === id && ['feedback.batch_ready', 'feedback.resolved'].includes(event.name));
    if (delivered.length === 2) break;
    await delay(25);
  }
  assert.deepEqual(delivered.map(event => [event.name, event.hub_event_owner]),
    [['feedback.batch_ready', maintainer], ['feedback.resolved', reporter]]);
  const historical = await invoke(reporter, 'operation_status', { operation_id: id }, 'ra_read');
  assert.equal(historical.result.processing_state, 'resolved');
  await invoke(reporter, 'feedback', { description: 'Another repro for history', client_request_id: 'history-pending' });
  const historyQuery = { op: 'history', limit: 1 };
  assert.equal((await invoke(reporter, 'get_feedback_batch', historyQuery, 'ra_read')).error, 'feedback_maintainer_required');
  const firstPage = await inspect(historyQuery);
  assert.equal(firstPage.matched, 2);
  assert.equal(firstPage.counts.pending, 1);
  assert.equal(firstPage.counts.blocked, 1);
  assert.equal(firstPage.resolution_latency_ms.samples, 1);
  assert.ok(firstPage.next_cursor);
  const page = firstPage.next_call;
  assert.deepEqual(page.arguments.params, { ...historyQuery, cursor: firstPage.next_cursor });
  const nextPage = await invoke(maintainer, page.arguments.action, page.arguments.params, page.name);
  assert.notEqual(nextPage.reports[0].id, firstPage.reports[0].id);
  assert.equal(nextPage.next_cursor, undefined);
  const search = (await invoke(maintainer, 'feedback_batch', {
    op: 'history', query: 'feedback friction', disposition: 'blocked', client_request_id: 'history-fixture-search',
  })).result;
  assert.deepEqual(search.reports.map(report => report.id), [id]);
  assert.equal(historical.result.batch, undefined);
  assert.equal(historical.feedback_subscription, undefined);
  assert.equal(historical.next_call, undefined);
  assert.deepEqual(historical.result.resolution, {
    disposition: 'blocked', summary: 'Original maintenance run did not deliver', resolved_at: delivered[1].at,
  });
});

test('unconfigured feedback is stored once without waiting or promising delivery', async t => {
  const taskPort = await historicalPort();
  const core = { request: historicalCore.call };
  t.after(installRustHostJournal(core));
  t.after(startSelfAdaptation(core, null, computerId, () => true));
  const invoke = async (action, params) => toolPayload((await dispatchHubFrame({
    type: 'call', tool: action === 'feedback' ? 'ra_control' : 'ra_read', arguments: { action, params },
  }, { access: { ...access, hub_event_owner: 'local-only' }, authorized: () => true, pairedAuthority: true, taskPort })).result);
  const saved = await invoke('feedback', { description: 'local storage only', client_request_id: 'no-maintainer-test' });
  assert.equal(saved.result?.processing_state, 'maintainer_unconfigured', JSON.stringify(saved));
  for (const view of [saved, await invoke('operation_status', { operation_id: saved.operation_id, wait_ms: 100 })]) {
    assert.equal(view.next_call, undefined);
    assert.equal(view.feedback_subscription, undefined);
    assert.equal(view.host_subscription, undefined);
    assert.equal(view.result.result_event, undefined);
    assert.equal(view.callback_available, false);
    assert.match(view.hint, /Saved on this node/);
  }
  assert.equal((await invoke('get_feedback_batch', {})).error, 'feedback_maintainer_unconfigured');
});

test('Rust validation failures reserve the original request key without creating a task', async () => {
  const taskPort = await historicalPort();
  const action = 'submit_task';
  const params = { app: 'claude', project_path: home, prompt: 'must not be sent',
    approval_mode: 'approve_for_me', client_request_id: 'fixture-rejected-rust-write' };
  const invoke = async input => toolPayload(await local('ra_control', action, input, { taskPort }));
  const rejected = await invoke(params);
  assert.equal(rejected.error, 'native_approval_mode_unsupported');
  assert.equal(rejected.state, 'FAILED');
  assert.equal((await invoke(params)).operation_id, rejected.operation_id);
  const stored = await readRust('operation_status', { action, client_request_id: params.client_request_id });
  assert.equal(stored.operation_id, rejected.operation_id);
  assert.equal(stored.error, rejected.error);
  assert.equal(stored.task_id, undefined);
  assert.equal((await invoke({ ...params, approval_mode: 'ask' })).error, 'operation_id_conflict');
  assert.equal((await readRust('operation_status', { operation_id: rejected.operation_id })).state, 'FAILED');
});

test('Rust reads a historical create-only action through both original receipt selectors', async () => {
  const taskPort = await historicalPort();
  const releaseHost = installRustHostJournal({ request: historicalCore.call });
  try {
    for (const ref of [{ operation_id: ids.legacy }, { action: 'create_task', client_request_id: legacyRequestId }]) {
      const original = toolPayload(await local('ra_read', 'operation_status', ref, { taskPort }));
      assert.equal(original.operation_id, ids.legacy);
      assert.equal(original.task_id, legacyTask);
      assert.equal(original.current_task.state, 'QUEUED');
      assert.notEqual(original.current_task.next_action, 'start_task');
    }
  } finally { releaseHost(); }
});

test('retry watches original terminal proof and creates just one attempt on its stable request ID', async t => {
  const oldBin = process.env.RA_AGY_BIN;
  process.env.RA_AGY_BIN = path.join(home, 'missing-agy-wrapper');
  t.after(() => {
    if (oldBin === undefined) delete process.env.RA_AGY_BIN;
    else process.env.RA_AGY_BIN = oldBin;
  });
  const taskPort = await historicalPort();
  const database = new DatabaseSync(path.join(historicalCore.data, 'core.sqlite'), { readOnly: true });
  t.after(() => database.close());
  const ledgerIds = () => database.prepare('SELECT id FROM tasks WHERE device=? ORDER BY id').all(device.id).map(row => row.id);
  const initialLedger = ledgerIds();
  const retry = async params => toolPayload(await local('ra_control', 'retry_task', params, { taskPort }));
  for (const key of ['unknown', 'wait', 'complete', 'interrupted']) {
    const rejected = await retry({ task_id: ids[key], client_request_id: 'reject-' + key });
    assert.equal(rejected.error, 'task_retry_not_safe', key);
    assert.equal(rejected.original_task_id, ids[key]);
    assert.equal(rejected.reason, ({ unknown: 'outcome_unconfirmed', wait: 'retry_not_eligible',
      complete: 'already_completed', interrupted: 'native_cancelled' })[key]);
    assert.equal(rejected.next_call.arguments.action, 'get_task');
    assert.equal(rejected.next_call.arguments.params.task_id, ids[key]);
    const recovered = await readRust('operation_status', { operation_id: rejected.operation_id });
    assert.equal(recovered.reason, rejected.reason);
    assert.deepEqual(recovered.next_call, rejected.next_call);
    assertPublicGuidance(rejected);
    assert.deepEqual(ledgerIds(), initialLedger, key);
  }
  for (const key of ['failed', 'cancelled']) {
    const params = { task_id: ids[key], client_request_id: 'retry-' + key, detail: true };
    const attempt = await retry(params);
    assert(attempt.task_id && attempt.task_id !== ids[key], JSON.stringify(attempt));
    assert.equal(attempt.result.retry_of, ids[key]);
    assert.equal(attempt.state, 'FAILED', 'fixture attempts native preflight and the isolated wrapper is missing');
    assert.equal(attempt.result.error, 'agy_wrapper_unavailable');
    assert.equal((await retry(params)).task_id, attempt.task_id);
    const original = await readRust('get_task', { task_id: ids[key] });
    assert.equal(original.state, key.toUpperCase());
    const recovery = await readRust('operation_status', { action: 'retry_task', client_request_id: params.client_request_id, detail: true });
    assert.equal(recovery.operation_id, attempt.operation_id);
    assert.equal(recovery.current_task.retry_of, ids[key]);
  }
});

test('waiting and unknown retain their original identities and public suggestions, and terminal output is conditional', async () => {
  const { tasks } = await readRust('list_tasks', { app: 'agy' });
  const pending = tasks.find(row => row.task_id === ids.wait);
  const single = await readRust('get_task', { task_id: ids.wait });
  assert.equal(single.next_call.name, 'ra_control');
  assert.deepEqual(single.next_call.arguments, { action: 'approve_task', params: {
    task_id: ids.wait, request_id: 'fixture-approval', kind: 'permission', decision: 'once',
    client_request_id: single.next_call.arguments.params.client_request_id,
  } });
  assert.match(single.next_call.arguments.params.client_request_id, /^approve-once-[a-f0-9]{64}$/);
  let decision;
  const approval = { handles: () => true, run(_access, action, args) {
    assert.equal(action, 'approve_task');
    decision = args.decision;
    return { id: randomUUID(), name: action, state: 'SUCCEEDED' };
  } };
  await local('ra_control', 'approve_task', { ...single.next_call.arguments.params, decision: 'allow' }, { taskPort: approval });
  assert.equal(decision, 'once');
  assert.deepEqual([pending.state, pending.pending.kind, pending.pending.id], ['WAITING', 'permission', 'fixture-approval']);
  const unknown = await readRust('get_task', { task_id: ids.unknown, detail: true });
  assert.equal(unknown.state, 'UNKNOWN');
  assert.equal(unknown.task_id, ids.unknown);
  assert.equal(unknown.occupancy_release, undefined);
  for (const task of [unknown, pending]) assertPublicGuidance(task);
  const terminal = await readRust('get_task', { task_id: ids.complete });
  assert.equal(terminal.state, 'COMPLETED');
  assert.match(JSON.stringify(terminal.output_preview), /fixture terminal output/);
  const output = await readRust('read_task_output', { task_id: ids.complete, detail: true });
  const repeated = await readRust('read_task_output', { task_id: ids.complete, if_version: output.version });
  assert.equal(repeated.unchanged, true);
  assert.equal(repeated.output, undefined);
});

test('task next_call waits for a change and keeps an unchanged response small', async () => {
  const task_id = randomUUID();
  let state = 'RUNNING';
  const read = () => ({ task_id, app: 'codex', project: '/fixture', state });
  const taskPort = { handles: () => true, run: async () => read(), storedTask: async () => read() };
  const invoke = params => local('ra_read', 'get_task', params, { taskPort }).then(toolPayload);
  const initial = await invoke({ task_id });
  assert.equal(initial.next_call.name, 'ra_read');
  const query = initial.next_call.arguments.params;
  assert.equal(query.task_id, task_id);
  assert.equal(query.if_version, initial.version);
  assert.equal(query.wait_ms, 25000);
  const unchanged = await invoke({ ...query, wait_ms: 30 });
  assert.equal(unchanged.state, 'RUNNING');
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.project, undefined);
  assert.equal(unchanged.next_call.arguments.params.if_version, initial.version);
  state = 'COMPLETED';
  const complete = await invoke(query);
  assert.equal(complete.state, 'COMPLETED');
  assert.notEqual(complete.version, initial.version);
  assert.equal(complete.next_call, undefined);
});

test('a native cancellation acknowledgement stays actionable when the Task is still UNKNOWN', async () => {
  const action = 'cancel_task';
  const taskPort = await historicalPort();
  for (const { acknowledged, task_id, operation_id, client_request_id } of historicalCancels) {
    const expected = acknowledged ? 'ACKNOWLEDGED' : 'UNKNOWN';
    const replay = await local('ra_control', action, { task_id, client_request_id, detail: true }, { taskPort });
    assert.equal(Boolean(replay.isError), !acknowledged);
    const projected = toolPayload(replay);
    assert.equal(projected.operation_id, operation_id);
    assert.equal(projected.state, expected);
    assert.equal(projected.result.state, 'UNKNOWN');
    const recovered = await readRust('operation_status', { action, client_request_id, detail: true });
    assert.equal(recovered.state, expected);
    assert.equal(recovered.current_task.state, 'UNKNOWN');
    assert.equal(recovered.result.cancel_acknowledged, acknowledged);
  }
});

test('only current task reads act on a complete output preview from the same snapshot', async () => {
  await historicalPort();
  for (const { length, task_id, operation_id, ledger } of previewCases) {
    const expected = length === 12 ? 'verify_included_output' : 'read_task_output';
    for (const detail of [false, true]) {
      const task = await readRust('get_task', { task_id, detail });
      const receipt = await readRust('operation_status', { operation_id, detail });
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
    const same = storedTaskView(ledger);
    const snapshot = storedTaskOutput(ledger);
    assert.equal(matchingTaskOutputPreview({ ...same, output: 'changed within the same millisecond' }, snapshot), undefined);
    assert.equal(matchingTaskOutputPreview({ ...same, updated: same.updated + 1 }, snapshot), undefined);
    assert.equal(same.next_action, 'verify_task_output');
    const stored = await readRust('read_task_output', { task_id });
    assert.equal(stored.next_action, 'verify_task_output');
  }
  const brief = await readRust('get_task', { task_id: ids.complete, wait_ms: 1000 });
  assert.equal(brief.next_action, 'verify_included_output');
  assert.equal((await readRust('get_task', { task_id: ids.failed })).next_action, 'review_failure');
  const nativeCompleted = storedTaskView({ ...baseTask, state: 'FAILED', output: 'exact native output',
    worker_native_state: 'COMPLETED', worker_result: { source: 'fallback', status: 'failed' }, worker_task_status: 'retryable' });
  assert.equal(nativeCompleted.result_evidence, 'worker_report_missing');
  assert.equal(nativeCompleted.worker_result.status, 'awaiting_review');
  assert.equal(nativeCompleted.next_action, 'verify_task_output');
  assert.equal(storedTaskView({ ...nativeCompleted, worker_native_state: 'FAILED' }).next_action, 'retry_task');
  assert.equal((await readRust('get_task', { task_id: ids.cancelled })).next_action, 'review_cancellation');
});

test('standalone Relay rejects explicit cross-node targeting without forwarding', async () => {
  let invoked = 0;
  const pairedHub = { invokePeer() { invoked++; throw Error('unexpected forwarding'); } };
  for (const action of ['get_host_resources', 'list_cluster_overview']) {
    const result = toolPayload(await dispatchCompact(access, 'ra_read', { action, computer_id: '1234567890abcdef' }, { pairedHub }));
    assert.equal(result.error, 'invalid_args');
    assert.deepEqual(result.fields, ['computer_id']);
    assert.equal(result.field_scope, 'arguments');
  }
  assert.equal(invoked, 0);
});

test('Fusion update uses its advertised operations and canonicalizes the legacy action alias', async () => {
  const run_id = randomUUID();
  const action = 'fusion_update';
  const seen = [];
  const loadTools = async () => ({
    runTool(_device, _scope, name, args) {
      assert.equal(name, action);
      seen.push(args);
      return { id: args.operation_id, state: 'SUCCEEDED', result: { run_id } };
    },
  });
  const update = async fields => toolPayload(await dispatchCompact(access, 'ra_control', { action, params: {
    run_id, client_request_id: 'fusion-stop-via-compact', ...fields,
  } }, { loadTools }));
  const first = await update({ op: 'stop' });
  assert.equal(first.state, 'SUCCEEDED');
  const legacy = await update({ action: 'stop' });
  assert.equal(legacy.state, 'SUCCEEDED');
  assert.equal(legacy.operation_id, first.operation_id);
  assert.deepEqual(seen, Array(2).fill({ run_id, op: 'stop', operation_id: first.operation_id }));
  const conflict = await update({ op: 'stop', action: 'resume', client_request_id: 'fusion-conflicting-aliases' });
  assert.equal(conflict.error, 'fusion_invalid_update');
});

test('concise run_command describe includes the schema command length', async () => {
  const contract = await read('describe', { action: 'run_command' });
  assert.equal(contract.fields.command.maxLength, 8192);
});

test('Fusion batch structural failure keeps the failed field in the original public receipt', async () => {
  const action = 'fusion_submit';
  const args = { prompt: 'fixture', project_path: home, client_request_id: 'invalid-batch-peer-grant-fixture',
    batch: { tasks: [{ goal: 'fixture', peerGrants: { '9c2edc937b8afeb7': { access: 'write', paths: ['/input'] } } }] } };
  const taskPort = { handles: () => false, fusionAuthority: () => ({ principal_id: access.client }) };
  const first = toolPayload(await local('ra_control', action, args, { taskPort }));
  assert.equal(first.state, 'FAILED', JSON.stringify(first));
  assert.equal(first.error, 'fusion_invalid_peer_grant');
  assert.equal(first.result.validation.field, 'batch.tasks[0].peerGrants');
  assert.equal(first.result.run_id, undefined);
  const saved = await read('operation_status', { operation_id: first.operation_id });
  assert.equal(saved.error, first.error);
  assert.deepEqual(saved.result, first.result);
});
