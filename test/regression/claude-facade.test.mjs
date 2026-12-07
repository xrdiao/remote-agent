import { internalMcpPacket, nativeOperationResult } from './fixtures/internal-mcp.mjs';
import { taskWrites } from '../../server/integrations/ra-mcp/result-view.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const home = os.homedir();
assert.equal(fs.realpathSync(home), fs.realpathSync(process.env.RA_MCP_TEST_ROOT));
assert(home.startsWith(import.meta.dirname + '/.test-'));
const app = 'claude';
const project = path.join(home, 'project');
const other = path.join(home, 'other');
assert.equal(process.env.CLAUDE_CONFIG_DIR, path.join(home, 'claude-config'));
for (const dir of [project, other]) fs.mkdirSync(dir);
globalThis.fetch = () => { throw Error('Unexpected network request from fake SDK candidate'); };
globalThis.WebSocket = class { constructor() { throw Error('Unexpected CDP connection'); } };
const rows = new Map(), history = new Map(), owned = new Set(), cleaned = [];
const transcriptDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', project.replace(/[^a-zA-Z0-9-]/g, '-'));
fs.mkdirSync(transcriptDir, { recursive: true });
const transcript = id => path.join(transcriptDir, id + '.jsonl');
const readerEntry = process.env.RA_CLAUDE_SDK_ENTRY;
const nativeReader = readerEntry && await import(pathToFileURL(path.resolve(readerEntry)));
if (nativeReader) {
  const metadata = JSON.parse(fs.readFileSync(path.join(path.dirname(readerEntry), 'package.json'), 'utf8'));
  assert.equal(metadata.name, '@anthropic-ai/claude-agent-sdk');
  assert.equal(metadata.version, '0.3.334');
}
const transcriptTip = new Map();
const writeNative = (id, ...messages) => {
  for (const { session_id, user_message_uuid, user_message_uuids, isReplay, ...frame } of messages) {
    assert.equal(session_id, id);
    const row = { sessionId: id, cwd: project, version: '2.1.334', timestamp: new Date().toISOString(),
      isSidechain: false, parentUuid: transcriptTip.get(id) || null, ...frame };
    fs.appendFileSync(transcript(id), JSON.stringify(row) + '\n');
    transcriptTip.set(id, row.uuid);
  }
  const stat = fs.statSync(transcript(id));
  Object.assign(rows.get(id), { lastModified: Math.trunc(stat.mtimeMs), fileSize: stat.size });
};
const inputs = [], queries = [];
let drive;
const replay = value => ({ ...value, isReplay: true });
const linked = (input, type, rest = {}) => ({ type, session_id: input.session_id, uuid: randomUUID(),
  user_message_uuid: input.uuid, user_message_uuids: [input.uuid], ...rest });
const completed = (input, text = 'CLAUDE_FIXTURE_OK') => linked(input, 'result', { subtype: 'success',
  terminal_reason: 'completed', is_error: false, result: text });
const persistNative = (options, input) => {
  if (options.sessionId) {
    assert.equal(options.sessionId, input.session_id);
    owned.add(input.session_id);
    rows.set(input.session_id, { sessionId: input.session_id, cwd: options.cwd, summary: 'Claude fixture', lastModified: 1 });
    history.set(input.session_id, []);
  } else {
    assert.equal(options.resume, input.session_id);
    assert.equal(rows.get(input.session_id)?.cwd, options.cwd);
  }
  history.get(input.session_id).push(input);
};

function controlledQueue() {
  const frames = [];
  let wake, closed = false;
  return {
    emit(frame) { frames.push(frame); wake?.(); },
    close() { closed = true; wake?.(); },
    async *[Symbol.asyncIterator]() {
      while (!closed || frames.length) {
        if (frames.length) yield frames.shift();
        else await new Promise(resolve => { wake = resolve; });
      }
    },
  };
}

const sdk = {
  async listSessions({ dir } = {}) { return [...rows.values()].filter(row => !dir || row.cwd === dir); },
  async getSessionInfo(id, { dir } = {}) {
    const row = rows.get(id);
    if (dir && row?.cwd !== dir) return;
    if (nativeReader && row?.fileSize) return nativeReader.getSessionInfo(id, { dir });
    return row && { ...row };
  },
  async getSessionMessages(id, { dir } = {}) { return (await this.getSessionInfo(id, { dir })) ? history.get(id) : []; },
  async importSessionToStore(id, store, { dir, includeSubagents }) {
    assert.equal(dir, project);
    assert.equal(includeSubagents, false);
    if (nativeReader) {
      await nativeReader.importSessionToStore(id, store, { dir, includeSubagents });
    } else {
      const lines = fs.readFileSync(transcript(id), 'utf8').trimEnd().split('\n');
      await store.append({ sessionId: id }, lines.map(JSON.parse));
    }
    sdk.afterTranscriptRead?.();
  },
  async deleteSession(id, { dir } = {}) {
    assert(owned.has(id) && rows.get(id)?.cwd === dir);
    rows.delete(id);
    history.delete(id);
    transcriptTip.delete(id);
    if (fs.existsSync(transcript(id))) fs.unlinkSync(transcript(id));
  },
  async archiveSession(id, { dir } = {}) { assert(rows.get(id)?.cwd === dir); rows.get(id).archived = true; },
  async renameSession(id, title, { dir } = {}) { assert(rows.get(id)?.cwd === dir); rows.get(id).customTitle = title; },
  query({ prompt, options }) {
    const stream = controlledQueue();
    assert.equal(options.permissionMode, 'default');
    assert([project, other].includes(options.cwd));
    const query = { ...stream, options, stops: 0, execute: drive, pullInput: () => prompt.next(),
      ...(options.mcpServers ? {
        initializationResult: async () => ({}),
        mcpServerStatus: async () => [{ name: 'ra-fusion', source: 'sdk', status: 'connected', tools: [] }],
      } : {}),
      async *[Symbol.asyncIterator]() {
        try { yield* stream; }
        finally { await query.finishNative?.(); }
      },
    };
    queries.push(query);
    void prompt.next().then(({ value }) => {
      assert(value?.uuid);
      inputs.push(value);
      query.input = value;
      persistNative(options, value);
      query.emit({ type: 'system', subtype: 'init', session_id: value.session_id,
        capabilities: sdk.testCapabilities ?? ['interrupt_receipt_v1', 'msg_lifecycle_v1', 'request_marker_lists_v1'] });
      return query.execute(query, value);
    }).catch(error => { query.error = error; query.close(); });
    return query;
  },
};
function asResult(query, input, output) {
  history.get(input.session_id).push(linked(input, 'assistant', { message: { role: 'assistant', content: output } }));
  query.emit(completed(input, output));
}

globalThis[Symbol.for('ra.qa.claude.sdk')] = sdk;
registerHooks({ load(url, context, next) {
  const module = next(url, context);
  let source = String(module.source);
  if (url.endsWith('/server/drivers/claude/sdk.mjs')) {
    const original = 'export const loadClaudeSdk = createHostedClaudeSdk();';
    assert(source.includes(original));
    source = source.replace(original, `export const loadClaudeSdk = async () => ({
      sdk: globalThis[Symbol.for('ra.qa.claude.sdk')], version: '0.3.334', bundledCliVersion: '2.1.334', entry: import.meta.url,
    });`);
  }
  if (url.endsWith('/server/agents/registry.mjs')) {
    const original = 'task: createClaudeTaskAdapter(agentDefinitions.claude)';
    assert(source.includes(original));
    source = source.replace(original, 'task: createClaudeTaskAdapter(agentDefinitions.claude, { ackTimeoutMs: 75, decisionTimeoutMs: 80 })');
  }
  return { ...module, source };
}});

