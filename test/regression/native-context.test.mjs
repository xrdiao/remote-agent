import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { homedir } from 'node:os';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
const candidate = path.resolve(process.argv[2]), root = pathToFileURL(candidate + '/').href;
const windowUrl = new URL('server/native-windows.mjs', root).href;
const nativeView = {};
globalThis[Symbol.for('ra.native-context.catalog')] = nativeView;
registerHooks({ load(url, ctx, next) {
  const loaded = next(url, ctx);
  if (url !== windowUrl) return loaded;
  const source = String(loaded.source);
  const fixture = "globalThis[Symbol.for('ra.native-context.catalog')]";
  const changes = [
    ['export const nativeTargets = () => targets;', `export const nativeTargets = () => ${fixture}.targets || targets;`],
    ['export const nativeWindowAt = url => windows.get(url);', `export const nativeWindowAt = url => ${fixture}.window || windows.get(url);`],
    ['export const nativeSessionCatalog = app => catalogReads.get(app)?.catalog;',
      `export const nativeSessionCatalog = app => ${fixture}.catalog?.[app] || catalogReads.get(app)?.catalog;`],
  ];
  let nextSource = source;
  for (const [before, after] of changes) {
    assert.equal(nextSource.split(before).length, 2, before);
    nextSource = nextSource.replace(before, after);
  }
  return { ...loaded, source: nextSource };
} });
const { CodexState, codexBackend } = await import(root + 'server/codex/state.mjs');
const { mcpOverviewSnapshot, overviewSnapshot, sessionLibraryForDevice } = await import(root + 'server/overview.mjs');
const { dispatchCompact } = await import(root + 'server/integrations/ra-mcp/compact.mjs');
const { addDevice } = await import(root + 'lib/auth.mjs');
const { favoriteSession, subscribeLibrary } = await import(root + 'lib/session-library.mjs');
const { cancelExactCodexBackendTurn } = await import(root + 'server/codex/task-native.mjs');
const project = await mkdtemp(path.join(homedir(), 'project-'));
const other = await mkdtemp(path.join(homedir(), 'other-'));
const native = (id, status = 'notLoaded', cwd = project, turns = []) => ({
  id, status: { type: status }, cwd, turns, source: 'vscode', name: 'native ' + id,
});
const active = id => native(id, 'active', project, [{ id: 'active-turn', status: 'inProgress', items: [] }]);
const stored = [{ id: 'older-turn', status: 'completed', items: [
  { id: 'older-user', type: 'userMessage', content: [{ type: 'text', text: 'original question' }] },
  { id: 'older-reply', type: 'agentMessage', text: 'original answer' },
] }];
const rpcError = Object.assign(Error('thread already has an active writer'), { code: -32600 });
function mock(wire, opts = {}) {
  return Object.assign(new EventEmitter(), { ready: true, generation: 1, calls: [], async connect() {},
    async request(method, params, options) {
      this.calls.push({ method, params });
      assert(wire[method], method);
      return wire[method](params, options);
    }, ...opts,
  });
}
const methods = client => client.calls.map(row => row.method);

// Library projection was returned to v563 semantics (no per-device filter) in step 2; the exact-read ACL part is covered by codex-directory.
test.skip('public backend MCP read returns an unlisted exact thread and preserves device ACL and favorites', async () => {
  const owner = addDevice('owner').device;
  const outsider = addDevice('other device').device;
  const id = randomUUID(), unrelated = randomUUID();
  const client = mock({
    'thread/list': () => ({ data: [] }),
    'thread/read': ({ threadId }) => ({ thread: native(threadId) }),
    'thread/turns/list': ({ threadId }) => { assert.equal(threadId, id); return { data: stored }; },
  });
  const original = codexBackend.client;
  const recipient = Object.assign(new EventEmitter(), { readyState: 1, send(packet) { this.last = JSON.parse(packet); } });
  const unsub = subscribeLibrary(recipient, () => sessionLibraryForDevice(outsider.id));
  codexBackend.client = client;
  codexBackend.records.clear(); codexBackend.archivedThreads.clear(); codexBackend.directoryAt = 0;
  codexBackend.metadata.set(id, { phoneControl: { devices: [owner.id] } });
  const read = device => dispatchCompact({ device, scope: 'ra:read', client: 'fixture' }, 'ra_read',
    { action: 'read_session', params: { app: 'codex', window_id: 'backend', thread_id: id } });
  try {
    favoriteSession('codex', id, true);
    favoriteSession('codex', unrelated, true);
    assert.equal(recipient.last.records.codex[id], undefined);
    assert.equal(recipient.last.records.codex[unrelated].favorite, true);
    assert.equal(sessionLibraryForDevice(owner.id).records.codex[id].favorite, true);
    assert(!(await mcpOverviewSnapshot(owner.id, 'codex')).sessions.some(row => row.threadId === id));
    client.calls.length = 0;
    const response = await read(owner);
    assert(!response.isError, response.content[0].text);
    const payload = JSON.parse(response.content[0].text);
    assert.deepEqual((payload.result ?? payload).messages.map(row => row.text), ['original question', 'original answer']);
    assert(methods(client).every(method => method === 'thread/read' || method === 'thread/turns/list'));
    assert(!codexBackend.hasWriter(id));
    client.calls.length = 0;
    assert((await read(outsider)).isError);
    assert.equal(client.calls.length, 0);
  } finally {
    unsub();
    codexBackend.metadata.delete(id);
    codexBackend.records.clear(); codexBackend.archivedThreads.clear(); codexBackend.directoryAt = 0;
    codexBackend.client = original;
  }
});

