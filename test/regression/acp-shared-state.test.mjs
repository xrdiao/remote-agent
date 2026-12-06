import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acpModeCategories, acpText, appendAcpUpdate, normalizeAcpSettings,
  rememberAcpTool, hasAcpToolProgress } from '../../server/drivers/shared/acp-session-updates.mjs';
import { createAcpRoutingSettings, pruneAcpTurnHistory } from '../../server/drivers/shared/acp-records.mjs';
import { createPersistentPromptQueue } from '../../server/drivers/shared/persistent-prompt-queue.mjs';
import { AgyRuntime } from '../../server/drivers/agy/state.mjs';
import { DevinAcpRuntime } from '../../server/drivers/devin/acp/state.mjs';
import { GrokAcpRuntime } from '../../server/drivers/cursor/acp/state.mjs';

const validId = value => typeof value === 'string' && /^[\w:-]+$/.test(value);

test('ACP history combines adjacent blocks with the same native ID and updates tool rows in place', () => {
  const rows = [], tools = new Map();
  const record = update => appendAcpUpdate(rows, update, {
    messageId: value => value._meta?.native ?? null, validToolId: validId, displayPrefix: 'display-',
  });
  const toolCallId = 'native-tool:1';
  const initial = { sessionUpdate: 'tool_call', toolCallId, title: 'tool', rawInput: { command: 'pwd' } };
  const finished = { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' };
  record({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' }, _meta: { native: 'same' } });
  record({ sessionUpdate: 'user_message_chunk', content: { type: 'image' }, _meta: { native: 'same' } });
  record({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' }, _meta: { native: 'same' } });
  record(initial);
  record({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } });
  record({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' again' } });
  record(finished);
  rememberAcpTool(tools, initial);
  rememberAcpTool(tools, finished);

  assert.deepEqual(rows.map(({ id, nativeId, role }) => [id, nativeId, role]), [
    ['same', 'same', 'user'], ['same', 'same', 'thinking'], [toolCallId, toolCallId, 'tool'],
    ['display-3', null, 'assistant'],
  ]);
  assert.deepEqual(rows[0].blocks.map(block => block.type), ['text', 'image']);
  assert.equal(acpText(rows[3].blocks), 'reply again');
  assert.deepEqual(rows[2].tool, { ...initial, ...finished });
  assert.deepEqual(tools.get(toolCallId), rows[2].tool);
  assert.equal(hasAcpToolProgress(initial), false);
  assert.equal(hasAcpToolProgress(finished), true);
});

test('ACP settings preserve grouped native choices and the transport-specific confirmation policy', () => {
  const model = { category: 'model', id: 'chooser:1', currentValue: 'disabled', options: [
    { name: 'group', options: [{ value: 'enabled', name: 'Available' }, { value: 'disabled', disabled: true }] },
  ] };
  const mode = { category: 'mode', id: 'mode:1', currentValue: 'ask', options: [{ value: 'ask' }] };
  const standard = normalizeAcpSettings([model, mode], { validId });
  assert.deepEqual(standard.model, { id: 'chooser:1', kind: 'model', value: 'disabled',
    items: [{ id: 'enabled', value: 'enabled', label: 'Available', checked: false }] });
  assert.equal(standard.permission, undefined);
  const requireCurrent = options => normalizeAcpSettings(options, {
    categories: acpModeCategories, validId, includeDisabled: true, requireCurrentChoice: true,
  });
  const supported = requireCurrent([model, mode]);
  assert.equal(supported.model.items[1].checked, true);
  assert.equal(supported.permission.id, 'mode:1');
  assert.equal(requireCurrent([{ ...model, currentValue: 'missing' }]).model, undefined);
});

test('ACP settings cache cannot cross projects or client generations and evicts old observations', () => {
  const cache = createAcpRoutingSettings();
  const client = { closed: false }, next = { closed: false };
  const config = { model: { value: 'native' } };
  cache.remember('session', 'project', client, config);
  assert.equal(cache.read('session', 'project', client), config);
  assert.equal(cache.read('session', 'other', client), undefined);
  assert.equal(cache.read('session', 'project', next), undefined);
  client.closed = true;
  assert.equal(cache.read('session', 'project', client), undefined);
  cache.remember('session', 'project', next, config);
  for (let i = 0; i < 128; i++) cache.remember('new-' + i, 'project', next, config);
  assert.equal(cache.read('session', 'project', next), undefined);
  assert.equal(cache.read('new-127', 'project', next), config);
});

test('ACP turn and queue retention keep unresolved records and never requeue an interrupted write', () => {
  const turns = new Map([
    ['active', { terminal: false }],
    ...Array.from({ length: 256 }, (_, i) => ['terminal-' + i, { terminal: true }]),
  ]);
  pruneAcpTurnHistory(turns, turn => turn.terminal);
  assert.equal(turns.size, 256);
  assert.equal(turns.has('active'), true);
  assert.equal(turns.has('terminal-0'), false);

  const home = homedir();
  assert.equal(home, process.env.RA_MCP_TEST_ROOT);
  const projectPath = mkdtempSync(path.join(home, 'acp-queue-'));
  const file = path.join(projectPath, 'queue.json');
  const binding = { deviceId: 'device', projectPath, threadId: 'session' };
  const record = (id, state) => ({ id, binding, text: 'prompt', input: 'prompt', state });
  writeFileSync(file, JSON.stringify([
    record('in-doubt', 'SUBMITTING'), record('still-queued', 'QUEUED'),
    ...Array.from({ length: 399 }, (_, i) => record('finished-' + i, 'COMPLETED')),
  ]));
  const options = { app: 'cursor', source: 'fixture', file, runtime: { emit() {} },
    idValue: validId, paired: () => true, interruptedReason: 'fixture_interrupted',
    reject: code => { throw new Error(code); } };
  const queue = createPersistentPromptQueue(options);
  assert.deepEqual(queue.action(binding, 'in-doubt', 'read'), {
    id: 'in-doubt', t: 'prompt', state: 'UNKNOWN', queue: 'ra_next_turn', reason: 'fixture_interrupted',
  });
  assert.throws(() => queue.action(binding, 'in-doubt', 'send'), /session_busy_or_waiting/);
  queue.enqueue(binding, { requestId: 'added', text: 'new prompt' });
  const after = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(after.length, 400);
  assert.deepEqual(after.slice(0, 3).map(row => [row.id, row.state]), [
    ['in-doubt', 'UNKNOWN'], ['still-queued', 'QUEUED'], ['finished-2', 'COMPLETED'],
  ]);
  assert.deepEqual(createPersistentPromptQueue(options).list(binding).map(row => row.id),
    ['in-doubt', 'still-queued', 'added']);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(projectPath), ['queue.json']);
});

test('all three ACP probes report launcher identity and prefer the actual failure evidence', async () => {
  const identity = { runtime: 'cli', protected: true, executable: 'configured launcher' };
  const failure = { ...identity, stage: 'initialize', exit_code: 9 };
  for (const Runtime of [AgyRuntime, DevinAcpRuntime, GrokAcpRuntime]) {
    const client = Object.assign(new EventEmitter(), {
      protected: true,
      info: { protocolVersion: 1, agentInfo: { version: '1.0.0' } },
      identity: () => identity,
      call: async () => ({ sessions: [] }),
      close() { this.closed = true; this.emit('disconnect'); },
    });
    const ready = new Runtime({ connect: async () => client });
    const report = await ready.probe();
    assert.equal(report.available, true);
    assert.deepEqual(report.acpDiagnostic, identity);
    ready.close();

    const failed = new Runtime({ connect: async () => {
      throw Object.assign(new Error('fixture'), { code: 'fixture_failed', acpDiagnostic: failure });
    } });
    const unavailable = await failed.probe();
    assert.equal(unavailable.available, false);
    assert.equal(unavailable.reason, 'fixture_failed');
    assert.deepEqual(unavailable.acpDiagnostic, failure);
  }
});
