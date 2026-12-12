import path from 'node:path';
import vm from 'node:vm';
import { textFromBytes } from '../../../lib/versioned-text.mjs';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import * as local from './local-files.mjs';
import { windowsFileOperation, windowsFileRoot } from './platform/windows-secure-files.mjs';
import { windowsMcpPath } from './platform/windows.mjs';
import { workspaceRoot } from './workspace.mjs';

const windows = process.platform === 'win32';
export const rangeFileLimit = 8 * 1024 * 1024;
const searchBudget = { entries: 4096, bytes: 16 * 1024 * 1024, ms: 3000 };
const searchFileLimit = (windows ? 512 : 1024) * 1024;
const protectedDirectories = new Set(['.git', 'node_modules']);
const buildDirectories = new Set(['target', 'dist', 'build', '_build', 'out', 'coverage', '_shots',
  '__pycache__', '.cache', '.next', '.nuxt', '.venv', '.gradle']);
const binaryExtension = /\.(?:a|bin|class|dll|dylib|exe|gif|gz|ico|jar|jpe?g|lockb|mov|mp[34]|o|obj|pdf|png|pyc|rmeta|rlib|so(?:\.\d+)*|sqlite[3]?|tar|tgz|wasm|webp|woff2?|xz|zip|zst)$/i;
const skippable = new Set(['file_too_large', 'utf8_text_only', 'regular_single_link_file_required',
  'symlink_or_invalid_path', 'relative_path_required', 'file_changed_during_read', 'path_not_found', 'permission_denied',
  'ENOENT', 'EACCES', 'EPERM']);

function lineRange(text, first, last) {
  let total = 0, start = text.length, end = text.length;
  for (let index = 0; index < text.length;) {
    const nl = text.indexOf('\n', index);
    if (++total === first) start = index;
    index = nl < 0 ? text.length : nl + 1;
    if (total === last) end = index;
  }
  return { start, end: Math.max(start, end), total };
}

const matchingFile = (input, { sha256, size }) => ({ path: input, sha256, size, unchanged: true });

export async function readWorkspaceFile(args) {
  const { path: input, start_line, end_line, max_bytes, if_sha256 } = args;
  const range = start_line !== undefined || end_line !== undefined || max_bytes !== undefined;
  if (windows && range) {
    const file = await windowsFileOperation('read_range', windowsFileRoot(), input, undefined, undefined, {
      start_line, end_line, max_bytes,
    });
    if (if_sha256 !== undefined && file.sha256 === if_sha256) return matchingFile(input, file);
    return { ...file, editable: !file.truncated && Buffer.byteLength(file.text) === file.size && file.size <= local.MAX_TEXT };
  }
  const file = windows ? await windowsFileOperation('read', windowsFileRoot(), input)
    : local.readFile(workspaceRoot(), input, range ? rangeFileLimit : undefined);
  if (if_sha256 !== undefined && file.sha256 === if_sha256) return matchingFile(input, file);
  const { start, end, total } = lineRange(file.text, start_line ?? 1, end_line ?? Infinity);
  const bytes = Buffer.from(file.text.slice(start, end));
  const budget = max_bytes ?? local.MAX_TEXT, truncated = bytes.length > budget;
  return { ...file, text: textFromBytes(bytes.subarray(0, budget), truncated), total_lines: total,
    truncated, editable: !truncated && bytes.length === file.size && file.size <= local.MAX_TEXT };
}

const regexSearch = new vm.Script(`
  const found = [];
  const re = new RegExp(pattern, 'u');
  for (let i = 0; i < lines.length && found.length < limit; i++) {
    const match = re.exec(lines[i]);
    if (match) found.push([i, match.index, match[0].length]);
  }
  found;
`);
const globSearch = new vm.Script('matchesGlob(file, glob)');

