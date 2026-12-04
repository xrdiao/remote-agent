import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

assert(path.basename(homedir()).startsWith('.test-'));
const load = name => import(pathToFileURL(path.join(process.env.CANDIDATE, name)));
const { listCodexDirectory, readCodexHistory } = await load('server/drivers/codex/app-server/directory.mjs');
const { CodexState, codexBackend } = await load('server/drivers/codex/app-server/state.mjs');
const { overviewSession, overviewSnapshot, mcpOverviewSnapshot } = await load('server/overview.mjs');
const { readSessionHistory } = await load('server/integrations/ra-mcp/session-history.mjs');
const { codexOverview } = await load('server/drivers/codex/overview.mjs');
const { adapter: codexAdapter } = await load('server/drivers/codex/ui/index.mjs');
const { favoriteSession, publishSessionChange, readLibrary, subscribeLibrary } = await load('lib/session-library.mjs');
const cwd = homedir(), thread = { id: 'test-thread', cwd, name: 'original', status: { type: 'notLoaded' } };

class Client extends EventEmitter {
  ready = true;
  generation = 1;
  async connect() {}
}

test('native rollout listing stays paginated, deduplicates overlap and excludes subagents', async () => {
  const client = new Client(), calls = [];
  client.request = async (method, args) => {
    assert.equal(method, 'thread/list');
    assert.equal(args.useStateDbOnly, false);
    assert.equal(args.cwd, cwd);
    calls.push(args.cursor);
    return args.cursor ? { data: [thread, { ...thread, id: 'other' }] }
      : { nextCursor: 'native-cursor', data: [thread, { ...thread, id: 'child', parentThreadId: thread.id }] };
  };
  assert.deepEqual((await listCodexDirectory(client, { cwd })).map(row => row.id), ['test-thread', 'other']);
  assert.deepEqual(calls, [undefined, 'native-cursor']);
});

test('failed later history page discards partial results and retrieves exact full history', async () => {
  const client = new Client(), calls = [];
  const t = id => ({ id, items: [] });
  client.request = async (method, args) => {
    assert.equal(args.threadId, thread.id);
    calls.push(method);
    if (method === 'thread/read') return { thread: { ...thread, turns: args.includeTurns ? [t('one'), t('two')] : [] } };
    if (!args.cursor) return { data: [t('incomplete')], nextCursor: 'cursor' };
    throw Error('native pagination temporarily unavailable');
  };
  assert.deepEqual((await readCodexHistory(client, thread.id)).turns.map(row => row.id), ['one','two']);
  assert.deepEqual(calls, ['thread/read', 'thread/turns/list', 'thread/turns/list', 'thread/read']);
  const request = client.request;
  client.request = async (method, args) => {
    if (method === 'thread/turns/list') client.generation++;
    return request(method, args);
  };
  await assert.rejects(readCodexHistory(client, thread.id), /分页连接已变化/);
  client.request = async (method, args) => method === 'thread/read' && args.includeTurns
    ? { thread: { ...thread, id: 'another-id', turns: [t('forged')] } } : request(method, args);
  await assert.rejects(readCodexHistory(client, thread.id), /原生历史绑定已变化/);
});

test('native Codex writer conflict is a confirmed refusal before any turn submission', async () => {
  const client = new Client(), calls = [];
  const state = new CodexState({ file: null, client });
  client.request = async (method, params) => {
    calls.push(method);
    throw Object.assign(Error(`thread ${params.threadId} already has an active writer`), { code: -32600 });
  };
  const prepare = () => assert.fail('a refused resume cannot prepare a writer');
  await assert.rejects(state.acquireWriter('thread/resume', { threadId: thread.id }, prepare), error =>
    error.code === 'codex_backend_native_owner' && error.outcomeUnknown === false && error.cause.code === -32600);
  assert.deepEqual(calls, ['thread/resume']);
  assert.equal(state.hasWriter(thread.id), false);
  client.request = async () => { throw Object.assign(Error('thread not found'), { code: -32600 }); };
  await assert.rejects(state.acquireWriter('thread/resume', { threadId: thread.id }, prepare), { code: -32600 });
});

