import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

// Enumerate project files for windowless @ completion.
const run = promisify(execFile);
const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', '.cache']);
const MAX_FILES = 20000, cache = new Map();

async function walk(root) {
  const files = [];
  const visit = async (dir, depth) => {
    if (depth > 8 || files.length >= MAX_FILES) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (SKIP.has(entry.name) || entry.name.startsWith('.') && entry.name !== '.github') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full, depth + 1);
      else if (entry.isFile()) files.push(path.relative(root, full));
      if (files.length >= MAX_FILES) return;
    }
  };
  await visit(root, 0);
  return files;
}

async function projectFiles(root) {
  const hit = cache.get(root);
  if (hit && Date.now() - hit.at < 10000) return hit.files;
  let files;
  try {
    const { stdout } = await run('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'],
      { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 4000 });
    files = stdout.split('\0').filter(Boolean).slice(0, MAX_FILES);
  } catch { files = []; }
  // Not a repository, or a folder the enclosing repository ignores.
  if (!files.length) files = await walk(root);
  cache.set(root, { at: Date.now(), files });
  return files;
}

export async function projectFileMentions(root, query, limit = 40, { references = false } = {}) {
  const q = String(query || '').toLowerCase().replaceAll('\\', '/');
  const rows = [];
  for (const file of await projectFiles(root)) {
    const rel = file.split(path.sep).join('/'), lower = rel.toLowerCase();
    const base = lower.slice(lower.lastIndexOf('/') + 1);
    const score = !q ? 3 : base.startsWith(q) ? 0 : base.includes(q) ? 1 : lower.includes(q) ? 2 : -1;
    if (score >= 0) rows.push([score, rel.length, rel]);
  }
  rows.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]));
  return rows.slice(0, limit).map(([, , rel]) => {
    const dir = path.posix.dirname(rel);
    return { label: (references ? '' : '@') + (/\s/.test(rel) ? JSON.stringify(rel) : rel),
      ...(references && { path: rel, key: rel }), sub: dir === '.' ? '' : dir, section: 'files' };
  });
}