const { addDevice } = await import('../../lib/auth.mjs');
const { fusionState } = await import('../../server/fusion/state.mjs');
const { compactDefinitions, dispatchCompact } = await import('../../server/integrations/ra-mcp/compact.mjs');
const { readOperationRecord } = await import('../../server/integrations/ra-mcp/operation-archive.mjs');
const { initializeDurableTaskDispatch, runTool } = await import('../../server/integrations/ra-mcp/tools.mjs');
const { AGENT_REGISTRY, getFusionProvider } = await import('../../server/agents/registry.mjs');
const { discoverNativeApps } = await import('../../server/integrations/ra-mcp/native-apps.mjs');
const { listWindows } = await import('../../server/windows.mjs');
const { Session } = await import('../../server/session.mjs');
const { connectNativeTaskSignals } = await import('../../server/agent/native-task-signals.mjs');
const { codexBackend } = await import('../../server/drivers/codex/app-server/state.mjs');
const { openCode } = await import('../../server/drivers/opencode/state.mjs');
const { pendingOutboundEvents, getStoredTask } = await import('../../server/integrations/ra-mcp/tasks.mjs');
const { dispatchCapacity } = await import('../../server/agent/dispatch-capacity.mjs');
fusionState.initialize();
const stopSignals = connectNativeTaskSignals(codexBackend, openCode);
test.after(() => stopSignals());
const identity = () => addDevice('Claude fixture', { publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  .publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') }).device;
const device = identity(), stranger = identity();
const access = { device, scope: 'ra:read ra:control', client: 'offline-claude-candidate' };

async function call(side, action, params, principal = access) {
  if (side === 'control' && params.operation_id === undefined && params.client_request_id === undefined)
    params = { ...params, client_request_id: randomUUID() };
  if (taskWrites.has(action) || action === 'operation_status') params = { ...params, detail: true };
  const packet = side.startsWith('internal-') ? await internalMcpPacket(runTool, principal, side, action, params)
    : await dispatchCompact(principal, 'ra_' + side, { action, params });
  return { error: packet.isError === true, receipt: JSON.parse(packet.content[0].text) };
}
async function checkSendReceipt(operationId, principal = access) {
  await good('internal-control', 'reconcile_operation', { target_operation_id: operationId }, principal);
  return good('read', 'operation_status', { operation_id: operationId }, principal);
}

async function good(...args) {
  const { error, receipt } = await call(...args);
  assert(!error, `${args[1]}: ${JSON.stringify(receipt)}`);
  return receipt;
}
const submit = (request, prompt, extra = {}) => call('control', 'submit_task', {
  app, project_path: project, prompt, client_request_id: request, session_policy: 'new', ...extra,
});
// Assert exact native evidence from the internal fresh read.
const readTask = task_id => good('internal-read', 'get_task', { task_id });
const stored = task_id => getStoredTask(device, task_id);
const address = thread_id => ({ app, project_path: project, thread_id });
const continueTask = (task, request) => call('control', 'submit_task', { app, project_path: project,
  prompt: 'continue the same native session', continue_task_id: task.task_id, client_request_id: request });
async function wait(read, verify, timeout = 2000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (verify(result)) return result;
    await delay(7);
  } while (Date.now() < deadline);
  assert.fail('Expected exact candidate evidence did not reach task state');
}
function run(name, fn) {
  test(name, async () => {
    try { await fn(); }
    finally {
      for (const query of queries) query.close();
      for (const id of owned) {
        const row = rows.get(id);
        if (row) await sdk.deleteSession(id, { dir: row.cwd });
        assert(!rows.has(id));
        cleaned.push(id);
        owned.delete(id);
      }
    }
    assert(!owned.size);
    for (const query of queries) assert.ifError(query.error);
  });
}

run('windowless describe, cold/list/read, create-only/start, continuation, direct UUID and UI projection', async () => {
  assert.deepEqual(compactDefinitions.map(tool => tool.name), ['ra_read','ra_control']);
  assert.equal(AGENT_REGISTRY.claude.ui.kind, 'headless');
  assert.equal(getFusionProvider(app)?.worker, true); assert.equal(getFusionProvider(app)?.controller, true);
  const windows = await listWindows([], app);
  assert.deepEqual(windows.map(row => row.id), [app]);
  const declared = await good('read', 'describe', { action: 'read_session', detail: true });
  assert.deepEqual(declared.inputSchema.properties.app.enum, ['opencode', 'codex', 'cursor', 'devin', app, 'agy']);
  assert.deepEqual(declared.inputSchema.oneOf.map(branch => branch.required),
    [['window_id'], ['window_id', 'project_path'], ['project_path'], ['project_path'], []]);
  assert(!declared.inputSchema.oneOf.at(-1).properties.app.enum.includes(app));
  assert((await call('read', 'read_session', { app, thread_id: randomUUID(), window_id: project })).error);
  assert((await call('read', 'read_session', { app: 'codex', thread_id: 'old-thread' })).error);
  assert((await call('control', 'submit_task', { app, project_path: project, prompt: 'reject', when: 'queue' })).error);
  assert((await call('control', 'submit_task', { app, project_path: project, prompt: 'reject', window_id: project })).error);
  drive = (query, input) => { query.emit(replay(input)); asResult(query, input, 'native assistant output'); };
  const created = await good('internal-control', 'create_task', { app, project_path: project, prompt: 'hello',
    client_request_id: 'create-only', session_policy: 'new', approval_mode: 'ask' });
  assert.equal(created.result.state, 'QUEUED');
  assert.equal(inputs.length, 0);
  const started = await good('internal-control', 'start_task', { task_id: created.task_id, client_request_id: 'start-once' });
  assert.equal(started.state, 'ACKNOWLEDGED');
  assert.equal(started.result.window_id, '');
  const thread = started.result.thread_id;
  assert.equal(inputs[0].session_id, thread);
  assert.equal(inputs[0].uuid, started.task_id);
  assert.equal(started.result.dispatch_boundary.message_id, inputs[0].uuid);
  assert.equal((await wait(() => stored(started.task_id), row => row.state === 'COMPLETED')).output, 'native assistant output');
  const history = await good('read', 'read_session', address(thread));
  assert.deepEqual(history.messages.map(x => x.role), ['user','assistant']);
  assert(!history.window_id);
  assert.equal((await good('read', 'list_sessions', { app })).sessions[0].thread_id, thread);
  const catalog = await discoverNativeApps(device, row => row.workspace === project, { validDevice: async () => true,
    snapshot: async () => ({ sessions: [] }), nativeInfo: async () => ({ targets: [], connected: false }),
    capabilities: app => AGENT_REGISTRY[app].ui.capabilities });
  assert.equal(catalog.apps.claude.sessions[0].thread_id, thread);
  assert.equal(catalog.apps.claude.runtime_availability.sdk_version, '0.3.334');
  assert.equal(catalog.apps.claude.static_capabilities.nativeQueue, undefined);
  assert((await call('read', 'read_session', { ...address(thread), project_path: other })).error);
  assert((await call('read', 'get_task', { task_id: started.task_id }, { ...access, device: stranger })).error);

  const resumed = await good('control', 'submit_task', { app, project_path: project, prompt: 'continue',
    continue_task_id: started.task_id, client_request_id: 'resume-exact' });
  assert.equal(resumed.result.thread_id, thread);
  assert.equal(queries.at(-1).options.resume, thread);
  assert.notEqual(inputs.at(-1).uuid, inputs[0].uuid);
  await wait(() => readTask(resumed.task_id), row => row.state === 'COMPLETED');
  const directArgs = { ...address(thread), message: 'direct', client_request_id: 'raw-once' };
  const direct = await good('control', 'send_message', directArgs);
  assert.equal(direct.operation_id, inputs.at(-1).uuid);
  assert.equal(direct.result.native_message_id, direct.operation_id);
  const count = inputs.length;
  assert.equal((await good('control', 'send_message', directArgs)).operation_id, direct.operation_id);
  assert.equal(inputs.length, count);
  assert.deepEqual((await good('read', 'read_session', { ...address(thread), view: 'actions' })).actions, ['rename','archive','delete']);
  assert((await call('control', 'send_message', { ...directArgs, client_request_id: 'raw-now', when: 'now' })).error);

  const emissions = [];
  const client = Object.assign(new EventEmitter(), { readyState: 1, send: data => emissions.push(JSON.parse(data)) });
  const session = new Session(client, device.id);
  try {
    await session.attach({ id: app, windowId: project, threadId: thread, project: { root: project, host: '' } });
    assert.equal(session.cdp, null);
    assert.equal(session.threadId, thread);
    assert(emissions.some(frame => frame.t === 'attached' && frame.app === app));
  } finally { session.dispose(); }
});

async function startWithLateNativeFlush(request) {
  const draining = Promise.withResolvers(), flush = Promise.withResolvers();
  let result;
  drive = (query, input) => {
    const id = input.session_id;
    const thinking = linked(input, 'assistant', { message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'fixture' }] } });
    // On the pinned SDK only the first assistant block carries the user UUID.
    const assistant = { type: 'assistant', uuid: randomUUID(), session_id: id,
      message: { role: 'assistant', content: [{ type: 'text', text: 'persisted result' }] } };
    query.finishNative = async () => {
      draining.resolve(Date.now());
      await flush.promise;
      writeNative(id, thinking, assistant);
      history.get(id).push(thinking, assistant);
    };
    writeNative(id, input);
    query.emit(replay(input));
    query.emit(thinking);
    query.emit(assistant);
    result = completed(input, 'persisted result');
    query.emit(result);
  };
  const { error, receipt } = await submit(request, 'native prompt');
  assert.equal(error, false, JSON.stringify(receipt));
  const resultReceivedAt = await draining.promise;
  return { receipt, result, resultReceivedAt, flush };
}

async function finishLateFlush(turn) {
  // Advance the real filesystem mtime beyond the in-memory result time.
  // The deferred above fixes the order independently of the wall clock.
  try { await delay(20); }
  finally { turn.flush.resolve(); }
  const done = await wait(() => readTask(turn.receipt.task_id), row => row.state === 'COMPLETED');
  const id = done.thread_id;
  assert.equal(done.native_result_id, turn.result.uuid);
  await wait(() => rows.get(id).lastModified, at => at > turn.resultReceivedAt);
  return done;
}

run('terminal result is hidden while the native iterator still owns the turn', async () => {
  const turn = await startWithLateNativeFlush('native-release-order');
  try {
    assert.equal((await readTask(turn.receipt.task_id)).state, 'RUNNING');
    assert.equal((await good('read', 'read_session', address(turn.receipt.result.thread_id))).busy, true);
  } finally {
    const done = await finishLateFlush(turn);
    assert.equal((await good('read', 'read_session', address(done.thread_id))).busy, false);
  }
});

run('continue_task_id resumes immediately after an exact late native flush', async () => {
  const turn = await startWithLateNativeFlush('native-late-flush');
  const done = await finishLateFlush(turn);
  const id = done.thread_id;
  const first = await good('read', 'read_session', address(id));
  assert(first.messages.some(row => row.role === 'assistant' && row.text === 'persisted result'));
  assert((await good('read', 'list_sessions', { app })).sessions.some(row => row.thread_id === id));
  drive = (query, input) => {
    const assistant = linked(input, 'assistant', { message: { role: 'assistant', content: 'continued' } });
    writeNative(input.session_id, input, assistant);
    history.get(input.session_id).push(assistant);
    query.emit(replay(input));
    query.emit(assistant);
    query.emit(completed(input, 'continued'));
  };
  const count = queries.length;
  const resumed = await continueTask(done, 'native-late-resume');
  assert.equal(resumed.error, false, JSON.stringify(resumed.receipt));
  assert.equal(resumed.receipt.result.thread_id, id);
  assert.equal(queries.length, count + 1);
  assert.equal(queries.at(-1).options.resume, id);
  assert.notEqual(resumed.receipt.task_id, done.task_id);
  assert.equal(queries.at(-1).input.uuid, resumed.receipt.task_id);
  await wait(() => readTask(resumed.receipt.task_id), row => row.state === 'COMPLETED');
  const direct = await good('control', 'send_message', { ...address(id), message: 'direct after resume',
    client_request_id: 'direct-after-native-resume' });
  assert.equal(queries.at(-1).input.uuid, direct.operation_id);
  assert.equal(queries.at(-1).options.resume, id);
  const auto = await good('control', 'submit_task', { app, project_path: project, prompt: 'reuse',
    client_request_id: 'reuse-native-session' });
  assert.equal(auto.result.thread_id, id);
  await wait(() => readTask(auto.task_id), row => row.state === 'COMPLETED');
});

