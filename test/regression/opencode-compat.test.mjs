import { internalMcpPacket, nativeOperationResult } from './fixtures/internal-mcp.mjs';
import { taskWrites } from '../../server/integrations/ra-mcp/result-view.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { registerHooks } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
const load = relative => import(pathToFileURL(path.join(process.env.CANDIDATE, relative)).href);

assert.equal(os.homedir(), process.env.RA_MCP_TEST_ROOT);
assert(path.basename(os.homedir()).startsWith('.test-'));
const home = os.homedir(), project = fs.mkdtempSync(path.join(home, 'project-')), other = fs.mkdtempSync(path.join(home, 'foreign-'));
const app = 'opencode', rows = new Map(), owned = new Set(), calls = [], cleaned = [];
let state, scenario, clock = Date.now();
const event = (type, properties) => state.apply({ type, properties });
const stamp = () => ++clock;
const model = { providerID: 'mock', id: 'model', name: 'Fixture Model', label: 'Mock / Fixture Model', variants: { high: {} } };
const session = (directory, id = 'ses_' + randomUUID(), ownedByTest = true) => {
  const info = { id, directory, title: 'isolated', time: { updated: stamp() } };
  rows.set(id, { info, messages: [], permissions: [], questions: [], status: { type: 'idle' } });
  if (ownedByTest) owned.add(id);
  event('session.created', { info });
  return rows.get(id);
};
const setBusy = (row, type) => {
  row.status = { type };
  event('session.status', { sessionID: row.info.id, status: row.status });
};
function publish(row, message) {
  row.messages.push(message);
  event('message.updated', { info: message.info });
  for (const part of message.parts) event('message.part.updated', { part });
}
function recordUser(row, body) {
  const id = body.messageID, sessionID = row.info.id;
  publish(row, { info: { id, sessionID, role: 'user', time: { created: stamp() } }, parts:
    (body.parts || []).map((part, index) => ({ ...part, id: 'user-part-' + index + '-' + id, sessionID, messageID: id })) });
}
function complete(row, parentID, error) {
  const id = 'msg_assistant-' + stamp(), sessionID = row.info.id;
  const info = { id, sessionID, parentID, role: 'assistant', time: { created: stamp(), completed: stamp() },
    ...(error ? { error } : { finish: 'stop' }) };
  publish(row, { info, parts: [{ type: 'text', text: 'OPENCODE_FIXTURE_OK', id: 'part-' + id, sessionID, messageID: id }] });
  setBusy(row, 'idle');
  return id;
}
function pending(row, parentID, kind, id, toolId) {
  const sessionID = row.info.id, messageID = 'msg_tool-' + stamp(), callID = 'call-' + toolId;
  const info = { id: messageID, sessionID, parentID, role: 'assistant', time: { created: stamp() } };
  publish(row, { info, parts: [{ type: 'tool', id: 'part-' + callID, sessionID, messageID, callID,
    tool: kind === 'question' ? 'question' : 'write', state: { status: 'pending' } }] });
  const request = { id, sessionID, tool: { messageID, callID }, ...(kind === 'question' ? { questions: [
    { question: 'Color?', custom: false, options: [{ label: 'Blue' }, { label: 'Red' }] },
    { question: 'Numbers?', multiple: true, custom: false, options: [{ label: 'One' }, { label: 'Two' }] },
  ] } : { permission: 'write', patterns: [path.join(project, 'owned.txt')], metadata: {} }) };
  row[kind === 'question' ? 'questions' : 'permissions'].push(request);
  event(kind + '.asked', request);
  return request;
}
function finishTool(row, request, error) {
  const message = row.messages.find(row => row.info.id === request.tool.messageID);
  const info = { ...message.info, finish: 'tool-calls', time: { ...message.info.time, completed: stamp() } };
  const part = { ...message.parts[0], state: error ? { status: 'error', error, time: { end: info.time.completed } }
    : { status: 'completed', input: {}, output: 'ok', time: { start: info.time.created, end: info.time.completed } } };
  Object.assign(message, { info, parts: [part] });
  event('message.updated', { info });
  event('message.part.updated', { part });
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, options = {}) => {
  const request = new URL(url), route = request.pathname, method = options.method || 'GET', directory = request.searchParams.get('directory');
  assert.equal(request.origin, 'http://127.0.0.1:4096');
  calls.push({ route, method, directory, body: options.body ? JSON.parse(options.body) : undefined });
  const body = calls.at(-1).body;
  if (route === '/global/health') return json({ healthy: true });
  if (route === '/command') return json([{ name: 'fixture' }]);
  if (route === '/config/providers') return json({ providers: [{ id: 'mock', name: 'Mock', models: { model } }] });
  if (route === '/session' && method === 'POST') return json(session(directory).info);
  if (route === '/session/status') return json(Object.fromEntries([...rows].filter(([, row]) => row.info.directory === directory)
    .map(([id, row]) => [id, row.status])));
  if (route === '/question' || route === '/permission') return json([...rows.values()].filter(row => row.info.directory === directory)
    .flatMap(row => row[route === '/question' ? 'questions' : 'permissions']));
  const response = /^\/(question|permission)\/([^/]+)\/(reply|reject)$/.exec(route);
  if (response) {
    const [, kind, id, mode] = response, key = kind === 'question' ? 'questions' : 'permissions';
    const row = [...rows.values()].find(row => row.info.directory === directory && row[key].some(request => request.id === id));
    if (!row) return json({}, 404);
    const native = row[key].find(request => request.id === id);
    const reject = mode === 'reject' || body?.reply === 'reject';
    row[key] = row[key].filter(request => request.id !== id);
    event(kind + (reject && kind === 'question' ? '.rejected' : '.replied'), { requestID: id, sessionID: row.info.id });
    finishTool(row, native, reject ? kind === 'question' ? 'The user dismissed this question'
      : 'The user rejected permission to use this specific tool call.' : '');
    if (reject) setBusy(row, 'idle');
    else scenario?.reply?.(row, native);
    return json(scenario?.unconfirmedDecision ? false : true);
  }
  const match = /^\/session\/([^/]+)(?:\/([^/]+))?$/.exec(route);
  assert(match, 'unexpected API path ' + route);
  const [, id, endpoint] = match, row = rows.get(id);
  if (!row || row.info.directory !== directory) return json({ name: 'NotFoundError' }, 404);
  if (!endpoint && method === 'GET') return json(row.info);
  if (!endpoint && method === 'PATCH') {
    assert(owned.has(id));
    Object.assign(row.info, body);
    return json(row.info);
  }
  if (!endpoint && method === 'DELETE') {
    assert(owned.has(id));
    rows.delete(id);
    event('session.deleted', { info: row.info });
    return json(true);
  }
  if (endpoint === 'message') return scenario?.historyUnavailable ? json({}, 503) : json(row.messages);
  if (endpoint === 'todo') return json([]);
  if (endpoint === 'summarize' && method === 'POST') {
    assert(owned.has(id));
    const task = stored(scenario.compactionTask);
    assert.equal(task.dispatch_boundary.phase, 'submitting');
    assert.equal(task.dispatch_boundary.method, 'summarize');
    assert.equal(task.dispatch_boundary.request_id, task.task_id);
    assert.equal(task.dispatch_boundary.thread_id, id);
    assert.equal(task.dispatch_boundary.message_id, undefined);
    return json(true);
  }
  if (endpoint === 'prompt_async' || endpoint === 'command') {
    assert(owned.has(id));
    assert(body.messageID);
    assert(state.selections.has(id));
    const saved = fs.readdirSync(path.join(home, '.agent-remote', 'ra-mcp-tasks-v1'))
      .filter(name => name.endsWith('.json')).map(name => JSON.parse(fs.readFileSync(path.join(home, '.agent-remote', 'ra-mcp-tasks-v1', name), 'utf8')))
      .find(task => task.thread_id === id && task.dispatch_boundary?.message_id === body.messageID);
    if (scenario?.tracked !== false) assert(saved?.dispatch_boundary.phase === 'submitting', 'durable native ID fence precedes POST');
    setBusy(row, 'busy');
    scenario?.send?.(row, body);
    await scenario?.postGate;
    return new Response(null, { status: 204 });
  }
  if (endpoint === 'abort') {
    const id = row.messages.findLast(message => message.info.role === 'user').info.id;
    scenario?.cancel?.(row, id);
    return new Response(null, { status: 204 });
  }
  throw Error('Unexpected API request ' + method + ' ' + route);
};

registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.endsWith('/server/agents/registry.mjs')) return result;
  const before = 'createOpenCodeTaskAdapter(agentDefinitions.opencode)';
  assert(String(result.source).includes(before));
  return { ...result, source: String(result.source).replace(before, 'createOpenCodeTaskAdapter(agentDefinitions.opencode, { ackTimeoutMs: 50 })') };
}});
const { openCode } = await load('server/drivers/opencode/state.mjs');
const { resolveRoute } = await load('server/routes.mjs');
const { fusionOpenCode } = await load('server/drivers/opencode/index.mjs');
state = openCode;
state.connected = true;
state.models.set('mock/model', model);
state.defaultModel = 'mock/model';
const { addDevice } = await load('lib/auth.mjs');
const { fusionState } = await load('server/fusion/state.mjs');
const { dispatchCompact } = await load('server/integrations/ra-mcp/compact.mjs');
const nativeTaskReceipt = wire => ({ ...nativeOperationResult(readOperationRecord, wire), task_id: wire.task_id });
const { readOperationRecord } = await load('server/integrations/ra-mcp/operation-archive.mjs');
const { runTool } = await load('server/integrations/ra-mcp/tools.mjs');
const { connectNativeTaskSignals } = await load('server/agent/native-task-signals.mjs');
const { codexBackend } = await load('server/drivers/codex/app-server/state.mjs');
const { getTaskAdapter } = await load('server/agents/registry.mjs');
const { readNativeProgress, readNativeSendAcknowledgement, sendNativeMessage } = await load('server/integrations/ra-mcp/native-apps.mjs');
const { pendingOutboundEvents, getStoredTask, watchUnknownTaskReceipts } = await load('server/integrations/ra-mcp/tasks.mjs');
const { dispatchCapacity } = await load('server/agent/dispatch-capacity.mjs');
fusionState.initialize();
const stop = connectNativeTaskSignals(codexBackend, openCode);
test.after(() => { stop(); console.log('Cleaned created fixture session IDs:', cleaned.join(', ')); });
const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
const device = addDevice('Isolated stage 4', { publicKey: key }).device;
const access = { device, scope: 'ra:read ra:control', client: 'opencode-contract' };
async function rpc(side, action, params) {
  if (side === 'control' && params.operation_id === undefined && params.client_request_id === undefined)
    params = { ...params, client_request_id: randomUUID() };
  if (taskWrites.has(action) || action === 'operation_status') params = { ...params, detail: true };
  const packet = side.startsWith('internal-') ? await internalMcpPacket(runTool, access, side, action, params)
    : await dispatchCompact(access, 'ra_' + side, { action, params });
  return { error: !!packet.isError, value: JSON.parse(packet.content[0].text) };
}
async function good(...args) {
  const { error, value } = await rpc(...args);
  assert(!error, args[1] + ': ' + JSON.stringify(value));
  return value;
}
async function preparedWrite(action, params) {
  const { client_request_id, ...prepare_write } = params;
  const { createReceiptTickets } = await load('server/integrations/ra-mcp/receipt-tickets.mjs');
  const routedTickets = createReceiptTickets({ storeDir: path.join(home, '.agent-remote'), issuer: 'http://127.0.0.1:1',
    canDispatch: owner => owner.device === device.id && owner.client === access.client });
  const routeAccess = { device: addDevice('Paired write controller', { publicKey: key }).device,
    client: 'paired-control-peer', scope: 'ra:read ra:control' };
  const result = await dispatchCompact(access, 'ra_read', { action: 'operation_status',
    params: { action, client_request_id, prepare_write } }, { receiptTickets: routedTickets });
  const tickets = JSON.parse(result.content[0].text);
  assert(tickets.write_ticket && tickets.receipt_ticket, JSON.stringify(tickets));
  return {
    async invoke(input = params) {
      const result = await dispatchCompact(routeAccess, 'ra_control',
        { action, params: { ...input, write_ticket: tickets.write_ticket, detail: true } },
        { source: 'hub', receiptTickets: routedTickets, authorized: () => true });
      return JSON.parse(result.content[0].text);
    },
  };
}
const submit = (id, prompt, extra = {}) => rpc('control', 'submit_task', {
  app, project_path: project, prompt, client_request_id: id, session_policy: 'new', ...extra,
});
const address = id => ({ app, window_id: project, thread_id: id });
// Assert exact native evidence from the internal fresh read.
const get = task_id => good('internal-read', 'get_task', { task_id });
const stored = taskId => getStoredTask(device, taskId);
const count = (method, pattern) => calls.filter(call => call.method === method && call.route.includes(pattern)).length;
function startReceiptSweep() {
  const oldInterval = process.env.RA_DISPATCH_OBSERVATION_INTERVAL_MS;
  process.env.RA_DISPATCH_OBSERVATION_INTERVAL_MS = '25';
  const stopSweep = watchUnknownTaskReceipts();
  return () => {
    stopSweep();
    if (oldInterval === undefined) delete process.env.RA_DISPATCH_OBSERVATION_INTERVAL_MS;
    else process.env.RA_DISPATCH_OBSERVATION_INTERVAL_MS = oldInterval;
  };
}
async function expect(read, matches) {
  const deadline = Date.now() + 1500;
  do {
    const result = await read();
    if (matches(result)) return result;
    await delay(8);
  } while (Date.now() < deadline);
  assert.fail('expected native state was not observed');
}
function run(name, fn) {
  test(name, async () => {
    scenario = {};
    try { await fn(); }
    finally {
      for (const id of owned) {
        const row = rows.get(id);
        if (row) await state.client.request('/session/' + id, { directory: row.info.directory, method: 'DELETE' });
        assert(!rows.has(id));
        owned.delete(id);
        cleaned.push(id);
      }
    }
  });
}

