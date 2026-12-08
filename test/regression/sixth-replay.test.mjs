import { internalMcpPacket } from './fixtures/internal-mcp.mjs';
import { taskWrites } from '../../server/integrations/ra-mcp/result-view.mjs';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { registerHooks } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

assert(os.homedir().startsWith(import.meta.dirname + '/.test-'));
const app = 'fixture-sixth', transportId = app + ':fixture', windowId = 'fixture-window';
const sessions = new Map(), writes = [], removed = [], owned = new Set();
const root = os.homedir();
let sequence = 0, project;
globalThis.fetch = () => { throw Error('unexpected native fetch in fixture'); };

const assertSame = (binding, context) => {
  const row = sessions.get(binding.threadId);
  if (!row || row.binding.deviceId !== context.device.id || row.binding.projectPath !== binding.projectPath && binding.projectPath)
    throw new TaskAdapterError('binding_mismatch', 'binding_mismatch');
  return row;
};
const getProof = (row, kind = 'fixture') => evidence(kind, row.binding, {
  nativeRequestId: row.nativeRequestId, nativeMessageId: row.nativeMessageId, nativeTurnId: row.nativeTurnId,
  requestId: row.state === 'waiting' ? 'fixture-question' : undefined,
});
const observe = (binding, input, context) => {
  if (input.options?.occupancy && !sessions.has(binding.threadId)) return {
    state: 'unknown', binding, dispatchLiveness: 'gone', reason: 'fixture_session_closed',
    proof: evidence('observation', binding), observedAt: Date.now(),
  };
  const row = assertSame(binding, context);
  const state = row.state;
  const proof = row.badProof ? evidence('wrong_turn', row.binding, { nativeMessageId: 'other-message', nativeTurnId: row.nativeTurnId }) : getProof(row);
  return { state, binding: row.binding, proof, observedAt: Date.now(), nativeMessageId: row.nativeMessageId,
    dispatchLiveness: row.dispatchLiveness, reason: row.reason,
    nativeTurnId: row.nativeTurnId, output: state === 'completed' ? 'fixture output' : undefined,
    activeTurn: ['running', 'waiting'].includes(state) ? { nativeTurnId: row.nativeTurnId } : undefined,
    pendingRequest: state === 'waiting' ? { kind: 'question', requestId: 'fixture-question' } : undefined };
};
const prepare = (binding, { options }, context) => {
  const row = assertSame(binding, context);
  assert.equal(row.state, 'waiting');
  return { binding: row.binding, requestId: options.request_id };
};
const reply = (action, binding, request, context) => {
  const row = assertSame(binding, context);
  writes.push({ op: action, context });
  row.state = 'running';
  return { action, binding: row.binding, outcome: 'confirmed', requestId: request.requestId,
    proof: getProof(row, action), observedAt: Date.now() };
};

