import { internalMcpPacket } from './fixtures/internal-mcp.mjs';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const home = os.homedir();
assert(home.startsWith(import.meta.dirname + '/.test-'));
const root = fs.mkdtempSync(path.join(home, 'project-'));
globalThis.fetch = () => { throw Error('fixture forbids network'); };
globalThis.WebSocket = class { constructor() { throw Error('fixture forbids native CDP'); } };
const app = 'fixture-sixth', name = 'Fixture Sixth';
const windowId = 'fixture-native';
const sdkId = app + ':sdk', apiId = app + ':api';
const sessions = new Map(), created = new Set(), sequence = new Map(), archived = [];
const notices = new Set(), sends = [], reads = [];

function nativeKey({ transportId, threadId }) { return JSON.stringify([transportId, threadId]); }
function add(binding) {
  const next = (sequence.get(binding.transportId) || 0) + 1;
  sequence.set(binding.transportId, next);
  const threadId = 'same-native-id-' + next;
  const exact = { ...binding, threadId, nativeSessionId: threadId };
  const key = nativeKey(exact);
  const row = { binding: exact, turns: new Map() };
  created.add(key);
  sessions.set(key, row);
  return row;
}
function session(binding) {
  const row = sessions.get(nativeKey(binding));
  if (!row || row.binding.windowId !== binding.windowId
      || binding.projectPath && row.binding.projectPath !== binding.projectPath
      || binding.deviceId && row.binding.deviceId && binding.deviceId !== row.binding.deviceId)
    throw new TaskAdapterError('binding_mismatch', 'binding_mismatch');
  return row;
}
function archive(row) {
  const key = nativeKey(row.binding);
  assert(created.delete(key));
  assert(sessions.delete(key));
  archived.push({ transport: row.binding.transportId, id: row.binding.threadId });
}
function proof(kind, binding, turn = {}, extra) {
  return evidence(kind, binding, { nativeRequestId: turn.requestId, nativeMessageId: turn.messageId,
    nativeTurnId: turn.turnId, nativeQueueId: turn.queueId, queueId: turn.queueId, ...extra });
}
function observe(binding, input) {
  const row = session(binding);
  const rid = input.task?.native_request_id || input.args?.operation_id;
  reads.push({ binding, rid });
  const turn = row.turns.get(rid);
  if (!turn) return { state: 'idle', binding, observedAt: Date.now(), proof: proof('observation', binding) };
  const addressed = turn.wrongWindow ? { ...binding, windowId: 'foreign-window' } : binding;
  const result = { state: turn.state, binding: addressed, observedAt: Date.now(),
    nativeMessageId: turn.messageId, nativeTurnId: turn.turnId, nativeQueue: turn.state === 'queued',
    ...(turn.state === 'completed' ? { output: 'fixture task output' } : {}),
    activeTurn: turn.state === 'running' ? { nativeTurnId: turn.turnId } : undefined,
    queuePromotion: turn.promoted && { queueId: turn.wrongQueue ? 'different-queue' : turn.queueId,
      requestId: rid, nativeMessageId: turn.messageId, nativeTurnId: turn.turnId },
    proof: proof('observation', addressed, turn, { resultId: turn.resultId }),
  };
  if (turn.state === 'queued') result.state = 'idle';
  if (turn.wrongSource) result.proof.source = 'wrong:wire';
  return result;
}
function signal(row, fields) {
  for (const notify of notices) notify({ app, binding: row.binding, changed: true, ...fields });
}
const unavailable = () => { throw new TaskAdapterError('unsupported', 'native_operation_unsupported'); };
const task = {
  contractVersion: 1,
  ledger: { waitingEvidence: (_row, status) => status.approvalEvidence },
  async probeRuntime() {
    return { app, state: 'ready', sessions: [...sessions.values()].map(row => row.binding), observedAt: Date.now(),
      operations: { send: { available: true, status: 'supported' }, create_task: { available: true, status: 'supported' } } };
  },
  async listSessions(context, { routing, free } = {}) {
    const candidates = [...sessions.values()].filter(row => row.binding.deviceId === context.device.id);
    const ref = row => ({ ...row.binding, session: { busy: [...row.turns.values()].some(t => t.state === 'running') } });
    if (!routing) return { sessions: candidates.map(ref) };
    const selected = candidates.find(row => row.binding.transportId === sdkId && free({
      app, threadId: row.binding.threadId, windowId: row.binding.windowId, project: routing.project,
    }));
    return selected ? { sessions: [ref(selected)], route: { thread_id: selected.binding.threadId,
      sessionRoute: 'reused', reason: 'exact_tuple_queue', settings: { model: 'fixture', effort: '' } } } : { sessions: [] };
  },
  readSession(binding) { return { messages: [{ role: 'assistant', text: session(binding).binding.transportId }] }; },
  validateTask: ({ model }) => ({ model: model || 'fixture' }),
  planCreate(input, context) {
    return { input, binding: { bindingVersion: 1, app, windowId: input.window_id || undefined,
      transportId: input.window_id ? apiId : sdkId, projectPath: input.project, projectScope: input.project_scope, deviceId: context.device.id } };
  },
  createSession(plan, context) {
    context.auth.beforeCreate();
    const row = add(plan.binding);
    return { outcome: 'submitted', binding: row.binding, observedAt: Date.now(), proof: proof('creation', row.binding) };
  },
  verifyBinding(binding) {
    const row = session(binding);
    return { binding: row.binding, proof: proof('binding', row.binding) };
  },
  send(binding, input, context) {
    const row = session(binding), requestId = context.taskId || input.operation_id;
    assert(!row.turns.has(requestId), 'fixture detected a duplicate native send');
    const queued = input.when === 'queue';
    const turn = { requestId, state: queued ? 'queued' : 'running',
      messageId: queued ? undefined : 'message-' + requestId, turnId: queued ? undefined : 'turn-' + requestId,
      queueId: queued ? 'queue-' + requestId : undefined };
    row.turns.set(requestId, turn);
    context.auth?.beforeSubmit?.({ requestId, threadId: binding.threadId, method: 'fixture.send', messageId: turn.messageId });
    sends.push({ binding, requestId, operation: context.operationId });
    return { outcome: 'submitted', binding: row.binding, observedAt: Date.now(), nativeRequestId: requestId,
      nativeMessageId: turn.messageId, nativeTurnId: turn.turnId, nativeQueueId: turn.queueId, queued,
      proof: proof('submission', row.binding, turn) };
  },
  steer(binding, input, context) { return this.send(binding, input, context); },
  readProgress: observe, reconcile: observe, verifyCancel: observe,
  prepareCancel: unavailable, cancel: unavailable,
  prepareApproval: unavailable, approve: unavailable, prepareQuestion: unavailable, answerQuestion: unavailable,
  subscribeSignals(_context, notify) { notices.add(notify); return () => notices.delete(notify); },
  readQueue(binding) { return { queued: [...session(binding).turns.values()].filter(turn => turn.state === 'queued').map(turn => turn.queueId) }; },
  queueAction(binding, args) {
    assert.equal(args.queue_action, 'read');
    const queued = [...session(binding).turns.values()].find(turn => turn.queueId === args.queue_id);
    return { found: !!queued, queue_id: args.queue_id };
  },
  readSettings(binding) { return { source: session(binding).binding.transportId, model: 'fixture' }; },
  updateSettings(binding) { return { source: session(binding).binding.transportId, state: 'CONFIRMED' }; },
  manageSession(binding, args) {
    if (args.action === 'session_actions') return { actions: ['archive'] };
    assert.equal(args.session_action, 'archive');
    archive(session(binding));
    return { state: 'CONFIRMED' };
  },
};
const fusion = {
  app, name, kind: 'api', transport: apiId, windowId, controller: false, worker: true,
  connected: async () => true,
  models: async () => [{ id: 'fixture/model', label: 'Fixture', efforts: [] }],
  create(_agent, _context, spec) {
    spec.beforeCreate();
    const { binding } = add({ app, transportId: apiId, windowId, projectPath: spec.root });
    spec.onCreated(binding.threadId, spec.root);
    return this.identity(binding);
  },
  identity(binding) {
    return { app, threadId: binding.threadId, cwd: binding.projectPath, host: '', roots: [{ root: binding.projectPath }] };
  },
  open(binding) {
    const row = session({ transportId: apiId, windowId, threadId: binding.threadId, projectPath: binding.project.root });
    return { app, backend: windowId, page: { id: windowId }, native: this.identity(row.binding), row };
  },
  info(_agent, _context, key) { return key === 'sendError' ? null : { model: 'fixture/model', effort: '' }; },
  prepareTask() { return randomUUID(); },
  status() { return { state: { busy: false } }; },
  readTurn(_agent, { row }, { id } = {}) {
    return row.fusionTurn && (!id || id === row.fusionTurn.id) ? row.fusionTurn : { threadId: row.binding.threadId, ids: [] };
  },
  submit(_agent, { row }, value, beforeSubmit) {
    beforeSubmit();
    row.fusionTurn = { threadId: row.binding.threadId, id: value.messageId, turnId: 'fusion-' + value.requestId,
      ids: [value.messageId], completed: true, ended: true, text: 'fixture Fusion output' };
  },
  subscribe() { return () => {}; },
  stop: unavailable, interaction: unavailable,
  content(_agent, { row }) { return { thread: row.binding.threadId }; },
  cleanupState(_agent, { native }) { return { exists: true, running: false, context: native }; },
  cleanup(_agent, { row }) { archive(row); return { confirmed: true, action: 'archive' }; },
};
const inject = (source, marker, entry) => {
  assert.equal(source.split(marker).length, 2);
  return source.replace(marker, entry + marker);
};
globalThis[Symbol.for('ra.final.fixture')] = { task, fusion };
registerHooks({ load(url, context, next) {
  const module = next(url, context);
  if (url.endsWith('/server/agents/definitions.mjs')) return { ...module, source: inject(String(module.source),
    ']);\n\nexport function executionAgentIds', `  { id: '${app}', name: '${name}', role: 'executor',
      ui: { kind: 'headless', capabilities: {} },
      task: { order: 5, catalogOrder: 5, transports: { sdk: '${sdkId}', api: '${apiId}' }, createTransport: '${sdkId}',
        addressing: { sdk: { windowless: true, identityScope: 'transport' },
          api: { windowId: '${windowId}', create: true, identityScope: 'transport' } }, submissionModes: ['idle','queue','now'],
        capabilities: { nativeQueue: true, taskQueue: true, steer: true, readSettings: true, updateSettings: true, manageSession: true } },
      fusion: { kind: 'api', routes: { api: { transport: '${apiId}', windowId: '${windowId}', controller: false, worker: true } } },
    },\n`) };
  if (url.endsWith('/server/agents/registry.mjs')) return { ...module, source: inject(String(module.source),
    '  fusion: { implementation: fusion },', `  '${app}': { task: globalThis[Symbol.for('ra.final.fixture')].task,
      fusion: { api: globalThis[Symbol.for('ra.final.fixture')].fusion } },\n`) };
  return module;
}});
const load = file => import('../../' + file);
const { evidence, TaskAdapterError } = await load('server/integrations/ra-mcp/task-adapter.mjs');
const { getAgent, getFusionProvider, getTaskAdapter } = await load('server/agents/registry.mjs');
const { FusionRunner } = await load('server/fusion/runner.mjs');
const { fusionState, fusionProject, newFusionRun } = await load('server/fusion/state.mjs');
const { dispatchCompact } = await load('server/integrations/ra-mcp/compact.mjs');
const { runTool } = await load('server/integrations/ra-mcp/tools.mjs');
const { pendingOutboundEvents, getStoredTask } = await load('server/integrations/ra-mcp/tasks.mjs');
const { connectNativeTaskSignals } = await load('server/agent/native-task-signals.mjs');
const { addDevice } = await load('lib/auth.mjs');
fusionState.initialize();
const device = addDevice('Final sixth fixture', { publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey
  .export({ format: 'der', type: 'spki' }).toString('base64url') }).device;
