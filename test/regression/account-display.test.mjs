import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
const root = pathToFileURL(path.resolve(process.argv[2]) + '/').href;
const load = file => import(new URL(file, root));
const { CodexState, codexBackend } = await load('server/drivers/codex/app-server/state.mjs');
await load('server/overview.mjs');
const { adapter, methods } = await load('server/drivers/codex/ui/index.mjs');
const { listCodexDirectory } = await load('server/drivers/codex/app-server/directory.mjs');
const { readCodexModelMenu, pickCodexModelMenu } = await load('server/drivers/codex/ui/model-settings.mjs');
const { publishCodexAccount } = await load('server/drivers/codex/ui/account-usage.mjs');
const { inspectNativeWindow, inspectDesktopDispatchWindow, prepareNativeView } = await load('server/drivers/shared/window-session.mjs');
const { ROUTES, resolveRoute } = await load('server/routes.mjs');
const { backgroundCodex } = await load('server/drivers/codex/fusion/app-server.mjs');
const project = await mkdtemp(path.join(homedir(), 'project-'));
const id = randomUUID();
const nativeError = Object.assign(Error('Permission denied: internal server error'), { code: -32600 });
const failDisplayProbe = () => { throw Error('display metadata unavailable'); };

async function backendFixture(handlers, action) {
  const oldClient = codexBackend.client;
  const oldRelease = codexBackend.releaseIdle;
  const calls = [];
  codexBackend.client = { ready: true, generation: 1, async connect() {},
    async replyToRequest(request, result) { calls.push({ method: 'native-reply', params: { request, result } }); },
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'account/read') return failDisplayProbe();
      assert(handlers[method], method);
      return handlers[method](params);
    },
  };
  codexBackend.releaseIdle = async () => {};
  const thread = { id, cwd: project, status: { type: 'idle' }, turns: [],
    settings: { model: 'existing', modelProvider: 'provider', effort: 'low' } };
  codexBackend.threads.set(id, thread);
  codexBackend.records.set(id, { id, cwd: project, status: thread.status });
  codexBackend.managedThreads.add(id);
  codexBackend.writers.add(id);
  const sent = [];
  const s = { app: 'codex', nativeTransport: 'backend', windowId: 'backend', threadId: id, nativeProject: project, sel: 1,
    deviceId: 'fixture-device', adapter, emit: item => sent.push(item), selectionKey: () => 'codex|backend|' + id };
  try {
    await action({ s, calls, thread, sent });
    assert(!calls.some(call => call.method.startsWith('account/')));
  } finally {
    codexBackend.threadClosed(id);
    for (const key of ['threads', 'records', 'managedThreads', 'observedTurns', 'goals', 'queues', 'metadata', 'statistics'])
      codexBackend[key].delete(id);
    codexBackend.client = oldClient;
    codexBackend.releaseIdle = oldRelease;
  }
}

test('public PWA send reaches native App Server and keeps its refusal text without account metadata', async () => {
  let denied = false;
  await backendFixture({
    'turn/start': ({ threadId }) => {
      assert.equal(threadId, id);
      if (denied) throw nativeError;
      return { turn: { id: 'turn', status: 'completed', items: [] } };
    },
  }, async ({ s, sent, calls }) => {
    s.sendMessage = adapter.sendBackendMessage;
    await ROUTES.send.run(s, { text: 'allowed', when: 'idle', requestId: 'first' });
    assert(sent.some(event => event.t === 'sent' && event.thread === id && event.turnId === 'turn'));
    denied = true;
    try { await ROUTES.send.run(s, { text: 'native decline', when: 'idle', requestId: 'second' }); assert.fail('native refusal expected'); }
    catch (error) {
      assert.equal(error, nativeError);
      ROUTES.send.fail(s, { requestId: 'second' }, error);
    }
    // v563 projects the combined 'permission denied ... internal server error' refusal as the Codex quota notice.
    assert.equal(sent.at(-1).message, 'Codex 账号额度或频率限制，当前请求未发送成功。请等待额度重置、升级套餐或切换账号后重试。');
    assert.deepEqual(calls.map(call => call.method), ['turn/start', 'turn/start']);
  });
});

