import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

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
    assert.equal('cdp' in session, false);
    session.withFocus = () => assert.fail(app + ' requested focus');
    session.dispatch = (message) => dispatchAgentControl(session, message, { run: () => message.sel });
    for (const t of ['usage', 'changeAction'])
      assert.equal(await session.handleSelected({ t, sel: binding.key }), binding.key, app);
  }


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

test('Fusion PWA exposes observation routes with no orchestration mutations', async () => {
  const { resolveRoute } = await import('../../server/routes.mjs');
  const owner = { ...FUSION_OWNER, mode: 'chat', app: 'fusion', deviceId: device };
  for (const name of ['fusionWorkspace', 'fusionRead']) assert.equal(typeof resolveRoute(owner, name)?.fastRun, 'function');
  for (const name of ['fusionCreate', 'fusionProject', 'fusionPrepare', 'fusionConfigure', 'fusionConfirm', 'fusionInput',
    'fusionStop', 'fusionResume', 'fusionNative', 'fusionContent', 'fusionQuota']) assert.equal(resolveRoute(owner, name), undefined);
  const { manageOverviewSession } = await import('../../server/overview-actions.mjs');
  await assert.rejects(manageOverviewSession(device, { win: 'fusion', computer: computerId(), action: 'remove' }), /只读/);
  assert.equal(savedFusion(device).runs.length, 0);
});

test('Remote SSH editor history is ignored without hiding local projects', async () => {
  const { workspaces, windowRoots } = await import('../../lib/files.mjs');
  const root = path.join(scope, 'local-stage4');
  const storage = path.join(appUserDir('code'), 'workspaceStorage');
  mkdirSync(root, { recursive: true });
  mkdirSync(path.join(storage, 'stage4-local'), { recursive: true });
  writeFileSync(path.join(storage, 'stage4-local', 'workspace.json'), JSON.stringify({ folder: pathToFileURL(root).href }));
  mkdirSync(path.join(storage, 'stage4-remote'), { recursive: true });
  writeFileSync(path.join(storage, 'stage4-remote', 'workspace.json'), JSON.stringify({
    folder: 'vscode-remote://ssh-remote+fixture/remote/project',
  }));
  assert(workspaces().some(row => row.root === root));
  assert(workspaces().every(row => !row.host && row.root !== '/remote/project'));
  assert.deepEqual(windowRoots('local-stage4 [SSH: fixture-ssh] - Visual Studio Code', 'code', root), []);
});

test('showDocs uses the historical workspace storage key after Grok Build is renamed', async t => {
  const { titleFolder, windowRoots } = await import('../../lib/files.mjs');
  const roots = {};
  function remember(storage, name, folder) {
    const id = path.join(appUserDir(storage), 'workspaceStorage', name);
    mkdirSync(id, { recursive: true });
    writeFileSync(path.join(id, 'workspace.json'), JSON.stringify({ folder }));
  }
  for (const [app, key] of [['cursor', 'cursor'], ['codex', 'code'], ['devin', 'devin']]) {
    const root = roots[app] = path.join(scope, 'docs-' + key);
    mkdirSync(root);
    remember(key, 'docs-local', pathToFileURL(root).href);
  }
  remember('cursor', 'docs-shared', pathToFileURL(roots.codex).href);
  remember('cursor', 'docs-remote', 'vscode-remote://ssh-remote+fixture/docs-remote');
  assert.equal(agentDefinitions.cursor.ui.editorBin, 'grok-build');
  assert.equal(agentDefinitions.cursor.platform.workspaceStorage, 'cursor');
  for (const [app, transport, window] of backendViews) {
    const view = makeView(app, transport, window);
    const frames = [];
    t.mock.method(view, 'emit', row => frames.push(row));
    const current = t.mock.method(view, 'currentRoots', async () => []);
    await view.showDocs('docs-fallback');
    const fallback = frames.at(-1);
    assert.equal(fallback.requestId, 'docs-fallback');
    const candidates = fallback.projects.map(row => row.path);
    assert(candidates.includes(roots[app] || roots.cursor), app);
    const allowed = app === 'devin' ? [roots.devin] : app === 'codex' ? [roots.codex] : [roots.cursor, roots.codex];
    for (const root of Object.values(roots)) assert.equal(candidates.includes(root), allowed.includes(root), app);
    assert(!candidates.some(root => root.includes('docs-remote')));
    current.mock.mockImplementation(async () => [{ root: roots.devin }]);
    await view.showDocs('docs-bound');
    assert.equal(frames.at(-1).root, roots.devin, app);
  }
  for (const label of ['Grok Build', 'Cursor']) {
    const title = 'example.js - docs-cursor - ' + label;
    assert.equal(titleFolder(title, 'cursor').name, 'docs-cursor');
    assert.deepEqual(windowRoots(title, 'cursor').map(row => row.root), [roots.cursor]);
  }
});

test('PWA Codex selects the backend queue without consulting a desktop renderer', async () => {
  const view = makeView('codex', 'backend', 'backend');
  Object.defineProperty(view, 'adapter', { value: { ...codexAdapter, backendOwner: () => assert.fail('unexpected window owner probe') } });
  view.attach = () => assert.fail('unexpected desktop attach');
  view.withFocus = () => assert.fail('unexpected focus');
  view.dispatch = message => message.sel;
  assert.equal(await view.handleSelected({ t: 'queue', action: 'read', sel: view.selectionKey() }), view.selectionKey());
});