run('production registry uses the native API for create/send/read/settings/manage and rejects queue', async () => {
  const adapter = getTaskAdapter(app);
  assert.equal(adapter.queueAction, undefined);
  assert.equal(adapter.steer, undefined);
  let finished;
  scenario.send = (row, body) => { recordUser(row, body); finished = complete(row, body.messageID); };
  const { error, value } = await submit('api-create', 'hello native', { model: 'mock/model', effort: 'high' });
  assert(!error, JSON.stringify(value));
  const ack = nativeTaskReceipt(value);
  assert.equal(ack.state, 'ACKNOWLEDGED');
  assert.deepEqual(ack.approval_initialization, { thread_id: ack.thread_id, requested: null, actual: null,
    state: 'native_default', reason: 'native_approval_readback_unconfirmed' });
  assert.equal(ack.native_creation.transport, 'opencode:api');
  assert.equal(ack.native_message_id, ack.dispatch_boundary.message_id);
  assert.equal(calls.findLast(call => call.route.endsWith('/prompt_async')).body.variant, 'high');
  const completeTask = await expect(() => get(ack.task_id), row => row.state === 'COMPLETED');
  assert.equal(completeTask.output, 'OPENCODE_FIXTURE_OK');
  assert.equal(completeTask.native_result_id, finished);
  assert((await readNativeProgress(device, { ...address(ack.thread_id), after_message_id: ack.native_message_id })).confirmedCompletion);
  assert.equal(await readNativeSendAcknowledgement(device, { ...address(ack.thread_id), operation_id: ack.task_id }), null);
  assert.equal((await good('read', 'list_sessions', { app })).sessions[0].thread_id, ack.thread_id);
  const exactAddress = { ...address(ack.thread_id), project_path: project };
  const history = await good('read', 'read_session', exactAddress);
  assert.deepEqual(history.messages.map(message => message.role), ['user','assistant']);
  assert((await rpc('read', 'read_session', { ...address(ack.thread_id), window_id: other })).error);
  const mismatched = { ...exactAddress, project_path: other };
  assert((await rpc('read', 'read_session', mismatched)).error);
  const beforeSummary = count('GET', '/message');
  const summary = await good('read', 'read_session', { ...exactAddress, view: 'summary' });
  assert.equal(summary.messages, undefined);
  assert.equal(summary.last_user_goal.text, 'hello native');
  assert.equal(summary.last_assistant_conclusion.text, 'OPENCODE_FIXTURE_OK');
  const historyReads = count('GET', '/message');
  assert.equal(historyReads, beforeSummary + 1);
  assert.deepEqual((await good('read', 'read_session', { ...address(ack.thread_id), view: 'actions' })).actions, ['rename','archive','delete']);
  const model = await good('read', 'read_session', { view: 'settings', ...address(ack.thread_id), kind: 'model' });
  assert.equal(model.items.find(item => item.checked).value, 'mock/model');
  assert((await rpc('read', 'read_session', { ...address(ack.thread_id), view: 'queue' })).error);
  assert.equal(count('GET', '/message'), historyReads);
  const patches = count('PATCH', '/session/');
  assert((await rpc('control', 'manage_session', { ...mismatched, action: 'rename', name: 'wrong project' })).error);
  assert.equal(count('PATCH', '/session/'), patches);
  await good('control', 'manage_session', { ...exactAddress, action: 'rename', name: 'stage-4-own' });
  assert.equal(rows.get(ack.thread_id).info.title, 'stage-4-own');
  assert.equal((await good('control', 'set_session_setting', { ...exactAddress, kind: 'effort',
    value: '默认（服务端）', client_request_id: 'setting-default' })).result.state, 'CONFIRMED');
  assert((await rpc('control', 'send_message', { ...address(ack.thread_id), message: 'bad', when: 'now' })).error);
  assert.equal(count('POST', '/prompt_async'), 1);
  const continued = await good('control', 'submit_task', { prompt: 'continue', continue_task_id: ack.task_id });
  assert.equal(continued.result.thread_id, ack.thread_id);
  assert.equal(continued.result.project, project);
  await expect(() => get(continued.task_id), row => row.state === 'COMPLETED');
  scenario.tracked = false;
  const raw = await good('control', 'send_message', { ...exactAddress, message: '/fixture hello', client_request_id: 'raw-command' });
  assert.equal(raw.state, 'ACKNOWLEDGED');
  assert.equal(calls.findLast(call => call.route.endsWith('/command')).body.arguments, 'hello');
});

run('public retry of a cancelled task starts once and retains both task identities', async () => {
  const { task_id } = await good('internal-control', 'create_task', {
    app, project_path: project, prompt: 'retry fixture', session_policy: 'new',
  });
  await good('control', 'cancel_task', { task_id, client_request_id: 'cancel-before-retry' });
  assert.equal((await good('read', 'get_task', { task_id })).state, 'CANCELLED');
  scenario.send = (row, body) => {
    recordUser(row, body);
    complete(row, body.messageID);
  };
  const sends = count('POST', '/prompt_async');
  const params = { task_id, client_request_id: 'retry-cancelled-once' };
  const prepared = await preparedWrite('retry_task', params);
  const attempt = await prepared.invoke();
  assert(attempt.operation_id, JSON.stringify(attempt));
  assert.notEqual(attempt.task_id, task_id);
  assert.equal(attempt.result.retry_of, task_id);
  const done = await expect(() => good('read', 'get_task', { task_id: attempt.task_id }), row => row.state === 'COMPLETED');
  assert.equal(done.retry_of, task_id);
  assert.equal((await good('read', 'read_task_output', { task_id: attempt.task_id })).output, 'OPENCODE_FIXTURE_OK');
  const repeated = await good('control', 'retry_task', params);
  assert.equal(repeated.operation_id, attempt.operation_id);
  assert.equal(repeated.task_id, attempt.task_id);
  const receipt = await good('read', 'operation_status', { action: 'retry_task', client_request_id: params.client_request_id });
  assert.equal(receipt.current_task.retry_of, task_id);
  assert.equal((await good('read', 'get_task', { task_id })).state, 'CANCELLED');
  assert.equal(count('POST', '/prompt_async'), sends + 1);
});

