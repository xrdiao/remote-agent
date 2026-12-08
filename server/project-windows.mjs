import { agentDefinitions } from './agents/definitions.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../lib/auth.mjs';
import { IS_WIN, localFilePath, samePath } from '../lib/platform.mjs';
import { parseAgentRef } from '../lib/shared-rules.mjs';
import { readLibrary, sessionId, sessionLibraryKey, syncLibrarySessions, fusionSessionKey } from '../lib/session-library.mjs';
import { allFusionRuns } from './fusion/state.mjs';

const file = path.join(DATA_DIR, 'project-windows.json');
const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { idleMinutes: 30, enabled: true, windows: {}, sessions: {} };
for (const row of Object.values(saved.windows)) if (!row.host) row.root = localFilePath(row.root);
for (const row of Object.values(saved.sessions)) if (!row.host) row.workspace = localFilePath(row.workspace);
const unsupportedReason = 'Windows 暂不支持自动回收项目窗口';
const key = (app, id) => app + ':' + String(id).replace(/^(cursor|devin|codex):/, '');
const persist = () => { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(file, JSON.stringify(saved), { mode: 0o600 }); };

export function fusionTargets() {
  const sessions = new Set(), mainSessions = new Set();
  for (const run of allFusionRuns({ removed: true })) for (const binding of run.bindings) {
    if (!binding.threadId || binding.role === 'main' && run.removedAt) continue;
    const key = fusionSessionKey(binding.app, binding.threadId, binding.windowId);
    (binding.role === 'main' ? mainSessions : sessions).add(key);
  }
  return { sessions, mainSessions };
}
export function storedProjectSession(app, value) {
  const id = sessionId(app, value), state = readLibrary()[app]?.[id];
  if (state?.archived || state?.deleted) return null;
  const cacheKey = app + ':' + id, row = saved.sessions[cacheKey];
  if (row && !row.host && projectMissing(row.workspace)) {
    delete saved.sessions[cacheKey];
    persist();
    return null;
  }
  return row && { ...sessionMetadata(row), dormant: !!saved.windows[key(app, row.ownerWindow)]?.closed };
}

function sessionMetadata(row) {
  const { busy, running, waiting, waitingText, waitingKind, pending, run, statusKnown, ...metadata } = row;
  return metadata;
}

function projectMissing(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) return false;
  try { return !fs.statSync(root).isDirectory(); }
  catch (error) { return ['ENOENT', 'ENOTDIR'].includes(error.code); }
}
export function projectSessionIds(app) {
  return Object.entries(saved.sessions).filter(([k, row]) => k.startsWith(app + ':') && !row.host).map(([k]) => k.slice(app.length + 1));
}
export function reconcileSessionCatalog(app, catalog) {
  const confirmedRoot = agentDefinitions[app]?.ui?.project?.requireConfirmedRoot;
  const states = new Map(catalog.rows.map(row => [sessionId(app, row.id), row.archived ? 'archived' : 'active']));
  const times = new Map(catalog.rows.filter(row => row.at != null).map(row => [sessionId(app, row.id), row.at]));
  for (const value of catalog.removed || []) {
    const id = sessionId(app, value), at = catalog.removedAt?.[value];
    if (at != null && at < (times.get(id) || 0)) continue;
    states.set(id, 'deleted');
    if (at != null) times.set(id, at);
  }
  if (catalog.complete) for (const id of projectSessionIds(app)) if (!states.has(id)) states.set(id, 'deleted');
  const synchronized = syncLibrarySessions(app, states, times);
  let changed = false;
  for (const row of catalog.rows) {
    const id = sessionId(app, row.id), k = app + ':' + id;
    const previous = saved.sessions[k];
    if (!row.workspace || row.host || confirmedRoot && !row.workspaceConfirmed) continue;
    if (!readLibrary()[app]?.[id]?.favorite && !(confirmedRoot && previous?.workspaceConfirmed)) continue;
    if (previous && samePath(previous.workspace, row.workspace) && !previous.host && (!confirmedRoot || previous.workspaceConfirmed)) continue;
    saved.sessions[k] = { ...(previous && sessionMetadata(previous)), id: previous?.id || row.id, workspace: localFilePath(row.workspace), host: '',
      ...(confirmedRoot ? { workspaceConfirmed: true } : {}) };
    changed = true;
  }
  for (const [id, state] of states) if (state === 'deleted' && readLibrary()[app]?.[id]?.deleted && saved.sessions[app + ':' + id]) {
    delete saved.sessions[app + ':' + id];
    changed = true;
  }
  if (changed) persist();
  return synchronized || changed;
}
export function catalogSessions(app, rows, currentWindow) {
  if (agentDefinitions[app]?.ui?.sessionLibraryByTransport) {
    const group = readLibrary()[app];
    return rows.flatMap(row => {
      if (row.ui) return [row];
      const libraryKey = sessionLibraryKey(app, row.id, currentWindow);
      const saved = group?.[libraryKey];
      return !libraryKey || saved?.archived || saved?.deleted ? [] : [{ ...row, libraryKey }];
    });
  }
  const confirmedRoot = agentDefinitions[app]?.ui?.project?.requireConfirmedRoot;
  rows = rows.filter(row => {
    const state = readLibrary()[app]?.[sessionId(app, row.id)];
    return row.ui || !state?.archived && !state?.deleted;
  });
  let changed = false;
  for (const row of rows) {
    if (row.ui || row.dormant) continue;
    const id = sessionId(app, row.id);
    const win = /^(?:project|thread):/.test(row.id) ? parseAgentRef(row.id).windowId : currentWindow;
    const previous = saved.sessions[app + ':' + id];
    const root = confirmedRoot
      ? (row.workspaceConfirmed ? row.workspace : (row.projectless ? '' : previous?.workspaceConfirmed && previous.workspace))
      : row.workspace || saved.windows[key(app, win)]?.root;
    if (!id || !root || row.host) continue;
    const value = { ...sessionMetadata(row), workspace: localFilePath(root), ownerWindow: win, id: row.id,
      ...(confirmedRoot ? { workspaceConfirmed: true } : {}) };
    if (JSON.stringify(saved.sessions[app + ':' + id]) !== JSON.stringify(value)) { saved.sessions[app + ':' + id] = value; changed = true; }
  }
  const ids = new Set(rows.map(row => sessionId(app, row.id)));
  const dormant = [], missing = new Map();
  for (const [k, row] of Object.entries(saved.sessions)) {
    const id = sessionId(app, row.id);
    if (!k.startsWith(app + ':') || ids.has(id) || !saved.windows[key(app, row.ownerWindow)]?.closed) continue;
    if (!missing.has(row.workspace)) missing.set(row.workspace, !row.host && projectMissing(row.workspace));
    if (readLibrary()[app]?.[id]?.deleted || missing.get(row.workspace)) {
      delete saved.sessions[k];
      changed = true;
    } else if (!readLibrary()[app]?.[id]?.archived) {
      dormant.push({ ...sessionMetadata(row), current: false, running: false, dormant: true, window: path.basename(row.workspace) });
    }
  }
  if (changed) persist();
  const workers = fusionTargets().sessions;
  return [...rows, ...dormant].filter(row => !workers.has(fusionSessionKey(app, row.id, currentWindow)));
}

export function projectWindowSettings() {
  return { supported: false, reason: IS_WIN ? unsupportedReason : '后台协议无需回收编辑窗口',
    enabled: false, idleMinutes: saved.idleMinutes, windows: [] };
}
