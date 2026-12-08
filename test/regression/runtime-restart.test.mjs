import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const root = process.env.RA_MCP_TEST_ROOT;
assert.equal(root, process.env.HOME);
const project = path.join(root, 'recovery-project');
const ledger = path.join(root, 'rows.json');
const native = path.join(root, 'native-observations.json');
const writes = path.join(root, 'native-writes');
const cancelWrites = path.join(root, 'native-cancel-writes');
const candidate = process.env.CANDIDATE;
const moduleURL = name => pathToFileURL(path.join(candidate, 'server', name)).href;
const tasksURL = moduleURL('core/tasks.mjs');
const fixture = Symbol.for('ra.regression.startup.native');
const device = { id: 'recovery-device' };
const intent = { device: device.id, client: 'durable-client' };
const note = 'native_cancel_requested_unconfirmed';
const blocks = name => new Promise(() => {
  // The parent kills the relay while this native call has no returned receipt.
  process.send({ fence: name });
});
const recordWrite = task => fs.appendFileSync(writes, task.task_id + '\n');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const receipt = (row, status = {}) => ({
  available: true, currentTurn: true, lastUserMessageId: row.task_id, nativeTurnId: row.task_id, ...status,
});
const completed = (row, text = 'native completion') => receipt(row, {
  busy: false, confirmedCompletion: true, exactCompletion: true, text, adapterResultId: 'result-' + row.task_id,
});

