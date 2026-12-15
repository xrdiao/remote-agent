import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { handleFeedbackBatch, readFeedbackProgress, startSelfAdaptation, submitFeedback } from '../../server/core/self-adaptation.mjs';
import { publishTaskEvent } from '../../server/core/task-events.mjs';

function fixture(t, policy = {}) {
  const documents = new Map();
  const submissions = [];
  const tasks = new Map();
  const config = { deviceId: 'maintainer-device', projectPath: '/ra-dev', app: 'codex', ...policy };
  const core = {
    async request(method, params) {
      if (method === 'document_snapshot') return { documents: [...documents.values()] };
      if (method === 'document_commit') return documents.set(params.key, params.document);
      if (method === 'submit_task') {
        submissions.push(params);
        const task_id = 'task-' + submissions.length;
        tasks.set(task_id, { task_id, state: 'RUNNING' });
        return { task: tasks.get(task_id) };
      }
      assert.equal(method, 'get_task');
      return { task: tasks.get(params.task_id) };
    },
  };
  return {
    submissions, documents,
    start(authorized = () => true) {
      const close = startSelfAdaptation(core, config, () => 'test-computer', authorized);
      t.after(close);
      return close;
    },
    async report(id) {
      documents.set(id, { id, kind: 'report', owner: 'reporter', revision: 0, at: Date.now(),
        description: 'Observed friction ' + id, context: [], build: { sha256: 'running-build' } });
      publishTaskEvent({ name: 'feedback.received' });
      await nextTurn();
    },
    async complete(id, reportIds) {
      const output = 'RA_FEEDBACK_RESULT ' + JSON.stringify(reportIds.map(reportId => ({
        id: reportId, disposition: 'explained', summary: 'Reviewed evidence',
      })));
      tasks.set(id, { task_id: id, state: 'COMPLETED', output, integration: {state:'COMPLETED'} });
      publishTaskEvent({ name: 'task.completed', owner: config.deviceId, project: config.projectPath });
      await nextTurn();
    },
  };
}

test('default batch accumulates five reports and stages a new worktree for each batch', async t => {
  const settings = { model: 'gpt-6.2-sol', effort: 'high', fast: 'default' };
  const f = fixture(t, settings);
  f.start();
  const first = await submitFeedback({ id: 'reporter' }, { operation_id: 'one', description: 'Observed friction one' }, {});
  assert.equal(first.processing_state, 'waiting_for_batch');
  assert.deepEqual(first.batch, { pending_count: 1, trigger_count: 5, max_wait_ms: 86400000,
    deadline_at: f.documents.get('one').at + 86400000 });
  for (const id of ['two', 'three', 'four']) await f.report(id);
  assert.equal(f.submissions.length, 0);
  await f.report('five');
  assert.equal(f.submissions.length, 1);
  assert.deepEqual(f.documents.get('maintainer').reports, ['one', 'two', 'three', 'four', 'five']);

  assert.deepEqual(await readFeedbackProgress('one'), { processing_state: 'in_maintenance' });
  await f.report('six');
  assert.equal((await readFeedbackProgress('six')).processing_state, 'waiting_for_current_batch');
  await f.complete('task-1', ['one', 'three', 'four', 'five']);
  assert.equal(f.submissions.length, 1);
  assert.equal(f.documents.get('six').resolution, undefined);
  assert.deepEqual(await readFeedbackProgress('one'), { processing_state: 'resolved', resolution: {
    disposition: 'explained', summary: 'Reviewed evidence', resolved_at: f.documents.get('one').resolvedAt,
  } });
  assert.deepEqual(await readFeedbackProgress('two'), { processing_state: 'resolved', resolution: {
    ...f.documents.get('two').resolution, resolved_at: f.documents.get('two').resolvedAt,
  } });
  assert.equal((await readFeedbackProgress('two')).resolution.disposition, 'blocked');
  assert.equal((await readFeedbackProgress('six')).processing_state, 'waiting_for_batch');
  for (const id of ['seven', 'eight', 'nine', 'ten']) await f.report(id);
  assert.equal(f.submissions.length, 2);
  assert.deepEqual(f.submissions.map(({isolation,target_branch,session_policy,continue_task_id}) =>
    ({isolation,target_branch,session_policy,continue_task_id})), Array.from({length:2}, () =>
    ({isolation:'worktree',target_branch:'dev',session_policy:'new',continue_task_id:undefined})));
  for (const { model, effort, fast } of f.submissions) assert.deepEqual({ model, effort, fast }, settings);
  assert.deepEqual(f.documents.get('maintainer').reports, ['six', 'seven', 'eight', 'nine', 'ten']);
});

test('an underfilled batch reaches its default 24-hour deadline across a restart', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const f = fixture(t);
  const day = 24 * 60 * 60 * 1000;
  const stop = f.start();
  await f.report('one');
  t.mock.timers.tick(400);
  await nextTurn();
  assert.equal(f.submissions.length, 0);

  stop();
  t.mock.timers.tick(100);
  f.start();
  await nextTurn();
  t.mock.timers.tick(day - 501);
  await nextTurn();
  assert.equal(f.submissions.length, 0);

  t.mock.timers.tick(1);
  await nextTurn();
  assert.equal(f.submissions.length, 1);
  assert.deepEqual(f.documents.get('maintainer').reports, ['one']);
});

