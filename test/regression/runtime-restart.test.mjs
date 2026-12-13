import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createFixture } from '../contract/rust-fixture.mjs';

async function waitFor(read, expected) {
  for (let index = 0; index < 160; index++) {
    const found = await read();
    if (expected(found)) return found;
    await delay(25);
  }
  assert.fail('Rust recovery did not reach the expected checkpoint');
}

test('SIGKILL preserves task identities, interactions, cancellation and dispatch ordering without replay', { timeout: 15000 }, async () => {
  const fences = new Map();
  const tasks = new Map();
  const sends = [];
  const interrupts = [];
  const reads = [];
  const releaseObservations = Promise.withResolvers();
  const firstObservation = Promise.withResolvers();
  const parked = () => new Promise(() => {});
  let recovered = false;
  let fixture, preflightChecks = 0, revoked;
  const deviceStore = globalThis[Symbol.for('ra.final-integrated.fixture')];
  assert(deviceStore, 'requires the offline regression guard');
  const nativeApps = new URL('../../server/core/native-apps.mjs', import.meta.url).href;
  const cancelFixture = Symbol.for('ra.regression.runtime.cancel');
  globalThis[cancelFixture] = (device, task, options) => {
    assert.equal(options.checkOnly, true, 'revoked pairing must never reach the native interrupt');
    preflightChecks++;
    revoked = deviceStore.devices.find(row => row.id === device.id);
    assert(revoked);
    deviceStore.devices = deviceStore.devices.filter(row => row !== revoked);
    return { supported: true, binding: { turnId: task.native_turn_id, nativeMessageId: task.native_message_id } };
  };
  const hook = registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== nativeApps) return loaded;
    const source = String(loaded.source);
    const seam = 'async cancelNativeTask(device, task, options = {}, deps) {';
    assert.equal(source.split(seam).length, 2);
    return { ...loaded, source: source.replace(seam, seam +
      '\n      const mock = globalThis[Symbol.for("ra.regression.runtime.cancel")];' +
      '\n      if (mock) return mock(device, task, options);') };
  } });
  const fixtureDriver = async ({ method, params }) => {
    const { operation_id, attempt_id, task_id, task } = params;
    const name = tasks.get(task_id) ?? task.prompt;
    if (method === 'driver_execute' && params.action === 'submit_task') {
      assert(params.arguments.prompt.startsWith(name));
      assert(params.arguments.prompt.includes(task_id) && params.arguments.prompt.includes(attempt_id));
    }
    tasks.set(task_id, name);
    const identity = { operation_id, attempt_id, task_id };
    const ref = { ...identity, exact: true, app: task.app, project_path: task.project,
      thread_id: 'thread:' + name, window_id: 'opencode', transport: 'opencode:api',
      native_message_id: task_id, native_request_id: task_id, native_turn_id: task_id };
    const pending = { kind: 'permission', id: 'native-permission', native: { turnId: task_id, messageId: task_id } };
    if (method === 'driver_observe') {
      if (recovered && task.rust_recovery_pending) {
        reads.push({ name, reconcileSubmission: !task.native_message_id });
        firstObservation.resolve();
        await releaseObservations.promise;
      }
      if (recovered) {
        if (name === 'sending') return { ...ref, state: 'COMPLETED', output: 'native completion' };
        if (name === 'sending_without_proof') return { ...ref, exact: false };
        if (name === 'detached') return { ...ref, exact: false, occupancy: 'detached' };
        if (name === 'idle') return { ...ref, exact: false, occupancy: 'idle' };
        if (name === 'cancelled' || name === 'cancel_sent_without_reply') return { ...ref, state: 'CANCELLED' };
      }
      return name === 'waiting' ? { ...ref, state: 'WAITING', pending }
        : { ...ref, state: name === 'queued' ? 'ACKNOWLEDGED' : 'RUNNING' };
    }
    assert.equal(method, 'driver_execute');
    if (params.action === 'cancel_task') {
      if (name === 'active') {
        const { rustDriverHandler } = await import('../../server/core/rust-driver-host.mjs');
        try {
          const reply = await rustDriverHandler(() => assert.fail('cancel preflight must not checkpoint'))({ method, params });
          assert.ifError(reply.error);
          return reply.result;
        } finally {
          if (revoked) deviceStore.devices.push(revoked);
          revoked = undefined;
        }
      }
      interrupts.push(task_id);
      if (name !== 'cancel_sent_without_reply') return { ...ref, acknowledged: true };
      fences.set('cancel_sent', identity);
      return parked();
    }
    if (name === 'preflight') {
      if (!recovered) {
        fences.set('preflight', identity);
        return parked();
      }
      assert.equal(operation_id, fences.get(name).operation_id);
      assert.equal(task_id, fences.get(name).task_id);
      assert.notEqual(attempt_id, fences.get(name).attempt_id);
      return parked();
    }
    assert.deepEqual(await fixture.call('driver_checkpoint', {
      ...identity, app: ref.app, project_path: ref.project_path, thread_id: ref.thread_id,
      window_id: ref.window_id, transport: ref.transport, native_request_id: ref.native_request_id,
    }), { recorded: true });
    sends.push(task_id);
    if (name === 'sending' || name === 'sending_without_proof') {
      if (name === 'sending') {
        // The worker finished its work before the crash. Only native completion remains unobserved.
        await fixture.call('worker_result', { task_id, dispatch_id: attempt_id, status: 'succeeded',
          summary: 'native completion', client_request_id: 'completed-before-crash' });
      }
      fences.set(name, identity);
      return parked();
    }
    if (name === 'old_unknown') throw Error('existing_unknown');
    if (name === 'waiting') return { ...ref, state: 'WAITING', pending };
    return { ...ref, state: 'ACKNOWLEDGED' };
  };
  fixture = await createFixture({ capacity: 10, transport: 'stdio', phaseFences: true, cancelConfirmationMs: 1000, driverRequest: fixtureDriver });
  const ids = {};
  const submits = [];
  const submit = name => fixture.call('submit_task', { app: 'opencode', project_path: fixture.project,
    prompt: name, session_policy: 'new', client_request_id: 'submit-' + name });
  const raw = async (task_id, observe = false) =>
    (await fixture.call('get_task', { task_id, mcp_v3: true, observe })).task;
  const cancel = name => fixture.call('cancel_task', { task_id: ids[name], client_request_id: 'cancel-' + name });
  const database = () => new DatabaseSync(path.join(fixture.data, 'core.sqlite'), { readOnly: true });
  const diskTask = (db, id) => JSON.parse(db.prepare('SELECT payload FROM tasks WHERE id=?').get(id).payload);
  try {
    for (const name of ['active', 'detached', 'idle', 'waiting', 'cancelled', 'cancel_unverified', 'cancel_sent_without_reply', 'old_unknown']) {
      const { task } = await submit(name);
      ids[name] = task.task_id;
    }
    assert.equal((await raw(ids.active)).state, 'ACKNOWLEDGED');
    assert.equal((await raw(ids.active, true)).state, 'RUNNING');
    assert.equal((await raw(ids.waiting)).state, 'WAITING');
    for (const name of ['cancelled', 'cancel_unverified', 'cancel_sent_without_reply']) await raw(ids[name], true);
    assert.equal((await cancel('cancelled')).operation.state, 'ACCEPTED');
    assert.equal((await cancel('cancel_unverified')).operation.state, 'ACCEPTED');
    for (const name of ['cancelled', 'cancel_unverified']) assert.equal((await raw(ids[name])).cancel_requested, true);
    assert.equal((await raw(ids.cancelled)).note, 'native_cancel_requested_unconfirmed');
    await assert.rejects(cancel('active'), { code: 'device_pairing_revoked' });
    await assert.rejects(cancel('active'), { code: 'device_pairing_revoked' });
    assert.equal((await raw(ids.active)).cancel_operation_id, undefined);
    assert.equal(preflightChecks, 1);
    assert(!interrupts.includes(ids.active));
    submits.push(cancel('cancel_sent_without_reply').catch(error => error));
    for (const name of ['preflight', 'sending', 'sending_without_proof']) {
      submits.push(submit(name).catch(error => error));
      await waitFor(() => fences.has(name), Boolean);
      ids[name] = fences.get(name).task_id;
    }
    const queued = await submit('queued');
    ids.queued = queued.task.task_id;
    assert.equal(queued.task.state, 'QUEUED');
    assert.deepEqual(new Set(fences.keys()), new Set(['preflight', 'sending', 'sending_without_proof', 'cancel_sent']));
    assert.equal((await raw(ids.sending)).state, 'SUBMITTING');
    assert.equal((await raw(ids.cancelled)).state, 'RUNNING');
    assert.equal((await raw(ids.cancel_unverified)).state, 'RUNNING');
    const before = sends.slice();
    let savedUnknown, deadline;
    const db = database();
    try {
      assert.equal(diskTask(db, ids.sending).dispatch_boundary.phase, 'submitting');
      assert.equal(diskTask(db, ids.preflight).dispatch_boundary.phase, 'submit_preflight');
      assert.equal(diskTask(db, ids.cancel_sent_without_reply).cancel_operation_id, fences.get('cancel_sent').operation_id);
      deadline = Math.max(...['cancelled', 'cancel_unverified', 'cancel_sent_without_reply']
        .map(name => diskTask(db, ids[name]).cancel_deadline_at));
      savedUnknown = diskTask(db, ids.old_unknown);
      assert.equal(savedUnknown.state, 'UNKNOWN');
    } finally { db.close(); }
    const boot = (await fixture.call('hello')).boot_generation;
    recovered = true;
    await fixture.restart({ requireSignal: true });
    assert.notEqual((await fixture.call('hello')).boot_generation, boot);
    await Promise.all(submits);
    await firstObservation.promise;
    await delay(Math.max(40, deadline - Date.now() + 10));
    assert.equal((await raw(ids.queued)).state, 'QUEUED');
    assert.equal((await raw(ids.preflight)).state, 'QUEUED');
    assert.deepEqual(sends, before);
    releaseObservations.resolve();
    const sent = await waitFor(() => raw(ids.sending), row => row.state === 'COMPLETED');
    assert.equal(sent.native_message_id, ids.sending);
    assert.equal(sent.output, 'native completion');
    const noProof = await waitFor(() => raw(ids.sending_without_proof), row => row.occupancy_release != null);
    assert.equal(noProof.note, 'native_dispatch_unconfirmed_after_restart');
    assert.equal(noProof.occupancy_release.source, 'relay_startup');
    assert.equal((await raw(ids.active)).state, 'RUNNING');
    const detached = await waitFor(() => raw(ids.detached), row => row.state === 'UNKNOWN');
    assert.equal(detached.note, 'native_query_detached');
    assert.equal((await waitFor(() => raw(ids.idle), row => row.state === 'UNKNOWN')).note, 'native_idle_without_terminal_result');
    const waiting = await raw(ids.waiting);
    assert.equal(waiting.state, 'WAITING');
    assert.equal(waiting.pending.id, 'native-permission');
    assert.equal(waiting.pending.native.turnId, ids.waiting);
    await waitFor(() => raw(ids.cancelled), row => row.state === 'CANCELLED');
    const cancelled = await waitFor(() => raw(ids.cancel_sent_without_reply), row => row.state === 'CANCELLED');
    assert.equal(cancelled.cancel_operation_id, fences.get('cancel_sent').operation_id);
    const replayedCancel = await cancel('cancel_sent_without_reply');
    assert.equal(replayedCancel.task.state, 'CANCELLED');
    assert.equal(replayedCancel.operation.operation_id, fences.get('cancel_sent').operation_id);
    assert.equal(interrupts.filter(id => id === ids.cancel_sent_without_reply).length, 1);
    assert.equal((await waitFor(() => raw(ids.cancel_unverified), row => row.state === 'UNKNOWN')).note,
      'native_cancel_confirmation_timeout');
    const after = database();
    try { assert.deepEqual(diskTask(after, ids.old_unknown), savedUnknown); }
    finally { after.close(); }
    assert(!reads.some(row => ['old_unknown', 'queued', 'preflight'].includes(row.name)));
    assert.equal(reads.filter(row => row.name === 'sending' && row.reconcileSubmission).length, 1);
    const dispatched = await waitFor(() => raw(ids.queued), row => row.state === 'ACKNOWLEDGED');
    assert.equal(dispatched.native_message_id, ids.queued);
    assert.deepEqual(sends, [...before, ids.queued]);
    // The unconfirmed cancel still holds its seat until the owner abandons exactly that dispatch.
    const unresolved = await raw(ids.cancel_unverified);
    assert.equal(unresolved.error, 'stop_unknown');
    assert.equal((await fixture.call('capacity_snapshot', { app: 'opencode' })).capacity[0].inUse, 5);
    const abandon = { task_id: ids.cancel_unverified, dispatch_id: unresolved.dispatch_id,
      client_request_id: 'abandon-unverified-cancel' };
    const abandoned = await fixture.call('task_abandon', abandon);
    assert.equal(abandoned.result.abandoned, true);
    assert.equal((await fixture.call('task_abandon', abandon)).operation_id, abandoned.operation_id);
    assert.equal((await raw(abandon.task_id)).state, 'UNKNOWN');
    assert.deepEqual(sends, [...before, ids.queued]);
    const { capacity } = await fixture.call('capacity_snapshot', { app: 'opencode' });
    // The two recovered seats remain occupied alongside the newly admitted queue and resumed preflight.
    const resumed = await raw(ids.preflight);
    assert.equal(resumed.state, 'SUBMITTING');
    assert.equal(capacity[0].inUse, 4);
  } finally {
    releaseObservations.resolve();
    await fixture.close();
    hook.deregister();
    delete globalThis[cancelFixture];
  }
});
