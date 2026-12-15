import { accessSync, constants, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { expectedRustBuild } from '../../lib/rust-provenance.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runContractChild } from './child.mjs';

const binaryName = process.platform === 'win32' ? 'ra-core.exe' : 'ra-core';
const binary = path.resolve(process.env.RA_TEST_RUST_CORE_BIN ||
  fileURLToPath(new URL('../../bin/' + binaryName, import.meta.url)));
accessSync(binary, constants.X_OK);
const { commit } = await expectedRustBuild(fileURLToPath(new URL('../../', import.meta.url)), binary);
const actual = execFileSync(binary, ['--build-commit'], { encoding: 'utf8', timeout: 3000 }).trim();
if (actual !== commit) throw Error('rust_core_build_commit_mismatch: source ' + commit + ', binary ' + actual);
console.log('Rust Core:', JSON.stringify({ binary, build_commit: actual,
  sha256: createHash('sha256').update(readFileSync(binary)).digest('hex') }));
const env = { ...process.env, RA_RUST_CORE_BIN: binary };
const suites = [
  'af627-life', 'core', 'rust-fusion-mail', 'rust-health', 'rust-entry-journals', 'rust-mcp', 'rust-provenance', 'rust-queue', 'rust-recovery', 'rust-runtime',
];
for (const suite of suites) {
  const test = fileURLToPath(new URL('./' + suite + '.test.mjs', import.meta.url));
  const result = runContractChild(['--test', ...process.argv.slice(2), test], { env, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