async function child(mode) {
  const reads = [];
  let releaseRead;
  const firstRead = new Promise(resolve => { releaseRead = resolve; });
  globalThis[fixture] = async (_device, task, options) => {
    if (mode === 'seed') return { available: false, note: 'native_fixture_starting' };
    reads.push({ id: task.task_id, ...options });
    await firstRead;
    return read(native)[task.task_id];
  };
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== tasksURL) return loaded;
    const source = String(loaded.source);
    assert(source.includes('nativeTaskLedger, readTaskNativeProgress, validateNativeTask'));
    return { ...loaded, source: source.replace('nativeTaskLedger, readTaskNativeProgress, validateNativeTask',
      'nativeTaskLedger, validateNativeTask') + '\nconst readTaskNativeProgress = globalThis[Symbol.for("ra.regression.startup.native")];' };
  } });

  const tasks = await import(tasksURL);
  const { startCoreDatabase } = await import(moduleURL('core/import-legacy.mjs'));
  const database = startCoreDatabase(path.join(root, '.agent-remote'));
  process.once('exit', () => database.close());
  const { fusionState } = await import(moduleURL('fusion/state.mjs'));
  fusionState.initialize();
  const capacity = await import(moduleURL('core/dispatch-capacity.mjs'));
  const id = row => row.task_id;
  const state = taskId => tasks.getStoredTask(device, taskId);
  const send = (row, _approval, _commit, beforeSubmit) => {
    beforeSubmit({ threadId: row.thread_id, requestId: id(row), method: 'query', messageId: id(row) });
    recordWrite(row);
    return { state: 'ACKNOWLEDGED', request_id: id(row), native_message_id: id(row), native_turn_id: id(row) };
  };

  if (mode === 'seed') {
    process.channel.ref();
    fs.mkdirSync(project);
    const { saveConfig } = await import(pathToFileURL(path.join(candidate, 'lib/auth.mjs')));
    saveConfig({ dispatchConcurrency: 10 });
    const rows = {};
    const observations = {};
    const create = (name, options) => rows[name] = tasks.createTask(device, {
      project_path: project, app: 'claude', thread_id: randomUUID(), prompt: name,
      ...(options && { when: 'queue' }),
    }, options).task_id;
    const start = (name, change) => tasks.startTask(device, create(name), (...args) => {
      const ack = send(...args);
      return { ...ack, ...change?.(args[0]) };
    });
    const active = await start('active');
    observations[id(active)] = receipt(active, { busy: true, exactActive: true });
    assert.equal(active.state, 'ACKNOWLEDGED', JSON.stringify(active));
    const running = await tasks.refreshTask(device, id(active), () => observations[id(active)]);
    assert.equal(running.state, 'RUNNING', JSON.stringify(running));
    const detached = await start('detached');
    observations[id(detached)] = { available: false, adapterDetached: true, note: 'native_query_detached' };
    const idle = await start('idle');
    observations[id(idle)] = { available: true, nativeIdle: true, busy: false };
    const waiting = await start('waiting', row => {
      const pending = { kind: 'permission', id: 'native-permission', native: { turnId: id(row), messageId: id(row) } };
      observations[id(row)] = receipt(row, { waiting: true, busy: true, pending });
      return { pending };
    });
    assert.equal(waiting.state, 'WAITING');
    const expired = await start('cancelled');
    const unconfirmed = await start('cancel_unverified');
    const startCancel = row => tasks.cancelTask(device, id(row), (_row, { checkOnly }) => checkOnly
      ? { supported: true, binding: { native: 'interrupt', transport: 'claude:agent-sdk', turnId: id(row) } }
      : { supported: true, state: 'ACKNOWLEDGED', cancel_waiting: { reason: 'waiting_for_tool' } }, randomUUID());
    assert((await startCancel(expired)).cancel_requested);
    assert((await startCancel(unconfirmed)).cancel_requested);
    observations[id(expired)] = receipt(expired, { busy: false, confirmedCancellation: true, adapterCancellationConfirmed: true });
    observations[id(unconfirmed)] = receipt(unconfirmed, { busy: true, exactActive: true });
    assert.equal(state(id(expired)).note, note);
    let stillAuthorized = true;
    await assert.rejects(tasks.cancelTask(device, id(active), (_row, { checkOnly }) => {
      assert.equal(checkOnly, true);
      stillAuthorized = false;
      return { supported: true, binding: { native: 'interrupt', transport: 'claude:agent-sdk', turnId: id(active) } };
    }, randomUUID(), () => { if (!stillAuthorized) throw Error('device_pairing_revoked'); }), /device_pairing_revoked/);
    assert.equal(state(id(active)).cancel_operation_id, undefined);
    const inFlight = await start('cancel_sent_without_reply');
    observations[id(inFlight)] = receipt(inFlight, { busy: false, confirmedCancellation: true, adapterCancellationConfirmed: true });
    rows.cancelInFlightOperation = randomUUID();
    void tasks.cancelTask(device, id(inFlight), (_row, { checkOnly }) => {
      if (checkOnly) return { supported: true, binding: { native: 'interrupt', transport: 'claude:agent-sdk', turnId: id(inFlight) } };
      fs.appendFileSync(cancelWrites, id(inFlight) + '\n');
      return blocks('cancel_sent');
    }, rows.cancelInFlightOperation);

    create('queued', { dispatchIntent: intent });
    create('preflight', { dispatchIntent: intent });
    void tasks.startTask(device, rows.preflight, () => blocks('preflight'), undefined, { authorizeDispatch() {} });
    const sending = create('sending');
    const sendingWithoutProof = create('sending_without_proof');
    const oldUnknown = create('old_unknown');
    await tasks.startTask(device, oldUnknown, (...args) => {
      send(...args);
      throw Error('existing_unknown');
    });
    observations[oldUnknown] = completed({ task_id: oldUnknown });
    write(ledger, rows);
    const enter = (taskId, name, status) => tasks.startTask(device, taskId, (...args) => {
      const row = args[0];
      send(...args);
      observations[id(row)] = status;
      write(native, observations);
      return blocks(name);
    });
    void enter(sending, 'sending', { ...completed({ task_id: sending }), adapterSubmissionAccepted: true });
    void enter(sendingWithoutProof, 'sending_without_proof', { available: false });
    return;
  }

  const rows = read(ledger);
  const before = fs.readFileSync(writes, 'utf8').trim().split('\n');
  assert.equal(state(rows.sending).state, 'SUBMITTING');
  assert.equal(state(rows.cancelled).state, 'RUNNING');
  assert.equal(state(rows.cancel_unverified).state, 'RUNNING');
  const watcher = tasks.watchQueuedTaskDispatch((owner, taskId) =>
    tasks.startTask(owner, taskId, send, undefined, { durableOnly: true,
      authorizeDispatch: stored => assert.equal(stored.client, intent.client) }));
  try {
    const recovery = capacity.startDispatchRecovery(['claude']);
    await delay(40);
    assert.equal(state(rows.queued).state, 'QUEUED');
    assert.deepEqual(fs.readFileSync(writes, 'utf8').trim().split('\n'), before);
    releaseRead();
    await recovery;
    let result = state(rows.sending);
    assert.equal(result.state, 'COMPLETED');
    assert.equal(result.native_message_id, rows.sending);
    assert.equal(result.output, 'native completion');
    assert.equal(state(rows.sending_without_proof).note, 'native_dispatch_unconfirmed_after_restart');
    assert.equal(state(rows.sending_without_proof).occupancy_release.source, 'relay_startup');
    assert.equal(state(rows.preflight).state, 'QUEUED');
    assert.equal(state(rows.active).state, 'RUNNING');
    assert.equal(state(rows.detached).state, 'UNKNOWN');
    assert.equal(state(rows.detached).note, 'native_query_detached');
    assert.equal(state(rows.idle).note, 'native_idle_without_terminal_result');
    assert.equal(state(rows.waiting).state, 'WAITING');
    assert.equal(state(rows.waiting).pending.id, 'native-permission');
    assert.equal(state(rows.cancelled).state, 'CANCELLED');
    const recoveredCancel = state(rows.cancel_sent_without_reply);
    assert.equal(recoveredCancel.state, 'CANCELLED');
    assert.equal(recoveredCancel.cancel_operation_id, rows.cancelInFlightOperation);
    assert.equal(fs.readFileSync(cancelWrites, 'utf8'), rows.cancel_sent_without_reply + '\n');
    const repeatedCancel = await tasks.cancelTask(device, rows.cancel_sent_without_reply, () => {
      assert.fail('restart must not send another native interrupt');
    }, rows.cancelInFlightOperation);
    assert.equal(repeatedCancel.state, 'CANCELLED');
    assert.equal(state(rows.cancel_unverified).note, 'native_cancel_confirmation_timeout');
    assert.equal(state(rows.old_unknown).state, 'UNKNOWN');
    assert.equal(capacity.dispatchCapacity('claude').inUse, 2);
    const startupReads = reads.slice();
    assert(!startupReads.some(row => [rows.old_unknown, rows.queued, rows.preflight].includes(row.id)));
    assert.equal(startupReads.filter(row => row.id === rows.sending && row.reconcileSubmission).length, 1);
    for (let i = 0; i < 50 && state(rows.queued).state === 'QUEUED'; i++) await delay(10);
    result = state(rows.queued);
    assert.equal(result.state, 'ACKNOWLEDGED');
    assert.equal(result.native_message_id, rows.queued);
    assert.deepEqual(fs.readFileSync(writes, 'utf8').trim().split('\n'), [...before, rows.queued]);
  } finally { watcher.close(); }
  process.send({ recovered: true }, () => process.disconnect());
}

