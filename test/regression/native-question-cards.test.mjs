import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodexState } from '../../server/drivers/codex/app-server/state.mjs';
import { preserveAsyncQuestions } from '../../server/drivers/codex/app-server/questions.mjs';
import { DevinAcpRuntime } from '../../server/drivers/devin/acp/state.mjs';
import { GrokAcpRuntime } from '../../server/drivers/cursor/acp/state.mjs';
import { AgyRuntime } from '../../server/drivers/agy/state.mjs';
import { agyChat } from '../../server/drivers/agy/ui.mjs';
import { createAcpWindowUi } from '../../server/drivers/shared/acp-window-ui.mjs';
import { acpWaiting, answerAcpElicitation, observeAcpElicitation } from '../../server/drivers/shared/acp-elicitation.mjs';
import { agentDefinitions } from '../../server/agents/definitions.mjs';
import { createNativeTaskRoutes } from '../../server/core/native-apps.mjs';
import { createAgyTaskAdapter } from '../../server/drivers/agy/task.mjs';
import { createDevinAcpTask } from '../../server/drivers/devin/acp/task.mjs';
import { createGrokTask } from '../../server/drivers/cursor/acp/task.mjs';
import { fusionStatusEvent } from '../../server/fusion/task-events.mjs';
import { createDevinFusion } from '../../server/drivers/devin/fusion-acp.mjs';
import { nativeRoute } from '../../server/apps/index.mjs';

assert(path.basename(homedir()).startsWith('.test-'));

function codexFixture({ running = false, file = null } = {}) {
  const client = new EventEmitter(), calls = [];
  const state = new CodexState({ client, file });
  const user = { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'Review' }] };
  const question = { id: 'question', type: 'agentMessage', delivery: 'async', text: 'How should I verify this?',
    questions: [{ title: 'Verification scope', options: [{ label: 'Tests' }, { label: 'Lint' }] }] };
  const turn = { id: 'first-turn', status: 'inProgress', items: [user] };
  const thread = { id: 'thread', cwd: homedir(), settings: {}, turns: [turn] };
  state.threads.set(thread.id, thread);
  state.withWriter = async (_id, write) => write(thread);
  state.refresh = async () => thread;
  client.request = async (method, payload) => {
    calls.push({ method, payload });
    return { turn: { id: 'next-turn', status: 'inProgress', items: [] } };
  };
  client.emit('notification', { method: 'item/completed', params: { threadId: thread.id, turnId: turn.id, item: question } });
  // The final turn snapshot can omit metadata already sent in item/completed.
  if (!running) client.emit('notification', { method: 'turn/completed', params: { threadId: thread.id,
    turn: { ...turn, status: 'completed', items: [user, { id: question.id, type: question.type, text: question.text }] } } });
  return { state, client, thread, question, calls };
}

test('Codex preserves async question metadata and reports the unanswered result in chat and overview state', () => {
  const { state, thread, question } = codexFixture();
  const chat = state.chat(thread.id), row = state.states(thread.id)[0];
  assert.equal(chat.waiting, 'q:');
  assert.equal(row.waiting, 'q:');
  assert.equal(row.waitingText, 'Verification scope');
  assert.deepEqual(chat.items.at(-1).questions, question.questions);
  assert.equal(chat.items.at(-1).delivery, 'async');
  assert.deepEqual(chat.questions.requests[0].buttons.map(button => button.role), ['submit', 'skip']);
  assert.deepEqual(chat.questions.requests[0].fields[0].options.map(option => option.label), ['Tests', 'Lint']);
  const rollout = { ...thread, turns: thread.turns.map(turn => ({ ...turn, items: turn.items.map(item => (
    item.id === question.id ? { id: item.id, type: item.type, text: item.text } : item
  )) })) };
  assert.equal(state.chat(thread.id, 60, preserveAsyncQuestions(thread, rollout)).waiting, 'q:');
  assert.equal(state.chat(thread.id, 60, { ...rollout, id: 'another-thread' }).waiting, '');

  state.requests.set(12, { id: 12, method: 'item/tool/requestUserInput', params:
    { threadId: thread.id, turnId: 'first-turn', questions: [{ id: 'block', question: 'Blocking question' }] } });
  assert.equal(state.chat(thread.id).waitingText, 'Blocking question');
  assert.equal(state.chat(thread.id).questions.requests.length, 1);
  assert.match(state.chat(thread.id).questions.requests[0].id, /^async:/);
  state.requests.delete(12);
  thread.turns.push({ id: 'next', status: 'completed', items: [
    { id: 'answer', type: 'userMessage', content: [{ type: 'text', text: 'Manual answer' }] },
  ] });
  assert.equal(state.chat(thread.id).waiting, '');
});