run('list_sessions filters before paging by activity and real directory prefix', async () => {
  const nested = fs.mkdtempSync(path.join(project, 'sub-'));
  const sibling = fs.mkdtempSync(project + '-sibling-');
  const idle = session(project), running = session(nested), waiting = session(project), unrelated = session(sibling);
  setBusy(running, 'busy');
  pending(waiting, 'fixture-parent', 'question', 'list-question', 'list-tool');
  setBusy(unrelated, 'busy');
  const ids = list => list.sessions.map(row => row.thread_id);
  const filters = { app, workspace: project, active_only: true, limit: 1 };
  const first = await good('read', 'list_sessions', filters);
  assert.deepEqual(ids(first), [waiting.info.id]);
  assert(first.sessions[0].waiting);
  const next = await good('read', 'list_sessions', { ...filters, cursor: first.next_cursor });
  assert.deepEqual(ids(next), [running.info.id]);
  assert.equal(next.next_cursor, null);
  assert.deepEqual(ids(await good('read', 'list_sessions', { app, workspace: project })), [waiting.info.id, running.info.id, idle.info.id]);
  assert.equal((await rpc('read', 'list_sessions', { ...filters, cursor: first.next_cursor, active_only: false })).value.error, 'session_cursor_stale');
});

run('read_session in summary mode returns only bounded excerpts and native metadata for the authorized session', async () => {
  const row = session(project);
  row.info.summary = { files: 3 };
  event('session.updated', { info: row.info });
  const user = 'latest goal ' + '甲'.repeat(500);
  const assistant = 'latest conclusion ' + '乙'.repeat(500);
  recordUser(row, { messageID: 'synthetic-user', parts: [{ type: 'text', text: user }] });
  const reply = { id: 'synthetic-assistant', sessionID: row.info.id, role: 'assistant', time: { created: stamp(), completed: stamp() }, finish: 'stop' };
  publish(row, { info: reply, parts: [{ type: 'text', id: 'synthetic-text', sessionID: row.info.id, messageID: reply.id, text: assistant }] });
  setBusy(row, 'idle');
  const exact = { ...address(row.info.id), project_path: project };
  const summary = await good('read', 'read_session', { ...exact, view: 'summary' });
  assert.equal(summary.thread_id, row.info.id);
  assert.equal(summary.app, 'opencode');
  assert.equal(summary.workspace, project);
  assert.equal(summary.model, 'Fixture Model');
  assert.equal(summary.changed_files, 3);
  assert.equal(summary.busy, false);
  assert.equal(summary.waiting, '');
  assert.deepEqual(summary.last_user_goal, { text: user.slice(0, 360), truncated: true });
  assert.deepEqual(summary.last_assistant_conclusion, { text: assistant.slice(0, 360), truncated: true });
  assert(!('messages' in summary));
  const mismatch = await rpc('read', 'read_session', { ...exact, project_path: other, view: 'summary' });
  assert(mismatch.error);
  assert(!JSON.stringify(mismatch.value).includes('latest goal'));
});

run('an explicit unsupported OpenCode approval mode keeps native defaults and sends once', async () => {
  scenario.send = (row, body) => { recordUser(row, body); complete(row, body.messageID); };
  for (const mode of ['ask', 'approve_for_me']) {
    const sends = count('POST', '/prompt_async');
    const id = 'approval-explicit-' + mode, prompt = 'use native defaults';
    const { error, value } = await submit(id, prompt, { approval_mode: mode });
    assert(!error, JSON.stringify(value));
    const task = nativeTaskReceipt(value);
    // B2 correction: report unsupported modes honestly while retaining native permissions.
    assert.equal(task.state, 'ACKNOWLEDGED');
    assert.deepEqual(task.approval_initialization, { thread_id: task.thread_id, requested: mode, actual: null,
      state: 'native_default', reason: 'native_approval_mode_unsupported' });
    assert.equal(count('POST', '/prompt_async'), sends + 1);
    const duplicate = await submit(id, prompt, { approval_mode: mode });
    assert(!duplicate.error, JSON.stringify(duplicate.value));
    assert.equal(duplicate.value.task_id, task.task_id);
    assert.equal(count('POST', '/prompt_async'), sends + 1);
    await expect(() => get(task.task_id), row => row.state === 'COMPLETED');
  }
});

run('B2 correction: staged OpenCode task with explicit unconfirmed mode starts once', async () => {
  const sessionCreates = () => calls.filter(call => call.method === 'POST' && call.route === '/session').length;
  const creates = sessionCreates(), sends = count('POST', '/prompt_async');
  const staged = await good('internal-control', 'create_task', { app, project_path: project, prompt: 'start under native defaults',
    session_policy: 'new', approval_mode: 'approve_for_me' });
  const taskId = staged.task_id;
  assert.equal(sessionCreates(), creates);
  assert.equal(count('POST', '/prompt_async'), sends);
  scenario.send = (row, body) => { recordUser(row, body); complete(row, body.messageID); };
  const args = { task_id: taskId, client_request_id: 'b2-explicit-staged-start' };
  const started = await good('internal-control', 'start_task', args);
  const task = nativeTaskReceipt(started);
  assert.equal(task.state, 'ACKNOWLEDGED');
  assert.equal(task.task_id, taskId);
  assert.deepEqual(task.approval_initialization, { thread_id: task.thread_id, requested: 'approve_for_me', actual: null,
    state: 'native_default', reason: 'native_approval_mode_unsupported' });
  assert.equal(sessionCreates(), creates + 1);
  assert.equal(count('POST', '/prompt_async'), sends + 1);
  const duplicate = await good('internal-control', 'start_task', args);
  assert.equal(duplicate.task_id, taskId);
  assert.equal(sessionCreates(), creates + 1);
  assert.equal(count('POST', '/prompt_async'), sends + 1);
  await expect(() => get(taskId), row => row.state === 'COMPLETED');
});

run('create-only waits for start and an unrelated assistant reply cannot settle a task', async () => {
  const creates = count('POST', '/session'), sends = count('POST', '/prompt_async');
  const staged = await good('internal-control', 'create_task', { app, project_path: project, prompt: 'start this later', session_policy: 'new' });
  const taskId = staged.task_id;
  assert.equal(count('POST', '/session'), creates);
  assert.equal(count('POST', '/prompt_async'), sends);
  scenario.send = (row, body) => {
    recordUser(row, body);
    complete(row, 'unrelated-native-user');
  };
  const started = await good('internal-control', 'start_task', { task_id: taskId, client_request_id: 'opencode-staged-start' });
  assert.equal(started.result.state, 'ACKNOWLEDGED');
  assert.equal(count('POST', '/prompt_async'), sends + 1);
  const unrelated = await get(taskId);
  assert.equal(unrelated.state, 'ACKNOWLEDGED');
  assert(!unrelated.native_result_id);
  const failure = complete(rows.get(started.result.thread_id), started.result.native_message_id,
    { name: 'FixtureError', data: { message: 'native failed on the exact prompt' } });
  const failed = await expect(() => get(taskId), row => row.state === 'FAILED');
  assert.equal(failed.native_result_id, failure);
  assert.equal((await good('read', 'get_task', { task_id: taskId, detail: true })).error, 'operation_failed');
  assert.equal(stored(taskId).error, 'native failed on the exact prompt');
});

