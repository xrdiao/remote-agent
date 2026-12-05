import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const home = homedir(), candidate = process.env.CANDIDATE;
assert(home.startsWith(import.meta.dirname + '/.test-'));
const load = file => import(pathToFileURL(path.join(candidate, file)));
const root = path.join(home, 'project');
await fs.mkdir(root);
const { ClaudeState, claudeCode } = await load('server/drivers/claude/state.mjs');
const { createSdkLoader } = await load('server/drivers/claude/sdk.mjs');
const { claudeMcpContent } = await load('server/drivers/claude/content.mjs');
const { changeClaudeSetting } = await load('server/drivers/claude/session-settings.mjs');
const { forkClaudeSession } = await load('server/drivers/claude/fork.mjs');
const { DATA_DIR } = await load('lib/auth.mjs');
const { fusionState } = await load('server/fusion/state.mjs');
const { claudeQueueAction, claudeQueueRows, enqueueClaude, startClaudeQueue } = await load('server/drivers/claude/queue.mjs');
const { getFusionProvider, getTaskAdapter } = await load('server/agents/registry.mjs');
const deviceId = 'fixture';
const ref = { app: 'claude', transportId: 'claude:agent-sdk', deviceId, projectPath: root, threadId: randomUUID() };

test('flag updates use advertised options and compare native applied.effort; Fast disabled is not applied', async () => {
  const frames = { models: [{ value: 'default', supportedEffortLevels: ['high'], supportsFastMode: true }],
    fast_mode_disabled_reason: 'extra_usage_disabled', commands: [] };
  let applied, calls = 0;
  const query = () => ({
    initializationResult: async () => frames,
    applyFlagSettings: async flags => { applied = flags; calls++; },
    getSettings: async () => ({ applied: { effort: applied.effortLevel } }),
    close() {},
  });
  const state = new ClaudeState({ loadSdk: async () => ({ sdk: { query } }),
    executable: async () => ({ pathToClaudeCodeExecutable: '/fixture/protected' }) });
  assert.equal((await changeClaudeSetting(state, ref, 'effort', 'high')).value, 'high');
  await assert.rejects(changeClaudeSetting(state, ref, 'effort', 'max'), { code: 'native_setting_not_available' });
  await assert.rejects(changeClaudeSetting(state, ref, 'fast', 'on'), { code: 'native_setting_not_available' });
  assert.equal(calls, 1);
});

test('MCP direct content shares image verification and rejects escaped native references', async () => {
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await fs.writeFile(path.join(root, 'note.txt'), 'native reader only');
  await fs.writeFile(path.join(home, 'outside.txt'), 'not exposed');
  await fs.symlink(path.join(home, 'outside.txt'), path.join(root, 'escape.txt'));
  const blocks = await claudeMcpContent(ref, '', { attachments: [image], file_references: ['note.txt'] });
  assert.deepEqual(blocks.map(item => item.type), ['image', 'text']);
  assert.equal(blocks[1].text, 'Project file reference: "note.txt"');
  await assert.rejects(claudeMcpContent(ref, '', { attachments: ['data:image/png;base64,ZmFrZQ=='] }), { code: 'invalid_claude_image' });
  for (const file_references of [['escape.txt'], ['../outside.txt'], [path.join(root, 'note.txt')]])
    await assert.rejects(claudeMcpContent(ref, '', { file_references }), { code: 'invalid_claude_project_reference' });
});

test('installed SDK forks through two independent actions and verifies the selected boundary and ancestry', async () => {
  const profile = path.join(home, 'profile');
  process.env.CLAUDE_CONFIG_DIR = profile;
  const dir = path.join(profile, 'projects', root.replace(/[^a-zA-Z0-9-]/g, '-'));
  await fs.mkdir(dir, { recursive: true });
  const source = path.join(dir, ref.threadId + '.jsonl'), anchor = randomUUID();
  const ids = [randomUUID(), anchor, randomUUID(), randomUUID()];
  const lines = ids.map((uuid, i) => {
    const type = i % 2 === 0 ? 'user' : 'assistant';
    return JSON.stringify({ type, uuid, parentUuid: ids[i - 1] || null, isSidechain: false, sessionId: ref.threadId,
      cwd: root, version: '2.1.334', timestamp: new Date(Date.now() - 20000 + i).toISOString(),
      message: type === 'user' ? { role: 'user', content: 'user ' + i } : { id: 'message-' + i, role: 'assistant',
        model: 'fixture', stop_reason: 'end_turn', content: [{ type: 'text', text: 'reply ' + i }] } });
  }).join('\n') + '\n';
  await fs.writeFile(source, lines);
  const loadSdk = createSdkLoader(() => pathToFileURL(process.env.SDK_ENTRY).href);
  const state = new ClaudeState({ loadSdk, executable: async () => ({ pathToClaudeCodeExecutable: '/fixture/protected' }),
    readAgents: async () => ({ state: 'ready', rows: [] }) });
  await assert.rejects(forkClaudeSession(state, ref, { upToMessageId: ids[0] }), { code: 'invalid_claude_fork_boundary' });
  const branch = await forkClaudeSession(state, ref, { upToMessageId: anchor });
  const full = await forkClaudeSession(state, ref, {});
  assert.equal(branch.parent_thread_id, ref.threadId);
  assert.notEqual(full.thread_id, branch.thread_id);
  assert.equal((await state.history({ ...ref, threadId: branch.thread_id })).length, 2);
  assert.equal((await state.history({ ...ref, threadId: full.thread_id })).length, 4);
  assert.equal(await fs.readFile(source, 'utf8'), lines);
});

