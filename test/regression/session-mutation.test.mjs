import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { agentDefinitions } from '../../server/agents/definitions.mjs';
import { FusionAgent } from '../../server/fusion/agent.mjs';
import { fusionState } from '../../server/fusion/state.mjs';
import { createNativeTaskRoutes } from '../../server/integrations/ra-mcp/native-apps.mjs';
import { evidence } from '../../server/integrations/ra-mcp/task-adapter.mjs';
import { approveTask, cancelTask, createTask, getStoredTask, startTask } from '../../server/integrations/ra-mcp/tasks.mjs';
import { Session } from '../../server/session.mjs';
import { matchesNativeTaskSignal, matchesNativeTurn, nativeConversationKey } from '../../server/session/identity.mjs';
import { dispatchCapacity, registerDispatchActivity } from '../../server/agent/dispatch-capacity.mjs';
import { isCurrentMcpMutation, withSessionMutation } from '../../server/session/mutation.mjs';

fusionState.initialize();

const blocked = { code: 'native_session_claimed', outcomeUnknown: false };
const device = { id: 'isolated-paired-device' };

function pwaView(binding, dispatch) {
  return { ...binding, mode: 'chat', sel: 1, selectionKey() {
    return [this.app, this.windowId || '', this.threadId].join('|');
  }, withFocus(action) { return action(); }, dispatch };
}

test('MCP send holds the same conversation against PWA and Fusion controls', async () => {
  const threadId = 'ses_' + randomUUID();
  const binding = { app: 'opencode', threadId, windowId: process.env.HOME };
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const writes = [];
  const { sendNativeMessage } = createNativeTaskRoutes(() => ({
    opencode: { definition: agentDefinitions.opencode, task: { async send(exact, args) {
      writes.push(args.operation_id);
      started.resolve();
      await gate.promise;
      const ids = { nativeRequestId: args.operation_id, nativeMessageId: 'native-user' };
      return { binding: exact, ...ids, outcome: 'submitted', proof: evidence('submission', exact, ids) };
    } } },
  }));
  const request = randomUUID();
  const send = () => sendNativeMessage(device, { app: binding.app, window_id: binding.windowId,
    thread_id: threadId, operation_id: request, message: 'fixture' }, { scope: 'ra:control' });
  const result = send();
  try {
    await started.promise;
    const pwa = pwaView(binding, () => assert.fail('blocked PWA must not write'));
    for (const t of ['send', 'stop', 'opencodeQuestion'])
      await assert.rejects(Session.prototype.handleSelected.call(pwa, { t }), blocked);
    const attempt = { id: 'attempt', app: binding.app, bindingId: 'binding', native: { threadId, turnId: 'turn' } };
    const fusion = { openBinding() { assert.fail('blocked Fusion must not open a write context'); },
      active: new Map([[attempt.id, { current: () => attempt, binding, run: { effects: [] } }]]) };
    await assert.rejects(FusionAgent.prototype.stop.call(fusion, attempt.id), blocked);
    await assert.rejects(FusionAgent.prototype.nativeAction.call(fusion,
      { attempts: [attempt], bindings: [{ ...binding, id: 'binding' }] }, attempt.id,
      { bindingId: 'binding', id: 'request', kind: 'permission' }), blocked);
    await assert.rejects(send(), blocked);
    assert.deepEqual(writes, [request]);
  } finally { gate.resolve(); }
  assert.equal((await result).state, 'ACKNOWLEDGED');
  const pwa = pwaView(binding, () => true);
  assert.equal(await Session.prototype.handleSelected.call(pwa, { t: 'stop' }), true);
});

test('PWA send prevents MCP cancel or approval from changing the ledger before acquiring the session', async () => {
  const project = await mkdtemp(join(process.env.RA_MCP_TEST_ROOT, 'session-mutation-'));
  const binding = { app: 'claude', threadId: randomUUID(), windowId: '' };
  const staged = createTask(device, { app: binding.app, thread_id: binding.threadId, project_path: project, prompt: 'fixture' });
  const task = await startTask(device, staged.task_id, (row, _approval, _commit, beforeSubmit) => {
    beforeSubmit({ threadId: binding.threadId, requestId: row.task_id, method: 'query', messageId: row.task_id });
    return { state: 'ACKNOWLEDGED', request_id: row.task_id, native_message_id: row.task_id, native_turn_id: row.task_id,
      pending: { kind: 'permission', id: 'fixture-approval', native: { turnId: row.task_id, messageId: row.task_id } } };
  });
  assert.equal(task.state, 'WAITING');
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const pending = Session.prototype.handleSelected.call(pwaView(binding, () => {
    started.resolve();
    return gate.promise;
  }), { t: 'send' });
  try {
    await started.promise;
    await assert.rejects(cancelTask(device, task.task_id, () => assert.fail('unexpected native cancel'), randomUUID()), blocked);
    await assert.rejects(approveTask(device, task.task_id, { kind: 'permission', request_id: 'fixture-approval',
      decision: 'once', operationId: randomUUID() }, () => assert.fail('unexpected native approval')), blocked);
    const current = getStoredTask(device, task.task_id);
    assert.equal(current.state, 'WAITING');
    assert.equal(current.pending.id, 'fixture-approval');
    assert.equal(current.cancel_requested, undefined);
    assert.equal(current.approval_response, undefined);
    assert.equal(await withSessionMutation({ ...binding, threadId: randomUUID() }, 'fusion', () => 'independent'), 'independent');
  } finally { gate.resolve(); }
  await pending;
});