run('tracked compaction submits once to the original session and keeps completion unconfirmed', async () => {
  const row = session(project), thread_id = row.info.id;
  const { task_id } = await good('internal-control', 'create_task', { ...address(thread_id), project_path: project, prompt: '/compact' });
  scenario.compactionTask = task_id;
  const posts = count('POST', '/summarize');
  const args = { task_id, client_request_id: 'opencode-compact-once' };
  const started = await rpc('internal-control', 'start_task', args);
  assert.equal(count('POST', '/summarize'), posts + 1, JSON.stringify(started.value));
  assert.deepEqual(calls.findLast(call => call.route.endsWith('/summarize')), {
    route: '/session/' + thread_id + '/summarize', method: 'POST', directory: project,
    body: { providerID: 'mock', modelID: 'model', auto: false },
  });
  assert.equal(started.value.result.state, 'UNKNOWN');
  assert.equal(started.value.result.error, 'native_compaction_completion_unconfirmed');
  const messageID = 'msg_unrelated-' + stamp();
  recordUser(row, { messageID, parts: [{ type: 'compaction', auto: false }] });
  complete(row, messageID);
  const readback = await get(task_id);
  assert.equal(readback.state, 'UNKNOWN');
  assert.equal(readback.native_request_id, task_id);
  assert(!readback.native_message_id);
  assert(!readback.native_result_id);
  assert.equal((await rpc('internal-control', 'start_task', args)).value.operation_id, started.value.operation_id);
  assert.equal(count('POST', '/summarize'), posts + 1);
});

run('adapter distinguishes unsupported, unavailable, binding mismatch and scope before write', async () => {
  const { info } = session(project);
  const args = { ...address(info.id), message: 'never written', operation_id: randomUUID() };
  const auth = { scope: 'ra:control' }, posts = count('POST', '/prompt_async');
  await assert.rejects(sendNativeMessage(device, { ...args, when: 'queue' }, auth),
    { kind: 'unsupported', outcomeUnknown: false });
  await assert.rejects(sendNativeMessage(device, { ...args, project_path: other }, auth),
    { kind: 'binding_mismatch', outcomeUnknown: false });
  await assert.rejects(sendNativeMessage(device, args, { scope: 'ra:read' }),
    { kind: 'definitely_not_applied', outcomeUnknown: false });
  const connects = state.connect;
  state.connect = async () => { throw Error('fixture API offline'); };
  try {
    await assert.rejects(sendNativeMessage(device, args, auth),
      { kind: 'temporarily_unavailable', outcomeUnknown: false });
  } finally { state.connect = connects; }
  assert.equal(count('POST', '/prompt_async'), posts);
});

run('approval and multi-question revalidate current tool identity and send one native decision', async () => {
  const perm = 'permission-fixture', question = 'question-fixture';
  scenario.send = (row, body) => { recordUser(row, body); pending(row, body.messageID, 'permission', perm, 'write'); };
  scenario.reply = (row, request) => {
    const parent = row.messages[0].info.id;
    if (request.id === perm) pending(row, parent, 'question', question, 'ask');
    else complete(row, parent);
  };
  const { value } = await submit('multi-native', 'two gated tools');
  const id = value.task_id;
  assert((await expect(() => get(id), row => row.pending?.id === perm)).state === 'WAITING');
  await good('control', 'approve_task', { task_id: id, kind: 'permission', request_id: perm, decision: 'once', client_request_id: 'native-allow' });
  assert((await expect(() => get(id), row => row.pending?.id === question)).state === 'WAITING');
  const args = { task_id: id, kind: 'question', request_id: question, decision: 'once', answers_json: '[["Blue"],["One","Two"]]',
    client_request_id: 'native-multi' };
  const attempt = await rpc('control', 'approve_task', { ...args, answers_json: '[["bogus"],["One","Two"]]', client_request_id: 'invalid-label' });
  assert(attempt.error);
  assert(!calls.some(call => call.route.endsWith('/' + question + '/reply')));
  const prepared = await preparedWrite('approve_task', args);
  const wrong = await prepared.invoke({ ...args, answers_json: '[["Red"],["One"]]' });
  assert.equal(wrong.error, 'operation_id_conflict');
  assert.equal(count('POST', '/' + question + '/reply'), 0);
  const answered = await prepared.invoke();
  assert(answered.operation_id, JSON.stringify(answered));
  assert.deepEqual(calls.findLast(call => call.route.endsWith('/' + question + '/reply')).body,
    { answers: [['Blue'],['One','Two']] });
  assert.equal((await good('control', 'approve_task', args)).operation_id, answered.operation_id);
  assert((await rpc('control', 'approve_task', { ...args, client_request_id: 'another-opencode-question-decision' })).error);
  assert.equal(count('POST', '/' + question + '/reply'), 1);
  await expect(() => get(id), row => row.state === 'COMPLETED');
  const events = pendingOutboundEvents().filter(event => event.taskId === id);
  assert.equal(events.filter(event => event.name === 'task.question_required').length, 1);
  assert.equal(events.filter(event => event.name === 'task.approval_required').length, 1);
});

for (const kind of ['question', 'permission']) run(kind + ' rejection uses exact native tool evidence', async () => {
  const requestId = kind + '-reject';
  scenario.send = (row, body) => { recordUser(row, body); pending(row, body.messageID, kind, requestId, kind); };
  const { value } = await submit('reject-' + kind, 'reject a native tool');
  await expect(() => get(value.task_id), row => row.pending?.id === requestId);
  await good('control', 'approve_task', { task_id: value.task_id, kind, request_id: requestId, decision: 'reject' });
  const row = await expect(() => get(value.task_id), row => row.state === 'CANCELLED');
  assert.equal(row.note, 'native_' + kind + '_rejection_confirmed');
  assert(row['native_' + kind + '_rejection'].acknowledged);
});

run('late HTTP submission readback is manual and stays on original IDs', async () => {
  let late;
  scenario.send = (row, body) => { late = () => { recordUser(row, body); complete(row, body.messageID); }; };
  const { value } = await submit('late-native', 'exact native message arrives late');
  assert.equal(value.state, 'UNKNOWN');
  const id = value.task_id, messages = count('POST', '/prompt_async');
  assert(!dispatchCapacity(app, { details: true }).holders.flat().some(holder => holder.taskId === id));
  late();
  await delay(15);
  assert.equal(stored(id).state, 'UNKNOWN');
  const result = await get(id);
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.native_message_id, nativeOperationResult(readOperationRecord, value).dispatch_boundary.message_id);
  assert.equal((await submit('late-native', 'exact native message arrives late')).value.operation_id, value.operation_id);
  assert.equal(count('POST', '/prompt_async'), messages);
});

