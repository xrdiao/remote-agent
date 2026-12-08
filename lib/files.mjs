import { platformDriver, workspaceStorageApps } from '../server/agents/platform-catalog.mjs';
// Resolves file references from Cursor chats and reads them from the local disk.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN, pathKey, samePath, appUserDir, localFilePath } from './platform.mjs';
import { digest, readFileBytes, textFromBytes, writeVersionedText } from './versioned-text.mjs';
import { previewImageTypes, titleParts } from './shared-rules.mjs';

const TEXT_LIMIT = 512 * 1024;
const IMAGE_LIMIT = 8 * 1024 * 1024;
const IMAGE_TYPES = previewImageTypes;

function parseFolderUri(uri) {
  let url;
  try { url = new URL(uri); } catch { return null; }
  if (url.protocol !== 'file:') return null;
  let root;
  try { root = localFilePath(uri); } catch { return null; }
  if (!root) return null;
  return { host: null, root: root.length > path.parse(root).root.length ? root.replace(/\/+$/, '') : root };
}

const workspaceIdentity = workspace => `\0${pathKey(workspace.root)}`;

// A .code-workspace file lists every root. Relative paths are resolved from the file's folder.
function readCodeWorkspace(file, mtime, source) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
  const folders = Array.isArray(data.folders) ? data.folders : [];
  const base = path.dirname(file);
  const out = [];
  for (const folder of folders) {
    if (typeof folder?.uri === 'string') {
      const ws = parseFolderUri(folder.uri);
      if (ws) out.push({ ...ws, mtime, source, workspaceFile: file });
    } else if (typeof folder?.path === 'string') {
      if (/^vscode-remote:/i.test(folder.path)) continue;
      const root = path.isAbsolute(localFilePath(folder.path)) ? localFilePath(folder.path) : path.resolve(base, localFilePath(folder.path));
      out.push({ host: null, root: localFilePath(root), mtime, source, workspaceFile: file });
    }
  }
  return out;
}

function rootsFromWorkspaceJson(file, source) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const mtime = fs.statSync(file).mtimeMs;
  if (typeof data.folder === 'string') {
    const ws = parseFolderUri(data.folder);
    return ws ? [{ ...ws, mtime, source, workspaceFile: '' }] : [];
  }
  if (typeof data.workspace !== 'string') return [];
  const pointed = parseFolderUri(data.workspace);
  if (!pointed) return [];
  if (/\.code-workspace$/i.test(pointed.root) || /workspace\.json$/i.test(pointed.root)) {
    const roots = readCodeWorkspace(pointed.root, mtime, source);
    return roots;
  }
  return [{ ...pointed, mtime, source, workspaceFile: '' }];
}

// Every folder Cursor, Devin, or VS Code has opened, newest first. Each local path stays one entry.
export function workspaces() {
  const byId = new Map();
  for (const app of workspaceStorageApps) {
    const dir = path.join(appUserDir(app), 'workspaceStorage');
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      const file = path.join(dir, name, 'workspace.json');
      let rows = [];
      try { rows = rootsFromWorkspaceJson(file, app); } catch { continue; }
      for (const row of rows) {
        const id = workspaceIdentity(row);
        const prev = byId.get(id);
        if (!prev || row.mtime > prev.mtime) byId.set(id, { ...row, id, sources: [...new Set([...(prev?.sources || []), app])] });
        else if (!prev.sources.includes(app)) prev.sources.push(app);
      }
    }
  }
  return [...byId.values()].sort((a, b) => b.mtime - a.mtime);
}

