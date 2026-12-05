import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const home = homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
assert(home.startsWith(import.meta.dirname + '/.test-'));
const candidate = process.env.CANDIDATE;
const load = name => import(pathToFileURL(path.join(candidate, name)).href);
const project = fs.mkdtempSync(path.join(home, 'fixture-project-'));
const otherProject = fs.mkdtempSync(path.join(home, 'other-project-'));
const threadId = 'exact-codex-thread', app = 'codex', windowId = 'desktop-window', ws = 'ws://fixture/desktop';
const selections = [], reads = [];
const target = { app, id: windowId, pageId: windowId, ws };
const cd = { app, threadId, cwd: project, host: '' };
const live = { async connect() {}, cdp: { async evaluate(expression) {
  if (!expression.startsWith('(async () => (function projectHistory')) return { ...cd, cwd: fixture.wrongContext ? otherProject : project };
  reads.push('desktop-history');
  return { messages: [{ id: 'desktop-item', role: 'assistant', text: 'desktop exact' }], nativeEarlier: false };
} } };
const fixture = { wrongContext: false, rebind: false, denied: false,
  targets: () => [target], window: url => url === ws ? live : undefined,
  snapshot(deviceId, wantedApp, { exactBackend, threadId: wanted, allowSession }) {
    assert.equal(wantedApp, app);
    assert.equal(wanted, threadId);
    assert.equal(typeof allowSession, 'function');
    selections.push({ deviceId, exactBackend });
    if (fixture.denied) return { sessions: [] };
    const workspace = fixture.rebind && selections.length === 2 ? otherProject : project;
    return { sessions: [{ app, threadId, workspace, windowId: exactBackend ? 'backend' : windowId, host: '', statusKnown: true }] };
  },
};
globalThis[Symbol.for('ra.step3.exact-read')] = fixture;
const f = `globalThis[Symbol.for('ra.step3.exact-read')]`;
const substitutions = new Map([
  ['/server/overview.mjs', [['export async function mcpOverviewSnapshot(deviceId, app, { threadId, allowSession, ownerProbes, exactBackend } = {}) {',
    `\n  return ${f}.snapshot(deviceId, app, { threadId, allowSession, ownerProbes, exactBackend });`]]],
  ['/server/native-windows.mjs', [['export const nativeTargets = () => targets;', `export const nativeTargets = ${f}.targets;`],
    ['export const nativeWindowAt = url => windows.get(url);', `export const nativeWindowAt = ${f}.window;`]]],
]);
registerHooks({ load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  const entry = [...substitutions].find(([suffix]) => url.endsWith(suffix));
  if (!entry) return result;
  let source = String(result.source);
  for (const [from, to] of entry[1]) {
    assert.equal(source.split(from).length, 2);
    source = source.replace(from, from.endsWith('{') ? from + to : to);
  }
  return { ...result, source };
} });
globalThis.fetch = () => assert.fail('forbidden live fetch');
globalThis.WebSocket = class { constructor() { assert.fail('forbidden live CDP'); } };

const { addDevice } = await load('lib/auth.mjs');
const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
const { device } = addDevice('isolated exact read fixture', { publicKey: key });
const { dispatchCompact } = await load('server/integrations/ra-mcp/compact.mjs');
const { codexBackend } = await load('server/drivers/codex/app-server/state.mjs');
const turn = { id: 'native-turn', status: 'completed', startedAt: 1, completedAt: 2,
  items: [{ id: 'backend-item', type: 'agentMessage', text: 'backend exact' }] };
const { client } = codexBackend;
client.ready = true;
client.connect = async () => {};
client.request = async (method, args) => {
  assert.equal(args.threadId, threadId);
  reads.push(method);
  if (method === 'thread/read') return { thread: { id: threadId, cwd: project, status: { type: 'notLoaded' }, turns: [] } };
  assert.equal(method, 'thread/turns/list');
  return { data: [turn] };
};