globalThis[Symbol.for('ra.registry.fixture')] = {
  contractVersion: 1,
  async probeRuntime() { return { app, state: 'ready', sessions: [...sessions.values()].map(row => row.binding), operations: {}, observedAt: Date.now() }; },
  async listSessions(context) { return { sessions: [...sessions.values()].filter(row => row.binding.deviceId === context.device.id).map(row => row.binding) }; },
  async readSession(binding, _query, context) {
    const row = assertSame(binding, context);
    return { app, thread_id: row.binding.threadId, messages: [] };
  },
  validateTask: ({ model }) => ({ model }),
  planCreate(input, context) { return { input, binding: { app, transportId, deviceId: context.device.id,
    projectScope: input.project_scope, projectPath: input.project, bindingVersion: 1 } }; },
  async createSession(plan, context) {
    context.auth.beforeCreate();
    const threadId = 'fixture-created-' + ++sequence;
    owned.add(threadId);
    const binding = { ...plan.binding, threadId, nativeSessionId: threadId, windowId };
    sessions.set(threadId, { binding, state: 'idle' });
    writes.push({ op: 'create', context });
    return { outcome: 'submitted', binding, observedAt: Date.now(), proof: evidence('creation', binding) };
  },
  async verifyBinding(binding, _input, context) {
    const row = assertSame(binding, context);
    return { binding: row.binding, proof: getProof(row) };
  },
  async send(binding, input, context) {
    const row = assertSame(binding, context);
    row.nativeRequestId = context.taskId || input.operation_id;
    row.nativeMessageId = binding.threadId + ':user:' + row.nativeRequestId;
    row.nativeTurnId = 'turn-' + row.nativeRequestId;
    context.auth?.beforeSubmit?.({ threadId: binding.threadId, requestId: row.nativeRequestId, method: 'fixture.send', messageId: row.nativeMessageId });
    writes.push({ op: 'send', context, requestId: row.nativeRequestId });
    row.state = 'running';
    if (input.message === 'uncertain') throw new TaskAdapterError('outcome_unknown', 'native_send_outcome_unknown');
    return { outcome: 'submitted', binding: row.binding, observedAt: Date.now(), operationId: context.operationId,
      nativeRequestId: row.nativeRequestId, nativeMessageId: row.nativeMessageId, nativeTurnId: row.nativeTurnId,
  requestId: row.state === 'waiting' ? 'fixture-question' : undefined, proof: getProof(row) };
  },
  readProgress: observe,
  reconcile: observe,
  async prepareCancel(binding, _input, context) {
    const row = assertSame(binding, context);
    return { binding: row.binding, supported: true, native: { turnId: row.nativeTurnId } };
  },
  async cancel(binding, { options }, context) {
    const row = assertSame(binding, context);
    assert.equal(options.binding.turnId, row.nativeTurnId);
    writes.push({ op: 'cancel', context });
    return { action: 'cancel', binding: row.binding, outcome: 'acknowledged', requestId: row.nativeRequestId,
      observedAt: Date.now(), proof: getProof(row) };
  },
  verifyCancel: observe,
  prepareApproval: prepare,
  approve: (...args) => reply('approve', ...args),
  prepareQuestion: prepare,
  answerQuestion: (...args) => reply('answer', ...args),
  subscribeSignals() { return () => {}; },
  async manageSession(binding, input, context) {
    const row = assertSame(binding, context);
    return { thread_id: row.binding.threadId, action: input.action };
  },
};

function insert(source, anchor, addition) {
  assert.equal(source.split(anchor).length, 2);
  return source.replace(anchor, addition + anchor);
}
registerHooks({ load(url, context, next) {
  const module = next(url, context);
  if (url.endsWith('/server/agents/definitions.mjs')) return { ...module, source: insert(String(module.source),
    ']);\n\nexport function executionAgentIds', `  { id: '${app}', name: 'Fixture Sixth', role: 'executor',
    task: { order: 5, catalogOrder: 5, transports: { fixture: '${transportId}' }, capabilities: { manageSession: true } } },\n`) };
  if (url.endsWith('/server/agents/registry.mjs')) return { ...module, source: insert(String(module.source),
    '  fusion: { implementation: fusion },', `  '${app}': { task: globalThis[Symbol.for('ra.registry.fixture')] },\n`) };
  return module;
}});

const { evidence, TaskAdapterError } = await import('../../server/integrations/ra-mcp/task-adapter.mjs');
const { fusionState } = await import('../../server/fusion/state.mjs');
fusionState.initialize();
const { addDevice } = await import('../../lib/auth.mjs');
const { handleHubRequest } = await import('../../server/integrations/ra-mcp/hub-adapter.mjs');
const { dispatchCompact } = await import('../../server/integrations/ra-mcp/compact.mjs');
const { runTool } = await import('../../server/integrations/ra-mcp/tools.mjs');
const { getAgent } = await import('../../server/agents/registry.mjs');
const { taskEventId } = await import('../../server/integrations/ra-mcp/task-outbox.mjs');
const { pendingOutboundEvents, recordOutboundDelivery } = await import('../../server/integrations/ra-mcp/tasks.mjs');
const { signalNativeTaskChange } = await import('../../server/agent/task-events.mjs');
const { dispatchCapacity, otherDispatchHolder, reconcileDispatchClaims, registerDispatchActivity, watchDispatchOccupancy } = await import('../../server/agent/dispatch-capacity.mjs');

