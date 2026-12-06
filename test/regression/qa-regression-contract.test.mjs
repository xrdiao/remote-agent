import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  const { suite } = workspace(t);
  const runner = path.join(suite, 'run.sh');
  copyFileSync(fileURLToPath(new URL('./run.sh', import.meta.url)), runner);
  writeFileSync(path.join(suite, 'fixture-guard.mjs'), '');
  writeFileSync(path.join(suite, 'sample.test.mjs'), [
    "import test from 'node:test';",
    "test('active', () => {});",
    "test('legitimate skip', { skip: true }, () => {});",
    '',
  ].join('\n'));
  const run = filter => spawnSync('bash', filter ? [runner, filter] : [runner], {
    encoding: 'utf8',
    env: { ...process.env, NODE_BIN: process.execPath },
  });
  const unmatched = run('missing-suite');
  assert.equal(unmatched.status, 1);
  assert.match(unmatched.stderr, /No regression suites matched filter: missing-suite/);
  assert.doesNotMatch(unmatched.stdout, /TOTAL/);
  for (const filter of ['sample', undefined]) {
    const matched = run(filter);
    assert.equal(matched.status, 0, matched.stdout + matched.stderr);
    assert.match(matched.stdout, /TOTAL pass=1 fail=0/);
  }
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
