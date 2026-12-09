import { seedExistingLedger } from '../contract/sqlite-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createFixture } from '../contract/rust-fixture.mjs';

const home = os.homedir();
const rollback = process.env.RA_FUSION_ROLLBACK === 'stage-7';
assert(path.basename(home).startsWith('.test-'));
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
const ledger = path.join(home, 'tasks');
assert.equal(ledger, process.env.RA_MCP_TASKS_DIR);
fs.mkdirSync(ledger);
const root = fs.mkdtempSync(path.join(home, 'project-'));
globalThis.fetch = () => { throw Error('fixture forbids network'); };
globalThis.WebSocket = class { constructor() { throw Error('fixture forbids live CDP'); } };

const importRoot = file => import('../../' + file);
const { agentDefinitions, defineAgentDefinitions } = await importRoot('server/agents/definitions.mjs');
const { AGENT_REGISTRY, UI_AGENT_REGISTRY, fusionProviders, createAgentRegistry, getFusionProvider, getTaskAdapter }
  = await importRoot('server/agents/registry.mjs');
const { createFusionProviderRegistry } = rollback ? {} : await importRoot('server/fusion/provider-contract.mjs');
const { fusionProviderFor } = await importRoot('server/fusion/agent.mjs');
const { backgroundCodex } = await importRoot('server/drivers/codex/index.mjs');
const { fusionProviders: { list: nativeAgentProviders, register: registerNativeAgentProvider } } =
  await importRoot('server/agents/registry.mjs');
const { fusionOpenCode } = await importRoot('server/drivers/opencode/index.mjs');
const { FusionAgent } = await importRoot('server/fusion/agent.mjs');
const { FusionRunner, fusionRuntime } = await importRoot('server/fusion/runner.mjs');
const { FusionController } = await importRoot('server/fusion/controller.mjs');
const { applyFusionControl } = await importRoot('server/fusion/control.mjs');
const { FUSION_OWNER } = await importRoot('server/fusion/owner.mjs');
const { fusionState, fusionProject, newFusionRun, recordFusionReceipt } = await importRoot('server/fusion/state.mjs');
const { fusionTaskEvent } = await importRoot('server/fusion/task-events.mjs');
const { codexBackend } = await importRoot('server/drivers/codex/app-server/state.mjs');
const { openCode } = await importRoot('server/drivers/opencode/state.mjs');
const { dispatchCapacity, listDispatchCapacity } = await importRoot('server/core/dispatch-capacity.mjs');
const { subscribeTaskEvents } = await importRoot('server/core/task-events.mjs');
const { addDevice, readConfig, saveConfig } = await importRoot('lib/auth.mjs');
const { controlNativeSession } = await importRoot('server/core/native-apps.mjs');
const { createRustTaskEvents } = await importRoot('server/core/rust-events.mjs');

const project = fusionProject(root);
const role = { controller: false, worker: true };
const model = { id: 'fixture/echo', label: 'Fixture echo', efforts: [] };
const identity = (app, threadId, cwd = root) => ({ app, threadId, cwd, host: '', roots: [{ root: cwd, host: '' }] });
const catalog = { enrich: value => value };
const waitFor = async (condition, label) => {
  const limit = Date.now() + 2500;
  while (Date.now() < limit) {
    const value = condition();
    if (value) return value;
    await delay(5);
  }
  throw Error('timed out: ' + label);
};



function fixtureRun(deviceId) {
  const main = { id: randomUUID(), app: 'codex', role: 'main', windowId: 'backend',
    threadId: 'fixture-main-' + randomUUID(), project };
  const run = fusionState.create({ ...newFusionRun(deviceId, project, {
    app: main.app, windowId: main.windowId, model: 'fixture-main', effort: '',
  }), main: { app: main.app, windowId: main.windowId, bindingId: main.id, model: 'fixture-main', effort: '' }, bindings: [main] });
  const actor = { threadId: main.threadId, turnId: 'fixture-controller-turn' };
  return { run, actor };
}

test('MCP archives the exact finished Fusion child hidden from the normal session catalogue', async () => {
  fusionState.initialize();
  const { run } = fixtureRun('paired-browser');
  const child = { id: randomUUID(), app: 'codex', role: 'worker', windowId: 'backend',
    threadId: randomUUID(), project };
  const attempt = { id: randomUUID(), kind: 'task', app: child.app, bindingId: child.id,
    native: { threadId: child.threadId, turnId: randomUUID() }, endedAt: Date.now(), status: 'accepted' };
  fusionState.commit(run, next => { next.bindings.push(child); next.attempts.push(attempt); });
  let archived = false, writes = 0;
  const restore = registerNativeAgentProvider({
    ...backgroundCodex,
    async open(binding, options) {
      assert.equal(binding.id, child.id);
      assert.equal(options.archived, true);
      return { app: child.app, backend: 'backend', page: { id: 'backend' }, native: identity(child.app, child.threadId) };
    },
    async cleanupState() { return { exists: true, archived, context: identity(child.app, child.threadId) }; },
    async cleanup(_agent, { native }) {
      assert.equal(native.threadId, child.threadId);
      archived = true;
      writes++;
      return { action: 'archive', confirmed: true };
    },
  }, 'backend');
  try {
    const args = { app: child.app, window_id: child.windowId, thread_id: child.threadId,
      action: 'manage_session', session_action: 'archive' };
    const archive = allowSession => controlNativeSession({ id: 'paired-mcp' }, args,
      { scope: 'ra:control', allowSession }, { snapshot: async () => ({ sessions: [] }), validDevice: async () => true });
    await assert.rejects(archive(() => false), /session_not_allowed/);
    await assert.rejects(controlNativeSession({ id: 'paired-mcp' }, { ...args, window_id: 'wrong-window' }, { scope: 'ra:control' },
      { snapshot: async () => ({ sessions: [] }), nativeInfo: () => ({ targets: [] }), validDevice: async () => true }),
    /binding_mismatch/);
    for (let n = 0; n < 2; n++) assert.deepEqual(await archive(row => row.workspace === root), {
      ok: true, action: 'archive', thread_id: child.threadId, attempt_id: attempt.id,
    });
    assert.equal(writes, 1);
  } finally { restore(); }
});

