import assert from 'node:assert/strict';
import test from 'node:test';
import { shadowHistory, summarizeOwnership } from '../../server/kernel/gray-status.mjs';

const twentyFourHours = 24 * 60 * 60 * 1000;
const now = 200000000;

test('gray status counts nonzero shadow samples in the previous 24 hours', () => {
  const current = shadowHistory({ at: now - 60000, differences: ['previous'], coverage_since: now - twentyFourHours - 10000,
    nonzero_samples: [
      { at: now - twentyFourHours - 1, differences: 5 },
      { at: now - 60000, differences: 1 },
      { at: now + 10, differences: 2 },
      { at: now, differences: 1 },
    ] }, { at: now, differences: ['one', 'two'] });
  assert.deepEqual(current, { coverage_since: now - twentyFourHours - 10000, nonzero_samples: [
    { at: now - 60000, differences: 1 }, { at: now, differences: 2 },
  ] });
  assert.deepEqual(shadowHistory({ at: now, ...current }, { at: now + 60000, differences: [] }).nonzero_samples,
    current.nonzero_samples);
  assert.deepEqual(shadowHistory(null, { at: now, differences: [] }), { coverage_since: now, nonzero_samples: [] });
});

test('gray status counts owner groups, exact native message collisions, and kernel work per driver', () => {
  const ref = { computer_id: 'fixture-host', app: 'codex', transport: 'codex:app-server',
    thread_id: 'one-thread', native_message_id: 'native-123' };
  const report = summarizeOwnership({
    tasks: [
      { task_id: 'old', app: 'codex', native_ref: ref },
      { task_id: 'one', owner: 'kernel', app: 'codex', native_ref: ref },
      { task_id: 'two', owner: 'kernel', app: 'codex', native_ref: ref },
      { task_id: 'three', owner: 'kernel', app: 'codex', native_ref: { ...ref, thread_id: 'other-thread' } },
      { task_id: 'four', owner: 'kernel', app: 'devin' },
    ],
    operations: [{ value: { operation_id: 'one' } }, { value: { owner: 'kernel', operation_id: 'two' } }],
    bindings: new Map([['one', [{}]], ['two', [{ owner: 'kernel' }]], ['orphan', [{ owner: 'kernel' }]]]),
  });
  assert.deepEqual(report.objects, {
    relay: { task: 1, operation: 1, request_key: 1 },
    kernel: { task: 4, operation: 1, request_key: 2 },
    unlinked_request_keys: 1,
  });
  assert.equal(report.kernel_tasks_by_driver.codex, 3);
  assert.equal(report.kernel_tasks_by_driver.devin, 1);
  assert.equal(report.kernel_tasks_by_driver.claude, 0);
  assert.equal(report.duplicate_dispatches, 1);
  assert.equal(report.native_id_samples, 3);
});