const grant = { device, scope: 'ra:read ra:control', client: 'final-sixth-fixture' };
const fake = { client: { on() {}, off() {} }, subscribe() { return () => {}; } };
const disconnect = connectNativeTaskSignals(fake, fake);
test.after(() => {
  disconnect();
  assert.equal(created.size, 0);
  console.log('Archived fixture bindings:', JSON.stringify(archived));
});
async function call(side, action, params) {
  if (side === 'control' && params.operation_id === undefined && params.client_request_id === undefined)
    params = { ...params, client_request_id: randomUUID() };
  const packet = side.startsWith('internal-') ? await internalMcpPacket(runTool, grant, side, action, params)
    : await dispatchCompact(grant, 'ra_' + side, { action, params });
  return { error: packet.isError, value: JSON.parse(packet.content[0].text) };
}
async function ok(...args) {
  const result = await call(...args);
  assert(!result.error, args[1] + ': ' + JSON.stringify(result.value));
  return result.value;
}
const get = task_id => ok('read', 'get_task', { task_id });
const ledger = task_id => getStoredTask(device, task_id);
const submit = (client_request_id, fields = {}) => ok('control', 'submit_task', {
  app, project_path: root, prompt: 'Fixture task', client_request_id, detail: true, ...fields,
});
const sdkAddress = thread_id => ({ app, project_path: root, thread_id });
const apiAddress = thread_id => ({ app, window_id: windowId, thread_id });
async function until(test, label) {
  const deadline = Date.now() + 1600;
  while (Date.now() < deadline) {
    const found = test();
    if (found) return found;
    await delay(10);
  }
  assert.fail('timed out: ' + label);
}
function finish(row, requestId) {
  const turn = row.turns.get(requestId);
  turn.state = 'completed';
  turn.resultId = 'result-' + requestId;
  return turn;
}

