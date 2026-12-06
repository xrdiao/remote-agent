import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import test from 'node:test';
import { getAgent, getFusionProvider } from '../../server/agents/registry.mjs';
import { assertDriverReceipt, DRIVER_CONTRACT_VERSION, TaskAdapterError } from '../../server/drivers/contract.mjs';
import { createOpenCodeDriver, openCodeBinding, openCodeDriver, openCodeUi, fusionOpenCode } from '../../server/drivers/opencode/index.mjs';
import { OpenCodeClient } from '../../server/drivers/opencode/client.mjs';
import { OpenCodeState } from '../../server/drivers/opencode/state.mjs';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);

const directory = homedir();
const threadId = 'ses_fixture';
const binding = openCodeBinding(threadId, directory, 'fixture-device');
const model = { providerID: 'fixture', modelID: 'family/model' };
const request = {
  mode: 'start', requestId: 'original-request', messageId: 'original-message',
  model, variant: 'high', parts: [{ type: 'text', text: 'fixture prompt' }],
};

function fixture(reply) {
  const client = new OpenCodeClient(), calls = [];
  const state = new OpenCodeState(client);
  client.request = async (path, options) => {
    calls.push({ path, ...options });
    return reply?.(path, options, state);
  };
  return { driver: createOpenCodeDriver(state), calls, state };
}

test('a rejected OpenCode setting retains the typed driver outcome and reports advertised values', async () => {
  const { driver, state, calls } = fixture();
  state.models.set('fixture/family/model', { providerID: model.providerID, id: model.modelID,
    name: 'Fixture', variants: { high: {} } });
  state.setSelection(threadId, { key: 'fixture/family/model', variant: '' });
  const expected = driver.settings.readSettings(binding, 'effort').items.map(item => item.value);
  await assert.rejects(driver.settings.updateSettings(binding, 'effort', 'unsupported-fixture'), error => {
    assert(error instanceof TaskAdapterError);
    assert.equal(error.kind, 'definitely_not_applied');
    assert.equal(error.code, 'native_setting_not_available');
    assert.equal(error.outcomeUnknown, false);
    assert.equal(error.setting_feedback.kind, 'effort');
    assert.deepEqual(error.setting_feedback.available_values, expected);
    return true;
  });
  assert.deepEqual(calls, []);
});

test('registry uses the OpenCode driver faces and the grouped contract is frozen', () => {
  const registered = getAgent('opencode');
  assert.equal(registered.ui.adapter.attach, openCodeUi.adapter.attach);
  assert.equal(getFusionProvider('opencode'), fusionOpenCode);
  assert.equal(typeof registered.task.send, 'function');
  assert.equal(openCodeDriver.contractVersion, DRIVER_CONTRACT_VERSION);
  for (const group of ['runtime', 'session', 'submission', 'control', 'settings', 'files', 'events'])
    assert(Object.isFrozen(openCodeDriver[group]));
});

test('OpenCode submission stays unknown after HTTP acceptance and uses the original IDs when native user evidence arrives', async () => {
  let user;
  const { driver, state, calls } = fixture(() => {
    if (user) state.apply({ type: 'message.updated', properties: { info: user } });
    return null;
  });
  let value = assertDriverReceipt(await driver.submission.send(binding, request));
  assert.equal(value.outcome, 'unknown');
  assert.equal(value.proof, undefined);
  assert.deepEqual(value.ids, { nativeRequestId: request.requestId, nativeMessageId: request.messageId });

  const next = { ...request, messageId: 'next-message' };
  user = { id: next.messageId, sessionID: 'ses_foreign', role: 'user', time: { created: 100 } };
  value = await driver.submission.send(binding, next);
  assert.equal(value.outcome, 'unknown');

  const accepted = { ...request, messageId: 'accepted-message' };
  user = { ...user, id: accepted.messageId, sessionID: threadId };
  value = assertDriverReceipt(await driver.submission.send(binding, accepted));
  assert.equal(value.outcome, 'submitted');
  assert.deepEqual(value.proof.exactIds, { threadId, nativeRequestId: request.requestId, nativeMessageId: accepted.messageId });
  assert.deepEqual(calls[0], { path: '/session/' + threadId + '/prompt_async', directory, method: 'POST',
    body: { messageID: request.messageId, model, variant: 'high', parts: request.parts } });
  assert.equal(calls.length, 3);
});

test('OpenCode keeps native prompt defaults and command/compaction formats and rejects unsupported modes before write', async () => {
  const { driver, calls } = fixture(() => null);
  await driver.submission.send(binding, { ...request, model: undefined, variant: undefined });
  await driver.submission.send(binding, { ...request, method: 'command', command: 'review', commandArgs: 'changes' });
  await driver.submission.send(binding, { ...request, method: 'summarize', messageId: undefined });
  assert.deepEqual(calls.map(({ path, body }) => [path.split('/').at(-1), body]), [
    ['prompt_async', { messageID: request.messageId, parts: request.parts }],
    ['command', { messageID: request.messageId, command: 'review', arguments: 'changes',
      model: 'fixture/family/model', variant: 'high', parts: request.parts }],
    ['summarize', { ...model, auto: false }],
  ]);
  for (const mode of ['steer', 'queue']) {
    await assert.rejects(driver.submission.send(binding, { ...request, mode }),
      error => error instanceof TaskAdapterError && error.kind === 'unsupported');
  }
  await assert.rejects(driver.submission.send({ ...binding, app: 'codex' }, request),
    error => error instanceof TaskAdapterError && error.kind === 'binding_mismatch');
  assert.equal(calls.length, 3);
});

