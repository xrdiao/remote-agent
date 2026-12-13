import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { promisify } from 'node:util';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
await import('../../server/overview.mjs');
const { createDevinContextReader } = await import('../../server/drivers/devin/acp/context.mjs');
const { createGrokContextReader } = await import('../../server/drivers/cursor/acp/context.mjs');
const { grokBinding } = await import('../../server/drivers/cursor/acp/state.mjs');
const { createAcpWindowUi } = await import('../../server/drivers/shared/acp-window-ui.mjs');
const { acpPwaInteraction } = await import('../../server/drivers/shared/acp-elicitation.mjs');
const { acpProjectChanges } = await import('../../server/drivers/shared/acp-workspace.mjs');
const { FusionAgent } = await import('../../server/fusion/agent.mjs');
const { createDevinFusion } = await import('../../server/drivers/devin/fusion-acp.mjs');
const { DevinAcpRuntime, devinAcp, devinAcpBinding } = await import('../../server/drivers/devin/acp/state.mjs');
const { createDevinAcpTask } = await import('../../server/drivers/devin/acp/task.mjs');
const { getFusionProvider, fusionProviders } = await import('../../server/agents/registry.mjs');
const { FusionState, fusionState, fusionProject, newFusionRun } = await import('../../server/fusion/state.mjs');
const { registerUpload, uploads } = await import('../../lib/uploads.mjs');
const { computerId } = await import('../../lib/auth.mjs');
const { readLibrary } = await import('../../lib/session-library.mjs');
const { buildFilePreview } = await import('../../server/file-preview.mjs');
const { resolveRoute } = await import('../../server/routes.mjs');
const { manageOverviewSession } = await import('../../server/overview-actions.mjs');
const { overviewSnapshot } = await import('../../server/overview.mjs');
const { createRustTaskEvents } = await import('../../server/core/rust-events.mjs');
const { assertFreshNativeSessionUnclaimedByTask } = await import('../../server/core/driver.mjs');

const root = await fs.mkdtemp(path.join(homedir(), 'workspace-'));
const other = await fs.mkdtemp(path.join(homedir(), 'unrelated-'));
const thread = 'acp/devin-cli/owned';
const device = 'fixture-device';
const selection = { id: 'devin', project: { root } };

test('Devin default PWA and MCP creation use ACP with a canonical backend address', async () => {
  const task = createDevinAcpTask({ allows: () => true, driver: { runtime: { async probe() { return { available: true }; } } } });
  const plan = await task.planCreate({}, devinAcpBinding(device, root, ''), { device, auth: { scope: 'ra:control' } });
  assert.equal(plan.binding.windowId, 'backend');
});