function openedFolders(app) {
  const file = path.join(appUserDir(app), 'globalStorage', 'storage.json');
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
  const wins = data?.windowsState?.openedWindows;
  if (!Array.isArray(wins)) return [];
  const out = [];
  for (const win of wins) {
    const uri = typeof win?.workspace === 'string' ? win.workspace : typeof win?.folder === 'string' ? win.folder : '';
    if (!uri) continue;
    const pointed = parseFolderUri(uri);
    if (!pointed) continue;
    const windowName = path.posix.basename(pointed.root).replace(/\.code-workspace$/i, '');
    if (/\.code-workspace$/i.test(pointed.root) || /workspace\.json$/i.test(pointed.root)) {
      for (const folder of readCodeWorkspace(pointed.root, 0, app)) out.push({ ...folder, windowName });
      continue;
    }
    out.push({ ...pointed, source: app, workspaceFile: '', windowName: path.posix.basename(pointed.root) });
  }
  return out;
}

export function titleFolder(title, app) {
  if (/\[SSH: [^\]]+\]/.test(String(title || ''))) return null;
  if (IS_WIN) title = String(title || '').replace(/\s+\[(?:Administrator|Administer)\]$/i, '');
  const profile = platformDriver(app);
  const style = profile?.titleStyle;
  if (style === 'branded-editor') title = String(title || '').replace(new RegExp('\\s+-\\s+' + profile.userDir + '$'), '');
  if (style === 'named-shell') {
    const match = new RegExp('^(.*) - ' + profile.userDir + '(?: - .*)?$').exec(String(title || ''));
    if (match) return { name: match[1].trim() };
  }
  if (style === 'vscode') {
    const parts = String(title || '').replace(/\s+-\s+Visual Studio Code$/, '').split(' - ').map(s => s.trim()).filter(Boolean);
    if (parts[0] === 'Welcome' && parts.length > 1) return { name: parts[parts.length - 1] };
    return { name: (parts.length > 1 ? parts[parts.length - 1] : parts[0]) || '' };
  }
  const { title: clean } = titleParts(String(title || ''));
  const name = clean.split(style === 'branded-editor' ? / — | - / : ' — ').pop().replace(/^●\s*/, '').trim();
  return { name };
}

// Read the editor's own workspace, independently of its title and recent-folder storage.
export async function editorRoots(cdp, app) {
  const workspace = await cdp.evaluate(platformDriver(app)?.ignoreOwnedDesktopShell
    ? '(() => { const config = window.vscode?.context?.configuration?.(); return config?.desktopShellOwnsWindow ? null : config?.workspace || null; })()'
    : 'window.vscode?.context?.configuration?.()?.workspace || null');
  const uri = workspace?.uri || workspace?.configPath;
  if (!uri) return [];
  const folder = parseFolderUri(`${uri.scheme}://${uri.authority || ''}${encodeURIComponent(uri.path).replace(/%2F/g, '/')}`);
  if (!folder) return [];
  const source = platformDriver(app)?.workspaceStorage || app;
  if (workspace.configPath) return readCodeWorkspace(folder.root, 0, source);
  return [{ ...folder, source, workspaceFile: '' }];
}

// Folders belonging to the window that is open now. Same folder names stay separate by full path.
export function windowRoots(title, app, preferRoot = '') {
  const storageApp = platformDriver(app)?.workspaceStorage || app;
  const folder = titleFolder(title, app);
  if (!folder) return [];
  const { name } = folder;
  const samePlace = (w, root) => samePath(w.root || '', root || '');
  const sameName = (a, b) => IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b;
  const open = openedFolders(storageApp).filter(w => sameName(w.windowName, name));
  let matched = open.length ? open : workspaces().filter(w => sameName(path.posix.basename(localFilePath(w.root, IS_WIN)), name) && (w.sources || [w.source]).includes(storageApp));
  if (matched.length > 1 && !open.length) matched = [];
  if (preferRoot) {
    const known = workspaces().find(w => samePlace(w, preferRoot));
    const local = !known && fs.existsSync(preferRoot);
    if (known || local) {
      const pref = known || { host: null, root: preferRoot, source: storageApp, sources: [storageApp], workspaceFile: '', windowName: path.posix.basename(preferRoot), id: `\0${preferRoot}` };
      return [pref, ...matched.filter(w => !samePlace(w, pref.root))];
    }
  }
  return matched;
}