test('exact discovery keeps native errors and refuses a different thread', async () => {
  const id = randomUUID(), wrong = randomUUID();
  const client = mock({ 'thread/read': () => { throw rpcError; } });
  const state = new CodexState({ client, file: null });
  await assert.rejects(state.discoverThread(id), error => error === rpcError);
  assert.deepEqual(methods(client), ['thread/read']);
  client.request = async () => ({ thread: native(wrong) });
  await assert.rejects(state.discoverThread(id), /绑定/);
  assert.equal(state.records.size, 0);
  client.request = async () => ({ thread: { ...native(id), path: path.join(other, 'archived_sessions', 'native.jsonl') } });
  assert.equal(await state.discoverThread(id), null);
  assert(state.archivedThreads.has(id));
});

test('only a confirmed native resume of the same ID enables the explicitly requested send', async () => {
  const id = randomUUID();
  let owned = true;
  const client = mock({
    'thread/read': () => ({ thread: native(id) }), 'thread/turns/list': () => ({ data: stored }),
    'thread/resume': ({ threadId, deferGoalContinuation }) => {
      assert.equal(threadId, id);
      assert.equal(deferGoalContinuation, true);
      if (owned) throw rpcError;
      return { thread: native(id, 'idle', project, stored) };
    },
    'thread/queue/list': () => ({ data: [] }),
    'turn/start': ({ threadId, clientUserMessageId }) => {
      assert.equal(threadId, id);
      assert.equal(clientUserMessageId, 'explicit-request');
      return { turn: { id: 'new-turn', status: 'inProgress', items: [] } };
    },
  });
  const state = new CodexState({ client, file: null });
  await state.discoverThread(id);
  assert(state.canResume(id, project));
  assert(!state.canWrite(id));
  // v538 continuation asks the App Server; the native writer refusal is what stops it.
  await assert.rejects(state.load(id), error => error === rpcError);
  await assert.rejects(cancelExactCodexBackendTurn(state, { threadId: id, workspace: project },
    id + ':user-message:original'), { code: 'codex_runtime_owner_unverified' });
  const send = () => state.send(id, [{ type: 'text', text: 'next question' }], 'idle', 'explicit-request',
    undefined, { resumeProject: project });
  await assert.rejects(send(), error => error === rpcError && error.outcomeUnknown === false);
  assert(!state.hasWriter(id));
  assert(!methods(client).includes('turn/start'));
  owned = false;
  const result = await send();
  assert.equal(result.thread, id);
  assert.equal(result.turnId, 'new-turn');
  assert(state.hasWriter(id));
  assert.equal(methods(client).filter(method => method === 'turn/start').length, 1);
});

test('Codex immediate follow-up resumes without a local writer and steers once', async () => {
  const id = randomUUID(), requestId = 'immediate-follow-up';
  const input = [{ type: 'text', text: 'follow-up question' }];
  const resumed = active(id), [turn] = resumed.turns;
  const client = mock({
    'thread/resume': ({ threadId, deferGoalContinuation }) => {
      assert.equal(threadId, id);
      assert.equal(deferGoalContinuation, true);
      return { thread: resumed };
    },
    'thread/queue/list': () => ({ data: [] }),
    'turn/steer': params => {
      assert.deepEqual(params, { threadId: id, input, clientUserMessageId: requestId, expectedTurnId: turn.id });
      return { turn: { ...turn, items: [{ id: 'follow-up', type: 'userMessage', clientId: requestId, content: input }] } };
    },
  });
  const state = new CodexState({ client, file: null }), submissions = [];
  assert(!state.hasWriter(id));
  const result = await state.send(id, input, 'now', requestId, {
    beforeSubmit: (method, turnId) => submissions.push([method, turnId]),
  }, { resumeProject: project });
  assert.deepEqual(result, { queued: false, thread: id, turnId: turn.id, messageId: `${id}:user-message:${requestId}` });
  assert.deepEqual(submissions, [['turn/steer', turn.id]]);
  assert.deepEqual(methods(client), ['thread/resume', 'thread/queue/list', 'turn/steer']);
});

