import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readActiveTasks, switchRelease } from '../../scripts/deploy/deploy.mjs';
import { sourceFingerprint } from '../../scripts/source-fingerprint.mjs';

async function fixture({ mode = 'patch' } = {}) {
  const root = fs.mkdtempSync(path.join(process.env.RA_MCP_TEST_ROOT, 'deploy-'));
  const worktree = path.join(root, 'worktree');
  for (const dir of ['worktree/app', 'worktree/scripts', 'log', '.agent-remote/tasks'])
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'buffer' });
  const set = (file, content) => fs.writeFileSync(path.join(worktree, file), content);
  const commit = message => {
    git('add', '-A');
    git('-c', 'user.name=Deployment Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD').toString().trim();
  };
  git('init', '-q', '-b', 'fixture');
  set('app/fixture.txt', 'old\n');
  set('scripts/check.mjs', '');
  const fromCommit = commit('old');
  const old = (await sourceFingerprint(worktree)).diffSha256;
  set('app/fixture.txt', 'new\n');
  const toCommit = commit('new');
  const target = (await sourceFingerprint(worktree)).diffSha256;
  const patch = (file, from, to) => {
    const bytes = git('diff', '--binary', from, to);
    const full = path.join(root, file);
    fs.writeFileSync(full, bytes);
    return { file: full, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const forward = patch('forward', fromCommit, toCommit), rollback = patch('rollback', toCommit, fromCommit);
  git('branch', 'candidate', toCommit);
  git('switch', '--quiet', '-C', 'fixture', fromCommit);
  const config = { mode, worktree, service: 'fixture.service', port: 1234, fromCommit, toCommit,
    fromFingerprint: old, toFingerprint: target, fromVersion: 'v1', toVersion: 'v2',
    confirmSeconds: 1, startupSeconds: 3, stableSeconds: 1, forward, rollback };
  const state = { pid: 200, boot: '1'.padStart(32, '0'), restarts: '0', active: true, transient: false, worktree };
  const calls = [];
  const dir = path.join(root, 'log');
  const platform = { home: root, show: () => ({ ...state }), versionAt: (_port, version) => version ===
    (fs.readFileSync(path.join(worktree, 'app/fixture.txt'), 'utf8') === 'old\n' ? 'v1' : 'v2'),
    restartService: () => {
      calls.push('restart');
      state.pid++;
      state.boot = String(state.pid).padStart(32, '0');
    },
    requireIdle: () => readActiveTasks(path.join(root, '.agent-remote/tasks')),
    acceptance: (_config, _directory, phase, boot) => calls.push([phase, boot]),
  };
  return { root, worktree, git, config, dir, platform, calls };
}

test('patch switch keeps local edits and records both acceptance boot generations', async () => {
  const f = await fixture();
  fs.writeFileSync(path.join(f.worktree, 'local.txt'), 'retained');
  const original = f.platform.acceptance;
  f.platform.acceptance = (...args) => {
    original(...args);
    if (args[2] === 'candidate')
      fs.writeFileSync(path.join(f.dir, 'confirm'), f.config.toFingerprint + '\n');
  };
  assert.equal(await switchRelease(f.config, f.dir, f.platform), 0);
  assert.equal(f.git('rev-parse', 'HEAD').toString().trim(), f.config.fromCommit);
  assert.equal(fs.readFileSync(path.join(f.worktree, 'local.txt'), 'utf8'), 'retained');
  assert(fs.existsSync(path.join(f.dir, 'backup/untracked.tar.gz')));
  assert.deepEqual(f.calls.map(item => Array.isArray(item) ? item[0] : item),
    ['baseline', 'before-restart', 'restart', 'after-restart', 'candidate']);
  assert.notEqual(f.calls[1][1], f.calls[3][1]);
});

test('failed candidate acceptance reverses the patch and restarts the old source', async () => {
  const f = await fixture();
  f.platform.acceptance = (_config, _directory, phase) => {
    if (phase === 'candidate') throw Error('core check failed');
  };
  assert.equal(await switchRelease(f.config, f.dir, f.platform), 1);
  assert.equal((await sourceFingerprint(f.worktree)).diffSha256, f.config.fromFingerprint);
  assert.deepEqual(f.calls, ['restart', 'restart']);
});

test('checkout timeout restores the original branch and commit', async () => {
  const f = await fixture({ mode: 'checkout' });
  assert.equal(await switchRelease(f.config, f.dir, f.platform), 1);
  assert.equal(f.git('symbolic-ref', '--short', 'HEAD').toString().trim(), 'fixture');
  assert.equal(f.git('rev-parse', 'HEAD').toString().trim(), f.config.fromCommit);
  assert.equal((await sourceFingerprint(f.worktree)).diffSha256, f.config.fromFingerprint);
});

test('invalid patch checksum and live ledger each block before mutation', async () => {
  const f = await fixture();
  const original = f.config.forward.sha256;
  f.config.forward.sha256 = '0'.repeat(64);
  const run = () => switchRelease(f.config, f.dir, f.platform);
  await assert.rejects(run(), /forward SHA-256 mismatch/);
  f.config.forward.sha256 = original;
  const taskId = randomUUID();
  fs.writeFileSync(path.join(f.root, '.agent-remote/tasks', taskId + '.json'),
    JSON.stringify({ task_id: taskId, state: 'WAITING' }));
  await assert.rejects(run(), /active relay tasks/);
  assert.deepEqual(f.calls, []);
  assert.equal((await sourceFingerprint(f.worktree)).diffSha256, f.config.fromFingerprint);
});

test('optional acceptance invokes existing runner with stable project IDs and the original checkpoint', async () => {
  const f = await fixture();
  const runner = path.join(f.root, 'runner.mjs');
  const transcript = path.join(f.dir, 'runner.jsonl');
  fs.writeFileSync(runner, `
    import fs from 'node:fs';
    import path from 'node:path';
    import { parseArgs } from 'node:util';
    const opts = parseArgs({options:Object.fromEntries(['target','computer-id','apps','project','timeout','token-file',
      'run-id','output','cases','core','phase','boot-id'].map(k=>[k,{type:'string'}]))}).values;
    fs.appendFileSync(${JSON.stringify(transcript)}, JSON.stringify(opts) + '\\n');
    if (opts['run-id'] === 'ra-fixture-release')
      fs.writeFileSync(path.join(path.dirname(opts.output), 'confirm'), ${JSON.stringify(f.config.toFingerprint)});
  `);
  Object.assign(f.config, { releaseId: 'fixture-release', acceptance: { runner, target: 'https://fixture.invalid/mcp',
    computerId: 'test-id', apps: 'codex', project: path.join(f.worktree, '_shots/fixture'),
    tokenFile: path.join(f.root, 'unused-token'), cases: 'new', core: 'codex.new', beforeCore: 'capacity' } });
  delete f.platform.acceptance;
  assert.equal(await switchRelease(f.config, f.dir, f.platform), 0);
  const args = fs.readFileSync(transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(args.map(item => item['run-id']), ['pre-fixture-release', 'pre-fixture-release', 'pre-fixture-release', 'ra-fixture-release']);
  assert.deepEqual(args.map(item => [item.phase, item.core]), [
    [undefined, 'capacity'], ['before-restart', 'restart'], ['after-restart', 'restart'], [undefined, 'codex.new'],
  ]);
  assert.equal(args[1].output, args[2].output);
  assert.notEqual(args[1]['boot-id'], args[2]['boot-id']);
});

test('a valid but mismatched rollback artifact aborts before restart and restores old bytes', async () => {
  const f = await fixture();
  const file = path.join(f.worktree, 'app/fixture.txt');
  fs.writeFileSync(file, 'independent snapshot\n');
  const alternate = f.git('diff', '--binary', '-R', 'HEAD');
  f.git('restore', '--', 'app/fixture.txt');
  fs.writeFileSync(f.config.rollback.file, alternate);
  f.config.rollback.sha256 = createHash('sha256').update(alternate).digest('hex');
  assert.equal(await switchRelease(f.config, f.dir, f.platform), 1);
  assert.equal((await sourceFingerprint(f.worktree)).diffSha256, f.config.fromFingerprint);
  assert(!f.calls.includes('restart'));
});
