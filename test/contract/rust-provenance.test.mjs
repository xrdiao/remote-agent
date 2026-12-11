import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createReleaseManifest, expectedRustBuild, packageManifest, stageReleaseCandidate } from '../../lib/rust-provenance.mjs';
import { sourceFingerprint } from '../../scripts/source-fingerprint.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');

test('the binary binds a Git-free package to the inventory and installed source bytes', { skip: process.platform === 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-release-manifest-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const source = '{}\n', commit = '5'.repeat(40);
  const manifest = JSON.stringify({ schema: 1, commit, files: [['package.json', sha(source)]] });
  const binary = path.join(root, 'core');
  await fs.writeFile(path.join(root, 'package.json'), source);
  await fs.writeFile(path.join(root, packageManifest), manifest);
  await fs.writeFile(binary, '#!/bin/sh\nprintf "%s\\n" ' + sha(manifest) + '\n', { mode: 0o700 });
  assert.deepEqual(await expectedRustBuild(root, binary), { commit, manifestSha256: sha(manifest) });
  await fs.writeFile(path.join(root, 'package.json'), '{"changed":true}\n');
  await assert.rejects(expectedRustBuild(root, binary), /rust_core_release_source_mismatch/);
  await fs.appendFile(path.join(root, packageManifest), '\n');
  await assert.rejects(expectedRustBuild(root, binary), /rust_core_release_manifest_mismatch/);
});

test('candidate packaging and source fingerprints cover untracked CLI files and tracked removals', { skip: process.platform === 'win32' }, async t => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-candidate-snapshot-'));
  t.after(() => fs.rm(scratch, { force: true, recursive: true }));
  const root = path.join(scratch, 'source'), stage = path.join(scratch, 'stage');
  execFileSync('git', ['clone', '--quiet', '--local', '--shared', '--no-checkout', process.cwd(), root]);
  execFileSync('git', ['read-tree', 'HEAD'], { cwd: root });
  const { diffSha256: before } = await sourceFingerprint(root);
  const name = 'cli/isolated-candidate.mjs', content = 'export const candidate = true;\n';
  await fs.mkdir(path.join(root, 'cli'));
  await fs.writeFile(path.join(root, name), content);
  assert.notEqual((await sourceFingerprint(root)).diffSha256, before);
  await assert.rejects(createReleaseManifest(root), /rust_core_release_requires_clean_sources/);
  const text = await stageReleaseCandidate(root, stage), manifest = JSON.parse(text);
  assert.equal(manifest.candidate, true);
  assert.deepEqual(manifest.files, [[name, sha(content)]]);
  await assert.rejects(fs.stat(path.join(stage, 'package.json')), { code: 'ENOENT' });
  const binary = path.join(stage, 'core');
  await fs.writeFile(path.join(stage, packageManifest), text);
  await fs.writeFile(binary, '#!/bin/sh\nprintf "%s\\n" ' + sha(text) + '\n', { mode: 0o700 });
  await expectedRustBuild(stage, binary);
  await fs.writeFile(path.join(stage, name), '// modified after packaging\n');
  await assert.rejects(expectedRustBuild(stage, binary), /rust_core_release_source_mismatch: cli/);
});