run('a live native writer, a changed revision and a foreign transcript branch each block resume', async () => {
  const done = await finishLateFlush(await startWithLateNativeFlush('native-foreign-guard'));
  const id = done.thread_id;
  const count = queries.length;
  const blocked = async request => {
    const { error, receipt } = await continueTask(done, request);
    assert.equal(error, true, JSON.stringify(receipt));
    assert.equal(receipt.result.error, 'session_busy_or_waiting', JSON.stringify(receipt));
    assert.equal(queries.length, count);
  };
  const directory = path.join(process.env.CLAUDE_CONFIG_DIR, 'sessions');
  fs.mkdirSync(directory, { recursive: true });
  // Exact native registry record backed by a live PID. The PID is checked
  // with signal 0, and the fixture never starts or signals a Claude process.
  const marker = path.join(directory, process.pid + '.json');
  fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, sessionId: id, cwd: project }));
  try { await blocked('native-live-writer'); }
  finally { fs.unlinkSync(marker); }

  const external = { type: 'user', uuid: randomUUID(), session_id: id,
    parentUuid: done.native_message_id, message: { role: 'user', content: 'External branch prompt' } };
  sdk.afterTranscriptRead = () => writeNative(id, external);
  try { await blocked('native-revision-changed'); }
  finally { delete sdk.afterTranscriptRead; }
  // The SDK's projected history can still show the owned branch as its tip.
  assert(!history.get(id).some(row => row.uuid === external.uuid));
  await blocked('native-foreign-branch');
});

run('native pending identity, permission once, multi-question, durable outbox and no repeat approval', async () => {
  const permission = 'req-permission-001', question = 'req-question-001';
  const tool = async (query, input, toolName, nativeInput, requestId, toolUseID) => {
    const response = await query.options.canUseTool(toolName, nativeInput, { requestId, toolUseID, signal: new AbortController().signal });
    query.emit({ type: 'user', uuid: randomUUID(), session_id: input.session_id, message: { content: [
      { type: 'tool_result', tool_use_id: toolUseID, is_error: response.behavior === 'deny' },
    ] } });
    return response;
  };
  drive = async (query, input) => {
    query.emit(replay(input));
    assert.equal((await tool(query, input, 'Write', { file_path: path.join(project, 'fixture.txt') }, permission, 'tool-write-001')).behavior, 'allow');
    const responses = await tool(query, input, 'AskUserQuestion', { questions: [
      { question: 'Color?', header: 'Color', options: [{ label: 'Blue' }, { label: 'Red' }], multiSelect: false },
      { question: 'Pick numbers?', header: 'Set', options: [{ label: 'One' }, { label: 'Two' }], multiSelect: true },
    ] }, question, 'tool-question-001');
    assert.deepEqual(responses.updatedInput.answers, { 'Color?': 'Blue', 'Pick numbers?': 'One, Two' });
    asResult(query, input, 'answered once');
  };
  const { receipt } = await submit('approval-question', 'ask tool');
  const id = receipt.task_id;
  const permissionWaiting = await wait(() => stored(id), row => row.pending?.id === permission);
  assert.equal(permissionWaiting.state, 'WAITING');
  assert.equal(permissionWaiting.pending.native.toolUseId, 'tool-write-001');
  const allowed = await good('control', 'approve_task', { task_id: id, kind: 'permission', decision: 'once', request_id: permission,
    client_request_id: 'approve-write' });
  assert.equal(allowed.result.approval_response.evidence.toolUseId, 'tool-write-001');
  assert(allowed.result.approval_response.evidence.nativeResultId);
  const questionWaiting = await wait(() => stored(id), row => row.pending?.id === question);
  assert.equal(questionWaiting.pending.native.toolUseId, 'tool-question-001');
  const answer = { task_id: id, kind: 'question', decision: 'once', request_id: question,
    answers_json: JSON.stringify([['Blue'], ['One','Two']]), client_request_id: 'answer-native-question' };
  const approved = await good('control', 'approve_task', answer);
  assert.equal((await good('control', 'approve_task', answer)).operation_id, approved.operation_id);
  assert((await call('control', 'approve_task', { ...answer, client_request_id: 'another-question-decision' })).error);
  const settled = await wait(() => readTask(id), row => row.state === 'COMPLETED');
  assert(settled.native_result_id);
  const events = pendingOutboundEvents().filter(event => event.taskId === id);
  assert.equal(events.filter(event => event.name === 'task.approval_required').length, 1);
  assert.equal(events.filter(event => event.name === 'task.question_required').length, 1);
  assert.equal(events.find(event => event.name === 'task.completed').nativeTurnId, id);
});

run('late ACK recovers on original task UUID without automatic UNKNOWN reconciliation', async () => {
  drive = (_query, input) => { history.get(input.session_id).pop(); };
  const { error, receipt } = await submit('late-ack', 'delayed');
  assert.equal(error, true);
  assert.equal(receipt.state, 'UNKNOWN');
  const query = queries.at(-1);
  const { task_id: id } = receipt;
  assert.equal(query.input.uuid, id);
  assert.equal(nativeOperationResult(readOperationRecord, receipt).dispatch_boundary.message_id, id);
  assert(!dispatchCapacity(app, { details: true }).holders.flat().some(row => row.taskId === id));
  const count = inputs.length;
  query.emit(completed(query.input, 'late exact'));
  await delay(15);
  assert.equal(stored(id).state, 'UNKNOWN');
  assert.equal((await readTask(id)).state, 'COMPLETED');
  assert.equal(stored(id).native_message_id, id);
  assert.equal((await submit('late-ack', 'delayed')).receipt.operation_id, receipt.operation_id);
  assert.equal(inputs.length, count);
});

run('native interruption must match the active SDK UUID and terminal proof', async () => {
  drive = (query, input) => {
    query.emit(replay(input));
    query.interrupt = async () => {
      query.stops++;
      query.emit(linked(input, 'result', { subtype: 'error_during_execution',
        terminal_reason: 'aborted_streaming', is_error: true }));
      return { still_queued: [] };
    };
  };
  const { receipt } = await submit('cancel-original', 'wait to cancel');
  const q = queries.at(-1);
  await wait(() => readTask(receipt.task_id), row => row.state === 'RUNNING');
  const cancel = await call('control', 'cancel_task', { task_id: receipt.task_id, client_request_id: 'cancel-once' });
  assert.equal(cancel.receipt.result.state, 'RUNNING');
  assert.equal(cancel.receipt.result.cancel_requested, true);
  await wait(() => stored(receipt.task_id), task => task.state === 'CANCELLED');
  assert.equal(stored(receipt.task_id).cancel_native_turn_id, receipt.task_id);
  assert.equal(q.stops, 1);
});

run('a detached native callback keeps its original binding and stays UNKNOWN', async () => {
  drive = (query, input) => query.emit(replay(input));
  const { receipt } = await submit('detached-stream', 'no terminal frame');
  const q = queries.at(-1);
  await wait(() => readTask(receipt.task_id), row => row.state === 'RUNNING');
  q.close();
  const detached = await wait(() => readTask(receipt.task_id), row => row.state === 'UNKNOWN');
  assert.equal(detached.native_request_id, receipt.task_id);
  assert.equal(detached.thread_id, q.input.session_id);
  assert.equal(detached.native_message_id, q.input.uuid);
});

run('raw send uses a durable exact fence and reconciles late ACK by the original operation UUID', async () => {
  drive = (query, input) => { query.emit(replay(input)); asResult(query, input, 'initial'); };
  const { receipt } = await submit('raw-late-session', 'initialize');
  const thread = receipt.result.thread_id;
  await wait(() => readTask(receipt.task_id), row => row.state === 'COMPLETED');
  drive = (_query, input) => { history.get(input.session_id).pop(); };
  const args = { ...address(thread), message: 'raw late', client_request_id: 'raw-late-original' };
  const { receipt: pending } = await call('control', 'send_message', args);
  assert.equal(pending.state, 'UNKNOWN');
  const query = queries.at(-1), count = inputs.length;
  assert.equal(query.input.uuid, pending.operation_id);
  assert.equal(pending.result.thread_id, thread);
  query.emit(completed(query.input, 'exact raw result'));
  const ack = await wait(() => checkSendReceipt(pending.operation_id),
    row => row.state === 'ACKNOWLEDGED');
  assert.equal(ack.result.native_message_id, pending.operation_id);
  assert.equal((await good('control', 'send_message', args)).operation_id, pending.operation_id);
  assert.equal(inputs.length, count);
});

test.after(() => console.log('Cleaned fake Claude session IDs per case:', cleaned.join(', ')));

test.after(() => {
  assert.equal(owned.size, 0);
  console.log('Exact simulated session cleanup:', JSON.stringify(cleaned));
});