test('the six Fusion routes use their registered backend and reject undeclared transports', { skip: rollback }, () => {
  assert.deepEqual(Object.fromEntries(nativeAgentProviders().map(({ app, transport }) => [app, transport])), {
    cursor: 'cursor:acp', devin: 'devin:acp', codex: 'codex:app-server', opencode: 'opencode:api',
    claude: 'claude:agent-sdk', agy: 'agy:acp',
  });
  const codex = agentDefinitions.codex;
  assert.throws(() => defineAgentDefinitions([{
    ...codex, fusion: { kind: 'backend', routes: { backend: { ...codex.fusion.routes.backend, transport: 'codex:cdp' } } },
  }]), /Invalid Fusion definition: codex/);
});

test('production registrations preserve controller, worker, transport, Task Adapter and UI identities', { skip: rollback }, async () => {
  assert.deepEqual(nativeAgentProviders().map(provider => [provider.app, provider.controller, provider.worker]),
    [['cursor',true,true],['devin',true,true],['codex',true,true],['opencode',false,true],['claude',true,true],['agy',true,true]]);
  const backend = getFusionProvider('codex', 'backend');
  assert.equal(backend, backgroundCodex);
  assert.equal(getFusionProvider('codex'), backend);
  assert.equal(getFusionProvider('codex', 'window'), null);
  assert.equal(fusionProviderFor({ app: 'codex', backend: 'backend' }, UI_AGENT_REGISTRY), backend);
  assert.throws(() => fusionProviderFor({ app: 'codex' }), /未登记/);
  assert.equal(fusionProviders.forProject('codex', project, 'worker'), backend);
  assert.throws(() => fusionProviders.forProject('codex', { host: 'remote' }, 'worker'), /目标机器的 Remote Agent/);
  assert.throws(() => fusionProviders.forProject('codex', project, 'main', 'existing-window'), /已停用窗口传输/);
  assert.equal(getFusionProvider('opencode'), fusionOpenCode);
  assert.throws(() => fusionProviders.forBinding({ app: 'opencode', windowId: 'opencode', role: 'main' }), /不支持该执行角色/);
  assert.throws(() => fusionProviders.forBinding({ app: 'opencode', windowId: 'foreign', role: 'worker' }), /已停用窗口传输/);
  assert.throws(() => fusionProviderFor({ app: 'codex', backend: 'opencode' }), /未登记/);
  assert.equal(getFusionProvider('fusion'), null);
  assert.equal(getTaskAdapter('fusion'), null);
  assert.notEqual(backend, getTaskAdapter('codex'));
  assert.notEqual(backend, UI_AGENT_REGISTRY.codex.adapter);
  assert.notEqual(fusionOpenCode, getTaskAdapter('opencode'));
  assert.throws(() => registerNativeAgentProvider({ ...fusionOpenCode, controller: true }), /Invalid Fusion provider/);
  const restore = registerNativeAgentProvider({ ...backgroundCodex, models: async () => [model] }, 'backend');
  try {
    assert.notEqual(getFusionProvider('codex', 'backend'), backend);
    assert.equal(getFusionProvider('codex', 'window'), null);
    const snapshot = await new FusionAgent({ catalog }).capabilities({ project, main: { app: 'codex' } }, 'codex', { worker: true });
    assert.equal(snapshot.models[0].model, model.id);
    assert.equal(snapshot.origin.windowId, 'backend');
  } finally { assert(restore()); }
  assert.equal(getFusionProvider('codex', 'backend'), backend);
  const restoreApi = registerNativeAgentProvider({ ...fusionOpenCode, connected: async () => { throw Error('fixture unavailable'); } });
  const restoreBackend = registerNativeAgentProvider({ ...backgroundCodex, connected: async () => true }, 'backend');
  const restoreCursor = registerNativeAgentProvider({ ...getFusionProvider('cursor'), connected: async () => true });
  const restoreDevin = registerNativeAgentProvider({ ...getFusionProvider('devin'), connected: async () => false }, 'backend');
  try {
    const agent = new FusionAgent();
    const report = await agent.softwareCapabilities();
    assert.deepEqual(report.map(row => [row.app, row.connected]),
      [['cursor', true], ['devin', false], ['codex', true], ['opencode', false], ['claude', true], ['agy', false]]);
  } finally {
    assert(restoreApi());
    assert(restoreBackend());
    assert(restoreDevin());
    assert(restoreCursor());
  }
});

