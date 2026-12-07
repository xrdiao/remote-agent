import { internalMcpPacket } from './fixtures/internal-mcp.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { AgyDesktopRuntime, agyDesktop, createAgyDesktopDriver, desktopBinding, DESKTOP } from '../../server/drivers/agy/desktop/runtime.mjs';
import { agyDesktopExecutable } from '../../server/drivers/agy/desktop/launcher.mjs';
import { addDevice } from '../../lib/auth.mjs';
import { runTool } from '../../server/integrations/ra-mcp/tools.mjs';
import { dispatchCompact } from '../../server/integrations/ra-mcp/compact.mjs';
import { checkArgs, definitions } from '../../server/integrations/ra-mcp/schemas.mjs';
import { fusionProject, fusionState, newFusionRun } from '../../server/fusion/state.mjs';
import { agyDesktopOperations } from '../../server/drivers/agy/desktop/task.mjs';
import { agentDefinitions, taskSessionKey, taskSendModes } from '../../server/agents/definitions.mjs';
import { createAgyTaskAdapter } from '../../server/drivers/agy/task.mjs';
import { startTask, approveTask, cancelTask, createTask } from '../../server/integrations/ra-mcp/tasks.mjs';
import { createNativeTaskRoutes } from '../../server/integrations/ra-mcp/native-apps.mjs';
import { overviewSnapshot } from '../../server/overview.mjs';
import { agy, AGY_TRANSPORT } from '../../server/drivers/agy/state.mjs';
import { fusionSessionKey } from '../../lib/session-library.mjs';
import { catalogSessions } from '../../server/project-windows.mjs';
import { favoriteSession, rememberSessionStatuses, storedSessionStatus } from '../../lib/session-library.mjs';
import { AGENT_REGISTRY } from '../../server/agents/registry.mjs';
import { agyOverview } from '../../server/drivers/agy/overview.mjs';
import { pathToFileURL } from 'node:url';
import { agyHub } from './fixtures/agy-hub.mjs';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
const root = await fs.mkdtemp(path.join(home, 'desktop-project-'));
const other = await fs.mkdtemp(path.join(home, 'other-project-'));
const id = '3d2ba22b-1234-4432-9649-2545a592a777';
const device = { id: 'desktop-fixture-device' };
const auth = { scope: 'ra:control', allowSession: row => row.workspace === root };
const definition = agentDefinitions.agy;
const binding = desktopBinding(device.id, root, id);