function viewFixture(app, { history, availability, readContext, submitted, approve, live = false, makeBinding, threadId = thread } = {}) {
  const trace = [], active = new Map(), events = new EventEmitter(), frames = new EventEmitter();
  const client = new EventEmitter();
  client.ping = payload => queueMicrotask(() => client.emit('pong', payload));
  const accepted = { outcome: 'submitted', ids: { nativeMessageId: 'native-id' } };
  const ui = createAcpWindowUi({
    app, name: app, windowId: 'backend', makeBinding: makeBinding || ((deviceId, projectPath, threadId) => ({ deviceId, projectPath, app, threadId })),
    project: fs.realpath, runtime: { active }, queue: { list: () => [] },
    startView: () => ({ available: true, capabilities: { promptCapabilities: { image: availability !== false } } }), renderImages: true,
    unsupported: () => { throw Error('unsupported'); }, labels: {}, readContext,
    driver: {
      control: { approve },
      events: { subscribe(fn) { events.on('turn', fn); return () => events.off('turn', fn); } },
      session: {
        listSessions: async () => [{ id: threadId, cwd: root }],
        createSession: async (binding, { beforeCreate }) => { beforeCreate(); return { binding: { ...binding, threadId } }; },
        readHistory: history || (async () => ({ rows: [{ id: 'a', role: 'assistant', blocks: [{ type: 'text', text: '**answer**' }] }], config: {} })),
      },
      submission: {
        send: async (binding, { native }) => { native.beforeSubmit(); trace.push({ binding, content: native.content }); return submitted || accepted; },
      },
    },
  });
  const view = { deviceId: device, mode: 'chat', sel: 0, visible: live, client,
    emit(message, sent) { trace.push(message); frames.emit('frame', message); sent?.(); },
    selectionKey() { return [this.app || '', this.windowId || '', this.threadId || ''].join('|'); },
    replaceBinding(fields) { Object.assign(this, fields); this.sel++; },
    async setMode() { if (live) return ui.setMode.call(this); },
    stopChatUpdates() { this.chatUpdatesStop?.(); this.chatUpdatesStop = null; },
    connectionView: { matchesDelivery: () => true, acceptsDelivery: () => live },
    async openFile(_value, _diff, _changes, _request, options) { return options.resolve(_value); },
  };
  async function waitForFrame(match) {
    const signal = AbortSignal.timeout(2000);
    while (!signal.aborted) {
      const [frame] = await once(frames, 'frame', { signal });
      if (match(frame)) return frame;
    }
    assert.fail('expected context frame');
  }
  return { ui, view, trace, active, events, waitForFrame, send: (type, message = {}) => ui.routes[type].call(view, message) };
}

test('ACP conversation and overview project the same exact pending request and reject stale approval cards', async () => {
  const calls = [];
  const { ui, view, trace, active, send } = viewFixture('devin', {
    async approve(binding, approval) {
      calls.push({ binding, ...approval });
      return { nativeProgressId: 'tool-one' };
    },
  });
  const binding = devinAcpBinding(device, root, thread);
  const request = { id: 'reused', wireId: 17, sessionId: 'owned', kind: 'permission', toolId: 'tool-one', title: 'Native action',
    options: [{ optionId: 'exact', kind: 'allow_once' }, { optionId: 'other', kind: 'reject_once' }] };
  const turn = { binding, requestId: 'turn-1', client: { generation: 'generation-one' },
    pending: new Map([[request.id, request]]) };
  active.set(thread, turn);
  await ui.attach.call(view, { project: { root }, threadId: thread });
  await send('refresh');
  const chat = trace.at(-1).chat, card = chat.items.find(item => item.kind === 'permission');
  assert.equal(chat.waiting, 'approval');
  assert.deepEqual(chat.nativeInteraction, acpPwaInteraction(binding, turn).status.nativeInteraction);
  assert.deepEqual(card.actions, ['once', 'reject']);
  for (const unowned of [{ ...binding, deviceId: 'different-device' }, { ...binding, projectPath: other },
    { ...binding, threadId: 'other-thread' }]) {
    const state = acpPwaInteraction(unowned, turn).status;
    assert.equal(state.waiting, '');
    assert.equal(state.nativeInteraction, undefined);
  }
  const click = { sel: view.selectionKey(), item: card.i, actionId: 'once' };
  active.set(thread, { ...turn, requestId: 'turn-2' });
  await assert.rejects(send('click', click), /审批已结束/);
  assert.equal(calls.length, 0);
  await send('refresh');
  const replacement = trace.at(-1).chat.items.find(item => item.kind === 'permission');
  await send('click', { ...click, item: replacement.i });
  assert.equal(calls[0].requestId, request.id);
  assert.equal(calls[0].turn.requestId, 'turn-2');
  assert.equal(trace.at(-1).nativeProgressId, 'tool-one');
  assert.equal(acpPwaInteraction(binding, { ...turn, terminal: true }).status.waiting, '');
  const unsupported = { ...request, options: [{ optionId: 'persistent', kind: 'allow_always' }] };
  assert.deepEqual(acpPwaInteraction(binding, { ...turn, pending: new Map([[request.id, unsupported]]) }).status,
    { waiting: '', waitingText: '', interactionUnavailable: 'native_options' });
});

