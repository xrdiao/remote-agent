import { internalMcpPacket, nativeOperationResult } from './fixtures/internal-mcp.mjs';
import { taskWrites } from '../../server/integrations/ra-mcp/result-view.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
const load = relative => import(pathToFileURL(path.join(process.env.CANDIDATE, relative)).href);
import { setTimeout as delay } from 'node:timers/promises';

const home = os.homedir();
assert(home.startsWith(import.meta.dirname + '/.test-'));
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
const project = fs.mkdtempSync(path.join(home, 'project-'));
const app = 'cursor', windowId = 'cursor-window-fixture', ws = 'ws://fixture/cursor-page';
const rows = new Map(), calls = [], cleaned = [], owned = new Set();
const symbol = Symbol.for('ra.stage5.cursor.fixture');
let next = 0, scenario, paired, generation = 0, ackSdk = false;
const taskDirectory = path.join(home, '.agent-remote', 'ra-mcp-tasks-v1');
const ref = thread_id => ({ app, window_id: windowId, thread_id });
const taskFiles = () => fs.readdirSync(taskDirectory).filter(name => name.endsWith('.json'))
  .map(name => JSON.parse(fs.readFileSync(path.join(taskDirectory, name), 'utf8')));
const count = action => calls.filter(call => call.action === action).length;
const steerClicks = row => calls.filter(call => call.id === row.threadId && call.action === 'queueSteer' && !call.payload.phase)
  .map(call => call.payload.id);
function createSession() {
  const threadId = 'fixture-cursor-' + ++next;
  const row = { app, windowId, threadId, workspace: project, host: '', statusKnown: true, busy: false,
    waiting: '', title: 'fixture only', queue: [], history: [], turns: new Map(), state: 'idle' };
  rows.set(threadId, row);
  owned.add(threadId);
  return row;
}

function runFor(row, text, accepted = true) {
  const id = 'message-' + randomUUID(), generationId = 'generation-' + ++generation;
  const turn = { id, threadId: row.threadId, turnId: id, generationId, accepted, user: text,
    current: true, active: true, ended: false };
  row.turns.set(id, turn);
  row.current = turn;
  row.history.push({ k: 'human', i: id, t: text });
  row.state = 'running';
  return turn;
}

function finish(row, how, text = '') {
  const turn = row.current;
  Object.assign(turn, { active: false, ended: true, completed: how === 'completed',
    interrupted: how === 'interrupted', failed: how === 'failed', text,
    ...(how === 'failed' ? { error: 'native generation failed' } : {}) });
  row.request = null;
  row.state = 'idle';
  if (text) row.history.push({ k: 'assistant', i: 'assistant-' + turn.id, t: text });
}

const currentContext = row => row && ({ app, threadId: row.threadId, cwd: scenario?.nativeProject || project, host: '', roots: [{ root: project, host: '' }] });
function pendingFusion(row) {
  const request = row.request;
  return { state: { thread: row.threadId, nativeOwner: true, waitingToolIds: request ? [request.id] : [] },
    ...(request ? { requestBinding: { messageId: request.turn.id, generationId: request.turn.generationId, bubbleId: request.bubbleId },
      ...(request.kind === 'question' ? { questions: request.questions } : { items: [request.permission] }) } : {}) };
}

function fixtureSettingMenu(row, kind) {
  const choices = kind === 'model' ? [
    { id: 'cursor-test', label: 'Cursor Test' },
    { id: 'grok-4.7', nativeId: 'native-grok-id', label: 'Grok 4.7' },
  ] : [{ id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }];
  return { model: row.model || 'cursor-test', modelId: row.model || 'cursor-test', items: choices.map(item => ({
    ...item, checked: item.id === (row[kind] || (kind === 'model' ? 'cursor-test' : 'medium')),
  })) };
}