run('a native OpenCode submission error without a user message finishes FAILED', async () => {
  const nativeError = 'SQLITE_CONSTRAINT_NOTNULL: native prompt persistence';
  scenario.send = (row, body) => {
    assert.deepEqual(body.model, { providerID: 'mock', modelID: 'model' });
    event('session.error', { sessionID: row.info.id, error: { data: { message: nativeError } } });
    setBusy(row, 'idle');
  };
  const messages = count('POST', '/prompt_async');
  const key = 'native-prompt-rejected';
  const { value } = await submit(key, 'this native post will fail');
  assert.equal(value.state, 'FAILED');
  assert.equal(value.result.error, 'native_opencode_submission_failed');
  assert.equal(value.result.native_error, nativeError);
  assert.equal(nativeOperationResult(readOperationRecord, value).native_message_id, '');
  assert.ok(nativeOperationResult(readOperationRecord, value).dispatch_boundary.message_id);
  assert.equal(value.result.approval_initialization.state, 'native_default');
  assert.equal((await get(value.task_id)).native_error, nativeError);
  assert.equal((await good('read', 'read_task_output', { task_id: value.task_id })).native_error, undefined);
  assert.equal((await good('read', 'read_task_output', { task_id: value.task_id, detail: true })).native_error, nativeError);
  assert.equal((await submit(key, 'this native post will fail')).value.operation_id, value.operation_id);
  assert.equal(count('POST', '/prompt_async'), messages + 1);
});

run('a late OpenCode session.error settles only its original unacknowledged prompt', async () => {
  const { value } = await submit('late-native-prompt-error', 'hold for native error');
  assert.equal(value.state, 'UNKNOWN');
  const task = nativeTaskReceipt(value), messages = count('POST', '/prompt_async');
  event('session.error', { sessionID: 'unrelated-session', error: { name: 'UnrelatedError' } });
  assert.equal((await get(value.task_id)).state, 'UNKNOWN');

  event('session.error', { sessionID: task.thread_id, messageID: 'msg_other', error: { name: 'UnrelatedError' } });
  assert.equal((await get(value.task_id)).state, 'UNKNOWN');

  // Hold transcript reads before publishing the error so the live late-receipt
  // probe cannot settle this task between these assertions.
  scenario.historyUnavailable = true;
  event('session.error', { sessionID: task.thread_id, error: { name: 'NativePromptError' } });
  setBusy(rows.get(task.thread_id), 'idle');
  await delay(15);
  assert.equal(stored(task.task_id).state, 'UNKNOWN');
  assert.equal((await get(value.task_id)).state, 'UNKNOWN');
  scenario.historyUnavailable = false;
  const result = await get(task.task_id);
  assert.equal(result.state, 'FAILED');
  assert.equal(result.error, 'native_opencode_submission_failed');
  assert.equal(result.native_error, 'NativePromptError');
  assert.equal(result.dispatch_boundary.message_id, task.dispatch_boundary.message_id);
  assert.equal(result.native_message_id, '');
  assert.equal((await good('read', 'operation_status', { operation_id: value.operation_id })).current_task.state, 'FAILED');
  assert.equal(count('POST', '/prompt_async'), messages);
});

run('an OpenCode session error cannot replace an exact user-message receipt', async () => {
  let deliver;
  scenario.send = (row, body) => {
    deliver = () => {
      event('session.error', { sessionID: row.info.id, error: { name: 'UncorrelatedError' } });
      recordUser(row, body);
      complete(row, body.messageID);
    };
  };
  const { value } = await submit('native-prompt-with-user', 'hold for exact message');
  assert.equal(value.state, 'UNKNOWN');
  deliver();
  const result = await get(value.task_id);
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.native_message_id, nativeOperationResult(readOperationRecord, value).dispatch_boundary.message_id);
});

run('the UNKNOWN sweep reads the original fenced turn and never submits it again', async () => {
  let deliver;
  scenario.send = (row, body) => { deliver = () => { recordUser(row, body); return complete(row, body.messageID); }; };
  const { value } = await submit('read-only-unknown-sweep', 'synthetic late receipt');
  assert.equal(value.state, 'UNKNOWN');
  const id = value.task_id, writes = calls.filter(row => row.method !== 'GET').length;
  const stopSweep = startReceiptSweep();
  try {
    const readCount = count('GET', '/message');
    await expect(() => count('GET', '/message'), count => count > readCount);
    assert.equal(stored(id).state, 'UNKNOWN', 'idle alone does not establish a terminal receipt');
    const row = rows.get(value.result.thread_id);
    recordUser(row, { messageID: 'msg_unrelated-' + stamp(), parts: [{ type: 'text', text: 'other turn' }] });
    complete(row, row.messages.at(-1).info.id);
    const previousReads = count('GET', '/message');
    await expect(() => count('GET', '/message'), count => count > previousReads);
    assert.equal(stored(id).state, 'UNKNOWN', 'a different turn cannot settle the original request');
    const resultId = deliver();
    const terminal = await expect(() => stored(id), row => row.state === 'COMPLETED');
    assert.equal(terminal.native_message_id, nativeOperationResult(readOperationRecord, value).dispatch_boundary.message_id);
    assert.equal(terminal.native_result_id, resultId);
    const operation = await good('read', 'operation_status', { operation_id: value.operation_id });
    assert.equal(operation.task_id, id);
    assert.equal(operation.state, 'UNKNOWN');
    assert.equal(operation.current_task.state, 'COMPLETED');
    assert.equal(calls.filter(row => row.method !== 'GET').length, writes);
  } finally {
    stopSweep();
  }
});

run('the UNKNOWN sweep records a correlated native failure on the original task', async () => {
  let finish;
  scenario.send = (row, body) => { finish = () => {
    recordUser(row, body);
    return complete(row, body.messageID, { name: 'FixtureError', data: { message: 'Synthetic error' } });
  }; };
  const { value } = await submit('read-only-failure-sweep', 'synthetic failed reply');
  assert.equal(value.state, 'UNKNOWN');
  const writes = calls.filter(row => row.method !== 'GET').length;
  const receipt = finish();
  const stopSweep = startReceiptSweep();
  try {
    const task = await expect(() => stored(value.task_id), task => task.state === 'FAILED');
    assert.equal(task.native_result_id, receipt);
    assert.equal(task.native_message_id, nativeOperationResult(readOperationRecord, value).dispatch_boundary.message_id);
    assert.equal(calls.filter(row => row.method !== 'GET').length, writes);
  } finally { stopSweep(); }
});