function codexAction(state, thread, role, fields = []) {
  const [card] = state.chat(thread.id).questions.requests;
  return { id: card.id, n: card.buttons.find(row => row.role === role).n, fields };
}

test('Codex writes an idle answer via turn/start and a running answer via turn/steer', async () => {
  for (const [running, label] of [[false, 'Tests'], [true, 'Run focused tests']]) {
    const { state, thread, calls } = codexFixture({ running });
    const action = codexAction(state, thread, 'submit', [{ n: 0, value: label }]);
    await state.answerInteraction(thread.id, action);
    assert.deepEqual(calls.map(({ method, payload }) => [method, payload.input, payload.expectedTurnId]), [
      [running ? 'turn/steer' : 'turn/start', [{ type: 'text', text: label }], running ? 'first-turn' : undefined],
    ]);
    assert.equal(state.chat(thread.id).waiting, '');
    await state.answerInteraction(thread.id, action);
    assert.equal(calls.length, 1);
  }
});

test('Codex async groups preserve protocol values, description and custom answers in their own prompt', async () => {
  const { state, thread, calls } = codexFixture();
  thread.turns[0].items.at(-1).questions.push({ title: 'Delivery', options: [
    { title: 'Report', value: 'native-summary', description: 'Summarize the result' }, 'Patch',
  ] });
  const [card] = state.chat(thread.id).questions.requests;
  assert.equal(card.fields.length, 2);
  assert.deepEqual(card.fields[0].options.map(option => option.label), ['Tests', 'Lint']);
  assert.deepEqual(card.fields[1].options, [
    { label: 'Report', value: 'native-summary', description: 'Summarize the result' }, { label: 'Patch', value: 'Patch' },
  ]);
  assert.equal(card.fields[1].allowCustom, true);
  const action = codexAction(state, thread, 'submit', [{ n: 0, value: 'Lint' }, { n: 1, value: 'Brief summary' }]);
  await state.answerInteraction(thread.id, action);
  assert.deepEqual(calls[0].payload.input, [{ type: 'text', text: 'Verification scope：Lint\nDelivery：Brief summary' }]);
});

test('Codex requestUserInput with isOther retains options and does not loosen a closed enum', async () => {
  const { state, thread, client } = codexFixture({ running: true });
  const reply = [];
  state.writers.add(thread.id);
  client.replyToRequest = async (request, result) => { reply.push([request.id, result]); };
  state.requests.set(8, { id: 8, method: 'item/tool/requestUserInput', params: {
    threadId: thread.id, turnId: 'first-turn', questions: [
      { id: 'free', question: 'Delivery', isOther: true, options: [{ label: 'Report', description: 'Written evidence' }] },
      { id: 'closed', question: 'Scope', isOther: false, options: [{ label: 'Tests' }] },
    ],
  } });
  const [card] = state.chat(thread.id).questions.requests;
  assert.equal(card.kind, 'question');
  assert.deepEqual(card.fields[0].options, [{ label: 'Report', value: 'Report', description: 'Written evidence' }]);
  assert.deepEqual(card.fields.map(field => field.allowCustom), [true, false]);
  const action = fields => codexAction(state, thread, 'submit', fields.map((value, n) => ({ n, value })));
  await assert.rejects(state.answerInteraction(thread.id, action(['Other report', 'Custom'])), /原生问题提供的选项/);
  await state.answerInteraction(thread.id, action(['Other report', 'Tests']));
  assert.deepEqual(reply, [[8, { answers: { free: { answers: ['Other report'] }, closed: { answers: ['Tests'] } } }]]);
  assert.equal(state.chat(thread.id).questions.requests[0].responseState, 'submitted');
});