const cdpFor = row => ({
  wsUrl: scenario?.socket || ws,
  async evaluate(source) {
    const action = source.match(/\.nativeSessionAction\('cursor', "([^"]+)", '([^']+)', (\{.*\})\)$/s);
    if (action) {
      const [, id, name, raw] = action, payload = JSON.parse(raw);
      assert.equal(id, row.threadId);
      assert(owned.has(id));
      calls.push({ action: name, id, payload });
      if (name === 'send') {
        assert.equal(payload.requireActive, true);
        if (payload.steerGenerationId) {
          assert.equal(payload.when, 'queue');
          scenario.beforeSteerEnqueue?.();
          if (payload.steerGenerationId !== row.current?.generationId)
            return { dispatchRejected: 'native_turn_changed' };
        }
        if (scenario.tracked) assert(taskFiles().some(task => task.task_id === payload.requestId && task.thread_id === id
          && task.dispatch_boundary.request_id === payload.requestId && task.dispatch_boundary.phase === 'submitting'));
        if (payload.when === 'queue') {
          const queueId = 'queue-' + randomUUID();
          row.queue.push({ id: queueId, t: payload.text });
          if (payload.steerGenerationId) {
            row.steerEnqueue = { queueId, requestId: payload.requestId, runId: payload.steerGenerationId };
            return { queueId };
          }
        } else {
          const turn = runFor(row, payload.text, !scenario.late);
          if (scenario.late) turn.generationId = '';
          if (scenario.ambiguous) runFor(row, payload.text);
          if (scenario.end) finish(row, 'completed', 'native completion');
        }
        return true;
      }
      if (name === 'taskSetting') {
        assert.equal(payload.project, project);
        const menu = fixtureSettingMenu(row, payload.kind);
        const choice = menu.items.find(item => [item.id, item.nativeId, item.label].includes(payload.value));
        if (!choice) return { rejected: 'native_setting_not_available' };
        row[payload.kind] = choice.id;
        return { menu: fixtureSettingMenu(row, payload.kind) };
      }
      if (name === 'queueSteer') {
        const { id: queueId, requestId, runId, turnId, text, phase } = payload;
        const index = row.queue.findIndex(entry => entry.id === queueId);
        const item = row.queue[index];
        assert(item);
        assert.deepEqual(row.steerEnqueue, { queueId, requestId, runId });
        assert.equal(text, item.t);
        if (runId !== row.current?.generationId) return { reason: 'native_turn_changed', stillQueued: true };
        assert.equal(turnId, row.current.turnId);
        if (phase === 'hover') {
          scenario.onSteerHover?.();
          return { hover: { x: 5, y: 5 } };
        }
        if (phase === 'ready') return { ready: true };
        const { messageId = 'steered-' + randomUUID(), messageRequestId = '', isSteer = true,
          isOptimistic = false } = scenario.promoteSteer?.(item) || {};
        row.steer = { id: messageId, user: item.t, requestId: messageRequestId, isSteer, isOptimistic };
        const delivery = { kind: 'promoting_to_steer', injectionId: queueId, expectedRunId: runId, messageId };
        const receipt = { threadId: id, queueId, messageId, delivery };
        if (isOptimistic) item.delivery = delivery;
        else row.queue.splice(index, 1);
        if (isOptimistic || !isSteer || runId !== row.current.generationId)
          return { ...receipt, reason: 'native_steer_receipt_unconfirmed', stillQueued: isOptimistic };
        return { ...receipt, generationId: runId, messageRequestId };
      }
      if (name === 'stop') {
        if (payload.generationId !== row.current.generationId || payload.messageId !== row.current.id
            || payload.expectedPrompt !== row.current.user) return false;
        return ackSdk;
      }
      if (name === 'question' || name === 'permission') {
        const request = row.request;
        assert.equal(payload.generationId, request.turn.generationId);
        assert.equal(payload.messageId, request.turn.id);
        assert.equal(payload.id, request.id);
        assert.equal(payload.bubbleId, request.bubbleId);
        row.request = null;
        return true;
      }
      assert.fail('unknown native action ' + name);
    }
    if (source.endsWith(".nativeSessionInfo(\"cursor\", " + JSON.stringify(row.threadId) + ", 'context')")) return currentContext(row);
    if (source.endsWith(".nativeSessionInfo('cursor', " + JSON.stringify(row.threadId) + ", 'context')")) return currentContext(row);
    if (source.includes('human: (chat?.items || []).filter(it =>')) return { thread: row.threadId, draft: '',
      human: row.history.filter(item => item.k === 'human'), queued: row.queue };
    const nativeRead = source.slice(source.lastIndexOf('  return (async () => {'));
    if (nativeRead.includes('const generationId = data?.chatGenerationUUID')) {
      const { generationId, id: turnId } = row.current || {};
      return row.state === 'running' && { generationId, turnId };
    }
    const steer = nativeRead.match(/const thread = "[^"]+", id = ("[^"]+");/);
    if (steer) {
      const id = JSON.parse(steer[1]), bubble = row.steer;
      const queueId = JSON.parse(nativeRead.match(/const queueId = ("[^"]+"), queue =/)[1]);
      row.steerReads = (row.steerReads || 0) + 1;
      if (bubble?.id !== id || bubble.isOptimistic) return null;
      scenario.onSteerRead?.(bubble);
      return { threadId: row.threadId, messageId: id, user: bubble.user, requestId: bubble.requestId, isSteer: bubble.isSteer,
        queueConsumed: !row.queue.some(item => item.id === queueId || item.delivery?.messageId === id) };
    }
    const wanted = nativeRead.match(/const turn = await desktopTurnReceipt\(("[^"]*")/);
    if (wanted) {
      const id = JSON.parse(wanted[1]), turn = row.turns.get(id);
      if (nativeRead.includes('const fusion = await nativeSessionInfo')) {
        scenario.progressReads?.push(this.wsUrl);
        const stale = scenario.replaceSocketOnRead?.();
        return { turn: turn && { ...turn, ...(stale && { error: 'stale renderer failure' }) }, fusion: pendingFusion(row), ownsOutput: false };
      }
      return turn && { ...turn };
    }
    assert.fail('unknown native read ' + source.slice(-240));
  },
  async send(method, payload) {
    assert.equal(method, 'Input.dispatchMouseEvent');
    assert.deepEqual(payload, { type: 'mouseMoved', x: 5, y: 5 });
  },
});
const snapshot = async (id, wanted, request) => ({
  ready: !scenario?.unavailable, sessions: wanted && wanted !== app ? [] : [...rows.values()].filter(row =>
    (typeof request !== 'string' || request === row.threadId) && (!request?.threadId || request.threadId === row.threadId))
    .map(row => ({ ...row, busy: row.state === 'running', waiting: row.request?.kind || '' })),
});
let cursor, submitPromptKey;
const deps = {
  validDevice: async id => !!paired && id === paired.id,
  newRequestId: async () => randomUUID(),
  snapshot,
  nativeInfo: async () => ({ targets: scenario?.unavailable ? [] : [{ id: windowId, pageId: scenario?.targetWindow || windowId, app, ws: scenario?.socket || ws }],
    catalogReady: () => !scenario?.unavailable, connected: false }),
  projectMatches: (left, right) => left === right,
  readContext: async sel => currentContext(rows.get(sel.threadId)),
  sourceFor: row => ({ cdp: cdpFor(rows.get(row.threadId)) }),
  capabilities: () => ({ ...cursorCaps }),
  windowState: async () => ({ threadId: '', workspace: project, creationReady: !scenario?.creationUnavailable, host: '' }),
  routingTarget: async (_app, _project, requested) => {
    if (scenario.noModelPicker) return {};
    return requested.model ? { model: 'grok-4.7', effort: 'high' } : { model: 'cursor-test', effort: 'medium' };
  },
  readDesktopSetting: async (row, native, kind) => {
    const receipt = { context: currentContext(row), menu: fixtureSettingMenu(row, kind) };
    scenario.onSettingRead?.(row, native.targets[0].ws);
    return receipt;
  },
  desktopRoutingSettings: async row => ({ model: row.model || 'cursor-test', effort: row.effort || 'medium', statusKnown: true,
    busy: row.state === 'running', waiting: row.request ? 'approval' : '' }),
  prepareView: async (view, row) => {
    assert.equal(view.threadId, row.threadId);
    assert(owned.has(row.threadId));
    scenario.onPrepareView?.(view);
  },
  createOnView: async (_view, task, beforeCreate) => {
    beforeCreate();
    assert(taskFiles().some(record => record.task_id === task.task_id && record.dispatch_boundary.phase === 'creating'));
    const row = createSession();
    if (task.routing_settings) Object.assign(row, task.routing_settings);
    calls.push({ action: 'create', id: row.threadId });
    return { window_id: row.windowId, thread_id: row.threadId };
  },
  manageSession: async (_id, row, action) => {
    assert(owned.has(row.threadId));
    if (action === 'delete') {
      assert(rows.delete(row.threadId));
      cleaned.push(row.threadId);
    }
    return { actions: ['rename', 'archive', 'delete'], ok: true };
  },
  withSession: async (_id, client, fn) => fn({
    app, windowId, threadId: '', submitPromptKey,
    selectionKey() { return [app, windowId, this.threadId].join('|'); },
    async attach(req) {
      this.threadId = req.threadId;
      if (this.threadId) this.cdp = cdpFor(rows.get(this.threadId));
    },
    async pollChat() {
      client.send(JSON.stringify({ t: 'chat', sel: this.selectionKey(), chat: { queued: rows.get(this.threadId).queue } }));
    },
    async handle(packet) {
      assert.equal(packet.sel, this.selectionKey());
      const row = rows.get(this.threadId);
      if (packet.t === 'send') {
        if (scenario.rejectBusySend && packet.when === 'idle' && row.state === 'running')
          throw Object.assign(Error('session_busy_or_waiting'), { outcomeUnknown: false });
        this.sendNativeReceipt = {};
        const queued = await cursor.submitPrompt.call(this, false, false, packet.when, false,
          [], packet, [], packet.text, { cdp: this.cdp, thread: this.threadId });
        client.send(JSON.stringify({ t: 'sent', requestId: packet.requestId, sel: packet.sel, ...this.sendNativeReceipt, queued }));
        return;
      }
      if (packet.t === 'queue') {
        const index = row.queue.findIndex(entry => entry.id === packet.id);
        assert(index >= 0);
        calls.push({ action: 'queue:' + packet.action, id: packet.id, threadId: row.threadId });
        if (packet.action === 'edit') row.queue[index].t = packet.text;
        if (packet.action === 'send' || packet.action === 'remove') row.queue.splice(index, 1);
        return { queueId: packet.id };
      }
      assert.fail('unexpected UI transport packet ' + packet.t);
    },
  }),
};
const fixture = { deps, snapshot, readHistory: async row => ({ history_status: 'available',
  messages: row.history.map(item => ({ id: item.i, role: item.k === 'human' ? 'user' : 'assistant', text: item.t })) }) };
globalThis[symbol] = fixture;
const target = '[Symbol.for("ra.stage5.cursor.fixture")]';
registerHooks({ load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  if (!url.endsWith('.mjs')) return result;
  const replace = [
    ['/drivers/shared/desktop-task-runtime.mjs', 'async function createRealDeps() {', 'return globalThis' + target + '.deps;'],
    ['/server/overview.mjs', 'export async function mcpOverviewSnapshot(deviceId, app, { threadId, allowSession, rememberStatus = true } = {}) {',
      'return globalThis' + target + '.snapshot(deviceId, app, { threadId });'],
    ['/ra-mcp/session-history.mjs', 'export async function readSessionHistory(row, { limit = 30, before, summaryMetadata }) {',
      'return globalThis' + target + '.readHistory(row);'],
  ].find(([suffix]) => url.endsWith(suffix));
  if (!replace) return result;
  const [, marker, body] = replace;
  assert(String(result.source).includes(marker));
  return { ...result, source: String(result.source).replace(marker, marker + '\n  ' + body) };
}});
globalThis.fetch = () => { throw Error('fixture forbids live fetch'); };
globalThis.WebSocket = class { constructor() { throw Error('fixture forbids live CDP'); } };

const { dispatchCompact } = await load('server/integrations/ra-mcp/compact.mjs');
const nativeTaskReceipt = wire => ({ ...nativeOperationResult(readOperationRecord, wire), task_id: wire.task_id });
const { readOperationRecord } = await load('server/integrations/ra-mcp/operation-archive.mjs');
const { initializeDurableTaskDispatch, runTool } = await load('server/integrations/ra-mcp/tools.mjs');
const { getAgent, getTaskAdapter, getFusionProvider } = await load('server/agents/registry.mjs');
const { pendingOutboundEvents, getStoredTask } = await load('server/integrations/ra-mcp/tasks.mjs');
const { dispatchCapacity } = await load('server/agent/dispatch-capacity.mjs');
const { signalNativeTaskChange } = await load('server/agent/task-events.mjs');
const { sendNativeMessage, prepareNativeTaskQuestion } = await load('server/integrations/ra-mcp/native-apps.mjs');
const { fusionState } = await load('server/fusion/state.mjs');
({ adapter: cursor } = await load('server/drivers/cursor/ui.mjs'));
({ submitPromptKey } = await load('server/apps/capabilities/window-receipt.mjs'));
const cursorCaps = getAgent(app).ui.capabilities;
fusionState.initialize();
const { addDevice } = await load('lib/auth.mjs');
const addFixtureDevice = label => addDevice(label, { publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey
  .export({ format: 'der', type: 'spki' }).toString('base64url') }).device;
paired = addFixtureDevice('Step 3 Cursor owner');
const otherDevice = addFixtureDevice('Step 3 Cursor other device');
const access = { device: paired, scope: 'ra:read ra:control', client: 'cursor-fixture' };

async function rpc(side, action, params, caller = access) {
  // These fixtures exercise the explicitly selected desktop transport.
  if (params.app === app && ['create_task', 'submit_task'].includes(action)
      && !params.window_id && !params.thread_id && params.session_policy === 'new')
    params = { ...params, window_id: windowId };
  if (side === 'control' && params.operation_id === undefined && params.client_request_id === undefined)
    params = { ...params, client_request_id: randomUUID() };
  if (taskWrites.has(action) || action === 'operation_status') params = { ...params, detail: true };
  const result = side.startsWith('internal-') ? await internalMcpPacket(runTool, caller, side, action, params)
    : await dispatchCompact(caller, 'ra_' + side, { action, params });
  return { bad: !!result.isError, value: JSON.parse(result.content[0].text) };
}
async function good(...args) {
  const { bad, value } = await rpc(...args);
  assert(!bad, args[1] + ' ' + JSON.stringify(value));
  return value;
}
// Assert exact native evidence from the internal fresh read.
const get = task_id => good('internal-read', 'get_task', { task_id });
const submit = (client_request_id, prompt, extra = {}) => rpc('control', 'submit_task',
  { app, project_path: project, prompt, client_request_id, session_policy: 'new', ...extra });

function run(name, callback) {
  test(name, async () => {
    scenario = { tracked: true };
    ackSdk = false;
    try { await callback(); }
    finally {
      scenario = {};
      for (const id of owned) {
        await good('control', 'manage_session', { ...ref(id), action: 'delete' });
        owned.delete(id);
      }
    }
  });
}
test.after(() => console.log('Deleted only created fixture sessions:', cleaned.join(', ')));

run('Cursor submit_task queue waits for the exact session and submits the original task once', async () => {
  const stop = initializeDurableTaskDispatch(({ device, client }) => device === paired.id && client === access.client);
  try {
    scenario.rejectBusySend = true;
    const row = createSession();
    runFor(row, 'previous desktop turn');
    const status = (await good('read', 'list_app_capabilities', { app: 'cursor', detail: true, include_sessions: true })).apps.cursor;
    assert.deepEqual(status.task_submission_modes, ['idle', 'queue']);
    assert.equal(status.sessions.find(session => session.thread_id === row.threadId).sendable, false);
    const before = count('send'), creates = count('create');
    const input = { ...ref(row.threadId), project_path: project, prompt: 'queued Cursor task', when: 'queue',
      client_request_id: 'cursor-wait-for-idle' };
    const queued = await good('control', 'submit_task', input);
    assert.equal(queued.state, 'QUEUED');
    assert.equal(queued.result.waiting_reason, 'session_busy_or_waiting');
    assert.equal(queued.result.next_action, 'await_automatic_dispatch');
    assert.equal(queued.result.thread_id, row.threadId);
    assert.equal(queued.result.native_queue_id, undefined);
    const duplicate = await good('control', 'submit_task', input);
    assert.equal(duplicate.operation_id, queued.operation_id);
    assert.equal(duplicate.task_id, queued.task_id);
    assert.equal(count('send'), before);
    assert(!dispatchCapacity(app, { details: true }).holders.flat().some(holder => holder.taskId === queued.task_id));

    finish(row, 'completed', 'previous result');
    for (let i = 0; i < 120 && !getStoredTask(paired, queued.task_id).native_message_id; i++) await delay(50);
    const receipt = await good('read', 'operation_status', { operation_id: queued.operation_id });
    assert.equal(receipt.state, 'QUEUED');
    assert(['ACKNOWLEDGED', 'RUNNING'].includes(receipt.current_task.state));
    assert.equal(receipt.current_task.thread_id, row.threadId);
    assert.equal(receipt.current_task.native_message_id, row.current.id);
    assert.equal(receipt.current_task.native_generation_id, row.current.generationId);
    assert.equal(row.current.user, input.prompt);
    assert.equal(calls.filter(call => call.action === 'send').at(-1).payload.requestId, queued.task_id);
    finish(row, 'completed', 'queued Cursor result');
    assert.equal((await get(queued.task_id)).output, 'queued Cursor result');
    assert.equal((await good('control', 'submit_task', input)).task_id, queued.task_id);
    assert.equal(count('send'), before + 1);
    assert.equal(count('create'), creates);
  } finally { stop(); }
});

run('production Cursor Task registry routes create/read/send/progress with exact message and generation', async () => {
  const taskAdapter = getTaskAdapter(app);
  assert.notEqual(taskAdapter, getAgent(app).ui.adapter);
  assert.notEqual(taskAdapter, getFusionProvider(app, 'window'));
  const writes = count('send');
  const create = await good('internal-control', 'create_task', { app, project_path: project, prompt: 'first', session_policy: 'new' });
  assert.equal(count('send'), writes);
  assert.equal(count('create'), 0);
  const operation = await good('internal-control', 'start_task', { task_id: create.task_id });
  const ack = nativeTaskReceipt(operation);
  assert.equal(ack.state, 'ACKNOWLEDGED');
  assert.deepEqual(ack.approval_initialization, { thread_id: ack.thread_id, requested: null, actual: null,
    state: 'native_default', reason: 'native_approval_readback_unconfirmed' });
  assert.equal(ack.native_creation.transport, ws);
  assert.equal(ack.native_generation_id, rows.get(ack.thread_id).current.generationId);
  assert.equal(ack.native_message_id, rows.get(ack.thread_id).current.id);
  assert.equal(calls.findLast(item => item.action === 'send').payload.requestId, ack.task_id);
  assert.equal((await get(ack.task_id)).state, 'RUNNING');
  finish(rows.get(ack.thread_id), 'completed', 'cursor fixture output');
  assert.equal((await get(ack.task_id)).output, 'cursor fixture output');
  const external = createSession();
  external.host = 'fixture-remote';
  try {
    const listed = await good('read', 'list_sessions', { app });
    assert.deepEqual(listed.sessions.map(session => session.thread_id), [ack.thread_id]);
  } finally { external.host = ''; }
  assert.deepEqual((await good('read', 'read_session', ref(ack.thread_id))).messages.map(row => row.role), ['user', 'assistant']);
  const continued = await good('control', 'submit_task', { app, project_path: project, prompt: 'follow', continue_task_id: ack.task_id });
  assert.equal(continued.result.thread_id, ack.thread_id);
  assert.notEqual(continued.result.native_generation_id, ack.native_generation_id);
  finish(rows.get(ack.thread_id), 'completed', 'continued native output');
  assert.equal((await get(continued.task_id)).state, 'COMPLETED');
});

run('an explicit unsupported Cursor approval mode keeps native defaults and sends once', async () => {
  for (const mode of ['ask', 'approve_for_me']) {
    const writes = count('send');
    const id = 'approval-explicit-' + mode, prompt = 'use native defaults';
    const { bad, value } = await submit(id, prompt, { approval_mode: mode });
    assert(!bad, JSON.stringify(value));
    const task = nativeTaskReceipt(value);
    // B2 correction: unsupported explicit modes are advisory for Cursor, not a dispatch gate.
    assert.equal(task.state, 'ACKNOWLEDGED');
    assert.deepEqual(task.approval_initialization, { thread_id: task.thread_id, requested: mode, actual: null,
      state: 'native_default', reason: 'native_approval_mode_unsupported' });
    assert.equal(count('send'), writes + 1);
    assert.equal(calls.findLast(item => item.action === 'send').payload.requestId, task.task_id);
    const duplicate = await submit(id, prompt, { approval_mode: mode });
    assert(!duplicate.bad, JSON.stringify(duplicate.value));
    assert.equal(duplicate.value.task_id, task.task_id);
    assert.equal(count('send'), writes + 1);
    finish(rows.get(task.thread_id), 'completed', 'native default output');
    assert.equal((await get(task.task_id)).state, 'COMPLETED');
  }
});

run('Cursor creates with the native default when a fresh window has no model picker', async () => {
  scenario.noModelPicker = true;
  const creates = count('create'), sends = count('send');
  const { value } = await submit('cursor-native-model-default', 'use the native model', { approval_mode: 'ask' });
  const task = nativeTaskReceipt(value);
  assert.equal(task.state, 'ACKNOWLEDGED');
  assert.equal(task.native_creation.model_unconfirmed, true);
  assert.equal(task.approval_initialization.state, 'native_default');
  assert.equal(count('create'), creates + 1);
  assert.equal(count('send'), sends + 1);
  finish(rows.get(task.thread_id), 'completed', 'native default output');
  assert.equal((await get(task.task_id)).state, 'COMPLETED');

  const explicit = await submit('cursor-explicit-effort', 'verify requested effort', { effort: 'high' });
  assert.equal(explicit.value.result.state, 'FAILED');
  assert.equal(explicit.value.result.error, 'native_task_model_unavailable');
  assert.equal(count('create'), creates + 1);
  assert.equal(count('send'), sends + 1);
});

run('queue and steer promotion preserve the native queue and message IDs', async () => {
  const row = createSession();
  scenario.tracked = false;
  const queued = await good('control', 'send_message', { ...ref(row.threadId), message: 'append later', when: 'queue', client_request_id: 'queue' });
  assert.equal(queued.state, 'ACKNOWLEDGED');
  const queueId = queued.result.native_queue_id;
  assert.equal(queueId, row.queue[0].id);
  const items = await good('read', 'read_session', { ...ref(row.threadId), view: 'queue' });
  assert.equal(items.queued[0].id, queueId);
  await good('control', 'queue_action', { ...ref(row.threadId), action: 'edit', queue_id: queueId, text: 'edited queue' });
  assert.equal(row.queue[0].t, 'edited queue');
  await good('control', 'queue_action', { ...ref(row.threadId), action: 'send', queue_id: queueId });
  assert.equal(row.queue.length, 0);
  const original = runFor(row, 'original running prompt');
  const older = { id: 'older-queue-item', t: 'steer now' };
  row.queue.push(older);
  const args = { ...ref(row.threadId), message: older.t, when: 'now', client_request_id: 'now' };
  const writes = count('send');
  const immediate = await good('control', 'send_message', args);
  assert.equal(immediate.state, 'ACKNOWLEDGED');
  // Promotion consumes the new queue ID and produces a separate steer message on the original turn.
  const promotedQueueId = row.steerEnqueue.queueId;
  assert.equal(immediate.result.native_queue_id, promotedQueueId);
  assert.equal(immediate.result.native_message_id, row.steer.id);
  assert.equal(immediate.result.native_generation_id, original.generationId);
  assert.equal(immediate.result.native_turn_id, original.id);
  assert.notEqual(immediate.result.native_message_id, original.id);
  assert.equal(row.current, original);
  assert.deepEqual(row.queue, [older]);
  // Public when: 'now' enqueues through the composer before invoking the native Steer control.
  assert.equal(calls.findLast(item => item.action === 'send').payload.when, 'queue');
  assert.deepEqual(calls.filter(call => call.id === row.threadId && call.action === 'queueSteer')
    .map(call => call.payload.phase), ['hover', 'ready', undefined]);
  const duplicate = await good('control', 'send_message', args);
  assert.equal(duplicate.operation_id, immediate.operation_id);
  assert.equal(duplicate.result.native_message_id, immediate.result.native_message_id);
  assert.equal(count('send'), writes + 1);
  assert.deepEqual(steerClicks(row), [promotedQueueId]);
  await good('control', 'queue_action', { ...ref(row.threadId), action: 'remove', queue_id: older.id });

  // A generation change after enqueue leaves the item available for manual queue control.
  scenario.onSteerHover = () => runFor(row, 'successor after enqueue');
  const stillQueued = await rpc('control', 'send_message', { ...ref(row.threadId), message: 'unexpected queue', when: 'now' });
  assert.equal(stillQueued.value.state, 'UNKNOWN');
  assert.equal(stillQueued.value.result.reason, 'native_turn_changed');
  assert.equal(stillQueued.value.result.native_queue_id, row.queue[0].id);
  assert.deepEqual(steerClicks(row), [promotedQueueId]);
  await good('control', 'queue_action', { ...ref(row.threadId), action: 'remove', queue_id: row.queue[0].id });
  assert.equal(row.queue.length, 0);
});

run('public steer reports successor generation as UNKNOWN and never re-sends', async () => {
  scenario.tracked = false;
  const row = createSession(), prior = runFor(row, 'long task');
  scenario.promoteSteer = item => {
    const successor = runFor(row, item.t);
    return { messageId: successor.id, messageRequestId: successor.generationId, isSteer: false };
  };
  const args = { ...ref(row.threadId), message: 'try steer', when: 'now', client_request_id: randomUUID() };
  const writes = count('send');
  const { value } = await rpc('control', 'send_message', args);
  assert.equal(value.state, 'UNKNOWN');
  assert.equal(value.result.reason, 'native_steer_generation_changed');
  // The delivery retains the original queue ID alongside evidence of the successor generation.
  assert.equal(value.result.native_queue_id, row.steerEnqueue.queueId);
  assert.equal(value.result.native_message_id, row.current.id);
  assert.equal(value.result.native_turn_id, row.current.id);
  assert.equal(value.result.native_generation_id, row.current.generationId);
  assert.notEqual(value.result.native_generation_id, prior.generationId);
  assert.equal(calls.findLast(item => item.action === 'send').payload.steerGenerationId, prior.generationId);
  const status = await good('read', 'operation_status', { operation_id: value.operation_id });
  assert.equal(status.state, 'UNKNOWN');
  assert.equal((await rpc('control', 'send_message', args)).value.state, 'UNKNOWN');
  assert.equal(count('send'), writes + 1);
  assert.deepEqual(steerClicks(row), [row.steerEnqueue.queueId]);
});

run('late native Cursor steer delivery reconciles the original operation without sending again', async () => {
  scenario.tracked = false;
  scenario.promoteSteer = () => ({ isOptimistic: true, messageRequestId: 'wrong-generation' });
  const row = createSession(), original = runFor(row, 'current turn');
  const args = { ...ref(row.threadId), message: 'late steer', when: 'now', client_request_id: randomUUID() };
  const writes = count('send');
  const { value } = await rpc('control', 'send_message', args);
  const status = () => good('read', 'operation_status', { operation_id: value.operation_id });
  assert.equal(value.state, 'UNKNOWN');
  assert.equal(value.result.native_message_id, row.steer.id);
  const queueId = row.queue.pop().id;
  row.steer.isOptimistic = false;
  const initialReads = row.steerReads;
  for (let i = 0; i < 20 && row.steerReads === initialReads; i++) await delay(50);
  assert(row.steerReads > initialReads);
  assert.equal((await status()).state, 'UNKNOWN');
  row.steer.requestId = original.generationId;
  let receipt;
  for (let i = 0; i < 40; i++) {
    receipt = await status();
    if (receipt.observed_receipt?.state === 'ACKNOWLEDGED') break;
    await delay(50);
  }
  assert.equal(receipt.state, 'UNKNOWN');
  assert.deepEqual(receipt.result, value.result);
  const observed = receipt.observed_receipt;
  assert.equal(observed.state, 'ACKNOWLEDGED');
  assert.equal(observed.result.native_queue_id, queueId);
  assert.equal(observed.result.native_message_id, row.steer.id);
  assert.equal(observed.result.native_turn_id, original.turnId);
  assert.equal(observed.result.native_generation_id, original.generationId);
  const repeated = (await rpc('control', 'send_message', args)).value;
  assert.equal(repeated.state, 'UNKNOWN');
  assert.deepEqual(repeated.observed_receipt, observed);
  assert.equal(count('send'), writes + 1);
  assert.deepEqual(steerClicks(row), [queueId]);
});

run('public steer rejects idle and stale generation; same UUID alone is insufficient', async () => {
  scenario.tracked = false;
  const row = createSession(), writes = count('send');
  const attempt = message => rpc('control', 'send_message', { ...ref(row.threadId), message, when: 'now' });
  const idle = await attempt('idle');
  assert.equal(idle.value.error, 'native_turn_inactive');
  assert.equal(count('send'), writes);
  const prior = runFor(row, 'long task');
  scenario.beforeSteerEnqueue = () => runFor(row, 'successor before enqueue');
  const stale = await attempt('stale generation');
  assert.equal(stale.value.error, 'native_turn_changed');
  // Cursor detects the changed generation before writing the queue item.
  assert.notEqual(row.current.id, prior.id);
  assert.equal(row.queue.length, 0);
  assert.deepEqual(steerClicks(row), []);
  delete scenario.beforeSteerEnqueue;
  scenario.promoteSteer = () => ({ messageRequestId: row.current.generationId });
  scenario.onSteerRead = bubble => { bubble.isSteer = false; };
  const withoutSteer = await attempt('same generation lacks native steer marker');
  assert.equal(withoutSteer.value.state, 'UNKNOWN');
  assert.equal(withoutSteer.value.result.reason, 'native_steer_receipt_unconfirmed');
  // The promotion receipt and readback agree on the generation. The readback must also show the steer marker.
  assert.equal(withoutSteer.value.result.native_generation_id, row.current.generationId);
  assert.equal(withoutSteer.value.result.native_queue_id, row.steerEnqueue.queueId);
  assert.equal(withoutSteer.value.result.native_message_id, row.steer.id);
  assert.equal(row.queue.length, 0);
  assert.deepEqual(steerClicks(row), [row.steerEnqueue.queueId]);
});

run('public settings use model ID and effort enum on the exact bound session', async () => {
  const first = createSession(), second = createSession();
  const setting = (kind, value, thread = first.threadId, window = windowId) =>
    rpc('control', 'set_session_setting', { ...ref(thread), window_id: window, kind, value });
  assert.equal((await setting('model', 'native-grok-id')).value.state, 'CONFIRMED');
  assert.equal((await setting('effort', 'high')).value.state, 'CONFIRMED');
  const effort = await good('read', 'read_session', { view: 'settings', ...ref(first.threadId), kind: 'effort' });
  assert(effort.items.some(item => item.value === 'high' && item.label === 'High' && item.checked));
  assert.equal(first.model, 'grok-4.7');
  assert.equal(first.effort, 'high');
  assert.equal(second.model, undefined);
  assert.equal(second.effort, undefined);
  const writes = count('taskSetting');
  const foreign = await setting('model', 'Grok 4.7', first.threadId, 'foreign-window');
  assert.equal(foreign.bad, true);
  assert.equal(count('taskSetting'), writes);
  const rejected = await setting('model', 'not-advertised');
  assert.equal(rejected.value.error, 'native_setting_not_available');
  assert.equal(first.model, 'grok-4.7');
});

run('B5 settings re-read the same project on a replacement renderer', async () => {
  const row = createSession(), replacement = ws + '-replacement', reads = [];
  scenario.onSettingRead = (selected, address) => {
    assert.equal(selected.threadId, row.threadId);
    reads.push(address);
    if (address === ws) {
      scenario.socket = replacement;
      row.effort = 'high';
    }
  };
  const args = { ...ref(row.threadId), kind: 'effort' };
  const value = await good('read', 'read_session', { ...args, view: 'settings' });
  assert.deepEqual(reads, [ws, replacement]);
  assert.equal(value.items.find(item => item.checked)?.value, 'high');

  scenario.onSettingRead = (_, address) => {
    reads.push(address);
    scenario.socket = ws;
    row.workspace = fs.mkdtempSync(path.join(home, 'other-project-'));
  };
  const rejected = await rpc('read', 'read_session', { ...args, view: 'settings' });
  assert.equal(rejected.bad, true);
  assert.equal(rejected.value.error, 'native_project_context_mismatch');
  assert.deepEqual(reads, [ws, replacement, replacement]);
});

run('B5 queue read retries attachment once and a write never retries', async () => {
  const row = createSession(), replacement = ws + '-replacement', prepares = [];
  const address = ref(row.threadId);
  row.queue.push({ id: 'original-queue-item', t: 'original queued text' });
  scenario.onPrepareView = view => {
    prepares.push(view.cdp.wsUrl);
    scenario.socket = replacement;
  };
  const value = await good('read', 'read_session', { ...address, view: 'queue' });
  assert.deepEqual(value.queued, row.queue);
  assert.deepEqual(prepares, [ws, replacement]);

  prepares.length = 0;
  scenario.onPrepareView = view => {
    prepares.push(view.cdp.wsUrl);
    scenario.socket = view.cdp.wsUrl === ws ? replacement : ws;
  };
  const unstable = await rpc('read', 'read_session', { ...address, view: 'queue' });
  assert.equal(unstable.bad, true);
  assert.equal(unstable.value.error, 'native_window_context_changed');
  assert.deepEqual(prepares, [replacement, ws]);

  prepares.length = 0;
  const writes = count('taskSetting');
  const rejected = await rpc('control', 'set_session_setting', { ...address, kind: 'effort', value: 'high' });
  assert.equal(rejected.bad, true);
  assert.equal(rejected.value.error, 'native_window_context_changed');
  assert.deepEqual(prepares, [replacement]);
  assert.equal(count('taskSetting'), writes);
});

run('explicit existing-session task sets advertised tuple before send; invalid effort never sends', async () => {
  const row = createSession(), invalid = createSession(), writes = count('send');
  const fields = thread_id => ({ ...ref(thread_id), project_path: project, model: 'native-grok-id' });
  const sent = await good('control', 'submit_task', { ...fields(row.threadId), effort: 'high', prompt: 'explicit tuple' });
  assert.equal(sent.state, 'ACKNOWLEDGED');
  assert.equal(row.model, 'grok-4.7');
  assert.equal(row.effort, 'high');
  assert.deepEqual(calls.findLast(call => call.action === 'send').payload.settings, { model: 'grok-4.7', effort: 'high' });
  const rejected = await rpc('control', 'submit_task', { ...fields(invalid.threadId), effort: 'absent', prompt: 'should never send' });
  assert.equal(rejected.value.state, 'FAILED');
  assert.equal((await get(rejected.value.task_id)).error, 'native_setting_not_available');
  assert.equal(count('send'), writes + 1);
  assert.equal(invalid.history.length, 0);
});

run('explicit new-session task sends the confirmed canonical tuple', async () => {
  const value = await good('control', 'submit_task', { app, project_path: project, session_policy: 'new',
    prompt: 'explicit new tuple', model: 'native-grok-id', effort: 'high' });
  assert.equal(value.state, 'ACKNOWLEDGED');
  const row = rows.get(value.result.thread_id);
  assert.equal(row.model, 'grok-4.7');
  assert.equal(row.effort, 'high');
  assert.deepEqual(calls.findLast(call => call.action === 'send').payload.settings, { model: 'grok-4.7', effort: 'high' });
  finish(row, 'completed', 'fixture completion');
  assert.equal((await get(value.task_id)).state, 'COMPLETED');
});

function permission(row) {
  const id = 'permission/' + randomUUID(), params = { root: project };
  return { kind: 'permission', id, turn: row.current, bubbleId: 'permission-bubble',
    permission: { approvalId: id, permission: 'safe-preview', scope: JSON.stringify(params),
      permissionKey: JSON.stringify({ name: 'safe-preview', params }) } };
}
function question(row) {
  const id = 'tool_question\n' + randomUUID();
  return { kind: 'question', id, turn: row.current, bubbleId: 'question-bubble',
    questions: { id, list: [
      { id: 'color', text: 'Color?', options: [{ id: 'blue', label: 'Blue' }] },
      { id: 'numbers', text: 'Numbers?', multi: true, options: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }] },
    ] } };
}