run('cancel refuses a newer user, then a separate exact turn needs abort ACK and terminal proof', async () => {
  scenario.send = (row, body) => recordUser(row, body);
  const { value: prior } = await submit('cant-stop-new', 'original');
  const otherMessage = { messageID: 'msg_newer-' + stamp(), parts: [{ type: 'text', text: 'other person' }] };
  recordUser(rows.get(prior.result.thread_id), otherMessage);
  const aborts = count('POST', '/abort');
  assert((await rpc('control','cancel_task',{ task_id: prior.task_id })).error);
  assert.equal(count('POST', '/abort'), aborts);

  const { value } = await submit('cancel-exact', 'abort this user');
  const stopped = await rpc('control','cancel_task',{ task_id: value.task_id, client_request_id: 'native-stop-once' });
  assert.equal(stopped.value.result.state, 'UNKNOWN');
  assert.equal(nativeOperationResult(readOperationRecord, stopped.value).cancel_acknowledged, true);
  assert.equal((await get(value.task_id)).state, 'UNKNOWN');
  const resultId = complete(rows.get(value.result.thread_id), value.result.native_message_id,
    { name: 'MessageAbortedError', data: { message: 'Aborted' } });
  const stopSweep = startReceiptSweep();
  try {
    const cancelled = await expect(() => stored(value.task_id), row => row.state === 'CANCELLED');
    assert.equal(cancelled.native_result_id, resultId);
    assert.equal(cancelled.cancel_operation_id, stopped.value.operation_id);
  } finally { stopSweep(); }
  assert.equal(count('POST', '/abort'), aborts + 1);
});

run('uncertain approval retains original IDs until explicit task read despite native signals', async () => {
  const requestId = 'approval-uncertain';
  scenario.send = (row, body) => { recordUser(row, body); pending(row, body.messageID, 'permission', requestId, 'uncertain'); };
  scenario.unconfirmedDecision = true;
  const { value } = await submit('uncertain-approval', 'authorized approval reply');
  const id = value.task_id;
  await expect(() => get(id), row => row.pending?.id === requestId);
  const answered = await rpc('control', 'approve_task', { task_id: id, kind: 'permission',
    request_id: requestId, decision: 'once', client_request_id: 'approve-once-uncertain' });
  assert.equal(answered.value.result.state, 'UNKNOWN');
  assert.equal(answered.value.result.approval_response.request_id, requestId);
  const messageId = value.result.native_message_id;
  const native = rows.get(value.result.thread_id);
  const resultId = complete(native, messageId);
  await delay(40);
  assert.equal(stored(id).state, 'UNKNOWN', 'passive API signal settled UNKNOWN');
  assert.equal(stored(id).native_message_id, messageId);
  assert.equal(stored(id).approval_operation_id, answered.value.operation_id);
  const result = await get(id);
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.native_message_id, messageId);
  assert.equal(result.native_result_id, resultId);
  assert.equal(count('POST', '/' + requestId + '/reply'), 1);
});

run('a direct and delegated submit use one native message and one occupied slot', async () => {
  const { createReceiptTickets } = await load('server/integrations/ra-mcp/receipt-tickets.mjs');
  const receiptTickets = createReceiptTickets({ storeDir: path.join(home, '.agent-remote'), issuer: 'http://127.0.0.1:1',
    canDispatch: owner => owner.device === device.id && owner.client === access.client });
  const bridge = { device: addDevice('Paired submit controller', { publicKey: key }).device,
    client: 'paired-submit-peer', scope: 'ra:read ra:control' };
  const direct = (tool, action, params) => dispatchCompact(access, tool, { action, params }, { receiptTickets })
    .then(result => JSON.parse(result.content[0].text));
  const routed = (tool, action, params) => dispatchCompact(bridge, tool, { action, params },
    { source: 'hub', operationOwner: bridge.client, receiptTickets }).then(result => JSON.parse(result.content[0].text));
  const client_request_id = 'portable-submit-once';
  const params = { app, project_path: project, prompt: 'isolated cross-route submit', session_policy: 'new' };
  const proof = await direct('ra_read', 'operation_status', { action: 'submit_task', client_request_id, prepare_write: params });
  assert(proof.write_ticket && proof.receipt_ticket, JSON.stringify(proof));
  scenario.send = (row, body) => recordUser(row, body);
  const writes = count('POST', '/prompt_async');
  const occupied = dispatchCapacity(app).inUse;
  const input = { ...params, client_request_id };
  const forwarded = { ...input, write_ticket: proof.write_ticket, recovery_ticket: proof.receipt_ticket };
  const bad = await routed('ra_control', 'submit_task', { ...forwarded, prompt: 'a different input' });
  assert.equal(bad.error, 'operation_id_conflict');
  assert.equal(count('POST', '/prompt_async'), writes);
  const [local, parallel] = await Promise.all([
    direct('ra_control', 'submit_task', input), routed('ra_control', 'submit_task', forwarded),
  ]);
  const replay = await routed('ra_control', 'submit_task', forwarded);
  assert.equal(replay.operation_id, local.operation_id);
  assert.equal(replay.task_id, local.task_id);
  assert.equal(parallel.operation_id, local.operation_id);
  const got = await routed('ra_read', 'operation_status', { receipt_ticket: proof.receipt_ticket, detail: true });
  assert.equal(got.operation_id, local.operation_id);
  const saved = stored(replay.task_id);
  assert(saved.native_message_id);
  assert.equal(count('POST', '/prompt_async'), writes + 1);
  assert.equal(dispatchCapacity(app).inUse, occupied + 1);
  assert.equal(rows.get(saved.thread_id).messages.filter(message => message.info.role === 'user').length, 1);
  complete(rows.get(saved.thread_id), saved.native_message_id);
  await expect(() => get(saved.task_id), value => value.state === 'COMPLETED');
});

run('a delegated running cancellation sends one exact native abort and recovers its terminal receipt', async () => {
  const { createReceiptTickets } = await load('server/integrations/ra-mcp/receipt-tickets.mjs');
  const receiptTickets = createReceiptTickets({ storeDir: path.join(home, '.agent-remote'), issuer: 'http://127.0.0.1:1',
    canDispatch: owner => owner.device === device.id && owner.client === access.client });
  const bridge = { device: addDevice('Isolated paired controller', { publicKey: key }).device,
    client: 'isolated-peer', scope: 'ra:read ra:control' };
  const delegated = (tool, action, params) => dispatchCompact(bridge, tool, { action, params },
    { source: 'hub', operationOwner: bridge.client, receiptTickets }).then(result => JSON.parse(result.content[0].text));
  scenario.send = (row, body) => recordUser(row, body);
  const { value } = await submit('submit-for-route-cancel', 'fixture task with an exact user turn');
  const input = { task_id: value.task_id, client_request_id: 'native-route-cancel' };
  const minted = await dispatchCompact(access, 'ra_read', { action: 'operation_status',
    params: { action: 'cancel_task', issue_cancel_ticket: true, ...input } }, { receiptTickets });
  const proof = JSON.parse(minted.content[0].text);
  assert(proof.cancel_ticket && proof.receipt_ticket, JSON.stringify(proof));
  const aborts = count('POST', '/abort');
  const stopped = await delegated('ra_control', 'cancel_task', { ...input, cancel_ticket: proof.cancel_ticket });
  assert(stopped.operation_id, JSON.stringify(stopped));
  assert.equal(count('POST', '/abort'), aborts + 1);
  const replay = await good('control', 'cancel_task', input);
  assert.equal(replay.operation_id, stopped.operation_id);
  const resultId = complete(rows.get(value.result.thread_id), value.result.native_message_id,
    { name: 'MessageAbortedError', data: { message: 'Aborted' } });
  const stopSweep = startReceiptSweep();
  try {
    await expect(() => stored(value.task_id), row => row.state === 'CANCELLED');
    const result = await delegated('ra_read', 'operation_status', { receipt_ticket: proof.receipt_ticket, detail: true });
    assert.equal(result.operation_id, stopped.operation_id);
    assert.equal(result.state, 'CANCELLED');
    assert.equal(result.current_task.native_result_id, resultId);
    assert.equal(result.original_receipt.state, stopped.state);
  } finally { stopSweep(); }
  assert.equal(count('POST', '/abort'), aborts + 1);
});

