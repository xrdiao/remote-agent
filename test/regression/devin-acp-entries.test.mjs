import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

assert(path.basename(homedir()).startsWith('.test-'));
const load = file => import(pathToFileURL(path.join(process.env.CANDIDATE, file)).href);
await load('server/overview.mjs');
const { agentDefinitions, taskTransport, taskSendModes, taskSessionKey } = await load('server/agents/definitions.mjs');
const { withDevinAcpTask, createDevinAcpTask } = await load('server/drivers/devin/acp/task.mjs');
const { createDevinAcpQueue } = await load('server/drivers/devin/acp/queue.mjs');
const { devinAcpChat } = await load('server/drivers/devin/acp/ui.mjs');
const { nativeRoute } = await load('server/apps/index.mjs');
const { devinAcpBinding } = await load('server/drivers/devin/acp/state.mjs');
const { createNativeTaskRoutes } = await load('server/integrations/ra-mcp/native-apps.mjs');
const home = homedir(), device = { id: 'paired-test' }, thread = 'acp/devin-cli/isolated';
const definition = agentDefinitions.devin, projectPath = await fs.mkdtemp(path.join(home, 'devin-acp-project-'));
const exact = devinAcpBinding(device.id, projectPath, thread);

test('Devin creation defaults to ACP and an explicit editor address keeps CDP', async () => {
  const app = 'devin';
  const wrap = withDevinAcpTask(definition, {
    planCreate(input) { return { input, binding: { transportId:'devin:cdp' } }; },
    async createSession(plan) { assert.equal(plan.binding.transportId, 'devin:cdp'); return plan.binding; },
    send(binding) { return 'window:' + binding.threadId; },
  }, {
    async planCreate(input, binding) { return { input, binding }; },
    async createSession(plan) { assert.equal(plan.binding.transportId, 'devin:acp'); return plan.binding; },
    send(binding) { return 'backend:' + binding.threadId; },
  });
  assert.equal((await wrap.createSession(await wrap.planCreate({ app }, { device }))).transportId, 'devin:acp');
  assert.equal((await wrap.createSession(await wrap.planCreate({ app, window_id: 'backend' }, { device }))).transportId, 'devin:acp');
  assert.equal((await wrap.createSession(await wrap.planCreate({ app, window_id: 'devin:fixture' }, { device }))).transportId, 'devin:cdp');
  assert.equal(wrap.send(exact), 'backend:' + thread);
  assert.equal(wrap.send({ ...exact, transportId: 'devin:cdp' }), 'window:' + thread);
  assert.equal(taskTransport(definition.task, 'backend', thread).transportId, 'devin:acp');
  assert.deepEqual(taskSendModes(app, 'backend', true), ['idle','queue']);
  assert.equal(taskSessionKey(app, exact), taskSessionKey(app, { ...exact, windowId: 'editor-window' }));
});

test('the Devin capability report distinguishes shared discovery from native history handoff', async () => {
  const app = 'devin';
  const task = withDevinAcpTask(definition, {
    async probeRuntime() { return { app, state: 'unavailable',
      legacy: { available: false, sessions: [], actions: {} }, compatibility: [] }; },
  }, { async probeRuntime() {
    return { available: true, protected: false, version: '3000.16.16', protocolVersion: 1 };
  } });
  const routes = createNativeTaskRoutes(() => ({ devin: { definition, task } }));
  const report = (await routes.discoverNativeApps(device, () => true)).apps.devin;
  assert.deepEqual(report.acp.actions.cross_transport_active_interaction,
    { available: false, status: 'unsupported', reason: 'native_session_claimed' });
  const boundaries = report.compatibility.transports.find(row => row.transport === 'devin:acp').support_boundaries;
  assert.equal(boundaries.shared_session_directory, true);
  assert.deepEqual(boundaries.acp_to_desktop_history,
    { available: false, status: 'degraded', reason: 'native_session_claimed' });
  assert.deepEqual(boundaries.desktop_to_acp_history, { status: 'supported', requires: 'native_owner_release' });
});