run('approval and question with creation unavailable retain the exact Cursor binding', async () => {
  const { value } = await submit('gated', 'fixture decision');
  assert.equal(value.state, 'ACKNOWLEDGED');
  const id = value.task_id, row = rows.get(value.result.thread_id);
  scenario.creationUnavailable = true;
  const nativeApproval = row.request = permission(row);
  const waiting = await get(id);
  assert.equal(waiting.state, 'WAITING');
  const status = (await good('read', 'list_app_capabilities', { app: 'cursor', detail: true, include_sessions: true })).apps.cursor;
  assert.equal(status.actions.create_session.available, false);
  assert.equal(status.actions.approve.available, true);
  assert.equal(status.capabilities.questions, true);
  assert.equal(status.sessions.find(session => session.thread_id === row.threadId).sendable, false);
  const approval = { task_id: id, kind: 'permission', request_id: waiting.pending.id, decision: 'once' };
  const before = count('permission');
  for (const caller of [{ ...access, scope: 'ra:read' }, { ...access, device: otherDevice }])
    assert((await rpc('control', 'approve_task', approval, caller)).bad);
  assert((await rpc('control', 'approve_task', { ...approval, request_id: 'wrong-request' })).bad);
  scenario.targetWindow = 'different-window';
  assert((await rpc('control', 'approve_task', approval)).bad);
  delete scenario.targetWindow;
  scenario.nativeProject = home;
  assert((await rpc('control', 'approve_task', approval)).bad);
  delete scenario.nativeProject;
  const generationId = row.current.generationId;
  row.current.generationId = 'successor-generation';
  assert((await rpc('control', 'approve_task', approval)).bad);
  row.current.generationId = generationId;
  row.request = null;
  assert((await rpc('control', 'approve_task', approval)).bad);
  assert.equal(count('permission'), before);
  row.request = nativeApproval;
  await good('control', 'approve_task', approval);
  assert((await rpc('control', 'approve_task', approval)).bad);
  assert.equal(count('permission'), before + 1);
  assert.equal(calls.findLast(item => item.action === 'permission').payload.id, nativeApproval.id);
  const rejected = row.request = permission(row);
  const rejectPending = await get(id);
  await good('control', 'approve_task', { ...approval, request_id: rejectPending.pending.id, decision: 'reject' });
  const rejectCall = calls.findLast(item => item.action === 'permission').payload;
  assert.equal(rejectCall.id, rejected.id);
  assert.equal(rejectCall.decision, 'reject');
  const nativeQuestion = row.request = question(row);
  const asked = await get(id);
  assert.equal(asked.state, 'WAITING');
  assert.match(asked.pending.id, /^cursorq-/);
  const response = { task_id: id, kind: 'question', request_id: asked.pending.id, decision: 'once', client_request_id: 'answer',
    answers_json: '[["Blue"],["One","Two"]]' };
  const incoming = { kind: 'question', request_id: asked.pending.id, decision: 'once', answers: [['Blue'],['One','Two']] };
  const prepared = await prepareNativeTaskQuestion(paired, taskFiles().find(item => item.task_id === id), incoming,
    { scope: 'ra:control', allowSession: () => true });
  try {
    row.request = { ...nativeQuestion, bubbleId: 'unrelated-bubble' };
    await assert.rejects(prepared.submit(), { code: 'native_request_changed' });
    assert.equal(count('question'), 0);
  } finally {
    prepared.release();
    row.request = nativeQuestion;
  }
  assert((await rpc('control', 'approve_task', { ...response, answers_json: '[["invalid"],["One"]]', client_request_id: 'bad-option' })).bad);
  const answered = await good('control', 'approve_task', response);
  assert.deepEqual(calls.findLast(item => item.action === 'question').payload.answers, [['Blue'],['One','Two']]);
  assert.equal(calls.findLast(item => item.action === 'question').payload.id, nativeQuestion.id);
  assert.equal((await good('control', 'approve_task', response)).operation_id, answered.operation_id);
  assert((await rpc('control', 'approve_task', { ...response, client_request_id: 'another-cursor-question-decision' })).bad);
  assert.equal(count('question'), 1);
  const events = pendingOutboundEvents().filter(event => event.taskId === id);
  assert.equal(events.filter(event => event.name === 'task.question_required').length, 1);
  assert.equal(events.filter(event => event.name === 'task.approval_required').length, 2);
  finish(row, 'completed', 'approved output');
  assert.equal((await get(id)).state, 'COMPLETED');
});

