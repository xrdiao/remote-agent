import assert from 'node:assert/strict';
import { localFilePath } from '../../lib/platform.mjs';

export const cases = [
  ['dispatch seats are filled before queued waiters are admitted', async fixture => {
    const app = 'cursor', source = 'ordered-waiters';
    const claim = (waiter, request) => fixture.call('dispatch_claim', { app, source, action: 'reserve',
      waiter_id: waiter, client_request_id: request, native_ref: { thread_id: 'thread-' + waiter, project_path: fixture.project } });
    const release = (row, request) => fixture.call('dispatch_claim', { app, source, action: 'release',
      claim_id: row.claim_id, client_request_id: request });
    const first = await claim('holding-a', 'holding-a'), second = await claim('holding-b', 'holding-b');
    assert.equal(first.admitted, true);
    assert.equal(second.admitted, true);
    const report = { app, source, source_generation: 'queue-generation', observed_at: Date.now(), holders: [], complete: true };
    const queued = [{ id: 'earlier', order: 1 }, { id: 'later', order: 2 }];
    const update = (revision, waiters) => fixture.call('capacity_report', { ...report, revision, waiters });
    await update(1, queued);
    const full = await claim('earlier', 'at-full-capacity');
    assert.equal(full.reason, 'dispatch_capacity_full');
    const released = await release(first, 'release-a');
    const bypass = await claim('later', 'attempt-to-bypass');
    assert.equal(bypass.reason, 'dispatch_queue_pending');
    const earlier = await claim('earlier', 'next-after-release');
    assert.equal(earlier.admitted, true);
    await update(2, [queued[1]]);
    await release(second, 'release-b');
    const later = await claim('later', 'after-earlier-admitted');
    assert.equal(later.admitted, true);
    await update(3, []);
    await release(earlier, 'release-earlier');
    await release(later, 'release-later');
    return [full.reason, released.admitted, bypass.reason, earlier.admitted, later.admitted,
      (await fixture.call('capacity_snapshot', { app })).capacity[0].inUse];
  }],
  ['cancelling a completed task does not send a native cancel', async fixture => {
    const task_id = fixture.tasks.terminal;
    const params = { task_id, client_request_id: 'cancel-terminal-task' };
    const first = await fixture.call('cancel_task', params);
    const repeat = await fixture.call('cancel_task', params);
    assert.equal(first.task.state, 'SUCCEEDED');
    assert.equal(repeat.task.state, 'SUCCEEDED');
    assert.equal(first.operation.operation_id, repeat.operation.operation_id);
    return [first.task.state, repeat.task.state, first.operation.operation_id === repeat.operation.operation_id];
  }],
  ['actual SIGKILL after the driver accepted reconciles once against its original ID', async fixture => {
    const { boot_generation } = await fixture.call('hello');
    const { recovered, durable } = await fixture.crashAfterNativeAcceptance();
    assert.notEqual((await fixture.call('hello')).boot_generation, boot_generation);
    assert.deepEqual(recovered, durable);
    assert.equal(recovered.executions, 1);
    assert.equal(recovered.native_message_id, 'before-kill');
    return [recovered, recovered.native_message_id === durable.native_message_id];
  }],
  ['legacy JSON request key continues to resolve its original operation and task', async fixture => {
    const { operation } = await fixture.call('operation_status',
      { action: 'submit_task', client_request_id: fixture.legacy.request });
    assert.equal(operation.operation_id, fixture.operations.terminal);
    const { task } = await fixture.call('get_task', { task_id: operation.task_id });
    assert.equal(task.task_id, fixture.legacy.task);
    return [operation.operation_id, task.task_id, task.state];
  }],
  ['legacy fusion.json restores the current workbench and its project', async fixture => {
    const { fusion } = await fixture.importSnapshot();
    assert.equal(fusion.current, fixture.legacy.run.id);
    assert.equal(fusion.runs.length, 1);
    const [run] = fusion.runs;
    assert.equal(run.id, fusion.current);
    const project = localFilePath(fixture.project);
    assert.equal(run.project.root, project);
    return [run.id === fusion.current, run.title, run.project.root === project];
  }],
  ['legacy peer JSON retains its original grant, job and native thread', async fixture => {
    const { peer } = await fixture.importSnapshot();
    assert.deepEqual(peer, fixture.legacy.peer);
    return peer;
  }],
  ['legacy workspace SQLite imports activation use and finished operation together', async fixture => {
    const { activations, work: [work] } = await fixture.importSnapshot();
    assert.equal(activations.length, 1);
    assert.equal(activations[0].id, fixture.legacy.activation);
    assert.equal(activations[0].uses, 1);
    assert.equal(work.id, fixture.legacy.work);
    assert.equal(work.activation, fixture.legacy.activation);
    assert.equal(work.state, 'SUCCEEDED');
    assert.deepEqual(JSON.parse(work.result), { size: 19 });
    return [activations[0].uses, work.activation, work.state, JSON.parse(work.result)];
  }],
  ['legacy imports do not run again after a restart', async fixture => {
    const before = await fixture.importSnapshot();
    await fixture.restart();
    const after = await fixture.importSnapshot();
    assert.deepEqual(after, before);
    assert.equal(await fixture.legacyUnchanged(), true);
    return [after.fusion.runs.length, after.activations.length, after.work[0].state, before.work[0].id === after.work[0].id];
  }],
  ['running cancellation settles only on the original native turn', async fixture => {
    const task_id = fixture.tasks.live;
    const before = await fixture.call('get_task', { task_id });
    assert.equal(before.task.state, 'ACTIVE');
    const input = { task_id, client_request_id: 'cancel-running-task' };
    const issued = await fixture.call('cancel_task', input);
    const after = await fixture.call('get_task', { task_id });
    const replay = await fixture.call('cancel_task', input);
    assert.equal(after.task.state, 'CANCELLED');
    assert.equal(after.task.native_ref.native_message_id, before.task.native_ref.native_message_id);
    assert.equal(replay.operation.operation_id, issued.operation.operation_id);
    assert.equal(fixture.native.counters.cancels, 1);
    return [before.task.state, after.task.state, after.task.native_ref.native_message_id, fixture.native.counters.cancels];
  }],
  ['two native approvals on one task settle separately and repeated answers do not reach the driver', async fixture => {
    const task_id = fixture.tasks.approval;
    const approve = (native_request_id, client_request_id) =>
      fixture.call('approve_task', { task_id, native_request_id, client_request_id, kind: 'permission', decision: 'once' });
    const waiting = async expected => {
      const value = (await fixture.call('get_task', { task_id })).task;
      assert.equal(value.state, 'WAITING_INTERACTION');
      assert.equal(value.pending.id, expected);
      return value.pending.id;
    };
    const firstId = await waiting('permission-contract-1');
    const first = await approve(firstId, 'approval-one');
    assert.equal(first.task.state, 'ACTIVE');
    fixture.native.presentSecondApproval();
    const secondId = await waiting('permission-contract-2');
    const repeat = await approve(firstId, 'approval-one');
    assert.equal(repeat.operation.operation_id, first.operation.operation_id);
    const duplicate = await approve(firstId, 'approval-one-different-key').catch(error => ({ rejected: error.code || error.message }));
    assert(duplicate.rejected === 'native_approval_not_current' || duplicate.operation?.state === 'FAILED');
    const second = await approve(secondId, 'approval-two');
    assert.equal(second.task.state, 'ACTIVE');
    assert.notEqual(first.operation.operation_id, second.operation.operation_id);
    assert.deepEqual(fixture.native.counters.approvals, [firstId, secondId]);
    return [first.task.state, second.task.state, repeat.operation.operation_id === first.operation.operation_id,
      fixture.native.counters.approvals];
  }],
];