for (const disposition of ['same_turn', 'next_turn', 'cancelled']) {
  run('Compact public native next ' + disposition + ' is read back at the original operation', async () => {
    const settled = await finishLateFlush(await startWithLateNativeFlush('append-seed-' + disposition));
    const id = settled.thread_id;
    const ready = Promise.withResolvers();
    drive = (query, input) => {
      const tool = linked(input, 'assistant', { message: { role: 'assistant', content: [
        { type: 'tool_use', name: 'Bash', id: 'test-native-next', input: { command: 'printf fixture' } },
      ] } });
      writeNative(id, input, tool);
      query.emit(replay(input));
      query.emit(tool);
      ready.resolve({ query, input });
    };
    const first = await good('control', 'send_message', { ...address(id), message: 'first', client_request_id: 'first-' + disposition });
    const { query, input } = await ready.promise;
    const addressWithNow = { ...address(id), when: 'now', message: 'follow up' };
    const appendAccess = { ...access, device: stranger };
    assert.equal((await call('control', 'send_message', { ...addressWithNow, project_path: other }, appendAccess))
      .receipt.error, 'claude_native_append_not_current');
    assert.equal((await call('control', 'send_message', { ...addressWithNow, attachments: ['data:text/plain;base64,WA=='] }, appendAccess))
      .receipt.error, 'native_operation_unsupported');
    const count = queries.length;
    const options = { ...addressWithNow, client_request_id: 'append-' + disposition };
    const pending = call('control', 'send_message', options, appendAccess);
    // The second paired device can append to the same conversation and keeps its own operation receipt.
    const { value: next } = await query.pullInput();
    assert.equal(next.priority, 'next');
    assert.deepEqual(next.origin, { kind: 'human' });
    assert.notEqual(next.uuid, input.uuid);
    assert.equal(next.session_id, id);
    const lifecycle = state => ({ type: 'command_lifecycle', uuid: randomUUID(), command_uuid: next.uuid, session_id: id, state });
    query.emit(lifecycle('queued'));
    const { error, receipt } = await pending;
    assert.equal(error, true);
    assert.equal(receipt.state, 'UNKNOWN');
    assert.equal(receipt.operation_id, next.uuid);
    assert.equal(receipt.result.native_append.state, 'NATIVE_QUEUED');
    assert.equal(receipt.result.native_append.original_native_message_id, first.operation_id);
    assert.equal((await call('control', 'send_message', options, appendAccess)).receipt.operation_id, next.uuid);
    assert((await call('read', 'operation_status', { operation_id: next.uuid })).error);
    if (disposition === 'cancelled') {
      let cancellations = 0;
      query.cancelAsyncMessage = async uuid => {
        assert.equal(uuid, next.uuid);
        cancellations++;
        query.emit(lifecycle('cancelled'));
        return true;
      };
      await good('control', 'queue_action', { ...address(id), action: 'remove', queue_id: next.uuid });
      const observed = await checkSendReceipt(next.uuid, appendAccess);
      assert.equal(observed.state, 'ACKNOWLEDGED');
      assert.equal(observed.result.native_turn_id, undefined);
      assert.deepEqual(observed.result.native_append, { state: 'CANCELLED', original_native_message_id: input.uuid });
      assert.equal(cancellations, 1);
      assert.equal(queries.length, count);
      query.emit(completed(input, 'BASE'));
      return;
    }
    if (disposition === 'next_turn') query.emit(completed(input, 'BASE'));
    query.emit(lifecycle('started'));
    query.emit(replay(next));
    const terminal = disposition === 'same_turn'
      ? completed(input, 'BASE KIWI') : completed(next, 'KIWI');
    if (disposition === 'same_turn') terminal.user_message_uuids.push(next.uuid);
    query.emit(terminal);
    const observed = await wait(() => checkSendReceipt(next.uuid, appendAccess),
      row => row.state === 'ACKNOWLEDGED');
    assert.equal(observed.result.native_message_id, next.uuid);
    assert.equal(observed.result.native_turn_id, disposition === 'same_turn' ? input.uuid : next.uuid);
    assert.deepEqual(observed.result.native_append, { state: 'COMPLETED', disposition, original_native_message_id: input.uuid,
      native_result_id: terminal.uuid, user_message_uuids: disposition === 'same_turn' ? [input.uuid, next.uuid] : [next.uuid] });
    assert.deepEqual((await good('control', 'send_message', options, appendAccess)).result.native_append, observed.result.native_append);
    assert.equal(queries.length, count);
  });
}

run('MCP Claude reads back a permission setting for the next submission without changing the active SDK query', async () => {
  drive = (query, input) => { query.emit(replay(input)); };
  const { receipt } = await submit('settings-original', 'hold the SDK writer');
  const q = queries.at(-1), thread = address(receipt.result.thread_id);
  await wait(() => readTask(receipt.task_id), row => row.state === 'RUNNING');
  q.setPermissionMode = () => assert.fail('MCP setting must apply to the next submission');
  const prior = await good('read', 'read_session', { view: 'settings', ...thread, kind: 'permission' });
  assert(prior.items.some(item => item.id === 'plan'));
  const set = await good('control', 'set_session_setting', {
    ...thread, kind: 'permission', value: 'plan', client_request_id: 'claude-setting-next',
  });
  assert.equal(set.result.applies_to, 'next_submission');
  assert.equal((await good('read', 'read_session', { view: 'settings', ...thread, kind: 'permission' })).value, 'plan');
  assert.equal(q.options.permissionMode, 'default');
});

run('Fusion Claude passes chosen settings to the SDK, consumes the permission receipt and interrupts the bound turn', async () => {
  const provider = getFusionProvider(app), threadId = randomUUID(), attemptId = randomUUID();
  const binding = { id: randomUUID(), threadId, project: { root: project, host: '' }, nativeProject: { reserved: true } };
  const context = await provider.open(binding);
  // The SDK metadata probe is already covered by the PWA and Claude-native fixtures.
  // Keep the real Fusion settings and native submit/interaction methods on the test path.
  const withModels = Object.create(provider, { models: { value: async () => [
    { id: 'sonnet', efforts: ['high'] },
  ] } });
  const req = 'fusion-perm-fixture', tool = 'fusion-perm-tool';
  drive = async (query, input) => {
    query.emit(replay(input));
    query.interrupt = async () => {
      query.stops++;
      query.emit(linked(input, 'result', { subtype: 'error_during_execution', terminal_reason: 'aborted_streaming', is_error: true }));
      return { still_queued: [] };
    };
    const response = await query.options.canUseTool('Write', { file_path: path.join(project, 'fixture.txt') },
      { requestId: req, toolUseID: tool, signal: new AbortController().signal });
    assert.equal(response.behavior, 'allow');
    query.emit(linked(input, 'user', { message: { content: [{ type: 'tool_result', tool_use_id: tool, is_error: false }] } }));
  };
  const chosen = { id: attemptId, model: 'sonnet', effort: 'high', sessionRoute: 'created' };
  await withModels.prepareTask(context, chosen, { access: 'write' });
  assert.equal((await withModels.info(null, context, 'settings')).model, 'sonnet');
  const sent = await withModels.submit(null, context, { requestId: attemptId, text: 'Fusion Claude fixture' }, () => {});
  assert.deepEqual([sent.thread, sent.messageId], [threadId, attemptId]);
  const query = queries.at(-1);
  assert.deepEqual([query.options.model, query.options.effort], ['sonnet', 'high']);
  await wait(() => withModels.status(null, context), row => row.state.waiting === req);
  const action = { kind: 'button', item: 'permission:' + req, actionId: 'once' };
  await assert.rejects(withModels.interaction(null, context, action, { ...sent, turnId: 'different' }), /原生轮次不匹配/);
  await withModels.interaction(null, context, action, sent);
  await withModels.stop(null, context, sent);
  assert.equal(query.stops, 1);
});

run('Claude Fusion main reserves and confirms the durable creation UUID', async () => {
  const provider = getFusionProvider(app);
  const requestId = randomUUID(), workerThreadId = randomUUID();
  const phases = [];
  const main = await provider.create(null, null, {
    role: 'main', root: project, requestId,
    beforeCreate: () => phases.push('requested'),
    onCreated: (threadId, root) => phases.push({ threadId, root }),
  });
  assert.equal(main.threadId, requestId);
  assert.equal(main.reserved, true);
  assert.deepEqual(phases, ['requested', { threadId: requestId, root: project }]);
  const worker = await provider.create(null, null, {
    role: 'worker', root: project, requestId, threadId: workerThreadId,
  });
  assert.equal(worker.threadId, workerThreadId);
  await assert.rejects(provider.create(null, null, {
    role: 'main', root: project, requestId, threadId: 'wrong-binding',
  }), /缺少 Claude Fusion 原生会话 UUID/);
});

run('Claude Fusion controller finds the exact waiting turn by its native message ID alone', async () => {
  const provider = Object.create(getFusionProvider(app), { models: { value: async () => [
    { id: 'sonnet', efforts: [] },
  ] } });
  const threadId = randomUUID(), messageId = randomUUID();
  const context = await provider.open({ id: randomUUID(), threadId, project: { root: project, host: '' },
    nativeProject: { reserved: true } });
  const requestId = 'fusion-controller-create-work-permission';
  drive = async (query, input) => {
    query.emit(replay(input));
    query.interrupt = async () => {
      query.stops++;
      query.emit(linked(input, 'result', { subtype: 'error_during_execution', terminal_reason: 'aborted_streaming', is_error: true }));
      return { still_queued: [] };
    };
    await query.options.canUseTool('mcp__ra-fusion__ra_fusion', { action: 'create_work' },
      { requestId, toolUseID: 'fusion-controller-create-work', signal: new AbortController().signal });
  };
  await provider.prepareTask(context, { id: messageId, model: 'sonnet', effort: '', sessionRoute: 'created' }, { access: 'write' });
  const sent = await provider.submit(null, context, { requestId: messageId, text: 'isolated Fusion fixture' }, () => {});
  await wait(() => provider.status(null, context), row => row.state.waiting === requestId);
  try {
    const turn = await provider.readTurn(null, context, { id: sent.messageId, generationId: sent.turnId });
    assert.deepEqual([turn.threadId, turn.id, turn.turnId, turn.current], [threadId, messageId, messageId, true]);
    const mismatch = await provider.readTurn(null, context, { id: messageId, attemptId: randomUUID() });
    assert.equal(mismatch.current, undefined);
  } finally {
    await provider.stop(null, context, sent);
  }
  const stopped = await wait(() => provider.readTurn(null, context, { id: messageId }), turn => turn.ended);
  assert.equal(stopped.current, false);
  assert.equal(queries.at(-1).stops, 1);
});