test('sixth executor can use the real Fusion control/worker path and scoped replacement', { skip: rollback }, async () => {
  const app = 'sixth', name = 'Sixth';
  const declarations = defineAgentDefinitions([...Object.values(agentDefinitions), {
    id: app, name, role: 'executor', ui: { kind: 'headless', capabilities: {} }, task: { capabilities: {}, transports: { api: 'fixture' } },
    fusion: { kind: 'api', routes: { api: { windowId: app, transport: 'fixture', ...role } } },
  }]);
  const sessions = new Map(), writes = [], cleans = [], listeners = new Map();
  const createProvider = label => ({
    app, name, kind: 'api', transport: 'fixture', windowId: app, ...role,
    connected: async () => true,
    models: async () => [model],
    create: async (_agent, _context, spec) => {
      spec.beforeCreate();
      const id = 'fixture-sixth-' + randomUUID();
      const native = identity(app, id);
      sessions.set(id, { native });
      spec.onCreated(id, root);
      return native;
    },
    async open(binding) {
      return { app, backend: app, page: { id: app }, native: sessions.get(binding.threadId).native };
    },
    info: async (_agent, _context, key) => key === 'sendError' ? null : { model: model.id, effort: '' },
    prepareTask: async () => randomUUID(),
    status: async () => ({ state: { busy: false } }),
    readTurn: async (_agent, { native }, { id } = {}) => {
      const turn = sessions.get(native.threadId).turn;
      return turn && (!id || id === turn.id) ? turn : { threadId: native.threadId, ids: [] };
    },
    submit: async (_agent, { native }, request, beforeSubmit) => {
      beforeSubmit();
      writes.push({ label, threadId: native.threadId, request });
      const turn = { threadId: native.threadId, id: request.messageId, ids: [request.messageId],
        turnId: 'turn-' + request.requestId, ended: true, completed: true, text: 'sixth finished' };
      sessions.get(native.threadId).turn = turn;
      listeners.get(native.threadId)?.();
    },
    subscribe({ native }, changed) {
      listeners.set(native.threadId, changed);
      return () => listeners.delete(native.threadId);
    },
    stop: async () => {}, interaction: async () => {},
    content: async () => ({ marker: label }),
    cleanupState: async (_agent, { native }) => ({ exists: true, running: false, context: native }),
    cleanup: async (_agent, { native }) => {
      assert(sessions.delete(native.threadId));
      cleans.push(native.threadId);
      return { confirmed: true, action: 'archive' };
    },
  });
  const base = createProvider('base'), version1 = createProvider('one'), version2 = createProvider('two');
  const runtimeRegistry = createAgentRegistry(declarations, { sixth: { fusion: { api: base } } });
  const providers = createFusionProviderRegistry(runtimeRegistry);
  const agent = new FusionAgent({ providers, catalog });
  assert.deepEqual(providers.list(), [base]);
  assert.equal(getFusionProvider(app), null);
  assert.throws(() => providers.register({ ...version1, app: 'codex' }), /Invalid Fusion provider/);
  const remove1 = providers.register(version1);
  const remove2 = providers.register(version2);
  assert.equal(remove1(), false);
  assert.equal(providers.get(app), version2);
  const { run, actor } = fixtureRun('isolated-sixth');
  const runner = new FusionRunner(run, { agent });
  const invoke = action => runner.control(action, { ...actor, requestId: randomUUID() });
  try {
    const view = await invoke({ action: 'read_workspace' });
    assert(view.apps.some(row => row.app === app && row.connected && !row.controller));
    await invoke({ action: 'list_models', app });
    const workId = await prepareWork(invoke);
    const dispatch = await dispatchTask(invoke, run, workId, app, 'sixth-1');
    const attempt = await waitFor(() => run.attempts.find(row => row.id === dispatch.attemptId && row.endedAt), 'sixth attempt');
    assert.equal(attempt.status, 'awaiting_review');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].label, 'two');
    const binding = run.bindings.find(row => row.id === attempt.bindingId);
    try {
      const context = await agent.openBinding(run, binding);
      assert(remove2());
      assert.equal(providers.get(app), base);
      assert.equal(agent.providerFor(context), version2);
      assert.deepEqual((await agent.readBinding(run, binding.id)).chat, { marker: 'base' });
    } finally {
      await agent.cleanupBinding(run, binding);
    }
    assert.deepEqual(cleans, [binding.threadId]);
    assert.equal(sessions.size, 0);
  } finally {
    runner.closed = true;
    agent.dispose();
    for (const { native } of sessions.values()) await base.cleanup(agent, { native });
    remove2();
  }
});