test('backend model menu and setting use native options when display metadata is unavailable', async () => {
  const model = name => ({ model: name, displayName: name, defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] });
  await backendFixture({
    'model/list': () => ({ data: [model('existing'), model('replacement')], nextCursor: null }),
    'thread/settings/update': ({ threadId, model }) => {
      assert.equal(threadId, id);
      assert.equal(model, 'replacement');
      return {};
    },
  }, async ({ s, thread, sent, calls }) => {
    await readCodexModelMenu.call(s, 'model');
    assert(sent.some(event => event.t === 'menu' && event.items.some(item => item.id === 'replacement')));
    publishCodexAccount(s, { account: '', plan: '' });
    await pickCodexModelMenu.call(s, 'model', 'replacement', 'replacement');
    assert.equal(thread.settings.model, 'replacement');
    assert.deepEqual(calls.map(call => call.method), ['model/list', 'model/list', 'thread/settings/update']);
  });
});

test('Goal set uses the existing writer and native refusal', async () => {
  let blocked = false;
  await backendFixture({
    'thread/goal/get': () => ({ goal: null }),
    'thread/goal/set': ({ threadId, objective, status }) => {
      assert.equal(threadId, id);
      if (blocked) throw nativeError;
      return { goal: { threadId, objective, status, updatedAt: 7 } };
    },
  }, async ({ s, sent }) => {
    const request = { sel: s.selectionKey(), action: 'set', expected: '', objective: 'goal' };
    await methods.codexGoal.call(s, request);
    assert.equal(sent.at(-1).goal.objective, 'goal');
    blocked = true;
    await methods.codexGoal.call(s, request);
    assert.equal(sent.at(-1).error, nativeError.message);
  });
});

test('native catalog and exact writer evidence are independent of missing display metadata', async () => {
  const client = { ready: true, generation: 1, async connect() {}, on() {},
    async request(method, params) {
      assert.equal(method, 'thread/list');
      assert(!Object.hasOwn(params, 'currentAccountOnly'));
      return { data: [{ id, cwd: project, status: { type: 'idle' }, name: 'Visible native thread' }] };
    },
  };
  assert.equal((await listCodexDirectory(client))[0].id, id);
  const state = new CodexState({ client, file: null });
  state.records.set(id, { id, cwd: project });
  state.managedThreads.add(id);
  state.writers.add(id);
  state.observeOwnedTurn(id, 'original-turn');
  state.accountCache = { generation: 1, value: { account: null } };
  state.notification({ method: 'account/updated', params: {} });
  assert.equal(state.cachedAccount(), undefined);
  assert(state.owns(id));
  assert(state.canWrite(id));
  assert(state.hasObservedTurn(id, 'original-turn'));
  state.notification({ method: 'thread/closed', params: { threadId: id } });
  assert(!state.hasWriter(id));
});

test('shared MCP window checks use real session context despite a stale display hint', async () => {
  const context = { app: 'cursor', threadId: id, cwd: project, roots: [{ root: project }], host: '' };
  const cdp = { async evaluate(source) {
    const exp = source.slice(-240);
    if (exp.includes(').agentStartupState(')) return { login: true, thread: id };
    if (exp.includes(').agentState(')) return { thread: id, busy: false };
    if (exp.includes(').composerDraft(')) return '';
    if (exp.includes("'dispatchWindow'")) return { ready: true, threadId: id, surface: 'agent', agentRoot: { root: project } };
    if (exp.includes("'context'")) return context;
    if (exp.includes(').activeThread(')) return id;
    assert.fail(exp.slice(-250));
  } };
  assert.equal((await inspectNativeWindow(cdp, 'cursor')).context, context);
  assert.equal((await inspectDesktopDispatchWindow(cdp, null, 'cursor')).workspace, project);
});

test('Devin continued sends use session cwd even when the editor is open in another project', async () => {
  const thread = 'acp/devin-cli/fixture';
  const context = { app: 'devin', threadId: thread, cwd: project, roots: [{ root: project }], host: '' };
  const row = { app: 'devin', threadId: thread };
  const state = { ready: true, threadId: thread, surface: 'editor' };
  const cdp = { async evaluate(source) {
    const exp = source.slice(-230);
    if (exp.includes(').agentStartupState(')) return { thread };
    if (exp.includes("'dispatchWindow'")) return state;
    if (exp.includes("'context'")) return context;
    if (exp.includes(').activeThread(')) return thread;
    assert.fail(exp);
  } };
  const view = { cdp, windowId: 'fixture', editorCdp: {
    async evaluate() { assert.fail('Existing Devin sessions must not read editor roots'); },
  }, projectWindowState: async () => ({}), async assertSelectedThread() { assert.equal(this.threadId, thread); } };
  await prepareNativeView(view, row, project, { desktopDispatch: true });
  await assert.rejects(prepareNativeView(view, row, project + '/wrong', { desktopDispatch: true }),
    { code: 'native_project_context_mismatch' });
  state.draft = true;
  await assert.rejects(prepareNativeView(view, row, project, { desktopDispatch: true }),
    { code: 'native_window_busy_waiting_or_draft' });
});

