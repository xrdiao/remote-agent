import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

assert(path.basename(homedir()).startsWith('.test-'));
const load = file => import(pathToFileURL(path.join(process.env.CANDIDATE, file)).href);
const { devinExecutable, DevinAcpClient } = await load('server/drivers/devin/acp/client.mjs');
const { createDevinAcpDriver } = await load('server/drivers/devin/acp/driver.mjs');
const { DevinAcpRuntime, devinAcp, devinAcpBinding, devinThread, devinReplayResult } = await load('server/drivers/devin/acp/state.mjs');
const init = { protocolVersion: 1, agentInfo: { name: 'affogato', version: '3000.16.16' },
  agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {} } } };
const configOptions = [{ id: 'mode', category: 'mode', currentValue: 'accept-edits',
  options: [{ value: 'accept-edits' }, { value: 'plan' }] }];
const sessionId = 'probe-only';
const project = await mkdtemp(path.join(homedir(), 'devin-native-'));
const foreign = await mkdtemp(path.join(homedir(), 'devin-other-'));
const ref = devinAcpBinding('paired-test', project, devinThread(sessionId));
const message = (content, meta = {}) => ({ type: 'text', text: content, ...meta });

class Client extends EventEmitter {
  info = init;
  generation = 'generation-1';
  calls = [];
  held = false;
  changedMode = 'accept-edits';
  replay = [];
  async call(method, params, options) {
    this.calls.push([method, params, options]);
    if (method === 'session/new') {
      assert.equal(params.cwd, project);
      assert.equal(params._meta['cognition.ai/persistOnCreate'], true);
      return { sessionId };
    }
    if (method === 'session/list') return { sessions: [
      { sessionId, cwd: project, _meta: { 'cognition.ai/daemon/sessionStatus': { held: this.held, state: 'working' } } },
      { sessionId: 'wrong-root', cwd: foreign },
    ] };
    if (method === 'session/load') {
      if (this.racedWriter) throw Object.assign(Error('native writer'), { code: 'native_session_claimed', outcomeUnknown: false });
      assert.equal(params.cwd, project);
      for (const item of this.replay) this.update(item);
    }
    if (method === 'session/prompt') {
      this.prompt = Promise.withResolvers();
      return this.prompt.promise;
    }
    if (method === 'session/set_config_option') this.changedMode = params.value;
    return { configOptions: configOptions.map(option => ({ ...option, currentValue: this.changedMode })) };
  }
  update(update) { this.emit('notification', { method: 'session/update', params: { sessionId, update } }); }
  user(id, text) { this.update({ sessionUpdate: 'user_message_chunk', content: message(text), _meta: { 'cognition.ai/clientMessageId': id } }); }
  end(id, stopReason = 'end_turn') { this.prompt.resolve({ stopReason, _meta: { 'cognition.ai/userMessageId': id } }); }
  notify(method, params) { this.calls.push([method, params]); }
  respond(id, value) { this.calls.push(['reply', id, value]); }
  close() { this.closed = true; this.emit('disconnect'); }
}
const fixture = (ackMs = 5) => {
  const client = new Client(), runtime = new DevinAcpRuntime({ connect: async () => client, ackMs });
  return { client, runtime, send: id => runtime.start(ref, { requestId: id, content: [message('synthetic')] }) };
};

