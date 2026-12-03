import { devinSource, nativeTargets, nativeWindowAt, nativeSessionCatalog } from './native-windows.mjs';
import { windowName } from '../lib/notify.mjs';
import { allFusionRuns, fusionSummary, FUSION_ACTIVE } from './fusion/state.mjs';
import { readLibrary, sessionId, rememberSessionStatuses, storedSessionStatus } from '../lib/session-library.mjs';
import { IS_WIN, samePath, localFilePath, pathKey } from '../lib/platform.mjs';
import { editorRoots, workspaceLabel } from '../lib/files.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { storedProjectSession, fusionTargets } from './project-windows.mjs';
import { openCode } from './opencode/state.mjs';
import { codexBackend, CODEX_BACKEND } from './codex/state.mjs';
import { adapter as codexAdapter } from './apps/codex.mjs';
import { Cdp } from './cdp.mjs';
import { helpersCall } from './page/build.mjs';
import { claudeOverview, claudePreview, refreshClaudeOverview, settleClaudeOverview } from './claude/overview.mjs';

const APP = { cursor: 'Cursor', codex: 'Codex', devin: 'Devin' };
const FUSION_RECENT_MS = 24 * 3600 * 1000;
const projectId = (app, root, host, windowId) => JSON.stringify([app, host || '', root ? pathKey(root, !host) : windowId]);

function codexCardState(native, backend, hasWriter) {
  if (!native || native.statusKnown === false) return backend || native;
  if (!backend || backend.statusKnown === false) return native;
  if (hasWriter) return backend;
  if (native.nativeOwner) return native;
  const a = native.run, b = backend.run;
  if (a?.startedAt && b?.startedAt && a.startedAt !== b.startedAt) return a.startedAt > b.startedAt ? native : backend;
  if (a?.id && a.id === b?.id && a.status !== b.status) {
    if (a.completedAt && !b.completedAt) return native;
    if (b.completedAt && !a.completedAt) return backend;
  }
  if (native.busy || native.waiting) return native;
  if (!!a !== !!b) return a ? native : backend;
  return (native.observedAt || 0) >= (backend.observedAt || 0) ? native : backend;
}

// Cursor's native header list is global to the application, not a list of
// threads owned by the renderer that returned it. Empty URI can also mean an
// unresolved workspace identifier; only explicit projectless proves empty.
function cursorWindowRank(roots, native, workspace, host) {
  if (!workspace) return roots.length ? 0 : native?.projectless === true ? 2 : 1;
  return native?.workspaceConfirmed === true && native.projectless !== true
    && (native.host || '') === host && samePath(native.workspace, workspace, !host)
    && roots.some(root => (root.host || '') === host && samePath(root.root, workspace, !host)) ? 2 : 0;
}

// MCP accepts exact current window/thread bindings. Cached Cursor roots can
// survive a workspace switch, so read the roots and directory per renderer.
async function readMcpCursorWindows() {
  const cursorWindows = new Map();
  await Promise.all(nativeTargets().filter(win => win.app === 'cursor').map(async win => {
    const source = nativeWindowAt(win.ws);
    if (!source) return;
    try {
      await source.connect();
      const [roots, catalog] = await Promise.all([
        editorRoots(source.cdp, 'cursor'),
        source.cdp.evaluate(helpersCall("nativeSessionInfo('cursor', '', 'list')"), { timeout: 8000 }),
      ]);
      if (Array.isArray(roots) && Array.isArray(catalog) && nativeWindowAt(win.ws) === source
          && nativeTargets().some(target => target.app === 'cursor' && target.ws === win.ws
            && (target.pageId || target.id) === (win.pageId || win.id)))
        cursorWindows.set(win.pageId || win.id, { roots, catalog, source });
    } catch { /* Unverified windows can only contribute dormant historical rows. */ }
  }));
  return cursorWindows;
}