test('the Devin MCP facade proves a terminal result only from the original ACP callback', async () => {
  const id = 'synthetic-acp-operation';
  const turn = { binding: exact, requestId: id, state: 'running', accepted: true, pending: new Map() };
  const runtime = { active: new Map([[thread,turn]]), find: (_ref, request) => request === id ? turn : null };
  const driver = {
    session: { async readSession() { return { id: thread, held: false }; } },
    submission: { async send(binding, input) {
      assert.equal(binding.threadId, thread);
      assert.equal(input.native.requestId, id);
      input.native.beforeSubmit();
      return { nativeResult: turn, outcome: 'submitted' };
    } },
  };
  const backend = createDevinAcpTask({ runtime, driver, allows: () => true });
  const task = withDevinAcpTask(definition, {}, backend);
  const routes = createNativeTaskRoutes(() => ({ devin: { definition, task } }));
  const { native_message_id } = await routes.sendNativeMessage(device, {
    app: 'devin', window_id: 'backend', thread_id: thread, project_path: projectPath, operation_id: id, message: 'synthetic fixture',
  }, { scope: 'ra:control', taskId: id });
  assert.equal(native_message_id, id);
  const ledger = { app: 'devin', window_id: 'backend', thread_id: thread, project: projectPath, task_id: id, native_request_id: id,
    native_message_id: id, native_turn_id: id };
  assert.equal((await routes.readTaskNativeProgress(device, ledger)).exactActive, true);
  turn.state = 'cancelled';
  turn.terminal = true;
  assert.equal((await routes.readTaskNativeProgress(device, ledger)).confirmedCancellation, true);
  runtime.find = () => null;
  assert.equal((await routes.readTaskNativeProgress(device, ledger)).confirmedCompletion, false);
});

test('the PWA exposes only the selected Devin transport and native once choices', () => {
  assert.equal(typeof nativeRoute({ app: 'devin', nativeTransport: 'backend' }, 'send'), 'function');
  assert.equal(nativeRoute({ app: 'devin', nativeTransport: '' }, 'send'), undefined);
  const row = { id: 'permission-id', title: 'terminal', options: [{ kind: 'allow_once', optionId: 'once-native' },
    { kind: 'reject_once', optionId: 'reject-native' }, { kind: 'allow_always', optionId: 'global-native' }] };
  const turn = { binding: exact, pending: new Map([[row.id, row]]) };
  const chat = devinAcpChat(exact, { rows: [], config: {} }, turn, [], 80);
  assert.equal(chat.thread, thread);
  assert.equal(chat.waiting, 'approval');
  assert.deepEqual(chat.items[0].actions, ['once','reject']);
  assert.equal(devinAcpChat({ ...exact, deviceId: 'other' }, { rows: [], config: {} }, turn, [], 80).items.length, 0);
});

test('Devin ACP queue survives restart under its original request ID and never requeues a committed attempt', async () => {
  const file = path.join(home, 'fixture-devin-queue.json');
  const runtime = { emit() {} };
  const initialized = () => createDevinAcpQueue({ runtime, file, paired: id => id === device.id });
  const queue = initialized();
  const first = queue.enqueue(exact, { text: 'fixture', requestId:'stable' });
  assert.deepEqual(initialized().list(exact), [first]);
  assert.throws(() => queue.enqueue({ ...exact, threadId:'different' }, { text:'fixture', requestId:'stable' }), { code:'operation_id_conflict' });
  const rows = JSON.parse(await fs.readFile(file, 'utf8'));
  rows[0].state = 'SUBMITTING';
  await fs.writeFile(file, JSON.stringify(rows));
  const recovered = initialized();
  assert.equal(recovered.list(exact)[0].state, 'UNKNOWN');
  assert.throws(() => recovered.action(exact, 'stable', 'send'), { code:'session_busy_or_waiting' });
});

test('the Devin directory keeps a single row and routes a live Desktop holder to CDP', async () => {
  const { devinOverview } = await load('server/drivers/devin/overview.mjs');
  const { devinAcp } = await load('server/drivers/devin/acp/state.mjs');
  const old = devinAcp.list;
  const other = thread + '-idle';
  devinAcp.list = async () => [
    { id: thread, cwd: projectPath, title: 'native owner', held: true, busy: true, state: 'working' },
    { id: other, cwd: projectPath, title: 'native idle', held: false, busy: false },
  ];
  try {
    await devinOverview.refresh();
    const projectId = (app, root, host) => JSON.stringify([app, root, host]);
    const key = id => JSON.stringify([projectId('devin', projectPath, ''), id]);
    const window = id => ({ value: { app: 'devin', threadId: id, currentRenderer: id === thread,
      workspace: projectPath, windowId: 'desktop', statusKnown: true } });
    const collected = new Map([[key(thread), window(thread)], [key(other), window(other)]]);
    const api = { windows: [], sessions: [] };
    devinOverview.collect({ excluded: { sessions: new Set() }, projectId, collected, api });
    assert.equal(collected.get(key(thread)).value.transport, 'devin:cdp');
    assert.equal(collected.has(key(other)), false);
    assert.deepEqual(api.sessions.map(row => [row.threadId, row.transport, row.windowId]), [[other,'devin:acp','backend']]);
  } finally { devinAcp.list = old; }
});

