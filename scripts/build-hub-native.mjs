#!/usr/bin/env node
// Build the Hub's in-process Rust module, with a source digest checked at load.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = path.join(root, 'crates/ra-hub/Cargo.toml');
const profile = process.argv.includes('--debug') ? 'debug' : 'release';
const target = path.resolve(root, process.env.CARGO_TARGET_DIR || '_shots/ra-hub-build/target');
const args = ['build','--locked','--features','node','--manifest-path',manifest,
  ...(profile === 'release' ? ['--release'] : []), ...(process.argv.includes('--offline') ? ['--offline'] : [])];
const run = spawnSync(process.env.CARGO || 'cargo', args, {
  cwd: root, stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: target },
});
if (run.error) throw run.error;
if (run.status !== 0) process.exit(run.status ?? 1);
const library = process.platform === 'win32' ? 'ra_hub.dll' : process.platform === 'darwin' ? 'libra_hub.dylib' : 'libra_hub.so';
const output = path.join(root, 'bin/ra-hub.node');
fs.mkdirSync(path.dirname(output), { recursive: true });
const temporary = output + '.' + process.pid + '.tmp';
try {
  fs.copyFileSync(path.join(target, profile, library), temporary, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(temporary, 0o700);
  fs.renameSync(temporary, output);
} finally { fs.rmSync(temporary, { force: true }); }
const { hubNative } = await import('../server/hub/native.mjs');
console.log('ra-hub native source: ' + hubNative().sourceDigest());