test('ACP send refreshes the paired owner’s exact prior task before relying on a stale occupancy snapshot', async t => {
  const binding = devinAcpBinding(device, root, thread);
  const holder = { app: 'devin', windowId: 'backend', threadId: thread, owner: device, project: root, id: 'previous-task' };
  let active = [holder];
  const calls = [];
  const events = await createRustTaskEvents({
    async request(method, input) {
      if (method === 'delivery_head') return 0;
      if (method === 'delivery_list') return { cursor: 0, events: [] };
      if (method === 'delivery_active_tasks') return active;
      assert.equal(method, 'get_task');
      calls.push(input);
      assert.equal(input.authority.device_id, device);
      assert.equal(input.authority.authorization_ref, 'paired-pwa');
      assert.equal(input.task_id, holder.id);
      active = [];
      return { task: { state: 'COMPLETED' } };
    },
  }, 'fixture-computer');
  t.after(() => events.close());
  await assert.rejects(assertFreshNativeSessionUnclaimedByTask({ ...binding, deviceId: 'other-device' }), /native_session_claimed/);
  await assert.rejects(assertFreshNativeSessionUnclaimedByTask({ ...binding, projectPath: other }), /native_session_claimed/);
  assert.equal(calls.length, 0);
  await assertFreshNativeSessionUnclaimedByTask(binding);
  assert.equal(calls.length, 1);
});

test('Devin directory waiting is distinct from the paired owner’s actionable approval', t => {
  const id = 'acp/devin-cli/externally-held';
  const target = { win: 'devin', windowId: 'backend', threadId: id };
  const read = owner => overviewSnapshot(owner, target, null, { rememberStatus: false }).sessions[0];
  devinAcp.emit('directory', { id, cwd: root, state: 'waiting', held: true });
  assert.equal(read(device).waiting, '');
  assert.equal(read(device).interactionUnavailable, 'other_owner');
  assert.equal(read(device).nativeInteraction, undefined);

  const binding = devinAcpBinding(device, root, id);
  const permission = { id: 'exact', wireId: 17, sessionId: 'externally-held', kind: 'permission',
    title: 'Native action', options: [{ optionId: 'once', kind: 'allow_once' }] };
  const turn = { binding, requestId: 'exact-turn', observedAt: Date.now(), pending: new Map([[permission.id, permission]]) };
  devinAcp.active.set(id, turn);
  t.after(() => devinAcp.active.delete(id));
  assert.equal(read(device).waiting, 'approval');
  assert.equal(read(device).nativeInteraction.approval.requestId, permission.id);
  assert.equal(read('other-device').waiting, '');
  assert.equal(read('other-device').interactionUnavailable, 'other_owner');

  turn.terminal = true;
  devinAcp.emit('change', binding, turn);
  devinAcp.active.delete(id);
  assert.equal(read(device).waiting, '');
  assert.equal(read(device).interactionUnavailable, undefined);
});