test('Codex App Server provider and controller require the original attempt receipt and generation', { skip: rollback }, async () => {
  const threadId = 'fixture-codex-' + randomUUID(), attemptId = randomUUID();
  const receipt = threadId + ':user-message:' + attemptId;
  const items = [{ id: 'server-item', clientId: attemptId, type: 'userMessage',
    content: [{ type: 'text', text: 'input' }] }, { id: 'answer', type: 'agentMessage', text: 'codex answer' }];
  const first = { id: 'original', status: 'completed', items };
  const second = { id: 'replacement', status: 'completed', items: [{ ...items[0], clientId: 'other-client' }] };
  codexBackend.threads.set(threadId, { id: threadId, cwd: root, turns: [first, second] });
  try {
    const context = { app: 'codex', backend: 'backend', native: identity('codex', threadId) };
    const agent = new FusionAgent();
    const controller = new FusionController({ run: { main: { bindingId: 'original-binding' } }, agent });
    const attempt = { id: attemptId, app: 'codex', bindingId: 'original-binding',
      native: { threadId, turnId: 'original', generationId: 'original', messageId: receipt } };
    const turn = await controller.readAttempt(context, attempt);
    assert(controller.matchesAttempt(context, attempt, turn));
    assert(!controller.matchesAttempt(context, { ...attempt, app: 'cursor' }, turn));
    assert.equal(turn.text, 'codex answer');
    const wrong = await backgroundCodex.readTurn(agent, context, { id: receipt, attemptId, generationId: second.id });
    assert(!wrong.id && !wrong.ended);
    assert(!controller.matchesAttempt(context, attempt, wrong));
    const adopted = await backgroundCodex.readTurn(agent, context,
      { id: threadId + ':user-message:other-client', attemptId: 'locally-adopted', generationId: 'replacement' });
    assert.equal(adopted.turnId, 'replacement');
    second.items.push(items[0]);
    assert(!(await backgroundCodex.readTurn(agent, context, { id: receipt, attemptId })).accepted);
  } finally { codexBackend.threads.delete(threadId); }
});

test('a running Codex controller keeps its registered backend provider through replacement', { skip: rollback }, async () => {
  const { run } = fixtureRun('isolated-controller');
  const agent = new FusionAgent({ adapterRegistry: UI_AGENT_REGISTRY });
  const runner = new FusionRunner(run, { agent });
  runner.commit(next => { next.main.windowId = next.bindings[0].windowId = 'backend'; });
  const threadId = run.bindings[0].threadId, observed = [];
  const replace = label => registerNativeAgentProvider({
    ...backgroundCodex,
    open: async binding => {
      assert.equal(binding.threadId, threadId);
      observed.push(label + ':open');
      return { app: 'codex', page: { id: 'backend' }, backend: 'backend', native: identity('codex', threadId) };
    },
    bindController: async (_agent, _context, _run, spec) => {
      assert(spec.tools.some(tool => tool.name === 'ra_fusion'));
      observed.push(label + ':bind');
      return { profileReady: true };
    },
    unbindController: async () => { observed.push(label + ':unbind'); },
    readTurn: async () => ({ threadId, ids: [] }),
    toolRequests: async () => [],
    subscribe() {
      observed.push(label + ':subscribe');
      return () => observed.push(label + ':unsubscribe');
    },
  }, 'backend');
  const removeFirst = replace('first');
  let removeSecond;
  try {
    await runner.controller.start();
    assert.equal(runner.controller.context.native.threadId, threadId);
    assert.equal(runner.controller.profileReady, true);
    removeSecond = replace('second');
    assert.equal(removeFirst(), false);
    await runner.controller.close();
    await runner.controller.start();
    await runner.controller.close();
    assert.deepEqual(observed, ['first:open','first:bind','first:subscribe','first:unsubscribe','first:unbind',
      'second:open','second:bind','second:subscribe','second:unsubscribe','second:unbind']);
  } finally {
    await runner.dispose();
    removeSecond?.();
    removeFirst();
  }
});

test('confirmed Fusion plan guides the original scope-rejected dispatch to an actual worker attempt', async () => {
  const { run, actor }=fixtureRun('fixture-scope');
  const provider={...backgroundCodex,models:async()=>[model]};
  const remove=registerNativeAgentProvider(provider,'backend');
  const runner=new FusionRunner(run,{ agent:new FusionAgent({ catalog }) });
  // Exercise native dispatch registration. A worker host is not needed.
  runner.wake=()=>{};
  const invoke=action=>runner.control(action,{...actor,requestId:randomUUID()});
  try {
    await invoke({action:'list_models',app:'codex'});
    const {workId}=await invoke({action:'create_work',title:'scope QA',goal:'Worker replies without using tools'});
    const plan=await invoke({action:'plan',workId,summary:'Only reply with the marker. Do not use tools.',
      scope:['scope-fixture'],criteria:[{id:'delivery',text:'Return the exact text'}],requiresConfirmation:false});
    assert.equal(run.tasks.length,0);
    const action={action:'dispatch',workId,tasks:[{
      id:'scope-fixture-task',goal:'Return the text. No tools.',access:'read',dependsOn:[],
      acceptance:['Return the exact text'],scope:['纯文本回复，禁止使用工具或读写文件'],
      execution:{app:'codex',model:model.id,effort:'',input:'Return marker'},
      cost:{reason:'A short fixture',sources:[run.capabilities.find(row=>row.app==='codex').id]},
      worker:{workerId:null,label:'Scope fixture',reason:'Only return marker'},
    }]};
    await assert.rejects(invoke(action),error=>error.feedback?.field==='task.scope'&&error.feedback.expected.allowed[0]==='scope-fixture');
    action.tasks[0].scope=[];
    await assert.rejects(invoke(action),error=>error.feedback?.field==='task.scope');
    assert.equal(run.tasks.length,0);
    assert.equal(plan.dispatchScope.action,'dispatch');
    assert.deepEqual(plan.dispatchScope.allowed,['scope-fixture']);
    action.tasks[0].scope=plan.dispatchScope.allowed;
    const receipt=await invoke(action);
    assert.equal(run.tasks.length,1);
    assert.equal(run.attempts[0].status,'queued');
    assert.equal(receipt.tasks[0].attemptId,run.attempts[0].id);
  } finally { await runner.dispose();remove(); }
});

