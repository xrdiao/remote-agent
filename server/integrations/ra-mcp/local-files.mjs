import fs from 'node:fs';
import path from 'node:path';
import { readTextBytes, writeVersionedText } from '../../../lib/versioned-text.mjs';
export { digest } from '../../../lib/versioned-text.mjs';
import { insidePath as inside } from '../../../lib/platform.mjs';
import { fail } from './errors.mjs';

export const MAX_TEXT = 256 * 1024;
function resolve(root, input, create = false, list = false, createParents = false) {
  if (fs.realpathSync(root) !== root || !fs.statSync(root).isDirectory()) throw fail('workspace_root_changed',409);
  if (input === '.' && list) return root;
  if (!input || path.isAbsolute(input) || input.includes('\\') || input.includes('\0') ||
      input.split('/').some(p => !p || p === '.' || p === '..')) throw fail('relative_path_required',403);
  let result = root;
  const parts = input.split('/');
  for (let i=0;i<parts.length;i++) {
    result = path.join(result,parts[i]);
    if (create && i===parts.length-1) break;
    if (createParents && i < parts.length - 1) ensureDirectory(root, path.dirname(result), parts[i]);
    const parent = i < parts.length - 1;
    let st;
    try { st = fs.lstatSync(result); }
    catch (error) {
      if (parent && error.code === 'ENOENT') throw fail('parent_not_found', 404);
      throw error;
    }
    if (st.isSymbolicLink()) throw fail('symlink_or_invalid_path',403);
    if (parent && !st.isDirectory()) throw fail('path_not_directory', 400);
  }
  if (!inside(root,result) || fs.realpathSync(path.dirname(result)) !== path.dirname(result)) throw fail('workspace_escape',403);
  return result;
}
function ensureDirectory(root, parent, name) {
  if (fs.existsSync(path.join(parent, name))) return;
  if (fs.realpathSync(parent) !== parent || !inside(root, parent)) throw fail('workspace_escape', 403);
  // Resolve each missing component relative to its already opened parent on Linux.
  const fd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const anchor = process.platform === 'linux' ? '/proc/self/fd/' + fd : parent;
    if (fs.realpathSync(anchor) !== parent) throw fail('workspace_escape', 403);
    try { fs.mkdirSync(path.join(anchor, name), { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { fs.closeSync(fd); }
}
export function listFiles(root, input, limit = 128, cursor) {
  const dir = fs.opendirSync(resolve(root, input, false, true));
  const entries = [];
  const byName = (a, b) => a.name < b.name ? -1 : Number(a.name > b.name);
  const paged = cursor !== undefined;
  let entry;
  try {
    while ((entry = dir.readSync())) {
      if (!paged && entries.length === limit) break;
      if (paged && entry.name <= cursor) continue;
      entries.push({ name: entry.name, type: entry.isSymbolicLink() ? 'symlink-denied'
        : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' });
      if (paged && entries.length > 2 * (limit + 1)) {
        entries.sort(byName);
        entries.length = limit + 1;
      }
    }
  } finally { dir.closeSync(); }
  if (!paged) return { path: input, entries: entries.sort((a, b) => a.name.localeCompare(b.name)), truncated: !!entry };
  entries.sort(byName);
  const truncated = entries.length > limit;
  if (truncated) entries.length = limit;
  return { path: input, entries, truncated, ...(truncated && { next_cursor: entries.at(-1).name }) };
}
export function readFile(root,input,max=MAX_TEXT) {
  const r=readTextBytes(resolve(root,input),max);
  return {path:input,text:r.text,size:r.bytes.length,sha256:r.sha256};
}
export function writeFile(root, input, text, expected, publishFile, max = MAX_TEXT, createParents = false) {
  const creating = expected === undefined;
  let ensureParents = creating && createParents;
  return { path: input, ...writeVersionedText(() => {
    const file = resolve(root, input, creating, false, ensureParents);
    ensureParents = false;
    return file;
  }, text,
    { expected, max, creating, publishFile }) };
}