test('Codex retries an explicitly refused steer after the original turn ends using the same native input ID', async () => {
  const { state, thread, client, calls } = codexFixture({ running: true });
  const original = client.request;
  client.request = async (method, payload, options) => {
    if (method !== 'turn/steer') return original(method, payload, options);
    calls.push({ method, payload });
    thread.turns[0].status = 'completed';
    throw Object.assign(new Error('no active turn to steer'), { code: -32600 });
  };
  await state.answerInteraction(thread.id, codexAction(state, thread, 'submit', [{ n: 0, value: 'Tests' }]));
  assert.deepEqual(calls.map(row => row.method), ['turn/steer', 'turn/start']);
  assert.equal(calls[0].payload.clientUserMessageId, calls[1].payload.clientUserMessageId);
});

test('Codex preserves unknown answers and settles the original late ACK without replay', async () => {
  const { state, thread, client } = codexFixture({ running: true });
  let submissions = 0, late;
  client.request = async (_method, _payload, options) => {
    submissions++;
    late = options.onLateResult;
    throw Object.assign(new Error('receipt timed out'), { code: 'CODEX_RPC_TIMEOUT' });
  };
  const action = codexAction(state, thread, 'submit', [{ n: 0, value: 'Tests' }]);
  await assert.rejects(state.answerInteraction(thread.id, action), { outcomeUnknown: true });
  assert.equal(state.chat(thread.id).questions.requests[0].responseState, 'unknown');
  await assert.rejects(state.answerInteraction(thread.id, action), { outcomeUnknown: true });
  late({ turnId: 'first-turn' });
  assert.equal(state.chat(thread.id).waiting, '');
  await state.answerInteraction(thread.id, action);
  assert.equal(submissions, 1);
});