async function read(window_id) {
  const result = await dispatchCompact({ device, scope: 'ra:read', client: 'step3-history-fixture' }, 'ra_read', {
    action: 'read_session', params: { app, window_id, thread_id: threadId },
  });
  return { error: !!result.isError, value: JSON.parse(result.content[0].text) };
}
const reset = () => { selections.length = reads.length = 0; Object.assign(fixture, { wrongContext: false, rebind: false, denied: false }); };
test('Codex backend and window reads each use one selector for the initial and follow-up binding', async () => {
  for (const exactBackend of [true, false]) {
    reset();
    const result = await read(exactBackend ? 'backend' : windowId);
    assert.equal(result.error, false, JSON.stringify(result));
    assert.equal(result.value.thread_id, threadId);
    // Local Codex uses App Server history for both addresses. Window context is still checked.
    assert.deepEqual(result.value.messages.map(message => [message.id, message.text]), [['backend-item', 'backend exact']]);
    assert.deepEqual(selections, [{ deviceId: device.id, exactBackend }, { deviceId: device.id, exactBackend }]);
    assert.deepEqual(reads, ['thread/read', 'thread/turns/list']);
  }
  assert.equal(codexBackend.hasWriter(threadId), false);
});
test('Codex history honors authorization and rejects a changed project before returning content', async () => {
  reset();
  fixture.denied = true;
  assert((await read('backend')).error);
  assert.deepEqual(reads, []);
  reset();
  fixture.rebind = true;
  const stale = await read('backend');
  assert(stale.error && stale.value.error === 'native_project_context_mismatch', JSON.stringify(stale));
  reset();
  fixture.wrongContext = true;
  assert((await read(windowId)).error);
  assert.deepEqual(reads, []);
});
test('B5 Codex progress returns evidence from the replacement renderer for the original thread', async () => {
  const { readNativeProgress } = await load('server/drivers/codex/task/task-transport.mjs');
  const messageId = 'original-message', replacement = ws + '-replacement', addresses = [];
  let address = ws;
  const deps = {
    validDevice: async id => id === device.id,
    snapshot: async () => ({ sessions: [{ app, threadId, windowId, workspace: project, host: '' }] }),
    nativeInfo: async () => ({ targets: [{ ...target, ws: address }] }),
    progress: async (id, row, args) => {
      assert.equal(id, device.id);
      assert.equal(row.threadId, threadId);
      assert.equal(row.workspace, project);
      assert.equal(args.after_message_id, messageId);
      addresses.push(address);
      const last = address === ws ? 'stale reply' : 'verified reply';
      address = replacement;
      return { available: true, statusKnown: true, currentTurn: true, exactCompletion: true,
        completed: true, assistantAfter: true, lastUserMessageId: messageId, last };
    },
  };
  const progress = await readNativeProgress(device, { app, window_id: windowId, thread_id: threadId,
    project_path: project, after_message_id: messageId, auth: { scope: 'ra:read' } }, deps);
  assert.deepEqual(addresses, [ws, replacement]);
  assert.equal(progress.can_confirm_completion, true);
  assert.equal(progress.last_reply, 'verified reply');
});
test('v563 quota mapping retains its native app scope and ordinary messages', async () => {
  const { agentErrorMessage } = await load('server/agent/primitives.mjs');
  for (const [id, name] of Object.entries({ codex: 'Codex', cursor: 'Cursor', devin: 'Devin', fusion: 'Fusion', opencode: 'opencode' })) {
    for (const message of ['native rate_limit', 'Permission denied: Internal server error'])
      assert.equal(agentErrorMessage(id, new Error(message)), `${name} 账号额度或频率限制，当前请求未发送成功。请等待额度重置、升级套餐或切换账号后重试。`);
    assert.equal(agentErrorMessage(id, new Error('invalid request scope')), 'invalid request scope');
    assert.equal(agentErrorMessage(id, new Error('Permission denied for original project')), 'Permission denied for original project');
  }
  const denied = await dispatchCompact({ device, scope: 'ra:read', client: 'step3-readonly-fixture' }, 'ra_control', {
    action: 'send_message', params: { app, window_id: windowId, thread_id: threadId, message: 'scope proof' },
  });
  assert.equal(denied.isError, true);
  assert.equal(JSON.parse(denied.content[0].text).error, 'scope_required');
});
