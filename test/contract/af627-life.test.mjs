import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { createFixture } from './rust-fixture.mjs';

test('a Core restart preserves missing-report output and continues only the original native session', { timeout: 12000 }, async () => {
  const executions = [];
  let caller;
  const observations = new Map();
  const nativeThread = 'fixture-thread';
  const fixture = await createFixture({
    transport: 'stdio',
    driverRequest({ method, params }) {
      const { task, operation_id, attempt_id, task_id } = params;
      const isSubmit = method === 'driver_execute' && params.action === 'submit_task';
      const binding = { operation_id, attempt_id, task_id, exact: true,
        app: task.app, project_path: task.project, window_id: task.window_id || '', transport: 'opencode:api',
        thread_id: task.thread_id || nativeThread, native_request_id: task_id,
        native_message_id: 'message:' + task_id, native_turn_id: 'turn:' + task_id };
      if (isSubmit) {
        caller = params.authority;
        executions.push({ task_id, thread_id: task.thread_id });
        return { ...binding, state: 'ACKNOWLEDGED' };
      }
      assert.equal(method, 'driver_observe');
      return { ...binding, state: 'RUNNING', ...observations.get(task_id) };
    },
  });
  try {
    const input = { app: 'opencode', project_path: fixture.project, prompt: 'first prompt',
      session_policy: 'new', client_request_id: 'af627-first' };
    const submit = await fixture.call('submit_task', input);
    const taskId = submit.task.task_id;
    const samples = async () => (await fixture.call('capacity_snapshot', {
      app:'opencode', host_view:true, include_inference:true,
    })).inference;
    assert.deepEqual(await samples(), []);
    assert.equal(submit.task.state, 'ACTIVE');
    observations.set(taskId, { retry_reason: 'native_model_unavailable_retry' });
    const retry = await fixture.call('get_task',{task_id:taskId,mcp_v3:true});
    assert.equal(retry.task.state,'RUNNING');
    assert.equal(retry.task.retry_reason,'native_model_unavailable_retry');
    const retrySamples = await samples();
    assert.equal(retrySamples[0].sample.state, 'temporarily_unavailable');
    await fixture.call('get_task',{task_id:taskId,mcp_v3:true});
    assert.deepEqual(await samples(), retrySamples);
    observations.set(taskId, {});
    assert.equal((await fixture.call('get_task',{task_id:taskId,mcp_v3:true})).task.retry_reason, undefined);

    assert.deepEqual(await samples(), []);
    observations.set(taskId, { state: 'COMPLETED', native_turn_id: 'wrong-turn', native_result_id:'bad', output: 'wrong output' });
    await assert.rejects(fixture.call('get_task', { task_id: taskId }), { code: 'native_observation_identity_mismatch' });
    assert.equal((await fixture.call('get_task', { task_id: taskId, observe: false })).task.state, 'ACTIVE');

    observations.set(taskId, { exact: false, state: 'UNKNOWN' });
    await fixture.restart({ requireSignal: 'SIGKILL' });
    assert.equal((await fixture.call('submit_task', input)).task.task_id, taskId);
    assert.equal(executions.length, 1);
    const output = 'verified assistant output after reconnect';
    observations.set(taskId, { state: 'COMPLETED', output });
    const completion = (await fixture.call('get_task', { task_id: taskId, mcp_v3: true })).task;
    assert.equal(completion.state, 'COMPLETED');
    assert.equal(completion.worker_native_state, 'COMPLETED');
    assert.equal(completion.worker_task_status, 'awaiting_review');
    assert.equal(completion.worker_result.source, 'fallback');
    assert.equal(completion.worker_result.status, 'awaiting_review');
    assert.equal(completion.output, output);
    assert.deepEqual(await samples(), []); // No native result identity.
    const lookup = await fixture.call('operation_status', { action: 'submit_task', client_request_id: input.client_request_id, mcp_v3: true });
    assert.equal(lookup.current_task.task_id, taskId);
    assert.equal(lookup.current_task.output, output);
    assert.equal(lookup.operation.id, submit.operation.operation_id);
    await assert.rejects(fixture.call('retry_task', { task_id: taskId, client_request_id: 'af627-duplicate' }), { code: 'task_retry_not_safe' });

    const continuation = { ...input, prompt: 'new goal with previous conversation', session_policy: 'reuse',
      client_request_id: 'af627-continuation', continue_task_id: taskId };
    await assert.rejects(fixture.call('submit_task', { ...continuation, native_ref: {
      app: input.app, project_path: input.project_path, thread_id: 'other-thread', window_id: '',
    } }), { code: 'task_continuation_mismatch' });
    await assert.rejects(fixture.call('submit_task', { ...continuation, continue_task_id: fixture.tasks.unknown }),
      { code: 'task_continuation_mismatch' });
    const second = await fixture.call('submit_task', continuation);
    assert.notEqual(second.task.task_id, taskId);
    assert.deepEqual(executions, [{ task_id: taskId, thread_id: '' },
      { task_id: second.task.task_id, thread_id: nativeThread }]);
    await fixture.call('worker_result', { task_id: second.task.task_id, dispatch_id: second.task.dispatch_id,
      status: 'succeeded', client_request_id: 'af627-early-report' });
    observations.set(second.task.task_id, { state: 'FAILED', error: 'native_fixture_failure' });
    const failed = (await fixture.call('get_task', { task_id: second.task.task_id, mcp_v3: true })).task;
    assert.equal(failed.state, 'FAILED');
    assert.equal(failed.worker_result.status, 'succeeded');
    assert.equal(failed.worker_native_state, 'FAILED');
    assert.deepEqual(await samples(), []);
    const third = await fixture.call('submit_task', { ...input, client_request_id:'af629-inference' });
    observations.set(third.task.task_id, { state:'COMPLETED', output, native_result_id:'result', actual_model:'p/actual' });
    await fixture.call('get_task',{task_id:third.task.task_id,mcp_v3:true});
    const evidence = await samples();
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].sample.model, 'p/actual');
    assert.equal(evidence[0].sample.state, 'succeeded');
    for (const change of [{device_id:'other-device'},{hub_event_owner:'other-owner'},{workspace_scope:fixture.project+'/other'}]) {
      const other = await fixture.call('capacity_snapshot',{host_view:true,include_inference:true,
        authority:{ ...caller, action:'capacity_snapshot', ...change }});
      assert.deepEqual(other.inference, []);
    }
    await fixture.restart({ requireSignal:'SIGKILL' });
    assert.deepEqual(await samples(), evidence);
    assert.equal((await fixture.call('capacity_snapshot',{host_view:true})).inference, undefined);
  } finally {
    await fixture.close();
  }
});