run('cancel refuses a successor generation, then separates native abort ACK from exact terminal proof', async () => {
  const first = await submit('cannot-cancel', 'earlier generation');
  const row = rows.get(first.value.result.thread_id);
  runFor(row, 'unrelated work');
  row.turns.get(first.value.result.native_message_id).current = false;
  const aborts = count('stop');
  assert((await rpc('control', 'cancel_task', { task_id: first.value.task_id })).bad);
  assert.equal(count('stop'), aborts);
  const { value } = await submit('can-cancel', 'exact cancelling');
  const active = rows.get(value.result.thread_id);
  ackSdk = true;
  const cancel = await rpc('control', 'cancel_task', { task_id: value.task_id, client_request_id: 'cancel-exact' });
  assert.equal(cancel.value.result.state, 'RUNNING');
  assert.equal(cancel.value.result.cancel_requested, true);
  assert.equal(nativeOperationResult(readOperationRecord, cancel.value).cancel_acknowledged, true);
  finish(active, 'interrupted');
  signalNativeTaskChange(app, active.threadId, active.windowId);
  for (let i = 0; i < 30 && getStoredTask(paired, value.task_id).cancel_requested; i++) await delay(10);
  const reconciled = getStoredTask(paired, value.task_id);
  assert.equal(reconciled.state, 'CANCELLED');
  assert.equal(reconciled.native_message_id, value.result.native_message_id);
  assert.equal(reconciled.native_turn_id, value.result.native_turn_id);
  const stop = calls.findLast(item => item.action === 'stop');
  assert.equal(stop.payload.generationId, active.current.generationId);
  assert.equal(stop.payload.messageId, active.current.id);
  assert.equal(count('stop'), aborts + 1);
});