run('Claude Fusion can observe and stop a composer turn without a Task ID', async () => {
  const provider = getFusionProvider(app), threadId = randomUUID(), messageId = randomUUID();
  const context = await provider.open({ id: randomUUID(), threadId, project: { root: project, host: '' },
    nativeProject: { reserved: true } });
  const { claudeCode } = await import('../../server/drivers/claude/state.mjs');
  const old = sdk.testCapabilities;
  sdk.testCapabilities = [];
  drive = (query, input) => { query.emit(replay(input)); };
  try {
    await claudeCode.start(context.ref, { created: true, messageId, requestId: randomUUID(), prompt: 'Fusion composer fixture',
      controller: { names: [], servers: { 'ra-fusion': { type: 'sdk', name: 'ra-fusion' } } } });
    const native = { threadId, messageId, turnId: messageId, generationId: messageId };
    const exact = await wait(() => provider.readTurn(null, context, { id: messageId, generationId: messageId }),
      row => row.accepted && row.current);
    assert.equal(exact.turnId, messageId);
    await assert.rejects(provider.stop(null, context, { ...native, turnId: randomUUID() }), /未确认停止/);
    await provider.stop(null, context, native);
    const stopped = await wait(() => provider.readTurn(null, context, { id: messageId }), row => row.ended);
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.current, false);
  } finally { sdk.testCapabilities = old; }
});

run('Claude Fusion child reports the exact SDK result while the native iterator drains', async () => {
  const provider = Object.create(getFusionProvider(app), { models: { value: async () => [
    { id: 'sonnet', efforts: [] },
  ] } });
  const threadId = randomUUID(), attemptId = randomUUID();
  const context = await provider.open({ id: randomUUID(), threadId, project: { root: project, host: '' },
    nativeProject: { reserved: true } });
  const draining = Promise.withResolvers(), release = Promise.withResolvers();
  const marker = 'RA_V570_FUSION_CHILD_OK';
  drive = (query, input) => {
    query.finishNative = async () => {
      draining.resolve();
      await release.promise;
    };
    query.emit(replay(input));
  };
  await provider.prepareTask(context, { id: attemptId, model: 'sonnet', effort: '', sessionRoute: 'created' }, { access: 'read' });
  const sent = await provider.submit(null, context, { requestId: attemptId, text: 'isolated child fixture' }, () => {});
  const native = { id: sent.messageId, attemptId, generationId: sent.turnId };
  assert.equal((await provider.readTurn(null, context, native)).current, true);
  const query = queries.at(-1);
  asResult(query, query.input, marker);
  try {
    await draining.promise;
    const result = await provider.readTurn(null, context, native);
    assert.deepEqual([result.id, result.current, result.ended, result.completed, result.text],
      [attemptId, false, true, true, marker]);
    assert.equal((await provider.readTurn(null, context, { ...native, generationId: randomUUID() })).accepted, undefined);
  } finally { release.resolve(); }
});

const loginNotice = 'Not logged in · Please run /login';
const expiredNotice = 'OAuth token has expired. Please obtain a new token or refresh your existing token.';
function assertAuthFailure(task, detail) {
  assert.equal(task.state, 'FAILED');
  assert.equal(task.error, 'claude_authentication_failed');
  assert.equal(task.note, 'claude_authentication_failed');
  assert.equal(task.native_error, detail);
}

run('Claude login notice finishes the original task without a native result frame', async () => {
  drive = (query, input) => {
    history.get(input.session_id).pop();
    query.emit({ type: 'assistant', uuid: randomUUID(), session_id: input.session_id,
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: loginNotice }] } });
  };
  const { receipt } = await submit('native-login-notice', 'SDK login failure without result');
  const query = queries.at(-1);
  assert.equal(query.input.uuid, receipt.task_id);
  assertAuthFailure(nativeOperationResult(readOperationRecord, receipt), loginNotice);
  assertAuthFailure(await readTask(receipt.task_id), loginNotice);
  const trace = await good('internal-read', 'read_task_diagnostics', { task_id: receipt.task_id });
  assert(trace.traces[0].events.some(event => event.phase === 'state' && event.from === 'SUBMITTING'
    && event.to === 'FAILED' && event.reason === 'claude_authentication_failed'));
  assert(trace.traces[0].events.some(event => event.phase === 'submit' && event.native_message_id === receipt.task_id));
  assert(!JSON.stringify(trace).includes(loginNotice));
  assert(!JSON.stringify(trace).includes('SDK login failure without result'));
  assert.equal(stored(receipt.task_id).native_message_id, '');
  assert.equal((await submit('native-login-notice', 'SDK login failure without result')).receipt.task_id, receipt.task_id);
  assert.equal(queries.at(-1), query);
});

run('Claude expired OAuth survives accepted result subtype success with is_error', async () => {
  drive = (query, input) => query.emit(replay(input));
  const { receipt } = await submit('native-expired-oauth', 'SDK OAuth result fails after acknowledgment');
  const query = queries.at(-1);
  await wait(() => readTask(receipt.task_id), row => row.state === 'RUNNING');
  const result = linked(query.input, 'result', { subtype: 'success', is_error: true, result: expiredNotice });
  query.emit(result);
  const task = await wait(() => readTask(receipt.task_id), row => row.state === 'FAILED');
  assertAuthFailure(task, expiredNotice);
  assert.equal(task.native_result_id, result.uuid);
  const event = pendingOutboundEvents().find(event => event.taskId === task.task_id && event.name === 'task.failed');
  assert.equal(event?.nativeTurnId, task.task_id);
});

run('Claude SDK provider error ends an accepted busy task with no result frame', async () => {
  drive = (query, input) => query.emit(replay(input));
  const { receipt } = await submit('native-provider-auth', 'SDK sends a provider authentication error');
  const query = queries.at(-1);
  await wait(() => readTask(receipt.task_id), row => row.state === 'RUNNING');
  const cleanupNative = Promise.withResolvers();
  query.finishNative = () => cleanupNative.promise;
  try {
    query.emit(linked(query.input, 'assistant', { isApiErrorMessage: true, message: { role: 'assistant',
      model: 'claude-test', error: { type: 'authentication_error', message: loginNotice } } }));
    assertAuthFailure(await wait(() => readTask(receipt.task_id), row => row.state === 'FAILED'), loginNotice);
  } finally { cleanupNative.resolve(); }
});

run('Claude exits without a result and the original task releases its seat', async () => {
  drive = (query, input) => query.emit(replay(input));
  const { receipt } = await submit('native-dead-process', 'SDK stream exits without a result');
  const query = queries.at(-1);
  await wait(() => readTask(receipt.task_id), row => row.state === 'RUNNING');
  query.close();
  const { reconcileDispatchClaims } = await import('../../server/agent/dispatch-capacity.mjs');
  await wait(async () => {
    await reconcileDispatchClaims({ app: 'claude', occupancy: true });
    return (await call('read', 'list_tasks', { app: 'claude', detail: true })).receipt;
  }, value => value.tasks.some(row => row.task_id === receipt.task_id && row.state === 'UNKNOWN'));
  assert.match(stored(receipt.task_id).note, /claude_stream_closed_without_exact_result|claude_history_has_prompt_without_terminal_proof/);
  assert.equal(queries.at(-1), query);
});

run('Claude unknown auth failure is reconciled by original task without a resend', async () => {
  drive = (_query, input) => { history.get(input.session_id).pop(); };
  const { receipt } = await submit('native-late-auth', 'Do not acknowledge this submission yet');
  assert.equal(receipt.state, 'UNKNOWN');
  const query = queries.at(-1);
  query.emit(linked(query.input, 'result', { subtype: 'error_during_execution', is_error: true, errors: [expiredNotice] }));
  const task = await wait(() => readTask(receipt.task_id), row => row.state === 'FAILED');
  assertAuthFailure(task, expiredNotice);
  assert.equal(queries.at(-1), query);
  assert.equal(stored(receipt.task_id).native_message_id, '');
});

run('Claude does not classify a quoted or unrelated login notice as native failure', async () => {
  drive = (query, input) => {
    query.emit(replay(input));
    query.emit(linked(input, 'assistant', { user_message_uuid: randomUUID(), user_message_uuids: [],
      error: 'authentication_failed', message: { role: 'assistant', model: '<synthetic>', content: loginNotice } }));
    query.emit(linked(input, 'assistant', { message: { role: 'assistant', model: 'claude-test', content: loginNotice } }));
    query.emit(completed(input, loginNotice));
  };
  const { receipt } = await submit('native-login-quote', 'Quote the login notice');
  const task = await wait(() => readTask(receipt.task_id), row => row.state === 'COMPLETED');
  assert.equal(task.output, loginNotice);
});

run('Claude cancels a legacy SDK query by exact original task when no interrupt receipt exists', async () => {
  let closed = 0;
  sdk.testCapabilities = [];
  try {
    drive = (query, input) => {
      const close = query.close;
      query.close = () => { closed++; close(); };
      query.emit(replay(input));
    };
    const { receipt } = await submit('legacy-owned-query', 'Hold the SDK query');
    await wait(() => readTask(receipt.task_id), row => row.state === 'RUNNING');
    const request = { task_id: receipt.task_id, client_request_id: 'cancel-legacy-owned-query' };
    assert((await call('control', 'cancel_task', request, { ...access, device: stranger })).error);
    assert.equal(closed, 0);
    const { receipt: cancel } = await call('control', 'cancel_task', request);
    assert.equal(cancel.result.state, 'RUNNING');
    assert.equal(nativeOperationResult(readOperationRecord, cancel).cancel_acknowledged, true);
    const task = await wait(() => readTask(receipt.task_id), row => row.state === 'CANCELLED');
    assert.equal(task.note, 'native_turn_interruption_confirmed');
    assert.equal(task.cancel_native_turn_id, receipt.task_id);
    assert.equal(closed, 1);
    assert.equal((await call('control', 'cancel_task', request)).receipt.operation_id, cancel.operation_id);
    assert.equal(closed, 1);
  } finally {
    delete sdk.testCapabilities;
  }
});