const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' });
const device = addDevice('Isolated fixture', { publicKey: key.toString('base64url') }).device;
assert(device.id);
const access = { device, scope: 'ra:read ra:control', client: 'registry-fixture' };
const otherDevice = addDevice('Isolated second device', { publicKey: key.toString('base64url') }).device;
const tool = async (side, action, params, options, principal = access) => {
  if (taskWrites.has(action) || action === 'operation_status') params = { ...params, detail: true };
  const packet = side.startsWith('internal-') ? await internalMcpPacket(runTool, principal, side, action, params, options)
    : await dispatchCompact(principal, 'ra_' + side, { action, params }, options);
  return { error: packet.isError, value: JSON.parse(packet.content[0].text) };
};
const good = async (...args) => {
  const packet = await tool(...args);
  assert(!packet.error, `unexpected error for ${args[1]}: ${JSON.stringify(packet.value)}`);
  return packet.value;
};
const start = async (client_request_id, prompt) => {
  const receipt = await tool('control', 'submit_task', { app, project_path: project, prompt, client_request_id, session_policy: 'new' });
  if (prompt !== 'uncertain') assert(!receipt.error, JSON.stringify(receipt.value));
  return receipt.value;
};
// Assert exact native evidence from the internal fresh read.
const read = task_id => good('internal-read', 'get_task', { task_id });
const cleanup = () => {
  for (const id of owned) {
    assert(sessions.delete(id));
    owned.delete(id);
    removed.push(id);
  }
};
async function testcase(name, fn) {
  test(name, async () => {
    project = fs.mkdtempSync(path.join(root, 'fixture-project-'));
    try { await fn(); } finally { cleanup(); }
    assert(!owned.size);
  });
}

await testcase('compact MCP/Hub source, sixth definition and adapter, durable idempotency/outbox', async () => {
  const entry = getAgent(app);
  assert(entry.task);
  assert.equal(entry.ui, null);
  assert.equal(entry.fusion, null);
  const describe = await good('read', 'describe', { action: 'submit_task', detail: true });
  assert.deepEqual(describe.inputSchema.properties.app.enum, ['opencode','codex','cursor','devin','claude','agy',app]);
  const ack = await start('fixture-submit-complete', 'complete normally');
  assert.equal(ack.state, 'ACKNOWLEDGED');
  assert.equal(ack.result.state, 'ACKNOWLEDGED');
  assert.equal(ack.result.native_turn_id, 'turn-' + ack.task_id);
  assert.equal(writes.filter(w => w.op === 'send').length, 1);
  const write = writes.find(w => w.op === 'send');
  assert.equal(write.context.operationId, ack.operation_id);
  assert.equal(write.context.clientRequestId, 'fixture-submit-complete');
  assert.equal(write.requestId, ack.task_id);
  assert.equal((await start('fixture-submit-complete', 'complete normally')).operation_id, ack.operation_id);
  assert.equal(writes.filter(w => w.op === 'send').length, 1);
  const params = { app, window_id: windowId, thread_id: ack.result.thread_id };
  const hub = { id: 'fixture-computer', getAuthorization: () => ({
    token: req => req.headers.authorization === 'Bearer fixture-token' ? access : null,
  }) };
  const frame = { protocol_version: 1, computer_id: hub.id, access_token: 'fixture-token',
    type: 'call', request_id: 'fixture-hub-read', tool: 'ra_read', arguments: { action: 'list_sessions', params: { app } } };
  const list = await handleHubRequest(frame, hub);
  assert.deepEqual(JSON.parse(list.result.content[0].text).sessions.map(row => row.thread_id), [params.thread_id]);
  const lookup = await handleHubRequest({ ...frame, type: 'receipt', request_id: 'fixture-hub-receipt',
    action: 'submit_task', client_request_id: 'fixture-submit-complete' }, hub);
  assert.equal(JSON.parse(lookup.result.content[0].text).operation_id, ack.operation_id);
  assert.equal((await handleHubRequest({ ...frame, computer_id: 'wrong' }, hub)).error, 'computer_id_mismatch');
  assert.equal((await good('read', 'read_session', params)).thread_id, params.thread_id);
  assert((await tool('read', 'read_session', params, undefined, { ...access, device: otherDevice })).error);
  assert.equal((await good('read', 'read_session', { ...params, view: 'actions' })).thread_id, params.thread_id);
  const row = sessions.get(params.thread_id);
  row.state = 'completed';
  row.badProof = true;
  assert.notEqual((await read(ack.task_id)).state, 'COMPLETED');
  assert(!pendingOutboundEvents().some(event => event.taskId === ack.task_id));
  row.badProof = false;
  assert.equal((await read(ack.task_id)).state, 'COMPLETED');
  assert.equal((await read(ack.task_id)).output, 'fixture output');
  const events = pendingOutboundEvents().filter(event => event.taskId === ack.task_id);
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.name, 'task.completed');
  assert.equal(event.project, project);
  assert.equal(event.nativeMessageId, row.nativeMessageId);
  assert.equal(event.nativeTurnId, row.nativeTurnId);
  const packet = { name: event.name, eventId: taskEventId(event), timestamp: new Date(event.at).toISOString(),
    data: { app, thread_id: params.thread_id } };
  await assert.rejects(recordOutboundDelivery(device.id, ack.task_id, { ...packet, data: { ...packet.data, thread_id: 'wrong' } },
    'fixture-subscription', { state: 'accepted' }), /identity_changed/);
  await recordOutboundDelivery(device.id, ack.task_id, packet, 'fixture-subscription', { state: 'accepted' });
  assert(!pendingOutboundEvents().some(event => event.taskId === ack.task_id));
});