test('Devin waits for the newly selected session composer even without a model picker', async () => {
  const thread = 'acp/devin-cli/obtainable-agenda';
  let selected = '', reads = 0, opens = 0;
  const native = { app: 'devin', threadId: thread, cwd: project, roots: [{ root: project }], host: '' };
  const cdp = { async evaluate(source) {
    const exp = source.slice(-280);
    if (exp.includes(').agentStartupState(')) {
      assert.match(exp, /"devin", false/);
      return { thread: selected };
    }
    if (exp.includes("'dispatchWindow'"))
      return { ready: !selected || ++reads >= 2, threadId: selected, surface: 'editor' };
    if (exp.includes("'context'")) return native;
    if (exp.includes("'dispatchSettings'")) return { statusKnown: true, busy: false };
    if (exp.includes(').activeThread(')) return selected;
    assert.fail(exp);
  } };
  const view = { cdp, windowId: 'fixture', editorCdp: { evaluate: () => assert.fail('course of send must use the native session project') },
    adapter: { async openAgent(id) { opens++; selected = id; } },
    projectWindowState: async () => ({}), async assertSelectedThread() { assert.equal(this.threadId, thread); } };
  await prepareNativeView(view, { app: 'devin', threadId: thread }, project, { desktopDispatch: true });
  assert.equal(opens, 1);
  assert.equal(reads, 2);
  assert.equal(view.bindingReady, true);
});

test('PWA account display updates the quota cache without invalidating native operation menus', async () => {
  const code = await readFile(new URL('app/js/session-selection.js', root), 'utf8');
  const display = code.slice(code.indexOf('const codexAccounts ='), code.indexOf('function applySelection('));
  const widgets = await readFile(new URL('app/js/sheet-usage.js', root), 'utf8');
  const invalidate = widgets.slice(widgets.indexOf('function invalidateQuotaAccount('), widgets.indexOf('function resetQuotaMeters('));
  const menuCache = new Map([['native:model', ['still available']]]), quotaCache = new Map([['active', { account: 'cached-display' }]]);
  const sandbox = { menuCache, quotaCache, menuRequest: 17, menuPending: { kind: 'model' },
    menuCachePrefix: () => 'native:', showMenuError: () => assert.fail('native menu must remain available'),
    quotaKey: () => 'active', quotaChanged() {}, currentComputer: () => ({ id: 'machine' }), viewSel: 'active', currentApp: 'codex', updateTitle() {}, appPlans: {} };
  vm.runInNewContext(invalidate + display + '\ncodexAccounts.set("active", "cached-display"); applyCodexAccount({account:"", plan:""});', sandbox);
  assert.equal(menuCache.size, 1);
  assert.equal(sandbox.menuRequest, 17);
  assert.equal(quotaCache.has('active'), false);
});

test('Codex publishes native questions under their original request ID and waits for an answer', async () => {
  await backendFixture({}, async ({ thread }) => {
    thread.turns.push({ id: 'question-turn', status: 'inProgress', items: [] });
    const request = { id: 0, method: 'item/tool/requestUserInput', params: { threadId: id, turnId: 'question-turn',
      questions: [{ id: 'question-1', question: 'Choose scope', options: [{ label: 'Only tests' }] }] } };
    codexBackend.requests.set(0, request);
    try {
      const chat = codexBackend.chat(id);
      assert.equal(chat.waiting, 'q:');
      assert.equal(chat.waitingText, 'Choose scope');
      assert.equal(chat.questions.requests[0].id, codexBackend.requestRows(id)[0].id);
      assert.match(chat.questions.requests[0].id, /^async:/);
    } finally { codexBackend.requests.delete(0); }
  });
});

test('PWA Codex stops and approves only the selected native turn and request', async () => {
  await backendFixture({ 'turn/interrupt': () => ({}) }, async ({ s, calls, thread }) => {
    thread.turns.push({ id: 'turn-original', status: 'inProgress', items: [] });
    const request = { id: 0, method: 'item/commandExecution/requestApproval',
      params: { threadId: id, turnId: 'turn-original', availableDecisions: ['accept', 'decline'], command: 'fixture' } };
    codexBackend.requests.set(0, request);
    const sel = s.selectionKey();
    const message = (type, values) => resolveRoute(s, type).run(s, { sel, ...values });
    try {
      await assert.rejects(message('stop', { expectedCodexTurnId: 'old-turn' }), /原生已不在该任务轮次/);
      await message('codexRequest', { id: codexBackend.requestRows(id)[0].id, n: 0 });
      await message('stop', { expectedCodexTurnId: 'turn-original' });
      assert.deepEqual(calls, [
        { method: 'native-reply', params: { request, result: { decision: 'accept' } } },
        { method: 'turn/interrupt', params: { threadId: id, turnId: 'turn-original' } },
      ]);
    } finally { codexBackend.requests.delete(0); }
  });
});