// Two folders can share a name. The label adds enough parent path to disambiguate it.
export function workspaceLabel(w, all = workspaces()) {
  const name = path.posix.basename(w.root) || w.root;
  const same = all.filter(x => path.posix.basename(x.root) === name);
  const parts = String(w.root || '').split(/[/\\]/).filter(Boolean);
  let detail = '';
  if (same.length > 1) {
    for (let n = 2; n <= parts.length; n++) {
      const tail = parts.slice(-n).join('/');
      const clash = same.some(x => x !== w && String(x.root || '').split(/[/\\]/).filter(Boolean).slice(-n).join('/') === tail);
      if (!clash) {
        detail = parts.slice(0, -1).slice(-(n - 1)).join('/');
        break;
      }
    }
    if (!detail) detail = w.root;
  }
  return { name, detail };
}

// Returns the size of a regular file, or null if it doesn't exist.
export async function fileSize(p) {
  try {
    const st = fs.statSync(p.replace(/^~(?=\/)/, os.homedir()));
    return st.isFile() ? st.size : null;
  } catch { return null; }
}

const expandedPath = p => p.replace(/^~(?=\/)/, os.homedir());

export function readImagePreview(p) {
  const image = IMAGE_TYPES[path.extname(p).toLowerCase()];
  if (!image) return null;
  const { bytes, st } = readFileBytes(expandedPath(p), { maxBytes: IMAGE_LIMIT, preview: true, singleLink: false, followLinks: true });
  if (st.size > IMAGE_LIMIT) throw new Error(`图片太大（${(st.size / 1048576).toFixed(1)} MB），请在电脑上看`);
  return { image: `data:${image};base64,${bytes.toString('base64')}`, size: st.size, truncated: false, editable: false };
}

export function readTextPreview(p, { maxBytes = TEXT_LIMIT, edit = false, followLinks = false, allowInvalid = false } = {}) {
  const file = expandedPath(p);
  const options = { maxBytes: Math.min(maxBytes, TEXT_LIMIT), preview: true, singleLink: false };
  let linked = false, data;
  try { data = readFileBytes(file, options); }
  catch (error) {
    if (error.code !== 'ELOOP' || !followLinks) throw error;
    linked = true;
    data = readFileBytes(file, { ...options, followLinks: true });
  }
  const { bytes, st, truncated } = data;
  let text, valid = true;
  try { text = textFromBytes(bytes, truncated); }
  catch (error) {
    if (!allowInvalid) throw error;
    if (bytes.includes(0)) throw new Error('二进制文件，不能预览', { cause: error });
    text = textFromBytes(bytes, truncated, { allowInvalid: true });
    valid = false;
  }
  const editable = edit && valid && !linked && !truncated;
  return { text, size: st.size, truncated, editable, ...(editable && { sha256: digest(bytes) }) };
}

// Longest local workspace that contains this file.
export function locateWritable(filePath, authorizedRoot) {
  const raw = String(filePath || '');
  let target;
  try {
    target = localFilePath(fs.realpathSync(localFilePath(raw.replace(/^~(?=\/)/, os.homedir()))));
  } catch { return null; }
  const comparedTarget = pathKey(target), found = [];
  for (const w of workspaces()) {
    try {
      const root = localFilePath(fs.realpathSync(localFilePath(w.root.replace(/^~(?=\/)/, os.homedir()))));
      if (authorizedRoot && !samePath(authorizedRoot, root)) continue;
      const comparedRoot = pathKey(root);
      if (comparedTarget === comparedRoot || comparedTarget.startsWith(comparedRoot.replace(/\/$/, '') + '/')) found.push({ host: null, path: target, root });
    } catch {}
  }
  if (!found.length) return null;
  return found.sort((a, b) => b.root.length - a.root.length)[0];
}