test('Codex Fusion rejects an editor-remote Worker before creating an attempt', { skip: rollback }, () => {
  const { run, actor } = fixtureRun('fixture-editor-remote');
  const invoke = action => applyFusionControl(run, action, { ...actor, requestId: randomUUID() });
  const { workId } = invoke({ action: 'create_work', title: 'Fixture', goal: 'Return a marker',
    project: { root: '/remote/project', host: 'fixture-ssh' } });
  invoke({ action: 'plan', workId, summary: 'Return a marker', scope: ['.'], criteria: [{ id: 'marker', text: 'Marker' }],
    requiresConfirmation: false });
  const task = { id: 'remote-codex', goal: 'Return a marker', scope: ['.'], access: 'read', dependsOn: [], acceptance: ['Marker'],
    execution: { app: 'codex', model: model.id, effort: '', input: '' },
    worker: { workerId: null, label: 'Fixture', reason: 'Use Codex' } };
  assert.throws(() => invoke({ action: 'dispatch', workId, tasks: [task] }), /目标机器的 Remote Agent/);
  assert.equal(run.attempts.length, 0);
});

async function prepareWork(invoke) {
  const { workId } = await invoke({ action: 'create_work', title: 'fixture work', goal: 'Complete each test child' });
  const plan = await invoke({ action: 'plan', workId, summary: 'Return a short fixture result', scope: ['.'],
    criteria: [{ id: 'answer', text: 'Read back the same marker' }], requiresConfirmation: false });
  assert(plan.confirmed);
  return workId;
}

test('Fusion lists native effort IDs and records the same ID when dispatch accepts a unique label', async () => {
  const { run, actor } = fixtureRun('fixture-effort-catalog');
  const app = 'cursor', model = 'fixture-model';
  const snapshot = { id: 'effort-catalog', app, available: true, models: [{ model, label: 'Fixture model',
    efforts: [{ id: 'high', label: 'High' }, { id: 'extra-high', label: 'Extra High' },
      { id: 'first-low', label: 'Low' }, { id: 'second-low', label: 'Low' }] }] };
  fusionState.commit(run, next => { next.capabilities.push(snapshot); });
  const invoke = action => applyFusionControl(run, action, { ...actor, requestId: randomUUID() });
  const options = invoke({ action: 'list_models', app }).models[0].efforts;
  assert.deepEqual(options, ['high', 'extra-high', 'first-low', 'second-low']);
  const workId = await prepareWork(invoke);
  const task = (id, effort) => ({
    id, goal: 'Return ' + id, access: 'write', scope: ['.'], acceptance: ['Read back the marker'], dependsOn: [],
    execution: { app, model, effort, input: '' },
    cost: { reason: 'Use the fixture catalog', sources: [snapshot.id] },
    worker: { workerId: null, label: id, reason: 'Use the configured native effort.' },
  });
  const dispatch = (...tasks) => invoke({ action: 'dispatch', workId, tasks });
  assert.throws(() => dispatch(task('ambiguous', 'Low')), { code: 'native_setting_not_available' });
  assert.throws(() => dispatch(task('unknown', 'HIGH')), { code: 'native_setting_not_available' });
  assert.equal(run.attempts.length, 0);
  dispatch(task('native-id', options[0]), task('legacy-label', 'Extra High'));
  assert.deepEqual(run.assignments.map(row => row.effort), ['high', 'extra-high']);
  assert.deepEqual(run.attempts.map(row => row.effort), ['high', 'extra-high']);
});

async function dispatchTask(invoke, run, workId, app, taskId, workerId = null) {
  const snapshot = run.capabilities.find(row => row.app === app && row.available);
  const { tasks: [dispatch] } = await invoke({ action: 'dispatch', workId, tasks: [{
    id: taskId, goal: 'Return ' + taskId, access: 'read', scope: ['.'], acceptance: ['Read back the same marker'], dependsOn: [],
    execution: { app, model: model.id, effort: '', input: '' },
    cost: { reason: 'One small fixture response', sources: [snapshot.id] },
    worker: { workerId, label: 'shared fixture worker', reason: 'Verify precise result binding.' },
  }] });
  return dispatch;
}


const device = addDevice('Fusion fixture', { publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey
  .export({ format: 'der', type: 'spki' }).toString('base64url') }).device;