test('shared Devin and Grok ACP PWA browse, edit and find project files without CDP', async () => {
  const run = promisify(execFile);
  await run('git', ['init', '-q'], { cwd: root });
  const keep = path.join(root, 'with space.txt'), untracked = path.join(root, 'untracked.txt');
  await fs.writeFile(keep, 'first\n');
  await run('git', ['add', 'with space.txt'], { cwd: root });
  await fs.writeFile(untracked, 'new\n');
  const outside = path.join(other, 'secret.txt'), escape = path.join(root, 'escape.txt');
  await fs.writeFile(outside, 'outside\n');
  await fs.symlink(outside, escape);
  assert.deepEqual(await acpProjectChanges(other), []);
  for (const app of ['devin', 'cursor']) {
    const { ui, view, trace, send } = viewFixture(app);
    await ui.attach.call(view, { project: { root }, newSession: true });
    assert.equal(view.nativeProject, root);
    assert.equal(view.threadId, thread);
    const resolved = await send('file', { path: 'with space.txt' });
    assert.equal(resolved.path, keep);
    const opened = await buildFilePreview(resolved, device, () => 'dark-plus');
    assert.match(opened.sha256, /^[a-f0-9]{64}$/);
    await send('saveFile', { path: keep, root, text: 'edited\n', expected_sha256: opened.sha256 });
    assert.equal(await fs.readFile(keep, 'utf8'), 'edited\n');
    await assert.rejects(send('saveFile', { path: keep, root: other }), /来源项目/);
    await assert.rejects(send('saveFile', { path: escape, root }), /只能修改/);
    await assert.rejects(send('file', { path: outside }), /只能修改/);
    await send('mentionQuery', { q: 'with', seq: 3, trigger: '@' });
    assert.deepEqual(trace.at(-1).rows.map(row => [row.key, row.label]), [['with space.txt', '"with space.txt"']]);
    await send('changes');
    assert(trace.at(-1).files.some(row => row.name === 'with space.txt' && row.add > 0));
    assert(trace.at(-1).files.some(row => row.name === 'untracked.txt'));
    await send('usage');
    assert.equal(trace.at(-1).missing, true);
    assert.deepEqual(trace.at(-1).quota, []);
  }
});

test('Devin and Grok attach and create without an editor and report only their ACP controls', async t => {
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [] }));
  for (const app of ['devin', 'cursor']) {
    const { ui, view, trace } = viewFixture(app, { availability: false });
    await ui.attach.call(view, { project: { root }, newSession: true });
    const { capabilities } = trace.find(row => row.t === 'attached');
    for (const key of ['steer', 'queueNow', 'settings', 'usage', 'attachments']) assert.equal(capabilities[key], false);
    for (const key of ['model', 'queue', 'queueEdit', 'questions', 'fileReferences', 'terminal']) assert.equal(capabilities[key], true);
    assert.equal(view.cdp, undefined);
  }
});

test('ACP reports a claimed native session without replacing the current binding', async () => {
  const busy = Object.assign(new Error('claimed'), { code: 'native_session_claimed' });
  const { ui, view, trace } = viewFixture('devin', { history: async () => { throw busy; } });
  await assert.rejects(ui.attach.call(view, { project: { root }, threadId: thread }), { code: 'native_session_claimed' });
  assert.equal(view.sel, 0);
  assert.equal(trace.some(row => row.t === 'attached'), false);
});

test('ACP resolves cross-project attaches and keeps each acknowledged draft with its original session', async () => {
  const { ui, view, trace, send } = viewFixture('devin', {
    history: async binding => {
      assert.equal(binding.projectPath, root);
      return { rows: [], config: {} };
    },
  });
  const attach = request => ui.attach.call(view, request);
  const read = async () => { await send('draft'); return trace.at(-1); };
  await attach({ project: { root: other } });
  await send('draft', { text: 'draft in the other project' });
  await attach({ threadId: thread });
  assert.equal(view.nativeProject, root);
  assert.equal((await read()).read, false);
  await send('draft', { text: 'draft in the native session' });
  await attach({ project: { root: other } });
  assert.equal((await read()).text, 'draft in the other project');
  await attach({ threadId: thread });
  assert.equal((await read()).text, 'draft in the native session');
  await send('send', { text: 'draft in the native session', requestId: 'confirm-native-draft' });
  assert.equal((await read()).text, '');
});

