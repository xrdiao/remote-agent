import assert from 'node:assert/strict';
import test from 'node:test';
import { serviceLaunch } from '../../scripts/deploy/service-env.mjs';

test('service environment contains only explicitly allowed values and local desktop session metadata', () => {
  const launch = serviceLaunch('relay', { environment: { RA_MCP_TASKS_DIR: '/fixture/tasks', PORT: '3949' } },
    ['--tunnel'], { DISPLAY: ':0', SSH_AUTH_SOCK: '/private/agent', NODE_OPTIONS: '--inspect', OPENAI_API_KEY: 'secret' });
  assert.deepEqual(launch.argv.slice(1), ['server/index.mjs', '--tunnel']);
  assert.equal(launch.env.HOST, '127.0.0.1');
  assert.equal(launch.env.PORT, '3949');
  assert.equal(launch.env.DISPLAY, ':0');
  assert.equal(launch.env.RA_MCP_TASKS_DIR, '/fixture/tasks');
  for (const secret of ['SSH_AUTH_SOCK', 'NODE_OPTIONS', 'OPENAI_API_KEY']) assert(!Object.hasOwn(launch.env, secret));
  assert.throws(() => serviceLaunch('relay', { environment: { NODE_OPTIONS: '--inspect' } }), /disallowed service environment/);
});

test('OpenCode serve is bound to loopback using an absolute native binary', () => {
  const launch = serviceLaunch('opencode', { executable: '/fixture/opencode', port: 4017 }, [], {});
  assert.deepEqual(launch.argv, ['/fixture/opencode', 'serve', '--hostname', '127.0.0.1', '--port', '4017']);
  assert.throws(() => serviceLaunch('opencode', { executable: 'opencode' }), /absolute executable/);
});

test('the relay allowlist preserves an explicit Grok ACP launcher', () => {
  const launch = serviceLaunch('relay', { environment: { RA_CURSOR_BIN: '/fixture/wrapped-grok' } }, [], {});
  assert.equal(launch.env.RA_CURSOR_BIN, '/fixture/wrapped-grok');
});
