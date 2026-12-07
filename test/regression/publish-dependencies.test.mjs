import assert from 'node:assert/strict';
import test from 'node:test';
import { dependencyInstallCommand, requireGitHubPublishAuth } from '../../lib/publish-dependencies.mjs';

test('a missing GitHub CLI fails before a login check and explains the address registry impact', () => {
  const argsSeen = [];
  const execute = (_file, args) => { argsSeen.push(args); return { status: null }; };
  assert.throws(() => requireGitHubPublishAuth({ execute }), /缺少可用的 GitHub CLI.*url\.json/);
  assert.deepEqual(argsSeen, [['--version']]);
});

test('GitHub authentication checks use the registry credential environment', () => {
  const env = { GH_TOKEN: 'fixture-token' };
  const execute = (_file, args, options) => {
    assert.equal(options.env, env);
    assert.equal(options.stdio, 'ignore');
    return { status: args[0] === 'auth' && args[2] !== '--hostname' ? 1 : 0 };
  };
  assert.doesNotThrow(() => requireGitHubPublishAuth({ env, execute }));
  assert.throws(() => requireGitHubPublishAuth({
    execute: (_file, args) => ({ status: args[0] === 'auth' ? 1 : 0 }),
  }), /登录检查失败.*url\.json/);
});

test('dependency warnings have OS-specific package installation commands', () => {
  assert.match(dependencyInstallCommand('gh', 'linux'), /apt install gh/);
  assert.equal(dependencyInstallCommand('cloudflared', 'darwin'), 'brew install cloudflared');
  assert.match(dependencyInstallCommand('gh', 'win32'), /winget.*GitHub\.cli/);
  assert.match(dependencyInstallCommand('cloudflared', 'win32'), /winget.*Cloudflare\.cloudflared/);
});
