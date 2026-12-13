import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createFixture } from './rust-fixture.mjs';

async function until(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await delay(45);
  }
  assert.fail('queued dispatch did not progress');
}

for (const transport of process.platform === 'win32' ? ['stdio'] : ['socket', 'stdio'])
test('Rust preserves queued identities and refills the seat after restart through ' + transport, { timeout: 12000 }, async () => {
  const submissions = [];
  const completed = new Set(), attempts = new Map();
  const finish = async task_id => {
    const dispatch_id = attempts.get(task_id);
    const report = await fixture.call('worker_result', { task_id, dispatch_id, status: 'succeeded',
      client_request_id: 'worker-finished-' + task_id });
    assert.equal(report.result.dispatch_id, dispatch_id);
    completed.add(task_id);
  };
  const fixture = await createFixture({
    capacity: 1,
    transport,
    driverRequest({ method, params }) {
      const { operation_id, attempt_id, task_id, task } = params;
      if (method === 'driver_execute') {
        submissions.push(task_id);
        attempts.set(task_id, attempt_id);
      } else assert.equal(method, 'driver_observe');
      return { operation_id, attempt_id, task_id, app: task.app, project_path: task.project,
        exact: true, thread_id: 'thread:' + task_id, window_id: '', transport: 'opencode:api',
        native_request_id: task_id, native_message_id: 'message:' + task_id,
        state: completed.has(task_id) ? 'COMPLETED' : 'ACKNOWLEDGED' };
    },
  });
  try {
    const submit = id => fixture.call('submit_task', { app: 'opencode', project_path: fixture.project,
      prompt: 'read-only ' + id, session_policy: 'new', client_request_id: id });
    const original = await submit('active');
    const first = await submit('first-queued');
    const second = await submit('second-queued');
    const removed = await submit('will-be-cancelled');
    const other = await fixture.call('submit_task', { app: 'codex', project_path: fixture.project,
      prompt: 'independent app', session_policy: 'new', client_request_id: 'other-app' });
    assert.equal(other.task.state, 'ACTIVE');
    assert.equal(original.task.state, 'ACTIVE');
    assert.equal(first.task.state, 'QUEUED');
    assert.equal(second.task.legacy.phase, 'awaiting_dispatch');
    assert.equal(removed.task.state, 'QUEUED');
    const cancelled = await fixture.call('cancel_task', { task_id: removed.task.task_id, client_request_id: 'cancel-queued' });
    assert.equal(cancelled.task.state, 'CANCELLED');
    const originalCancel = await submit('will-be-cancelled');
    assert.equal(originalCancel.operation.operation_id, removed.operation.operation_id);
    assert.equal(originalCancel.operation.state, 'CANCELLED');
    assert.deepEqual(submissions, [original.task.task_id, other.task.task_id]);

    await fixture.restart();
    const replay = await submit('first-queued');
    assert.equal(replay.task.task_id, first.task.task_id);
    assert.equal(replay.operation.operation_id, first.operation.operation_id);
    assert.equal(replay.task.state, 'QUEUED');
    assert.deepEqual(submissions, [original.task.task_id, other.task.task_id]);

    // Do not poll get_task to release the original seat. The worker must
    // observe the completion and dispatch the saved intent on its own.
    await finish(original.task.task_id);
    await until(() => submissions.length > 2);
    assert.equal(submissions[2], first.task.task_id);
    await until(async () => (await submit('first-queued')).task.state === 'ACTIVE');
    const next = await submit('first-queued');
    assert.equal(next.operation.operation_id, first.operation.operation_id);
    assert.equal(next.task.native_ref.native_message_id, 'message:' + first.task.task_id);

    await finish(first.task.task_id);
    await until(() => submissions.length > 3);
    assert.deepEqual(submissions, [original.task.task_id, other.task.task_id, first.task.task_id, second.task.task_id]);

    const retryArgs = { task_id: removed.task.task_id, client_request_id: 'retry-cancelled' };
    const retry = await fixture.call('retry_task', retryArgs);
    assert.equal(retry.task.state, 'QUEUED');
    assert.notEqual(retry.task.task_id, removed.task.task_id);
    assert.notEqual(retry.operation.operation_id, removed.operation.operation_id);
    await finish(second.task.task_id);
    await until(() => submissions.length > 4);
    assert.equal(submissions[4], retry.task.task_id);
    const confirmed = await fixture.call('retry_task', retryArgs);
    assert.equal(confirmed.operation.operation_id, retry.operation.operation_id);
    assert.equal(submissions.length, 5);

    const external = { app: 'claude', source: 'pwa', source_generation: 'pwa-fixture',
      observed_at: Date.now(), complete: true, waiters: [] };
    await fixture.call('capacity_report', { ...external, revision: 1, holders: [{ thread_id: 'pwa-thread' }] }, 'pwa');
    const request = { app: 'claude', project_path: fixture.project, prompt: 'MCP task following the PWA seat',
      session_policy: 'new', client_request_id: 'external-shared-seat' };
    const waiting = await fixture.call('submit_task', request);
    assert.equal(waiting.task.state, 'QUEUED');
    assert.equal((await fixture.call('capacity_snapshot', { app: 'claude' })).capacity[0].inUse, 1);
    await fixture.call('capacity_report', { ...external, revision: 2, holders: [] }, 'pwa');
    await until(() => submissions.length > 5);
    assert.equal(submissions[5], waiting.task.task_id);
    await until(async () => (await fixture.call('submit_task', request)).task.state === 'ACTIVE');
    assert.equal((await fixture.call('capacity_snapshot', { app: 'claude' })).capacity[0].inUse, 1);

  } finally { await fixture.close(); }
});