await testcase('uncertain SDK-style receipt is isolated and never sent twice', async () => {
  const before = writes.filter(w => w.op === 'send').length;
  const pending = await start('fixture-submit-unknown', 'uncertain');
  assert.equal(pending.state, 'UNKNOWN');
  assert.equal(pending.result.native_request_id, pending.task_id);
  const capacity = dispatchCapacity(app, { details: true });
  assert(!capacity.holders.flat().some(holder => holder.taskId === pending.task_id));
  assert(capacity.isolated.some(holder => holder.taskId === pending.task_id && holder.occupies === false));
  signalNativeTaskChange(app, pending.result.thread_id, windowId, { captureLocal: true });
  assert.equal((await read(pending.task_id)).state, 'UNKNOWN');
  assert.equal((await start('fixture-submit-unknown', 'uncertain')).task_id, pending.task_id);
  assert.equal((await tool('internal-control', 'start_task', { task_id: pending.task_id, client_request_id: 'fixture-start-replay' })).value.state, 'UNKNOWN');
  assert.equal(writes.filter(w => w.op === 'send').length, before + 1);
});

await testcase('question answer and precise cancel use separate preflight and native proof', async () => {
  const ack = await start('fixture-submit-cancel', 'cancel normally');
  const row = sessions.get(ack.result.thread_id);
  row.state = 'waiting';
  assert.equal((await read(ack.task_id)).state, 'WAITING');
  const answer = await good('control', 'approve_task', { task_id: ack.task_id, kind: 'question',
    request_id: 'fixture-question', decision: 'once', answers_json: '[["first"]]', client_request_id: 'fixture-answer' });
  assert.equal(answer.state, 'ACKNOWLEDGED');
  assert.equal(writes.filter(item => item.op === 'answer').length, 1);
  const response = { task_id: ack.task_id, kind: 'question',
    request_id: 'fixture-question', decision: 'once', answers_json: '[["first"]]', client_request_id: 'fixture-answer' };
  assert.equal((await good('control', 'approve_task', response)).operation_id, answer.operation_id);
  assert((await tool('control', 'approve_task', { ...response, client_request_id: 'another-sixth-question-decision' })).error);
  assert.equal(writes.filter(item => item.op === 'answer').length, 1);
  const { value: cancelled } = await tool('control', 'cancel_task', { task_id: ack.task_id, client_request_id: 'fixture-cancel' });
  assert.equal(cancelled.state, 'UNKNOWN');
  row.state = 'cancelled';
  row.badProof = true;
  assert.equal((await read(ack.task_id)).state, 'UNKNOWN');
  row.badProof = false;
  assert.equal((await read(ack.task_id)).state, 'CANCELLED');
  assert.equal(writes.filter(item => item.op === 'cancel').length, 1);
});

