import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

await import('../../server/overview.mjs');
const { Session } = await import('../../server/session.mjs');
const { ConversationRef, SessionBinding, isBackendBinding } = await import('../../server/session/binding.mjs');
const { dispatchAgentControl, runAgentControl } = await import('../../server/agent/control.mjs');
const { fusionProviders } = await import('../../server/agents/registry.mjs');
const { resolveRoute } = await import('../../server/routes.mjs');
const { adapter: codexAdapter } = await import('../../server/drivers/codex/ui/index.mjs');
const { backgroundCodex } = await import('../../server/drivers/codex/fusion/app-server.mjs');
const { FusionAgent } = await import('../../server/fusion/agent.mjs');
const { FUSION_OWNER } = await import('../../server/fusion/owner.mjs');
const { createFusionProviderRegistry } = await import('../../server/fusion/provider-contract.mjs');
const { FusionState, fusionState, fusionProject, savedFusion } = await import('../../server/fusion/state.mjs');
const { agentDefinitions } = await import('../../server/agents/definitions.mjs');
const { appUserDir } = await import('../../lib/platform.mjs');
const { computerId } = await import('../../lib/auth.mjs');

const device = 'backend-binding-fixture';
const scope = homedir();
assert.equal(scope, process.env.RA_MCP_TEST_ROOT);
const backendViews = [
  ['codex', 'backend', 'backend'],
  ['devin', 'backend', 'backend'],
  ['cursor', 'backend', 'backend'],
  ['claude', '', scope],
  ['agy', '', 'agy'],
  ['opencode', '', scope],
];

function makeView(app, nativeTransport, windowId) {
  const session = new Session({ readyState: 1, send() {} }, device, { fusionBinding: true });
  SessionBinding.commit(session, { app, nativeTransport, windowId, threadId: 'thread-fixture', bindingReady: true });
  return session;
}

test('all backend bindings select native routes and dispatch without a window or focus lock', async () => {
  assert.equal(isBackendBinding({ app: 'agy', nativeTransport: 'agy:desktop' }), true);
  for (const [app, transport, id] of backendViews) {
    const session = makeView(app, transport, id);
    const binding = ConversationRef.capture(session);
    assert.equal(isBackendBinding(binding), true, app);
    assert.equal(resolveRoute(session, 'agents').native, true, app);
    assert.equal(session.cdp, null);
    session.withFocus = () => assert.fail(app + ' requested focus');
    session.dispatch = (message) => dispatchAgentControl(session, message, { run: () => message.sel });
    for (const t of ['usage', 'changeAction'])
      assert.equal(await session.handleSelected({ t, sel: binding.key }), binding.key, app);
  }

  const editor = makeView('cursor', '', 'cursor-editor');
  assert.equal(isBackendBinding(editor), false);
  assert.throws(() => dispatchAgentControl(editor, { t: 'changeAction' }, { run: () => assert.fail('disconnected editor dispatched') }), /尚未连接/);
  SessionBinding.commit(editor, { cdp: { wsUrl: 'fixture' } });
  let locked = 0;
  editor.dispatch = () => 'editor';
  editor.withFocus = action => { locked++; return action(); };
  assert.equal(await editor.handleSelected({ t: 'changeAction' }), 'editor');
  assert.equal(locked, 1);
});

test('a backend binding releases its original owner and transport swaps invalidate references', async () => {
  const session = makeView('cursor', 'backend', 'backend'), calls = [];
  Object.defineProperty(session, 'adapter', { value: {
    suspendBackend() { calls.push(['suspend', this.nativeTransport]); },
    detach(binding) { calls.push(['detach', binding.nativeTransport, binding.threadId, this.nativeTransport]); },
  } });
  const previous = ConversationRef.capture(session);
  session.replaceBinding({ app: 'cursor', windowId: 'desktop', threadId: 'thread-fixture' });
  assert.deepEqual(calls, [['suspend', 'backend'], ['detach', 'backend', 'thread-fixture', 'backend']]);
  assert.equal(session.nativeTransport, '');
  assert.equal(previous.isCurrent(session), false);
  assert.equal(await runAgentControl(makeView('devin', 'backend', 'backend'), () => 'command'), 'command');

  for (const app of ['cursor', 'devin']) {
    const acp = makeView(app, 'backend', 'backend');
    acp.acpWindowView = { draft: 'fixture' };
    acp.detach();
    assert.equal(acp.acpWindowView, null, app);
  }
});