export async function mcpOverviewSnapshot(deviceId, app, { threadId, allowSession, ownerProbes, exactBackend } = {}) {
  const [cursorWindows] = await Promise.all([
    !app || app === 'cursor' ? readMcpCursorWindows() : null,
    exactBackend && app === 'codex' && threadId && codexBackend.canAccess(threadId, deviceId) ? codexBackend.discoverThread(threadId)
      : !app || app === 'codex' ? refreshCodexOverview(threadId, deviceId) : null,
  ]);
  const snapshot = overviewSnapshot(deviceId, undefined, cursorWindows);
  snapshot.sessions = snapshot.sessions.filter(row => row.app !== 'codex' || codexBackend.canAccess(row.threadId, deviceId));
  if (exactBackend || app && app !== 'codex' || !nativeTargets().some(win => win.app === 'codex')) return snapshot;

  // Use the current desktop connection in MCP while keeping phone directory keys stable.
  const backendRows = snapshot.sessions.filter(row => row.app === 'codex' && row.windowId === CODEX_BACKEND
    && (!threadId || row.threadId === threadId) && !codexBackend.phoneControl(row.threadId)
    && (!allowSession || allowSession(row)));
  const owners = new Map();
  await Promise.all(backendRows.map(async row => {
    const probe = codexAdapter.backendOwner(row.threadId, false);
    ownerProbes?.set(row.threadId, probe);
    const owner = await probe.catch(() => null);
    if (owner?.role === 'owner' && owner.cwd && samePath(owner.cwd, row.workspace) && nativeTargets().some(target => target.app === 'codex'
        && target.pageId === owner.pageId && target.ws === owner.chatWs)) owners.set(row.threadId, owner);
  }));
  if (!owners.size) return snapshot;
  snapshot.sessions = snapshot.sessions.flatMap(row => {
    const owner = row.app === 'codex' && !row.host && owners.get(row.threadId);
    if (!owner) return [row];
    return row.windowId === CODEX_BACKEND ? [{ ...row, windowId: owner.pageId, readOnly: false, codexOwner: owner }] : [];
  });
  return snapshot;
}

export async function refreshCodexOverview(threadId, deviceId) {
  try {
    if (threadId) {
      if (codexBackend.canAccess(threadId, deviceId)) await codexBackend.discoverThread(threadId);
    }
    else await codexBackend.refreshDirectory();
  } catch { /* The independent desktop directory remains available. */ }
}

function liveCodexCatalog(now) {
  const catalog = nativeSessionCatalog('codex');
  return catalog?.observedAt >= now - 15_000 && nativeTargets().some(win =>
    win.app === 'codex' && nativeWindowAt(win.ws)?.cdp?.ws?.readyState === 1)
    ? { observedAt: catalog.observedAt, rows: new Map(catalog.rows.map(row => [sessionId('codex', row.id), row])) } : null;
}

