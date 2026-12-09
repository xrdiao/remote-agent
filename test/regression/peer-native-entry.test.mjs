import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { peerNativeAction } from '../../server/drivers/opencode/peer.mjs';
import { readPeerFile, writePeerFile } from '../../server/peer/access.mjs';
import { dispatchCapacity, otherDispatchHolder, reconcileDispatchClaims } from '../../server/core/dispatch-capacity.mjs';

assert.equal(os.homedir(), process.env.RA_MCP_TEST_ROOT);

function peerFixture(t, { atProjectRoot = false, submitReceiptLost = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-peer-'));
  const root = path.join(base, 'grant');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'fixture.txt'), 'fixture');
  const grant = { id: randomUUID(), root };
  const threadId = 'ses_peer_' + randomUUID();
  const jobId = randomUUID();
  const calls = [], messages = [], requests = [], questions = [];
  const defaultModel = 'fixture/family/model';
  const originalFetch = globalThis.fetch;
  let phase = 'busy', missing = false, rawStatus, hiddenHistory = false;
  const grantsFile = 'peer-workspace-grants.json';
  writePeerFile(grantsFile, [...readPeerFile(grantsFile, []), grant]);
  globalThis.fetch = async (target, { method, body }) => {
    const url = new URL(target);
    assert.equal(url.origin, 'http://127.0.0.1:4096');
    assert.equal(url.searchParams.get('directory'), root);
    const route = url.pathname;
    const value = body && JSON.parse(body);
    calls.push({ route, method, value });
    if (route === '/config') return Response.json({ model: defaultModel });
    if (route === '/project/current') return Response.json({ worktree: atProjectRoot ? root : base, sandboxes: [] });
    if (route === '/session' && method === 'POST') return Response.json({ id: threadId, directory: root });
    if (route === '/session/status') return Response.json(rawStatus ?? { [threadId]: { type: phase } });
    if (route === '/permission') return Response.json(requests);
    if (route === '/question') return Response.json(questions);
    if (route === '/question/quest-peer-1/reply') {
      questions.length = 0;
      return Response.json(true);
    }
    if (route === '/permission/perm-peer-1/reply') {
      assert.equal(method, 'POST');
      assert.deepEqual(value, { reply: 'once' });
      requests.length = 0;
      return Response.json(true);
    }
    assert(route === '/session/' + threadId || route.startsWith('/session/' + threadId + '/'));
    if (route.endsWith('/message')) return Response.json(hiddenHistory ? [] : messages);
    if (route.endsWith('/prompt_async')) {
      assert.equal(method, 'POST');
      messages.push({ info: { role: 'user', id: value.messageID }, parts: value.parts });
      requests.push({ id: 'perm-peer-1', sessionID: threadId, permission: 'edit',
        patterns: [atProjectRoot ? 'fixture.txt' : 'grant/fixture.txt'] });
      if (submitReceiptLost) throw new Error('OpenCode response dropped after acceptance');
      return new Response(null, { status: 204 });
    }
    if (route.endsWith('/abort')) return new Response(null, { status: 204 });
    if (method === 'PATCH' || method === 'DELETE') return Response.json(true);
    if (method === 'GET') return missing ? Response.json({}, { status: 404 }) : Response.json({ id: threadId, directory: root });
    assert.fail('unexpected peer API call ' + method + ' ' + route);
  };
  const invoke = (action, args) => peerNativeAction(grant, action, { jobId, ...args });
  t.after(async () => {
    try {
      if (calls.some(call => call.route === '/session' && call.method === 'POST')) await invoke('agent-close');
    } finally {
      globalThis.fetch = originalFetch;
      writePeerFile(grantsFile, readPeerFile(grantsFile, []).filter(row => row.id !== grant.id));
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  return { invoke, threadId, calls, defaultModel,
    setQuestions(...rows) { requests.length = 0; questions.push(...rows); }, setNativeIdle() { phase = 'idle'; requests.length = 0; },
    deleteNativeSession() { missing = true; },
    hideHistory(value) { hiddenHistory = value; },
    changeObservedPrompt(text) { messages[0].parts[0].text = text; },
    setStatusShape(value) { rawStatus = value; },
    addReply(messageId, { finish, parts = [], replyThreadId = threadId, error } = {}) {
      messages.push({ info: { id: randomUUID(), role: 'assistant', sessionID: replyThreadId, parentID: messageId,
        finish, error, time: { completed: Date.now() } }, parts });
    } };
}

test('peer advertises OpenCode only and checks explicit model against native config before send', async t => {
  const { invoke, calls, defaultModel } = peerFixture(t);
  const catalog = await invoke('agent-catalog');
  assert.deepEqual([catalog.app, catalog.ready, catalog.defaultModel], ['opencode', true, defaultModel]);
  await invoke('agent-open');
  await assert.rejects(invoke('agent-submit', { text: 'fixture', model: 'fixture/mismatch' }), /原生配置确认/);
  await assert.rejects(invoke('agent-set-setting', { model: defaultModel }), /未知远程 Agent 操作/);
  assert(!calls.some(call => ['PATCH', 'DELETE'].includes(call.method) || call.route.endsWith('/prompt_async')));
});

test('peer sends once, authorizes the exact native request, and aborts the same job only once', async t => {
  const { invoke, threadId, calls, defaultModel } = peerFixture(t);
  assert.equal((await invoke('agent-open')).threadId, threadId);
  const args = { text: 'fixture', model: defaultModel, scope: ['fixture.txt'], access: 'write' };
  const first = await invoke('agent-submit', args);
  assert.equal(first.state, 'submitted');
  assert.deepEqual(await invoke('agent-submit', args), first);
  const submitted = calls.filter(call => call.route.endsWith('/prompt_async'));
  const scoped = calls.find(call => call.method === 'PATCH');
  assert.equal(scoped.route, '/session/' + threadId);
  assert(scoped.value.permission.some(row => row.permission === 'edit' && row.pattern === 'grant/fixture.txt' && row.action === 'ask'));
  assert.equal(calls.indexOf(scoped) < calls.indexOf(submitted[0]), true);
  assert.deepEqual(submitted.map(call => call.value), [{ messageID: first.messageId, parts: [{ type: 'text', text: 'fixture' }],
    model: { providerID: 'fixture', modelID: 'family/model' } }]);
  assert.equal((await invoke('agent-status')).waiting.id, 'perm-peer-1');
  const approval = { kind: 'permission', requestId: 'perm-peer-1', reply: 'once' };
  await assert.rejects(invoke('agent-answer', { ...approval, requestId: 'wrong-request' }), /不属于当前会话/);
  await assert.rejects(invoke('agent-answer', { ...approval, reply: 'always' }), /只能单次允许或拒绝/);
  assert.equal((await invoke('agent-answer', approval)).state, 'answered');
  assert.equal((await invoke('agent-answer', approval)).state, 'answered');
  assert.equal(calls.filter(call => call.route.endsWith('/reply')).length, 1);
  assert.equal((await invoke('agent-stop')).state, 'stopped');
  assert.equal((await invoke('agent-stop')).state, 'stopped');
  assert.equal(calls.filter(call => call.route.endsWith('/abort')).length, 1);
});

test('peer accepts a verified native project root and preserves the named file approval boundary', async t => {
  const { invoke, calls, defaultModel } = peerFixture(t, { atProjectRoot: true });
  await invoke('agent-open');
  await assert.rejects(invoke('agent-submit', { text: 'outside', scope: ['../fixture.txt'] }), /无效路径/);
  const sent = await invoke('agent-submit', { text: 'write fixture', model: defaultModel, scope: ['fixture.txt'], access: 'write' });
  const rules = calls.find(call => call.method === 'PATCH').value.permission;
  assert(rules.some(row => row.permission === 'edit' && row.pattern === 'fixture.txt' && row.action === 'ask'));
  assert(rules.some(row => row.permission === 'bash' && row.action === 'deny'));
  assert(!rules.some(row => row.action !== 'deny' && ['', '*', '/*'].includes(row.pattern)));
  const status = await invoke('agent-status');
  assert.equal(status.messageId, sent.messageId);
  assert.equal(status.state, 'awaiting_user');
  const answer = { kind: 'permission', requestId: status.waiting.id, reply: 'once' };
  assert.equal((await invoke('agent-answer', answer)).state, 'answered');
});

test('peer reconciles a lost native submission receipt from the original message without resending', async t => {
  const { invoke, calls, addReply, hideHistory, changeObservedPrompt, setNativeIdle } = peerFixture(t, { submitReceiptLost: true });
  await invoke('agent-open');
  const args = { text: 'irreversible fixture', scope: ['fixture.txt'], access: 'write' };
  await assert.rejects(invoke('agent-submit', args), /原生服务不可用/);
  const replay = await invoke('agent-submit', args);
  assert.equal(replay.state, 'submitting');
  hideHistory(true);
  const unverified = await invoke('agent-status');
  assert.equal(unverified.state, 'unknown');
  assert.equal(unverified.messageId, undefined);
  hideHistory(false);
  changeObservedPrompt('different native input');
  assert.equal((await invoke('agent-status')).state, 'unknown');
  changeObservedPrompt(args.text);
  const recovered = await invoke('agent-status');
  assert.equal(recovered.state, 'awaiting_user');
  assert.equal(recovered.messageId, replay.messageId);
  assert.equal(recovered.submitted, true);
  addReply(replay.messageId, { finish: 'stop' });
  setNativeIdle();
  const completed = await invoke('agent-status');
  assert.equal(completed.state, 'completed');
  assert.equal(completed.messageId, replay.messageId);
  assert.equal((await invoke('agent-status')).messageId, replay.messageId);
  assert.equal(calls.filter(call => call.route.endsWith('/prompt_async')).length, 1);
});

test('peer projects a complete native question and submits the answer to the original request', async t => {
  const { invoke, threadId, calls, setQuestions } = peerFixture(t);
  await invoke('agent-open');
  await invoke('agent-submit', { text: 'peer question fixture' });
  const id = 'quest-peer-1';
  const questions = [
    { header: 'Color', question: 'Pick one', custom: false, options: [{ label: 'Blue', description: 'a'.repeat(1790) }] },
    { header: 'Checks', question: 'Pick several', multiple: true, options: [{ label: 'Tests' }, { label: 'Lint' }] },
    { question: 'Notes?', options: [] },
  ];
  setQuestions({ id: 'quest-foreign', sessionID: 'other', questions: [{ question: 'Unrelated' }] },
    { id, sessionID: threadId, questions });
  const { waiting } = await invoke('agent-status');
  assert.equal(waiting.kind, 'question');
  assert.equal(waiting.id, id);
  assert.equal(waiting.detail.length, 1800);
  assert.deepEqual(waiting.questions, questions);
  const answers = [['Blue'], ['Tests', 'Lint'], ['Custom note']];
  await assert.rejects(invoke('agent-answer', { kind: 'question', requestId: 'quest-foreign', answers }), /不属于当前会话/);
  const submitted = { kind: 'question', requestId: id, answers };
  assert.equal((await invoke('agent-answer', submitted)).state, 'answered');
  assert.equal((await invoke('agent-answer', submitted)).state, 'answered');
  assert.deepEqual(calls.filter(call => call.route.startsWith('/question/')), [
    { route: '/question/' + id + '/reply', method: 'POST', value: { answers } },
  ]);
});

test('peer occupancy follows the original native job and releases when idle without a result', async t => {
  const { invoke, threadId, calls, setNativeIdle } = peerFixture(t);
  await invoke('agent-open');
  const sent = await invoke('agent-submit', { text: 'peer idle fixture' });
  const sweep = () => reconcileDispatchClaims({ app: 'opencode', threadId, occupancy: true });
  await sweep();
  const active = dispatchCapacity('opencode', { details: true, pool: 'fusion' }).holders.flat().find(row => row.threadId === threadId);
  assert.equal(active.source, 'native-peer');
  assert.equal(active.nativeMessageId, sent.messageId);
  assert.ok(active.nativeObservedAt > 0);
  setNativeIdle();
  await sweep();
  assert.equal(otherDispatchHolder({ app: 'opencode', threadId }), false);
  const job = await invoke('agent-status');
  assert.equal(job.state, 'unknown');
  assert.equal(job.reason, 'native_idle_without_terminal_result');
  assert.equal(calls.filter(row => row.route.endsWith('/prompt_async')).length, 1);
});

test('peer releases a deleted native session on its first confirmed missing read', async t => {
  const { invoke, threadId, deleteNativeSession } = peerFixture(t);
  await invoke('agent-open');
  await invoke('agent-submit', { text: 'peer deleted session fixture' });
  deleteNativeSession();
  await reconcileDispatchClaims({ app: 'opencode', threadId, occupancy: true });
  const isolated = dispatchCapacity('opencode', { details: true, pool: 'fusion' }).isolated.find(row => row.threadId === threadId);
  assert.equal(isolated.reason, 'native_session_missing');
});

test('OpenCode Peer settles an exact tool-only finish and ignores stale tools from earlier reply rows', async t => {
  const { invoke, threadId, addReply, setNativeIdle } = peerFixture(t);
  await invoke('agent-open');
  const { messageId } = await invoke('agent-submit', { text: 'isolated tool result' });
  addReply(messageId, { finish: 'tool-calls', parts: [{ type: 'tool', tool: 'read', state: { status: 'running' } }] });
  addReply(messageId, { finish: 'stop', parts: [{ type: 'tool', tool: 'read', state: { status: 'completed' } }] });
  assert.equal((await invoke('agent-status')).state, 'awaiting_user');
  setNativeIdle();
  const result = await invoke('agent-status');
  assert.equal(result.state, 'completed');
  assert.equal(result.text, '');
  assert.equal(otherDispatchHolder({ app: 'opencode', threadId }), false);
  assert.equal((await invoke('agent-status')).state, 'completed');
});

test('OpenCode Peer recovers the original terminal only after a known idle status and exact reply', async t => {
  const { invoke, setNativeIdle, addReply, setStatusShape } = peerFixture(t);
  await invoke('agent-open');
  const { messageId } = await invoke('agent-submit', { text: 'isolated final reply' });
  addReply(messageId, { parts: [{ type: 'text', text: 'partial' }] });
  setNativeIdle();
  assert.equal((await invoke('agent-status')).state, 'running');
  addReply(messageId, { finish: 'stop', parts: [{ type: 'text', text: 'finished' }] });
  setStatusShape([]);
  assert.equal((await invoke('agent-status')).reason, 'native_status_unverified');
  setStatusShape(undefined);
  const result = await invoke('agent-status');
  assert.deepEqual([result.state, result.text], ['completed', 'finished']);
});

test('OpenCode Peer saves a terminal failure from the original native message', async t => {
  const { invoke, setNativeIdle, addReply } = peerFixture(t);
  await invoke('agent-open');
  const { messageId } = await invoke('agent-submit', { text: 'isolated native error' });
  addReply(messageId, { error: { name: 'NativeError', data: { message: 'isolated driver failure' } } });
  setNativeIdle();
  const result = await invoke('agent-status');
  assert.deepEqual([result.state, result.error], ['failed', 'isolated driver failure']);
});
