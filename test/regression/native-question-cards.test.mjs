import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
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
import { acpWaiting, answerAcpElicitation } from '../../server/drivers/shared/acp-elicitation.mjs';
import { nativeRoute } from '../../server/apps/index.mjs';

assert(path.basename(homedir()).startsWith('.test-'));

function codexFixture() {
  const client = new EventEmitter(), calls = [];
  const state = new CodexState({ client, file: null });
  const user = { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'Review' }] };
  const question = { id: 'question', type: 'agentMessage', delivery: 'async', text: 'How should I verify this?',
    questions: [{ title: 'Verification scope', options: [{ label: 'Tests' }, { label: 'Lint' }] }] };
  const turn = { id: 'first-turn', status: 'inProgress', items: [user] };
  const thread = { id: 'thread', cwd: homedir(), settings: {}, turns: [turn] };
  state.threads.set(thread.id, thread);
  state.withWriter = async (_id, write) => write(thread);
  client.request = async (method, payload) => {
    calls.push({ method, payload });
    return { turn: { id: 'next-turn', status: 'inProgress', items: [] } };
  };
  client.emit('notification', { method: 'item/completed', params: { threadId: thread.id, turnId: turn.id, item: question } });
  // The final turn snapshot can omit metadata already sent in item/completed.
  client.emit('notification', { method: 'turn/completed', params: { threadId: thread.id,
    turn: { ...turn, status: 'completed', items: [user, { id: question.id, type: question.type, text: question.text }] } } });
  return { state, thread, question, calls };
}

test('Codex preserves async question metadata and reports the unanswered result in chat and overview state', () => {
  const { state, thread, question } = codexFixture();
  const chat = state.chat(thread.id), row = state.states(thread.id)[0];
  assert.equal(chat.waiting, 'q:');
  assert.equal(row.waiting, 'q:');
  assert.equal(row.waitingText, 'Verification scope');
  assert.deepEqual(chat.items.at(-1).questions, question.questions);
  assert.equal(chat.items.at(-1).delivery, 'async');
  assert.deepEqual(chat.questions.requests[0].buttons.map(button => button.label), ['Tests', 'Lint', 'Send']);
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

test('Codex options, custom answers and normal sends use turn/start and clear a question only after native evidence', async () => {
  for (const [label, answer] of [
    ['Tests', { n: 0 }],
    ['Run the focused fixture', { n: 2, fields: [{ n: 0, value: 'Run the focused fixture' }] }],
    ['Manual follow-up', null],
  ]) {
    const { state, thread, calls } = codexFixture();
    const { id } = state.chat(thread.id).questions.requests[0];
    const options = answer ? { question: { id, ...answer } } : undefined;
    await state.send(thread.id, [{ type: 'text', text: label }], 'idle', 'answer-id', null, options);
    assert.deepEqual(calls.map(({ method, payload }) => [method, payload.input]), [
      ['turn/start', [{ type: 'text', text: label }]],
    ]);
    assert.equal(state.chat(thread.id).waiting, '');
    assert.equal(state.states(thread.id)[0].waiting, '');
    if (options) await assert.rejects(state.send(thread.id, [], 'idle', 'duplicate', null, options), /已处理/);
    assert.equal(calls.length, 1);
  }
});

test('Codex async questions with multiple prompts keep their choices and accept a custom answer for each prompt', async () => {
  const { state, thread, calls } = codexFixture();
  thread.turns[0].items.at(-1).questions.push({ title: 'Delivery', options: ['Report', 'Patch'] });
  const [card] = state.chat(thread.id).questions.requests;
  assert.deepEqual(card.fields[0].options.map(option => option.label), ['Tests', 'Lint']);
  assert.deepEqual(card.fields[2].options.map(option => option.label), ['Report', 'Patch']);
  await state.send(thread.id, [], 'idle', 'answer-id', null, { question: { id: card.id, n: 0,
    fields: [{ n: 0, value: 'Lint' }, { n: 2, value: 'Report' }, { n: 3, value: 'Brief summary' }] } });
  assert.deepEqual(calls[0].payload.input, [{ type: 'text', text: 'Verification scope：Lint\nDelivery：Brief summary' }]);
});

function acpFixture(app, Runtime, prefix) {
  const replies = [];
  const runtime = new Runtime();
  const client = { generation: 1, respond(id, value) { replies.push([id, value]); }, reject: assert.fail };
  runtime.client = client;
  const binding = { threadId: prefix + 'fixture', projectPath: homedir(), deviceId: 'owner' };
  const turn = { client, binding, requestId: 'prompt-id', pending: new Map(), accepted: true };
  runtime.active.set(binding.threadId, turn);
  const receive = frame => app === 'agy' ? runtime.requestPermission(client, frame) : runtime.permission(client, frame);
  const view = createAcpWindowUi({ app, makeBinding: () => binding, runtime, queue: {} });
  const chat = () => app === 'agy' ? agyChat(binding, [], turn) : view.chat(binding, { rows: [], config: {} }, turn, [], 80);
  return { turn, chat, receive, binding, replies };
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
    answerAcpElicitation(turn, binding, { id: chat().questions.requests[0].id, n: 1 });
    assert.deepEqual(replies, [[7, { action: 'accept', content: { scope: 'tests', retry: false } }],
      ['7', { action: 'cancel' }], [8, { action: 'decline' }]]);
    assert.equal(chat().questions, null);
    assert.equal(acpWaiting(turn).waiting, '');
  });
}