// Task owners read headless sessions through their own adapter, so only the
// phone's overview (or an exact selection) adds them here.
export function overviewSnapshot(deviceId, selection, cursorWindows = null, { headless = false } = {}) {
  const now = Date.now(), projects = new Map(), collected = new Map(), excluded = fusionTargets(), errors = [];
  const selectedApp = String(selection?.win || '').split(':')[0], selectedThread = selection?.threadId;
  let pendingWindows = 0;
  for (const win of nativeTargets()) {
    if (selection && win.app !== selectedApp) continue;
    const windowId = win.pageId || win.id;
    if (excluded.windows.has(win.app + ':' + windowId.replace(/^(cursor|devin|codex):/, ''))) continue;
    const source = nativeWindowAt(win.ws), snap = source?.snapshot;
    const cursorLive = win.app === 'cursor' ? cursorWindows?.get(windowId) : null;
    const cursorVerified = cursorLive?.source === source && !!cursorLive;
    const roots = cursorVerified ? cursorLive.roots : source?.roots;
    const catalog = nativeSessionCatalog(win.app);
    if (!roots) {
      if (source?.rootsError) errors.push({ app: win.app, windowId, error: source.rootsError });
      else pendingWindows++;
      continue;
    }
    if (!catalog) pendingWindows++;
    const id = win.app === 'codex' ? 'codex' : win.id;
    for (const root of roots.length ? roots : [{ root: '', host: '' }]) {
      const workspace = localFilePath(root.root, !root.host && IS_WIN), host = root.host || '', key = projectId(win.app, workspace, host, windowId);
      if (!projects.has(key)) projects.set(key, { projectId: key, win: id, windowId, app: win.app, workspace, host,
        project: workspace ? path.posix.basename(workspace) || workspace : windowName(win.title, APP[win.app]), loading: !catalog });
    }
    const rows = new Map((catalog?.rows || []).map(row => [sessionId(win.app, row.id), row]));
    const local = new Map(((cursorVerified ? cursorLive.catalog : source.catalog) || []).map(row => [sessionId(win.app, row.id), row]));
    const workspaceIds = new Set([...local.keys()].map(id => rows.get(id)?.workspaceId).filter(Boolean));
    const belongs = row => row.workspace
      ? roots.some(root => (root.host || '') === (row.host || '') && samePath(root.root, row.workspace, !row.host))
      : !!row.workspaceId && workspaceIds.has(row.workspaceId);
    const projectRows = new Map([...rows].filter(([key, row]) => (!selection || key === selectedThread)
      && (belongs(row) || win.app === 'devin' && row.workspace && !row.host || win.app === 'cursor' && row.workspace)));
    for (const [key, row] of local) if ((!selection || key === selectedThread) && (belongs(row) || win.app === 'cursor'))
      projectRows.set(key, { ...rows.get(key), ...row, lastUsed: row.lastUsed || rows.get(key)?.lastUsed || 0 });
    for (const state of source.overviewStates(selectedThread)) {
      const key = sessionId(win.app, state.thread), row = projectRows.get(key), known = rows.get(key) || local.get(key);
      // A Codex window can run a session that belongs to a different open project.
      const backend = win.app === 'codex' && !state.host && codexBackend.records.get(key);
      const matchesBackend = backend && state.workspace && samePath(backend.cwd, state.workspace);
      if (row || matchesBackend || key === sessionId(win.app, snap?.chat?.thread) && (!known?.workspace || belongs(known))) {
        const previous = row || (matchesBackend ? known : null);
        const value = { ...previous, ...state, id: key, title: state.title || previous?.title || '',
          lastUsed: state.lastUsed || previous?.lastUsed || 0 };
        if (win.app === 'codex' && state.run && state.run.status !== 'unknown') value.statusKnown = true;
        if (win.app === 'cursor' && known?.workspaceConfirmed) value.workspace = known.workspace;
        projectRows.set(key, value);
      }
    }
    for (const [key, row] of projectRows) {
      if (win.app === 'devin' && !rows.has(key) && catalog?.removed?.includes(key)) continue;
      const record = readLibrary()[win.app]?.[key];
      if (!key || row.archived || record?.archived || record?.deleted || excluded.sessions.has(win.app + ':' + key)
          || win.app === 'codex' && (codexBackend.phoneControl(key) || !row.host && codexBackend.archivedThreads.has(key))) continue;
      const s = { ...row, busy: row.busy ?? row.running };
      const saved = win.app === 'cursor' && !row.workspace && !row.projectless && storedProjectSession('cursor', key);
      const fallback = win.app === 'cursor' ? (saved?.workspaceConfirmed ? saved.workspace : '') : (roots.length === 1 ? roots[0].root : '');
      const nativeCursor = win.app === 'cursor' ? local.get(key) : null;
      const workspace = localFilePath(nativeCursor?.workspaceConfirmed ? nativeCursor.workspace
        : nativeCursor?.projectless === true ? '' : row.workspace || fallback, !row.host && IS_WIN);
      const host = nativeCursor?.workspaceConfirmed ? nativeCursor.host || '' : row.host || '';
      const cursorOwner = win.app === 'cursor' ? cursorWindowRank(roots, nativeCursor, workspace, host) : 0;
      const cursorControlReady = cursorVerified && cursorOwner === 2 && !host
        && (!workspace || roots.length === 1);
      const idleScope = win.app === 'cursor' && s.cursorEmptyIdle;
      const cursorEmptyIdle = !!idleScope?.workspace && !s.busy && !s.waiting && !s.run && s.thread === key
        && host === idleScope.host && samePath(idleScope.workspace, workspace, !host) && belongs(idleScope)
        && source.cdp.ws?.readyState === 1 && source.readRevision === source.revision && source.updatedAt > 0;
      const project = projectId(win.app, workspace, host, windowId);
      if (!projects.has(project)) projects.set(project, { projectId: project, win: id, windowId, app: win.app,
        workspace, host, project: path.posix.basename(workspace) || workspace || windowName(win.title, APP[win.app]), loading: false });
      const cachedPreview = source.previews.get(key);
      const preview = key !== sessionId(win.app, snap?.chat?.thread) || cachedPreview?.at >= source.updatedAt ? cachedPreview?.value : null;
      const value = {
        win: id, windowId, threadId: key, app: win.app, projectId: project, title: record?.title || s.title || '未命名会话',
        busy: !!s.busy, waiting: s.waitingKind === 'question' ? 'q:' : s.waiting || '',
        waitingText: s.waitingText || '', last: preview?.available ? preview.last : s.last || '',
        run: s.run || null, statusKnown: s.statusKnown ?? (!!s.busy || !!s.waiting || !!s.run || cursorEmptyIdle),
        observedAt: s.observedAt || source.updatedAt || 0,
        ...(win.app === 'codex' ? { nativeOwner: !!s.nativeOwner } : {}),
        startedAt: s.busy ? (s.run?.startedAt || (Number.isFinite(s.runAt) ? s.runAt : Number.isFinite(s.generation?.start) ? s.generation.start : 0)) : 0,
        tasks: s.tasks?.total > 0 ? { done: s.tasks.done, total: s.tasks.total, current: s.tasks.current || '' } : null,
        actions: s.actions || [], devin: !!s.devin, changed: s.changed || 0, acceptAll: !!s.acceptAll, changes: s.changes || null, lastUsed: Number.isFinite(s.lastUsed) ? s.lastUsed : 0,
        favorite: record?.favorite === true, lastMessageAt: Number(record?.lastMessageAt) || 0,
        workspace, host,
        ...(win.app === 'cursor' && cursorWindows ? { dormant: !cursorControlReady } : {}),
      };
      if (win.app === 'devin' && value.statusKnown && s.busy === false && value.run?.status === 'unknown') value.run = null;
      // A Cursor thread has one native identity across all windows. Other
      // apps keep their existing project/transport-specific identity.
      const identity = JSON.stringify([win.app === 'cursor' ? 'cursor' : project, key]), previous = collected.get(identity);
      const quality = Number(!!s.run && s.run.status !== 'unknown') * 4 + Number(!!s.run) * 2
        + Number(win.app === 'cursor' && cursorVerified ? nativeCursor?.current === true
          : key === sessionId(win.app, snap?.chat?.thread));
      const owner = win.app === 'codex' ? Number(!!s.nativeOwner) : win.app === 'devin'
        ? Number(key.startsWith('acp/devin-cli/') ? !!source.devinCatalog?.get(key)?.workspace : local.has(key) || source.devinCatalog?.has(key))
        : win.app === 'cursor' ? (cursorWindows ? cursorControlReady ? 4 : cursorVerified ? cursorOwner : -1 : cursorOwner)
        : Number(belongs({ ...row, workspace }));
      if (!previous || owner > previous.owner || owner === previous.owner && ((s.run?.startedAt || 0) > (previous.value.run?.startedAt || 0)
        || (s.run?.startedAt || 0) === (previous.value.run?.startedAt || 0)
          && (quality > previous.quality || quality === previous.quality && source.updatedAt > previous.updatedAt)))
        collected.set(identity, { value, quality, owner, updatedAt: source.updatedAt });
    }
  }
  const api = !selection || selectedApp === 'opencode' ? openCode.overview(selectedThread) : { windows: [], sessions: [] };
  if (selection ? selectedApp === 'claude' : headless) {
    const claude = claudeOverview(deviceId, selectedThread);
    api.windows.push(...claude.windows);
    api.sessions.push(...claude.sessions);
  }
  const records = !selection ? codexBackend.records.values() : selectedApp === 'codex' ? [codexBackend.records.get(selectedThread)].filter(Boolean) : [];
  const backendStates = new Map(codexBackend.states(selectedThread).map(row => [row.thread, row]));
  const codexDirectory = liveCodexCatalog(now);
  for (const row of records) {
    const record = readLibrary().codex?.[row.id];
    if (record?.archived || record?.deleted || excluded.sessions.has('codex:' + row.id) || !codexBackend.canAccess(row.id, deviceId)) continue;
    const workspace = localFilePath(row.cwd), key = projectId('codex', workspace, '', CODEX_BACKEND);
    const desktop = collected.get(JSON.stringify([key, row.id]))?.value;
    collected.delete(JSON.stringify([key, row.id]));
    const backend = backendStates.get(row.id), writer = codexBackend.hasWriter(row.id);
    let state = codexCardState(desktop, backend, writer);
    const native = codexDirectory?.rows.get(row.id);
    if (!writer && !state?.statusKnown && row.status?.type === 'active') {
      const flags = row.status.activeFlags || [];
      state = { busy: true, waiting: flags.includes('waitingOnUserInput') ? 'q:' : flags.includes('waitingOnApproval') ? 'approval' : '',
        statusKnown: true, observedAt: codexBackend.directoryAt };
    }
    if (!writer && !state?.statusKnown && !state?.busy && !state?.waiting && !state?.run
        && ['active', 'idle'].includes(native?.nativeStatus) && !native.archived && !native.host && samePath(native.workspace, workspace))
      state = { busy: native.running, waiting: native.waiting, statusKnown: true, observedAt: codexDirectory.observedAt };
    const question = writer ? {} : codexAdapter.backendQuestionState(row.id);
    const win = { projectId: key, win: 'codex', windowId: CODEX_BACKEND, app: 'codex', workspace, host: '', project: path.basename(workspace) };
    api.windows.push(win);
    const waiting = state?.waitingKind === 'question' ? 'q:' : state?.waiting || question.waiting;
    api.sessions.push({ ...win, threadId: row.id, title: row.title, busy: !!state?.busy, waiting, waitingText: state?.waitingText || question.waitingText,
      nativeSource: row.source, nativeThreadSource: row.threadSource, nativeProjectId: row.projectId, readOnly: !codexBackend.canWrite(row.id),
      last: state?.last || '', run: state?.run || null, observedAt: state?.observedAt || 0, statusKnown: !!state?.statusKnown || !!waiting,
      statusUnloaded: !state?.statusKnown && !state?.busy && !waiting && !state?.run
        && native?.nativeStatus !== 'systemError' && (!backend || backend.statusUnloaded === true),
      startedAt: state?.busy ? state.run?.startedAt || state.startedAt || state.generation?.start || 0 : 0,
      tasks: state?.tasks || null, actions: [], changed: 0, lastUsed: row.updatedAt * 1000 });
  }
  for (const row of api.windows) projects.set(row.projectId, row);
  const windows = [...projects.values()];
  const locationKey = row => JSON.stringify([row.host || '', pathKey(row.workspace, !row.host)]);
  const byLocation = new Map(windows.filter(row => row.workspace)
    .map(row => [locationKey(row), { root: row.workspace, host: row.host || '' }]));
  const locations = [...byLocation.values()];
  for (const row of windows.filter(row => row.workspace)) {
    const location = byLocation.get(locationKey(row));
    const label = workspaceLabel(location, locations);
    row.project = [label.name, label.detail].filter(Boolean).join(' · ');
  }
  const sessions = [...collected.values()].map(({ value }) => ({ ...value, project: projects.get(value.projectId)?.project
    || path.posix.basename(value.workspace) || '项目' }));
  for (const row of api.sessions) {
    const record = readLibrary()[row.app]?.[row.threadId];
    sessions.push({ ...row, project: projects.get(row.projectId)?.project || row.project,
      title: record?.title || row.title, favorite: record?.favorite === true,
      lastMessageAt: Math.max(Number(record?.lastMessageAt) || 0, row.lastMessageAt || 0),
      dormant: row.app === 'opencode' && !openCode.connected });
  }
  const present = new Set(sessions.map(s => s.app + ':' + s.threadId));
  for (const app of Object.keys(APP)) {
    if (selection && app !== selectedApp) continue;
    const rows = new Map((nativeSessionCatalog(app)?.rows || []).map(row => [sessionId(app, row.id), row]));
    const library = readLibrary()[app] || {};
    for (const [id, record] of selection ? [[selectedThread, library[selectedThread]]] : Object.entries(library)) {
      if (!record?.favorite || record.archived || record.deleted || present.has(app + ':' + id) || rows.get(id)?.archived
          || app === 'codex' && codexBackend.archivedThreads.has(id)
          || excluded.sessions.has(app + ':' + id)) continue;
      const saved = storedProjectSession(app, id);
      const native = rows.get(id), row = { ...saved, ...native };
      const dormant = app !== 'codex' || !row.workspace || !codexAdapter.backendThread(id, row.host || '');
      const statusKnown = !dormant && typeof native?.running === 'boolean';
      sessions.push({ win: app, windowId: saved?.ownerWindow || app, threadId: id, app,
        projectId: projectId(app, localFilePath(row.workspace, !row.host && IS_WIN), row.host || '', saved?.ownerWindow || app),
        project: row.workspace ? path.posix.basename(localFilePath(row.workspace, !row.host && IS_WIN)) : '项目', title: record.title || row.title || '未命名会话',
        workspace: row.workspace || '', host: row.host || '', dormant, busy: statusKnown && native.running, waiting: '', waitingText: '', last: row.last || '',
        run: null, statusKnown, startedAt: 0, tasks: null, actions: [], devin: app === 'devin', changed: 0, acceptAll: false, changes: null,
        lastUsed: Number(row.lastUsed) || 0, favorite: true, lastMessageAt: Number(record.lastMessageAt) || 0 });
    }
  }
  const localPaths = new Map();
  for (const row of sessions) {
    if (row.host || !path.isAbsolute(row.workspace)) continue;
    const key = pathKey(row.workspace);
    if (!localPaths.has(key)) {
      try { localPaths.set(key, !fs.statSync(row.workspace).isDirectory()); }
      catch (error) { localPaths.set(key, ['ENOENT', 'ENOTDIR'].includes(error.code)); }
    }
    if (localPaths.get(key)) {
      row.workspaceMissing = true;
      if (cursorWindows && row.app === 'cursor') row.dormant = true;
    }
  }
  rememberSessionStatuses(sessions);
  for (const row of sessions) {
    const previous = storedSessionStatus(row.app, row.threadId, row.host || '');
    // A persisted terminal is useful history, but a cached idle or active status does not
    // prove what an unavailable native connection is doing now.
    row.lastActivityAt = Math.max(...[row.lastMessageAt, row.run?.startedAt, previous?.lastActivityAt ?? previous?.run?.startedAt]
      .filter(at => Number.isFinite(at) && at > 0 && at <= now), 0);
    // v538: an unreachable or unknown row shows its last observed status, except a
    // Codex row that was last seen running or waiting (that cannot be inferred).
    if (!previous || !(row.dormant || row.statusKnown === false || row.run?.status === 'unknown')) continue;
    if (row.app === 'codex' && (previous.busy || previous.waiting || previous.run?.status === 'running')) continue;
    Object.assign(row, { busy: previous.busy, waiting: previous.waiting, run: previous.run,
      statusKnown: true, cachedStatusAt: previous.at, startedAt: previous.run?.startedAt || 0 });
  }
  const fusion = selection ? [] : allFusionRuns()
    .filter(run => FUSION_ACTIVE.includes(run.status) || ['awaiting_user', 'blocked'].includes(run.status) || now - run.updated < FUSION_RECENT_MS)
    .sort((a, b) => b.updated - a.updated).slice(0, 8).map(fusionSummary);
  return { os: process.platform, now, ready: pendingWindows === 0 && errors.length === 0,
    partial: (pendingWindows > 0 || errors.length > 0) && windows.length > 0,
    pendingWindows, errors, windows, sessions, fusion };
}

