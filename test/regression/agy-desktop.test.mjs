import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { AgyDesktopRuntime, agyDesktop, createAgyDesktopDriver, desktopBinding, DESKTOP } from '../../server/drivers/agy/desktop/runtime.mjs';
import { agyDesktopOperations } from '../../server/drivers/agy/desktop/task.mjs';
import { agentDefinitions, taskSessionKey, taskSendModes } from '../../server/agents/definitions.mjs';
import { createAgyTaskAdapter } from '../../server/drivers/agy/task.mjs';
import { startTask, approveTask, cancelTask, createTask } from '../../server/integrations/ra-mcp/tasks.mjs';
import { createNativeTaskRoutes } from '../../server/integrations/ra-mcp/native-apps.mjs';
import { overviewSnapshot } from '../../server/overview.mjs';
import { AGENT_REGISTRY } from '../../server/agents/registry.mjs';
import { agyOverview } from '../../server/drivers/agy/overview.mjs';
import { pathToFileURL } from 'node:url';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
const root = await fs.mkdtemp(path.join(home, 'desktop-project-'));
const other = await fs.mkdtemp(path.join(home, 'other-project-'));
const uri = pathToFileURL(root).href;
const id = '3d2ba22b-1234-4432-9649-2545a592a777';
const device = { id: 'desktop-fixture-device' };
const auth = { scope: 'ra:control', allowSession: row => row.workspace === root };
const definition = agentDefinitions.agy;
const binding = desktopBinding(device.id, root, id);

function fixture() {
  const state = { commands: [], current: '', turns: [], busy: false, waiting: false, opened: true, projects: [uri],
    commitReady: true, permissionMode: 'Default' };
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
    const rows = state.current && !state.archived ? [{ id, uri, title: 'Synthetic fixture' }] : [];
    switch (action) {
      case 'catalog': return { renderer: true, login: state.login, current: state.current, busy: state.busy, waiting: state.waiting,
        hasDraft: Boolean(state.draft), projects: state.projects.map(uri => ({ uri })), rows };
      case 'focus': return { ok: !state.draft && !state.busy && !state.waiting && input.uri === uri };
      case 'commitStatus': return { ok: state.commitReady && state.draft === input.text, reason: 'agy_desktop_send_disabled' };
      case 'commit':
        state.current = id;
        state.turns.push({ role: 'user', text: state.draft });
        state.draft = '';
        state.busy = true;
        if (state.permission) state.waiting = true;
        if (state.timeoutAfterClick) throw Object.assign(Error('socket timeout'), { code: 'agy_desktop_cdp_timeout', outcomeUnknown: true });
        return { ok: true };
      case 'materialized': return !input.previous.includes(id) && { id };
      case 'observe': return { turns: state.turns.slice(), busy: state.busy, waiting: state.waiting, permission: state.permission };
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
    executable: async () => ({ file: '/synthetic/antigravity', protected: false }),
    connect: async () => {
      if (!state.opened) throw Object.assign(Error('closed'), { code: 'agy_desktop_window_not_open' });
      return client;
    },
    evaluate, receiptMs: 400, wait: () => new Promise(resolve => setTimeout(resolve, 5)),
  });
  const driver = createAgyDesktopDriver(runtime);
  const desktop = agyDesktopOperations(definition, driver, runtime, row => row.workspace === root);
  const acp = { runtime: { probe: async () => ({ available: false }) },
    session: { listSessions: async () => [{ cwd: root, sessionId: id, title: 'ACP fixture' }] },
    events: { subscribe: () => () => {} } };
  const task = createAgyTaskAdapter(definition, { driver: acp, desktop, runtime: { active: new Map() },
    allowWorkspace: row => row.workspace === root });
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
    await assert.rejects(send(driver), { code: 'agy_desktop_cdp_timeout' });
    const turn = runtime.active;
    assert.equal((await send(driver)).nativeResult, turn);
    assert.equal((await driver.submission.readReceipt(turn)).outcome, 'submitted');
    assert.equal(state.commands.filter(action => action === 'commit').length, 1);
  } finally { runtime.close(); }
});

test('PWA overview reports native desktop project and transport', async () => {
  const { runtime, state } = fixture();
  state.current = id;
  const old = agyDesktop.directory;
  agyDesktop.directory = directory => runtime.directory(directory);
  try {
    await agyOverview.refresh();
    const snapshot = overviewSnapshot(device.id, undefined, undefined, { headless: true });
    const row = snapshot.sessions.find(row => row.threadId === id);
    assert.equal(row?.transport, DESKTOP);
    assert.equal(row.windowId, 'desktop');
    assert.equal(row.workspace, root);
  } finally { agyDesktop.directory = old; runtime.close(); }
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
  const { adapter } = AGENT_REGISTRY.agy.ui;
  try {
    await adapter.attach.call(view, { windowId: 'desktop', threadId: id });
    assert.equal(view.nativeProject, root);
    assert.equal(view.nativeTransport, DESKTOP);
    assert.equal(view.threadId, id);
    await adapter.routes.send.call(view, { sel: view.selectionKey(), requestId: 'pwa-desktop-request', text: 'synthetic prompt' });
    assert(messages.some(event => event.t === 'sent' && event.requestId === 'pwa-desktop-request'));
    assert.equal(runtime.active.binding.origin, 'pwa');
    assert.equal(state.commands.filter(action => action === 'commit').length, 1);
  } finally {
    for (const [name, method] of previous) agyDesktop[name] = method;
    runtime.close();
  }
});
