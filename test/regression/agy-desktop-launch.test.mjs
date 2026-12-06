import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { agyDesktopExecutable } from '../../server/drivers/agy/desktop/launcher.mjs';
import { connectDesktopOwner, startDesktopOwner } from '../../server/drivers/agy/desktop/owner.mjs';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
test('desktop protected and ordinary entrypoints both retain the pipe across controller detach', async () => {
  // AF_UNIX paths include the candidate worktree and the isolated HOME.
  const dir = await fs.mkdtemp(path.join(home, 'ad-'));
  const cli = path.join(dir, 'agy'), file = path.join(dir, 'antigravity');
  const platformFixture = fileURLToPath(new URL('./fixtures/agy-desktop-pipe.mjs', import.meta.url));
  await fs.writeFile(cli, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await fs.writeFile(file, '#!/bin/sh\nexec "$AGY_FIXTURE_NODE" "$AGY_FIXTURE_FILE" "$@"\n', { mode: 0o700 });
  for (const protectedMode of [false, true]) {
    const env = { PATH: dir, AGY_FIXTURE_NODE: process.execPath, AGY_FIXTURE_FILE: platformFixture,
      AGY_DESKTOP_FIXTURE_ENV: 'preserved', ...(protectedMode && { RA_AGY_BIN: cli, RA_AGY_DESKTOP_BIN: file }) };
    const executable = await agyDesktopExecutable({ home, env });
    assert.deepEqual(executable, { file, protected: protectedMode });
    const socket = path.join(dir, protectedMode ? 'wrapped.sock' : 'plain.sock');
    const { pipe, info } = await startDesktopOwner(socket, executable, { env, isRunning: async () => false });
    try {
      const first = await connectDesktopOwner(socket, executable);
      await assert.rejects(connectDesktopOwner(socket, executable), { code: 'agy_desktop_writer_claimed' });
      const disconnected = once(first, 'disconnect');
      first.close();
      await disconnected;
      let second;
      for (let i = 0; !second && i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
        second = await connectDesktopOwner(socket, executable).catch(error => {
          if (error.code !== 'agy_desktop_writer_claimed') throw error;
        });
      }
      assert(second);
      assert.equal(second.info.generation, info.generation);
      assert.deepEqual(await second.request('Target.getTargets'), { targetInfos: [] });
      second.close();
    } finally {
      pipe.child.kill();
    }
  }
});

test('desktop launch override rejects private programs and fails without a PATH fallback', async () => {
  const dir = await fs.mkdtemp(path.join(home, 'desktop-invalid-'));
  const privateDir = path.join(dir, '.local', 'opt', 'antigravity');
  await fs.mkdir(privateDir, { recursive: true });
  const privateFile = path.join(privateDir, 'antigravity');
  await fs.writeFile(privateFile, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await assert.rejects(agyDesktopExecutable({ home: dir, env: { RA_AGY_DESKTOP_BIN: privateFile } }),
    { code: 'agy_desktop_wrapper_bypass_refused' });
  await assert.rejects(agyDesktopExecutable({ home, env: { RA_AGY_DESKTOP_BIN: 'antigravity' } }),
    { code: 'agy_desktop_wrapper_path_invalid' });
  await assert.rejects(agyDesktopExecutable({ home: dir, env: { PATH: privateDir, RA_AGY_DESKTOP_BIN: path.join(dir,'missing') } }),
    { code: 'agy_desktop_wrapper_unavailable' });
});
