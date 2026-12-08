import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createFixture } from './js-fixture.mjs';

const binary = process.env.RA_RUST_CORE_BIN;

test('Rust restart reconciles the fenced native send by its original IDs', { timeout: 12000 }, async () => {
  assert.ok(binary, 'RA_RUST_CORE_BIN is required');
  let child, accepted, executions = 0, observerCalls = 0;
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
      return { ...accepted, state: observerCalls === 1 ? 'ACKNOWLEDGED' : 'COMPLETED' };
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
    child = spawn(binary, ['--database', path.join(data, 'core.sqlite'),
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
    const finished = await fixture.call('get_task', { task_id: accepted.task_id });
    assert.equal(finished.task.state, 'SUCCEEDED');
    const operation = await fixture.call('operation_status', { operation_id: accepted.operation_id });
    assert.equal(operation.operation.operation_id, accepted.operation_id);
    await fixture.restart({ useJs: true });
    const rollback = await fixture.call('operation_status', { action: 'submit_task', client_request_id: input.client_request_id });
    assert.equal(rollback.operation.operation_id, accepted.operation_id);
    assert.equal(rollback.current_task.task_id, accepted.task_id);
    assert.equal(rollback.current_task.native_ref.native_message_id, accepted.native_message_id);
    assert.equal(rollback.current_task.state, 'SUCCEEDED');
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
    child = spawn(binary, ['--database', path.join(data, 'core.sqlite'), '--transport', 'stdio'],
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
