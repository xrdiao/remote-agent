import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const home = homedir(), candidate = process.env.CANDIDATE;
assert(home.startsWith(import.meta.dirname + '/.test-'));
const url = file => pathToFileURL(path.join(candidate, file)).href;
const load = file => import(url(file));
const projectA = path.join(home, 'a'), projectB = path.join(home, 'b');
await Promise.all([mkdir(projectA), mkdir(projectB)]);
const threadA = randomUUID(), threadB = randomUUID();
const ref = (projectPath, threadId) => ({ app: 'claude', transportId: 'claude:agent-sdk', deviceId: 'fixture',
  projectPath, threadId });
const a = ref(projectA, threadA), b = ref(projectB, threadB);
const row = (ref, customTitle) => ({ sessionId: ref.threadId, cwd: ref.projectPath, customTitle, fileSize: 20,
  lastModified: 10 });
const { ClaudeState, claudeCode } = await load('server/drivers/claude/state.mjs');

test('a hanging model probe in A does not block B; A still checks its writer after closing the probe', { timeout: 3000 }, async () => {
  const metadata = Promise.withResolvers(), started = Promise.withResolvers();
  const observed = [], submitted = [];
  let closed = false;
  const sdk = {
    getSessionInfo: async id => row(id === a.threadId ? a : b, 'session'),
    getSessionMessages: async () => [],
    query({ options }) {
      if (options.persistSession === false) {
        started.resolve();
        return { initializationResult: () => metadata.promise, close() { closed = true; } };
      }
      submitted.push(options);
      return Object.assign((async function* () {})(), { close() {} });
    },
  };
  const state = new ClaudeState({
    loadSdk: async () => ({ sdk }), executable: async () => ({ pathToClaudeCodeExecutable: '/fixture/protected' }),
    receipts: { read: async () => null },
    readAgents: async (_launcher, cwd) => {
      observed.push(cwd);
      if (cwd === projectA) assert(closed);
      return { state: 'ready', rows: [{ sessionId: threadA, cwd: projectA, kind: 'interactive' }] };
    },
  });
  const send = ref => state.start(ref, { messageId: randomUUID(), prompt: 'fixture' });
  const probe = state.metadata(projectA);
  try {
    await started.promise;
    await send(b);
    assert.equal(closed, false);
    assert.deepEqual(observed, [projectB]);
    assert.equal(submitted[0].resume, threadB);
    const refused = assert.rejects(send(a), { code: 'session_busy_or_waiting' });
    await setImmediate();
    assert.deepEqual(observed, [projectB]);
    metadata.resolve({ models: [], commands: [] });
    await Promise.all([probe, refused]);
    assert.deepEqual(observed, [projectB, projectA]);
    assert.equal(submitted.length, 1);
  } finally {
    metadata.resolve({ models: [], commands: [] });
    await probe;
    state.close();
  }
});

// Stub authentication for this in-process request; no listener or credentials are used.
const apiUrl = url('server/http/api.mjs');
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (url !== apiUrl) return result;
  const source = String(result.source);
  const original = 'return authenticateRequest(req);';
  assert.equal(source.split(original).length, 2);
  return { ...result, source: source.replace(original, "return { id: 'fixture' };") };
} });
const { handleApi } = await import(apiUrl);
const { codexBackend } = await load('server/drivers/codex/app-server/state.mjs');
const { catalogSession, noteSessionMutation, refreshClaudeOverview, settleClaudeOverview } = await load('server/drivers/claude/overview.mjs');
const { readLibrary, publishSessionChange } = await load('lib/session-library.mjs');

test('shared overview returns while Claude catalog is held; exact lookup skips held history scans', { timeout: 3000 }, async () => {
  const catalog = Promise.withResolvers(), history = Promise.withResolvers();
  const scan = Promise.withResolvers();
  const external = ref(path.dirname(home), randomUUID());
  claudeCode.catalog = () => catalog.promise;
  claudeCode.history = binding => {
    assert.equal(binding.threadId, threadA);
    scan.resolve();
    return history.promise;
  };
  codexBackend.refreshDirectory = async () => {};
  let status;
  try {
    await handleApi({ method: 'GET', url: '/api/overview', headers: {}, socket: {} },
      { writeHead(code) { status = code; }, end() {} }, '/api/overview');
    assert.equal(status, 200);
    const detail = settleClaudeOverview(threadA);
    catalog.resolve([row(a, 'A'), row(external, 'outside the PWA project scope')]);
    await scan.promise;
    await detail;
    assert.equal(catalogSession(threadA).title, 'A');
    assert.equal(catalogSession(external.threadId), undefined);
    await settleClaudeOverview(threadA);
  } finally {
    catalog.resolve([]);
    history.resolve([]);
    await refreshClaudeOverview();
  }
});