test('Codex skips persist across metadata refresh and process restart without sending or affecting new items', async t => {
  const directory = await mkdtemp(path.join(homedir(), 'async-questions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'codex.json');
  const { state, thread, calls, question } = codexFixture({ running: true, file });
  const skip = codexAction(state, thread, 'skip');
  await state.answerInteraction(thread.id, skip);
  await state.answerInteraction(thread.id, skip);
  state.records.set(thread.id, {});
  state.remember(thread);
  assert.equal(state.chat(thread.id).waiting, '');
  assert.equal(calls.length, 0);
  const restarted = codexFixture({ running: true, file });
  assert.equal(restarted.state.chat(thread.id).waiting, '');
  restarted.thread.turns[0].items.push({ ...question, id: 'new-question' });
  assert.equal(restarted.state.chat(thread.id).waiting, 'q:');
  assert.notEqual(restarted.state.chat(thread.id).questions.requests[0].id, skip.id);
});

function acpFixture(app, Runtime, prefix) {
  const replies = [];
  const runtime = new Runtime();
  const client = { generation: 1, pending: new Map([['prompt-id', { method: 'session/prompt' }]]),
    respond(id, value) { replies.push([id, value]); }, reject: assert.fail };
  runtime.client = client;
  const binding = { threadId: prefix + 'fixture', projectPath: homedir(), deviceId: 'owner' };
  const turn = { client, binding, requestId: 'prompt-id', pending: new Map(), accepted: true };
  runtime.active.set(binding.threadId, turn);
  const receive = frame => app === 'agy' ? runtime.requestPermission(client, frame) : runtime.permission(client, frame);
  const view = createAcpWindowUi({ app, makeBinding: () => binding, runtime, queue: {} });
  const chat = () => app === 'agy' ? agyChat(binding, [], turn) : view.chat(binding, { rows: [], config: {} }, turn, [], 80);
  return { turn, chat, receive, binding, replies, runtime };
}

const requestedSchema = { type: 'object', required: ['scope', 'retry'],
  properties: { scope: { type: 'string', enum: ['tests', 'lint'] }, retry: { type: 'boolean' } } };
const params = { sessionId: 'fixture', message: 'Choose verification options', requestedSchema };

for (const [app, Runtime, prefix] of [
  ['devin', DevinAcpRuntime, 'acp/devin-cli/'], ['cursor', GrokAcpRuntime, 'acp/grok/'], ['agy', AgyRuntime, ''],
]) {
  test(`${app} ACP projects native elicitation into chat and overview and replies to its exact wire ID`, () => {
    assert.equal(typeof nativeRoute({ app, nativeTransport: app === 'agy' ? 'headless' : 'backend' }, 'codexRequest'), 'function');
    const { turn, chat, receive, binding, replies } = acpFixture(app, Runtime, prefix);
    receive({ method: 'elicitation/create', id: 7, params });
    receive({ method: 'ext/method', id: '7', params: { method: '_session/elicitation', params } });
    const { requests } = chat().questions;
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0].id, requests[1].id);
    assert.equal(chat().questions.src, app);
    assert.equal(chat().waiting, 'q:');
    assert.equal(acpWaiting(turn).waitingText, params.message + '\n' + params.message);
    assert.equal(acpWaiting(turn).waiting, 'q:');
    assert.equal(requests[0].kind, 'question');
    assert.throws(() => answerAcpElicitation(turn, { ...binding, deviceId: 'other' }, { id: requests[0].id, n: 2 }), /不属于/);
    assert.throws(() => answerAcpElicitation(turn, binding, { id: requests[0].id, n: 0 }), /必填/);
    answerAcpElicitation(turn, binding, { id: requests[0].id, n: 0,
      fields: [{ n: 0, value: 'tests' }, { n: 1, value: 'false' }] });
    answerAcpElicitation(turn, binding, { id: requests[1].id, n: 2 });
    receive({ method: '_session/elicitation', id: 8, params });
    answerAcpElicitation(turn, binding, { id: chat().questions.requests.find(request => !request.responseState).id, n: 1 });
    assert.deepEqual(replies, [[7, { action: 'accept', content: { scope: 'tests', retry: false } }],
      ['7', { action: 'cancel' }], [8, { action: 'decline' }]]);
    assert(chat().questions.requests.every(request => request.responseState === 'submitted'));
    assert.equal(acpWaiting(turn).waiting, 'q:');
    observeAcpElicitation(turn, 'agent_message_chunk');
    assert.equal(chat().questions, null);
    assert.equal(acpWaiting(turn).waiting, '');
  });
}