test('Fusion Codex backend reads and writes settings, then submits, approves and stops on the bound App Server thread', async () => {
  const requestId = randomUUID();
  await backendFixture({
    'thread/settings/update': () => ({}),
    'turn/start': () => ({ turn: { id: 'fusion-turn', status: 'inProgress', items: [] } }),
    'turn/interrupt': () => ({}),
  }, async ({ calls, thread }) => {
    const provider = backgroundCodex;
    const context = await provider.open({ threadId: id });
    assert.equal((await provider.info(null, context, 'settings')).model, 'existing');
    await provider.action(null, context, 'model', 'replacement');
    await provider.action(null, context, 'effort', 'high');
    assert.deepEqual(thread.settings, { model: 'replacement', modelProvider: 'provider', effort: 'high' });
    const ack = await provider.submit(null, context, { requestId, text: 'Fusion Codex fixture' }, () => {});
    assert.equal(ack.turnId, 'fusion-turn');
    const request = { id: 0, method: 'item/commandExecution/requestApproval',
      params: { threadId: id, turnId: ack.turnId, availableDecisions: ['accept'], command: 'fixture' } };
    codexBackend.requests.set(0, request);
    try {
      const approve = { kind: 'codexRequest', id: codexBackend.requestRows(id)[0].id, n: 0 };
      await assert.rejects(provider.interaction(null, context, approve, { turnId: 'old-turn' }), /不属于当前会话/);
      await provider.interaction(null, context, approve, ack);
      await provider.stop(null, context, ack);
      assert.deepEqual(calls.map(call => call.method), ['thread/settings/update','thread/settings/update','turn/start','native-reply','turn/interrupt']);
      assert.deepEqual(calls.slice(0, 2).map(call => call.params), [{ threadId: id, model: 'replacement' }, { threadId: id, effort: 'high' }]);
      assert.equal(calls[2].params.clientUserMessageId, requestId);
      assert.deepEqual(calls.at(-1).params, { threadId: id, turnId: ack.turnId });
    } finally { codexBackend.requests.delete(0); }
  });
});

test('Codex instructions read and write through App Server, then confirm the saved value', async () => {
  let instructions = 'original fixture instructions';
  await backendFixture({
    'config/read': params => {
      assert.equal(params.cwd, project);
      return { config: { developer_instructions: instructions } };
    },
    'config/value/write': params => {
      assert.deepEqual(params, { keyPath: 'developer_instructions', value: 'updated fixture instructions', mergeStrategy: 'replace' });
      instructions = params.value;
    },
  }, async ({ s, sent, calls }) => {
    const message = { t: 'settings', requestId: 1, sel: s.selectionKey() };
    await resolveRoute(s, message.t).run(s, message);
    assert.equal(sent.at(-1).instructions.value, instructions);
    const update = { t: 'codexInstructions', requestId: 2, sel: message.sel, text: 'updated fixture instructions' };
    await resolveRoute(s, update.t).run(s, update);
    assert.equal(sent.at(-1).requestId, 2);
    assert.equal(sent.at(-1).sel, message.sel);
    assert.equal(sent.at(-1).instructions.value, update.text);
    assert.deepEqual(calls.map(call => call.method), ['config/read', 'config/read', 'config/value/write', 'config/read']);
  });
});

test('PWA shows the last numeric quota with its last observation after TTL and reset', async () => {
  const code = await readFile(new URL('app/js/sheet-usage.js', root), 'utf8');
  const source = code.slice(code.indexOf('const quotaStates'), code.indexOf('function quotaResetText'));
  const result = vm.runInNewContext(source + `
    const stale = liveQuota({ state: 'available', observedAt: 100, expiresAt: 150,
      buckets: [{ label: 'Weekly', pct: 42, basis: 'remaining', resetAt: 145 }] }, 160);
    ({ state: stale.state, pct: stale.buckets[0].pct, text: meterValue(stale.buckets[0]), detail: quotaStatusText(stale) });
  `);
  assert.equal(result.state, 'expired');
  assert.equal(result.pct, 42);
  assert.match(result.text, /42%/);
  assert.match(result.detail, /上次更新于/);
});