function fixture({ project = root, nativeId = id, executable = async () => ({ file: '/synthetic/antigravity', protected: false }) } = {}) {
  const uri = pathToFileURL(project).href;
  const state = { commands: [], current: '', turns: [], busy: false, waiting: false, opened: true, projects: [uri],
    commitReady: true, transcriptReady: true, permissionMode: 'Default' };
  const client = new EventEmitter();
  client.info = { generation: 'desktop-generation', version: { userAgent: 'fixture Antigravity/2.38.0', protocolVersion: '1.3' } };
  client.close = () => client.emit('disconnect');
  client.request = async (name, args) => {
    if (name === 'Target.getTargets') return { targetInfos: [{ type: 'page', targetId: 'fixture', url: 'https://localhost:5005/chat' }] };
    if (name === 'Target.attachToTarget') return { sessionId: 'renderer' };
    if (name === 'Input.insertText') state.draft = args.text;
    return {};
  };
  const evaluate = async (_client, _session, action, input) => {
    state.commands.push(action);
    const rows = state.current && !state.archived ? [{ id: nativeId, uri, title: 'Synthetic fixture' }] : [];
    switch (action) {
      case 'catalog': return { renderer: true, login: state.login, current: state.current, busy: state.busy, waiting: state.waiting,
        hasDraft: Boolean(state.draft), projects: state.projects.map(uri => ({ uri })), rows };
      case 'focus': return { ok: !state.draft && !state.busy && !state.waiting && input.uri === uri };
      case 'commitStatus': return { ok: state.commitReady && state.draft === input.text, reason: 'agy_desktop_send_disabled' };
      case 'commit':
        state.current = nativeId;
        state.turns.push({ role: 'user', text: state.draft });
        state.draft = '';
        state.busy = true;
        if (state.permission) state.waiting = true;
        if (state.timeoutAfterClick) throw Object.assign(Error('socket timeout'), { code: 'agy_desktop_cdp_timeout', outcomeUnknown: true });
        return { ok: true };
      case 'materialized': return !input.previous.includes(nativeId) && { id: nativeId };
      case 'observe': return { turns: state.transcriptReady ? state.turns.slice() : [], busy: state.busy, waiting: state.waiting, permission: state.permission };
      case 'stop': state.busy = state.waiting = false; return { ok: true };
      case 'approvalSelect': return { ok: state.permission?.signature === input.signature };
      case 'approve':
        if (state.permission?.signature !== input.signature) return { ok: false };
        state.waiting = false; state.permission = undefined; return { ok: true };
      case 'settings': return { model: 'Native model label', permission: state.permissionMode };
      case 'permissionMenu': return { ok: true };
      case 'permissionSelect': state.permissionMode = input.value === 'default' ? 'Default' : 'Request Review'; return { ok: true };
      case 'archive': state.archived = true; return { ok: true };
      default: throw Error('Unexpected fixture action: ' + action);
    }
  };
  const runtime = new AgyDesktopRuntime({
    executable,
    connect: async (_socket, selected) => {
      state.executable = selected;
      if (!state.opened) throw Object.assign(Error('closed'), { code: 'agy_desktop_window_not_open' });
      return client;
    },
    evaluate, receiptMs: 400, wait: () => new Promise(resolve => setTimeout(resolve, 5)),
  });
  const driver = createAgyDesktopDriver(runtime);
  const desktop = agyDesktopOperations(definition, driver, runtime, row => row.workspace === project);
  const acp = { runtime: { probe: async () => ({ available: false }) },
    session: { listSessions: async () => [{ cwd: project, sessionId: id, title: 'ACP fixture' }] },
    events: { subscribe: () => () => {} } };
  const task = createAgyTaskAdapter(definition, { driver: acp, desktop, runtime: { active: new Map() },
    allowWorkspace: row => row.workspace === project });
  return { runtime, driver, state, desktop, task };
}
const send = (driver, target = binding, requestId = 'turn-1', options = {}) =>
  driver.submission.send(target, { mode: 'start', native: { requestId, text: 'synthetic prompt', ...options } });

test('desktop missing window, login and unbound project have explicit capabilities', async () => {
  const { runtime, state } = fixture();
  state.opened = false;
  assert.deepEqual(await runtime.probe(root), { available: false, protected: false, reason: 'agy_desktop_window_not_open' });
  state.opened = true; state.login = true;
  assert.equal((await runtime.probe(root)).reason, 'agy_desktop_authentication_required');
  state.login = false; state.projects = [];
  assert.equal((await runtime.probe(root)).reason, 'agy_desktop_project_not_bound');
  runtime.close();
});

test('desktop directory merges both transports and isolates same native IDs and project binding', async () => {
  const { runtime, state, task } = fixture();
  state.current = id;
  try {
    const rows = (await task.listSessions({ device, auth })).sessions;
    assert.deepEqual(rows.map(x => x.transportId), ['agy:acp', DESKTOP]);
    assert(rows.every(row => row.projectPath === root && row.threadId === id));
    assert.notEqual(taskSessionKey('agy', rows[0]), taskSessionKey('agy', rows[1]));
    assert.deepEqual(taskSendModes('agy', 'desktop', true), ['idle']);
    assert.throws(() => task.validateTask({ window_id: 'desktop', when: 'queue' }), { code: 'native_operation_unsupported' });
    await assert.rejects(task.verifyBinding({ ...binding, projectPath: other }, {}, { device, auth }),
      { code: 'native_project_context_mismatch' });
  } finally { runtime.close(); }
});