test('a Devin queued prompt promotes exactly once after its original session becomes idle', async () => {
  const { EventEmitter } = await import('node:events');
  const { fusionState } = await load('server/fusion/state.mjs');
  fusionState.initialize();
  const runtime = Object.assign(new EventEmitter(), { active: new Map([[thread, {}]]) });
  const calls = [], observed = Promise.withResolvers();
  runtime.start = async (binding, input) => {
    input.beforeSubmit();
    calls.push({ id: input.requestId, threadId: binding.threadId });
    observed.resolve();
    return { state: 'completed', completion: { promise: Promise.resolve() } };
  };
  const file = path.join(home, 'devin-promote.json');
  const queue = createDevinAcpQueue({ runtime, file, paired: () => true });
  const stop = queue.start();
  let deadline;
  try {
    queue.enqueue(exact, { requestId: 'promoted-original', text: 'synthetic queue prompt' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, []);
    runtime.active.delete(thread);
    queue.action(exact, 'promoted-original', 'send');
    await Promise.race([observed.promise, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(Error('Devin queue did not promote: ' + JSON.stringify(queue.list(exact)))), 1200);
    })]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [{ id: 'promoted-original', threadId: thread }]);
    assert.deepEqual(queue.list(exact), []);
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8'))[0].state, 'COMPLETED');
  } finally { clearTimeout(deadline); stop(); }
});

test('Devin ACP-only capabilities and sessions survive a closed Desktop, without inheriting Desktop actions', async () => {
  const backend = createDevinAcpTask({ runtime: { active: new Map() }, allows: () => true,
    driver: {
      runtime: { async probe() { return { available: true, protocolVersion: 1 }; } },
      session: { async listSessions() { return [{ id: thread, cwd: projectPath, title: 'ACP session' },
        { id: 'acp/devin-cli/denied', cwd: projectPath }]; } },
    },
  });
  const task = withDevinAcpTask(definition, {
    async probeRuntime() { return { app: 'devin', state: 'unavailable', ready: false, compatibility: [],
      legacy: { available: false, service_available: false, can_create_task: false, sessions: [], capabilities: { steer: true },
        actions: { send: { available: false }, steer: { available: false } }, unavailable: ['native_service_unavailable', 'send_unavailable'] } }; },
  }, backend);
  const routes = createNativeTaskRoutes(() => ({ devin: { definition, task } }));
  const report = (await routes.discoverNativeApps(device, row => row.threadId === thread)).apps.devin;
  assert.equal(report.available, true);
  assert.equal(report.actions.create_task.available, report.can_create_task);
  assert.equal(report.actions.send.available, report.capabilities.send);
  assert.equal(report.unavailable.includes('send_unavailable'), false);
  assert.equal(report.transports['devin:cdp'].available, false);
  assert.equal(report.sessions.length, 1);
  assert.equal(report.sessions[0].transport, 'devin:acp');
  assert.equal(report.sessions[0].capabilities.steer, false);
  assert.equal(report.sessions[0].capabilities.questions, true);
  // Devin ACP 3000.16.16 has no archive RPC. Keep its capability separate from Desktop.
  assert.equal(report.sessions[0].actions.archive.status, 'unsupported');
  assert.equal(report.sessions[0].actions.close.available, true);
});

test('ACP paging projects emitted rows with a scoped cursor and acknowledges both terminal and failed reads', async () => {
  const scroll = nativeRoute({ app: 'devin', nativeTransport: 'backend' }, 'scrollChat');
  const rows = Array.from({ length: 164 }, (_, order) => ({ id: 'message-' + order, role: 'assistant', blocks: [] }));
  const emitted = [];
  const view = { app: 'devin', deviceId: device.id, nativeProject: projectPath, threadId: thread,
    windowId: 'backend', acpWindowView: { history: { rows, config: { effort: { value: 'high' } } }, count: 80 },
    selectionKey: () => 'devin|backend|' + thread, emit: value => emitted.push(value) };
  const chat = devinAcpChat(exact, view.acpWindowView.history, undefined);
  assert.equal(chat.historyCursor, 'message-84');
  assert.equal(chat.effort, 'high');
  assert.deepEqual(chat.queueCapabilities, { read: true, edit: 'inPlace', clear: true, send: 'onIdle', steer: false });
  const read = (requestId, cursor) => scroll.call(view, { history: true, requestId, cursor, sel: view.selectionKey() });
  await read('first-page', chat.historyCursor);
  assert.equal(emitted[0].t, 'historyPage');
  assert.deepEqual(emitted[0].items.map(item => item.order), Array.from({ length: 80 }, (_, index) => index + 4));
  assert.deepEqual(emitted[1], { t: 'historyDone', sel: view.selectionKey(), thread, requestId: 'first-page',
    hasMore: true, earlier: true, cursor: 'message-4', before: 'message-4', ok: true });
  await read('last-page', emitted[1].cursor);
  assert.deepEqual(emitted[2].items.map(item => item.i), ['message-0', 'message-1', 'message-2', 'message-3']);
  assert.equal(emitted[3].hasMore, false);
  await read('bad-cursor', 'different');
  assert.equal(emitted[4].t, 'historyDone');
  assert.equal(emitted[4].requestId, 'bad-cursor');
  assert.equal(emitted[4].ok, false);
});