test('reading a desktop Codex session without a writer persists its title and latest user message time', async () => {
  const client = new Client(), calls = [];
  const file = path.join(cwd, 'codex-read-catalog.json');
  const state = new CodexState({ client, file });
  const native = { ...thread, id: 'desktop-thread', name: 'Desktop session', status: { type: 'active' } };
  const startedAt = Math.floor(Date.now() / 1000) - 60;
  const turns = [
    { id: 'previous', startedAt: startedAt - 30, items: [{ type: 'userMessage' }] },
    { id: 'latest', startedAt, items: [{ type: 'userMessage' }] },
    { id: 'automatic', startedAt: startedAt + 30, items: [{ type: 'agentMessage' }] },
  ];
  client.request = async (method, args) => {
    calls.push(method);
    assert.equal(args.threadId, native.id);
    if (method === 'thread/read') return { thread: native };
    if (method === 'thread/turns/list') return { data: turns };
    assert.fail(`Unexpected native request: ${method}`);
  };

  await state.read(native.id);

  assert.deepEqual(calls, ['thread/read', 'thread/turns/list']);
  assert.equal(state.canWrite(native.id), false);
  assert.equal(readLibrary().codex?.[native.id]?.lastMessageAt, startedAt * 1000);
  const restored = new CodexState({ client: new Client(), file });
  assert.equal(restored.metadata.get(native.id)?.title, native.name);
});

test('single-flight catalogue stays cached and a native rename/delete outlives a stale scan', async () => {
  const client = new Client();
  const state = new CodexState({ client, file: null });
  let stalled, calls = 0;
  client.request = async (_method, args) => {
    calls++;
    if (stalled && !args.archived) await stalled.promise;
    return { data: args.archived ? [] : [thread] };
  };
  await Promise.all([state.refreshDirectory(), state.refreshDirectory()]);
  await state.refreshDirectory();
  assert.equal(calls, 2);
  publishSessionChange('codex', thread.id, { action: 'rename', title: 'saved legacy title' });
  state.directoryAt = 0;
  stalled = Promise.withResolvers();
  const pending = state.refreshDirectory();
  await Promise.resolve();
  client.emit('notification', { method:'thread/name/updated', params:{ threadId:thread.id, threadName:'native renamed' } });
  stalled.resolve();
  await assert.rejects(pending, /目录连接已变化/);
  assert.equal(state.records.get(thread.id).title, 'native renamed');
  assert.equal(readLibrary().codex[thread.id].title, 'native renamed');
  client.emit('notification', { method:'thread/deleted', params:{ threadId:thread.id } });
  assert(!state.records.has(thread.id));
  assert.equal(readLibrary().codex[thread.id].deleted, true);
});

// Private per-device sessions were dropped (2026-12-03): every paired device of this computer can open the session.
test('v563 favorites and session-library projection restore and every paired device can open the session', async () => {
  const id = 'private-fixture';
  codexBackend.metadata.set(id, { phoneControl: { devices: ['allowed'] } });
  codexBackend.records.set(id, { ...thread, id });
  const recipient = Object.assign(new EventEmitter(), { readyState: 1, seen: [], send(raw) { this.seen.push(JSON.parse(raw)); } });
  const unwatch = subscribeLibrary(recipient);
  try {
    publishSessionChange('codex', id, { action: 'rename', title: 'favorite metadata' });
    favoriteSession('codex', id, true);
    const projection = recipient.seen.findLast(row => row.t === 'sessionLibrary');
    assert.equal(projection.records.codex[id].favorite, true);
    const address = { win: 'codex', threadId: id };
    const other = overviewSnapshot('other', address).sessions.find(row => row.threadId === id);
    assert(other?.favorite);
    assert.equal(other.title, 'favorite metadata');
    assert(overviewSession('other', { ...address, windowId: 'backend' }).session);
    assert(overviewSession('allowed', { ...address, windowId: 'backend' }).session);
    assert.equal(overviewSession('allowed', { ...address, windowId: 'previous-editor' }).session.windowId, 'backend');
  } finally { unwatch(); }
});


test('Codex window metadata only enriches the local App Server directory', () => {
  const remoteHost = 'test-remote';
  const projectId = (app, root, host) => JSON.stringify([app, host, root]);
  const key = (id, host = '') => JSON.stringify([projectId('codex', cwd, host), id]);
  const native = { ...thread, id: 'native-listed', title: 'App Server label' };
  const windowMeta = { app: 'codex', workspace: cwd, host: '', windowId: 'visible-window', nativeOwner: true,
    busy: true, waiting: 'approval', statusKnown: true };
  const collected = new Map([
    [key(native.id), { value: { ...windowMeta, threadId: native.id, title: 'window label' } }],
    [key('window-only'), { value: { ...windowMeta, threadId: 'window-only' } }],
    [key('remote', remoteHost), { value: { ...windowMeta, host: remoteHost, threadId: 'remote' } }],
    [key('foreign-app'), { value: { ...windowMeta, app: 'cursor', threadId: 'foreign-app' } }],
  ]);
  const api = { windows: [], sessions: [] };
  codexBackend.records.set(native.id, native);
  try {
    codexOverview.collect({ now: Date.now(), excluded: { sessions: new Set() }, projectId, collected, api });
    const row = api.sessions.find(candidate => candidate.threadId === native.id);
    assert.equal(row.threadId, native.id);
    assert.equal(row.title, 'App Server label');
    assert.equal(row.waiting, 'approval');
    assert.equal(row.windowId, 'backend');
    assert(!collected.has(key('window-only')));
    assert(collected.has(key('remote', remoteHost)));
    assert(collected.has(key('foreign-app')));
  } finally { codexBackend.records.delete(native.id); }
});

