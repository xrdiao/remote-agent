import { coreDriverCatalogArgs } from '../../server/agents/core-catalog.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createFixture } from './seeded-fixture.mjs';
import { createFixture as createRustFixture } from './rust-fixture.mjs';

const binary = process.env.RA_RUST_CORE_BIN;

test('Rust restart reconciles the fenced native send by its original IDs', { timeout: 12000 }, async () => {
  assert.ok(binary, 'RA_RUST_CORE_BIN is required');
  let child, accepted, executions = 0, observerCalls = 0, reported = false;
  let observerError, stoppedAt, boot;
  const fixture = await createFixture(async ({ data }) => {
    const { connectRustCore, connectRustStdio } = await import('../../server/core/rust-client.mjs');
    const driver = path.join(data, 'recover-driver.sock'), socket = path.join(data, 'recover-core.sock');
    const stdio = process.platform === 'win32';
    let client, listener;
    async function dispatch({ method, params }) {
      const { authority, operation_id, attempt_id, task_id, task } = params;
      const identity = { operation_id, attempt_id, task_id };
      if (method === 'driver_execute') {
        const checkpointClient = stdio ? client : await connectRustCore(socket);
        try {
          const checkpoint = { ...identity, authority: { ...authority, action: 'driver_checkpoint' },
            app: task.app, project_path: task.project, window_id: '', thread_id: 'original-thread',
            transport: 'opencode:backend', native_request_id: task_id };
          assert.deepEqual(await checkpointClient.request('driver_checkpoint', checkpoint), { recorded: true });
          await assert.rejects(checkpointClient.request('driver_checkpoint', checkpoint), { code: 'native_checkpoint_rejected' });
        } finally { if (!stdio) checkpointClient.close(); }
        assert.equal(++executions, 1);
        accepted = { ...identity, exact: true, thread_id: 'original-thread', native_request_id: task_id,
          native_message_id: 'original-native-message', native_turn_id: 'original-native-turn' };
        stoppedAt = performance.now();
        child.kill('SIGKILL');
        return;
      }
      assert.equal(method, 'driver_observe');
      assert.equal(task.thread_id, accepted.thread_id);
      assert.equal(task.native_request_id, accepted.native_request_id);
      assert.deepEqual(identity, Object.fromEntries(Object.keys(identity).map(k => [k, accepted[k]])));
      observerCalls++;
      return { ...accepted, state: reported ? 'COMPLETED' : 'ACKNOWLEDGED' };
    }
    if (!stdio) {
      listener = net.createServer(connection => {
        let frame = '';
        connection.setEncoding('utf8');
        connection.on('error', () => {});
        function read(chunk) {
          frame += chunk;
          if (!frame.includes('\n')) return;
          connection.off('data', read);
          const request = JSON.parse(frame);
          void dispatch(request).then(result => connection.end(JSON.stringify({
            id: request.id, schema_version: 1, result,
          }) + '\n')).catch(error => { observerError = error; connection.destroy(); });
        }
        connection.on('data', read);
      });
      listener.listen(driver);
      await once(listener, 'listening');
      await fs.chmod(driver, 0o600);
    }
    child = spawn(binary, [...coreDriverCatalogArgs(), '--database', path.join(data, 'core.sqlite'),
      ...(stdio ? ['--transport', 'stdio'] : ['--socket', socket, '--driver-socket', driver])],
    { stdio: stdio ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'] });
    const exited = once(child, 'exit');
    let log = '';
    child.stderr.on('data', chunk => { log += chunk; });
    async function close() {
      client?.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      if (listener) {
        await new Promise(resolve => listener.close(resolve));
        await fs.rm(driver, { force: true });
      }
    }
    try {
      if (stdio) client = await connectRustStdio(child, async frame => {
        try { return { result: await dispatch(frame) }; }
        catch (error) { observerError = error; throw error; }
      });
      const until = Date.now() + 4000;
      while (!client && Date.now() < until && child.exitCode === null && child.signalCode === null) {
        try { client = await connectRustCore(socket); }
        catch { await delay(20); }
      }
      assert.ok(client, log);
      boot = client.hello.boot_generation;
      return { request: client.request, close };
    } catch (error) {
      await close();
      throw error;
    }
  });
  try {
    const input = { app: 'opencode', project_path: fixture.project, session_policy: 'new', prompt: 'read only',
      client_request_id: 'original-request' };
    const before = boot;
    await assert.rejects(fixture.call('submit_task', input), { retry: 'query_original' });
    assert.ifError(observerError);
    assert.equal(executions, 1);
    await fixture.restart();
    const startupMs = performance.now() - stoppedAt;
    assert.notEqual(boot, before);
    const replay = await fixture.call('submit_task', input);
    assert.equal(replay.task.task_id, accepted.task_id);
    assert.equal(replay.task.state, 'UNCONFIRMED');
    assert.equal(replay.operation.operation_id, accepted.operation_id);
    const request = { operation_id: accepted.operation_id, client_request_id: 'reconcile-original' };
    const acknowledged = await fixture.call('reconcile', request);
    assert.equal(acknowledged.task.native_ref.native_message_id, accepted.native_message_id);
    assert.equal(acknowledged.subject_operation.operation_id, accepted.operation_id);
    const replayedReconcile = await fixture.call('reconcile', request);
    assert.equal(replayedReconcile.operation.operation_id, acknowledged.operation.operation_id);
    await assert.rejects(fixture.call('worker_result', { task_id: accepted.task_id, dispatch_id: 'other-attempt',
      status: 'succeeded', client_request_id: 'unrelated-worker-result' }), { code: 'dispatch_not_found' });
    const result = await fixture.call('worker_result', { task_id: accepted.task_id, dispatch_id: accepted.attempt_id,
      status: 'succeeded', client_request_id: 'original-worker-result' });
    assert.equal(result.result.dispatch_id, accepted.attempt_id);
    reported = true;
    const finished = await fixture.call('get_task', { task_id: accepted.task_id });
    assert.equal(finished.task.state, 'SUCCEEDED');
    const operation = await fixture.call('operation_status', { operation_id: accepted.operation_id });
    assert.equal(operation.operation.operation_id, accepted.operation_id);
    await fixture.restart();
    const restored = await fixture.call('operation_status', { action: 'submit_task', client_request_id: input.client_request_id });
    assert.equal(restored.operation.operation_id, accepted.operation_id);
    assert.equal(restored.current_task.task_id, accepted.task_id);
    assert.equal(restored.current_task.native_ref.native_message_id, accepted.native_message_id);
    assert.equal(restored.current_task.state, 'SUCCEEDED');
    assert.equal(executions, 1);
    assert.ifError(observerError);
    console.log(JSON.stringify({ startup_ms: startupMs, executions, observer_calls: observerCalls }));
  } finally {
    await fixture.close();
  }
});

test('Rust only settles an interrupted approval from its original native command evidence', { timeout: 12000 }, async () => {
  assert.ok(binary, 'RA_RUST_CORE_BIN is required');
  const command = { requestId: 27, turnId: 'original-turn', itemId: 'original-command' };
  const pending = { id: 'original-approval', kind: 'permission', native: { requestId: 27, turnId: command.turnId } };
  const address = { thread_id: 'original-thread', native_message_id: 'original-message', native_turn_id: command.turnId };
  let child, approvalId, sends = 0, replies = 0, observation;
  let finished = false;
  const fixture = await createFixture(async ({ data }) => {
    const { connectRustStdio } = await import('../../server/core/rust-client.mjs');
    child = spawn(binary, [...coreDriverCatalogArgs(), '--database', path.join(data, 'core.sqlite'), '--transport', 'stdio'],
      { stdio: ['pipe', 'pipe', 'inherit'] });
    const exited = once(child, 'exit');
    const client = await connectRustStdio(child, async ({ method, params }) => {
      const { authority, operation_id, attempt_id, task_id, task, approval } = params;
      const identity = { operation_id, attempt_id, task_id };
      if (method === 'driver_execute' && params.action === 'submit_task') {
        sends++;
        return { result: { ...identity, ...address, state: 'WAITING', pending, window_id: '',
          app: task.app, project_path: task.project, native_request_id: task_id } };
      }
      if (method === 'driver_execute' && params.action === 'approve_task') {
        const bound = { request_id: pending.id, decision: 'reject', command };
        const checkpoint = { ...identity, authority: { ...authority, action: 'driver_checkpoint' }, approval: bound };
        await assert.rejects(client.request('driver_checkpoint', {
          ...checkpoint, approval: { ...bound, command: { ...command, requestId: 28 } },
        }), { code: 'native_checkpoint_rejected' });
        assert.deepEqual(await client.request('driver_checkpoint', checkpoint), { recorded: true });
        approvalId = operation_id;
        replies++;
        finished = true;
        child.kill('SIGKILL');
        return {};
      }
      assert.equal(method, 'driver_observe');
      if (approval) {
        assert.equal(operation_id, approvalId);
        assert.deepEqual(approval.command, command);
        return { result: { ...identity, ...address, ...observation } };
      }
      return { result: { ...identity, ...address, exact: true, native_request_id: task_id,
        ...(finished ? { state: 'CANCELLED' } : { state: 'WAITING', pending }) } };
    });
    return {
      request: client.request,
      async close() {
        client.close();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      },
    };
  });
  try {
    const submitted = await fixture.call('submit_task', { app: 'opencode', project_path: fixture.project,
      prompt: 'read only', session_policy: 'new', client_request_id: 'original-task' });
    assert.equal(submitted.task.state, 'WAITING_INTERACTION');
    const task_id = submitted.task.task_id;
    const args = { task_id, native_request_id: pending.id, kind: pending.kind,
      decision: 'reject', client_request_id: 'reject-once' };
    await assert.rejects(fixture.call('approve_task', args), { retry: 'query_original' });
    assert.ok(approvalId);
    await fixture.restart();
    const terminal = await fixture.call('get_task', { task_id });
    assert.equal(terminal.task.state, 'CANCELLED');
    const replay = await fixture.call('approve_task', args);
    assert.equal(replay.operation.operation_id, approvalId);
    assert.equal(replay.operation.state, 'UNCONFIRMED');

    const proof = { itemId: command.itemId, turnId: command.turnId, outcome: 'declined', status: 'declined' };
    const status = () => fixture.call('operation_status', { operation_id: approvalId });
    for (const mismatch of [
      {},
      { native_message_id: 'other-message', command_approval: proof },
      { command_approval: { ...proof, itemId: 'other-command' } },
      { command_approval: { ...proof, turnId: 'other-turn' } },
      { command_approval: { ...proof, status: 'completed', outcome: 'executed' } },
    ]) {
      observation = mismatch;
      assert.equal((await status()).operation.state, 'UNCONFIRMED');
    }
    observation = { command_approval: proof };
    const observed = await status();
    assert.equal(observed.operation.operation_id, approvalId);
    assert.equal(observed.operation.state, 'ACCEPTED');
    assert.equal(observed.operation.legacy.original_receipt.state, 'UNKNOWN');
    assert.deepEqual(observed.operation.legacy.observed_receipt, proof);
    assert.equal(observed.operation.result.approval_response.request_id, pending.id);
    assert.equal(observed.current_task.state, 'CANCELLED');
    assert.equal((await fixture.call('approve_task', args)).operation.state, 'ACCEPTED');
    await assert.rejects(fixture.call('approve_task', { ...args, client_request_id: 'reject-twice' }),
      { code: 'native_approval_not_current' });
    assert.deepEqual({ sends, replies }, { sends: 1, replies: 1 });
  } finally {
    await fixture.close();
  }
});


test('restart reclaims untouched preflight under its original receipt and refuses the abandoned attempt', { timeout: 12000 }, async () => {
  const entered = Promise.withResolvers();
  const restartReady = Promise.withResolvers();
  const completed = Promise.withResolvers();
  let fixture, prior, executions = 0, failure;
  const address = { thread_id: 'recovered-thread', window_id: '', transport: 'opencode:api' };
  const fence = (attempt, task, extra) => fixture.call('driver_checkpoint', {
    operation_id: attempt.operation_id, task_id: attempt.task_id, attempt_id: attempt.attempt_id,
    app: task.app, project_path: task.project, native_request_id: attempt.task_id, ...extra,
  });
  fixture = await createRustFixture({ phaseFences: true, async driverRequest({ method, params }) {
    if (method !== 'driver_execute') return {};
    const { operation_id, task_id, attempt_id, task } = params;
    const attempt = { operation_id, task_id, attempt_id };
    if (!prior) {
      prior = attempt;
      entered.resolve();
      return new Promise(() => {});
    }
    await restartReady.promise;
    try {
      assert.equal(operation_id, prior.operation_id);
      assert.equal(task_id, prior.task_id);
      assert.notEqual(attempt_id, prior.attempt_id);
      assert.equal(task.dispatch_boundary.phase, 'submit_preflight');
      await assert.rejects(fence(prior, task, { phase: 'creating' }), { code: 'native_checkpoint_rejected' });
      assert.deepEqual(await fence(attempt, task, { phase: 'creating' }), { recorded: true });
      assert.deepEqual(await fence(attempt, task, address), { recorded: true });
      executions++;
      const report = await fixture.call('worker_result', { task_id, dispatch_id: attempt_id, status: 'succeeded',
        client_request_id: 'recovered-preflight-result' });
      assert.equal(report.result.dispatch_id, attempt_id);
      return { ...attempt, ...address, state: 'COMPLETED', app: task.app, project_path: task.project,
        native_request_id: task_id, native_message_id: 'recovered-message', native_turn_id: 'recovered-turn' };
    } catch (error) {
      failure = error;
      throw error;
    } finally { completed.resolve(); }
  } });
  try {
    const input = { app: 'opencode', project_path: fixture.project, prompt: 'recover untouched preflight',
      client_request_id: 'recover-untouched-preflight' };
    const first = fixture.call('submit_task', input).catch(error => error);
    await entered.promise;
    await fixture.restart();
    restartReady.resolve();
    await first;
    await completed.promise;
    assert.ifError(failure);
    let receipt;
    for (let index = 0; index < 80; index++) {
      receipt = await fixture.call('operation_status', { action: 'submit_task', client_request_id: input.client_request_id });
      if (receipt.current_task?.state === 'SUCCEEDED') break;
      await delay(25);
    }
    assert.equal(receipt.operation.operation_id, prior.operation_id);
    assert.equal(receipt.current_task.task_id, prior.task_id);
    assert.equal(receipt.current_task.state, 'SUCCEEDED');
    assert.equal(receipt.current_task.native_ref.native_message_id, 'recovered-message');
    const replayed = await fixture.call('submit_task', input);
    assert.equal(replayed.operation.operation_id, prior.operation_id);
    assert.equal(replayed.task.task_id, prior.task_id);
    assert.equal(executions, 1);
  } finally {
    restartReady.resolve();
    await fixture.close();
  }
});


test('a lost receipt after fencing native creation stays unconfirmed without dispatching again', { timeout: 12000 }, async () => {
  const fenced = Promise.withResolvers();
  let fixture, executions = 0;
  fixture = await createRustFixture({ phaseFences: true, transport: 'stdio', async driverRequest({ method, params }) {
    if (method !== 'driver_execute') return {};
    executions++;
    const { operation_id, task_id, attempt_id, task } = params;
    try {
      await fixture.call('driver_checkpoint', {
        operation_id, task_id, attempt_id, app: task.app, project_path: task.project,
        native_request_id: task_id, phase: 'creating',
      });
      fenced.resolve({ operation_id, task_id });
    } catch (error) {
      fenced.reject(error);
      throw error;
    }
    return new Promise(() => {});
  } });
  try {
    const input = { app: 'opencode', project_path: fixture.project, prompt: 'lost native creation receipt',
      client_request_id: 'lost-native-creation-receipt' };
    const first = fixture.call('submit_task', input).catch(error => error);
    const original = await fenced.promise;
    await fixture.restart();
    await first;
    const receipt = await fixture.call('operation_status', { action: 'submit_task', client_request_id: input.client_request_id });
    assert.equal(receipt.operation.operation_id, original.operation_id);
    assert.equal(receipt.current_task.task_id, original.task_id);
    assert.equal(receipt.current_task.state, 'UNCONFIRMED');
    const replayed = await fixture.call('submit_task', input);
    assert.equal(replayed.operation.operation_id, original.operation_id);
    assert.equal(replayed.task.task_id, original.task_id);
    assert.equal(replayed.task.state, 'UNCONFIRMED');
    await delay(300);
    assert.equal(executions, 1);
    assert.equal((await fixture.call('capacity_snapshot', { app: 'opencode' })).capacity[0].inUse, 0);
  } finally { await fixture.close(); }
});


test('an unverified cancellation expires after restart and the original key never sends a second interrupt', { timeout: 12000 }, async () => {
  let interrupts = 0, nativeTerminal = false;
  const fixture = await createRustFixture({ cancelConfirmationMs: 650, driverRequest({ method, params }) {
    const { operation_id, attempt_id, task_id, task } = params;
    const reference = { operation_id, attempt_id, task_id, exact: true, thread_id: 'cancel-deadline-thread',
      window_id: '', transport: 'opencode:api', app: task.app, project_path: task.project,
      native_request_id: task_id, native_message_id: 'cancel-deadline-message', native_turn_id: 'cancel-deadline-turn' };
    if (params.action === 'cancel_task') {
      interrupts++;
      return { ...reference, acknowledged: true };
    }
    if (method === 'driver_observe' && nativeTerminal)
      return { ...reference, state: 'CANCELLED' };
    return { ...reference, state: 'RUNNING' };
  } });
  try {
    const active = await fixture.call('submit_task', { app: 'opencode', project_path: fixture.project,
      prompt: 'cancel deadline', client_request_id: 'cancel-deadline-submit' });
    const task_id = active.task.task_id;
    const request = { task_id, client_request_id: 'cancel-deadline-replay' };
    const before = await fixture.call('cancel_task', request);
    assert.equal(before.operation.state, 'ACCEPTED');
    assert.equal(before.task.state, 'ACTIVE');
    await fixture.restart();
    let after;
    for (let index = 0; index < 100; index++) {
      after = (await fixture.call('get_task', { task_id, observe: false })).task;
      if (after.state === 'UNCONFIRMED') break;
      await delay(25);
    }
    assert.equal(after.state, 'UNCONFIRMED');
    const raw = (await fixture.call('get_task', { task_id, mcp_v3: true, observe: false })).task;
    assert.equal(raw.note, 'native_cancel_confirmation_timeout');
    assert.equal(raw.cancel_operation_id, before.operation.operation_id);
    const replay = await fixture.call('cancel_task', request);
    assert.equal(replay.operation.operation_id, before.operation.operation_id);
    assert.equal(replay.task.state, 'UNCONFIRMED');
    assert.equal(interrupts, 1);
    assert.equal(raw.error, 'stop_unknown');
    assert.equal((await fixture.call('capacity_snapshot', { app: 'opencode' })).capacity[0].inUse, 1);
    nativeTerminal = true;
    assert.equal((await fixture.call('get_task', { task_id })).task.state, 'CANCELLED');
    assert.equal((await fixture.call('capacity_snapshot', { app: 'opencode' })).capacity[0].inUse, 0);
    assert.equal(interrupts, 1);
  } finally { await fixture.close(); }
});

test('the bound Codex pre-send refusal remains failed without a native message', async () => {
  let fixture, executions = 0;
  fixture = await createRustFixture({ phaseFences: true, transport: 'stdio', async driverRequest({ method, params }) {
    if (method !== 'driver_execute') return {};
    executions++;
    const { operation_id, task_id, attempt_id, task } = params;
    const address = { operation_id, task_id, attempt_id, app: task.app, project_path: task.project,
      native_request_id: task_id, window_id: 'backend', thread_id: 'codex-fenced-thread', transport: 'codex:app-server' };
    await fixture.call('driver_checkpoint', address);
    return { ...address, state: 'FAILED', rejected_before_send: true, error: 'native_turn_changed' };
  } });
  try {
    const request = { app: 'codex', project_path: fixture.project, prompt: 'No active turn', client_request_id: 'known-codex-refusal' };
    const first = await fixture.call('submit_task', request);
    assert.equal(first.task.state, 'FAILED');
    const raw = (await fixture.call('get_task', { task_id: first.task.task_id, mcp_v3: true, observe: false })).task;
    assert.equal(raw.error, 'native_turn_changed');
    assert.equal(raw.thread_id, 'codex-fenced-thread');
    const replay = await fixture.call('submit_task', request);
    assert.equal(replay.task.task_id, first.task.task_id);
    assert.equal(replay.task.state, 'FAILED');
    assert.equal(executions, 1);
  } finally { await fixture.close(); }
});