test('prefixed Grok and Devin sessions deliver real context readers through attach, usage and terminal updates', async t => {
  const grokId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const cache = path.join(root, '.grok', 'agent-host');
  await fs.mkdir(cache, { recursive: true });
  await fs.writeFile(path.join(cache, 'models_cache.json'), JSON.stringify({ models: {
    grok: { name: 'grok-4.7', contextTokenLimit: 200000 },
  } }));
  let grokTokens = 10000;
  const readGrok = createGrokContextReader({ home: root, now: () => 100,
    executable: async () => ({ file: '/native/grok' }), run: async (_, args) => {
      assert.deepEqual(args, ['usage', grokId]);
      return { stdout: JSON.stringify({ sessionId: grokId, turns: [{
        turnNumber: 1, modelCalls: 1, primaryModelId: 'grok-4.7', inputTokens: grokTokens, outputTokens: 0,
      }] }) };
    },
  });
  const dbPath = path.join(root, 'test-devin-sessions.db');
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  db.exec("CREATE TABLE sessions (id TEXT, model TEXT); CREATE TABLE message_nodes (row_id INTEGER, session_id TEXT, created_at INTEGER, metadata TEXT); INSERT INTO sessions VALUES ('owned','swe-test')");
  const record = (seq, tokens) => db.prepare('INSERT INTO message_nodes VALUES (?, ?, ?, ?)').run(seq, 'owned', seq, JSON.stringify({ num_tokens_preceding: tokens }));
  record(1, 10000);
  const readDevin = createDevinContextReader({ database: () => dbPath,
    executable: async () => ({ file: '/native/devin' }),
    execute: async () => ({ stdout: '  swe-test     SWE Test [200K context]\n' }),
  });
  for (const [app, threadId, readContext, makeBinding, finish] of [
    ['cursor', 'acp/grok/' + grokId, readGrok, grokBinding, () => { grokTokens = 20000; }],
    ['devin', thread, readDevin, devinAcpBinding, () => record(2, 20000)],
  ]) {
    const { ui, view, send, trace, events, waitForFrame } = viewFixture(app, { threadId, live: true, readContext, makeBinding });
    t.after(() => view.stopChatUpdates());
    const attachedContext = waitForFrame(frame => frame.t === 'chat' && frame.chat?.context?.pct === 5);
    await ui.attach.call(view, { project: { root }, threadId });
    assert.equal((await attachedContext).chat.thread, threadId);
    assert.equal(view.threadId, threadId);
    await send('usage', { sel: view.selectionKey() });
    assert.equal(trace.findLast(row => row.t === 'usage' && row.context)?.context.pct, 5);
    finish();
    const finalContext = waitForFrame(frame => frame.t === 'chat' && frame.chat?.context?.pct === 10);
    events.emit('turn', makeBinding(device, root, threadId), { terminal: 'completed' });
    assert.equal((await finalContext).chat.thread, threadId);
  }
});

test('Devin ACP 3000.16.16 exposes release and rename without attempting archive through PWA or Overview', async t => {
  const row = { sessionId: 'owned', cwd: root, title: 'Before' };
  const requests = [];
  const client = {
    info: { agentInfo: { version: '3000.16.16' }, agentCapabilities: { sessionCapabilities: { archive: {} } } },
    async call(method, params) {
      if (method === 'session/list') return { sessions: [row] };
      requests.push([method, params]);
      if (method === '_cognition.ai/session/rename') row.title = params.title;
      else assert.fail(method);
      return {};
    },
  };
  t.mock.method(devinAcp, 'connect', async () => client);
  const messages = [], view = { app: 'devin', nativeTransport: 'backend', nativeProject: root,
    deviceId: device, threadId: thread, windowId: 'backend', sel: 1,
    selectionKey() { return `devin|backend|${thread}`; }, emit(message) { messages.push(message); } };
  const call = (type, args) => resolveRoute(view, type).run(view, { id: thread, sel: view.selectionKey(), ...args });
  await call('sessionActions', { requestId: 'actions' });
  assert.deepEqual(messages.at(-1).actions, ['rename', 'close']);
  await assert.rejects(call('sessionManage', { action: 'rename', name: 'Wrong', sel: 'old' }), /会话已切换/);
  await call('sessionManage', { action: 'rename', name: 'Renamed' });
  assert.equal(messages.at(-1).list.find(item => item.id === thread).title, 'Renamed');
  assert.equal(readLibrary().devin[thread].title, 'Renamed');
  const target = { computer: computerId(), win: 'devin', windowId: 'backend', threadId: thread };
  assert.deepEqual((await manageOverviewSession(device, { ...target, action: 'actions' })).actions, ['rename', 'close']);
  await manageOverviewSession(device, { ...target, action: 'rename', name: 'Overview title' });
  assert.equal(overviewSnapshot(device, target).sessions.find(item => item.threadId === thread).title, 'Overview title');
  await assert.rejects(call('sessionManage', { action: 'archive' }), { code: 'native_operation_unsupported' });
  await assert.rejects(manageOverviewSession(device, { ...target, action: 'remove' }), { code: 'native_operation_unsupported' });
  const close = await call('sessionManage', { action: 'close' });
  assert.equal(close.action, 'close');
  assert.equal(close.historyPreserved, true);
  assert.ok(messages.at(-1).list.some(item => item.id === thread));
  assert.ok(!readLibrary().devin[thread].archived);
  assert.ok(overviewSnapshot(device, target).sessions.some(item => item.threadId === thread));
  assert.deepEqual(requests, [
    ['_cognition.ai/session/rename', { sessionId: 'owned', title: 'Renamed' }],
    ['_cognition.ai/session/rename', { sessionId: 'owned', title: 'Overview title' }],
  ]);
});