test('desktop ledger binds the first accepted session before settlement and does not create it twice', async () => {
  const { runtime, state, task } = fixture();
  const routes = createNativeTaskRoutes(() => ({ agy: { definition, task } }));
  const draft = createTask(device, { app: 'agy', project_path: root, window_id: 'desktop', prompt: 'synthetic prompt' });
  try {
    const result = await startTask(device, draft.task_id, (row, onApprovalInitialization, _, beforeSubmit, __, onMaterialized) =>
      routes.sendNativeMessage(device, { app: row.app, project_path: row.project, window_id: row.window_id, thread_id: row.thread_id,
        message: row.prompt, operation_id: row.task_id }, { ...auth, taskId: row.task_id, onApprovalInitialization, beforeSubmit, onMaterialized }),
    () => assert.fail('Desktop session must be materialized by its first send'));
    assert.equal(result.thread_id, id);
    assert.equal(result.window_id, 'desktop');
    assert.equal(result.approval_initialization.state, 'native_default');
    const turn = runtime.active;
    state.turns.push({ role: 'assistant', text: 'candidate reply' });
    state.busy = false;
    await runtime.run(() => runtime.observe(turn));
    assert.equal(turn.state, 'completed');
    assert.equal(turn.output, 'candidate reply');
    assert.equal(state.commands.filter(x => x === 'commit').length, 1);
  } finally { runtime.close(); }
});

test('desktop continuation uses one writer and exact approval and cancel receipts', async () => {
  const { runtime, driver, state } = fixture();
  state.current = id;
  state.turns = [{ role: 'user', text: 'older conversation' }, { role: 'assistant', text: 'older reply' }];
  try {
    assert.equal((await driver.settings.readSettings(binding,'model')).readOnly, true);
    assert.equal((await driver.settings.updateSettings(binding,'permission','request_review')).value, 'request_review');
    const { nativeResult: turn } = await send(driver);
    await assert.rejects(send(driver, binding, 'second-writer'), { code: 'native_window_busy_waiting_or_draft' });
    assert.equal((await send(driver)).nativeResult, turn);
    state.waiting = true;
    state.permission = { signature: 'native control fingerprint', command: 'sleep 1' };
    await runtime.run(() => runtime.observe(turn));
    assert.equal(turn.state, 'waiting');
    const [request] = turn.pending.values();
    await assert.rejects(driver.control.approve(binding, { turn, requestId: 'some-other-request', decision: 'once' }),
      { code: 'native_approval_not_current' });
    assert.equal(await driver.control.approve(binding, { turn, requestId: request.id, decision: 'once' }), true);
    assert.equal(turn.state, 'running');
    await driver.control.cancel(binding, { turn });
    assert.equal(turn.state, 'cancelled');
    assert.equal(state.commands.filter(action => action === 'commit').length, 1);
    assert.equal(state.commands.filter(action => action === 'approve').length, 1);
    assert.equal(state.commands.filter(action => action === 'stop').length, 1);
  } finally { runtime.close(); }
});

test('desktop keeps a user draft and reconciles a lost click response without re-sending', async () => {
  const { runtime, driver, state } = fixture();
  state.current = id;
  try {
    state.draft = 'user draft';
    await assert.rejects(send(driver), { code: 'native_window_busy_waiting_or_draft' });
    assert.equal(state.draft, 'user draft');
    assert(!state.commands.includes('commit'));
    state.draft = '';
    state.timeoutAfterClick = true;
    const { nativeResult: turn } = await send(driver);
    assert.equal(turn, runtime.active);
    assert.equal((await send(driver)).nativeResult, turn);
    assert.equal((await driver.submission.readReceipt(turn)).outcome, 'submitted');
    assert.equal(state.commands.filter(action => action === 'commit').length, 1);
  } finally { runtime.close(); }
});

