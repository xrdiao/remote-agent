import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
const candidate = path.resolve(process.argv[2]), root = pathToFileURL(candidate + '/').href;
const { CodexState, codexBackend } = await import(root + 'server/drivers/codex/app-server/state.mjs');
const { mcpOverviewSnapshot, overviewSnapshot } = await import(root + 'server/overview.mjs');
const { adapter: codexAdapter, nativeCapabilities: codexCapabilities } = await import(root + 'server/drivers/codex/ui/index.mjs');
const { dispatchCompact } = await import(root + 'server/integrations/ra-mcp/compact.mjs');
const { addDevice } = await import(root + 'lib/auth.mjs');
const { favoriteSession, sessionLibrarySnapshot, subscribeLibrary } = await import(root + 'lib/session-library.mjs');
const { cancelExactCodexBackendTurn } = await import(root + 'server/drivers/codex/task/task-native.mjs');
const project = await mkdtemp(path.join(homedir(), 'project-'));
const other = await mkdtemp(path.join(homedir(), 'other-'));
const native = (id, status = 'notLoaded', cwd = project, turns = []) => ({
  id, status: { type: status }, cwd, turns, source: 'vscode', name: 'native ' + id,
});
const active = id => native(id, 'active', project, [{ id: 'active-turn', status: 'inProgress', items: [] }]);
const stored = [{ id: 'older-turn', status: 'completed', items: [
  { id: 'older-user', type: 'userMessage', content: [{ type: 'text', text: 'original question' }] },
  { id: 'older-reply', type: 'agentMessage', text: 'original answer' },
] }];
const rpcError = Object.assign(Error('thread already has an active writer'), { code: -32600 });
function mock(wire, opts = {}) {
  return Object.assign(new EventEmitter(), { ready: true, generation: 1, calls: [], async connect() {},
    async request(method, params, options) {
      this.calls.push({ method, params });
      assert(wire[method], method);
      return wire[method](params, options);
    }, ...opts,
  });
}
const methods = client => client.calls.map(row => row.method);

test('paired devices share Codex favorites and exact MCP reads while active phone tools require a participant', async () => {
  const owner = addDevice('owner').device;
  const outsider = addDevice('other device').device;
  const id = randomUUID(), unrelated = randomUUID();
  const question = { id: 'phone-question', method: 'item/tool/requestUserInput', params: {
    threadId: id, turnId: 'active-turn', questions: [{ id: 'confirm', question: 'Continue?', options: [{ label: 'Yes' }] }],
  } };
  const replies = [];
  const client = mock({
    'thread/list': () => ({ data: [] }),
    'thread/read': ({ threadId }) => ({ thread: native(threadId) }),
    'thread/turns/list': ({ threadId }) => { assert.equal(threadId, id); return { data: stored }; },
  }, { async replyToRequest(request, result) { replies.push({ request, result }); } });
  const original = codexBackend.client;
  const recipient = Object.assign(new EventEmitter(), { readyState: 1, send(packet) { this.last = JSON.parse(packet); } });
  const unsub = subscribeLibrary(recipient);
  codexBackend.client = client;
  codexBackend.records.clear(); codexBackend.archivedThreads.clear(); codexBackend.directoryAt = 0;
  codexBackend.metadata.set(id, { phoneControl: { devices: [owner.id] } });
  const read = device => dispatchCompact({ device, scope: 'ra:read', client: 'fixture' }, 'ra_read',
    { action: 'read_session', params: { app: 'codex', window_id: 'backend', thread_id: id } });
  try {
    favoriteSession('codex', unrelated, true);
    assert(!(await mcpOverviewSnapshot(owner.id, 'codex')).sessions.some(row => row.threadId === id));
    favoriteSession('codex', id, true);
    // Favorites for historical phone-control threads are part of the shared library.
    assert.equal(recipient.last.records.codex[id].favorite, true);
    assert.equal(recipient.last.records.codex[unrelated].favorite, true);
    assert.equal(sessionLibrarySnapshot().records.codex[id].favorite, true);
    codexBackend.phoneTools.set(id, {});
    assert.doesNotThrow(() => codexBackend.assertPhoneToolAccess(id, owner.id));
    client.calls.length = 0;
    await assert.rejects(codexAdapter.sendBackendMessage.call({ deviceId: outsider.id, threadId: id }, 'test', true, 'idle'),
      /未获准使用.*手机控制工具/);
    assert.deepEqual(methods(client), []);
    for (const device of [owner, outsider]) {
      client.calls.length = 0;
      // An exact history read uses the same backend for every paired device, including while phone tools are active.
      const response = await read(device);
      assert(!response.isError, response.content[0].text);
      const payload = JSON.parse(response.content[0].text);
      assert.deepEqual((payload.result ?? payload).messages.map(row => row.text), ['original question', 'original answer']);
      assert(methods(client).includes('thread/turns/list'));
      assert(methods(client).every(method => method === 'thread/read' || method === 'thread/turns/list'));
      assert(!codexBackend.hasWriter(id));
    }
    codexBackend.writers.add(id);
    codexBackend.request(question);
    const [pending] = codexBackend.requestRows(id);
    const answer = deviceId => codexCapabilities.backend.routes.codexRequest.call({
      deviceId, threadId: id, app: 'codex', windowId: 'backend', selectionKey: () => `codex|backend|${id}`,
    }, { id: pending.id, n: pending.buttons.find(button => button.role === 'submit').n, fields: [{ n: 0, value: 'Yes' }] });
    await assert.rejects(answer(outsider.id), /未获准使用.*手机控制工具/);
    assert.deepEqual(replies, []);
    await answer(owner.id);
    await assert.rejects(answer(owner.id), /已提交/);
    assert.deepEqual(replies, [{ request: question, result: { answers: { confirm: { answers: ['Yes'] } } } }]);
    codexBackend.phoneTools.delete(id);
    assert.doesNotThrow(() => codexBackend.assertPhoneToolAccess(id, outsider.id));
  } finally {
    unsub();
    codexBackend.phoneTools.delete(id);
    codexBackend.requests.delete(question.id);
    codexBackend.writers.delete(id);
    codexBackend.metadata.delete(id);
    codexBackend.records.clear(); codexBackend.archivedThreads.clear(); codexBackend.directoryAt = 0;
    codexBackend.client = original;
  }
});

