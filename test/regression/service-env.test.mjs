import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { findBin as posixBin } from '../../lib/platform/posix.mjs';
import { findBin as windowsBin } from '../../lib/platform/windows.mjs';
import { serviceLaunch } from '../../scripts/deploy/service-env.mjs';

test('service environment contains only explicitly allowed values and local desktop session metadata', () => {
  const launch = serviceLaunch('kernel', { environment: { RA_MCP_TASKS_DIR: '/fixture/tasks', PORT: '3949' } },
    ['--tunnel'], { DISPLAY: ':0', SSH_AUTH_SOCK: '/private/agent', NODE_OPTIONS: '--inspect', OPENAI_API_KEY: 'secret' });
  assert.deepEqual(launch.argv.slice(1), ['server/kernel/index.mjs', '--tunnel']);
  assert.equal(launch.env.HOST, '127.0.0.1');
  assert.equal(launch.env.PORT, '3949');
  assert.equal(launch.env.DISPLAY, ':0');
  assert.equal(launch.env.RA_MCP_TASKS_DIR, '/fixture/tasks');
  for (const secret of ['SSH_AUTH_SOCK', 'NODE_OPTIONS', 'OPENAI_API_KEY']) assert(!Object.hasOwn(launch.env, secret));
  assert.throws(() => serviceLaunch('kernel', { environment: { NODE_OPTIONS: '--inspect' } }), /disallowed service environment/);
});

test('OpenCode serve is bound to loopback using an absolute native binary', () => {
  const launch = serviceLaunch('opencode', { executable: '/fixture/opencode', port: 4017 }, [], {});
  assert.deepEqual(launch.argv, ['/fixture/opencode', 'serve', '--hostname', '127.0.0.1', '--port', '4017']);
  assert.throws(() => serviceLaunch('opencode', { executable: 'opencode' }), /absolute executable/);
});

test('the kernel allowlist preserves an explicit Grok ACP launcher', () => {
  const launch = serviceLaunch('kernel', { environment: { RA_CURSOR_BIN: '/fixture/wrapped-grok' } }, [], {});
  assert.equal(launch.env.RA_CURSOR_BIN, '/fixture/wrapped-grok');
});

test('service environment forwards supported desktop and native tool executable overrides', () => {
  const values = Object.fromEntries(['CODE_BIN','CODEX_BIN','CURSOR_BIN','DEVIN_BIN','RA_DEVIN_BIN','RA_CURSOR_BIN',
    'RA_AGY_BIN','RA_CLAUDE_BIN','CLAUDE_BIN'].map(name => [name, '/fixture/' + name]));
  const launch = serviceLaunch('kernel', { environment: values }, [], {});
  for (const [name, file] of Object.entries(values)) assert.equal(launch.env[name], file);
  assert.throws(() => serviceLaunch('kernel', { environment: { UNKNOWN_BIN: '/fixture/no' } }, [], {}),
    /disallowed service environment name or value: UNKNOWN_BIN/);
});

test('desktop launchers refuse an invalid CODE_BIN before contacting a window', t => {
  const home = os.homedir();
  assert(path.basename(home).startsWith('.test-'));
  const plain = path.join(home, 'non-executable');
  writeFileSync(plain, 'fixture', { mode: 0o600 });
  const previous = process.env.CODE_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.CODE_BIN;
    else process.env.CODE_BIN = previous;
  });
  process.env.CODE_BIN = 'relative-editor';
  assert.throws(() => posixBin('codex'), { code: 'EINVAL', message: /CODE_BIN/ });
  assert.throws(() => windowsBin('codex'), { code: 'EINVAL', message: /CODE_BIN/ });
  process.env.CODE_BIN = plain;
  assert.throws(() => posixBin('codex'), { code: 'EACCES', message: /CODE_BIN/ });
  const script = fileURLToPath(new URL('../../scripts/start-codex.sh', import.meta.url));
  const result = spawnSync('bash', [script], { env: { ...process.env, CODE_BIN: plain }, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CODE_BIN/);
  process.env.CODE_BIN = process.execPath;
  assert.equal(posixBin('codex'), process.execPath);
});

test('POSIX desktop discovery honors its own explicit Cursor and Devin executables', t => {
  for (const [app, name] of [['cursor', 'CURSOR_BIN'], ['devin', 'DEVIN_BIN']]) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = 'relative-desktop';
    assert.throws(() => posixBin(app), { code: 'EINVAL', message: new RegExp(name) });
    process.env[name] = process.execPath;
    assert.equal(posixBin(app), process.execPath);
    delete process.env[name];
    assert.notEqual(posixBin(app), process.execPath);
  }
});
