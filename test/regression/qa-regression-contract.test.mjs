import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { regressionSuiteFingerprint } from '../../scripts/source-fingerprint.mjs';

function workspace(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'qa-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const suite = path.join(root, 'test', 'regression');
  mkdirSync(suite, { recursive: true });
  return { root, suite };
}

test('regression filters report zero matches as failure and preserve matching and skip behavior', t => {
  const { root, suite } = workspace(t);
  const source = fileURLToPath(new URL('../../', import.meta.url));
  const candidate = path.join(root, 'candidate');
  mkdirSync(path.join(candidate, 'lib'), { recursive: true });
  mkdirSync(path.join(candidate, 'bin'));
  copyFileSync(path.join(source, 'lib/rust-provenance.mjs'), path.join(candidate, 'lib/rust-provenance.mjs'));
  writeFileSync(path.join(candidate, 'package.json'), '{"type":"module"}\n');
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const commit = '1'.repeat(40);
  const manifest = JSON.stringify({ schema: 1, commit, files: ['lib/rust-provenance.mjs', 'package.json']
    .map(name => [name, digest(readFileSync(path.join(candidate, name)))]) }) + '\n';
  writeFileSync(path.join(candidate, 'ra-release.json'), manifest);
  const manifestSha256 = digest(manifest);
  function writeCore(file, buildCommit = commit, manifestHash = manifestSha256) {
    writeFileSync(file, [
      '#!/bin/sh',
      'case "$1" in',
      "  --build-commit) printf '%s\\n' '" + buildCommit + "' ;;",
      "  --release-manifest-sha256) printf '%s\\n' '" + manifestHash + "' ;;",
      '  *) exit 64 ;;',
      'esac',
      '',
    ].join('\n'), { mode: 0o755 });
  }
  const matching = path.join(candidate, 'bin/matching-core');
  const defaultCore = path.join(candidate, 'bin/ra-core');
  const external = path.join(root, 'external-core');
  const stale = path.join(root, 'old-service-core');
  writeCore(matching);
  writeCore(external);
  writeCore(stale, '0'.repeat(40));
  symlinkSync('matching-core', defaultCore);
  const output = path.join(suite, '.out');
  mkdirSync(output);
  writeFileSync(path.join(output, 'previous.tap'), 'preserved evidence');
  const runner = path.join(suite, 'run.sh');
  copyFileSync(fileURLToPath(new URL('./run.sh', import.meta.url)), runner);
  writeFileSync(path.join(suite, 'fixture-guard.mjs'), '');
  writeFileSync(path.join(suite, 'sample.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import path from 'node:path';",
    "import { homedir } from 'node:os';",
    "import { execFileSync } from 'node:child_process';",
    "test('active', () => {",
    "  assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);",
    "  assert(path.basename(homedir()).startsWith('.test-'));",
    "  assert(path.isAbsolute(process.env.RA_RUST_CORE_BIN));",
    "  assert.equal(execFileSync(process.env.RA_RUST_CORE_BIN, ['--build-commit'], { encoding: 'utf8' }).trim(), '" + commit + "');",
    "  assert.equal(execFileSync(process.execPath, ['-p', 'process.env.RA_RUST_CORE_BIN'], { encoding: 'utf8' }).trim(), process.env.RA_RUST_CORE_BIN);",
    "});",
    "test('legitimate skip', { skip: true }, () => {});",
    '',
  ].join('\n'));
  const run = (filter, extra = {}) => spawnSync('bash', filter ? [runner, filter] : [runner], {
    encoding: 'utf8',
    env: { ...process.env, NODE_BIN: process.execPath, RA_REGRESSION_TREE: candidate,
      RA_RUST_CORE_BIN: stale, RA_TEST_RUST_CORE_BIN: '', RA_REGRESSION_OUT: output, ...extra },
  });
  const runs = () => readdirSync(output).filter(name => name.startsWith('run-'));
  const unmatched = run('missing-suite');
  assert.equal(unmatched.status, 1);
  assert.match(unmatched.stderr, /No regression suites matched filter: missing-suite/);
  assert.doesNotMatch(unmatched.stdout, /TOTAL/);
  assert.deepEqual(runs(), []);
  for (const filter of ['sample', undefined]) {
    const matched = run(filter);
    assert.equal(matched.status, 0, matched.stdout + matched.stderr);
    assert.match(matched.stdout, /TOTAL pass=1 fail=0 skipped=1/);
    assert.match(matched.stdout, /SKIPPED sample: .*legitimate skip/);
  }
  assert.equal(runs().length, 2);
  const defaultRuns = new Set(runs());
  rmSync(defaultCore);
  const overridden = run('sample', { RA_TEST_RUST_CORE_BIN: external });
  assert.equal(overridden.status, 0, overridden.stdout + overridden.stderr);
  assert.match(overridden.stdout, /TOTAL pass=1 fail=0/);
  assert.equal(runs().length, 3);
  for (const name of runs()) {
    const selected = realpathSync(defaultRuns.has(name) ? matching : external);
    const identity = JSON.parse(readFileSync(path.join(output, name, 'core-identity.json'), 'utf8'));
    assert.equal(identity.binary, selected);
    assert.equal(identity.build_commit, commit);
    assert.equal(identity.sha256, digest(readFileSync(selected)));
    assert.match(readFileSync(path.join(output, name, 'sample.tap'), 'utf8'), /# pass 1/);
  }
  const rejected = run('sample', { RA_TEST_RUST_CORE_BIN: stale });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /rust_core_build_commit_mismatch/);
  assert.equal(runs().length, 3);
  assert.equal(readFileSync(path.join(output, 'previous.tap'), 'utf8'), 'preserved evidence');
  const contractStale = path.join(root, 'old-contract-core');
  const sourceManifest = path.join(source, 'ra-release.json');
  writeCore(contractStale, '0'.repeat(40),
    existsSync(sourceManifest) ? digest(readFileSync(sourceManifest)) : manifestSha256);
  const contract = spawnSync(process.execPath, [path.join(source, 'test/contract/run.mjs')], {
    encoding: 'utf8', env: { ...process.env, RA_TEST_RUST_CORE_BIN: contractStale },
  });
  assert.equal(contract.status, 1);
  assert.match(contract.stderr, /rust_core_build_commit_mismatch/);
});