test('local Codex status follows the native writer when cold history reports interruption', () => {
  const id = 'window-writer', native = { ...thread, id };
  const projectId = (app, root, host) => JSON.stringify([app, host, root]);
  const key = JSON.stringify([projectId('codex', cwd, ''), id]);
  const observedWindow = { app: 'codex', workspace: cwd, host: '', windowId: 'editor', nativeOwner: true, statusKnown: false };
  const backendStates = codexBackend.states;
  let backend = { thread: id, statusKnown: true, run: { id: 'cold-turn', status: 'stopped' } };
  codexBackend.states = () => [backend];
  codexBackend.records.set(id, native);
  const read = () => {
    const api = { windows: [], sessions: [] }, collected = new Map([[key, { value: observedWindow }]]);
    codexOverview.collect({ now: Date.now(), excluded: { sessions: new Set() }, projectId, collected, api });
    return api.sessions.find(row => row.threadId === id);
  };
  try {
    const uncertain = read();
    assert.equal(uncertain.transport, 'codex:cdp');
    assert.equal(uncertain.routeReason, 'native_window_writer');
    assert.equal(uncertain.statusKnown, false);
    assert.equal(uncertain.run, null);
    assert.equal(uncertain.statusUnloaded, false);
    assert.equal(codexOverview.useCachedStatus({ run: { status: 'stopped' } }, uncertain), false);

    Object.assign(observedWindow, { statusKnown: true, busy: true, waiting: 'approval' });
    assert.equal(read().waiting, 'approval');

    codexBackend.writers.add(id);
    backend = { thread: id, statusKnown: true, busy: true, run: { id: 'owned-turn', status: 'running' } };
    const background = read();
    assert.equal(background.transport, 'codex:app-server');
    assert.equal(background.routeReason, 'app_server_writer');
    assert.equal(background.run.id, 'owned-turn');
    assert.equal(background.waiting, undefined);
  } finally {
    codexBackend.records.delete(id);
    codexBackend.writers.delete(id);
    codexBackend.states = backendStates;
  }
});

test('MCP Codex history keeps the original App Server IDs across editor and backend addresses', async () => {
  const originalRead = codexOverview.readTranscript, reads = [];
  codexOverview.readTranscript = async (row, limit) => {
    reads.push({ id: row.threadId, limit });
    return { thread: row.threadId, items: [
      { k: 'human', i: 'native-user', t: 'synthetic user item' },
      { k: 'assistant', i: 'native-reply', t: 'synthetic assistant item' },
    ] };
  };
  try {
    const address = { app: 'codex', workspace: cwd, threadId: thread.id };
    const window = await readSessionHistory({ ...address, windowId: 'editor' }, { limit: 2 });
    const backend = await readSessionHistory({ ...address, windowId: 'backend' }, { limit: 2 });
    assert.equal(window.history_status, 'available');
    assert.deepEqual(window.messages, backend.messages);
    assert.deepEqual(window.messages.map(row => row.id), ['native-user', 'native-reply']);
    assert.deepEqual(reads, [{ id: thread.id, limit: 120 }, { id: thread.id, limit: 120 }]);
  } finally { codexOverview.readTranscript = originalRead; }
});

test('local Codex history preview uses App Server even when an editor owns the thread', async () => {
  const originalRead = codexBackend.read, originalOwner = codexAdapter.backendOwner;
  let called = 0;
  codexBackend.read = async () => { throw Error('native history unavailable'); };
  codexAdapter.backendOwner = async () => { called++; return null; };
  try {
    await assert.rejects(codexOverview.preview('qa', { app: 'codex', workspace: cwd }, {
      win: 'codex', windowId: 'backend', threadId: thread.id,
    }), /native history unavailable/);
    assert.equal(called, 0);
  } finally {
    codexBackend.read = originalRead;
    codexAdapter.backendOwner = originalOwner;
  }
});
