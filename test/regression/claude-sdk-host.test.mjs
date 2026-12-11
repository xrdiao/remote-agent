
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { createHostedClaudeSdk } from '../../server/drivers/claude/sdk-host-client.mjs';
import { sdkToolServer } from '../../server/drivers/claude/sdk-tool-server.mjs';
import { nativeClaudeQuery } from '../../server/drivers/claude/sdk-query.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fixture = new URL('./fixtures/claude-sdk-host-fixture.mjs', import.meta.url);

function hosted(t) {
  const children = [];
  t.after(() => children.forEach(child => { if (child.connected) child.disconnect(); }));
  const load = createHostedClaudeSdk(() => {
    const child = fork(fixture, [], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced' });
    children.push(child);
    return child;
  });
  return { load, children };
}

async function* prompt(uuid) { yield { uuid }; }

test('a hosted scoped query enforces native bounds before routing an explicit approval', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), 'claude-scope-'));
  fs.writeFileSync(path.join(root, 'allowed.txt'), 'fixture');
  fs.symlinkSync(path.join(root, 'allowed.txt'), path.join(root, 'shortcut'));
  const { load } = hosted(t);
  const { sdk } = await load();
  const requests = [], frames = [];
  const query = nativeClaudeQuery(sdk, { prompt: prompt('scoped-turn'), scopedTask: { access: 'write', paths: ['allowed.txt'] },
    options: { cwd: root, canUseTool(name, input, options) {
      requests.push({ name, input, id: options.requestId });
      return { behavior: 'deny', message: 'Test user denied' };
    } } });
  for await (const frame of query) frames.push(frame);
  assert.deepEqual(frames[1], { type: 'scoped', decisions: { read: 'continue', edit: 'ask',
    shell: 'deny', outside: 'deny', link: 'deny' }, tools: ['Read','AskUserQuestion','Edit','Write'], mcp: [] });
  assert.deepEqual(requests, [{ name: 'Write', input: { file_path: path.join(root, 'allowed.txt') }, id: 'scope-request' }]);
  assert.equal(frames[2].result.behavior, 'deny');
});
test('an isolated SDK preserves streamed input, approvals and Fusion tool identity', async t => {
  const { load, children } = hosted(t);
  const { sdk, version } = await load();
  assert.equal(version, 'fixture');
  assert.equal(children.length, 1);
  const [native] = await sdk.listSessions();
  assert.equal(native.sessionId, 'previous-session');
  assert.equal(native.pid, children[0].pid);
  assert.notEqual(native.pid, process.pid);

  const reports = [], requests = [];
  const tool = sdkToolServer({ name: 'fixture', tools: [{
    name: 'report', inputSchema: { type: 'object', properties: { turn: { type: 'string' } } },
  }] }, async request => {
    reports.push(request);
    return { content: [{ type: 'text', text: 'tool ran in relay' }] };
  });
  t.after(() => tool.instance.close());
  const stream = sdk.query({ prompt: prompt('native-turn-1'), options: {
    mcpServers: { fixture: tool }, canUseTool: (name, input, options) => {
      requests.push({ name, input, options });
      return { behavior: 'allow', updatedInput: input };
    },
  } });
  const frames = [];
  for await (const frame of stream) frames.push(frame);
  assert.deepEqual(frames.map(frame => frame.type), ['received', 'tool', 'approval']);
  assert.equal(frames[0].uuid, 'native-turn-1');
  assert.equal(frames[1].data.content[0].text, 'tool ran in relay');
  assert.deepEqual(reports, [{ name: 'report', arguments: { turn: 'native-turn-1' } }]);
  assert.deepEqual(frames[2].result, { behavior: 'allow', updatedInput: { file_path: '/fixture/README' } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].name, 'Read');
  assert.equal(requests[0].options.requestId, 'approval-request');
  assert.equal(requests[0].options.toolUseID, 'tool-use-exact');
  assert.equal(requests[0].options.defaultToNo, false);
  assert.ok(requests[0].options.signal instanceof AbortSignal);
});

test('interrupt aborts the original approval and drains the terminal frame', async t => {
  const { load } = hosted(t);
  const { sdk } = await load();
  const started = Promise.withResolvers(), interrupted = Promise.withResolvers();
  const stream = sdk.query({ prompt: prompt('cancel-turn'), options: {
    canUseTool: (name, input, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { interrupted.resolve(); reject(signal.reason); }, { once: true });
      started.resolve();
    }),
  } });
  assert.equal((await stream.next()).value.uuid, 'cancel-turn');
  const terminal = stream.next();
  await started.promise;
  assert.deepEqual(await stream.interrupt(), { confirmed: true });
  const closed = stream.close();
  await interrupted.promise;
  assert.equal(await closed, true);
  assert.deepEqual((await terminal).value, { type: 'native_cancelled' });
  assert.equal((await stream.next()).done, true);
});

test('a lost host fails pending work and a fresh host never replays it', async t => {
  const { load, children } = hosted(t);
  const { sdk } = await load();
  const started = Promise.withResolvers(), aborted = Promise.withResolvers();
  let sent = 0;
  const stream = sdk.query({ prompt: (async function* () { sent++; yield { uuid: 'original-turn' }; })(), options: {
    canUseTool: (name, input, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason); }, { once: true });
      started.resolve();
    }),
  } });
  assert.equal((await stream.next()).value.uuid, 'original-turn');
  const failed = assert.rejects(stream.next(), { code: 'native_driver_host_disconnected' });
  await started.promise;
  const old = children[0], exited = once(old, 'exit');
  old.ref();
  old.kill('SIGKILL');
  await Promise.all([failed, aborted.promise, exited]);
  assert.equal(await stream.close(), false);
  const next = await load();
  const [session] = await next.sdk.listSessions();
  assert.equal(children.length, 2);
  assert.equal(session.pid, children[1].pid);
  assert.equal(sent, 1);
});