run('missing generation reconciles in the background after exact readback and never resends', async () => {
  scenario.late = true;
  const { value } = await submit('late', 'late exact native generation');
  assert.equal(value.state, 'UNKNOWN');
  const id = value.task_id, before = count('send');
  const task = getStoredTask(paired, id);
  assert.equal(task.native_message_id, rows.get(task.thread_id).current.id);
  assert(!dispatchCapacity(app, { details: true }).holders.flat().some(holder => holder.taskId === id));
  const row = rows.get(task.thread_id);
  row.current.generationId = 'generation-late-exact';
  row.current.accepted = true;
  finish(row, 'completed', 'late native proof');
  // B3 polls the native receipt for this live submission without a get_task or a window event.
  for (let i = 0; i < 30 && getStoredTask(paired, id).state === 'UNKNOWN'; i++) await delay(50);
  const recovered = getStoredTask(paired, id);
  assert.equal(recovered.state, 'COMPLETED');
  assert.equal(recovered.native_generation_id, 'generation-late-exact');
  assert.equal(recovered.output, 'late native proof');
  assert.equal((await submit('late', 'late exact native generation')).value.operation_id, value.operation_id);
  assert.equal(count('send'), before);
});

run('late Cursor submission reattaches to the exact active generation', async () => {
  scenario.late = true;
  const prompt = 'late active turn', before = count('send');
  const { value } = await submit('late-active', prompt);
  assert.equal(value.state, 'UNKNOWN');
  const row = rows.get(value.result.thread_id), original = row.current;
  original.generationId = 'generation-late-original';
  original.accepted = true;
  for (let i = 0; i < 30 && getStoredTask(paired, value.task_id).state === 'UNKNOWN'; i++) await delay(50);
  const recovered = getStoredTask(paired, value.task_id);
  assert.equal(recovered.state, 'RUNNING');
  assert.equal(recovered.native_message_id, original.id);
  assert.equal(recovered.native_turn_id, original.turnId);
  assert.equal(recovered.native_generation_id, original.generationId);
  assert.equal(recovered.error, '');
  const repeated = await submit('late-active', prompt);
  assert.equal(repeated.value.operation_id, value.operation_id);
  assert.equal(repeated.value.state, 'RUNNING');
  assert.equal(count('send'), before + 1);
  finish(row, 'completed', 'original active turn completed');
  signalNativeTaskChange(app, row.threadId, row.windowId);
  for (let i = 0; i < 20 && getStoredTask(paired, value.task_id).state === 'RUNNING'; i++) await delay(25);
  assert.equal(getStoredTask(paired, value.task_id).state, 'COMPLETED');
});

