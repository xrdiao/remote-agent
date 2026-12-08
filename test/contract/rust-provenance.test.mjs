import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { expectedRustBuild, packageManifest } from '../../lib/rust-provenance.mjs';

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