test('OpenCode binds cancellation, permission and question receipts to the original target', async () => {
  let permissionAck = false;
  const { driver, state, calls } = fixture((path, { response }) => {
    if (path.endsWith('/abort')) return response ? new Response(null, { status: 204 }) : null;
    return path.includes('/permission/') ? permissionAck : true;
  });
  state.permissions.set('perm-1', { id: 'perm-1', sessionID: threadId });
  const cancelled = assertDriverReceipt(await driver.control.cancel(binding, { nativeMessageId: request.messageId }));
  assert.deepEqual(cancelled.ids, { nativeMessageId: request.messageId });
  assert.equal(cancelled.outcome, 'submitted');
  assert.equal((await driver.control.cancel(binding, {}, { response: false })).nativeResult, null);
  const choice = { id: 'perm-1', decision: 'once' };
  assert.equal((await driver.control.approve(binding, choice, { consume: true })).outcome, 'unknown');
  assert(state.permissions.has(choice.id));
  permissionAck = true;
  const approved = assertDriverReceipt(await driver.control.approve(binding, choice, { consume: true }));
  assert.equal(approved.proof.exactIds.nativeRequestId, choice.id);
  assert(!state.permissions.has(choice.id));
  await driver.control.answerQuestion(binding, { id: 'q-1', decision: 'once', answers: [['ok']] });
  await driver.control.answerQuestion(binding, { id: 'q-2', decision: 'reject' });
  assert.deepEqual(calls.slice(2).map(({ path, body }) => [path, body]), [
    ['/permission/perm-1/reply', { reply: 'once' }],
    ['/permission/perm-1/reply', { reply: 'once' }],
    ['/question/q-1/reply', { answers: [['ok']] }],
    ['/question/q-2/reject', undefined],
  ]);
  assert(calls.every(call => call.directory === directory && call.method === 'POST'));
});

test('OpenCode publishes only the selected session’s pending question with its native ID', () => {
  const { state } = fixture();
  const questions = [{ header: 'Scope', question: 'Choose scope',
    options: [{ label: 'Tests', description: 'Include tests' }] }];
  state.apply({ type: 'question.asked', properties: { sessionID: 'ses_foreign', id: 'q-foreign', questions } });
  state.apply({ type: 'question.asked', properties: { sessionID: threadId, id: 'q-current', questions } });

  const chat = state.chat(threadId);
  assert.equal(chat.waiting, 'question');
  assert.equal(chat.waitingText, 'Choose scope');
  assert.deepEqual(chat.questions, { src: 'opencode', ids: ['q-current'] });
  assert.deepEqual(chat.items.filter(item => item.k === 'opencodeQuestion').map(item => item.requestID), ['q-current']);

  state.apply({ type: 'question.replied', properties: { sessionID: threadId, requestID: 'q-current' } });
  const answered = state.chat(threadId);
  assert.equal(answered.questions, null);
  assert.equal(answered.waiting, '');
  assert.equal(answered.items.some(item => item.k === 'opencodeQuestion'), false);
});

test('OpenCode shares selection, native catalog identity and session events across the contract', async () => {
  const native = { id: threadId, directory, title: 'fixture', time: { updated: 1 } };
  const { driver, state, calls } = fixture((path, { method, body }) => {
    if (path === '/session' && method === 'POST') return { ...native };
    if (path === '/session/' + threadId && method === 'PATCH') return { ...native, ...body };
    if (path === '/session/' + threadId + '/message') return [];
    assert.fail('unexpected native request ' + path);
  });
  state.models.set('fixture/family/model', { providerID: model.providerID, id: model.modelID, name: 'Fixture',
    label: 'Fixture model', variants: { high: {} } });
  state.defaultModel = 'fixture/family/model';
  const events = [];
  const stop = driver.events.subscribe((id, event) => events.push([id, event?.type]));
  const created = assertDriverReceipt(await driver.session.createSession(openCodeBinding('', directory), { body: { title: 'fixture' } }));
  assert.equal(created.binding.threadId, threadId);
  assert.equal(driver.session.listSessions()[0].id, threadId);
  assert.equal(events.at(-1)[0], threadId);
  const changed = assertDriverReceipt(await driver.settings.updateSettings(binding, 'effort', 'high'));
  assert.equal(changed.nativeResult.applies_to, 'next_submission');
  assert.equal(driver.settings.readSettings(binding, 'effort').items.find(row => row.checked).label, 'high');
  await driver.session.manageSession(binding, { action: 'rename', name: 'new title' });
  assert.equal(driver.session.cachedSession(threadId).title, 'new title');
  assert.deepEqual(await driver.session.readHistory(binding, { raw: true }), []);
  assert(calls.every(call => call.directory === directory));
  stop();
});

test('OpenCode peer transport tolerates non-JSON responses and propagates body-read failures', async () => {
  const originalFetch = globalThis.fetch;
  const client = new OpenCodeClient();
  try {
    globalThis.fetch = async () => new Response('not JSON');
    assert.equal(await client.request('/config', { lenientJson: true }), null);
    await assert.rejects(client.request('/config'), SyntaxError);
    globalThis.fetch = async () => ({
      ok: true, status: 200, text: async () => { throw Error('interrupted response body'); },
    });
    await assert.rejects(client.request('/config', { lenientJson: true }), /interrupted response body/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
