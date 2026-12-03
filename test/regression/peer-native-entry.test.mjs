import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { peerNativeAction } from '../../server/peer/native-agent.mjs';

assert.equal(os.homedir(), process.env.RA_MCP_TEST_ROOT);

function peerFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-peer-'));
  const root = path.join(base, 'grant');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'fixture.txt'), 'fixture');
  const grant = { id: randomUUID(), root };
  const threadId = 'ses_peer_' + randomUUID();
  const jobId = randomUUID();
  const calls = [], messages = [], requests = [];
  const defaultModel = 'fixture/family/model';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (target, { method, body }) => {
    const url = new URL(target);
    assert.equal(url.origin, 'http://127.0.0.1:4096');
    assert.equal(url.searchParams.get('directory'), root);
    const route = url.pathname;
    const value = body && JSON.parse(body);
    calls.push({ route, method, value });
    if (route === '/config') return Response.json({ model: defaultModel });
    if (route === '/project/current') return Response.json({ worktree: base, sandboxes: [] });
    if (route === '/session' && method === 'POST') return Response.json({ id: threadId, directory: root });
    if (route === '/session/status') return Response.json({ [threadId]: { type: 'busy' } });
    if (route === '/permission') return Response.json(requests);
    if (route === '/question') return Response.json([]);
    if (route === '/permission/perm-peer-1/reply') {
      assert.equal(method, 'POST');
      assert.deepEqual(value, { reply: 'once' });
      requests.length = 0;
      return Response.json(true);
    }
    assert(route === '/session/' + threadId || route.startsWith('/session/' + threadId + '/'));
    if (route.endsWith('/message')) return Response.json(messages);
    if (route.endsWith('/prompt_async')) {
      assert.equal(method, 'POST');
      messages.push({ info: { role: 'user', id: value.messageID }, parts: value.parts });
      requests.push({ id: 'perm-peer-1', sessionID: threadId, permission: 'edit', patterns: ['grant/fixture.txt'] });
      return new Response(null, { status: 204 });
    }
    if (route.endsWith('/abort')) return new Response(null, { status: 204 });
    if (method === 'PATCH' || method === 'DELETE') return Response.json(true);
    if (method === 'GET') return Response.json({ id: threadId, directory: root });
    assert.fail('unexpected peer API call ' + method + ' ' + route);
  };
  const invoke = (action, args) => peerNativeAction(grant, action, { jobId, ...args });
  t.after(async () => {
    try {
      if (calls.some(call => call.route === '/session' && call.method === 'POST')) await invoke('agent-close');
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  return { invoke, threadId, calls, defaultModel };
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
