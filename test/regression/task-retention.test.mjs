import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { dayMs, eligibleUnknown } from '../../server/core/legacy-task-retention.mjs';
import { storedTaskView } from '../../server/core/task-projection.mjs';
import { createFixture } from '../contract/rust-fixture.mjs';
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

test('task entry points can read the original ID without touching native state and enforce ownership', async () => {
  let observed = 0;
  const fixture = await createFixture({ transport: 'stdio', fixtureHome: process.env.RA_MCP_TEST_ROOT, driverRequest() {
    observed++;
    assert.fail('must not call native');
  } });
  try {
    const { archived: task_id } = fixture.tasks;
    const { task } = await fixture.call('get_task', { task_id, mcp_v3: true });
    const result = storedTaskView(task, task.archived);
    assert.equal(result.archived, true);
    assert.equal(result.state, 'UNKNOWN');
    assert.equal(result.state_source, 'task_archive');
    assert.equal(result.fresh, false);
    assert.equal(result.native_message_id, 'archived-native-message');
    assert.equal(result.task_id, task_id);
    await assert.rejects(fixture.call('get_task', { task_id,
      authority: { principal_id: 'mcp', device_id: 'other', computer_id: 'fixture',
        authorization_ref: 'fixture', action: 'get_task' } }), /task_not_found/);
    await assert.rejects(fixture.call('reconcile', { task_id, client_request_id: 'read-only-archive' }), /task_archived_read_only/);
    assert.equal(observed, 0);
    assert(!(await fixture.call('delivery_active_tasks')).some(row => row.id === task_id));
    assert(!(await fixture.call('delivery_list', { pending: true })).events.some(row => row.taskId === task_id));
    assert(!(await fixture.call('list_tasks', { state: 'UNCONFIRMED' })).tasks.some(row => row.task_id === task_id));
    assert.equal(await fixture.legacyUnchanged(), true);
  } finally { await fixture.close(); }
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