// The peer writer also uses this utility. Browser writes require a preview version.
export async function writeTextFile(p, text, { expected, requireVersion = false, maxBytes = TEXT_LIMIT } = {}) {
  if (requireVersion && !/^[a-f0-9]{64}$/.test(String(expected ?? ''))) {
    throw Object.assign(new Error('请重新打开文件后再保存'), { code: 'file_version_required' });
  }
  const local = p.replace(/^~(?=\/)/, os.homedir());
  try {
    const receipt = writeVersionedText(() => {
      if (!samePath(fs.realpathSync(local), local)) throw Object.assign(new Error('文件路径已变化'), { code: 'file_changed_before_write' });
      return local;
    }, text, { expected, max: Math.min(maxBytes, TEXT_LIMIT), singleLink: false });
    return requireVersion ? receipt : receipt.size;
  } catch (error) {
    if (['expected_sha256_mismatch', 'file_changed_before_write', 'file_changed_during_read', 'ENOENT',
      'regular_single_link_file_required', 'file_too_large', 'utf8_text_only'].includes(error.code) && requireVersion) {
      throw Object.assign(new Error('文件已在电脑上变化，无法保存旧版本'), { code: 'file_version_conflict' });
    }
    throw error;
  }
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'coverage', 'vendor', '__pycache__', '.venv', 'venv', 'target']);
// "src/a.py:12", "a.py#L12-20", "a.py (lines 3-9)" → path + first line.
export function parseRef(text) {
  let s = String(text).trim().replace(/^[`'"]+|[`'",;:.)]+$/g, '');
  let line = null;
  const m = /(?::(\d+)(?::\d+)?(?:-\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(s);
  if (m) { line = Number(m[1] || m[2]); s = s.slice(0, m.index); }
  return { p: /^file:\/\//i.test(s) ? localFilePath(s) : s, line };
}

const SEARCH_SKIP = new Set([...SKIP_DIRS, '.gradle']);
// Bare file name → full path under root. Bounded recursive search (depth ≤ 6,
// ~20000 entries); a bare name must have a single match in the search scope.
function findByBasename(root, ref) {
  const want = pathKey(path.basename(localFilePath(ref)));
  if (!want) return null;
  let found = null, ambiguous = false;
  let visited = 0;
  const walk = (dir, depth) => {
    if (depth > 6 || visited > 20000 || ambiguous) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (++visited > 20000) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SEARCH_SKIP.has(e.name) && !e.name.startsWith('.')) walk(full, depth + 1);
      } else if (e.isFile() && pathKey(e.name) === want) {
        if (found) { ambiguous = true; return; }
        found = full;
      }
    }
  };
  walk(root, 0);
  return ambiguous || visited > 20000 ? null : found;
}

// Resolves a chat file reference against a workspace purely on disk — for apps like
// Devin that have no quick-open to search by name: absolute path → root-relative →
// bounded basename search inside the workspace.
export async function resolveLocal(ws, refText) {
  let { p, line } = parseRef(refText);
  if (ws?.host || /^vscode-remote:/i.test(p)) throw new Error('请选择目标机器的 Remote Agent 打开该文件');
  p = localFilePath(p, IS_WIN);
  if (!p) throw new Error('不是文件路径');
  const hit = async q => {
    const size = await fileSize(q);
    return size == null ? null : { host: null, path: q, size, line };
  };
  const paths = path;
  const abs = paths.isAbsolute(p) || p.startsWith('~/');
  if (abs) {
    const found = await hit(p);
    if (found) return found;
  } else if (ws) {
    const found = await hit(paths.join(ws.root, p));
    if (found) return found;
    if (!p.includes(paths.sep)) {
      let local = null;
      try { local = findByBasename(fs.realpathSync(ws.root.replace(/^~(?=\/)/, os.homedir())), p); } catch {}
      if (local) {
        const found = await hit(local);
        if (found) return found;
      }
    }
  }
  throw new Error(`找不到文件（可能已被删除或移动）：${p}`);
}