test('native form projection and answer handling enforce the same supported schema', async () => {
  const { turn, chat, receive, binding, replies } = acpFixture('devin', DevinAcpRuntime, 'acp/devin-cli/');
  const schema = { type: 'object', required: ['count', 'code', 'choices'], properties: {
    count: { type: 'integer', minimum: 0, maximum: 10 },
    code: { type: 'string', minLength: 5, maxLength: 7, pattern: '^[A-Z]+$' },
    choices: { type: 'array', minItems: 2, maxItems: 2, items: { enum: ['A', 'B', 'C'] } },
  } };
  receive({ method: 'elicitation/create', id: 70, params: { ...params, requestedSchema: schema } });
  const [question] = chat().questions.requests;
  const submit = (value, code, choices = ['A', 'C']) => answerAcpElicitation(turn, binding, { id: question.id, n: 0,
    fields: [{ n: 0, value }, { n: 1, value: code }, { n: 2, value: choices }] });
  assert.equal(question.fields.length, 3);
  for (const value of ['99', '-1', '4.5']) assert.throws(() => submit(value, 'ABCDEF'), /数值/);
  for (const code of ['ABC', 'ABCDEFGHI', 'ABCDEa']) assert.throws(() => submit('0', code), /文本/);
  assert.throws(() => submit('1', 'ABCDE', ['A']), /数量/);
  assert.throws(() => submit('1', 'ABCDE', ['A', 'D']), /有效/);
  assert.equal(replies.length, 0);
  assert.equal(chat().questions.requests[0].id, question.id);
  submit('10', 'ABCDE');
  assert.deepEqual(replies, [[70, { action: 'accept', content: { count: 10, code: 'ABCDE', choices: ['A', 'C'] } }]]);
  assert.equal(acpWaiting(turn).waiting, 'q:');
  observeAcpElicitation(turn, 'end_turn');
  assert.equal(acpWaiting(turn).waiting, '');

  receive({ method: 'elicitation/create', id: 71, params: { ...params, requestedSchema: {
    type: 'object', properties: { value: { type: 'integer', multipleOf: 2 } },
  } } });
  const [unsupported] = chat().questions.requests;
  assert(unsupported.buttons[0].disabled);
  assert.throws(() => answerAcpElicitation(turn, binding, { id: unsupported.id, n: 0 }), /schema_unsupported/);
  answerAcpElicitation(turn, binding, { id: unsupported.id, n: 1 });
  assert.deepEqual(replies.at(-1), [71, { action: 'decline' }]);
});