export const refreshHeadlessOverview = refreshClaudeOverview;

export function overviewSession(deviceId, { win, windowId, threadId }, { metadataOnly = false } = {}) {
  const sessions = overviewSnapshot(deviceId, { win, threadId }).sessions;
  let session = sessions.find(row => row.win === win && row.windowId === windowId && row.threadId === threadId);
  if (!session && String(win).split(':')[0] === 'cursor') {
    const matches = sessions.filter(row => row.app === 'cursor' && row.threadId === threadId && !row.dormant);
    if (matches.length === 1) [session] = matches;
  }
  if (!session || !metadataOnly && session.app === 'codex' && !codexBackend.canAccess(threadId, deviceId))
    throw new Error('会话已从目录移除，请刷新概览');
  const target = nativeTargets().find(row => row.app === session.app && (row.pageId || row.id) === session.windowId);
  return { session, target };
}

export async function overviewPreview(deviceId, { win, windowId, threadId }) {
  if (win === 'codex') await refreshCodexOverview(threadId, deviceId);
  if (win === 'claude') await settleClaudeOverview(threadId);
  const { session, target } = overviewSession(deviceId, { win, windowId, threadId });
  if (session.app === 'codex' && !session.host && (windowId === CODEX_BACKEND || codexAdapter.backendThread(threadId, session.host))) {
    let chat;
    try {
      const thread = await codexBackend.read(threadId);
      if (!samePath(localFilePath(thread.cwd), session.workspace)) throw new Error('Codex 原生会话项目已变化');
      chat = codexBackend.chat(threadId, 60, thread);
    } catch (error) {
      const owner = await codexAdapter.backendOwner(threadId, false);
      if (!owner || codexBackend.phoneControl(threadId)) throw error;
      const cdp = new Cdp(owner.chatWs);
      try {
        await cdp.connect();
        const value = await cdp.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(threadId)}, 'preview')`));
        if (value.status) rememberSessionStatuses([{ ...value.status, app: 'codex', threadId }]);
        return { ...value, win, windowId, threadId };
      } finally { cdp.close(); }
    }
    const start = chat.items.findLastIndex(row => row.k === 'human');
    const question = codexAdapter.backendQuestionState(threadId);
    rememberSessionStatuses([{ app: 'codex', threadId, busy: chat.busy, waiting: chat.waiting || question.waiting, run: chat.run }]);
    const turn = chat.items.slice(Math.max(0, start));
    const text = turn.filter(row => ['human', 'assistant'].includes(row.k)).map(row => row.t).join('\n\n').slice(-600);
    return { win, windowId, threadId, available: true, last: (chat.items.findLast(row => row.k === 'assistant')?.t || '').slice(-600), text,
      model: chat.model, effort: chat.effort, tasks: chat.tasks,
      tools: turn.filter(row => row.k === 'tool').slice(-3).map(row => ({ id: row.i, label: row.t.slice(0, 240), state: row.status === 'completed' ? 'done' : row.status === 'failed' ? 'error' : 'run' })) };
  }
  if (session.app === 'opencode') {
    await openCode.connect();
    await Promise.all([openCode.loadMessages(threadId), openCode.loadTasks(threadId)]);
    const rows = openCode.messageRows(threadId);
    const turn = rows.findLastIndex(row => row.info.role === 'user' && [...row.parts.values()].some(part => part.type === 'text' && !part.synthetic && part.text?.trim()));
    const chat = openCode.chat(threadId, { rows: rows.slice(Math.max(0, turn)), tools: new Set() });
    rememberSessionStatuses([{ app: 'opencode', threadId, busy: chat.busy,
      waiting: chat.waiting === 'question' ? 'q:' : chat.waiting, run: openCode.overviewRun(threadId, rows), statusKnown: openCode.connected }]);
    const text = chat.items.filter(row => ['human', 'assistant'].includes(row.k)).map(row => row.t).join('\n\n').slice(-600);
    return { win, windowId, threadId, available: true,
      last: (chat.items.findLast(row => row.k === 'assistant')?.t || '').slice(-600), text,
      model: chat.model, effort: chat.effort, tasks: chat.tasks,
      tools: chat.items.filter(row => row.k === 'tool').slice(-3).map(row => ({ id: row.i, label: row.t.slice(0, 240),
        state: row.status === 'error' ? 'error' : row.status === 'completed' ? 'done' : 'run' })) };
  }
  if (session.app === 'claude') {
    const { status, preview } = await claudePreview(deviceId, threadId, session.workspace);
    rememberSessionStatuses([status]);
    return { win, windowId, threadId, ...preview };
  }
  if (session.dormant) return { win, windowId, threadId, available: false, last: '', text: '' };
  const source = session.app === 'devin' && !session.host && session.workspace
    ? await devinSource(threadId, windowId, { root: session.workspace }) : target && nativeWindowAt(target.ws);
  if (!source) return { win, windowId, threadId, available: false, last: '', text: '' };
  const value = await source.preview(threadId, session);
  return { win, windowId, threadId, available: value.available, last: value.last || '', text: value.text || '',
    model: value.model || '', effort: value.effort || '', tasks: value.tasks || null, tools: value.tools || [] };
}