test('Codex window aliases share the same claim and only an internal MCP view may borrow it', async () => {
  const backend = { app: 'codex', threadId: randomUUID(), windowId: 'backend' };
  const window = { ...backend, windowId: 'editor-target' };
  let inherited;
  await withSessionMutation(backend, 'mcp', async () => {
    assert(isCurrentMcpMutation(window));
    await assert.rejects(withSessionMutation(window, 'pwa', () => assert.fail('same native thread')), blocked);
    const queued = Promise.withResolvers();
    inherited = queued.promise.then(() => isCurrentMcpMutation(window));
    setImmediate(queued.resolve);
  });
  assert.equal(await inherited, false);
  await assert.rejects(withSessionMutation(window, 'fusion', () => { throw Error('fixture failure'); }), /fixture failure/);
  assert.equal(await withSessionMutation(backend, 'pwa', () => true), true);
});

test('explicit idle queue preserves its task ID when a PWA action holds the session', async () => {
  const project = await mkdtemp(join(process.env.RA_MCP_TEST_ROOT, 'queued-mutation-'));
  const binding = { app: 'claude', threadId: randomUUID(), windowId: '' };
  const intent = { device: device.id, client: 'fixture-durable-client' };
  const original = createTask(device, { app: binding.app, thread_id: binding.threadId, project_path: project,
    prompt: 'fixture queued intent', when: 'queue' }, { dispatchIntent: intent });
  const writes = [];
  const launch = () => startTask(device, original.task_id, (row, _approval, _commit, beforeSubmit) =>
    withSessionMutation(row, 'mcp', () => {
      beforeSubmit({ threadId: row.thread_id, requestId: row.task_id, method: 'query', messageId: row.task_id });
      writes.push(row.task_id);
      return { state: 'ACKNOWLEDGED', request_id: row.task_id, native_message_id: row.task_id, native_turn_id: row.task_id };
    }), undefined, { compact: true, authorizeDispatch: stored => assert.equal(stored.client, intent.client) });
  await withSessionMutation(binding, 'pwa', async () => {
    const result = await launch();
    assert.equal(result.task_id, original.task_id);
    assert.equal(result.state, 'QUEUED', JSON.stringify(result));
    assert.deepEqual(writes, []);
  });
  await new Promise(resolve => setTimeout(resolve, 2050));
  const acknowledged = await launch();
  assert.equal(acknowledged.state, 'ACKNOWLEDGED');
  assert.equal(acknowledged.task_id, original.task_id);
  assert.deepEqual(writes, [original.task_id]);
});

test('Fusion rereads a stopped or replaced turn while holding the session', async () => {
  const threadId = 'ses_' + randomUUID(), attemptId = randomUUID();
  const binding = { app: 'opencode', threadId, windowId: process.env.HOME };
  const native = { turnId: 'original', threadId, messageId: 'native-user' };
  const stale = { ...native, current: true };
  const active = new Map([[attemptId, { current: () => ({ native }), binding, run: { effects: [] },
    context: {}, provider: {
      async readTurn() { return { threadId, turnId: 'replacement', current: true }; },
      async stop() { assert.fail('never stop a replacement turn'); },
    } }]]);
  await assert.rejects(FusionAgent.prototype.stop.call({ active }, attemptId, stale), /不能停止其他执行/);
});

test('native identity groups PWA, worker and task occupancy and keeps peer sessions distinct', () => {
  const thread = randomUUID();
  const pwa = { app: 'codex', windowId: 'editor-target', threadId: thread };
  const task = { app: 'codex', window_id: 'backend', thread_id: thread };
  const remote = { ...pwa, host: 'ra-peer:another-machine' };
  assert.equal(nativeConversationKey(pwa), nativeConversationKey(task));
  assert.notEqual(nativeConversationKey(remote), nativeConversationKey(task));

  const observe = (source, binding) => registerDispatchActivity(source, () => [{
    ...binding, id: thread, status: 'running', nativeObservedAt: Date.now(),
  }]);
  observe('identity-test-pwa', pwa);
  observe('identity-test-mcp', task);
  const capacity = dispatchCapacity('codex', { details: true });
  assert.ok(capacity.holders.some(rows => rows.some(row => row.source === 'identity-test-pwa')
    && rows.some(row => row.source === 'identity-test-mcp')));
  registerDispatchActivity('identity-test-pwa', () => []);
  registerDispatchActivity('identity-test-mcp', () => []);
});

test('native events must carry the original binding and recorded request, queue or generation', () => {
  const threadId = randomUUID();
  const binding = { app: 'codex', windowId: 'backend', threadId, projectPath: '/test',
    deviceId: 'owner', transportId: 'codex:app-server' };
  const task = { app: 'codex', window_id: 'backend', thread_id: threadId, project: '/test', device: 'owner',
    native_request_id: 'request-1', native_queue_id: 'queue-1', cancel_native_turn_id: 'turn-1',
    cancel_native_generation_id: 'generation-1', dispatch_boundary: { message_id: 'message-1' } };
  assert(matchesNativeTaskSignal(task, { binding, nativeQueueId: 'queue-1', nativeRequestId: 'request-1' }));
  assert(matchesNativeTaskSignal(task, { binding, nativeMessageId: 'message-1', nativeTurnId: 'turn-1' }));
  assert(!matchesNativeTaskSignal(task, { binding }));
  assert(!matchesNativeTaskSignal(task, { binding, generationId: 'different', nativeMessageId: 'message-1' }));
  assert(!matchesNativeTaskSignal(task, { binding: { ...binding, projectPath: '/other' }, nativeQueueId: 'queue-1' }));
  assert(!matchesNativeTaskSignal(task, { binding: { ...binding, deviceId: 'other-owner' }, nativeQueueId: 'queue-1' }));

  const turn = { threadId, turnId: 'turn-1', generationId: 'generation-1' };
  assert(matchesNativeTurn(turn, { threadId, turnId: 'turn-1' }));
  assert(!matchesNativeTurn(turn, { ...turn, generationId: 'different' }));
});