await testcase('MCP dispatch uses verified holders when an activity source fails', async () => {
  const before = writes.filter(w => w.op === 'send').length;
  const first = await start('fixture-capacity-first', 'hold one native seat');
  assert.equal(first.state, 'ACKNOWLEDGED');
  let sourceUnavailable = true;
  // Fusion has no runs in this fixture. Inject a failure in its capacity reader only.
  registerDispatchActivity('fusion', kind => {
    if (sourceUnavailable && kind === app) throw Object.assign(Error('fixture read failure'), { code: 'EIO' });
    return [];
  });
  const capacity = async (kind = app) => (await good('internal-read', 'list_dispatch_capacity', { app: kind, detail: true })).capacity[0];
  const { limit, in_use, remaining_slots, complete, unknown_in_use, sources } = await capacity();
  const second = await start('fixture-capacity-second', 'use the remaining native seat');
  assert.equal(second.state, 'ACKNOWLEDGED');
  assert.deepEqual({ limit, in_use, remaining_slots, complete, unknown_in_use },
    { limit: 3, in_use: 1, remaining_slots: 2, complete: false, unknown_in_use: true });
  const failed = sources.find(source => source.source === 'fusion');
  assert.equal(failed.fresh, false);
  assert.equal(failed.error, 'EIO');
  assert.equal((await capacity('codex')).unknown_in_use, false);

  assert.equal((await start('fixture-capacity-second', 'use the remaining native seat')).task_id, second.task_id);
  assert.equal((await capacity()).remaining_slots, 1);
  const third = await start('fixture-capacity-third', 'use the last verified seat');
  assert.equal(third.state, 'ACKNOWLEDGED');
  assert.equal((await capacity()).remaining_slots, 0);
  assert.equal(writes.filter(w => w.op === 'send').length, before + 3);

  sourceUnavailable = false;
  const recovered = await capacity();
  assert.equal(recovered.complete, true);
  assert.equal(recovered.unknown_in_use, false);
  assert.equal(recovered.in_use, 3);
  assert.equal(recovered.remaining_slots, 0);
  assert.equal(writes.filter(w => w.op === 'send').length, before + 3);
});

await testcase('native occupancy sweep keeps exact active turns and releases idle or missing bindings', async () => {
  const nativeState = async (id, kind, reason) => {
    const started = await start('fixture-occupancy-' + id, 'exercise ' + id);
    const session = sessions.get(started.result.thread_id);
    session.dispatchLiveness = kind;
    session.reason = reason;
    if (kind) session.state = kind === 'idle' ? 'idle' : 'unknown';
    return started.task_id;
  };
  const sweep = () => reconcileDispatchClaims({ app, occupancy: true });
  await sweep();
  const running = await nativeState('running');
  await sweep();
  const active = dispatchCapacity(app, { details: true }).holders.flat().find(row => row.taskId === running);
  assert.ok(active?.nativeObservedAt > 0);
  sessions.get(active.threadId).state = 'completed';
  await sweep();
  assert.equal((await good('read', 'get_task', { task_id: running })).state, 'COMPLETED');
  const idle = await nativeState('idle', 'idle');
  await sweep();
  const gone = await nativeState('gone', 'gone', 'native_window_closed');
  await sweep();
  const holders = dispatchCapacity(app, { details: true });
  for (const [task, reason] of [[idle, 'native_idle_without_terminal_result'], [gone, 'native_window_closed']]) {
    assert.equal(holders.holders.flat().some(row => row.taskId === task), false);
    assert.equal(holders.isolated.find(row => row.taskId === task)?.reason, reason);
  }
});

await testcase('stale memory holders release capacity and session claims with diagnostic timestamps', async () => {
  const observedAt = Date.now();
  const row = { app, id: 'fixture-holder', owner: device.id, project, threadId: 'stale-thread', windowId,
    nativeTurnId: 'old-turn', status: 'running', nativeObservedAt: observedAt };
  registerDispatchActivity('fixture-memory', () => [row]);
  const clock = Date.now;
  Date.now = () => observedAt + 31000;
  try {
    assert(otherDispatchHolder(row));
    const current = (await good('internal-read', 'list_dispatch_capacity', { app, detail: true })).capacity[0];
    const holder = current.holders.flatMap(group => group.entries).find(entry => entry.source === 'fixture-memory');
    assert.equal(holder.stale, true);
    assert.equal(holder.binding.native_turn_id, 'old-turn');
    assert.equal(holder.native_observed_at, observedAt);
    Date.now = () => observedAt + 91000;
    assert.equal(otherDispatchHolder(row), false);
    const stale = (await good('internal-read', 'list_dispatch_capacity', { app, detail: true })).capacity[0];
    assert.equal(stale.isolated.find(entry => entry.source === 'fixture-memory')?.expired, true);
    row.status = 'unknown';
    row.nativeObservedAt = Date.now();
    assert.equal(otherDispatchHolder(row), false);
  } finally {
    Date.now = clock;
    registerDispatchActivity('fixture-memory', () => []);
  }
});