test('Codex relocates to the exact desktop owner, while a backend turn cancel stays fenced', async () => {
  const session = makeView('codex', 'backend', 'backend'), calls = [];
  const cdp = { ws: { readyState: 1 }, wsUrl: 'fixture' };
  const owner = { pageId: 'editor-fixture', cwd: scope };
  Object.defineProperty(session, 'adapter', { value: { ...codexAdapter, async backendOwner(id) {
    calls.push(['owner', id]); return owner;
  } } });
  session.attach = async req => {
    calls.push(['attach', req.windowId, req.threadId, req.nativeOwner.cwd]);
    SessionBinding.commit(session, { cdp, editorCdp: cdp, windowId: owner.pageId, nativeTransport: '' });
  };
  session.dispatch = msg => { calls.push(['dispatch', msg.sel]); return msg.sel; };
  const sel = session.selectionKey();
  const stop = resolveRoute(session, 'stop');
  assert.equal(stop.fast, true);
  await assert.rejects(stop.fastRun(session, { t: 'stop', sel, expectedCodexTurnId: 'old-turn' }), /不再由 Codex 后台控制/);
  assert.deepEqual(calls, [['owner', 'thread-fixture']]);
  assert.equal(await session.handleSelected({ t: 'queue', action: 'read', sel }), 'codex|editor-fixture|thread-fixture');
  assert.deepEqual(calls.slice(1), [
    ['owner', 'thread-fixture'], ['attach', 'editor-fixture', 'thread-fixture', scope], ['dispatch', 'codex|editor-fixture|thread-fixture'],
  ]);
  await assert.rejects(session.handleSelected({ t: 'stop', sel: session.selectionKey(), codexTurnId: 'old-turn' }), /不再由 Codex 后台控制/);
});

test('backend fast refresh preserves the terminal subscription route', async () => {
  const session = makeView('codex', 'backend', 'backend');
  session.mode = 'terminal';
  session.terminalId = 'terminal-fixture';
  session.terminalSubscription = 'subscriber-fixture';
  session.selectTerminal = (...args) => args;
  const route = resolveRoute(session, 'refresh');
  assert.equal(route.fast(session), true);
  assert.deepEqual(await route.fastRun(session, { t: 'refresh' }), ['terminal-fixture', 'subscriber-fixture']);
});

test('Codex merges local App Server rows with live desktop and remote rows without opening the recent menu on a healthy read', async () => {
  const code = readFileSync(new URL('../../server/drivers/codex/ui/index.mjs', import.meta.url), 'utf8');
  const start = code.indexOf('  async listAgents(silent'), end = code.indexOf('\n  },', start);
  const backendRows = code.slice(code.indexOf('function backendAgentRows('), code.indexOf('async function backendSkills('));
  const local = { id: 'listed-local', workspace: scope, title: 'editor cache copy' };
  const remote = { id: 'remote-id', workspace: '/remote/project', title: 'remote only', host: 'ssh' };
  const input = [local, remote];
  const calls = [], page = { title: 'window', pageId: 'editor-fixture', chatWs: 'fixture' };
  let directoryReady = true;
  const rowId = value => value.split(':').at(-1);
  const methods = vm.runInNewContext(backendRows + '({' + code.slice(start, end + '\n  },'.length) + '})', {
    ConversationRef, codexWindows: async () => [page], CODEX_CDP_URL: 'fixture', CODEX_BACKEND: 'backend', pathKey: String,
    codexBackend: { refreshDirectory: async () => { if (!directoryReady) throw Error('offline'); },
      owns: () => false, hasWriter: () => false, phoneControl: () => false,
      records: new Map([[local.id, { id: local.id, cwd: scope, title: 'App Server', updatedAt: 1 }]]),
      threads: new Map(), archivedThreads: new Set() },
    helpersCall: x => x, nativeWindowAt: () => null,
    path, readLibrary: () => ({}),
    parseAgentRef: value => ({ id: rowId(value) }),
    localFilePath: x => x, workspaceLabel: ({ root }) => ({ name: root }),
  });
  const view = { ...makeView('codex', '', page.pageId), app: 'codex', windowId: page.pageId, threadId: local.id,
    codexPageId: page.pageId, sel: 2, selectionKey: () => 'codex|editor-fixture|listed-local',
    probeCodex: async () => ({ roots: [scope], thread: local.id, busy: true }),
    cdp: { async evaluate(expression) { calls.push(expression); return input; } },
    rememberCodexRoots() {}, async codexThreadRows() { calls.push('open recent menu'); return input; },
  };
  let result;
  const list = () => methods.listAgents.call(view, false, false, ({ list }) => { result = list.filter(row => !row.ui); });
  await list();
  assert.deepEqual(calls, ['codexChatRows(true)']);
  assert.deepEqual(Array.from(result, row => row.id), ['thread:editor-fixture:remote-id', 'thread:backend:listed-local']);
  assert.equal(result[1].running, true);
  assert.equal(result[1].current, true);
  directoryReady = false;
  await list();
  assert.equal(calls.at(-1), 'open recent menu');
  assert.deepEqual(Array.from(result, row => row.id), ['thread:editor-fixture:listed-local', 'thread:editor-fixture:remote-id']);
});

