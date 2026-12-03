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
const { CodexState, codexBackend } = await load('server/codex/state.mjs');
await load('server/overview.mjs');
const { adapter, methods } = await load('server/apps/codex.mjs');
const { listCodexDirectory } = await load('server/codex/directory.mjs');
const { readCodexModelMenu, pickCodexModelMenu } = await load('server/apps/codex/model-settings.mjs');
const { publishCodexAccount } = await load('server/apps/codex/account-usage.mjs');
const { inspectNativeWindow, inspectDesktopDispatchWindow } = await load('server/integrations/ra-mcp/native-task-adapter.mjs');
const { ROUTES } = await load('server/routes.mjs');
const project = await mkdtemp(path.join(homedir(), 'project-'));
const id = randomUUID();
const nativeError = Object.assign(Error('Permission denied: internal server error'), { code: -32600 });
const failDisplayProbe = () => { throw Error('display metadata unavailable'); };

async function backendFixture(handlers, action) {
  const oldClient = codexBackend.client;
  const oldRelease = codexBackend.releaseIdle;
  const calls = [];
  codexBackend.client = { ready: true, generation: 1, async connect() {},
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
  const s = { app: 'codex', codexBackend: true, windowId: 'backend', threadId: id, codexDirectory: project, sel: 1,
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

test('Codex Desktop existing-thread navigation invokes native open without checking the login prompt', async () => {
  const evaluated = [];
  const s = { cdp: { async evaluate(expression) {
    evaluated.push(expression);
    assert(!expression.includes(').codexNeedsLogin('));
    assert(expression.includes(id), expression.slice(-260));
    return true;
  } } };
  assert.equal(await methods.selectCodexThread.call(s, id), true);
  assert.equal(evaluated.length, 2);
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

test('production page preserves available Codex data and excludes capacity banners from window occupancy', async () => {
  const code = await readFile(new URL('server/page/agents.js', root), 'utf8');
  const startup = code.slice(code.indexOf('  const agentStartupState ='), code.indexOf('  const cursorChatReady ='));
  const probe = code.slice(code.indexOf('  const projectWindowProbe ='), code.indexOf('  const waitHistoryRows ='));
  const rows = [{ id }], workspace = { roots: [{ root: project }] };
  const sandbox = {
    codexQueryClient: () => ({ getQueryData: query => query[0] === 'vscode' ? workspace : rows }),
    codexNeedsLogin: () => true, codexChatRows: () => rows, codexThread: () => id,
    codexCapacityItem: () => ({ capacity: true }), codexRequestData: () => [],
    agentStates: () => [{ thread: id, busy: false }], devinSurface: () => null, hasComposer: () => true, composerDraft: () => '',
    window: {}, vis: () => false, document: { addEventListener() {}, hasFocus: () => false, querySelector: () => null, querySelectorAll: () => [] },
  };
  const result = vm.runInNewContext(startup + '\nagentStartupState("codex", true)', sandbox);
  assert.equal(result.thread, id);
  assert.equal(result.rows, rows);
  assert.equal(vm.runInNewContext('(() => {' + probe + 'return projectWindowProbe()})()', sandbox).agentBusy, false);
  sandbox.codexRequestData = () => [{ id: 'exact-approval' }];
  assert.equal(vm.runInNewContext('(() => {' + probe + 'return projectWindowProbe()})()', sandbox).agentBusy, true);
});

test('PWA account display updates the quota cache without invalidating native operation menus', async () => {
  const code = await readFile(new URL('app/js/session-selection.js', root), 'utf8');
  const display = code.slice(code.indexOf('const codexAccounts ='), code.indexOf('function applySelection('));
  const menuCache = new Map([['native:model', ['still available']]]), quotaCache = new Map([['active', 1]]);
  const sandbox = { menuCache, quotaCache, menuRequest: 17, menuPending: { kind: 'model' },
    menuCachePrefix: () => 'native:', showMenuError: () => assert.fail('native menu must remain available'),
    quotaKey: () => 'active', renderQuota() {}, updateTitle() {}, appPlans: {} };
  vm.runInNewContext(display + '\ncodexAccounts.set("active", "cached-display"); applyCodexAccount({account:"", plan:""});', sandbox);
  assert.equal(menuCache.size, 1);
  assert.equal(sandbox.menuRequest, 17);
  assert.equal(quotaCache.has('active'), false);
});