test('exact discovery keeps native errors and refuses a different thread', async () => {
  const id = randomUUID(), wrong = randomUUID();
  const client = mock({ 'thread/read': () => { throw rpcError; } });
  const state = new CodexState({ client, file: null });
  await assert.rejects(state.discoverThread(id), error => error === rpcError);
  assert.deepEqual(methods(client), ['thread/read']);
  client.request = async () => ({ thread: native(wrong) });
  await assert.rejects(state.discoverThread(id), /绑定/);
  assert.equal(state.records.size, 0);
  client.request = async () => ({ thread: { ...native(id), path: path.join(other, 'archived_sessions', 'native.jsonl') } });
  assert.equal(await state.discoverThread(id), null);
  assert(state.archivedThreads.has(id));
});

test('only a confirmed native resume of the same ID enables the explicitly requested send', async () => {
  const id = randomUUID();
  let owned = true;
  const client = mock({
    'thread/read': () => ({ thread: native(id) }), 'thread/turns/list': () => ({ data: stored }),
    'thread/resume': ({ threadId, deferGoalContinuation }) => {
      assert.equal(threadId, id);
      assert.equal(deferGoalContinuation, true);
      if (owned) throw rpcError;
      return { thread: native(id, 'idle', project, stored) };
    },
    'thread/queue/list': () => ({ data: [] }),
    'turn/start': ({ threadId, clientUserMessageId }) => {
      assert.equal(threadId, id);
      assert.equal(clientUserMessageId, 'explicit-request');
      return { turn: { id: 'new-turn', status: 'inProgress', items: [] } };
    },
  });
  const state = new CodexState({ client, file: null });
  await state.discoverThread(id);
  assert(state.canResume(id, project));
  assert(!state.canWrite(id));
  // v538 continuation asks the App Server; the native writer refusal is what stops it.
  await assert.rejects(state.load(id), error => error === rpcError);
  await assert.rejects(cancelExactCodexBackendTurn(state, { threadId: id, workspace: project },
    id + ':user-message:original'), { code: 'codex_runtime_owner_unverified' });
  const send = () => state.send(id, [{ type: 'text', text: 'next question' }], 'idle', 'explicit-request',
    undefined, { resumeProject: project });
  await assert.rejects(send(), error => error === rpcError && error.outcomeUnknown === false);
  assert(!state.hasWriter(id));
  assert(!methods(client).includes('turn/start'));
  owned = false;
  const result = await send();
  assert.equal(result.thread, id);
  assert.equal(result.turnId, 'new-turn');
  assert(state.hasWriter(id));
  assert.equal(methods(client).filter(method => method === 'turn/start').length, 1);
});

