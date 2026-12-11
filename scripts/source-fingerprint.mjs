import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import { lstat, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const runtime = ['app', 'server', 'lib', 'cli', 'schemas', 'ubuntu_start', 'window_start',
  'crates/ra-core', 'crates/ra-hub', 'package.json', 'package-lock.json'];
const qa = ['scripts'];
const regression = ['test/regression', ':(exclude)test/regression/README.md', ':(exclude)test/regression/.gitignore'];
const pathsFromGit = stdout => stdout.split('\0').filter(Boolean);

async function git(root, args) {
  const { stdout } = await exec('git', args, { cwd: root, maxBuffer: 24 * 1024 * 1024 });
  return stdout;
}

export async function changedPaths(root) {
  const result = await Promise.all([
    git(root, ['diff', '--name-only', '--no-renames', '-z', '--']),
    git(root, ['diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD', '--']),
    git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  return [...new Set(result.flatMap(pathsFromGit))].sort();
}

async function fingerprint(root, scopes) {
  const list = await git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...scopes]);
  const names = [...new Set(pathsFromGit(list))].sort();
  const records = await Promise.all(names.map(async name => {
    const file = path.join(root, name);
    try {
      const stat = await lstat(file);
      if (!stat.isFile() && !stat.isSymbolicLink()) return null;
      const link = stat.isSymbolicLink();
      const bytes = link ? await readlink(file, { encoding: 'buffer' }) : await readFile(file);
      return [name, link ? 'link' : 'file', createHash('sha256').update(bytes).digest('hex')];
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      return null;
    }
  }));
  return createHash('sha256').update(JSON.stringify(records.filter(Boolean))).digest('hex');
}

export async function sourceFingerprint(root) {
  const [revision, diffSha256, qaSha256] = await Promise.all([
    git(root, ['rev-parse', 'HEAD']), fingerprint(root, runtime), fingerprint(root, qa),
  ]);
  return { revision: revision.trim(), diffSha256, qaSha256 };
}

export function regressionSuiteFingerprint(root) {
  return fingerprint(root, regression);
}

export async function legacySourceDiff(root) {
  const bytes = await exec('git', ['diff', '--', 'app', 'server', 'lib'], {
    cwd: root, encoding: 'buffer', maxBuffer: 24 * 1024 * 1024,
  });
  return createHash('sha256').update(bytes.stdout).digest('hex');
}

// The watch adds an early stop signal. Fingerprinting at both boundaries remains authoritative.
export function watchSource(root, onChange) {
  const boundary = new Set([...runtime, ...qa]);
  const folders = [...boundary].filter(name => !name.endsWith('.json'));
  const subscriptions = [];
  const close = () => subscriptions.forEach(subscription => subscription.close());
  try {
    subscriptions.push(watch(root, { persistent: false }, (event, filename) => {
      if (!filename || boundary.has(filename)) onChange({ event, path: filename || '.' });
    }));
    for (const folder of folders) subscriptions.push(watch(path.join(root, folder), { recursive: true, persistent: false }, (event, filename) => {
      onChange({ event, path: filename ? `${folder}/${filename}` : folder });
    }));
    for (const subscription of subscriptions) subscription.on('error', error => {
      onChange({ event: 'watch-error', reason: error.code || error.message });
      close();
    });
    return { available: true, scope: [...boundary], close };
  } catch (error) {
    close();
    return { available: false, scope: [...boundary], reason: error.code || error.message, close };
  }
}