if (process.argv[3]) await child(process.argv[3]);
else test('SIGKILL preserves original IDs and recovers send, running, waiting, cancel and queue without replay', { timeout: 12000 }, async () => {
  const launch = mode => fork(fileURLToPath(import.meta.url), [candidate, mode], {
    env: { ...process.env, RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS: '1000' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const old = launch('seed');
  const fences = new Set();
  old.on('message', ({ fence }) => {
    fences.add(fence);
    if (fences.size === 4) old.kill('SIGKILL');
  });
  try {
    assert.deepEqual(await once(old, 'exit', { signal: AbortSignal.timeout(4000) }), [null, 'SIGKILL']);
    assert.deepEqual(fences, new Set(['preflight', 'sending', 'sending_without_proof', 'cancel_sent']));
    const rows = read(ledger);
    const database = new DatabaseSync(path.join(root, '.agent-remote', 'core.sqlite'), { readOnly: true });
    const statement = database.prepare('SELECT payload FROM tasks WHERE id = ?');
    const disk = id => JSON.parse(statement.get(id).payload);
    assert.equal(disk(rows.sending).dispatch_boundary.phase, 'submitting');
    assert.equal(disk(rows.preflight).dispatch_boundary.phase, 'submit_preflight');
    assert.equal(disk(rows.cancel_sent_without_reply).cancel_operation_id, rows.cancelInFlightOperation);
    const deadline = Math.max(...[rows.cancelled, rows.cancel_unverified, rows.cancel_sent_without_reply].map(id => disk(id).cancel_deadline_at));
    database.close();
    await delay(Math.max(0, deadline - Date.now()) + 10);
    const next = launch('recover');
    try { assert.deepEqual(await once(next, 'exit', { signal: AbortSignal.timeout(4000) }), [0, null]); }
    finally { if (next.exitCode === null && next.signalCode === null) next.kill(); }
  } finally { if (old.exitCode === null && old.signalCode === null) old.kill(); }
});