test('Fusion cleanup releases a supported Devin ACP binding and preserves its native history', async () => {
  const runtime = new DevinAcpRuntime({ connect: async () => client });
  const client = Object.assign(new EventEmitter(), {
    info: { agentInfo: { version: '3000.16.16' }, agentCapabilities: { sessionCapabilities: { list: {}, close: {} } } },
    async call(method, params) {
      if (method === 'session/list') return { sessions: [{ sessionId: 'fusion-cleanup', cwd: root }] };
      assert.equal(params.sessionId, 'fusion-cleanup');
      if (method === 'session/load') {
        this.emit('notification', { method: 'session/update', params: { sessionId: params.sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'preserved native history' },
          _meta: { 'cognition.ai/eventId': 'preserved-history' },
        } } });
        return { configOptions: [] };
      }
      assert.equal(method, 'session/close');
      return {};
    },
  });
  const project = fusionProject(root), candidate = newFusionRun(device, project, { app: 'devin' });
  const binding = { id: 'main-release', role: 'main', app: 'devin', windowId: 'backend', project, created: true,
    threadId: 'acp/devin-cli/fusion-cleanup' };
  candidate.main.bindingId = binding.id;
  candidate.bindings.push(binding);
  const state = new FusionState({ store: { load: () => ({}), write() {} } });
  state.initialize();
  const run = state.create(candidate), agent = new FusionAgent();
  const unregister = fusionProviders.register(createDevinFusion({ runtime }));
  try {
    await assert.rejects(agent.cleanupBinding(run, binding, { archiveOnly: true }), /native_session_archive_unsupported/);
    const release = await agent.cleanupBinding(run, binding);
    assert.equal(release.action, 'close');
    assert.equal(release.historyPreserved, true);
    assert.equal(run.effects[0].receipt.action, 'close');
    const replay = await runtime.history(devinAcpBinding(device, root, binding.threadId));
    assert.equal(replay.rows[0].nativeId, 'preserved-history');
    assert.equal(replay.rows[0].blocks[0].text, 'preserved native history');
    assert(!readLibrary().devin?.[binding.threadId]?.deleted);
    assert.equal((await agent.cleanupBinding(run, binding)).action, 'close');
  } finally { unregister(); agent.dispose(); }
});