test('a ready Work batch bypasses native dispatch and settles the original feedback IDs', async t => {
  const settings = { model: 'gpt-6.2-sol', effort: 'high', fast: 'default' };
  const f = fixture(t, { ...settings, workPrincipal: 'work-maintainer', batchSize: 2 });
  f.start();
  await f.report('one');
  await f.report('two');
  assert.equal(f.submissions.length, 0);
  assert.equal(f.documents.get('maintainer').worker, 'work');
  assert.equal((await readFeedbackProgress('one')).processing_state, 'awaiting_work');
  const auth = { hubEventOwner: 'work-maintainer', authorized: () => true };
  await assert.rejects(() => handleFeedbackBatch({ op: 'read', batch_id: 'one' },
    { ...auth, hubEventOwner: 'reporter' }), /feedback_maintainer_required/);
  const batch = await handleFeedbackBatch({ op: 'read', batch_id: 'one' }, auth);
  assert.deepEqual(batch.settings, settings);
  assert.deepEqual(batch.feedback_ids, ['one', 'two']);
  const first = { id: 'one', disposition: 'candidate', summary: 'A verified result' };
  const second = { id: 'two', disposition: 'duplicate', summary: 'Merged into first' };
  await assert.rejects(() => handleFeedbackBatch({ op: 'complete', batch_id: 'one', results: [first] }, auth), /invalid_args/);
  const complete = { op: 'complete', batch_id: 'one', results: [first, second] };
  assert.equal((await handleFeedbackBatch(complete, auth)).processing_state, 'results_received');
  await nextTurn();
  assert.deepEqual(f.documents.get('one').resolution, { disposition: first.disposition, summary: first.summary });
  assert.equal(f.documents.get('two').resolution.disposition, second.disposition);
  assert.equal((await handleFeedbackBatch(complete, auth)).processing_state, 'results_received');
  assert.equal(f.submissions.length, 0);
});

test('the first authorized Work read persists once and never claims that a worker is live', async t => {
  const f = fixture(t, { workPrincipal: 'maintainer', batchSize: 2 });
  const stop = f.start();
  await f.report('a');
  await f.report('b');
  const ready = f.documents.get('maintainer');
  const read = { op: 'read', batch_id: 'a' };
  const auth = { hubEventOwner: 'maintainer', authorized: () => true };
  await assert.rejects(handleFeedbackBatch(read, { ...auth, hubEventOwner: 'other' }), /feedback_maintainer_required/);
  const pending = await readFeedbackProgress('b');
  assert.equal(pending.processing_state, 'awaiting_work');
  assert.equal(pending.batch.ready_at, ready.readyAt);
  assert.equal(pending.batch.first_read_at, undefined);
  assert.equal(pending.batch.task_id, undefined);
  assert.equal(f.submissions.length, 0);
  const [first, second] = await Promise.all([handleFeedbackBatch(read, auth), handleFeedbackBatch(read, auth)]);
  const progress = await readFeedbackProgress('b');
  assert.equal(progress.processing_state, 'work_batch_read');
  assert.equal(progress.batch.ready_at, ready.readyAt);
  assert.ok(Number.isSafeInteger(progress.batch.first_read_at));
  assert.deepEqual(first.batch, progress.batch);
  assert.deepEqual(second.batch, progress.batch);
  assert.equal(f.documents.get('maintainer').revision, ready.revision + 1);
  stop();
  f.start();
  await nextTurn();
  assert.deepEqual(await readFeedbackProgress('a'), progress);
  const results = ['a', 'b'].map(id => ({ id, disposition: 'candidate', summary: 'tested' }));
  await Promise.all([handleFeedbackBatch(read, auth), handleFeedbackBatch({ op: 'complete', batch_id: 'a', results }, auth)]);
  await nextTurn();
  assert.equal((await readFeedbackProgress('a')).processing_state, 'resolved');
  await f.report('c');
  await f.report('d');
  assert.equal((await readFeedbackProgress('c')).processing_state, 'awaiting_work');
  assert.equal((await handleFeedbackBatch(read, auth)).processing_state, 'results_received');
  assert.equal((await readFeedbackProgress('d')).batch.first_read_at, undefined);
});

test('Work ownership and local maintenance workspace access fail separately', async t => {
  fixture(t, { workPrincipal: 'maintenance' }).start(() => false);
  const auth = { hubEventOwner: 'maintenance', authorized: () => true };
  assert.equal((await handleFeedbackBatch({ op: 'status' }, auth)).processing_state, 'no_pending_feedback');
  await assert.rejects(handleFeedbackBatch({ op: 'flush' }, auth), /feedback_workspace_unauthorized/);
});