run('Claude capability discovery reports the native CLI logged-out status and keeps history readable', async () => {
  drive = (query, input) => { query.emit(replay(input)); asResult(query, input, 'retained history'); };
  const { receipt } = await submit('auth-capability-history', 'Keep this history');
  const task = await wait(() => readTask(receipt.task_id), row => row.state === 'COMPLETED');
  const launcher = path.join(home, 'claude-logged-out');
  fs.writeFileSync(launcher, '#!/bin/sh\n[ "$*" = "auth status" ] || exit 126\nprintf \'%s\\n\' \'{"loggedIn":false}\'\nprintf \'%s\\n\' \''
    + loginNotice + '\' >&2\nexit 1\n', { mode: 0o700 });
  const previous = process.env.RA_CLAUDE_BIN;
  process.env.RA_CLAUDE_BIN = launcher;
  try {
    const catalog = await discoverNativeApps(device, row => row.workspace === project, {}, [app]);
    const claude = catalog.apps.claude;
    assert.equal(claude.runtime_availability.state, 'unavailable');
    assert.equal(claude.runtime_availability.reason, loginNotice);
    assert.equal(claude.service_available, false);
    for (const action of ['create_task', 'create_session', 'send']) {
      assert.equal(claude.actions[action].available, false);
      assert.equal(claude.actions[action].reason, loginNotice);
    }
    assert(claude.sessions.some(session => session.thread_id === task.thread_id));
    const history = await good('read', 'read_session', address(task.thread_id));
    assert(history.messages.some(message => message.role === 'assistant'));
    assert.equal(await getFusionProvider(app).connected(), false);
  } finally {
    process.env.RA_CLAUDE_BIN = previous;
  }
});

for (const late of [false, true]) {
  run('Claude records ' + (late ? 'late' : 'immediate') + ' tool progress after answering and cancels the original turn', async () => {
    const approvalId = late ? 'long-bash-late-progress' : 'long-bash-progress';
    const toolId = 'tool-' + approvalId;
    const answered = Promise.withResolvers();
    drive = async (query, input) => {
      query.emit(replay(input));
      query.interrupt = async () => {
        query.stops++;
        return { still_queued: [] };
      };
      const result = await query.options.canUseTool('Bash', { command: 'fixture long-running command' }, {
        requestId: approvalId, toolUseID: toolId, signal: new AbortController().signal,
      });
      assert.equal(result.behavior, 'allow');
      answered.resolve();
    };

    const { receipt: submitted } = await submit(approvalId, 'Start the fixture Bash');
    const taskId = submitted.task_id;
    const query = queries.at(-1);
    await wait(() => readTask(taskId), task => task.state === 'WAITING');
    const args = { task_id: taskId, kind: 'permission', request_id: approvalId, decision: 'once',
      client_request_id: 'approve-' + approvalId };
    const approval = call('control', 'approve_task', args);
    await answered.promise;
    const progress = changes => ({ type: 'tool_progress', uuid: randomUUID(), session_id: query.input.session_id,
      parent_tool_use_id: null, tool_use_id: toolId, tool_name: 'Bash', elapsed_time_seconds: 1, ...changes });

    if (late) {
      const { receipt } = await approval;
      assert.equal(receipt.state, 'RUNNING');
      assert.equal(nativeOperationResult(readOperationRecord, receipt).pending, null);
      assert.equal(receipt.result.approval_response.state, 'CONFIRMED');
      assert.equal(receipt.result.approval_response.evidence.sdkAnsweredRequestId, approvalId);
      assert.equal(receipt.result.approval_response.evidence.nativeProgressId, undefined);
      query.emit(progress({ tool_use_id: 'another-invocation' }));
      query.emit(progress({ tool_name: 'Edit' }));
      query.emit(progress({ session_id: randomUUID() }));
      query.emit(progress({ parent_tool_use_id: 'subagent' }));
      query.emit(progress({ user_message_uuid: randomUUID() }));
      await delay(12);
      const stillRunning = await readTask(taskId);
      assert.equal(stillRunning.state, 'RUNNING');
      assert.equal(stillRunning.approval_response.evidence.nativeProgressId, undefined);
      assert((await call('control', 'approve_task', { ...args, client_request_id: args.client_request_id + '-retry' })).error);
    }

    const toolProgress = progress();
    query.emit(toolProgress);
    const { receipt: approvalReceipt } = await approval;
    const running = await wait(() => stored(taskId),
      task => task.approval_response?.evidence?.nativeProgressId === toolProgress.uuid);
    assert.equal(running.state, 'RUNNING');
    assert.equal(running.pending, null);
    assert.equal(running.approval_response.state, 'CONFIRMED');
    assert.equal(running.approval_response.evidence.toolUseId, toolId);
    assert.equal(running.approval_response.evidence.nativeProgressId, toolProgress.uuid);
    assert.equal(running.approval_response.evidence.nativeResultId, undefined);
    const approvalOperation = await good('read', 'operation_status', { operation_id: approvalReceipt.operation_id });
    assert.equal(approvalOperation.current_task.approval_response.state, 'CONFIRMED');

    const cancelArgs = { task_id: taskId, client_request_id: 'cancel-' + approvalId };
    assert((await call('control', 'cancel_task', cancelArgs, { ...access, device: stranger })).error);
    assert.equal(query.stops, 0);
    const { receipt: cancelled } = await call('control', 'cancel_task', cancelArgs);
    assert.equal(nativeOperationResult(readOperationRecord, cancelled).cancel_acknowledged, true);
    assert.equal(nativeOperationResult(readOperationRecord, cancelled).cancel_native_turn_id, query.input.uuid);
    assert.equal(query.stops, 1);
    assert.equal((await readTask(taskId)).state, 'RUNNING');
    const stopped = linked(query.input, 'result', { subtype: 'error_during_execution',
      terminal_reason: 'aborted_tools', is_error: true });
    query.emit(stopped);
    const result = await wait(() => stored(taskId), task => task.state === 'CANCELLED');
    assert.equal(result.native_result_id, stopped.uuid);
    assert.equal(result.note, 'native_turn_interruption_confirmed');
    assert.equal((await good('read', 'operation_status', { operation_id: cancelled.operation_id })).current_task.state, 'CANCELLED');
    assert.equal(query.stops, 1);
  });
}

run('Claude queues behind the existing SDK turn and dispatches once using the original task ID', async () => {
  drive = (query, input) => query.emit(replay(input));
  const { receipt: original } = await submit('queue-owner', 'Keep this Claude turn open');
  const first = queries.at(-1);
  const thread = original.result.thread_id;
  await wait(() => readTask(original.task_id), task => task.state === 'RUNNING');
  const stop = initializeDurableTaskDispatch(({ device: owner, client }) => owner === device.id && client === access.client);
  try {
    const catalog = await discoverNativeApps(device, row => row.workspace === project, {}, [app]);
    assert.deepEqual(catalog.apps.claude.task_submission_modes, ['idle', 'queue']);
    assert.equal(catalog.apps.claude.actions.queue.available, true);
    assert.equal(catalog.apps.claude.actions.steer.available, false);

    const queue = { app, project_path: project, when: 'queue' };
    const invalidNew = await call('control', 'submit_task', { ...queue, session_policy: 'new', prompt: 'No new session for this queue' });
    assert.equal(invalidNew.receipt.error, 'invalid_when');
    const queuedInput = { ...queue, prompt: 'Queued automatically in the existing project', client_request_id: 'automatic-queue' };
    const queued = await good('control', 'submit_task', queuedInput);
    assert.equal(queued.state, 'QUEUED');
    assert.equal(queued.result.thread_id, thread);
    assert.equal(queued.result.waiting_reason, 'session_busy_or_waiting');
    assert.equal(nativeOperationResult(readOperationRecord, queued).native_message_id, '');
    const before = queries.length;
    const cancelQueued = await good('control', 'submit_task', { ...queue, continue_task_id: original.task_id,
      prompt: 'Cancel this before it starts', client_request_id: 'cancel-before-delivery' });
    assert.equal(cancelQueued.state, 'QUEUED');
    assert.equal((await good('control', 'cancel_task', { task_id: cancelQueued.task_id })).result.state, 'CANCELLED');
    assert.equal(queries.length, before);

    drive = (query, input) => { query.emit(replay(input)); asResult(query, input, 'queued response'); };
    first.emit(completed(first.input, 'first response'));
    const result = await wait(() => readTask(queued.task_id), task => task.state === 'COMPLETED', 6500);
    assert.equal(result.output, 'queued response');
    assert.equal(result.thread_id, thread);
    assert.equal(result.native_message_id, queued.task_id);
    assert.equal(queries.at(-1).options.resume, thread);
    assert.equal(queries.at(-1).input.uuid, queued.task_id);
    const operation = await good('read', 'operation_status', { operation_id: queued.operation_id });
    assert.equal(operation.state, 'QUEUED');
    assert.equal(operation.current_task.state, 'COMPLETED');
    assert.equal(operation.task_id, queued.task_id);
    assert.equal((await good('control', 'submit_task', queuedInput)).operation_id, queued.operation_id);
    assert.equal(queries.length, before + 1);
  } finally {
    stop();
  }
});

run('Claude UNKNOWN after a queued delivery is read back under the same task and never resubmitted', async () => {
  drive = (query, input) => query.emit(replay(input));
  const { receipt: original } = await submit('queue-late-owner', 'Keep the first SDK query open');
  const first = queries.at(-1);
  await wait(() => readTask(original.task_id), task => task.state === 'RUNNING');
  const stop = initializeDurableTaskDispatch(({ device: owner, client }) => owner === device.id && client === access.client);
  try {
    const queued = await good('internal-control', 'create_task', { app, project_path: project, when: 'queue',
      continue_task_id: original.task_id, prompt: 'Late queued acknowledgment', client_request_id: 'queue-late-create' });
    const start = { task_id: queued.task_id, client_request_id: 'queue-late-start' };
    const waiting = await good('internal-control', 'start_task', start);
    assert.equal(waiting.state, 'QUEUED');
    const before = queries.length;
    drive = (_query, input) => { history.get(input.session_id).pop(); };
    first.emit(completed(first.input));
    const unknown = await wait(() => stored(queued.task_id), task => task.state === 'UNKNOWN', 6500);
    assert.equal(unknown.thread_id, original.result.thread_id);
    assert.equal(unknown.dispatch_boundary.message_id, queued.task_id);
    assert.equal((await call('internal-control', 'start_task', start)).receipt.operation_id, waiting.operation_id);
    const second = queries.at(-1);
    assert.equal(second.input.uuid, queued.task_id);
    second.emit(completed(second.input, 'late delivery result'));
    const result = await wait(() => readTask(queued.task_id), task => task.state === 'COMPLETED');
    assert.equal(result.native_message_id, queued.task_id);
    assert.equal(result.output, 'late delivery result');
    assert.equal((await good('read', 'operation_status', { operation_id: waiting.operation_id })).task_id, queued.task_id);
    assert.equal(queries.length, before + 1);
  } finally {
    stop();
  }
});