const mcpTaskId = randomUUID();
fs.writeFileSync(path.join(ledger, mcpTaskId + '.json'), JSON.stringify({
  task_id: mcpTaskId, device: device.id, app: 'opencode', thread_id: 'fixture-mcp-holder', window_id: 'opencode',
  project: root, project_scope: root, state: 'RUNNING', prompt: 'Fixture capacity holder', updated: Date.now(),
}));
const historicalTasks = [
  { state: 'UNKNOWN', thread_id: 'fixture-mcp-unknown' },
  { state: 'UNKNOWN', thread_id: 'fixture-mcp-isolated', dispatch_isolation: { status: 'occupied' } },
  { state: 'COMPLETED', thread_id: 'fixture-mcp-completed' },
].map(row => ({
  task_id: randomUUID(), device: device.id, app: 'opencode', window_id: 'opencode',
  project: root, project_scope: root, prompt: 'Fixture historical task', updated: Date.now(), ...row,
}));
for (const row of historicalTasks) {
  fs.writeFileSync(path.join(ledger, row.task_id + '.json'), JSON.stringify(row));
}
seedExistingLedger(path.join(home, '.agent-remote'), store => {
  store.task(JSON.parse(fs.readFileSync(path.join(ledger, mcpTaskId + '.json'), 'utf8')));
  historicalTasks.forEach(row => store.task(row));
});
const core = await createFixture({ transport: 'stdio', fixtureHome: home });
saveConfig({ dispatchConcurrencyByApp: { opencode: 3 } });
const rustEvents = await createRustTaskEvents({ request: core.call });
test.after(async () => {
  rustEvents.close();
  await core.close();
});
fusionRuntime.initialize({ adapterRegistry: UI_AGENT_REGISTRY });

test('Fusion can bind sessions from historical MCP tasks but rejects an exactly claimed session', { skip: rollback }, async () => {
  const { run } = fixtureRun('fixture-a4');
  const bindWorker = threadId => fusionState.commit(run, next => {
    next.bindings.push({ id: randomUUID(), role: 'worker', app: 'opencode', windowId: 'opencode', threadId, project });
  });
  for (const row of historicalTasks) {
    bindWorker(row.thread_id);
    const { task } = await core.call('get_task', { task_id: row.task_id, mcp_v3: true, observe: false,
      authority: { principal_id: 'fusion-fixture', device_id: device.id, computer_id: 'fixture',
        authorization_ref: 'fixture', action: 'get_task' } });
    assert.equal(task.state, row.state);
  }
  assert.throws(() => bindWorker('fixture-mcp-holder'), { message: 'native_session_claimed' });
  assert.deepEqual(run.bindings.filter(row => row.role === 'worker').map(row => row.threadId),
    historicalTasks.map(row => row.thread_id));
});