test('Codex immediate follow-up resumes without a local writer and steers once', async () => {
  const id = randomUUID(), requestId = 'immediate-follow-up';
  const input = [{ type: 'text', text: 'follow-up question' }];
  const resumed = active(id), [turn] = resumed.turns;
  const client = mock({
    'thread/resume': ({ threadId, deferGoalContinuation }) => {
      assert.equal(threadId, id);
      assert.equal(deferGoalContinuation, true);
      return { thread: resumed };
    },
    'thread/queue/list': () => ({ data: [] }),
    'turn/steer': params => {
      assert.deepEqual(params, { threadId: id, input, clientUserMessageId: requestId, expectedTurnId: turn.id });
      return { turn: { ...turn, items: [{ id: 'follow-up', type: 'userMessage', clientId: requestId, content: input }] } };
    },
  });
  const state = new CodexState({ client, file: null }), submissions = [];
  assert(!state.hasWriter(id));
  const result = await state.send(id, input, 'now', requestId, {
    beforeSubmit: (method, turnId) => submissions.push([method, turnId]),
  }, { resumeProject: project });
  assert.deepEqual(result, { queued: false, thread: id, turnId: turn.id, messageId: `${id}:user-message:${requestId}` });
  assert.deepEqual(submissions, [['turn/steer', turn.id]]);
  assert.deepEqual(methods(client), ['thread/resume', 'thread/queue/list', 'turn/steer']);
});

test('Codex immediate follow-up leaves writer refusal to the App Server', async () => {
  const id = randomUUID();
  const refusal = Object.assign(new Error('thread already has an active writer'), { code: -32600 });
  const client = mock({ 'thread/resume': () => { throw refusal; } });
  const state = new CodexState({ client, file: null });
  await assert.rejects(state.send(id, [{ type: 'text', text: 'follow-up' }], 'now', 'writer-refusal', undefined,
    { resumeProject: project, expectedTurnId: 'active-turn' }), error => error === refusal && error.outcomeUnknown === false);
  assert(!state.hasWriter(id));
  assert.deepEqual(methods(client), ['thread/resume']);
});

test('Codex immediate follow-up does not send after resuming a changed or ended turn', async t => {
  for (const status of ['active', 'idle']) {
    await t.test(status, async () => {
      const id = randomUUID();
      const client = mock({
        'thread/resume': () => ({ thread: status === 'active' ? active(id) : native(id, 'idle') }),
        'thread/queue/list': () => ({ data: [] }),
        'thread/unsubscribe': () => ({ status: 'notLoaded' }),
      });
      const state = new CodexState({ client, file: null });
      await assert.rejects(state.send(id, [{ type: 'text', text: 'follow-up' }], 'now', 'changed-turn', {
        beforeSubmit: () => assert.fail('changed or ended turn must not reach the submit boundary'),
      }, { resumeProject: project, expectedTurnId: status === 'active' ? 'previous-active-turn' : undefined }), {
        message: 'Codex 原生轮次已变化，追加未提交', outcomeUnknown: false,
      });
      assert.deepEqual(methods(client), ['thread/resume', 'thread/queue/list', ...(status === 'idle' ? ['thread/unsubscribe'] : [])]);
    });
  }
});

test('Codex rejects project changes, a different resumed thread and an active turn before an idle send', async () => {
  const id = randomUUID(), wrong = randomUUID();
  for (const [reply, message] of [
    [native(id, 'idle', other), /项目已变化/],
    [native(wrong, 'idle'), /会话 ID/],
    [active(id), /未结束的轮次/],
  ]) {
    const client = mock({
      'thread/read': () => ({ thread: native(id) }),
      'thread/resume': ({ threadId }) => {
        assert.equal(threadId, id);
        return { thread: reply };
      },
      'thread/queue/list': () => ({ data: [] }),
      'thread/unsubscribe': () => ({ status: 'notLoaded' }),
    });
    const state = new CodexState({ client, file: null });
    await state.discoverThread(id);
    await assert.rejects(state.send(id, [{ type: 'text', text: 'fixture' }], 'idle', randomUUID(), {
      beforeSubmit: () => assert.fail('unverified or busy thread reached the submit boundary'),
    }, { resumeProject: project }), { message, outcomeUnknown: false });
    assert.equal(methods(client).filter(method => method === 'thread/resume').length, 1);
    assert(!methods(client).some(method => method.startsWith('turn/') || method === 'thread/queue/add'));
    assert(!state.hasWriter(wrong));
    if (reply.status.type !== 'active') assert(!state.hasWriter(id));
    const released = client.calls.filter(call => call.method === 'thread/unsubscribe');
    assert.deepEqual(released.map(call => call.params.threadId), reply.cwd === other ? [id] : []);
  }
});

test('read-only MCP access rejects a Codex send before contacting the App Server', async () => {
  const { device } = addDevice('read-only Codex fixture');
  const original = codexBackend.client, client = mock({});
  codexBackend.client = client;
  try {
    const packet = await dispatchCompact({ device, scope: 'ra:read', client: 'fixture' }, 'ra_control', {
      action: 'send_message', params: { app: 'codex', window_id: 'backend', thread_id: randomUUID(),
        message: 'fixture', client_request_id: randomUUID() },
    });
    assert.equal(JSON.parse(packet.content[0].text).error, 'scope_required');
    assert.deepEqual(methods(client), []);
  } finally {
    codexBackend.client = original;
  }
});