test('Codex immediate follow-up leaves writer refusal to the App Server', async () => {
  const id = randomUUID();
  const refusal = Object.assign(new Error('thread already has an active writer'), { code: -32600 });
  const client = mock({ 'thread/resume': () => { throw refusal; } });
  const state = new CodexState({ client, file: null });
  await assert.rejects(state.send(id, [{ type: 'text', text: 'follow-up' }], 'now', 'writer-refusal', undefined,
    { resumeProject: project, expectedTurnId: 'active-turn' }), error => error === refusal && error.outcomeUnknown === false);
  assert(!state.hasWriter(id));
  assert.deepEqual(methods(client), ['thread/resume']);
});

test('Codex immediate follow-up does not send after resuming a changed or ended turn', async t => {
  for (const status of ['active', 'idle']) {
    await t.test(status, async () => {
      const id = randomUUID();
      const client = mock({
        'thread/resume': () => ({ thread: status === 'active' ? active(id) : native(id, 'idle') }),
        'thread/queue/list': () => ({ data: [] }),
        'thread/unsubscribe': () => ({ status: 'notLoaded' }),
      });
      const state = new CodexState({ client, file: null });
      await assert.rejects(state.send(id, [{ type: 'text', text: 'follow-up' }], 'now', 'changed-turn', {
        beforeSubmit: () => assert.fail('changed or ended turn must not reach the submit boundary'),
      }, { resumeProject: project, expectedTurnId: status === 'active' ? 'previous-active-turn' : undefined }), {
        message: 'Codex 原生轮次已变化，追加未提交', outcomeUnknown: false,
      });
      assert.deepEqual(methods(client), ['thread/resume', 'thread/queue/list', ...(status === 'idle' ? ['thread/unsubscribe'] : [])]);
    });
  }
});

// The external read-only App Server connection mode was removed in step 2.
test.skip('project mismatch, active native history, read-only connection and wrong resume reply never send', async () => {
  const id = randomUUID(), wrong = randomUUID();
  let record = native(id), resumeReply = native(wrong, 'idle');
  const client = mock({
    'thread/read': () => ({ thread: record }), 'thread/turns/list': () => ({ data: record.turns }),
    'thread/resume': () => ({ thread: resumeReply }), 'thread/unsubscribe': () => ({ status: 'notLoaded' }),
  });
  const state = new CodexState({ client, file: null });
  await state.discoverThread(id);
  await assert.rejects(state.load(id, { resumeProject: other }), { code: 'codex_runtime_owner_unverified' });
  record = active(id);
  await assert.rejects(state.load(id, { resumeProject: project }), { code: 'codex_runtime_owner_unverified' });
  record = native(id);
  client.readOnly = true;
  await assert.rejects(state.load(id, { resumeProject: project }), { code: 'codex_runtime_owner_unverified' });
  assert(!methods(client).includes('thread/resume'));
  client.readOnly = false;
  await assert.rejects(state.load(id, { resumeProject: project }), /会话 ID/);
  assert(!methods(client).includes('thread/unsubscribe'));
  assert(!state.hasWriter(wrong));
  resumeReply = active(id);
  await assert.rejects(state.load(id, { resumeProject: project }), { code: 'codex_runtime_owner_unverified' });
  assert(client.calls.filter(call => call.method === 'thread/unsubscribe').every(call => call.params.threadId === id));
  assert(!state.hasWriter(id));
  assert(!methods(client).includes('turn/start'));
});

test('overview native catalog fallback retains status and uses that snapshot timestamp', () => {
  const id = randomUUID(), observedAt = Date.now() - 1000, ws = 'fixture';
  codexBackend.records.set(id, { id, cwd: project, status: { type: 'notLoaded' } });
  nativeView.targets = [{ app: 'codex', ws, pageId: 'fixture' }];
  nativeView.window = { cdp: { ws: { readyState: 1 } }, conversations: new Map(), overviewStates: () => [] };
  nativeView.catalog = { codex: { observedAt, rows: [
    { id, workspace: project, nativeStatus: 'idle', running: false, waiting: '' },
  ] } };
  try {
    const row = overviewSnapshot('device').sessions.find(row => row.threadId === id);
    assert.equal(row.statusKnown, true);
    assert.equal(row.busy, false);
    assert.equal(row.observedAt, observedAt);
  } finally {
    codexBackend.records.delete(id);
    for (const key of Object.keys(nativeView)) delete nativeView[key];
  }
});