test('production OpenCode Fusion worker uses its own Worker capacity and isolates concurrent attempts of one worker', async () => {
  const sessions = new Map(), prompts = new Map(), archived = [], events = [];
  const originalRequest = openCode.client.request, originalMessages = openCode.client.messages;
  const previousConnected = openCode.connected, previousModel = openCode.defaultModel;
  let runner;
  openCode.connected = true;
  openCode.defaultModel = model.id;
  openCode.client.messages = async id => {
    assert(sessions.has(id));
    return { rows: [] };
  };
  openCode.client.request = async (resource, { directory, method = 'GET', body } = {}) => {
    if (resource === '/config/providers') {
      assert.equal(directory, root);
      return { providers: [{ id: 'fixture', name: 'Fixture', models: { echo: { id: 'echo', name: 'Echo' } } }] };
    }
    if (resource === '/session' && method === 'POST') {
      assert.equal(directory, root);
      const id = 'ses_' + randomUUID();
      const row = { id, directory: root, title: body.title, time: { created: Date.now(), updated: Date.now() } };
      sessions.set(id, row);
      return structuredClone(row);
    }
    if (resource === '/question/fixture-unconfirmed/reply' && method === 'POST') {
      assert.deepEqual(body, { answers: [['fixture']] });
      return false;
    }
    const [, id, suffix] = /^\/session\/([^/]+)(.*)$/.exec(resource) || [];
    if (id === 'status') return Object.fromEntries(openCode.statuses);
    const session = sessions.get(id);
    assert(session, 'unexpected fixture request: ' + resource);
    assert.equal(directory, root);
    if (!suffix && method === 'GET') return structuredClone(session);
    if (!suffix && method === 'PATCH') {
      if (body.time?.archived) {
        assert(!session.time.archived);
        session.time.archived = body.time.archived;
        archived.push(id);
      } else {
        assert(body.permission.some(row => row.permission === 'bash' && row.action === 'deny'));
      }
      return structuredClone(session);
    }
    if (suffix !== '/prompt_async' || method !== 'POST') assert.fail('unexpected ' + method + ' ' + resource);
    assert(!prompts.has(id) || openCode.statuses.get(id)?.type === 'idle', 'submission entered an occupied native session');
    assert.equal(body.model.providerID + '/' + body.model.modelID, model.id);
    const task = /Return (first|second|third)/.exec(body.parts[0].text)?.[1];
    assert(task, 'missing original task marker');
    prompts.set(id, { task, messageId: body.messageID });
    openCode.apply({ type: 'session.status', properties: { sessionID: id, status: { type: 'busy' } } });
    openCode.apply({ type: 'message.updated', properties: { info: { sessionID: id, id: body.messageID, role: 'user',
      model: body.model, time: { created: Date.now() } } } });
    return {};
  };
  const stopEvents = subscribeTaskEvents({
    wants: event => event.owner === device.id,
    publish: event => events.push(event),
  });
  const { run, actor } = fixtureRun(device.id);
  runner = fusionRuntime.runner(run);
  const invoke = (action, native = actor) => runner.control(action, { ...native, requestId: randomUUID() });
  const attempts = () => run.attempts.filter(row => row.kind === 'task');
  const readCapacity = () => listDispatchCapacity(device, 'opencode').capacity[0];
  const fixtureConfig = readConfig();
  saveConfig({ ...fixtureConfig, fusionWorkerConcurrency: 2 });
  try {
    const initial = await readCapacity();
    assert.equal(initial.in_use, 1);
    assert(initial.holders.flatMap(group => group.entries).some(holder => holder.source === 'mcp' && holder.task_id === mcpTaskId));
    assert(initial.sources.some(source => source.source === 'fusion'));
    assert.equal(dispatchCapacity('codex').inUse, 0);
    await assert.rejects(invoke({ action: 'list_models', app: 'opencode' }, { ...actor, threadId: 'foreign-main' }), /真实原生轮次/);
    await invoke({ action: 'list_models', app: 'opencode' });
    const workId = await prepareWork(invoke);
    const first = await dispatchTask(invoke, run, workId, 'opencode', 'first');
    await waitFor(() => attempts().find(row => row.id === first.attemptId && row.submission === 'accepted'), 'first native receipt');
    const workerView = await invoke({ action: 'read_workspace', input: JSON.stringify({ view: 'worker', id: first.workerId }) });
    runner.commit(next => recordFusionReceipt(next, { ...actor, requestId: 'fixture-read-delivered' }, workerView));
    const second = await dispatchTask(invoke, run, workId, 'opencode', 'second', first.workerId);
    assert.equal(second.workerId, first.workerId);
    await waitFor(() => attempts().filter(row => row.submission === 'accepted').length === 2, 'two native receipts');
    const [a, b] = attempts();
    const getBinding = attempt => run.bindings.find(row => row.id === attempt.bindingId);
    assert.notEqual(a.bindingId, b.bindingId);
    assert.notEqual(a.native.threadId, b.native.threadId);
    assert.equal(a.submitIntent.requestId, first.attemptId);
    assert.equal(b.submitIntent.requestId, second.attemptId);
    assert.equal(getBinding(a).id, a.bindingId);
    assert.equal(getBinding(b).id, b.bindingId);
    assert.deepEqual([prompts.get(a.native.threadId).task, prompts.get(b.native.threadId).task], ['first', 'second']);
    const full = await readCapacity();
    assert.equal(full.in_use, 1);
    assert.equal(full.fusion_workers.in_use, 2);
    assert.equal(full.fusion_workers.remaining_slots, 0);
    const holders = dispatchCapacity('opencode', { details: true, pool: 'fusion' }).holders.flat();
    for (const attempt of [a, b]) assert(holders.some(holder => holder.source === 'fusion'
      && holder.id === attempt.id && holder.threadId === attempt.native.threadId));
    const third = await dispatchTask(invoke, run, workId, 'opencode', 'third', first.workerId);
    await waitFor(() => events.some(row => row.runId === run.id && row.attemptId === third.attemptId && row.name === 'task.blocked'),
      'capacity block event');
    assert.equal(attempts()[2].status, 'queued');
    assert.equal(prompts.size, 2);
    const tidA = a.native.threadId, tidB = b.native.threadId;
    const questionId = 'fixture-unconfirmed';
    openCode.apply({ type: 'question.asked', properties: { id: questionId, sessionID: tidA,
      questions: [{ header: 'Fixture', question: 'Confirm?', options: [{ label: 'fixture' }] }] } });
    const question = { kind: 'opencodeQuestion', id: questionId, bindingId: a.bindingId, answers: [['fixture']] };
    await assert.rejects(runner.agent.nativeAction(run, a.id, question, 'fixture-answer-unconfirmed'));
    assert(run.effects.some(row => row.kind === 'native-input' && row.data.attemptId === a.id
      && row.data.requestId === 'fixture-answer-unconfirmed' && row.status === 'outcomeUnknown'));
    assert(openCode.questions.has(questionId));
    openCode.apply({ type: 'question.rejected', properties: { requestID: questionId, sessionID: tidA } });
    openCode.apply({ type: 'session.error', properties: { sessionID: tidA, error: { data: { message: 'fixture native error' } } } });
    await waitFor(() => attempts()[0].status === 'failed', 'first attempt failed');
    assert.equal(attempts()[1].status, 'running');
    const c = await waitFor(() => attempts().find(row => row.id === third.attemptId && row.submission === 'accepted'),
      'original queued attempt refilled');
    assert.equal(c.submitIntent.requestId, third.attemptId);
    assert.equal(prompts.get(c.native.threadId).task, 'third');
    assert.notEqual(c.native.threadId, tidB);
    const complete = (attempt, text) => {
      const sessionID = attempt.native.threadId, assistant = 'assist-' + randomUUID();
      openCode.apply({ type: 'message.updated', properties: { info: { sessionID, id: assistant, role: 'assistant',
        parentID: attempt.native.messageId, time: { created: Date.now(), completed: Date.now() }, finish: 'stop' } } });
      openCode.apply({ type: 'message.part.updated', properties: { part: { sessionID, messageID: assistant,
        id: 'part-' + randomUUID(), type: 'text', text } } });
      openCode.apply({ type: 'session.idle', properties: { sessionID } });
    };
    complete(b, 'SECOND_EXACT');
    await waitFor(() => attempts()[1].status === 'awaiting_review', 'second completed');
    assert.equal(attempts()[1].result.text, 'SECOND_EXACT');
    assert.equal(readCapacity().fusion_workers.in_use, 1);
    complete(c, 'THIRD_EXACT');
    await waitFor(() => attempts()[2].status === 'awaiting_review', 'third completed');
    assert.equal(attempts()[2].result.text, 'THIRD_EXACT');
    assert.equal(readCapacity().in_use, 1);
    assert.equal(readCapacity().fusion_workers.in_use, 0);
    const readback = [];
    FUSION_OWNER.fusionRead.call({ deviceId: device.id, emit: value => readback.push(value) },
      { runId: run.id, requestId: 'fixture-result' });
    assert(readback.some(message => message.runId === run.id && message.run.workflow.tasks.some(task =>
      task.attempt_id === b.id && task.result === 'SECOND_EXACT' && task.status === 'awaiting_review')));
    const terminal = events.filter(event => event.runId === run.id && ['task.failed', 'task.completed'].includes(event.name));
    assert.equal(terminal.length, 3);
    for (const attempt of attempts()) {
      const event = terminal.find(value => value.attemptId === attempt.id);
      assert.deepEqual([event.source, event.app, event.project, event.taskId, event.threadId, event.nativeMessageId, event.nativeTurnId],
        ['fusion', 'opencode', root, attempt.taskId, attempt.native.threadId, attempt.native.messageId, attempt.native.turnId]);
    }
    if (!rollback) {
      const misbound = { ...attempts()[1], bindingId: a.bindingId };
      assert.equal(fusionTaskEvent(run, misbound, 'completed', 'completed', 'wrong'), undefined);
    }
  } finally {
    stopEvents();
    saveConfig(fixtureConfig);
    runner.closed = true;
    runner.agent.dispose();
    try {
      for (const [id, session] of sessions) {
        const binding = run.bindings.find(row => row.threadId === id);
        if (!session.time.archived) await fusionOpenCode.cleanup(runner.agent, { native: identity('opencode', id) });
        if (binding) assert.equal(binding.app, 'opencode');
      }
      assert.deepEqual(archived.sort(), [...sessions.keys()].sort());
      console.log('Archived fixture-owned OpenCode IDs:', archived.join(', '));
    } finally {
      openCode.client.request = originalRequest;
      openCode.client.messages = originalMessages;
      openCode.connected = previousConnected;
      openCode.defaultModel = previousModel;
    }
  }
});