for (const [app, Runtime, prefix, transport, makeTask] of [
  ['agy', AgyRuntime, '', 'agy:acp', runtime => createAgyTaskAdapter(agentDefinitions.agy, { runtime, allowWorkspace: () => true })],
  ['cursor', GrokAcpRuntime, 'acp/grok/', 'cursor:acp', runtime => createGrokTask({ runtime, allowWorkspace: () => true })],
  ['devin', DevinAcpRuntime, 'acp/devin-cli/', 'devin:acp', runtime => createDevinAcpTask({ runtime, allows: () => true })],
]) {
  test(app + ' MCP question is correlated, answered once and confirmed only by native follow-up', async () => {
    const { turn, receive, runtime, replies, chat } = acpFixture(app, Runtime, prefix);
    const device = { id: 'owner' };
    Object.assign(turn.binding, { app, transportId: transport, windowId: app === 'agy' ? '' : 'backend' });
    turn.state = 'running';
    turn.output = '';
    turn.receiptTurnId = turn.requestId;
    runtime.turns.set(turn.requestId, turn);
    const task = makeTask(runtime);
    const routes = createNativeTaskRoutes(() => ({ [app]: { definition: agentDefinitions[app], task } }));
    const row = { app, device: device.id, task_id: turn.requestId, native_request_id: turn.requestId,
      native_message_id: turn.requestId, native_turn_id: turn.requestId, thread_id: turn.binding.threadId, project: homedir(),
      window_id: turn.binding.windowId, ...(app === 'cursor' && { native_generation_id: turn.client.generation }) };
    receive({ method: 'elicitation/create', id: 7, params });
    const waiting = await routes.readTaskNativeProgress(device, row);
    assert.equal(waiting.pending.kind, 'question');
    assert.equal(waiting.pending.native.rpcRequestId, 7);
    assert.equal(waiting.pending.native.nativeSessionId, 'fixture');
    assert.equal(waiting.pending.native.turnId, turn.requestId);
    const card = chat().questions.requests[0];
    assert.equal(card.id, waiting.pending.id);
    assert.equal(card.native.rpcRequestId, waiting.pending.native.rpcRequestId);
    if (app === 'devin') {
      const fusion = createDevinFusion({ runtime, driver: {
        session: { async readHistory() { return { rows: [], config: {} }; } },
      } });
      const { state } = await fusion.status(null, { ref: turn.binding });
      assert.equal(state.waiting, 'q:');
      assert.equal(state.question.id, card.id);
      for (const key of ['rpcRequestId', 'nativeSessionId', 'turnId'])
        assert.equal(state.question[key], waiting.pending.native[key]);
    }
    row.pending = waiting.pending;
    const answer = { kind: 'question', request_id: waiting.pending.id, decision: 'once', answers: [['tests'], ['false']] };
    const prepare = options => routes.prepareNativeTaskApproval(device, row, options, { scope: 'ra:control' });
    await assert.rejects(prepare({ ...answer, answers: [] }), /invalid_question_answers/);
    const prepared = await prepare(answer);
    assert.equal(prepared.approvalPlan.keepWaitingUntilConfirmed, true);
    assert.equal(await prepared.submit(), 'UNCONFIRMED');
    assert.deepEqual(replies, [[7, { action: 'accept', content: { scope: 'tests', retry: false } }]]);
    await assert.rejects(prepare(answer), /native_approval_not_current/);
    row.approval_response = { request_id: answer.request_id, decision: 'once', state: 'UNCONFIRMED' };
    const inFlight = await routes.readTaskNativeProgress(device, row);
    assert.equal(inFlight.pending.response_state, 'submitted');
    assert.equal(inFlight.adapterApprovalReceipt, undefined);
    observeAcpElicitation(turn, 'agent_message_chunk');
    const confirmed = await routes.readTaskNativeProgress(device, row);
    assert.equal(confirmed.waiting, '');
    assert.equal(confirmed.adapterApprovalReceipt?.requestId, answer.request_id);
    assert.equal(confirmed.adapterApprovalReceipt?.observed, 'agent_message_chunk');
    receive({ method: 'elicitation/create', id: 8, params: { ...params, mode: 'url', requestedSchema: undefined } });
    row.pending = (await routes.readTaskNativeProgress(device, row)).pending;
    assert.equal(row.pending.reason, 'acp_url_elicitation_unsupported');
    await assert.rejects(prepare({ ...answer, request_id: row.pending.id, answers: [] }), /acp_url_elicitation_unsupported/);
    const reject = await prepare({ ...answer, decision: 'reject', request_id: row.pending.id, answers: [] });
    assert.equal(await reject.submit(), 'UNCONFIRMED');
    assert.deepEqual(replies.at(-1), [8, { action: 'decline' }]);
  });
}

test('Fusion status and native response keep the ACP request identity used by PWA and MCP', async () => {
  const { turn, receive, runtime, binding, chat, replies } = acpFixture('devin', DevinAcpRuntime, 'acp/devin-cli/');
  receive({ method: 'elicitation/create', id: 41, params });
  const provider = createDevinFusion({ runtime, driver: {
    session: { async readHistory() { return { rows: [], config: {} }; } },
  } });
  const { state } = await provider.status(null, { ref: binding });
  const request = chat().questions.requests[0];
  assert.equal(state.question.id, request.id);
  assert.equal(state.question.rpcRequestId, 41);
  assert.deepEqual(fusionStatusEvent(state, { turnId: turn.requestId })[2], [turn.requestId, request.id]);
  assert.throws(() => provider.prepareInteraction(null, { ref: binding }, { kind: 'codexRequest', id: request.id, n: 0 },
    { turnId: turn.requestId }), /必填/);
  const submit = provider.prepareInteraction(null, { ref: binding }, { kind: 'codexRequest', id: request.id, n: 0,
    fields: [{ n: 0, value: 'tests' }, { n: 1, value: 'true' }] }, { turnId: turn.requestId });
  submit();
  assert.deepEqual(replies, [[41, { action: 'accept', content: { scope: 'tests', retry: true } }]]);
  assert.equal(acpWaiting(turn).waiting, 'q:');
  observeAcpElicitation(turn, 'end_turn');
  assert.equal(acpWaiting(turn).waiting, '');
});
