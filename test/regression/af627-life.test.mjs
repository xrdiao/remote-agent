import assert from 'node:assert/strict';
import test from 'node:test';
import { fusionProject } from '../../server/fusion/state.mjs';
import { executeHubWorker, hubWorkerEffect } from '../../server/fusion/hub-worker.mjs';
import { taskNextAction, storedTaskOutput } from '../../server/core/task-projection.mjs';
import { codexTaskOutput, codexTaskReply } from '../../server/drivers/codex/task/task-progress-wire.mjs';
import { codexBackendInterrupted } from '../../server/drivers/codex/task/task-native.mjs';
import { installRustFusionJournal } from '../../server/core/fusion-store.mjs';
import { FusionRunner } from '../../server/fusion/runner.mjs';

const target = '1234567890123456';
const operationId = '550e8400-e29b-41d4-a716-446655440000';
const project = fusionProject('/fixture/project', 'ra-hub:' + target, 'linux');
const row = { task_id: 'target-task', app: 'codex', project: project.root,
  native_ref: { computer_id: target, thread_id: 'thread', native_message_id: 'message', native_turn_id: 'turn' } };
const unexpected = () => assert.fail('unexpected write or identity change');

function worker(call, hooks = {}) {
  return executeHubWorker({ call, project, app: 'codex', taskId: row.task_id, attemptId: 'fixture-attempt',
    recovering: true, onSubmitting: unexpected, onTaskId: unexpected, onSubmitted: () => {}, onWaiting: () => {},
    expectedNative: { threadId: 'thread', messageId: 'message', turnId: 'turn' }, ...hooks });
}

test('the remote observer keeps a long-running identity and retrieves native output across two disconnects', { timeout: 6500 }, async () => {
  const observed = [];
  let polls = 0, reads = 0;
  const result = await worker(async (computer, action, params) => {
    assert.equal(computer, target);
    assert.equal(params.task_id, row.task_id);
    if (action === 'get_task') {
      polls++;
      if (polls === 3) {
        assert.deepEqual(params, { task_id: row.task_id, if_version: 'running-v1', wait_ms: 12000 });
        return { task_id: row.task_id, unchanged: true, version: 'running-v1' };
      }
      if (polls === 4) throw Error('relay_disconnected');
      if (polls < 3) return { ...row, state: 'RUNNING', version: 'running-v1' };
      // A v626 target can persist FAILED while its native execution succeeded.
      return { ...row, state: 'FAILED', worker_native_state: 'COMPLETED',
        worker_result: { task_id: row.task_id, dispatch_id: 'dispatch', status: 'failed', source: 'fallback' } };
    }
    assert.equal(action, 'read_task_output');
    if (++reads === 1) return { error: 'relay_disconnected' };
    return { task_id: row.task_id, state: 'FAILED', output: 'exact original assistant output' };
  }, { onObservation: observation => observed.push(observation) });
  assert.equal(result.completed, true);
  assert.equal(result.text, 'exact original assistant output');
  assert.equal(result.workerReport.source, 'fallback');
  assert.equal(result.workerReport.status, 'awaiting_review');
  assert.equal(observed.at(-1).worker_result.status, 'awaiting_review');
  assert.equal(polls, 5);
  assert.equal(reads, 2);
  assert.deepEqual(observed.map(({ state, available, terminal }) => [state, available, terminal]), [
    ['RUNNING', true, undefined], ['RUNNING', false, undefined], ['FAILED', true, true],
    ['FAILED', false, true], ['FAILED', true, true],
  ]);
});

test('unknown submission and cancellation outcomes are reconciled by the original keys without resending', async () => {
  const queries = [];
  let recorded;
  await assert.rejects(worker(async (_target, action, params) => {
    queries.push([action, params.client_request_id]);
    if (action === 'operation_status')
      return { operation: 'submit_task', operation_id: operationId, state: 'UNKNOWN', result: { task_id: row.task_id } };
    assert.equal(action, 'get_task');
    return { ...row, state: 'UNKNOWN', error: 'native_outcome_unconfirmed' };
  }, { taskId: undefined, onTaskId: id => { recorded = id; } }), /native_outcome_unconfirmed/);
  assert.equal(recorded, row.task_id);
  const cancellation = await hubWorkerEffect(async (_target, action, params) => {
    queries.push([action, params.client_request_id]);
    return { operation: 'cancel_task', operation_id: operationId, state: 'ACKNOWLEDGED' };
  }, target, 'cancel_task', { task_id: row.task_id, client_request_id: 'original-cancel' }, true);
  assert.equal(cancellation.state, 'ACKNOWLEDGED');
  assert.deepEqual(queries, [
    ['operation_status', 'fusion-worker:fixture-attempt'], ['get_task', undefined], ['operation_status', 'original-cancel'],
  ]);
});