test('sixth production Registry loads two address forms, exact signal scope and shared native queue receipts', async () => {
  try {
    assert.equal(getAgent(app).task, getTaskAdapter(app));
    assert.equal(getAgent(app).ui, null);
    assert.equal(getFusionProvider(app), fusion);
    assert.equal(notices.size, 1);
    const invalid = await call('control', 'submit_task', { app, project_path: root, prompt: 'invalid',
      window_id: 'foreign-window', thread_id: 'same-native-id-1', client_request_id: 'invalid-address' });
    assert(invalid.error);
    assert.equal(sends.length, 0);
    const sdk = await submit('sixth-sdk', { session_policy: 'new' });
    const api = await submit('sixth-api', { window_id: windowId });
    assert.equal(sdk.state, 'ACKNOWLEDGED');
    assert.equal(api.state, 'ACKNOWLEDGED');
    const raw = sdk.result.thread_id;
    assert.equal(raw, api.result.thread_id);
    const sdkRow = sessions.get(nativeKey({ threadId: raw, transportId: sdkId }));
    const apiRow = sessions.get(nativeKey({ threadId: raw, transportId: apiId }));
    assert.equal((await ok('read', 'read_session', sdkAddress(raw))).messages[0].text, sdkId);
    assert.equal((await ok('read', 'read_session', apiAddress(raw))).messages[0].text, apiId);
    assert.equal((await ok('read', 'read_session', { view: 'settings', ...sdkAddress(raw), kind: 'model' })).source, sdkId);
    assert.equal((await ok('control', 'set_session_setting', { ...sdkAddress(raw), kind: 'model', value: 'fixture' })).state, 'CONFIRMED');
    const catalog = await ok('read', 'list_app_capabilities', {});
    assert(catalog.apps[app].available && catalog.ready);
    assert((await ok('internal-read', 'list_agents', {})).agents.some(agent => agent.app === app && agent.ready));
    assert.equal((await ok('read','list_sessions',{app})).sessions.length, 2);
    const capacity = (await ok('internal-read','list_dispatch_capacity',{app, detail: true})).capacity[0];
    assert.equal(capacity.in_use, 2);
    assert.equal(capacity.holders.flatMap(group => group.entries).filter(holder => holder.thread_id === raw).length, 2);

    await delay(25);
    const first = finish(apiRow, api.task_id), before = reads.length;
    signal(sdkRow, { nativeRequestId: api.task_id, nativeMessageId: first.messageId });
    signal(apiRow, { nativeRequestId: sdk.task_id, nativeMessageId: first.messageId });
    await delay(25);
    assert.equal(reads.length, before);
    first.wrongSource = true;
    signal(apiRow, { nativeRequestId: api.task_id, nativeMessageId: first.messageId });
    await delay(25);
    assert.equal(ledger(api.task_id).state, 'ACKNOWLEDGED');
    first.wrongSource = false;
    first.wrongWindow = true;
    assert.equal((await get(api.task_id)).state, 'ACKNOWLEDGED');
    first.wrongWindow = false;
    signal(apiRow, { nativeRequestId: api.task_id, nativeMessageId: first.messageId, nativeTurnId: first.turnId });
    const settled = await until(() => ledger(api.task_id).state === 'COMPLETED' && ledger(api.task_id), 'exact addressed signal completes task');
    assert.equal(settled.native_result_id, first.resultId);
    assert.equal(ledger(sdk.task_id).state, 'ACKNOWLEDGED');

    const wrongContinue = await call('control','submit_task',{ ...sdkAddress(raw), prompt:'wrong continuation',
      continue_task_id: api.task_id, client_request_id:'sixth-invalid-continue' });
    assert(wrongContinue.error);
    const continued = await submit('sixth-continue', { continue_task_id: api.task_id });
    assert.equal(continued.result.window_id, windowId);
    assert.equal(continued.result.thread_id, raw);
    const continuedTurn = finish(apiRow, continued.task_id);
    signal(apiRow, { nativeRequestId:continued.task_id, nativeMessageId:continuedTurn.messageId });
    await until(() => ledger(continued.task_id).state === 'COMPLETED', 'original transport continuation');
    const queued = await submit('sixth-auto-queue', { when: 'queue' });
    assert.equal(queued.state, 'ACKNOWLEDGED');
    assert(queued.result.native_queued);
    assert(!queued.result.native_message_id);
    const queueId = queued.result.native_queue_id;
    assert.deepEqual((await ok('read','read_session',{ ...sdkAddress(raw), view: 'queue' })).queued, [queueId]);
    const turn = sdkRow.turns.get(queued.task_id);
    Object.assign(turn, { promoted:true, wrongQueue:true, state:'running', messageId:'promoted-message', turnId:0 });
    signal(sdkRow, { nativeQueueId:queueId, nativeRequestId:queued.task_id });
    await delay(25);
    assert(ledger(queued.task_id).native_queued);
    turn.wrongQueue = false;
    signal(sdkRow, { nativeQueueId:queueId, nativeRequestId:queued.task_id });
    await until(() => ledger(queued.task_id).state === 'RUNNING', 'exact queue-to-turn promotion');
    assert.equal(ledger(queued.task_id).native_turn_id, 0);
    assert.equal(ledger(queued.task_id).native_queue_id, queueId);
    assert.equal(ledger(queued.task_id).native_message_id, turn.messageId);
    finish(sdkRow, queued.task_id);
    signal(sdkRow, { nativeMessageId:turn.messageId, nativeTurnId:0, nativeRequestId:queued.task_id });
    await until(() => ledger(queued.task_id).state === 'COMPLETED', 'promoted task exact terminal');
    const evt = pendingOutboundEvents().filter(row => row.taskId === queued.task_id && row.name === 'task.completed');
    assert.equal(evt.length, 1);
    assert.equal(ledger(sdk.task_id).native_request_id, sdk.task_id);
    const steered = await ok('control','send_message',{ ...sdkAddress(raw), when:'now', message:'fixture windowless steer' });
    assert.equal(steered.result.state, 'ACKNOWLEDGED');
    assert.equal(sends.at(-1).binding.transportId, sdkId);
  } finally {
    for (const row of [...sessions.values()]) await ok('control', 'manage_session', {
      ...(row.binding.windowId ? apiAddress(row.binding.threadId) : sdkAddress(row.binding.threadId)), action:'archive',
    });
  }
});

