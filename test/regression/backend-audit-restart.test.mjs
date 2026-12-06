import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const fixture = fileURLToPath(new URL('./fixtures/backend-audit-restart.mjs', import.meta.url));
assert.equal(os.homedir(), process.env.RA_MCP_TEST_ROOT);
for (const kind of ['fusion', 'task']) {
  test(kind + ' recovers the original journal in a new process after SIGKILL', { timeout: 12000 }, async () => {
    const home = fs.mkdtempSync(path.join(os.homedir(), '.test-restart-'));
    const spawn = stage => fork(fixture, [kind, stage], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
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
}