test('a lost cancellation response becomes UNKNOWN and only its original native terminal releases the seat', { timeout: 12000 }, async () => {
  let interrupts = 0, observedTurn = 'original-turn', nativeState = 'RUNNING';
  const fixture = await createFixture({
    transport: 'stdio',
    cancelConfirmationMs: 400,
    driverRequest({ method, params }) {
      const { task, operation_id, attempt_id, task_id } = params;
      if (params.action === 'cancel_task') {
        interrupts++;
        throw Error('driver_disconnected_after_interrupt');
      }
      return { operation_id, attempt_id, task_id, exact: true, app: task.app, project_path: task.project,
        window_id: '', transport: 'opencode:api', thread_id: 'original-thread', native_message_id: 'original-message',
        native_request_id: task_id, native_turn_id: observedTurn, state: method === 'driver_observe' ? nativeState : 'RUNNING' };
    },
  });
  try {
    const original = await fixture.call('submit_task', { app: 'opencode', project_path: fixture.project,
      prompt: 'cancel original turn', client_request_id: 'af627-cancel-submit' });
    const task_id = original.task.task_id;
    const request = { task_id, client_request_id: 'af627-cancel-original' };
    const cancel = await fixture.call('cancel_task', request);
    assert.equal(cancel.operation.state, 'UNCONFIRMED');
    assert.equal(cancel.task.state, 'ACTIVE');
    await fixture.restart({ requireSignal: 'SIGKILL' });
    let unknown;
    for (let index = 0; index < 100; index++) {
      unknown = (await fixture.call('get_task', { task_id, observe: false, mcp_v3: true })).task;
      if (unknown.state === 'UNKNOWN') break;
      await delay(25);
    }
    assert.equal(unknown.state, 'UNKNOWN');
    assert.equal(unknown.note, 'native_cancel_confirmation_timeout');
    const replay = await fixture.call('cancel_task', request);
    assert.equal(replay.operation.operation_id, cancel.operation.operation_id);
    assert.equal(interrupts, 1);
    assert.equal((await fixture.call('capacity_snapshot', { app: 'opencode' })).capacity[0].inUse, 1);

    nativeState = 'CANCELLED';
    observedTurn = 'different-turn';
    await assert.rejects(fixture.call('get_task', { task_id }), { code: 'native_observation_identity_mismatch' });
    observedTurn = 'original-turn';
    const confirmed = (await fixture.call('get_task', { task_id, mcp_v3: true })).task;
    assert.equal(confirmed.state, 'CANCELLED');
    assert.equal(confirmed.worker_task_status, 'cancelled');
    const status = await fixture.call('operation_status', { action:'cancel_task',
      client_request_id:request.client_request_id, mcp_v3:true });
    assert.equal(status.operation.id, cancel.operation.operation_id);
    assert.equal(status.operation.state, 'CANCELLED');
    assert.equal(status.operation.original_receipt.state, 'UNKNOWN');
    assert.equal(confirmed.error, '');
    assert.equal((await fixture.call('capacity_snapshot', { app: 'opencode' })).capacity[0].inUse, 0);
    assert.equal(interrupts, 1);
  } finally {
    await fixture.close();
  }
});