test('ACP clear persists only exact waiting items and idle-send acknowledges scheduling', async () => {
  const file = path.join(home, 'fixture-devin-queue-clear.json');
  const queue = createDevinAcpQueue({ runtime: { emit() {} }, file, paired: () => true });
  const other = { ...exact, threadId: thread + '-other' };
  const waiting = 'waiting-id', uncertain = 'unknown-id';
  await fs.writeFile(file, JSON.stringify([{ binding: exact, text: 'in flight', id: uncertain, state: 'SUBMITTING' }]));
  queue.enqueue(exact, { requestId: waiting, text: 'original' });
  queue.enqueue(other, { requestId: 'other-id', text: 'other' });
  assert.equal(queue.action(exact, waiting, 'read').t, 'original');
  assert.equal(queue.action(exact, waiting, 'edit', 'edited').t, 'edited');
  assert.equal(queue.action(exact, waiting, 'send').disposition, 'onIdle');
  assert.deepEqual(queue.action(exact, '', 'clear'), { removedIds: [waiting], state: 'CONFIRMED' });
  assert.deepEqual(queue.action(exact, '', 'clear').removedIds, []);
  assert.deepEqual(queue.list(exact).map(row => [row.id, row.state]), [[uncertain, 'UNKNOWN']]);
  assert.equal(queue.list(other)[0].state, 'QUEUED');
});

test('Devin status uses explicit daemon state after restart and surfaces local questions or approvals', async () => {
  const { devinSessionStatus } = await load('server/drivers/devin/acp/state.mjs');
  const status = row => {
    const value = devinSessionStatus({ held: true, ...row });
    return [value.busy, value.waiting, value.statusKnown];
  };
  assert.deepEqual(status({ state: 'working' }), [true, '', true]);
  assert.deepEqual(status({ state: 'canceling' }), [true, '', true]);
  assert.deepEqual(status({ state: 'waiting' }), [false, 'approval', true]);
  assert.deepEqual(status({ state: 'idle' }), [false, '', true]);
  assert.deepEqual(status({ held: false }), [false, '', true]);
  assert.deepEqual(status({}), [false, '', false]);
  for (const [kind, expected] of [['permission', 'approval'], ['question', 'q:']]) {
    const projected = devinSessionStatus({ state: 'working' }, { pending: new Map([['unresolved', { kind, title: 'Fixture' }]]) });
    assert.deepEqual(projected, { busy: false, waiting: expected, waitingText: 'Fixture', statusKnown: true });
  }
});

test('Devin ACP Fusion menu lists ordinary models once and selects only native combinations', async () => {
  const { devinFusionMenu: menu } = await load('server/drivers/devin/acp/fusion-menu.mjs');
  const ordinary = { value: 'adaptive', label: 'Adaptive' };
  const original = 'fusion-claude-opus-5-5-medium-sidekick-swe-2-medium';
  const alternative = 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium';
  const fast = 'fusion-claude-opus-5-5-medium-fast-sidekick-swe-2-medium';
  const setting = { value: ordinary.value, items: [ordinary,
    { value: original, label: 'Fusion (Claude Opus 5.5 Medium + SWE-2 Medium)' },
    { value: alternative, label: 'Fusion (Claude Opus 5.5 Medium + SWE-2.1 Medium)' },
    { value: fast, label: 'Fusion (Claude Opus 5.5 Medium + SWE-2 Medium)' },
  ] };
  assert.deepEqual(menu.project(setting).items.map(row => row.label), ['Adaptive', 'Fusion']);
  assert.equal(menu.select(setting), original);
  const current = { ...setting, value: original };
  assert.deepEqual(menu.project(current).fusion,
    { lead: 'Claude Opus 5.5', effort: 'Medium', sidekick: 'SWE-2 Medium', fast: false, fastSupported: true });
  assert.deepEqual(menu.options(current, 'sidekick').items.map(row => row.label), ['SWE-2 Medium', 'SWE-2.1 Medium']);
  assert.equal(menu.pick(current, 'sidekick', 'SWE-2.1 Medium'), alternative);
  assert.equal(menu.pick(current, 'fast'), fast);
  assert.equal(menu.pick(current, 'lead', 'foo'), undefined);
});