await testcase('the kernel occupancy timer bounds read failures after a transient grace period', async () => {
  await reconcileDispatchClaims({ app, occupancy: true });
  const started = await start('fixture-timed-occupancy', 'clear the seat after missing reads');
  const session = sessions.get(started.result.thread_id);
  session.state = 'unknown';
  session.reason = 'fixture_native_unreachable';
  const key = 'RA_DISPATCH_OBSERVATION_INTERVAL_MS', configured = process.env[key];
  process.env[key] = '25';
  const stop = watchDispatchOccupancy();
  try {
    let task;
    for (let attempts = 0; attempts < 60; attempts++) {
      task = (await good('read', 'list_tasks', { app, detail: true })).tasks.find(row => row.task_id === started.task_id);
      if (task.state === 'UNKNOWN') break;
      await delay(15);
    }
    assert.equal(task.state, 'UNKNOWN');
    const native = await runTool(device, access.scope, 'get_task', { task_id: started.task_id });
    assert.equal(native.note, 'native_occupancy_unverified');
    assert.equal(native.occupancy_release.native_reason, 'fixture_native_unreachable');
    assert.equal(dispatchCapacity(app).inUse, 0);
  } finally {
    stop();
    if (configured === undefined) delete process.env[key];
    else process.env[key] = configured;
  }
});

await testcase('MCP reconcile_task releases an unverifiable task once and preserves the original receipt', async () => {
  await reconcileDispatchClaims({ app, occupancy: true });
  const original = await start('fixture-manual-stale', 'one original send only');
  assert.equal(original.state, 'ACKNOWLEDGED');
  const requests = { task_id: original.task_id, client_request_id: 'fixture-manual-release' };
  const session = sessions.get(original.result.thread_id);
  const before = writes.length;
  const wrongOwner = await tool('internal-control', 'reconcile_task', requests, undefined, { ...access, device: otherDevice });
  assert.equal(wrongOwner.value.error, 'task_not_found');
  assert((await tool('read', 'reconcile_task', requests)).error);
  const proven = await good('internal-control', 'reconcile_task', { ...requests, client_request_id: 'fixture-manual-live' });
  assert.equal(proven.result.state, 'RUNNING');
  session.state = 'unknown';
  const observed = await good('read', 'get_task', { task_id: original.task_id, detail: true });
  assert.equal(observed.task_id, original.task_id);
  assert.equal((await read(original.task_id)).occupancy_release, undefined);
  assert.equal(dispatchCapacity(app).inUse, 1);
  const released = await tool('internal-control', 'reconcile_task', requests);
  const receipt = released.value;
  assert.equal(receipt.state, 'UNKNOWN');
  assert.equal(receipt.result.occupancy_release.previous_state, 'RUNNING');
  assert.equal(receipt.result.occupancy_release.operation_id, receipt.operation_id);
  assert.equal(receipt.result.note, 'native_occupancy_unverified');
  assert.equal((await tool('internal-control', 'reconcile_task', requests)).value.operation_id, receipt.operation_id);
  assert.equal(writes.length, before);
  assert.equal(dispatchCapacity(app).inUse, 0);
  session.state = 'completed';
  await reconcileDispatchClaims({ app, occupancy: true });
  assert.equal((await good('read', 'list_tasks', { app, detail: true })).tasks.find(row => row.task_id === original.task_id).state, 'UNKNOWN');
  assert.equal((await read(original.task_id)).state, 'COMPLETED');
});

test.after(() => {
  assert.equal(removed.length, sequence);
  console.log('Mock session IDs removed per case:', removed.join(', '));
});
