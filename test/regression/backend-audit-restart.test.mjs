import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createFixture } from '../contract/rust-fixture.mjs';

const fixture = fileURLToPath(new URL('./fixtures/backend-audit-restart.mjs', import.meta.url));
assert.equal(os.homedir(), process.env.RA_MCP_TEST_ROOT);
test('Fusion recovers the original journal in a new process after SIGKILL', { timeout: 12000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.homedir(), '.test-restart-'));
  const spawn = stage => fork(fixture, [stage], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, RA_MCP_TEST_ROOT: home } });
  const children = [];
  try {
    const old = spawn('seed');
    children.push(old);
    const exited = once(old, 'exit', { signal: AbortSignal.timeout(4500) });
    old.once('message', message => { if (message.durable) old.kill('SIGKILL'); });
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    const restored = spawn('restore');
    children.push(restored);
    assert.deepEqual(await once(restored, 'exit', { signal: AbortSignal.timeout(4500) }), [0, null]);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Rust recovers only the authorized original dispatch after SIGKILL', { timeout: 12000 }, async () => {
  const gates = new Map(['before', 'after', 'nointent'].map(name => [name, Promise.withResolvers()]));
  const attempts = new Map(), nativeWrites = [];
  const firstRecoveryRead = Promise.withResolvers(), releaseRecovery = Promise.withResolvers();
  const calls = [];
  let recovering = false, fixture;
  fixture = await createFixture({ transport: 'stdio', capacity: 3, phaseFences: true,
    async driverRequest({ method, params }) {
      const { task, operation_id, task_id, attempt_id, authority } = params;
      const identity = { operation_id, task_id, attempt_id };
      const name = task.prompt;
      if (method === 'driver_observe') {
        if (name === 'after') {
          firstRecoveryRead.resolve();
          await releaseRecovery.promise;
        }
        return { ...identity, exact: false };
      }
      assert.equal(method, 'driver_execute');
      assert.equal(params.action, 'submit_task');
      const thread_id = 'ses_audit_' + name;
      const binding = { ...identity, thread_id, app: task.app, project_path: task.project,
        window_id: 'opencode', transport: 'opencode:api', native_request_id: task_id };
      assert.equal(task.thread_id, thread_id, 'must reuse the original native session');
      assert.equal(authority.principal_id, 'audit-client');
      if (!recovering) {
        attempts.set(name, identity);
        if (name === 'after') {
          assert.deepEqual(await fixture.call('driver_checkpoint', binding, 'audit-client'), { recorded: true });
          nativeWrites.push(task_id);
        }
        gates.get(name).resolve();
        return new Promise(() => {});
      }
      assert.equal(name, 'before', 'only durable untouched preflight can resume');
      assert.equal(authority.authorization_ref, 'mcp-oauth');
      const previous = attempts.get(name);
      assert.equal(operation_id, previous.operation_id);
      assert.equal(task_id, previous.task_id);
      assert.notEqual(attempt_id, previous.attempt_id);
      assert.deepEqual(await fixture.call('driver_checkpoint', binding, 'audit-client'), { recorded: true });
      nativeWrites.push(task_id);
      return { ...binding, state: 'ACKNOWLEDGED', native_message_id: task_id };
    },
  });
  const state = async name => (await fixture.call('get_task',
    { task_id: attempts.get(name).task_id, mcp_v3: true, observe: false }, 'audit-client')).task;
  try {
    for (const [name, fence] of gates) {
      const auth = name === 'nointent' ? 'paired-hub-peer' : 'mcp-oauth';
      calls.push(fixture.call('submit_task', { app: 'opencode', project_path: fixture.project, prompt: name,
        client_request_id: 'audit-' + name, native_ref: { app: 'opencode', project_path: fixture.project,
          window_id: 'opencode', thread_id: 'ses_audit_' + name, transport: 'opencode:api' },
        session_policy: 'reuse' }, 'audit-client', auth).catch(error => error));
      await fence.promise;
    }
    const db = new DatabaseSync(path.join(fixture.data, 'core.sqlite'), { readOnly: true });
    try {
      const get = db.prepare('SELECT payload FROM tasks WHERE id=?');
      for (const [name, { task_id }] of attempts) {
        const row = JSON.parse(get.get(task_id).payload);
        assert.equal(row.state, 'SUBMITTING');
        assert.equal(row.dispatch_boundary.phase, name === 'after' ? 'submitting' : 'submit_preflight');
        assert.equal(row.native_creation, undefined);
        assert(!row.native_message_id);
      }
    } finally { db.close(); }
    assert.deepEqual(nativeWrites, [attempts.get('after').task_id]);
    recovering = true;
    await fixture.restart({ requireSignal: true });
    await Promise.all(calls);
    await firstRecoveryRead.promise;
    assert.equal((await state('before')).state, 'QUEUED');
    assert.equal((await state('after')).state, 'UNKNOWN');
    assert.equal((await state('nointent')).state, 'UNKNOWN');
    releaseRecovery.resolve();
    let resumed;
    for (let i = 0; i < 80; i++) {
      resumed = await state('before');
      if (resumed.state === 'ACKNOWLEDGED') break;
      await delay(25);
    }
    assert.equal(resumed.state, 'ACKNOWLEDGED');
    assert.equal(resumed.thread_id, 'ses_audit_before');
    const receipt = await fixture.call('operation_status', { action: 'submit_task', client_request_id: 'audit-before' }, 'audit-client');
    assert.equal(receipt.operation.operation_id, attempts.get('before').operation_id);
    assert.equal(receipt.current_task.task_id, attempts.get('before').task_id);
    assert.deepEqual(nativeWrites, [attempts.get('after').task_id, attempts.get('before').task_id]);
  } finally {
    releaseRecovery.resolve();
    await fixture.close();
  }
});