run('PWA sends, approves, aborts and applies the selected OpenCode variant', async () => {
  const row = session(project), threadId = row.info.id;
  const events = [];
  let body;
  scenario.tracked = false;
  scenario.send = (native, sent) => {
    body = sent;
    recordUser(native, sent);
    pending(native, sent.messageID, 'permission', 'pwa-open-approval', 'pwa-tool');
  };
  const s = { app, windowId: project, threadId, nativeProject: project, deviceId: device.id, sel: 1,
    openCodePages: new Map([[threadId, { start: null, tools: new Set() }]]),
    selectionKey: () => [app, project, threadId].join('|'), emit: event => events.push(event) };
  const send = (t, values) => resolveRoute(s, t).run(s, { t, requestId: 'pwa-' + t, sel: s.selectionKey(), ...values });
  await send('pickMenu', { kind: 'effort', label: 'high' });
  await send('openMenu', { kind: 'effort' });
  assert.equal(events.at(-1).items.find(item => item.checked).label, 'high');
  await send('send', { text: 'pwa text' });
  assert.deepEqual(body.model, { providerID: 'mock', modelID: 'model' });
  assert.equal(body.variant, 'high');
  assert.equal(events.find(event => event.t === 'sent').messageId, body.messageID);
  assert.equal(await send('click', { item: 'permission:pwa-open-approval', actionId: 'once' }), true);
  assert.equal(count('POST', '/permission/pwa-open-approval/reply'), 1);
  assert.equal(await send('stop', { sel: 'old-selection' }), false);
  assert.equal(await send('stop'), true);
  assert.deepEqual(calls.filter(call => call.route.endsWith('/abort') && call.route.includes(threadId))
    .map(call => [call.method, call.directory]), [['POST', project]]);
});

run('Fusion OpenCode uses attempt settings and responds to native permission and abort requests', async () => {
  const row = session(project), threadId = row.info.id;
  const context = { native: { threadId, cwd: project } };
  scenario.tracked = false;
  scenario.send = (native, body) => recordUser(native, body);
  assert.deepEqual((await fusionOpenCode.models(project)).map(row => row.id), ['mock/model']);
  const messageId = await fusionOpenCode.prepareTask(context,
    { model: 'mock/model', effort: 'high', sessionRoute: 'created' }, { access: 'read' });
  assert.equal(fusionOpenCode.info(null, context, 'settings').effort, 'high');
  let recorded = false;
  await fusionOpenCode.submit(null, context, { messageId, text: 'fusion text' }, () => { recorded = true; });
  assert(recorded);
  const post = calls.findLast(call => call.route.endsWith('/prompt_async'));
  assert.deepEqual([post.route, post.body.messageID, post.body.variant], ['/session/' + threadId + '/prompt_async', messageId, 'high']);
  const request = pending(row, messageId, 'permission', 'fusion-open-approval', 'fusion-tool');
  const action = { kind: 'button', item: 'permission:' + request.id, actionId: 'once' };
  await assert.rejects(fusionOpenCode.interaction(null, context, action, { turnId: 'different-turn' }), /不属于此子任务/);
  assert.equal(await fusionOpenCode.interaction(null, context, action, { turnId: messageId }), true);
  assert.equal(count('POST', '/permission/' + request.id + '/reply'), 1);
  await fusionOpenCode.stop(null, context);
  assert.equal(calls.at(-1).route, '/session/' + threadId + '/abort');
});

run('OpenCode confirms an exact delayed native echo while the original POST is pending', async () => {
  for (const factor of [2, 5, 10]) {
    const gate = Promise.withResolvers();
    scenario.postGate = gate.promise;
    scenario.send = (row, body) => {
      setTimeout(() => {
        recordUser(row, body);
        complete(row, body.messageID);
      }, factor * 50);
    };
    const before = count('POST', '/prompt_async');
    const timeout = AbortSignal.timeout(3500);
    let reject;
    const overdue = new Promise((_, fail) => { reject = () => fail(timeout.reason); });
    timeout.addEventListener('abort', reject, { once: true });
    try {
      const { error, value } = await Promise.race([submit('echo-during-post-' + factor, 'exact echo ' + factor), overdue]);
      assert(!error, JSON.stringify(value));
      assert.equal(value.result.state, 'ACKNOWLEDGED');
      assert.equal(value.result.native_message_id, nativeOperationResult(readOperationRecord, value).dispatch_boundary.message_id);
      assert.equal(count('POST', '/prompt_async'), before + 1);
    } finally {
      timeout.removeEventListener('abort', reject);
      gate.resolve();
    }
  }
});

run('OpenCode late evidence settles the stored task through its original fence', async () => {
  scenario.send = (row, body) => {
    setTimeout(() => {
      recordUser(row, body);
      complete(row, body.messageID);
    }, 160);
  };
  const before = count('POST', '/prompt_async');
  const { value } = await submit('late-state-no-reader', 'recover an exact native completion');
  assert.equal(value.result.state, 'UNKNOWN');
  assert.equal(nativeOperationResult(readOperationRecord, value).unknown_origin.phase, 'submit');
  assert.equal(nativeOperationResult(readOperationRecord, value).unknown_origin.window, 'opencode_ack');
  const report = await good('internal-read', 'list_task_unknown_sources', { app });
  assert.equal(report.state_source, 'task_ledger');
  assert(report.sources.some(row => row.app === app && row.phase === 'submit' && row.window === 'opencode_ack'));
  const state = await expect(() => stored(value.task_id), row => row.state === 'COMPLETED');
  assert.equal(state.native_message_id, nativeOperationResult(readOperationRecord, value).dispatch_boundary.message_id);
  assert.equal(count('POST', '/prompt_async'), before + 1);
});