function globFilter(glob) {
  if (!glob) return;
  // Simple suffix patterns are literal checks. Keep the VM deadline for
  // patterns that invoke the native glob engine.
  if (/^\*\.[A-Za-z0-9._-]+$/.test(glob)) {
    const suffix = glob.slice(1);
    return (_relative, name) => !name.startsWith('.') && name.endsWith(suffix);
  }
  const usePath = glob.includes('/');
  const sandbox = vm.createContext({ matchesGlob: path.posix.matchesGlob, glob, file: '' });
  return (relative, name) => {
    sandbox.file = usePath ? relative : name;
    try { return globSearch.runInContext(sandbox, { timeout: 25 }); }
    catch (error) {
      if (error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw Error('grep_glob_timeout');
      throw error;
    }
  };
}

function matchLines(text, pattern, regex, limit, timeout) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  let matches;
  if (regex) {
    try { matches = regexSearch.runInNewContext({ lines, pattern, limit }, { timeout }); }
    catch (error) {
      if (error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw Error('grep_regex_timeout');
      throw error;
    }
  } else {
    matches = [];
    for (let i = 0; i < lines.length && matches.length < limit; i++) {
      const column = lines[i].indexOf(pattern);
      if (column >= 0) matches.push([i, column, pattern.length]);
    }
  }
  return matches.map(([i, column, length]) => {
    const line = lines[i], width = 512;
    if (line.length <= width) return { line: i + 1, text: line };
    const matchWidth = Math.min(width, length);
    const start = column + Math.max(1, matchWidth) <= width ? 0 : column - Math.min(column, width - Math.max(1, matchWidth), 120);
    return { line: i + 1, text: line.slice(start, start + width).toWellFormed(), text_truncated: true,
      match_column: column + 1, text_start_column: start + 1 };
  });
}

export async function grepWorkspaceFiles(args, signal) {
  const { pattern, regex = false, glob, exclude_glob: excludeGlob, max_matches: limit = 50 } = args;
  if (glob && /[{}()]/.test(glob)) throw Error('invalid_glob');
  if (excludeGlob && /[{}()]/.test(excludeGlob)) throw Error('invalid_exclude_glob');
  if (regex) {
    try { new RegExp(pattern, 'u'); } catch { throw Error('invalid_pattern'); }
  }
  const input = windows ? windowsMcpPath(args.path) : args.path;
  if (input.split('/').some(part => protectedDirectories.has(part.toLowerCase()))) throw Error('invalid_path');
  const root = windows ? windowsFileRoot() : workspaceRoot();
  const list = dir => windows ? windowsFileOperation('list', root, dir, undefined, undefined, { limit: searchBudget.entries })
    : local.listFiles(root, dir, searchBudget.entries);
  const read = (file, max) => windows
    ? windowsFileOperation('read_search', root, file, undefined, undefined, { max_bytes: max })
        .then(result => ({ size: result.size, text: Buffer.from(result.data, 'base64').toString('utf8') }))
    : local.readFile(root, file, max);
  const include = globFilter(glob), exclude = globFilter(excludeGlob);
  const matches = [], skipped = [], directories = [{ file: input, relative: '' }];
  const reached = new Set();
  const deadline = performance.now() + searchBudget.ms;
  let remaining = searchBudget.entries, bytes = searchBudget.bytes, skippedCount = 0, incomplete = false, fileLimit = false;
  const skip = (file, reason, partial = true) => {
    incomplete ||= partial;
    skippedCount++;
    if (skipped.length < 50) skipped.push({ file, reason });
  };
  function stopped() {
    if (!remaining) reached.add('entries');
    if (!bytes) reached.add('bytes');
    if (performance.now() >= deadline) reached.add('time');
    if (matches.length === limit) reached.add('matches');
    return reached.size > 0;
  }
  while (directories.length && !stopped()) {
    signal?.throwIfAborted();
    const dir = directories.pop();
    let result;
    try { result = await list(dir.file); }
    catch (error) {
      if (!dir.relative || !skippable.has(error.code || error.message)) throw error;
      skip(dir.file, error.code || error.message);
      continue;
    }
    if (result.truncated) {
      skip(dir.file, 'directory_listing_limit');
    }
    for (const row of result.entries) {
      if (remaining % 64 === 0) await yieldToIO();
      signal?.throwIfAborted();
      if (stopped()) break;
      remaining--;
      const name = row.name.toLowerCase();
      if (protectedDirectories.has(name) || row.name.includes('/') || row.name.includes('\\') || ['.', '..'].includes(row.name)) continue;
      if (row.type === 'directory' ? buildDirectories.has(name) : binaryExtension.test(name)) continue;
      const relative = dir.relative ? dir.relative + '/' + row.name : row.name;
      const file = dir.file === '.' ? row.name : dir.file + '/' + row.name;
      try {
        if (exclude?.(relative, row.name)) continue;
        if (row.type !== 'directory' && include && !include(relative, row.name)) continue;
      } catch (error) {
        if (error.message !== 'grep_glob_timeout') throw error;
        skip(file, error.message);
        reached.add('glob');
        break;
      }
      if (row.type === 'directory') { directories.push({ file, relative }); continue; }
      if (row.type !== 'file') { skip(file, row.type, false); continue; }
      let content;
      const max = Math.min(bytes, searchFileLimit);
      try { content = await read(file, max); }
      catch (error) {
        const reason = error.code || error.message;
        if (!skippable.has(reason)) throw error;
        skip(file, reason, reason !== 'utf8_text_only');
        if (reason === 'file_too_large' && max < searchFileLimit) {
          reached.add('bytes');
          break;
        }
        if (reason === 'file_too_large') fileLimit = true;
        continue;
      }
      bytes -= content.size;
      if (performance.now() >= deadline) { skip(file, 'search_time_budget'); reached.add('time'); break; }
      const capacity = limit - matches.length;
      let found;
      try {
        found = matchLines(content.text, pattern, regex, capacity + 1, Math.max(1, Math.min(50, Math.floor(deadline - performance.now()))));
      } catch (error) {
        if (error.message !== 'grep_regex_timeout' || !matches.length) throw error;
        skip(file, error.message);
        reached.add('regex');
        break;
      }
      if (found.length > capacity) reached.add('matches');
      matches.push(...found.slice(0, capacity).map(row => ({ file, ...row })));
    }
  }
  const truncated = incomplete || reached.size > 0;
  return { path: input, matches, truncated, complete: !truncated, skipped, skipped_count: skippedCount,
    budget_reached: [...reached, ...(fileLimit ? ['file_bytes'] : [])], file_max_bytes: searchFileLimit,
    ...(reached.has('glob') && { hint: 'Results are partial. Use a simple suffix glob or choose a narrower directory from list_files.',
      next_call: { name: 'ra_read', arguments: { action: 'list_files', params: { path: input } } } }) };
}