for (const nativeSteer of [true, false]) {
  run('Claude send_message now checks native capability and ownership on a tracked turn (' + nativeSteer + ')', async () => {
    if (!nativeSteer) sdk.testCapabilities = ['interrupt_receipt_v1'];
    try {
      drive = (query, input) => {
        query.emit(replay(input));
        query.emit(linked(input, 'assistant', { message: { role: 'assistant', content: [
          { type: 'tool_use', name: 'Bash', id: 'owned-append-tool', input: { command: 'fixture command' } },
        ] } }));
      };
      const { receipt: original } = await submit('tracked-append-' + nativeSteer, 'Keep this SDK tool running');
      const query = queries.at(-1), thread = original.result.thread_id;
      await wait(() => readTask(original.task_id), task => task.state === 'RUNNING');
      const catalog = device => discoverNativeApps(device, row => row.workspace === project, {}, [app]);
      assert.equal((await catalog(device)).apps.claude.actions.steer.available, nativeSteer);
      assert.equal((await catalog(stranger)).apps.claude.actions.steer.available, false);
      const send = { ...address(thread), when: 'now', message: 'Append to the native tool turn', client_request_id: 'steer-' + nativeSteer };
      assert.equal((await call('control', 'send_message', send, { ...access, device: stranger }))
        .receipt.error, 'claude_native_append_not_current');
      if (!nativeSteer) {
        assert.equal((await call('control', 'send_message', send)).receipt.error, 'claude_native_append_not_current');
        query.emit(completed(query.input));
        await wait(() => readTask(original.task_id), task => task.state === 'COMPLETED');
        return;
      }
      const count = queries.length;
      const sending = call('control', 'send_message', send);
      const { value: appended } = await query.pullInput();
      assert.equal(appended.priority, 'next');
      assert.equal(appended.session_id, thread);
      query.emit({ type: 'command_lifecycle', uuid: randomUUID(), command_uuid: appended.uuid, session_id: thread, state: 'started' });
      query.emit(replay(appended));
      const terminal = completed(query.input, 'original and append completed');
      terminal.user_message_uuids.push(appended.uuid);
      query.emit(terminal);
      const { receipt } = await sending;
      assert.equal(receipt.operation_id, appended.uuid);
      const operation = await wait(() => checkSendReceipt(receipt.operation_id),
        result => result.state === 'ACKNOWLEDGED');
      assert.equal(operation.result.native_append.disposition, 'same_turn');
      assert.equal(operation.result.native_append.native_result_id, terminal.uuid);
      assert.equal(operation.result.native_turn_id, original.task_id);
      assert.equal((await readTask(original.task_id)).native_result_id, terminal.uuid);
      assert.equal((await good('control', 'send_message', send)).operation_id, receipt.operation_id);
      assert.equal(queries.length, count);
    } finally {
      delete sdk.testCapabilities;
    }
  });
}

for (const source of ['assistant', 'tool_result']) {
  run('Claude answers a Bash request without tool_progress and records late ' + source + ' evidence', async () => {
    const id = 'no-progress-' + source;
    const toolId = 'tool-' + id;
    drive = async (query, input) => {
      query.emit(replay(input));
      const result = await query.options.canUseTool('Bash', { command: 'fixture long-running command' }, {
        requestId: id, toolUseID: toolId, signal: new AbortController().signal,
      });
      assert.equal(result.behavior, 'allow');
    };
    const { receipt: submitted } = await submit(id, 'Run long Bash without progress frames');
    const taskId = submitted.task_id;
    const query = queries.at(-1);
    await wait(() => readTask(taskId), task => task.state === 'WAITING');
    const approved = await good('control', 'approve_task', { task_id: taskId, kind: 'permission',
      request_id: id, decision: 'once', client_request_id: 'approve-' + id });
    assert.equal(approved.result.state, 'RUNNING');
    assert.equal(nativeOperationResult(readOperationRecord, approved).pending, null);
    assert.equal(approved.result.approval_response.state, 'CONFIRMED');
    assert.equal(approved.result.approval_response.evidence.sdkAnsweredRequestId, id);
    assert.equal(approved.result.approval_response.evidence.nativeProgressId, undefined);
    assert.equal(approved.result.approval_response.evidence.nativeResultId, undefined);
    assert.equal(approved.result.approval_response.evidence.nativeAssistantId, undefined);

    const frame = source === 'assistant'
      ? linked(query.input, 'assistant', { message: { role: 'assistant', model: 'claude-fixture', content: 'Bash returned' } })
      : linked(query.input, 'user', { message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: toolId, is_error: true, content: 'Bash exited with code 1' },
      ] } });
    query.emit({ ...frame, uuid: randomUUID(), user_message_uuid: randomUUID(), user_message_uuids: [] });
    const field = source === 'assistant' ? 'nativeAssistantId' : 'nativeResultId';
    assert.equal((await readTask(taskId)).approval_response.evidence[field], undefined);
    query.emit(frame);
    const withEvidence = await wait(() => stored(taskId), task => task.approval_response?.evidence?.[field] === frame.uuid);
    assert.equal(withEvidence.state, 'RUNNING');
    assert.equal(withEvidence.approval_response.evidence.sdkAnsweredRequestId, id);
    const operation = await good('read', 'operation_status', { operation_id: approved.operation_id });
    assert.equal(operation.current_task.approval_response.evidence[field], frame.uuid);
    query.emit(completed(query.input, 'final response'));
    await wait(() => readTask(taskId), task => task.state === 'COMPLETED');
  });
}

run('Claude preserves UNCONFIRMED when the SDK aborts the permission callback before settling its answer', async () => {
  const requestId = 'aborted-permission-callback';
  const abort = new AbortController();
  drive = async (query, input) => {
    query.emit(replay(input));
    await query.options.canUseTool('Bash', { command: 'fixture command' }, {
      requestId, toolUseID: 'aborted-tool', signal: abort.signal,
    });
    abort.abort();
  };
  const { receipt: submitted } = await submit(requestId, 'Abort the permission callback');
  await wait(() => readTask(submitted.task_id), task => task.state === 'WAITING');
  const { receipt } = await call('control', 'approve_task', { task_id: submitted.task_id, kind: 'permission',
    request_id: requestId, decision: 'once', client_request_id: 'approve-aborted-callback' });
  assert.equal(receipt.state, 'UNKNOWN');
  assert.equal(receipt.result.approval_response.state, 'UNCONFIRMED');
  assert.equal(receipt.result.pending.id, requestId);
  assert.equal((await readTask(submitted.task_id)).state, 'WAITING');
  const query = queries.at(-1);
  query.emit(completed(query.input));
  await wait(() => readTask(submitted.task_id), task => task.state === 'COMPLETED');
});

run('Claude reports waiting for Bash when the original interrupt response is delayed', async () => {
  const requestId = 'slow-native-bash-interrupt';
  const stopped = Promise.withResolvers();
  drive = async (query, input) => {
    query.emit(replay(input));
    query.interrupt = () => {
      query.stops++;
      return stopped.promise;
    };
    const result = await query.options.canUseTool('Bash', { command: 'fixture background behavior' }, {
      requestId, toolUseID: 'stop-bash', signal: new AbortController().signal,
    });
    assert.equal(result.behavior, 'allow');
  };
  const { receipt: submitted } = await submit(requestId, 'Wait for the Bash cancellation proof');
  const id = submitted.task_id;
  const query = queries.at(-1);
  await wait(() => readTask(id), task => task.state === 'WAITING');
  const approved = await good('control', 'approve_task', { task_id: id, kind: 'permission',
    request_id: requestId, decision: 'once', client_request_id: 'approve-delayed-interrupt' });
  assert.equal(approved.result.state, 'RUNNING');

  const request = { task_id: id, client_request_id: 'cancel-delayed-interrupt' };
  const { receipt } = await call('control', 'cancel_task', request);
  assert.equal(query.stops, 1);
  assert.equal(receipt.result.state, 'RUNNING');
  assert.equal(receipt.result.cancel_requested, true);
  assert.equal(receipt.result.cancel_acknowledged, undefined);
  assert.equal(receipt.result.cancel_waiting.detail, '等待工具结束');
  assert.equal((await readTask(id)).waiting_reason, 'native_tool_exit');
  assert.equal((await call('control', 'cancel_task', request)).receipt.operation_id, receipt.operation_id);
  assert.equal(query.stops, 1);

  const toolResult = linked(query.input, 'user', { message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'stop-bash', is_error: true },
  ] } });
  query.emit(toolResult);
  const waiting = await wait(() => stored(id), task => !task.cancel_waiting);
  assert.equal(waiting.state, 'RUNNING');
  assert.equal(waiting.approval_response.evidence.nativeResultId, toolResult.uuid);
  assert.equal((await good('read', 'operation_status', { operation_id: receipt.operation_id })).current_task.cancel_waiting, undefined);
  query.emit(linked(query.input, 'result', { subtype: 'error_during_execution', terminal_reason: 'aborted_tools', is_error: true }));
  stopped.resolve({ still_queued: [] });
  const terminal = await wait(() => readTask(id), task => task.state === 'CANCELLED');
  assert.equal(terminal.note, 'native_turn_interruption_confirmed');
  assert.equal(terminal.cancel_waiting, undefined);
  assert.equal((await good('read', 'operation_status', { operation_id: receipt.operation_id })).current_task.state, 'CANCELLED');
  assert.equal(query.stops, 1);
});