test('Antigravity keeps overview, Fusion exclusion and library state separate for identical native IDs', async () => {
  const { runtime, state } = fixture();
  state.current = id;
  const oldDirectory = agyDesktop.directory, oldList = agy.list;
  agyDesktop.directory = directory => runtime.directory(directory);
  agy.list = async () => [{ cwd: root, sessionId: id, title: 'ACP fixture', updatedAt: 1 }];
  try {
    await agyOverview.refresh();
    const snapshot = () => overviewSnapshot(device.id, undefined, undefined, { headless: true });
    const rows = snapshot().sessions.filter(row => row.app === 'agy' && row.threadId === id);
    assert.deepEqual(rows.map(row => [row.transport, row.windowId, row.workspace]), [
      [AGY_TRANSPORT, root, root], [DESKTOP, 'desktop', root],
    ]);
    const selected = overviewSnapshot(device.id, { win: 'agy', windowId: 'desktop', threadId: id });
    assert.deepEqual(selected.sessions.map(row => row.transport), [DESKTOP]);
    assert.notEqual(catalogSessions('agy', [{ id }], root)[0].libraryKey, catalogSessions('agy', [{ id }], 'desktop')[0].libraryKey);
    favoriteSession('agy', id, true, 'desktop');
    assert.deepEqual(snapshot().sessions.filter(row => row.threadId === id && row.favorite).map(row => row.transport), [DESKTOP]);
    rememberSessionStatuses([{ ...rows[0], statusTransport: AGY_TRANSPORT, statusKnown: true, waiting: 'approval' }]);
    assert.equal(storedSessionStatus('agy', id, '', AGY_TRANSPORT).waiting, 'approval');
    assert.equal(storedSessionStatus('agy', id, '', DESKTOP).waiting, '');
    const key = fusionSessionKey('agy', id, 'agy');
    assert.equal(key, fusionSessionKey('agy', id, root));
    assert.equal(key, fusionSessionKey('agy', id, ''));
    assert.notEqual(key, fusionSessionKey('agy', id, 'desktop'));
    const api = { sessions: [], windows: [] };
    agyOverview.collect({ api, selectionMatches: () => true, headless: true,
      excluded: { sessions: new Set(), mainSessions: new Set([key]) } });
    assert.deepEqual(api.sessions.map(row => row.transport), [DESKTOP]);
  } finally {
    agy.list = oldList;
    agyDesktop.directory = oldDirectory;
    runtime.close();
  }
});

test('MCP ledger preserves WAITING, confirms the exact permission and cancels the same desktop turn', async () => {
  const { runtime, state, task } = fixture();
  state.current = id;
  state.permission = { signature: 'exact prompt', command: 'sleep 1' };
  const routes = createNativeTaskRoutes(() => ({ agy: { definition, task } }));
  const draft = createTask(device, { app: 'agy', project_path: root, window_id: 'desktop', thread_id: id, prompt: 'synthetic prompt' });
  try {
    const started = await startTask(device, draft.task_id, (row, onApprovalInitialization, _, beforeSubmit) =>
      routes.sendNativeMessage(device, { app: row.app, project_path: row.project, window_id: row.window_id, thread_id: row.thread_id,
        message: row.prompt, operation_id: row.task_id }, { ...auth, taskId: row.task_id, onApprovalInitialization, beforeSubmit }));
    assert.equal(started.state, 'WAITING');
    const options = { kind: 'permission', request_id: started.pending.id, decision: 'once', operationId: 'desktop-approve' };
    const approved = await approveTask(device, draft.task_id, options, (row, args) =>
      routes.prepareNativeTaskApproval(device, row, args, auth));
    assert.equal(approved.approval_response.state, 'CONFIRMED');
    assert.equal(approved.state, 'RUNNING');
    const cancelled = await cancelTask(device, draft.task_id,
      (row, opts) => routes.cancelNativeTask(device, row, { ...opts, auth }), 'desktop-cancel');
    assert(['RUNNING','CANCELLED'].includes(cancelled.state), JSON.stringify(cancelled));
    assert.equal(runtime.find(binding, draft.task_id).state, 'cancelled');
  } finally { runtime.close(); }
});

