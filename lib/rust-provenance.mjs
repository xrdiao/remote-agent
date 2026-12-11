import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const revision = /^[a-f0-9]{40,64}$/;
const digest = /^[a-f0-9]{64}$/;
export const packageManifest = 'ra-release.json';
const packageScopes = ['app', 'server', 'lib', 'cli', 'schemas', 'scripts', 'deploy',
  'ubuntu_start', 'window_start', 'crates/ra-core', 'crates/ra-hub', 'package.json', 'package-lock.json'];

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function safeFile(name) {
  return typeof name === 'string' && name.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
    && !/[:\\\0]/.test(name) && packageScopes.some(scope => name === scope || name.startsWith(scope + '/'));
}

async function checkoutCommit(root) {
  const { stdout } = await exec('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root, timeout: 3000 });
  const commit = stdout.trim();
  if (!revision.test(commit)) throw Error('invalid Git HEAD');
  return commit;
}

async function fileDigest(root, name) {
  const file = path.join(root, name);
  if (!(await fs.lstat(file)).isFile() || await fs.realpath(file) !== path.join(await fs.realpath(root), name)) {
    throw Error('rust_core_release_invalid_file: ' + name);
  }
  return sha256(await fs.readFile(file));
}

async function gitNames(root, args, scopes = []) {
  const { stdout } = await exec('git', ['ls-files', '-z', ...args, '--', ...scopes], { cwd: root, maxBuffer: 8 * 1024 * 1024 });
  return stdout.split('\0').filter(Boolean);
}

async function releaseManifest(root, commit, names, candidate = false) {
  const files = [];
  for (const name of names.sort()) {
    if (!safeFile(name)) throw Error('rust_core_release_invalid_file: ' + name);
    files.push([name, await fileDigest(root, name)]);
  }
  return JSON.stringify({ schema: 1, commit, ...(candidate && { candidate }), files }) + '\n';
}

export async function createReleaseManifest(root) {
  const commit = await checkoutCommit(root);
  const { stdout: status } = await exec('git', ['status', '--porcelain', '--untracked-files=all', '--', ...packageScopes], { cwd: root });
  if (status.trim()) throw Error('rust_core_release_requires_clean_sources');
  return releaseManifest(root, commit, await gitNames(root, ['--cached'], packageScopes));
}

export async function stageReleaseCandidate(root, staging) {
  root = await fs.realpath(root);
  const commit = await checkoutCommit(root);
  const tracked = await gitNames(root, ['--cached']);
  const untracked = await gitNames(root, ['--others', '--exclude-standard'], [...packageScopes, 'docs', 'test']);
  const copied = [];
  await fs.mkdir(staging, { mode: 0o700 });
  for (const name of new Set([...tracked, ...untracked])) {
    const source = path.join(root, name), destination = path.join(staging, name);
    const stat = await fs.lstat(source).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
    if (!stat) continue; // A tracked deletion is part of the candidate.
    if (!stat.isFile() || await fs.realpath(source) !== source
        || !name.split('/').every(part => part && part !== '.' && part !== '..'))
      throw Error('rust_core_release_invalid_file: ' + name);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
    if (safeFile(name)) copied.push(name);
  }
  if (await checkoutCommit(root) !== commit) throw Error('rust_core_release_checkout_changed');
  return releaseManifest(staging, commit, copied, true);
}

export async function expectedRustBuild(root, binary) {
  const gitMetadata = await fs.lstat(path.join(root, '.git')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (gitMetadata) {
    try { return { commit: await checkoutCommit(root) }; }
    catch (error) { throw Error('rust_core_source_commit_unavailable: cannot resolve Git HEAD in ' + root, { cause: error }); }
  }
  const manifest = path.join(root, packageManifest);
  const bytes = await fs.readFile(manifest).catch(error => {
    throw Error('rust_core_source_commit_unavailable: release manifest required in ' + root, { cause: error });
  });
  const manifestSha256 = sha256(bytes);
  const { stdout } = await exec(binary, ['--release-manifest-sha256'], { timeout: 3000, maxBuffer: 1024 });
  if (stdout.trim() !== manifestSha256) throw Error('rust_core_release_manifest_mismatch');
  const { schema, commit, files } = JSON.parse(bytes);
  if (schema !== 1 || !revision.test(commit) || !Array.isArray(files) || files.length === 0) throw Error('rust_core_release_invalid_manifest');
  let previous = '';
  for (const [name, expected] of files) {
    if (!safeFile(name) || name <= previous || !digest.test(expected)) throw Error('rust_core_release_invalid_manifest');
    if (await fileDigest(root, name) !== expected) throw Error('rust_core_release_source_mismatch: ' + name);
    previous = name;
  }
  return { commit, manifestSha256 };
}