test('ACP image capability and accepted receipt control attachment consumption', async () => {
  fusionState.initialize();
  const id = 'image-fixture', payload = Buffer.from([137, 80, 78, 71]);
  const imageRoot = await fs.mkdtemp(path.join(homedir(), 'upload-'));
  const file = { path: path.join(imageRoot, id, 'pixel.png'), size: payload.length, image: true,
    name: 'pixel.png', type: 'image/png', deviceId: device, complete: true };
  registerUpload(imageRoot, id, file);
  await fs.writeFile(file.path, payload);
  const noImage = viewFixture('devin', { availability: false });
  await noImage.ui.attach.call(noImage.view, { project: { root }, threadId: thread });
  assert.throws(() => noImage.send('image', { uploadId: id }), /unsupported/);
  const failed = viewFixture('devin', { submitted: { outcome: 'unknown', reason: 'fixture', nativeResult: { state: 'unknown' } } });
  await failed.ui.attach.call(failed.view, { project: { root }, threadId: thread });
  await failed.send('image', { uploadId: id });
  await failed.send('send', { text: '', requestId: 'test-unknown' });
  assert.equal(uploads.get(id).pending, true);
  assert.equal(failed.trace.find(row => row.t === 'sendFailed').unknown, true);
  const { ui, view, trace, send } = viewFixture('devin');
  await ui.attach.call(view, { project: { root }, threadId: thread });
  assert.equal(ui.chat({ deviceId: device }, view.acpWindowView.history, null, [], 80).items[0].bodyFormat, 'markdown');
  await send('send', { text: 'See the attached file', mentions: [{ key: 'with space.txt' }], requestId: 'test-confirmed' });
  const content = trace.find(row => row.content).content;
  assert.equal(content[1].type, 'resource_link');
  assert.equal(content[2].data, payload.toString('base64'));
  assert.equal(uploads.get(id).pending, false);
  assert.deepEqual(trace.find(row => row.t === 'sent').consumedUploadIds, [id]);
});

test('Devin Fusion resolves both roles and rejects an old saved window binding without rewriting native identity', () => {
  const backend = getFusionProvider('devin');
  const project = fusionProject(root);
  assert.equal(backend.transport, 'devin:acp');
  assert.equal(getFusionProvider('devin', 'window'), null);
  for (const role of ['main', 'worker']) assert.equal(fusionProviders.forProject('devin', project, role), backend);
  const binding = { id: 'old', app: 'devin', threadId: thread, windowId: 'devin:editor', project, role: 'main', reuseWindow: true };
  const state = new FusionState({ store: { load: () => ({ [device]: { current: '', runs: [{
    id: 'run', main: { app: 'devin', windowId: binding.windowId }, project, bindings: [binding],
  }] } }) } });
  state.initialize();
  assert.equal(state.find('run').bindings[0].threadId, thread);
  assert.equal(state.find('run').main.windowId, binding.windowId);
  assert.throws(() => fusionProviders.forBinding(state.find('run').bindings[0]), /已停用窗口传输/);
  assert.equal(state.find('run').bindings[0].reuseWindow, true);
});