test('authorized flush opens one Work batch online and leaves the next batch on the normal policy', async t => {
  const f = fixture(t, { workPrincipal: 'work-maintainer' });
  const auth = { hubEventOwner: 'work-maintainer', authorized: () => true };
  const flush = { op: 'flush' };
  f.start();

  assert.deepEqual(await handleFeedbackBatch(flush, auth), {
    report_count: 0, processing_state: 'no_pending_feedback',
  });
  await f.report('one');
  await assert.rejects(() => handleFeedbackBatch(flush, { ...auth, hubEventOwner: 'reporter' }), /feedback_maintainer_required/);
  await assert.rejects(() => handleFeedbackBatch({ ...flush, batch_id: 'one' }, auth), /invalid_args/);
  assert.equal((await readFeedbackProgress('one')).processing_state, 'waiting_for_batch');
  await assert.rejects(() => handleFeedbackBatch({ op: 'read' }, auth), /invalid_args/);

  const results = await Promise.all([handleFeedbackBatch(flush, auth), handleFeedbackBatch(flush, auth)]);
  assert.deepEqual(results, [
    { batch_id: 'one', report_count: 1, processing_state: 'awaiting_work' },
    { batch_id: 'one', report_count: 1, processing_state: 'batch_already_active' },
  ]);
  assert.equal(f.documents.get('maintainer').revision, 0);
  assert.deepEqual((await handleFeedbackBatch({ op: 'read', batch_id: 'one' }, auth)).feedback_ids, ['one']);

  await f.report('two');
  assert.equal((await handleFeedbackBatch(flush, auth)).batch_id, 'one');
  await handleFeedbackBatch({ op: 'complete', batch_id: 'one', results: [
    { id: 'one', disposition: 'explained', summary: 'Reviewed evidence' },
  ] }, auth);
  await nextTurn();
  const progress = await readFeedbackProgress('two');
  assert.equal(progress.processing_state, 'waiting_for_batch');
  assert.equal(progress.batch.trigger_count, 5);
  assert.equal(progress.batch.max_wait_ms, 86400000);
  assert.equal(f.submissions.length, 0);
});

test('Work can resume the original batch after restart without a second issue, read or automatic completion', async t => {
  const f = fixture(t, { workPrincipal: 'maintenance', batchSize: 2 });
  const auth = { hubEventOwner: 'maintenance', authorized: () => true };
  const status = () => handleFeedbackBatch({ op: 'status' }, auth);
  const stop = f.start();
  assert.equal((await status()).processing_state, 'no_pending_feedback');
  await f.report('a');
  assert.equal((await status()).processing_state, 'waiting_for_batch');
  await f.report('b');
  const initial = f.documents.get('maintainer');
  const ready = await status();
  assert.equal(ready.processing_state, 'awaiting_work');
  assert.equal(ready.batch_id, 'a');
  assert.equal(ready.report_count, 2);
  assert.equal(ready.batch.first_read_at, undefined);
  assert.equal(f.documents.get('maintainer').revision, initial.revision);
  await assert.rejects(handleFeedbackBatch({ op: 'status' }, { ...auth, hubEventOwner: 'reporter' }), /feedback_maintainer_required/);
  await assert.rejects(handleFeedbackBatch({ op: 'status', batch_id: 'a' }, auth), /invalid_args/);
  const read = await handleFeedbackBatch({ op: 'read', batch_id: ready.batch_id }, auth);
  const revision = f.documents.get('maintainer').revision;
  await f.report('c');
  stop();
  f.documents.set('c', { ...f.documents.get('c'), at: Date.now() - 48 * 60 * 60 * 1000 });
  f.start();
  await nextTurn();
  const recovered = await status();
  assert.equal(recovered.batch_id, ready.batch_id);
  assert.equal(recovered.processing_state, 'work_batch_read');
  assert.equal(recovered.queue.pending_count, 1);
  assert.equal(recovered.queue.deadline_passed, true);
  assert.equal(recovered.queue.ready_after_current, true);
  assert.ok(recovered.since_first_read_ms >= 0);
  assert.equal(recovered.prompt, undefined);
  const waiting = await readFeedbackProgress('c');
  assert.equal(waiting.processing_state, 'waiting_for_current_batch');
  assert.equal(waiting.batch.deadline_passed, true);
  assert.deepEqual(waiting.batch.current_batch, { processing_state: 'work_batch_read', ...read.batch });
  assert.deepEqual(await handleFeedbackBatch({ op: 'read', batch_id: recovered.batch_id }, auth), read);
  assert.equal(f.documents.get('maintainer').revision, revision);
  await handleFeedbackBatch({ op: 'complete', batch_id: recovered.batch_id,
    results: read.feedback_ids.map(id => ({ id, disposition: 'candidate', summary: 'verified' })) }, auth);
  await nextTurn();
  assert.equal((await readFeedbackProgress('b')).processing_state, 'resolved');
  assert.equal((await status()).batch_id, 'c');
  assert.equal((await status()).processing_state, 'awaiting_work');
  assert.equal(f.submissions.length, 0);
});
