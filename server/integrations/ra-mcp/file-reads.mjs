import path from 'node:path';
import vm from 'node:vm';
import { StringDecoder } from 'node:string_decoder';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import * as local from '../chatgpt/local-files.mjs';
import { windowsFileOperation, windowsFileRoot } from './platform/windows-secure-files.mjs';
import { windowsMcpPath } from './platform/windows.mjs';
import { workspaceRoot } from './workspace.mjs';

const windows = process.platform === 'win32';
const rangeFileLimit = 8 * 1024 * 1024;
const searchBudget = { entries: 4096, bytes: 16 * 1024 * 1024, ms: 3000 };
const excluded = name => ['.git', 'node_modules'].includes(name.toLowerCase());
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

export async function readWorkspaceFile(args) {
  const { path: input, start_line, end_line, max_bytes } = args;
  const range = start_line !== undefined || end_line !== undefined || max_bytes !== undefined;
  if (windows && range) return windowsFileOperation('read_range', windowsFileRoot(), input, undefined, undefined, {
    start_line, end_line, max_bytes,
  });
  const file = windows ? await windowsFileOperation('read', windowsFileRoot(), input)
    : local.readFile(workspaceRoot(), input, range ? rangeFileLimit : undefined);
  const { start, end, total } = lineRange(file.text, start_line ?? 1, end_line ?? Infinity);
  const bytes = Buffer.from(file.text.slice(start, end));
  return { ...file, text: new StringDecoder('utf8').write(bytes.subarray(0, max_bytes ?? local.MAX_TEXT)),
    total_lines: total, truncated: bytes.length > (max_bytes ?? local.MAX_TEXT) };
}

const regexSearch = new vm.Script(`
  const found = [];
  const re = new RegExp(pattern, 'u');
  for (let i = 0; i < lines.length && found.length < limit; i++) {
    if (re.test(lines[i])) found.push(i);
  }
  found;
`);
const globSearch = new vm.Script('matchesGlob(file, glob)');

function matchesGlob(file, glob) {
  try { return globSearch.runInNewContext({ matchesGlob: path.posix.matchesGlob, file, glob }, { timeout: 25 }); }
  catch (error) {
    if (error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw Error('grep_glob_timeout');
    throw error;
  }
}

function matchLines(text, pattern, regex, limit, timeout) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  let indices;
  if (regex) {
    try { indices = regexSearch.runInNewContext({ lines, pattern, limit }, { timeout }); }
    catch (error) {
      if (error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw Error('grep_regex_timeout');
      throw error;
    }
  } else {
    indices = [];
    for (let i = 0; i < lines.length && indices.length < limit; i++) if (lines[i].includes(pattern)) indices.push(i);
  }
  return indices.map(i => ({ line: i + 1, text: lines[i].slice(0, 512).toWellFormed() }));
}

export async function grepWorkspaceFiles(args, signal) {
  const { pattern, regex = false, glob, max_matches: limit = 50 } = args;
  if (glob && /[{}()]/.test(glob)) throw Error('invalid_glob');
  if (regex) {
    try { new RegExp(pattern, 'u'); } catch { throw Error('invalid_pattern'); }
  }
  const input = windows ? windowsMcpPath(args.path) : args.path;
  if (input.split('/').some(excluded)) throw Error('invalid_path');
  const root = windows ? windowsFileRoot() : workspaceRoot();
  const list = dir => windows ? windowsFileOperation('list', root, dir, undefined, undefined, { limit: searchBudget.entries })
    : local.listFiles(root, dir, searchBudget.entries);
  const read = file => windows ? windowsFileOperation('read', root, file) : local.readFile(root, file);
  const matches = [], directories = [{ file: input, relative: '' }];
  const deadline = performance.now() + searchBudget.ms;
  let remaining = searchBudget.entries, bytes = searchBudget.bytes, truncated = false;
  while (directories.length && remaining > 0 && bytes > 0 && matches.length < limit && performance.now() < deadline) {
    signal?.throwIfAborted();
    const dir = directories.pop();
    let result;
    try { result = await list(dir.file); }
    catch (error) {
      if (!dir.relative || !skippable.has(error.code || error.message)) throw error;
      truncated = true;
      continue;
    }
    truncated ||= result.truncated;
    for (const row of result.entries) {
      if (remaining % 64 === 0) await yieldToIO();
      signal?.throwIfAborted();
      if (remaining === 0 || bytes <= 0 || matches.length === limit || performance.now() >= deadline) { truncated = true; break; }
      remaining--;
      if (excluded(row.name) || row.name.includes('/') || row.name.includes('\\') || ['.', '..'].includes(row.name)) continue;
      const relative = dir.relative ? dir.relative + '/' + row.name : row.name;
      const file = dir.file === '.' ? row.name : dir.file + '/' + row.name;
      if (row.type === 'directory') directories.push({ file, relative });
      if (row.type !== 'file' || glob && !matchesGlob(glob.includes('/') ? relative : row.name, glob)) continue;
      let content;
      try { content = await read(file); }
      catch (error) {
        if (!skippable.has(error.code || error.message)) throw error;
        continue;
      }
      bytes -= content.size;
      const capacity = limit - matches.length;
      const found = matchLines(content.text, pattern, regex, capacity + 1, Math.max(1, Math.min(50, Math.floor(deadline - performance.now()))));
      if (found.length > capacity) truncated = true;
      matches.push(...found.slice(0, capacity).map(row => ({ file, ...row })));
    }
  }
  return { path: input, matches, truncated: truncated || directories.length > 0 };
}
