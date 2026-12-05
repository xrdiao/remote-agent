import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentDefinitions } from '../../server/agents/definitions.mjs';
import { getAgent, getFusionProvider } from '../../server/agents/registry.mjs';
import { assertDriverReceipt, DRIVER_CONTRACT_VERSION, TaskAdapterError } from '../../server/drivers/contract.mjs';
import { claudeDriver, claudeUi, createClaudeDriver, fusionClaude } from '../../server/drivers/claude/index.mjs';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
const threadId = '04ce6af9-0924-43c1-a928-7bb413d4fbf8';
const binding = { app: 'claude', transportId: 'claude:agent-sdk', projectPath: homedir(),
  deviceId: 'driver-fixture', nativeSessionId: threadId, threadId };
const native = { requestId: 'fixture-request', messageId: '5bac6a09-c0fa-4628-bc5b-5537dd37ce28', prompt: 'fixture prompt' };

test('Claude registry exposes driver entry points and declares Goal pause and resume unsupported', () => {
  assert.equal(getAgent('claude').ui.adapter.attach, claudeUi.adapter.attach);
  assert.equal(getFusionProvider('claude'), fusionClaude);
  assert.equal(typeof getAgent('claude').task.send, 'function');
  assert.equal(claudeDriver.contractVersion, DRIVER_CONTRACT_VERSION);
  for (const group of ['runtime', 'session', 'submission', 'control', 'settings', 'files', 'goal', 'events'])
    assert(Object.isFrozen(claudeDriver[group]));
  const capabilities = agentDefinitions.claude.ui.capabilities;
  assert.equal(capabilities.goalPause, false);
  assert.equal(capabilities.goalResume, false);
});

test('Claude sends once and promotes the same native IDs when SDK readback confirms acceptance', async () => {
  let accepted = false;
  const writes = [];
  const driver = createClaudeDriver({
    async start(ref, options) {
      writes.push([ref, options]);
      options.beforeSubmit();
      return { binding: ref, requestId: options.requestId, messageId: options.messageId };
    },
    async accepted() { return accepted; },
  });
  const request = { mode: 'start', native: { ...native, beforeSubmit: () => writes.push('authorized') } };
  await assert.rejects(driver.submission.send({ ...binding, app: 'opencode' }, request),
    error => error instanceof TaskAdapterError && error.kind === 'binding_mismatch');
  await assert.rejects(driver.submission.send(binding, { ...request, mode: 'unknown' }),
    error => error instanceof TaskAdapterError && error.kind === 'unsupported');
  const pending = assertDriverReceipt(await driver.submission.send(binding, request));
  assert.equal(pending.outcome, 'unknown');
  assert.equal(pending.proof, undefined);
  assert.deepEqual(pending.ids, { nativeRequestId: native.requestId, nativeMessageId: native.messageId });
  assert.equal((await driver.submission.readReceipt(pending.nativeResult, 10)).outcome, 'unknown');
  accepted = true;
  const confirmed = assertDriverReceipt(await driver.submission.readReceipt(pending.nativeResult, 10));
  assert.equal(confirmed.outcome, 'submitted');
  assert.deepEqual(confirmed.proof.exactIds, { threadId, nativeRequestId: native.requestId,
    nativeMessageId: native.messageId, nativeTurnId: native.messageId });
  assert.deepEqual(writes, [[binding, request.native], 'authorized']);
});

test('Claude control checks the conversation and exposes the original native request and turn', async () => {
  const turn = { binding, messageId: native.messageId };
  const calls = [];
  const driver = createClaudeDriver({
    async interrupt() { calls.push('interrupt'); return { stillQueued: [] }; },
    prepareRequest(_turn, id, kind, decision, answers) {
      calls.push([kind, decision, answers]);
      return { request: { snapshot: { id } }, kind };
    },
    answer(actual) { assert.equal(actual, turn); },
    async decisionReceipt(response) { return response.kind === 'question' ? { nativeResultId: 'tool-result' } : null; },
  });
  await assert.rejects(driver.control.approve({ ...binding, projectPath: path.join(homedir(), 'elsewhere') }, { turn }),
    error => error.kind === 'binding_mismatch');
  const cancelled = assertDriverReceipt(await driver.control.cancel(binding, { turn }));
  assert.equal(cancelled.proof.exactIds.nativeTurnId, native.messageId);
  const approval = assertDriverReceipt(await driver.control.approve(binding, { turn, requestId: 'perm', decision: 'reject' }));
  assert.equal(approval.outcome, 'unknown');
  assert.equal(approval.reason, 'claude_native_decision_unconfirmed');
  const question = assertDriverReceipt(await driver.control.answerQuestion(binding, {
    turn, requestId: 'question', decision: 'once', answers: { fixture: 'selected' },
  }));
  assert.equal(question.outcome, 'submitted');
  assert.equal(question.proof.exactIds.nativeRequestId, 'question');
  assert.deepEqual(calls, ['interrupt', ['permission', 'reject', undefined], ['question', 'once', { fixture: 'selected' }]]);
});