test('Codex Fusion matches a delayed write call by the original native thread and turn', { skip: rollback }, async () => {
  const { fusionMcp } = await importRoot('server/fusion/mcp.mjs');
  const { FUSION_TOOLS } = await importRoot('server/fusion/contract.mjs');
  const { run } = fixtureRun('delayed-native-codex-fusion');
  const threadId = run.bindings[0].threadId;
  const context = { app: 'codex', native: identity('codex', threadId) };
  const active = { id: 'main-turn', status: 'inProgress', items: [] };
  const args = { action: 'create_work', title: 'fixture', goal: 'fixture goal' };
  const item = { id: 'write-call', type: 'mcpToolCall', status: 'inProgress',
    server: 'ra-fusion', tool: 'ra_fusion', arguments: args };
  const thread = { id: threadId, cwd: root, turns: [active] };
  const originals = [fusionMcp.bind, codexBackend.withWriter, codexBackend.client.request, codexBackend.readNativeThread];
  let identify, reads = 0;
  fusionMcp.bind = async (_binding, options) => {
    identify = options.identify;
    return { config: { url: 'http://127.0.0.1:1/fixture' }, catalogRead: () => true, close: async () => {} };
  };
  codexBackend.withWriter = (_id, action) => action(thread);
  const ready = codexBackend.client.ready;
  codexBackend.client.ready = true;
  codexBackend.client.request = async (method, params) => {
    assert.equal(method, 'mcpServerStatus/list');
    assert.equal(params.threadId, threadId);
    assert.equal(params.serverName, 'ra-fusion');
    if (!params.cursor) return { data: [], nextCursor: 'second-page' };
    assert.equal(params.cursor, 'second-page');
    return { data: [{ name: 'ra-fusion', runtimeStatus: 'connected',
      tools: { ra_fusion: { name: 'ra_fusion' }, ra_fusion_read: { name: 'ra_fusion_read' } } }], nextCursor: null };
  };
  codexBackend.readNativeThread = async id => {
    assert.equal(id, threadId);
    reads++;
    return { ...thread, turns: [{ ...active, items: [item] }] };
  };
  codexBackend.threads.set(threadId, thread);
  codexBackend.writers.add(threadId);
  try {
    await backgroundCodex.bindController({}, context, run, { tools: FUSION_TOOLS, instructions: 'fixture' });
    const request = await identify({ tool: item.tool, arguments: args });
    assert.equal(reads, 1);
    assert.deepEqual(request, { id: 'write-call', params: { threadId, turnId: 'main-turn',
      callId: 'write-call', tool: 'ra_fusion', arguments: args } });
    codexBackend.readNativeThread = async () => ({ ...thread, turns: [{ ...active, id: 'replacement', items: [item] }] });
    await assert.rejects(identify({ tool: item.tool, arguments: args }), /原生轮次已切换/);
  } finally {
    await backgroundCodex.unbindController({}, context);
    [fusionMcp.bind, codexBackend.withWriter, codexBackend.client.request, codexBackend.readNativeThread] = originals;
    codexBackend.client.ready = ready;
    codexBackend.writers.delete(threadId);
    codexBackend.threads.delete(threadId);
  }
});