test('the same sixth Registry entry executes a Fusion Worker using its separate Provider', async () => {
  const project = fusionProject(root);
  const main = { id:randomUUID(), app:'codex', role:'main', windowId:'fixture-main', threadId:'controller-' + randomUUID(), project };
  const run = fusionState.create({ ...newFusionRun(device.id, project, { app:'codex', effort:'' }),
    main: { app:'codex', windowId:main.windowId, bindingId:main.id }, bindings:[main] });
  const runner = new FusionRunner(run);
  const invoke = action => runner.control(action, { threadId:main.threadId, turnId:'main-turn', requestId:randomUUID() });
  try {
    await invoke({ action:'list_models', app });
    const { workId } = await invoke({ action:'create_work', title:'Fixture', goal:'Return fixture result' });
    await invoke({ action:'plan', workId, summary:'Run one worker', scope:['.'], criteria:[{ id:'result', text:'Read exact result' }],
      requiresConfirmation:false });
    const { tasks:[queued] } = await invoke({ action:'dispatch', workId, tasks:[{
      id:'sixth-fusion', goal:'Report isolated result', scope:['.'], access:'read', dependsOn:[], acceptance:['Read exact result'],
      execution:{ app, model:'fixture/model', effort:'', input:'' },
      cost:{ reason:'Fixture', sources:[run.capabilities.find(value => value.app === app).id] },
      worker:{ workerId:null, label:'Fixture Worker', reason:'Verify registered Provider' },
    }] });
    const result = await until(() => run.attempts.find(row => row.id === queued.attemptId && row.endedAt), 'sixth Fusion Provider completion');
    assert.equal(result.status, 'awaiting_review');
    assert.equal(result.result.text, 'fixture Fusion output');
    assert.equal(result.app, app);
    assert.equal(result.native.turnId, 'fusion-' + queued.attemptId);
    await runner.agent.cleanupBinding(run, run.bindings.find(binding => binding.id === result.bindingId));
  } finally {
    await runner.dispose();
    for (const row of [...sessions.values()]) archive(row);
  }
});