test('Claude reserves an unused UUID and authorizes creation before reporting the reservation', async () => {
  const calls = [];
  let exists = true;
  const driver = createClaudeDriver({
    async info(ref, options) { assert.equal(ref, binding); assert.deepEqual(options, { newSession: true }); return exists; },
  });
  const hooks = { beforeCreate: () => calls.push('authorize'), onCreated: () => calls.push('reserved') };
  await assert.rejects(driver.session.createSession(binding, hooks), { code: 'native_creation_identity_mismatch' });
  assert.deepEqual(calls, []);
  exists = false;
  const reserved = assertDriverReceipt(await driver.session.createSession(binding, hooks));
  assert.equal(reserved.nativeResult.persisted, false);
  assert.equal(reserved.proof.exactIds.threadId, threadId);
  assert.deepEqual(calls, ['authorize', 'reserved']);
});

test('Claude rename, archive and delete share the native mutation fence and require SDK readback', async () => {
  let row = { sessionId: threadId, customTitle: '', archived: false };
  const calls = [];
  const sdk = {
    async renameSession(id, title, options) { calls.push(['rename', id, options.dir]); row.customTitle = title; },
    async archiveSession(id, options) { calls.push(['archive', id, options.dir]); },
    async deleteSession(id, options) { calls.push(['delete', id, options.dir]); row = undefined; },
    async getSessionInfo() { return row; },
  };
  const driver = createClaudeDriver({
    async sdk() { return { sdk }; },
    async info() { return row; },
    async mutateSession(ref, { allowArchived }, write) {
      assert.equal(ref, binding);
      calls.push(['fence', allowArchived]);
      return write();
    },
  });
  assert.deepEqual(await driver.session.manageSession(binding, { action: 'actions' }), { actions: ['rename', 'archive', 'delete'] });
  const rename = assertDriverReceipt(await driver.session.manageSession(binding, { action: 'rename', title: 'Next',
    authorize: () => calls.push('authorize') }));
  assert.equal(rename.proof.exactIds.threadId, threadId);
  await assert.rejects(driver.session.manageSession(binding, { action: 'archive' }),
    { code: 'claude_session_mutation_unconfirmed', outcomeUnknown: true });
  assert.equal((await driver.session.manageSession(binding, { action: 'delete' })).outcome, 'submitted');
  assert.deepEqual(calls, [['fence', false], 'authorize', ['rename', threadId, homedir()],
    ['fence', false], ['archive', threadId, homedir()], ['fence', true], ['delete', threadId, homedir()]]);
});

test('Claude Goal read, set and clear require a bound session and the native slash command', async () => {
  let available = true;
  const driver = createClaudeDriver({
    async metadata(directory) { assert.equal(directory, homedir()); return { commands: available ? [{ name: 'goal' }] : [] }; },
  });
  for (const command of ['/goal', '/goal 完成验收', '/goal clear'])
    await driver.goal.verifyCommand(binding, command, false);
  await assert.rejects(driver.goal.verifyCommand({ ...binding, threadId: '' }, '/goal', false), /已绑定/);
  await assert.rejects(driver.goal.verifyCommand(binding, '/goal', true), /已绑定/);
  available = false;
  await assert.rejects(driver.goal.verifyCommand(binding, '/goal', false), /未提供/);
});

test('Claude driver retains settings projection, @ files and native event subscriptions', async () => {
  const root = path.join(homedir(), 'fixture-project');
  await mkdir(root);
  await writeFile(path.join(root, 'test notes.md'), '');
  const ref = { ...binding, projectPath: root };
  const calls = [];
  const driver = createClaudeDriver({
    subscribe(listener) { listener(ref, native.messageId, true); return () => calls.push('unsubscribed'); },
    interactive() { throw Error('next-submission setting attempted to touch a live turn'); },
  });
  const permission = await driver.settings.readSettings(ref, 'permission');
  assert(permission.items.some(item => item.id === 'plan'));
  const value = assertDriverReceipt(await driver.settings.updateSettings(ref, 'permission', 'plan',
    () => calls.push('authorize'), { applyLive: false }));
  assert.equal(value.nativeResult.value, 'plan');
  assert.deepEqual((await driver.files.fileMentions(root, 'notes')).map(row => row.label), ['@"test notes.md"']);
  const unsubscribe = driver.events.subscribe((received, id, terminal) => calls.push([received, id, terminal]));
  unsubscribe();
  assert.deepEqual(calls, ['authorize', [ref, native.messageId, true], 'unsubscribed']);
});