test('PWA opens a desktop overview entry by exact ID and submits through the shared driver', async () => {
  const { runtime, state } = fixture();
  state.current = id;
  const patched = ['open', 'probe', 'directory', 'ensure', 'history', 'submit', 'waitFor'];
  const previous = new Map(patched.map(name => [name, agyDesktop[name]]));
  for (const name of patched) agyDesktop[name] = runtime[name].bind(runtime);
  const messages = [];
  const view = { deviceId: device.id, sel: 0,
    replaceBinding(values) { Object.assign(this, values); this.sel++; },
    selectionKey() { return [this.app || '',this.windowId || '',this.threadId || ''].join('|'); },
    emit(message) { messages.push(message); },
    setMode() {},
  };
  const { adapter, native } = AGENT_REGISTRY.agy.ui;
  try {
    await adapter.attach.call(view, { windowId: 'desktop', threadId: id });
    assert.equal(view.nativeProject, root);
    assert.equal(view.nativeTransport, DESKTOP);
    assert.equal(view.threadId, id);
    await native[DESKTOP].routes.send.call(view, { sel: view.selectionKey(), requestId: 'pwa-desktop-request', text: 'synthetic prompt' });
    assert(messages.some(event => event.t === 'sent' && event.requestId === 'pwa-desktop-request'));
    assert.equal(runtime.active.binding.origin, 'pwa');
    assert.equal(state.commands.filter(action => action === 'commit').length, 1);
  } finally {
    for (const [name, method] of previous) agyDesktop[name] = method;
    runtime.close();
  }
});

