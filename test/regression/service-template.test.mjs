import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { renderService } from '../../scripts/deploy/render-service.mjs';

const cli = fileURLToPath(new URL('../../scripts/deploy/render-service.mjs', import.meta.url));
const root = mkdtempSync(path.join(os.homedir(), 'service-template-'));
const worktree = path.join(root, 'another user %n $HOME', 'worktree');
const config = path.join(root, 'relay "config".json');
const launcher = path.join(root, 'service-env.mjs');
assert(path.basename(os.homedir()).startsWith('.test-'));
mkdirSync(worktree, { recursive: true });
writeFileSync(config, '{}');
writeFileSync(launcher, '');

test('the same relay template renders independent absolute paths and retains literal path characters', () => {
  const before = { worktree, node: process.execPath, launcher, config, tunnel: true };
  const relay = renderService('relay', before);
  const replacement = renderService('relay', { ...before, worktree: root, tunnel: false });
  assert(relay.includes('WorkingDirectory=' + worktree.replace('%n','%%n') + '\n'));
  assert(relay.includes('ExecStart=:/usr/bin/env -i '));
  assert(relay.includes(` ${JSON.stringify(process.execPath)} ${JSON.stringify(launcher)} relay ${JSON.stringify(config)} --tunnel\n`));
  assert(replacement.includes('WorkingDirectory=' + root + '\n'));
  assert(!replacement.includes('--tunnel'));
  const template = readFileSync(new URL('../../scripts/deploy/systemd/remote-agent.service', import.meta.url), 'utf8');
  assert.doesNotMatch(template, /adxr_ws|\.nvm\/versions/);
  assert.doesNotMatch(relay, /@WORKTREE@/);
});

test('renderer refuses malformed options before emitting a unit', () => {
  for (const values of [
    { worktree: 'relative', config },
    { worktree: worktree + '\nExecStart=/bin/false', config },
    { worktree: worktree + '\\', config },
    { worktree, config, node: 'node' },
    { worktree, config, tunnel: 'yes' },
  ]) assert.throws(() => renderService('relay', values));
  assert.throws(() => renderService('opencode', { config, node: process.execPath, tunnel: true }));
});

test('generated relay and OpenCode unit files pass offline systemd verification if installed', t => {
  const systemd = spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' });
  if (systemd.error?.code === 'ENOENT') return t.skip('systemd-analyze is unavailable on this host');
  assert.equal(systemd.status, 0, systemd.stderr);
  const units = [];
  for (const kind of ['relay','opencode']) {
    const input = path.join(root, kind + '.json');
    writeFileSync(input, JSON.stringify({ ...(kind === 'relay' && { worktree, tunnel: true }), launcher, config }));
    const result = spawnSync(process.execPath, [cli, kind, input], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const output = path.join(root, 'test-' + kind + '.service');
    writeFileSync(output, result.stdout);
    units.push(output);
  }
  const verified = spawnSync('systemd-analyze', ['verify', '--man=no', ...units], { encoding: 'utf8' });
  assert.equal(verified.status, 0, verified.stderr);
  assert.doesNotMatch(verified.stderr, /test-(?:relay|opencode)\.service|WorkingDirectory|ExecStart/);
});