test('Devin Fusion injects scoped stdio MCP and answers only the matching native tool call', async t => {
  const configOptions = [{ category: 'model', id: 'model', currentValue: 'fixture', options: [{ value: 'fixture', name: 'Fixture' }] }];
  const client = new EventEmitter(), activeTool = 'real-native-tool';
  const wire = Promise.withResolvers();
  let rows = [], child, selected, stderr = '', loadConfig;
  function update(values) {
    client.emit('notification', { method: 'session/update', params: { sessionId: 'owned', update: values } });
  }
  Object.assign(client, {
    info: { protocolVersion: 1, agentInfo: { version: 'fixture' } },
    async call(method, params) {
      switch (method) {
        case 'session/new':
          if (params._meta) rows = [{ sessionId: 'owned', cwd: root, title: 'Fixture' }];
          return { sessionId: params._meta ? 'owned' : 'empty-catalogue', configOptions };
        case 'session/list': return { sessions: rows };
        case 'session/load': loadConfig = params.mcpServers; return { configOptions };
        case 'session/close': return {};
        case 'session/prompt':
          selected = params._meta['cognition.ai/clientMessageId'];
          update({ sessionUpdate: 'user_message_chunk', content: params.prompt[0], _meta: { 'cognition.ai/clientMessageId': selected } });
          return wire.promise;
        default: assert.fail(method);
      }
    },
  });
  const runtime = new DevinAcpRuntime({ connect: async () => client, ackMs: 100 });
  const provider = createDevinFusion({ runtime });
  assert.deepEqual((await provider.models(root)).map(row => row.id), ['fixture']);
  assert.equal(rows.length, 0, 'model catalogue lookup must not persist a test session');
  let created;
  const native = await provider.create({}, null, { root, onCreated(id) { created = id; } });
  assert.equal(created, thread);
  const binding = { id: 'binding-fixture', app: 'devin', role: 'main', threadId: native.threadId, project: fusionProject(root) };
  const context = await provider.open(binding);
  t.after(async () => {
    wire.resolve({ stopReason: 'end_turn', _meta: { 'cognition.ai/userMessageId': selected } });
    child?.kill();
    await provider.unbindController({}, context);
  });
  const run = { main: { bindingId: binding.id, model: 'fixture' }, bindings: [binding] };
  const agent = { commit: (_run, fn) => fn(run) };
  const name = 'ra_fusion', args = { action: 'list_projects' };
  await provider.bindController(agent, context, run, { tools: [{ name, inputSchema: { type: 'object' } }], instructions: 'fixture' });
  await assert.rejects(provider.prepareTask(context, { id: 'unsafe' }, { access: 'read' }), /只读沙箱/);
  const receipt = await provider.submit(agent, context, { requestId: 'exact-turn', text: 'fixture' }, () => {});
  assert.equal(receipt.turnId, 'exact-turn');
  assert.equal(loadConfig[0].name, 'ra-fusion');
  const { command, args: argv, env } = loadConfig[0];
  child = spawn(command, argv, { env: { ...process.env, ...Object.fromEntries(env.map(({ name, value }) => [name, value])) } });
  child.stderr.on('data', data => { stderr += data; });
  const frames = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const frame = JSON.parse(line);
    frames.get(frame.id)?.resolve(frame);
  });
  function rpc(id, method, params) {
    const response = Promise.withResolvers();
    frames.set(id, response);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return response.promise;
  }
  const bounded = promise => Promise.race([promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(Error('fixture stdio MCP timed out: ' + stderr)), 2000);
    timer.unref();
  })]);
  assert.equal((await bounded(rpc(1, 'initialize', { protocolVersion: '2025-03-26' }))).result.serverInfo.name, 'Remote Agent Fusion');
  assert.equal((await bounded(rpc(2, 'tools/list', {}))).result.tools[0].name, name);
  const sent = Promise.withResolvers();
  context.fusionChanged = () => sent.resolve();
  update({ sessionUpdate: 'tool_call', toolCallId: 'wrong-args', status: 'pending',
    rawInput: { action: 'unrelated' }, _meta: { 'cognition.ai/toolName': 'mcp__ra-fusion__' + name } });
  update({ sessionUpdate: 'tool_call', toolCallId: activeTool, status: 'in_progress',
    rawInput: args, _meta: { 'cognition.ai/toolName': 'mcp__ra-fusion__' + name } });
  const result = rpc(3, 'tools/call', { name, arguments: args });
  await bounded(sent.promise);
  const [request] = provider.toolRequests(agent, context);
  assert.deepEqual([request.id, request.params.turnId], [activeTool, selected]);
  await provider.replyTool(agent, context, request, { success: true, contentItems: [{ type: 'inputText', text: 'exact receipt' }] });
  assert.equal((await bounded(result)).result.content[0].text, 'exact receipt');
  await assert.rejects(provider.replyTool(agent, context, request, { success: true, contentItems: [] }), /已结束/);
  const turn = runtime.active.get(thread);
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
  wire.resolve({ stopReason: 'end_turn', _meta: { 'cognition.ai/userMessageId': selected } });
  await turn.completion.promise;
  client.call = () => assert.fail('reading an exact terminal receipt must not reload the session');
  const proof = await provider.readTurn(agent, context, { id: selected });
  assert.equal(proof.ended, true);
  assert.equal(proof.completed, true);
  assert.equal(proof.text, 'done');
});