test('recovered cancellation inspects the original task before stopping and needs a native terminal state', async () => {
  await assert.rejects(worker(async () => ({ ...row, state: 'RUNNING',
    native_ref: { ...row.native_ref, native_message_id: 'other-message' } }), { onActive: unexpected }), /identity_mismatch/);
  let stopCount = 0;
  const result = await worker(async (_target, action) => {
    if (action === 'read_task_output') return { error: 'relay_disconnected' };
    return { ...row, state: stopCount ? 'CANCELLED' : 'RUNNING', version: 'fixture-version' };
  }, { onActive: id => { assert.equal(id, row.task_id); stopCount++; } });
  assert.equal(stopCount, 1);
  assert.equal(result.stopped, true);
  assert.equal(result.completed, false);
  assert.equal(result.error, undefined);
});

test('Codex output keeps its own assistant reply and a complete long Worker marker', () => {
  const user = { type: 'userMessage' };
  const marker = 'RA_WORKER_RESULT {"task_id":"task","dispatch_id":"dispatch","status":"succeeded","client_request_id":"fixture"}';
  const assistant = { type: 'agentMessage', text: '😀'.repeat(10000) + '\n' + marker + '\n' };
  const turn = { items: [
    { type: 'agentMessage', text: 'prior answer' }, user, assistant, { type: 'plan', text: 'late plan' },
    { type: 'userMessage' }, { type: 'agentMessage', text: 'later answer' },
  ] };
  assert.equal(codexTaskReply(turn, user, true), assistant);
  assert.equal(codexTaskReply(turn, { type: 'userMessage' }), undefined);
  const capped = codexTaskOutput(assistant.text, true);
  assert.equal(capped.length, 16000);
  assert.ok(capped.isWellFormed());
  assert.equal(capped.split('\n').at(-1), marker);
  assert.ok(!codexTaskOutput(assistant.text + 'postscript', true).endsWith(marker));
  assert.equal(codexBackendInterrupted({ status: 'interrupted' }), false);
  assert.equal(codexBackendInterrupted({ status: 'interrupted', completedAt: 5 }), true);
});

test('task output version includes lifecycle changes and legacy native success remains readable', () => {
  const running = { ...row, state: 'RUNNING', output: 'original' };
  const previous = storedTaskOutput(running);
  const done = { ...running, state: 'COMPLETED', worker_native_state: 'COMPLETED',
    worker_result: { source: 'fallback' }, worker_task_status: 'awaiting_review' };
  const output = storedTaskOutput(done, previous.version);
  assert.notEqual(output.version, previous.version);
  assert.equal(output.output, 'original');
  assert.equal(output.result_evidence, 'worker_report_missing');
  assert.equal(taskNextAction({ ...done, state: 'FAILED' }).next_action, 'verify_task_output');
  assert.equal(taskNextAction({ ...row, state: 'UNKNOWN', thread_id: 'checkpointed-thread',
    native_request_id: row.task_id, rust_native_checkpoint: true }).recovery.status, 'native_check_possible');
});

test('Fusion presents unreported native output for review while requiring evidence for isolated work', async () => {
  const undo = await installRustFusionJournal({
    async request(action, params) {
      if (action === 'document_snapshot') return { pointers: {}, documents: [], issues: [] };
      assert.equal(action, 'fusion_worker_result_internal');
      return { result: { task_id: params.task_id, dispatch_id: params.dispatch_id, status: 'failed', source: 'fallback' } };
    },
  });
  try {
    for (const [text, isolation, status] of [
      ['native output', false, 'awaiting_review'], ['', false, 'retryable'], ['native output', true, 'retryable'],
    ]) {
      const attempt = { id: 'attempt', taskId: 'task', kind: 'task', status: 'running', created: Date.now(),
        remoteObservation: { terminal: true, ...(isolation && { isolated_workspace: { mode: 'clone' } }) } };
      const task = { id: 'task', attemptIds: [attempt.id] };
      const run = { id: 'run', deviceId: 'device', attempts: [attempt], tasks: [task], events: [], agents: [], effects: [] };
      const runner = Object.create(FusionRunner.prototype);
      Object.assign(runner, { run, commit: edit => edit(run) });
      await runner.completed(attempt.id, { completed: true, text }, { wake: false });
      assert.equal(task.status, status);
      assert.equal(attempt.workerReport.status, isolation ? 'failed' : 'awaiting_review');
      assert.equal(attempt.resultEvidence, isolation ? undefined : 'worker_report_missing');
      assert.equal(attempt.result.text, text || '');
      assert.equal(attempt.result.completed, status === 'awaiting_review');
    }
  } finally { undo(); }
});
