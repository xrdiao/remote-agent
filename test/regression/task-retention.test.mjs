import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { archiveUnknownFile, dayMs, eligibleUnknown, sha256, unknownArchivePath } from '../../lib/task-retention.mjs';
import { createTaskStore } from '../../server/integrations/ra-mcp/task-store.mjs';
import { runtimes, voiceRetentionStats } from '../../server/voice/service.mjs';

const now = Date.now();
const row = (overrides = {}) => ({ task_id: randomUUID(), device: 'fixture-owner', app: 'devin', state: 'UNKNOWN',
  project: '/fixture/project', thread_id: 'fixture-thread', prompt: 'fixture', created: now - 100 * dayMs,
  updated: now - 91 * dayMs, native_message_id: 'fixture-message', ...overrides });

test('UNKNOWN eligibility respects age, excess rank and pending evidence', () => {
  assert(eligibleUnknown(row(), now));
  assert(!eligibleUnknown(row({ updated: now - 29 * dayMs }), now, 200));
  assert(eligibleUnknown(row({ updated: now - 31 * dayMs }), now, 200));
  assert(!eligibleUnknown(row({ updated: now - 31 * dayMs }), now, 199));
  for (const field of [{ pending: {} }, { pending_continuation: {} }, { native_queued: true },
    { cancel_requested: true }, { outbound_events: [{ deliveries: {} }] }]) assert(!eligibleUnknown(row(field), now));
});

test('old UNKNOWN is preserved byte for byte and excluded from hot or pending rows', () => {
  const root = fs.mkdtempSync(path.join(process.env.RA_MCP_TEST_ROOT, 'task-archive-'));
  const task = row();
  const file = path.join(root, task.task_id + '.json');
  const data = JSON.stringify(task, null, 2);
  fs.writeFileSync(file, data);
  assert(archiveUnknownFile(root, task.task_id, sha256(data), now, 0));
  assert(!fs.existsSync(file));
  assert.equal(fs.readFileSync(unknownArchivePath(root, task.task_id), 'utf8'), data);
  assert.equal(archiveUnknownFile(root, task.task_id, sha256(data), now, 0), false);
  const store = createTaskStore(root, { attentionFor: () => assert.fail('archive does not enter outbox'),
    resolveScope: value => value });
  assert.deepEqual(store.lookup(task.task_id), { row: task, archived: true });
  assert.deepEqual(store.retentionStats(task.device), { hot_records: 0, hot_unknown: 0, archived_unknown: 1 });
  assert.equal(store.retentionStats('other').archived_unknown, 0);
  assert.deepEqual(store.activeRows(), []);
  assert.deepEqual(store.pendingRows(), []);
  assert.deepEqual(store.list(task.device).rows, []);
  assert(store.nativeMessageClaimed(row(), task.native_message_id));
  assert.throws(() => store.write(task, false), /task_archived_read_only/);
  assert.throws(() => store.write(task, true), /task_archived_read_only/);
});

test('task entry points can read the original ID without touching native state and enforce ownership', async () => {
  const { getStoredTask, refreshTask, reconcileTaskOccupancy } = await import('../../server/integrations/ra-mcp/tasks.mjs');
  const root = path.join(process.env.RA_MCP_TEST_ROOT, '.agent-remote', 'ra-mcp-tasks-v1');
  const task = row();
  const target = unknownArchivePath(root, task.task_id);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(task));
  const owner = { id: task.device };
  const result = await refreshTask(owner, task.task_id, () => assert.fail('must not call native'));
  assert.equal(result.archived, true);
  assert.equal(result.state, 'UNKNOWN');
  assert.equal(result.state_source, 'task_archive');
  assert.equal(result.fresh, false);
  assert.equal(result.native_message_id, task.native_message_id);
  assert.equal(getStoredTask(owner, task.task_id).task_id, task.task_id);
  assert.throws(() => getStoredTask({ id: 'other' }, task.task_id), /task_not_found/);
  await assert.rejects(reconcileTaskOccupancy(owner, task.task_id, { manual: true }), /task_archived_read_only/);
});

test('retention statistics read present voice workers without waking them', () => {
  const testWorker = { worker: {}, loading: null, clients: new Map([['test', {}]]), sessions: new Map() };
  runtimes.set('fixture-engine', testWorker);
  try {
    const result = voiceRetentionStats().find(item => item.engine === 'fixture-engine');
    assert.deepEqual(result, { engine: 'fixture-engine', configured: false, worker_present: true, loading: false,
      stopping: false, client_count: 1, session_count: 0 });
    assert.equal(runtimes.get('fixture-engine'), testWorker);
  } finally { runtimes.delete('fixture-engine'); }
});