test('RA queue edits exact owned row, skips a restart fence, and promotes only the original UUID', async () => {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(path.join(DATA_DIR, 'devices.json'), JSON.stringify([{ id: deviceId, publicKey: true }]));
  const unknown = randomUUID(), detached = randomUUID(), historical = randomUUID(), native = randomUUID();
  const queueFile = path.join(DATA_DIR, 'claude-next-turn.json');
  const saved = (id, state, extra = {}) => ({ id, binding: ref, state, text: 'saved', original: 'saved', order: 1, ...extra });
  await fs.writeFile(queueFile, JSON.stringify([
    saved(unknown, 'SUBMITTING'),
    saved(detached, 'ACKNOWLEDGED', { query_active: true, native_message_id: detached }),
    saved(historical, 'ACKNOWLEDGED', { native_result_id: 'exact-result', terminal_state: 'COMPLETED' }),
    saved(native, 'NATIVE_QUEUED', { native: detached, receipt: { native_message_id: native } }),
  ]));
  const runtimeRows = new Map(), prompts = [];
  claudeCode.executable = async () => ({ pathToClaudeCodeExecutable: '/fixture/protected' });
  claudeCode.readAgents = async () => ({ state: 'ready', rows: [] });
  claudeCode.loadSdk = async () => ({ sdk: {
    getSessionInfo: async id => ({ sessionId: id, cwd: root, lastModified: 10, fileSize: 200 }),
    getSessionMessages: async id => runtimeRows.get(id) || [],
    query({ prompt }) {
      return Object.assign((async function* () {
        for await (const message of prompt) {
          prompts.push(message);
          const rows = runtimeRows.get(message.session_id) || [];
          rows.push(message);
          runtimeRows.set(message.session_id, rows);
          yield { ...message, isReplay: true };
          yield { type: 'result', session_id: message.session_id, user_message_uuid: message.uuid, uuid: randomUUID(),
            subtype: 'success', is_error: false, result: 'done' };
        }
      })(), { close() {} });
    },
  } });
  const id = randomUUID(), discarded = randomUUID();
  assert.equal(claudeQueueAction(ref, unknown, 'read').state, 'UNKNOWN');
  assert.throws(() => claudeQueueAction(ref, unknown, 'send'));
  for (const interrupted of [unknown, detached, native]) {
    const disk = JSON.parse(await fs.readFile(queueFile, 'utf8')).find(row => row.id === interrupted);
    assert.equal(disk.state, 'UNKNOWN');
    assert.equal(disk.reason, 'claude_queue_query_detached_after_restart');
    assert.equal(disk.query_active, undefined);
  }
  assert.equal(claudeQueueAction(ref, detached, 'read').native_message_id, detached);
  assert.equal(claudeQueueAction(ref, native, 'read').native_message_id, native);
  assert.equal(claudeQueueAction(ref, historical, 'read').state, 'ACKNOWLEDGED');
  assert.equal(claudeQueueAction(ref, historical, 'read').native_result_id, 'exact-result');
  enqueueClaude(ref, id, 'original');
  const otherDevice = { ...ref, deviceId: 'other' };
  assert(claudeQueueRows(otherDevice).some(row => row.id === id));
  assert.throws(() => claudeQueueAction({ ...otherDevice, projectPath: root + '-wrong' }, id, 'edit', 'wrong'));
  // The second device can edit this conversation's queue; the original submit ID and owner are retained.
  assert.equal(claudeQueueAction(otherDevice, id, 'edit', 'edited').t, 'edited');
  assert.throws(() => enqueueClaude(otherDevice, id, 'original'), { code: 'operation_id_conflict' });
  enqueueClaude(ref, discarded, 'remove');
  claudeQueueAction(ref, discarded, 'remove');
  fusionState.initialize();
  const close = startClaudeQueue();
  try {
    claudeQueueAction(otherDevice, id, 'send');
    for (let i = 0; i < 50 && claudeQueueAction(ref, id, 'read').state !== 'ACKNOWLEDGED'; i++) await delay(20);
    for (let i = 0; i < 50 && !claudeQueueAction(ref, id, 'read').native_result_id; i++) await delay(20);
    const receipt = claudeQueueAction(ref, id, 'read');
    assert.equal(receipt.native_message_id, id);
    assert.equal(receipt.terminal_state, 'COMPLETED');
    assert(receipt.native_result_id);
    assert.deepEqual(prompts.map(row => [row.uuid, row.message.content]), [[id, 'edited']]);
  } finally { close(); }
});