async function publicDesktopFixture(t, protectedMode, nativeId = id) {
  const checkout = await fs.mkdtemp(path.join(home, 'desktop-checkout-'));
  const project = path.join(checkout, 'subproject');
  await fs.mkdir(path.join(checkout, '.git'));
  await fs.mkdir(project);
  const bin = await fs.mkdtemp(path.join(home, 'desktop-public-bin-'));
  const file = path.join(bin, 'antigravity');
  const cli = path.join(bin, 'agy');
  for (const script of [file, cli]) await fs.writeFile(script, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const env = { PATH: bin, ...(protectedMode && { RA_AGY_BIN: cli, RA_AGY_DESKTOP_BIN: file }) };
  const { runtime, state } = fixture({ project, nativeId, executable: () => agyDesktopExecutable({ home, env }) });
  const dependencies = ['executable', 'connect', 'evaluate', 'receiptMs', 'wait'];
  const saved = Object.fromEntries(dependencies.map(key => [key, agyDesktop[key]]));
  for (const key of dependencies) agyDesktop[key] = runtime[key];
  t.after(() => {
    agyDesktop.close();
    Object.assign(agyDesktop, saved);
  });
  const access = { device: addDevice('agy desktop MCP fixture').device, client: 'desktop-regression', scope: 'ra:read ra:control' };
  const call = async (side, action, params) => {
    const packet = await dispatchCompact(access, 'ra_' + side, { action, params });
    return { failed: packet.isError, result: JSON.parse(packet.content[0].text) };
  };
  await agyDesktop.open();
  assert.deepEqual(state.executable, { file, protected: protectedMode });
  return { checkout, project, state, call, access, owner: access.device.id };
}

for (const protectedMode of [false, true]) {
  const mode = protectedMode ? 'protected wrapper' : 'PATH launch';
  test(`public MCP settles the original desktop task with Git scope through ${mode}`, async t => {
    const { checkout, project, state, call, owner } = await publicDesktopFixture(t, protectedMode);
    const submit = await call('control', 'submit_task', { app: 'agy', window_id: 'desktop', project_path: project,
      session_policy: 'new', prompt: 'synthetic prompt', detail: true, client_request_id: 'desktop-public-finish' });
    assert.equal(submit.failed, false, JSON.stringify(submit.result));
    const task = submit.result.result;
    assert.equal(task.state, 'ACKNOWLEDGED');
    assert.equal(task.thread_id, id);
    assert.equal(task.project_scope, checkout);

    const turn = agyDesktop.find(desktopBinding(owner, project, id), submit.result.task_id);
    assert(turn);
    state.turns.push({ role: 'assistant', text: 'candidate reply' });
    state.busy = false;
    await agyDesktop.run(() => agyDesktop.observe(turn));
    assert.equal(turn.state, 'completed');

    const read = await call('read', 'get_task', { task_id: submit.result.task_id, detail: true });
    assert.equal(read.failed, false, JSON.stringify(read.result));
    assert.equal(read.result.state, 'COMPLETED', JSON.stringify(read.result));
    assert.equal(read.result.task_id, submit.result.task_id);
    assert.equal(read.result.thread_id, id);
    assert.equal(read.result.native_message_id, task.native_message_id);
    assert.equal(read.result.native_turn_id, task.native_turn_id);
    assert.match(JSON.stringify(read.result.output_preview), /candidate reply/);
    const native = await runTool({ id: owner }, 'ra:read', 'get_task', { task_id: submit.result.task_id });
    assert.equal(native.native_result_id, turn.resultId);
    assert.equal(native.output, 'candidate reply');
    assert.equal(state.commands.filter(action => action === 'commit').length, 1);
  });

  test(`public MCP archives only the matching desktop window and project through ${mode}`, async t => {
    const { project, state, call, owner } = await publicDesktopFixture(t, protectedMode);
    state.current = id;
    fusionState.initialize();
    const location = fusionProject(project);
    const main = { id: randomUUID(), app: 'agy', role: 'main', windowId: 'agy', threadId: randomUUID(), project: location };
    const child = { id: randomUUID(), app: 'agy', role: 'worker', windowId: 'agy', threadId: id, project: location };
    const run = fusionState.create({ ...newFusionRun(owner, location, main),
      main: { ...main, bindingId: main.id }, bindings: [main, child] });
    t.after(() => fusionState.commit(run, next => { next.removedAt = Date.now(); }));
    const args = { app: 'agy', window_id: 'desktop', thread_id: id, action: 'archive' };
    const missing = await call('control', 'manage_session', { ...args, client_request_id: 'desktop-no-project' });
    assert.equal(missing.result.error, 'invalid_project_path');
    const mismatch = await call('control', 'manage_session', { ...args, project_path: other, client_request_id: 'desktop-wrong-project' });
    assert.equal(mismatch.result.state, 'FAILED');
    assert.equal(mismatch.result.error, 'agy_desktop_project_not_bound');
    assert.equal(state.archived, undefined);

    const address = { ...args, project_path: project, client_request_id: 'desktop-public-archive' };
    const archived = await call('control', 'manage_session', address);
    assert.equal(archived.failed, false, JSON.stringify(archived.result));
    assert.equal(archived.result.state, 'SUCCEEDED');
    assert.deepEqual(archived.result.result, { archived: true, thread_id: id });
    const repeated = await call('control', 'manage_session', address);
    assert.equal(repeated.result.operation_id, archived.result.operation_id);
    assert.equal(state.commands.filter(action => action === 'archive').length, 1);
  });
}

test('MCP describe advertises the desktop project tuple and preserves existing session addresses', async () => {
  const access = { device, client: 'desktop-schema-regression', scope: 'ra:read ra:control' };
  const packet = await dispatchCompact(access, 'ra_read', { action: 'describe', params: { action: 'manage_session', detail: true } });
  const { inputSchema } = JSON.parse(packet.content[0].text);
  assert(inputSchema.oneOf.some(arm => arm.properties.app.enum.includes('agy')
    && arm.properties.window_id?.enum?.includes('desktop')
    && arm.required.includes('project_path') && arm.required.includes('window_id')));
  const manage = definitions.find(def => def.name === 'manage_session');
  const args = { thread_id: id, action: 'archive', operation_id: randomUUID() };
  checkArgs(manage, { ...args, app: 'agy', project_path: root });
  checkArgs(manage, { ...args, app: 'claude', project_path: root });
  checkArgs(manage, { ...args, app: 'agy', window_id: root, project_path: root });
  checkArgs(manage, { ...args, app: 'claude', window_id: 'claude', project_path: root });
  for (const [app, windowId] of [['codex', 'backend'], ['devin', 'backend'], ['cursor', 'backend'], ['opencode', 'opencode']]) {
    checkArgs(manage, { ...args, app, window_id: windowId });
    checkArgs(manage, { ...args, app, window_id: windowId, project_path: root });
  }
});

test('public desktop MCP and Hub verify a delayed direct submit on the original project and operation', async t => {
  const nativeId = randomUUID();
  const { project, state, access, owner, call } = await publicDesktopFixture(t, true, nativeId);
  const hub = await agyHub(t, access);
  const remote = async (side, action, params, computer) =>
    JSON.parse((side.startsWith('internal-') ? await internalMcpPacket(runTool, access, side, action, params)
      : await hub.call(side, action, params, computer)).content[0].text);
  const address = { app: 'agy', project_path: project, window_id: 'desktop', thread_id: nativeId };
  const capacity = async () => (await remote('internal-read', 'list_dispatch_capacity', { app: 'agy', detail: true })).capacity[0];
  const baseline = (await capacity()).in_use;
  state.current = nativeId;
  const agents = await remote('internal-read', 'list_agents', {});
  const agy = agents.agents.find(row => row.app === 'agy');
  assert.equal(agy.ready, true);
  assert.equal(agy.runtime_availability.state, 'ready');
  assert.equal(agy.can_create_task, true);
  const report = (await remote('read', 'list_app_capabilities', { app: 'agy', detail: true })).apps.agy;
  assert.equal(report.available, true);
  assert.equal(report.compatibility.transports.find(row => row.transport === DESKTOP).protected, true);
  const listed = await remote('read', 'list_sessions', { app: 'agy' });
  assert.equal(listed.sessions.find(row => row.thread_id === nativeId).transport, DESKTOP);
  const setting = await remote('read', 'read_session', { view: 'settings', ...address, kind: 'model' });
  assert.equal(setting.value, 'Native model label');
  const write = await remote('control', 'set_session_setting', { ...address, kind: 'model', value: 'Other', client_request_id: 'desktop-read-only' });
  assert.equal(write.error, 'native_operation_unsupported');
  assert.equal(report.compatibility.transports.find(row => row.transport === DESKTOP).limits.write_model.reason,
    'agy_desktop_model_write_unverified');
  const permission = await remote('control', 'set_session_setting', { ...address, kind: 'permission', value: 'request_review',
    client_request_id: 'desktop-permission-mode' });
  assert.equal(permission.result.value, 'request_review');
  assert.equal((await remote('read', 'read_session', { view: 'settings', ...address, kind: 'permission' })).value, 'request_review');
  const close = await remote('control', 'manage_session', { ...address, action: 'close', client_request_id: 'desktop-no-close' });
  assert.equal(close.error, 'native_operation_unsupported');
  const actions = await remote('read', 'read_session', { ...address, view: 'actions' });
  assert.deepEqual(actions.actions, ['archive']);
  const noQueue = await remote('read', 'read_session', { ...address, view: 'queue' });
  assert.equal(noQueue.error, 'native_operation_unsupported');
  const denied = await remote('control', 'send_message', { ...address, when: 'queue', message: 'synthetic prompt', client_request_id: 'desktop-no-queue' });
  assert.equal(denied.error, 'native_operation_unsupported');
  assert.equal(state.commands.filter(action => action === 'commit').length, 0);

  state.transcriptReady = false;
  state.timeoutAfterClick = true;
  const send = { ...address, message: 'synthetic prompt', client_request_id: 'hub-desktop-direct' };
  const first = await remote('control', 'send_message', send);
  assert.equal(first.state, 'UNKNOWN', JSON.stringify(first));
  assert.equal(first.result.project_path, project);
  assert.equal(first.result.transport, DESKTOP);
  const reference = { action: 'send_message', client_request_id: send.client_request_id };
  assert.equal((await remote('read', 'operation_status', reference, hub.computers[1])).state, 'UNKNOWN');
  const turn = agyDesktop.find(desktopBinding(owner, project, nativeId), first.operation_id);
  assert(turn);
  const beforeObservation = await remote('read', 'operation_status', reference);
  assert.equal(beforeObservation.state, 'UNKNOWN');
  assert.equal(beforeObservation.observed_receipt, undefined);
  state.transcriptReady = true;
  await agyDesktop.run(() => agyDesktop.observe(turn));
  for (const selector of [reference, { operation_id: first.operation_id }]) {
    const receipt = await remote('read', 'operation_status', selector);
    assert.equal(receipt.operation_id, first.operation_id, JSON.stringify(receipt));
    assert.equal(receipt.state, 'UNKNOWN', JSON.stringify(receipt));
    assert.deepEqual(receipt.result, beforeObservation.result);
    assert.equal(receipt.observed_receipt?.state, 'ACKNOWLEDGED', JSON.stringify(receipt));
    assert.equal(receipt.observed_receipt.result.thread_id, nativeId);
    assert.equal(receipt.observed_receipt.result.native_message_id, first.operation_id);
  }
  assert.equal((await capacity()).sources.find(source => source.source === 'agy-desktop-direct').holder_count, 1);
  const duplicate = await remote('control', 'send_message', send);
  assert.equal(duplicate.operation_id, first.operation_id, JSON.stringify(duplicate));
  assert.equal(state.commands.filter(action => action === 'commit').length, 1);
  assert.equal(hub.calls.slice(-1)[0].frame.type, 'receipt');
  assert.deepEqual((await call('read', 'read_session', address)).result.messages.map(row => row.text), ['synthetic prompt']);

  state.turns.push({ role: 'assistant', text: 'synthetic reply' });
  state.busy = false;
  await agyDesktop.run(() => agyDesktop.observe(turn));
  assert.equal(turn.state, 'completed');
  state.timeoutAfterClick = false;
  state.permission = { signature: 'public desktop approval', command: 'printf fixture' };
  const submitted = await remote('control', 'submit_task', { ...address, prompt: 'synthetic prompt', client_request_id: 'hub-desktop-task' });
  const taskId = submitted.task_id;
  assert(taskId && !submitted.error, JSON.stringify(submitted));
  const waiting = await remote('read', 'get_task', { task_id: taskId });
  assert.equal(waiting.state, 'WAITING', JSON.stringify(waiting));
  const approval = await remote('control', 'approve_task', { task_id: taskId, kind: 'permission', request_id: waiting.pending.id,
    decision: 'once', client_request_id: 'hub-desktop-once' });
  assert.equal(approval.result.approval_response.state, 'CONFIRMED');
  const cancelled = await remote('control', 'cancel_task', { task_id: taskId, client_request_id: 'hub-desktop-cancel' });
  assert(!cancelled.error, JSON.stringify(cancelled));
  assert.equal((await remote('read', 'get_task', { task_id: taskId })).state, 'CANCELLED');
  const output = await remote('read', 'read_task_output', { task_id: taskId });
  assert.equal(output.state, 'CANCELLED', JSON.stringify(output));
  assert.equal(state.commands.filter(action => action === 'approve').length, 1);
  assert.equal(state.commands.filter(action => action === 'stop').length, 1);
  const end = await capacity();
  assert.equal(end.sources.find(source => source.source === 'agy-desktop-direct').holder_count, 0);
  assert.equal(end.in_use, baseline);
  const archive = await remote('control', 'manage_session', { ...address, action: 'archive', client_request_id: 'hub-desktop-archive' });
  assert.equal(archive.result.archived, true);
});
