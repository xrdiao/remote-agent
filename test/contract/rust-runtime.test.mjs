import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

for (const transport of ['socket', 'stdio']) test('Rust bootstrap validates the build and restarts through ' + transport, {
  skip: process.platform !== 'linux', timeout: 15000,
}, async t => {
  const binary = process.env.RA_RUST_CORE_BIN;
  assert.ok(binary, 'RA_RUST_CORE_BIN is required');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-core-provenance-'));
  const data = path.join(root, '.agent-remote');
  for (const key of ['HOME', 'USERPROFILE', 'RA_MCP_TEST_ROOT']) process.env[key] = root;
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { startRustExecutionCore } = await import('../../server/core/rust-runtime.mjs');
  const stale = path.join(root, 'old-core');
  await fs.writeFile(stale, '#!/bin/sh\nprintf "%040d\\n" 0\n', { mode: 0o700 });
  await assert.rejects(startRustExecutionCore(data, { binary: stale, transport, authorizeDispatch: () => false }),
    { code: 'rust_core_build_commit_mismatch' });
  await assert.rejects(fs.stat(data), { code: 'ENOENT' });

  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(execFileSync(binary, ['--build-commit'], { encoding: 'utf8' }).trim(), commit);
  const runtime = await startRustExecutionCore(data, { binary, transport, authorizeDispatch: () => false });
  t.after(() => runtime.close());
  const hello = await runtime.request('hello');
  assert.equal(hello.build_commit, commit);
  assert.deepEqual(hello.sqlite, { journal_mode: 'wal', synchronous: 2, busy_timeout: 1000 });
  const children = execFileSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).trim().split('\n');
  const ownExe = await fs.realpath(binary);
  const ownedCore = [];
  for (const child of children) {
    if (await fs.readlink('/proc/' + child + '/exe').catch(() => null) === ownExe) ownedCore.push(Number(child));
  }
  assert.equal(ownedCore.length, 1);
  process.kill(ownedCore[0], 'SIGKILL');
  let recovered;
  for (let attempt = 0; attempt < 80; attempt++) {
    recovered = await runtime.request('hello').catch(() => null);
    if (recovered && recovered.boot_generation !== hello.boot_generation) break;
    await delay(35);
  }
  assert.notEqual(recovered?.boot_generation, hello.boot_generation);
  assert.equal(recovered?.build_commit, commit);
  await runtime.close();

  // The second startup must be able to validate an already-migrated WAL
  // database through the Node read-only inspection before starting Rust.
  const restarted = await startRustExecutionCore(data, { binary, transport, authorizeDispatch: () => false });
  try { assert.equal((await restarted.request('hello')).build_commit, commit); }
  finally { await restarted.close(); }
});

test('a locked SQLite writer does not stall hello or the WAL reader', { skip: process.platform !== 'linux', timeout: 8000 }, async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const binary = process.env.RA_RUST_CORE_BIN;
  assert.ok(binary);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-core-reader-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { startRustExecutionCore } = await import('../../server/core/rust-runtime.mjs');
  const runtime = await startRustExecutionCore(root, { binary, authorizeDispatch: () => false });
  t.after(() => runtime.close());
  const lock = new DatabaseSync(path.join(root, 'core.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    let committed = false;
    const writing = runtime.request('host_journal_binding', {
      id: 'a'.repeat(64), record: { id: 'original', fingerprint: 'fixture' },
    }).then(value => { committed = true; return value; }, error => error);
    await delay(120);
    assert.equal(committed, false);
    const authority = { principal_id: 'contract', device_id: 'isolated', computer_id: 'isolated',
      authorization_ref: 'contract', action: 'list_tasks' };
    const list = await Promise.race([
      runtime.request('list_tasks', { authority, limit: 1 }),
      delay(500).then(() => { throw Error('WAL reader waited behind a write transaction'); }),
    ]);
    assert.equal(list.matched, 0);
    assert.ok((await runtime.request('hello')).boot_generation);
    lock.exec('ROLLBACK');
    assert.deepEqual(await writing, { id: "original", fingerprint: "fixture" });
  } finally {
    lock.close();
    await runtime.close();
  }
});