test('Fusion registers independent controller and worker roles; Worker yields an exact terminal result', async () => {
  const provider = getFusionProvider('claude');
  assert.equal(provider.worker, true);
  assert.equal(provider.controller, true);
  assert.notEqual(provider, getTaskAdapter('claude'));
  await assert.rejects(provider.open({ id: randomUUID(), threadId: randomUUID(), project: { root, host: 'other' } }));
  const binding = { id: randomUUID(), threadId: ref.threadId, project: { root, host: '' } };
  const context = await provider.open(binding);
  const id = randomUUID();
  const ack = await provider.submit(null, context, { requestId: id, messageId: id, text: 'worker fixture' }, () => {});
  assert.equal(ack.messageId, id);
  let result;
  for (let i = 0; i < 25; i++) {
    result = await provider.readTurn(null, context, { attemptId: id, id });
    if (result.ended) break;
    await delay(20);
  }
  assert.equal(result.completed, true);
  assert.equal(result.turnId, id);
  assert.equal(result.text, 'done');
  const foreign = await provider.open({ ...binding, id: randomUUID() });
  assert.equal((await provider.readTurn(null, foreign, { attemptId: id, id })).completed, false);
});

for (const disposition of ['same_turn', 'next_turn']) {
  test('native priority next records ' + disposition + ' from the exact result and keeps the query open', async () => {
    const ids = [randomUUID(), randomUUID()];
    const observed = [], updates = [];
    let closed = false;
    const frame = (payload = {}) => ({ session_id: ref.threadId, ...payload });
    const query = ({ prompt }) => Object.assign((async function* () {
      const input = prompt[Symbol.asyncIterator]();
      const primary = (await input.next()).value;
      observed.push(primary);
      yield frame({ type: 'system', subtype: 'init', capabilities: ['msg_lifecycle_v1', 'request_marker_lists_v1'] });
      yield { ...primary, isReplay: true };
      yield frame({ type: 'assistant', uuid: randomUUID(), user_message_uuid: ids[0],
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-use', name: 'Read', input: {} }] } });
      const extra = (await input.next()).value;
      observed.push(extra);
      yield { type: 'command_lifecycle', uuid: randomUUID(), command_uuid: ids[1], state: 'cancelled', session_id: randomUUID() };
      yield frame({ type: 'command_lifecycle', uuid: ids[1], command_uuid: randomUUID(), state: 'cancelled' });
      yield frame({ type: 'command_lifecycle', uuid: randomUUID(), command_uuid: ids[1], state: 'queued' });
      const result = (anchor, users) => frame({ type: 'result', subtype: 'success', is_error: false, uuid: randomUUID(),
        user_message_uuid: anchor, user_message_uuids: users, result: 'done' });
      if (disposition === 'same_turn') {
        yield frame({ type: 'command_lifecycle', uuid: randomUUID(), command_uuid: ids[1], state: 'started' });
        yield result(ids[0], ids);
      } else {
        yield result(ids[0], [ids[0]]);
        assert.equal(closed, false);
        yield frame({ type: 'command_lifecycle', uuid: randomUUID(), command_uuid: ids[1], state: 'started' });
        yield { ...extra, isReplay: true };
        yield result(ids[1], [ids[1]]);
      }
    })(), { close() { closed = true; } });
    const state = new ClaudeState({ executable: async () => ({ pathToClaudeCodeExecutable: '/fixture/protected' }),
      receipts: { read: async () => null, write: async () => {} }, loadSdk: async () => ({ sdk: { query, getSessionInfo: async () => undefined } }) });
    const turn = await state.start(ref, { requestId: ids[0], messageId: ids[0], prompt: 'original', created: true });
    for (let i = 0; i < 20 && !state.canAppendNext(turn); i++) await delay(10);
    assert(state.canAppendNext(turn));
    assert.throws(() => state.appendNext({ ...ref, projectPath: root + '-wrong' }, { id: ids[1] }), { code: 'claude_native_append_not_current' });
    const otherDevice = { ...ref, deviceId: 'other' };
    // A second device can append to the same conversation, with the same native submission fence.
    state.appendNext(otherDevice, { id: ids[1], text: 'additional', beforeSubmit: original => assert.equal(original, ids[0]),
      update: update => updates.push(update) });
    assert.throws(() => state.appendNext(ref, { id: ids[1] }), { code: 'claude_native_append_not_current' });
    for (let i = 0; i < 20 && !closed; i++) await delay(10);
    assert(closed);
    assert.equal(observed.length, 2);
    assert.equal(observed[1].uuid, ids[1]);
    assert.equal(observed[1].priority, 'next');
    assert.equal(updates[0].state, 'NATIVE_QUEUED');
    assert.equal(updates.at(-1).state, 'COMPLETED');
    assert.equal(updates.at(-1).disposition, disposition);
    assert.deepEqual(updates.at(-1).user_message_uuids, disposition === 'same_turn' ? ids : [ids[1]]);
    if (disposition === 'next_turn') assert.equal(state.find(otherDevice, ids[1]).binding.deviceId, otherDevice.deviceId);
  });
}