test('Fusion uses only App Server for Codex, and rejects old window bindings without changing their thread IDs', async () => {
  const project = fusionProject(scope), remote = fusionProject('/remote/project', 'fixture-ssh');
  const backend = fusionProviders.get('codex', 'backend');
  assert.equal(fusionProviders.get('codex', 'window'), null);
  for (const role of ['main', 'worker']) {
    assert.equal(fusionProviders.forProject('codex', project, role), backend);
    assert.throws(() => fusionProviders.forProject('codex', project, role, 'prior-window'), /已停用窗口传输/);
    assert.throws(() => fusionProviders.forProject('codex', remote, role), /目标机器的 Remote Agent/);
  }
  const old = { id: 'old-main', role: 'main', app: 'codex', windowId: 'prior-window', reuseWindow: true,
    threadId: 'original-thread', project };
  const oldRemote = { ...old, id: 'old-remote', threadId: 'remote-thread', project: remote, host: remote.host };
  const memory = new FusionState({ store: { load: () => ({
    [device]: { current: 'old-run', runs: [{ id: 'old-run', project, main: { app: 'codex', windowId: 'prior-window' },
      bindings: [structuredClone(old), structuredClone(oldRemote)] }] },
  }) } });
  memory.initialize();
  const run = memory.find('old-run');
  assert.equal(run.main.windowId, 'prior-window');
  assert.equal(run.bindings[0].windowId, 'prior-window');
  assert.equal(run.bindings[0].threadId, old.threadId);
  assert.equal(run.bindings[0].reuseWindow, true);
  assert.equal(run.bindings[1].windowId, 'prior-window');
  assert.equal(run.bindings[1].reuseWindow, true);

  const reads = [];
  let nativeCwd = scope;
  const provider = { ...backgroundCodex, async open(binding) {
    reads.push(binding.threadId);
    return { app: 'codex', backend: 'backend', page: { id: 'backend' },
      native: { app: 'codex', cwd: nativeCwd, threadId: binding.threadId } };
  } };
  const providers = createFusionProviderRegistry({ codex: { definition: agentDefinitions.codex, fusion: { backend: provider } } });
  const agent = new FusionAgent({ providers });
  const canonical = { ...old, windowId: 'backend' };
  await assert.rejects(agent.openBinding(run, old), /已停用窗口传输/);
  assert.equal((await agent.openBinding(run, canonical)).native.threadId, old.threadId);
  await assert.rejects(agent.openBinding(run, oldRemote), /目标机器的 Remote Agent/);
  assert.deepEqual(reads, [old.threadId]);
  nativeCwd = path.join(scope, 'different-project');
  await assert.rejects(agent.openBinding(run, canonical), /原生会话身份或项目.*不一致/);
});

test('selecting a remote Codex Fusion project is rejected before a workbench is saved', () => {
  fusionState.initialize();
  const host = 'fixture-ssh', root = '/remote/project';
  const folder = path.join(appUserDir('code'), 'workspaceStorage', 'remote-fusion-fixture');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'workspace.json'), JSON.stringify({ folder: `vscode-remote://ssh-remote+${host}${root}` }));
  const owner = { deviceId: device, emit: () => assert.fail('remote workbench was created') };
  assert.throws(() => FUSION_OWNER.fusionCreate.call(owner, {
    computer: computerId(), requestId: 'remote-fusion-fixture', project: { root, host }, main: { app: 'codex' },
  }), /目标机器的 Remote Agent/);
  assert.equal(savedFusion(device).runs.length, 0);
});