test('a busy executor cannot crowd out distinct native results or other authorized projects', async () => {
  const fixture = await createFixture({transport:'stdio'});
  try {
    const db = new DatabaseSync(path.join(fixture.data,'core.sqlite'));
    const now = Date.now()-1000;
    try {
      const { device } = db.prepare('SELECT device FROM tasks LIMIT 1').get();
      const insert = db.prepare('INSERT INTO tasks(id,device,app,state,archived,payload) VALUES(?,?,?,?,?,?)');
      const add = (id, sample, fields = {}) => {
        const row = {task_id:id,app:'opencode',device,project:fixture.project,state:'COMPLETED',inference:sample,...fields};
        insert.run(id,device,row.app,row.state,Number(Boolean(row.archived)),JSON.stringify(row));
      };
      // The live Core may still be persisting its startup observation.
      db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
      const success = {state:'succeeded',model:'p/rare',at:now};
      add('rare',success);
      add('unconfirmed',{state:'succeeded',requested_model:'p/rare',at:now+1});
      add('other-path',success,{project:fixture.project+'/other'});
      add('other-app',success,{app:'codex'});
      add('hidden',{...success,model:'private'},{hub_event_owner:'private'});
      add('archived',{...success,model:'archived'},{archived:true});
      add('expired',{...success,model:'expired',at:now-1800001});
      add('unavailable',{...success,model:'p/down'});
      add('failure',{state:'temporarily_unavailable',requested_model:'p/down',at:now});
      for (let n=0; n<260; n++) add('hot-'+n,{...success,model:'p/hot',at:now+n+2});
      db.exec('COMMIT');
    } finally { db.close(); }
    const { inference } = await fixture.call('capacity_snapshot',{host_view:true,include_inference:true});
    assert.equal(inference.length,6);
    assert.equal(inference[0].sample.at,now+261);
    assert.equal(inference.filter(r=>r.sample.model==='p/rare').length,3);
    assert.equal(inference.filter(r=>r.sample.requested_model==='p/rare').length,1);
    assert.equal(inference.find(r=>r.sample.requested_model==='p/down').sample.state,'temporarily_unavailable');
    assert.ok(!inference.some(r=>r.sample.model==='p/down'));
    const scoped = await fixture.call('capacity_snapshot',{host_view:true,include_inference:true,app:'codex'});
    assert.deepEqual(scoped.inference.map(row=>row.app),['codex']);
  } finally { await fixture.close(); }
});