test('explicit Devin executable is protected and does not fall back after failure', async () => {
  const dir = path.join(homedir(), '.local/bin');
  await mkdir(dir, { recursive: true });
  const executable = path.join(dir, 'devin');
  const script = `#!${process.execPath}
import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
lines.on('line', line => {
 const row=JSON.parse(line);
 if (process.argv.slice(2).join(' ') !== 'acp --process-model daemon' || process.env.DEVIN_FIXTURE_PROXY !== 'keep') process.exit(2);
 console.log(JSON.stringify({ jsonrpc:'2.0', id:row.id, result:${JSON.stringify(init)} }));
});
`;
  await writeFile(executable, script, { mode: 0o700 });
  await chmod(executable, 0o700);
  assert.deepEqual(await devinExecutable({ env: { PATH: '/no-devin' } }), { file: executable, protected: false });
  await assert.rejects(devinExecutable({ env: { RA_DEVIN_BIN: 'devin', PATH: dir } }), { code: 'devin_acp_executable_path_invalid' });
  await assert.rejects(devinExecutable({ env: { RA_DEVIN_BIN: '/missing/devin', PATH: dir } }), { code: 'devin_acp_executable_unavailable' });
  await assert.rejects(devinExecutable({ env: { RA_DEVIN_BIN: executable + '\0', PATH: dir } }),
    { code: 'devin_acp_executable_path_invalid', protected: true });
  const plain = path.join(dir, 'not-executable');
  await writeFile(plain, 'fixture', { mode: 0o600 });
  await assert.rejects(devinExecutable({ env: { RA_DEVIN_BIN: plain, PATH: dir } }),
    { code: 'devin_acp_executable_unavailable', protected: true });
  const launchFailed = new DevinAcpRuntime({ connect: options => DevinAcpClient.connect({ ...options,
    env: { RA_DEVIN_BIN: executable, PATH: dir }, requestMs: 1000 }) });
  const { acpDiagnostic, ...readiness } = await launchFailed.probe();
  assert.deepEqual(readiness, { available: false, reason: 'devin_acp_handshake_failed', protected: true });
  assert.deepEqual([acpDiagnostic.stage, acpDiagnostic.exit_code, acpDiagnostic.protected],
    ['initialize', 2, true]);
  const client = await DevinAcpClient.connect({ env: { RA_DEVIN_BIN: executable, DEVIN_FIXTURE_PROXY: 'keep' }, requestMs: 1000 });
  assert.equal(client.protected, true);
  assert.equal(client.info.agentInfo.version, '3000.16.16');
  client.close();
});

test('Devin directory rechecks cwd and never loads a foreign or held writer', async () => {
  const { client, runtime } = fixture();
  const rows = await runtime.list(project);
  assert.deepEqual(rows.map(row => row.id), [ref.threadId]);
  client.held = true;
  await assert.rejects(runtime.history(ref), { code: 'native_session_claimed' });
  assert.equal(client.calls.some(([method]) => method === 'session/load'), false);
  client.held = false;
  client.racedWriter = true;
  await assert.rejects(runtime.start(ref, { requestId: 'race', content: [message('fixture')] }), { code: 'native_session_claimed' });
  assert.equal(client.calls.some(([method]) => method === 'session/prompt'), false);
});

test('Devin persist-on-create closes the writer and replays native text and tool identities', async () => {
  const { client, runtime } = fixture();
  const { threadId, ...newRef } = ref;
  assert.equal((await runtime.create(newRef)).threadId, ref.threadId);
  assert(client.calls.some(([method]) => method === 'session/close'));
  client.replay = [
    { sessionUpdate: 'user_message_chunk', content: message('synthetic prompt'), _meta: { 'cognition.ai/clientMessageId': 'req' } },
    { sessionUpdate: 'tool_call', toolCallId: 'exec:1#original', rawInput: {command:'fixture'}, kind: 'execute' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'exec:1#original', status: 'completed' },
    { sessionUpdate: 'agent_message_chunk', content: message('reply'), _meta: { 'cognition.ai/eventId': '781' } },
    { sessionUpdate: 'user_message_chunk', content: message('another'), _meta: { 'cognition.ai/clientMessageId': 'other' } },
    { sessionUpdate: 'agent_message_chunk', content: message('another reply'), _meta: { 'cognition.ai/eventId': '783' } },
  ];
  const result = await runtime.history(ref);
  assert.deepEqual(result.rows.map(row => row.id), ['req','exec:1#original','781','other','783']);
  assert.equal(result.rows[1].tool.status, 'completed');
  assert.deepEqual(devinReplayResult(result.rows, 'req', 'synthetic prompt'), { nativeMessageId: 'req', resultId: '781', output: 'reply' });
  assert.equal(devinReplayResult(result.rows, 'req', 'different prompt'), undefined);
  assert.equal((await runtime.setSetting(ref, 'permission', 'plan')).value, 'plan');
  await assert.rejects(runtime.setSetting(ref, 'permission', 'made-up'), { code: 'native_setting_not_available' });
});

test('Devin late acceptance uses the prompt client ID and never submits twice', async () => {
  const { client, runtime, send } = fixture();
  const turn = await send('request-1');
  await assert.rejects(runtime.setSetting(ref, 'permission', 'plan'), { code: 'session_busy_or_waiting' });
  assert.equal(client.changedMode, 'accept-edits');
  client.user('different', 'wrong turn');
  assert.equal(await runtime.accepted(turn), false);
  client.user('request-1', 'synthetic');
  assert.equal(await runtime.accepted(turn), true);
  client.update({ sessionUpdate: 'agent_message_chunk', content: message('verified reply') });
  client.end('request-1');
  await turn.completion.promise;
  assert.equal(turn.state, 'completed');
  assert.equal(turn.output, 'verified reply');
  assert.equal(runtime.find(ref, 'request-1'), turn);
  await assert.rejects(send('request-1'), { code: 'operation_id_conflict' });
  assert.equal(client.calls.filter(([method]) => method === 'session/prompt').length, 1);
});