run('B5 progress retries a replaced renderer and preserves exact native failure evidence', async () => {
  const { value } = await submit('replace-renderer', 'same generation on read');
  assert.equal(value.state, 'ACKNOWLEDGED');
  const id = value.task_id, row = rows.get(value.result.thread_id);
  finish(row, 'failed');
  const replacement = ws + '-replacement';
  scenario.progressReads = [];
  scenario.replaceSocketOnRead = () => {
    if (scenario.socket === replacement) return false;
    scenario.socket = replacement;
    return true;
  };
  const failure = await get(id);
  // B5 discards the replaced renderer's evidence and confirms the failure in the same read.
  assert.equal(failure.state, 'FAILED');
  assert.deepEqual(scenario.progressReads, [ws, replacement]);
  assert.equal(failure.native_generation_id, value.result.native_generation_id);
  assert.equal(getStoredTask(paired, id).error, 'native generation failed');
});

run('ambiguous composer evidence and unavailable native target do not acknowledge', async () => {
  scenario.ambiguous = true;
  const writes = count('send');
  const { value } = await submit('ambiguous', 'same text twice');
  assert.equal(value.state, 'UNKNOWN');
  assert.equal(count('send'), writes + 1);
  assert(!getStoredTask(paired, value.task_id).native_message_id);
  scenario.unavailable = true;
  const caps = await good('read', 'list_app_capabilities', { app: 'cursor', detail: true });
  assert.equal(caps.apps.cursor.actions.send.status, 'UNKNOWN');
  await assert.rejects(sendNativeMessage(paired, { ...ref(value.result.thread_id), message: 'unavailable', operation_id: randomUUID() },
    { scope: 'ra:control' }), { kind: 'temporarily_unavailable', code: 'native_cdp_unavailable' });
  assert.equal(count('send'), writes + 1);
});

run('creation-only Cursor window advertises creation independently of pending-request control', async () => {
  assert.equal(rows.size, 0);
  const unexpectedLegacyApproval = () => assert.fail('Cursor Task Adapter must not route through the Codex legacy callbacks');
  deps.preparePermission = deps.prepareQuestion = unexpectedLegacyApproval;
  const status = (await good('read', 'list_app_capabilities', { app: 'cursor', detail: true })).apps.cursor;
  assert.equal(status.actions.create_session.available, true);
  assert.equal(status.actions.approve.available, false);
});