run('Claude confirms the stopped tool before the delayed final SDK result', async () => {
  const requestId = 'explicit-tool-stop';
  const child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(child, 'exit');
  try {
    await once(child.stdout, 'data');
    drive = async (query, input) => {
      query.emit(replay(input));
      query.interrupt = async () => {
        query.stops++;
        assert(child.kill('SIGTERM'));
        return { still_queued: [] };
      };
      await query.options.canUseTool('Bash', { command: 'fixture child process' }, {
        requestId, toolUseID: 'long-running-owned-tool', signal: new AbortController().signal,
      });
    };
    const { receipt: submitReceipt } = await submit(requestId, 'Run the isolated test child');
    const id = submitReceipt.task_id;
    const query = queries.at(-1);
    await wait(() => readTask(id), task => task.state === 'WAITING');
    await good('control', 'approve_task', { task_id: id, kind: 'permission', request_id: requestId, decision: 'once',
      client_request_id: 'approve-explicit-tool-stop' });
    const cancel = await good('control', 'cancel_task', { task_id: id, client_request_id: 'cancel-explicit-tool-stop' });
    assert.equal(cancel.result.state, 'RUNNING');
    assert.equal(cancel.result.cancel_waiting.detail, '等待工具结束');
    assert.equal(cancel.result.cancel_requested, true);
    assert.deepEqual(await exited, [null, 'SIGTERM']);
    assert.equal(stored(id).state, 'RUNNING');

    // Shape emitted by CLI 2.1.334, which omits user-message markers here.
    const native = { type: 'user', session_id: query.input.session_id, uuid: randomUUID(),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'long-running-owned-tool', is_error: true,
        content: "The user doesn't want to proceed with this tool use. Correction to the text above: this call was stopped while running, not refused before it ran.",
      }] } };
    query.emit({ ...native, uuid: randomUUID(), user_message_uuid: randomUUID() });
    await delay(10);
    assert.equal(stored(id).state, 'RUNNING');
    query.emit(native);
    const done = await wait(() => stored(id), task => task.state === 'CANCELLED');
    assert.equal(done.native_result_id, native.uuid);
    assert.equal(done.cancel_requested, undefined);
    assert.equal(done.cancel_waiting, undefined);
    assert.equal((await good('read', 'operation_status', { operation_id: cancel.operation_id })).current_task.state, 'CANCELLED');
    query.emit(linked(query.input, 'result', { subtype: 'error_during_execution', terminal_reason: 'aborted_tools', is_error: true }));
    assert.equal(query.stops, 1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

run('Claude cancel confirmation timeout keeps the original operation available for late native proof', async () => {
  drive = (query, input) => {
    query.emit(replay(input));
    query.interrupt = async () => { query.stops++; return { still_queued: [] }; };
  };
  const { receipt: submitted } = await submit('cancel-confirmation-deadline', 'Delay the native terminal result');
  const id = submitted.task_id;
  const query = queries.at(-1);
  await wait(() => readTask(id), task => task.state === 'RUNNING');
  const previous = process.env.RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS;
  process.env.RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS = '150';
  try {
    const request = { task_id: id, client_request_id: 'cancel-confirmation-deadline' };
    const cancel = await good('control', 'cancel_task', request);
    assert.equal(cancel.result.cancel_requested, true);
    assert.equal(nativeOperationResult(readOperationRecord, cancel).cancel_acknowledged, true);
    const unknown = await wait(() => stored(id), task => task.state === 'UNKNOWN');
    assert.equal(unknown.note, 'native_cancel_confirmation_timeout');
    assert.equal(unknown.waiting_reason, 'native_cancel_confirmation_timeout');
    assert.equal(unknown.cancel_requested, undefined);
    const trace = await good('internal-read', 'read_task_diagnostics', { operation_id: cancel.operation_id });
    const events = trace.traces[0].events;
    const accepted = events.findIndex(row => row.phase === 'cancel' && row.reason === 'native_cancel_interrupt_acknowledged');
    const expired = events.findIndex(row => row.phase === 'cancel' && row.reason === 'native_cancel_confirmation_timeout');
    assert(accepted >= 0 && expired > accepted);
    assert.equal(events[expired].operation_id, cancel.operation_id);
    assert.equal(events[expired].native_message_id, id);
    assert.equal(events[expired].sdk_acknowledged, true);
    assert(events.some(event => event.phase === 'state' && event.from === 'RUNNING' && event.to === 'UNKNOWN'));
    assert.equal((await call('control', 'cancel_task', request)).receipt.operation_id, cancel.operation_id);
    assert.equal(query.stops, 1);
    const stopped = { type: 'result', session_id: query.input.session_id, uuid: randomUUID(), subtype: 'error_during_execution',
      terminal_reason: 'aborted_tools', is_error: true };
    query.emit(stopped);
    await delay(15);
    assert.equal(stored(id).state, 'UNKNOWN');
    const beforeReadback = await good('read', 'operation_status', { operation_id: cancel.operation_id });
    assert.equal(beforeReadback.current_task.state, 'UNKNOWN');
    assert.equal((await readTask(id)).state, 'CANCELLED');
    const operation = await good('read', 'operation_status', { operation_id: cancel.operation_id });
    assert.equal(operation.state, beforeReadback.state);
    assert.equal(operation.current_task.state, 'CANCELLED');
    assert.equal(operation.current_task.native_result_id, stopped.uuid);
    const recovered = await good('internal-read', 'read_task_diagnostics', { task_id: id });
    assert(recovered.traces[0].events.some(event => event.phase === 'state' && event.from === 'UNKNOWN'
      && event.to === 'CANCELLED' && event.native_result_id === stopped.uuid));
  } finally {
    if (previous === undefined) delete process.env.RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS;
    else process.env.RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS = previous;
  }
});

for (const factor of [2, 5, 10]) {
  run(`Claude settles a ${factor}x delayed SDK interruption without a second cancel or external reader`, async () => {
    drive = (query, input) => {
      query.emit(replay(input));
      query.interrupt = async () => { query.stops++; return { still_queued: [] }; };
    };
    const requestId = 'cancel-delayed-' + factor;
    const { receipt: submitted } = await submit(requestId, 'Wait for the exact native abort');
    const id = submitted.task_id, query = queries.at(-1);
    await wait(() => readTask(id), task => task.state === 'RUNNING');
    const previous = process.env.RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS;
    process.env.RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS = '100';
    try {
      const cancel = await good('control', 'cancel_task', { task_id: id, client_request_id: requestId });
      assert.equal(cancel.result.state, 'RUNNING');
      const unknown = await wait(() => stored(id), task => task.state === 'UNKNOWN');
      assert.equal(unknown.unknown_origin.window, 'cancel_confirmation');
      await delay((factor - 1) * 100);
      const stopped = { type: 'result', session_id: query.input.session_id, uuid: randomUUID(), subtype: 'error_during_execution',
        terminal_reason: 'aborted_tools', is_error: true };
      query.emit(stopped);
      const settled = await wait(() => stored(id), task => task.state === 'CANCELLED', 3500);
      assert.equal(settled.native_result_id, stopped.uuid);
      assert.equal(settled.cancel_operation_id, cancel.operation_id);
      assert.equal(query.stops, 1);
    } finally {
      if (previous === undefined) delete process.env.RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS;
      else process.env.RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS = previous;
    }
  });
}

run('explicit Haiku model and effort reuse only a verified matching completed Claude turn', async () => {
  const { claudeCode } = await import('../../server/drivers/claude/state.mjs');
  const saved = [claudeCode.metadata, claudeCode.checkSettings];
  claudeCode.metadata = async () => ({ models: [{ value: 'haiku', displayName: 'Haiku 5.5', supportedEffortLevels: ['low', 'medium'] }] });
  claudeCode.checkSettings = async (_directory, { model }) => assert(['haiku', 'claude-haiku-5-5'].includes(model));
  drive = (query, input) => {
    const assistant = linked(input, 'assistant', {
      message: { id: 'qa-assistant-' + input.uuid, role: 'assistant', model: 'claude-haiku-5-5', content: 'low-cost fixture' },
    });
    writeNative(input.session_id, input, assistant);
    history.get(input.session_id).push(assistant);
    query.emit(replay(input));
    query.emit(assistant);
    query.emit(completed(input, 'low-cost fixture'));
  };
  try {
    const initial = await submit('haiku-matching-first', 'first low-cost fixture', { model: 'haiku', effort: 'low' });
    assert.equal(initial.error, false, JSON.stringify(initial.receipt));
    const first = await wait(() => readTask(initial.receipt.task_id), row => row.state === 'COMPLETED');
    assert.equal(first.model, 'haiku');
    assert.equal(first.model_evidence.actual_model, 'claude-haiku-5-5');
    assert.equal(first.model_evidence.source, 'claude_agent_sdk_assistant');
    assert.equal(first.model_evidence.session_default_model, null);
    assert.equal(first.model_evidence.submitted_settings.effort, 'low');
    const submitAutomatically = (id, effort) => good('control', 'submit_task', { app, project_path: project,
      prompt: 'low-cost isolated fixture', client_request_id: id, model: 'haiku', effort });
    const second = await submitAutomatically('haiku-matching-second', 'low');
    assert.equal(second.result.thread_id, first.thread_id);
    assert.equal(second.result.sessionRoute, 'reused');
    const same = await wait(() => readTask(second.task_id), row => row.state === 'COMPLETED');
    assert.equal(same.model_evidence.actual_model, 'claude-haiku-5-5');
    const third = await submitAutomatically('haiku-different-effort', 'medium');
    assert.notEqual(third.result.thread_id, first.thread_id);
    await wait(() => readTask(third.task_id), row => row.state === 'COMPLETED');
  } finally {
    [claudeCode.metadata, claudeCode.checkSettings] = saved;
  }
});