test('Devin permissions can be the first acceptance event and keep numeric and string wire IDs distinct', async () => {
  const { client, runtime, send } = fixture();
  const turn = await send('early-permission');
  const frame = id => ({ id, method: 'session/request_permission', params: { sessionId,
    toolCall: { toolCallId: 'tool:' + typeof id }, options: [{ optionId: 'allow', kind: 'allow_once' }] } });
  client.emit('request', frame(77));
  client.emit('request', frame(77));
  client.emit('request', frame('77'));
  assert.equal(await runtime.accepted(turn), true);
  assert.equal(turn.pending.size, 2);
  for (const request of turn.pending.values()) {
    runtime.answer(turn, request.id, 'once');
    assert.equal(client.calls.at(-1)[1], request.wireId);
  }
  client.update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool:number', status: 'in_progress' });
  client.emit('request', frame(77));
  assert.equal(turn.pending.size, 0);
  assert.deepEqual(client.calls.filter(([method]) => method === 'reply').map(([, id]) => id), [77, '77']);
  runtime.cancel(turn);
  client.end(turn.requestId, 'cancelled');
  await turn.completion.promise;
  assert.equal(turn.state, 'cancelled');
});

test('Devin native archive support depends on observed capabilities and stops retrying Method not found', async t => {
  const { client, runtime } = fixture();
  client.info = { ...init, agentInfo: { ...init.agentInfo, version: '3000.16.17' },
    agentCapabilities: { ...init.agentCapabilities, sessionCapabilities: { archive: {} } } };
  const driver = createDevinAcpDriver(runtime);
  const invoke = client.call.bind(client);
  let archiveCalls = 0;
  t.mock.method(client, 'call', async (method, params) => {
    if (method === 'session/list') return { sessions: [{ sessionId, cwd: project }] };
    if (method === 'session/archive') {
      archiveCalls++;
      throw Object.assign(Error('Method not found'), { code: 'devin_acp_request_failed', rpcCode: -32601 });
    }
    return invoke(method, params);
  });
  assert((await driver.session.manageSession(ref, { action: 'actions' })).actions.includes('archive'));
  await assert.rejects(driver.session.manageSession(ref, { action: 'archive' }),
    { code: 'native_operation_unsupported', rpcCode: -32601 });
  await assert.rejects(driver.session.manageSession(ref, { action: 'archive' }), { code: 'native_operation_unsupported' });
  assert.equal(archiveCalls, 1);
  assert(!(await driver.session.manageSession(ref, { action: 'actions' })).actions.includes('archive'));
});

test('Devin session close failure preserves an unrelated prompt on the shared client', async t => {
  const { client, runtime } = fixture();
  const other = 'second-session', second = devinAcpBinding('paired-test', project, devinThread(other));
  const call = client.call.bind(client);
  let closeFails = true;
  t.mock.method(client, 'call', async (method, params, opts) => {
    if (method === 'session/list') return { sessions: [{ sessionId, cwd: project }, { sessionId: other, cwd: project }] };
    if (method === 'session/close' && params.sessionId === sessionId && closeFails)
      throw Object.assign(Error('close timed out'), { code: 'devin_acp_receipt_timeout', outcomeUnknown: true });
    return call(method, params, opts);
  });
  const turn = await runtime.start(second, { requestId: 'shared-running', content: [message('fixture')] });
  assert.deepEqual((await runtime.history(ref)).rows, []);
  assert.equal(runtime.owns(turn), true);
  assert(!client.closed);
  await assert.rejects(runtime.history(ref), { code: 'native_session_claimed' });
  closeFails = false;
  assert.equal((await runtime.changeSession(ref, 'close')).historyPreserved, true);
  client.end(turn.requestId);
  await turn.completion.promise;
  assert.equal(turn.state, 'completed');
  assert.equal(runtime.releasePending.size, 0);
  assert.equal(client.calls.filter(([method]) => method === 'session/prompt').length, 1);
});

