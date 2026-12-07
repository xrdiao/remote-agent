import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentDefinitions } from '../../server/agents/definitions.mjs';
import { AgyRuntime } from '../../server/drivers/agy/state.mjs';
import { createAgyTaskAdapter } from '../../server/drivers/agy/task.mjs';
import { GrokAcpRuntime } from '../../server/drivers/cursor/acp/state.mjs';
import { createGrokTask } from '../../server/drivers/cursor/acp/task.mjs';
import { DevinAcpRuntime } from '../../server/drivers/devin/acp/state.mjs';
import { createDevinAcpTask } from '../../server/drivers/devin/acp/task.mjs';
import { acpWaiting } from '../../server/drivers/shared/acp-elicitation.mjs';
import { createNativeTaskRoutes } from '../../server/integrations/ra-mcp/native-apps.mjs';
import { approveTask, createTask, refreshTask, startTask } from '../../server/integrations/ra-mcp/tasks.mjs';

assert(path.basename(homedir()).startsWith('.test-'));
const device = { id: 'fixture-owner' };
const auth = { scope: 'ra:control' };
const nativeIdOf = pending => pending.native.rpcRequestId ?? pending.native.requestId;
const options = [
  { optionId: 'allow-fixture', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject-fixture', name: 'Reject once', kind: 'reject_once' },
  { optionId: 'always-fixture', name: 'Always allow', kind: 'allow_always' },
];

async function fixture(app, runtime, prefix, adapter, confirmPermissions) {
  const sessionId = randomUUID();
  const binding = { app, threadId: prefix + sessionId, transportId: app + ':acp',
    projectPath: homedir(), deviceId: device.id, windowId: prefix ? 'backend' : '' };
  const routes = createNativeTaskRoutes(() => ({ [app]: { definition: agentDefinitions[app], task: adapter } }));
  const { task_id: taskId } = createTask(device, { app, prompt: 'fixture ACP prompt', project_path: binding.projectPath,
    thread_id: binding.threadId, window_id: binding.windowId });
  const replies = [];
  const notifications = [];
  const toolByRpcId = new Map();
  const client = { generation: randomUUID(), reject: assert.fail,
    notify(method, params) { notifications.push([method, params]); }, respond(id, response) {
    replies.push([id, response]);
    if (confirmPermissions && response.outcome?.outcome === 'selected') queueMicrotask(() => update({
      sessionUpdate: 'tool_call_update', toolCallId: toolByRpcId.get(id), status: 'completed',
    }));
  } };
  const turn = { binding, client, requestId: taskId, accepted: true, state: 'running', output: '',
    pending: new Map(), tools: new Map(), nativeTools: new Map(), approvals: new Map(), rows: [] };
  runtime.client = client;
  runtime.active.set(binding.threadId, turn);
  runtime.turns.set(taskId, turn);
  if (app === 'agy') runtime.sessions.set(sessionId, { client, rows: turn.rows });
  function update(update) {
    runtime.update(client, { method: 'session/update', params: { sessionId, update } });
  }
  function receive(id, method, params) {
    const frame = { id, method, params: { sessionId, ...params } };
    if (app === 'agy') runtime.requestPermission(client, frame);
    else runtime.permission(client, frame);
  }
  function permission(id, toolCallId, offered = options) {
    toolByRpcId.set(id, toolCallId);
    receive(id, 'session/request_permission', { toolCall: { toolCallId, title: toolCallId }, options: offered });
  }
  let taskRow;
  const read = () => refreshTask(device, taskId, row => {
    taskRow = row;
    return routes.readTaskNativeProgress(device, row);
  }, { automatic: true });
  const prepare = (request, native = taskRow.pending.native) =>
    routes.prepareNativeTaskApproval(device, { ...taskRow, pending: { ...taskRow.pending, native } }, request, auth);
  const approve = request => approveTask(device, taskId, request,
    (row, input) => routes.prepareNativeTaskApproval(device, row, input, auth));
  const cancel = async () => {
    const plan = await routes.cancelNativeTask(device, taskRow, { auth, checkOnly: true });
    assert.equal(plan.supported, true);
    return routes.cancelNativeTask(device, taskRow, { auth, binding: plan.binding });
  };
  const sent = await startTask(device, taskId, () => ({
    state: 'ACKNOWLEDGED', request_id: taskId, native_message_id: taskId, native_turn_id: taskId,
    ...(app === 'cursor' && { native_generation_id: client.generation }),
  }));
  assert.equal(sent.state, 'ACKNOWLEDGED', JSON.stringify(sent));
  return { turn, runtime, replies, notifications, permission, receive, update, read, prepare, approve, cancel, sessionId };
}

for (const [app, Runtime, prefix, makeTask] of [
  ['cursor', GrokAcpRuntime, 'acp/grok/', runtime => createGrokTask({ runtime, allowWorkspace: () => true })],
  ['devin', DevinAcpRuntime, 'acp/devin-cli/', runtime => createDevinAcpTask({ runtime, allows: () => true })],
  ['agy', AgyRuntime, '', runtime => createAgyTaskAdapter(agentDefinitions.agy, { runtime, allowWorkspace: () => true })],
]) {
  const setup = (confirmPermissions = true) => {
    const runtime = new Runtime({ ackMs: 50 });
    return fixture(app, runtime, prefix, makeTask(runtime), confirmPermissions);
  };

  test(app + ' MCP preserves concurrent permissions and answers numeric and string wire IDs once each', async () => {
    const { turn, runtime, replies, permission, read, prepare, approve } = await setup();
    permission('first-fixture-id', 'first-tool');
    const first = await read();
    assert.equal(first.state, 'WAITING');
    assert.equal(nativeIdOf(first.pending), 'first-fixture-id');
    permission(14, 'numeric-tool');
    permission('14', 'string-tool');
    assert.equal(turn.pending.size, 3);
    assert.equal(acpWaiting(turn).waiting, 'approval');
    const concurrent = await read();
    assert.equal(concurrent.state, 'WAITING');
    assert.equal(concurrent.pending?.id, first.pending.id);

    const firstDecision = { kind: 'permission', request_id: first.pending.id, decision: 'once' };
    const delayed = await prepare(firstDecision);
    const firstApproval = await approve(firstDecision);
    assert.equal(firstApproval.approval_response.state, 'CONFIRMED');
    assert.notEqual(firstApproval.state, 'RUNNING');
    await assert.rejects(delayed.submit(), /native_approval_not_current/);
    assert.equal(turn.pending.size, 2);

    const numeric = await read();
    assert.equal(numeric.state, 'WAITING');
    assert.equal(nativeIdOf(numeric.pending), 14);
    await assert.rejects(approve(firstDecision), /native_approval_not_current/);
    const reject = { kind: 'permission', request_id: numeric.pending.id, decision: 'reject' };
    await assert.rejects(approve({ ...reject, decision: 'always' }), /permission_must_be_once_or_reject/);
    const numericApproval = await approve(reject);
    assert.equal(numericApproval.approval_response.state, 'CONFIRMED');
    assert.notEqual(numericApproval.state, 'RUNNING');

    const string = await read();
    assert.equal(string.state, 'WAITING');
    assert.equal(nativeIdOf(string.pending), '14');
    assert.notEqual(string.pending.id, numeric.pending.id);
    const lastDecision = { kind: 'permission', request_id: string.pending.id, decision: 'once' };
    await assert.rejects(prepare(lastDecision, numeric.pending.native), /native_approval_not_current/);
    const generationKey = app === 'cursor' ? 'generationId' : 'connectionGeneration';
    await assert.rejects(prepare(lastDecision, { ...string.pending.native, [generationKey]: randomUUID() }),
      /native_approval_not_current/);
    const late = await prepare(lastDecision);
    runtime.active.set(turn.binding.threadId, { ...turn, requestId: randomUUID() });
    await assert.rejects(late.submit(), /native_approval_not_current/);
    runtime.active.set(turn.binding.threadId, turn);
    assert.equal((await approve(lastDecision)).approval_response.state, 'CONFIRMED');
    assert.deepEqual(replies, [
      ['first-fixture-id', { outcome: { outcome: 'selected', optionId: 'allow-fixture' } }],
      [14, { outcome: { outcome: 'selected', optionId: 'reject-fixture' } }],
      ['14', { outcome: { outcome: 'selected', optionId: 'allow-fixture' } }],
    ]);
    assert.equal(turn.pending.size, 0);
    assert.equal((await read()).state, 'RUNNING');
  });

  test(app + ' MCP keeps question confirmation and resumes the remaining permission in arrival order', async () => {
    const { turn, replies, permission, receive, update, read, approve } = await setup();
    permission(21, 'first-tool');
    receive(22, 'elicitation/create', { message: 'Fixture question',
      requestedSchema: { type: 'object', properties: { scope: { type: 'string', enum: ['tests'] } } } });
    permission(23, 'last-tool');
    const question = await read();
    assert.equal(question.state, 'WAITING');
    assert.equal(question.pending.kind, 'question');
    const approval = await approve({ kind: 'question', request_id: question.pending.id, decision: 'once', answers: [['tests']] });
    assert.equal(approval.approval_response.state, 'UNCONFIRMED');
    assert.equal(acpWaiting(turn).waiting, 'q:');
    assert.equal(turn.pending.size, 3);

    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture native follow-up' } });
    const next = await read();
    assert.equal(next.state, 'WAITING');
    assert.equal(next.pending.kind, 'permission');
    assert.equal(nativeIdOf(next.pending), 21);
    assert.equal(next.approval_response.state, 'CONFIRMED');
    assert.equal(next.approval_response.request_id, question.pending.id);
    assert.deepEqual(replies, [[22, { action: 'accept', content: { scope: 'tests' } }]]);
    assert.equal(turn.pending.size, 2);
    await approve({ kind: 'permission', request_id: next.pending.id, decision: 'reject' });
    assert.equal(nativeIdOf((await read()).pending), 23);
  });

  test(app + ' MCP skips unanswerable permissions and preserves a unique reject beside ambiguous allow options', async () => {
    const { turn, replies, notifications, permission, read, approve, cancel, sessionId } = await setup();
    const [allow, reject, always] = options;
    const ambiguousAllow = [allow, { ...allow, optionId: 'another-allow' }];
    permission(41, 'unanswerable-tool', app === 'agy' ? [always] : ambiguousAllow);
    const [unanswerable] = turn.pending.values();
    assert(unanswerable);
    permission('41', 'rejectable-tool', [...ambiguousAllow, reject]);
    permission(42, 'allowable-tool');

    const first = await read();
    assert.equal(first.state, 'WAITING');
    assert.equal(nativeIdOf(first.pending), '41');
    assert.deepEqual(first.pending.options, [app === 'agy' ? reject.name : reject.optionId]);
    const decision = { kind: 'permission', request_id: first.pending.id, decision: 'once' };
    await assert.rejects(approve(decision), /native_permission_option_not_once/);
    assert.deepEqual(replies, []);
    assert.equal((await approve({ ...decision, decision: 'reject' })).approval_response.state, 'CONFIRMED');

    const next = await read();
    assert.equal(next.state, 'WAITING');
    assert.equal(nativeIdOf(next.pending), 42);
    assert.equal((await approve({ ...decision, request_id: next.pending.id })).approval_response.state, 'CONFIRMED');
    const remaining = await read();
    assert.equal(remaining.state, 'WAITING');
    assert.equal(nativeIdOf(remaining.pending), 41);
    assert.deepEqual(remaining.pending.options, []);
    assert.equal(remaining.pending.reason, 'native_permission_option_not_once');
    for (const decision of ['once', 'reject']) {
      await assert.rejects(approve({ kind: 'permission', request_id: remaining.pending.id, decision }),
        /native_permission_option_not_once/);
    }
    assert.equal(acpWaiting(turn).waiting, 'approval');
    assert.deepEqual([...turn.pending.values()], [unanswerable]);

    await cancel();
    assert.deepEqual(notifications, [['session/cancel', { sessionId }]]);
    assert.deepEqual(replies, [
      ['41', { outcome: { outcome: 'selected', optionId: reject.optionId } }],
      [42, { outcome: { outcome: 'selected', optionId: allow.optionId } }],
    ]);
  });

  if (app !== 'agy') test(app + ' MCP exposes the next permission while the previous response lacks native proof', async () => {
    const { turn, replies, permission, read, approve } = await setup(false);
    permission(31, 'first-tool');
    permission(32, 'last-tool');
    const first = await read();
    const result = await approve({ kind: 'permission', request_id: first.pending.id, decision: 'once' });
    assert.equal(result.approval_response.state, 'UNCONFIRMED');
    assert.equal(turn.pending.size, 1);
    const next = await read();
    assert.equal(next.state, 'WAITING');
    assert.equal(nativeIdOf(next.pending), 32);
    assert.equal(next.approval_response.state, 'UNCONFIRMED');
    assert.deepEqual(replies, [[31, { outcome: { outcome: 'selected', optionId: 'allow-fixture' } }]]);
  });
}