test('regression identity tracks suite content and excludes run artifacts', async t => {
  const { root, suite } = workspace(t);
  execFileSync('git', ['init', '-q'], { cwd: root });
  copyFileSync(fileURLToPath(new URL('./.gitignore', import.meta.url)), path.join(suite, '.gitignore'));
  const sample = path.join(suite, 'sample.test.mjs');
  writeFileSync(sample, '// original\n');
  execFileSync('git', ['add', 'test/regression'], { cwd: root });
  const original = await regressionSuiteFingerprint(root);
  mkdirSync(path.join(suite, '.out'));
  mkdirSync(path.join(suite, '.test-evidence'));
  writeFileSync(path.join(suite, '.out', 'test.tap'), 'generated output');
  writeFileSync(path.join(suite, '.test-evidence', 'log'), 'generated fixture data');
  writeFileSync(path.join(suite, 'README.md'), 'documentation');
  assert.equal(await regressionSuiteFingerprint(root), original);
  writeFileSync(sample, '// modified\n');
  const modified = await regressionSuiteFingerprint(root);
  assert.notEqual(modified, original);
  const extra = path.join(suite, 'new.test.mjs');
  writeFileSync(extra, '// new suite\n');
  assert.notEqual(await regressionSuiteFingerprint(root), modified);
  rmSync(extra);
  assert.equal(await regressionSuiteFingerprint(root), modified);
  rmSync(sample);
  assert.notEqual(await regressionSuiteFingerprint(root), modified);
});
