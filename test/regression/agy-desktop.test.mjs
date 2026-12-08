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
import { dispatchCompact } from '../../server/integrations/ra-mcp/compact.mjs';
import { checkArgs, definitions } from '../../server/integrations/ra-mcp/schemas.mjs';
import { fusionProject, fusionState, newFusionRun } from '../../server/fusion/state.mjs';
import { agyDesktopOperations } from '../../server/drivers/agy/desktop/task.mjs';
import { agentDefinitions, taskSessionKey, taskSendModes } from '../../server/agents/definitions.mjs';
import { createAgyTaskAdapter } from '../../server/drivers/agy/task.mjs';
import { createNativeTaskRoutes } from '../../server/core/native-apps.mjs';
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