test('Devin exact permission options and original native cancellation settle the same turn', async () => {
  const { client, runtime, send } = fixture();
  const turn = await send('permission-task');
  client.user(turn.requestId, 'synthetic');
  client.update({ sessionUpdate: 'tool_call', toolCallId: 'exec:1#same', kind: 'execute',
    title: 'fixture command', rawInput: { command: 'fixture' } });
  client.emit('request', { method: 'session/request_permission', id: 'request-tool', params: { sessionId,
    toolCall: { toolCallId: 'exec:1#same', _meta: { 'cognition.ai/editableCommand': 'fixture' } },
    options: [{ optionId: 'native-once', kind: 'allow_once' }, { optionId: 'never', kind: 'allow_always' }],
  } });
  assert.equal(turn.pending.get('request-tool').command, 'fixture');
  assert.throws(() => runtime.answer(turn, 'another-request', 'once'), { code: 'native_approval_not_current' });
  assert.throws(() => runtime.answer(turn, 'request-tool', 'always'), { code: 'native_approval_not_current' });
  const answered = runtime.answer(turn, 'request-tool', 'once');
  assert.equal(answered.toolId, 'exec:1#same');
  assert.deepEqual(client.calls.at(-1), ['reply','request-tool',{ outcome:{ outcome:'selected', optionId:'native-once' } }]);
  client.update({ sessionUpdate: 'tool_call_update', toolCallId: 'exec:other', status: 'in_progress' });
  assert.equal(await runtime.approvalEvidence(answered), undefined);
  client.update({ sessionUpdate: 'tool_call_update', toolCallId: 'exec:1#same', status: 'in_progress' });
  assert.equal(await runtime.approvalEvidence(answered), 'exec:1#same');
  runtime.cancel(turn);
  runtime.cancel(turn);
  assert.equal(client.calls.filter(([method]) => method === 'session/cancel').length, 1);
  client.end(turn.requestId, 'cancelled');
  await turn.completion.promise;
  assert.equal(turn.state, 'cancelled');
  assert.equal(runtime.active.has(ref.threadId), false);
});

test('wrong terminal message identity and disconnection release without inventing a result', async () => {
  const { client, runtime, send } = fixture();
  let turn = await send('original');
  client.user(turn.requestId, 'synthetic');
  client.end('not-original');
  await turn.completion.promise;
  assert.equal(turn.state, 'unknown');
  assert.equal(runtime.active.has(ref.threadId), false);
  turn = await send('disconnect');
  client.emit('request', { id: 25, method: 'session/request_permission', params: { sessionId,
    toolCall: { toolCallId: 'disconnect-tool' }, options: [{ optionId: 'once', kind: 'allow_once' }] } });
  assert.equal(turn.pending.size, 1);
  client.close();
  await turn.completion.promise;
  assert.equal(turn.state, 'unknown');
  assert.equal(turn.pending.size, 0);
  assert.equal(runtime.active.has(ref.threadId), false);
});

test('the unified directory lists a closed Devin ACP session under its backend transport', async t => {
  const { addDevice } = await load('lib/auth.mjs');
  const { dispatchCompact } = await load('server/integrations/ra-mcp/compact.mjs');
  const { overviewSnapshot } = await load('server/overview.mjs');
  const { device } = addDevice('Devin directory fixture');
  const client = new Client();
  t.mock.method(devinAcp, 'connectNative', async () => client);
  t.after(() => devinAcp.close());
  const created = await devinAcp.create(devinAcpBinding(device.id, project));

  const list = async detail => {
    const response = await dispatchCompact({ device, client: 'fixture', scope: 'ra:read' },
      'ra_read', { action: 'list_sessions', params: { app: 'devin', detail } });
    assert(!response.isError, response.content[0].text);
    return JSON.parse(response.content[0].text).sessions.filter(row => row.thread_id === created.threadId);
  };
  assert.deepEqual((await list(false)).map(row => [row.app, row.window_id, row.transport, row.workspace]),
    [['devin', 'backend', undefined, project]]);
  assert.deepEqual((await list(true)).map(row => [row.app, row.window_id, row.transport, row.workspace]),
    [['devin', 'backend', 'devin:acp', project]]);
  assert.deepEqual(overviewSnapshot(device.id).sessions.filter(row => row.threadId === created.threadId)
    .map(row => [row.app, row.windowId, row.transport, row.workspace]),
  [['devin', 'backend', 'devin:acp', project]]);
  assert.deepEqual(client.calls.filter(([method]) => method === 'session/close').map(([, params]) => params),
    [{ sessionId }]);
});