test('same-millisecond mutations prevent stale catalog rows reviving archived sessions or old titles', { timeout: 3000 }, async t => {
  t.mock.method(Date, 'now', () => 10000);
  const outdated = Promise.withResolvers(), started = Promise.withResolvers();
  claudeCode.catalog = () => { started.resolve(); return outdated.promise; };
  claudeCode.history = async () => [];
  // Invalidate a cached read before starting the controlled, stale SDK request.
  noteSessionMutation(threadA);
  const read = refreshClaudeOverview();
  try {
    await started.promise;
    publishSessionChange('claude', threadA, { action: 'rename', title: 'new' });
    noteSessionMutation(threadA);
    publishSessionChange('claude', threadB, { action: 'archive' });
    noteSessionMutation(threadB);
    outdated.resolve([row(a, 'old'), row(b, 'B')]);
    await read;
    assert.equal(catalogSession(threadA), undefined);
    assert.equal(catalogSession(threadB), undefined);
    assert.equal(readLibrary().claude[threadA].title, 'new');
    assert.equal(readLibrary().claude[threadB].archived, true);
    claudeCode.catalog = async () => [row(a, 'new'), row(b, 'B')];
    await refreshClaudeOverview();
    assert.equal(catalogSession(threadA).title, 'new');
    assert.equal(readLibrary().claude[threadB].archived, false);
  } finally { outdated.resolve([]); }
});

test('the original PWA toolbar exposes Claude permission selection and keeps other apps as before', async () => {
  const source = await readFile(path.join(candidate, 'app/js/history.js'), 'utf8');
  const visibility = source.match(/^\s*\$\('pickPerm'\)\.hidden = .*;$/m)?.[0];
  const click = source.match(/^\$\('pickPerm'\)\.onclick = .*;$/m)?.[0];
  assert(visibility && click);
  const { agentDefinitions, publicAgentCatalog } = await load('server/agents/definitions.mjs');
  assert.equal(agentDefinitions.claude.ui.capabilities.usage, true);
  for (const currentApp of ['claude', 'opencode', 'codex', 'cursor', 'devin', 'agy']) {
    const button = {}, kinds = [];
    runInNewContext(visibility + '\n' + click, {
      $: () => button, currentApp, agentFlag: (app, group, key) => publicAgentCatalog.find(entry => entry.app === app)?.[group]?.[key] === true,
      chat: { permission: '原生默认', permissionMenu: currentApp === 'agy' }, requestMenu: kind => kinds.push(kind),
    });
    assert.equal(button.hidden, !['claude','agy'].includes(currentApp));
    if (!button.hidden) {
      button.onclick();
      assert.deepEqual(kinds, ['permission']);
    }
  }
});

test('persisted v562 empty mode follows native settings while new and model-only choices stay manual', async () => {
  const { readState, saveState } = await load('lib/auth.mjs');
  const { createClaudeSettings, NATIVE_MODE } = await load('server/drivers/claude/settings.mjs');
  const native = randomUUID(), manual = randomUUID(), modelOnly = randomUUID(), fresh = randomUUID(), inherited = randomUUID();
  saveState({ claudeSelections: {
    [native]: { model: 'opus', mode: '' },
    [manual]: { model: 'opus', mode: 'default' },
  } });
  const selections = createClaudeSettings();
  assert.deepEqual(selections.get(native), { model: 'opus', mode: NATIVE_MODE });
  selections.set(modelOnly, { model: 'sonnet' });
  selections.inherit(native, inherited);
  assert.equal(readState().claudeSelections[modelOnly].mode, 'default');
  assert.equal(readState().claudeSelections[native].mode, NATIVE_MODE);
  assert.equal(readState().claudeSelections[inherited].mode, NATIVE_MODE);
  const reloaded = createClaudeSettings(), submitted = [];
  const state = new ClaudeState({
    executable: async () => ({ pathToClaudeCodeExecutable: '/fixture/protected' }),
    receipts: { read: async () => null },
    loadSdk: async () => ({ sdk: {
      getSessionInfo: async () => undefined,
      query({ options }) {
        submitted.push(options);
        return Object.assign((async function* () {})(), { close() {} });
      },
    } }),
  });
  for (const id of [native, manual, modelOnly, fresh, inherited]) {
    await state.start(ref(projectA, id), { ...reloaded.get(id), created: true, messageId: randomUUID(), prompt: 'fixture' });
  }
  assert.deepEqual(submitted.map(options => options.permissionMode), [undefined, 'default', 'default', 'default', undefined]);
  assert(submitted.every(options => typeof options.canUseTool === 'function'));
  state.close();
});
