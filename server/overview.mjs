import { nativeTargets, nativeWindowAt, nativeSessionCatalog } from './native-windows.mjs';
import { windowName } from '../lib/notify.mjs';
import { allFusionRuns, fusionSummary, FUSION_ACTIVE } from './fusion/state.mjs';
import { readLibrary, sessionId, sessionLibraryKey, rememberSessionStatuses, storedSessionStatus } from '../lib/session-library.mjs';
import { IS_WIN, samePath, localFilePath, pathKey } from '../lib/platform.mjs';
import { workspaceLabel } from '../lib/files.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { storedProjectSession, fusionTargets } from './project-windows.mjs';
import { fusionSessionKey } from '../lib/session-library.mjs';
import { AGENT_REGISTRY } from './agents/registry.mjs';
import { agentDefinitions, desktopAgentIds, sessionTransport } from './agents/definitions.mjs';

const overviewOrder = Object.values(agentDefinitions).filter(entry => entry.ui?.overviewOrder !== undefined)
  .sort((a, b) => a.ui.overviewOrder - b.ui.overviewOrder).map(entry => entry.id);
const FUSION_RECENT_MS = 24 * 3600 * 1000;
const transportScope = (app, windowId, transport) => {
  const route = sessionTransport(app, windowId, transport);
  return route?.identityScope === 'transport' ? route.transportId : '';
};
const projectId = (app, root, host, windowId) => {
  const transport = transportScope(app, windowId);
  return JSON.stringify([app, host || '', root ? pathKey(root, !host) : windowId, ...(transport ? [transport] : [])]);
};
const selectionMatches = (selection, app, windowId) => !selection?.windowId
  || transportScope(app, selection.windowId) === transportScope(app, windowId);

export async function mcpOverviewSnapshot(deviceId, app, { threadId, allowSession, rememberStatus = true } = {}) {
  const observations = new Map();
  const agents = Object.values(AGENT_REGISTRY).filter(agent => !app || agent.id === app);
  const options = { threadId, allowSession };
  await Promise.all(agents.map(async agent => {
    const data = await agent.overview?.prepareMcp?.(options);
    if (data instanceof Map) observations.set(agent.id, data);
  }));
  const snapshot = overviewSnapshot(deviceId, undefined, observations, { rememberStatus });
  return snapshot;
}

export function refreshOverview() {
  for (const { overview } of Object.values(AGENT_REGISTRY)) void overview?.refresh?.();
}

// Task owners read headless sessions through their own adapter, so only the
// phone's overview (or an exact selection) adds them here.
export function overviewSnapshot(deviceId, selection, observations = null, { headless = false, rememberStatus = true } = {}) {
  const now = Date.now(), projects = new Map(), collected = new Map(), excluded = fusionTargets(), errors = [];
  const selectedApp = String(selection?.win || '').split(':')[0], selectedThread = selection?.threadId;
  let pendingWindows = 0;
  for (const win of nativeTargets()) {
    if (!desktopAgentIds.includes(win.app) || selection && win.app !== selectedApp) continue;
    const windowId = win.pageId || win.id;
    if (!selectionMatches(selection, win.app, windowId)) continue;
    const source = nativeWindowAt(win.ws), snap = source?.snapshot;
    const policy = AGENT_REGISTRY[win.app]?.overview, windowObservations = observations?.get(win.app);
    const live = windowObservations?.get(windowId);
    const verified = live?.source === source && !!live;
    const roots = verified ? live.roots : source?.roots;
    const catalog = nativeSessionCatalog(win.app);
    if (!roots) {
      if (source?.rootsError) errors.push({ app: win.app, windowId, error: source.rootsError });
      else pendingWindows++;
      continue;
    }
    if (!catalog) pendingWindows++;
    const id = win.id;
    for (const root of roots.length ? roots : [{ root: '', host: '' }]) {
      const workspace = localFilePath(root.root, !root.host && IS_WIN), host = root.host || '', key = projectId(win.app, workspace, host, windowId);
      if (!projects.has(key)) projects.set(key, { projectId: key, win: id, windowId, app: win.app, workspace, host,
        project: workspace ? path.posix.basename(workspace) || workspace : windowName(win.title, agentDefinitions[win.app]?.name), loading: !catalog });
    }
    const rows = new Map((catalog?.rows || []).map(row => [sessionId(win.app, row.id), row]));
    const local = new Map(((verified ? live.catalog : source.catalog) || []).map(row => [sessionId(win.app, row.id), row]));
    const workspaceIds = new Set([...local.keys()].map(id => rows.get(id)?.workspaceId).filter(Boolean));
    const belongs = row => row.workspace
      ? roots.some(root => (root.host || '') === (row.host || '') && samePath(root.root, row.workspace, !row.host))
      : !!row.workspaceId && workspaceIds.has(row.workspaceId);
    const projectRows = new Map([...rows].filter(([key, row]) => (!selection || key === selectedThread)
      && (belongs(row) || policy?.windowRows?.(row))));
    for (const [key, row] of local) if ((!selection || key === selectedThread) && (belongs(row) || policy?.includeLocalRows))
      projectRows.set(key, { ...rows.get(key), ...row, lastUsed: row.lastUsed || rows.get(key)?.lastUsed || 0 });
    for (const state of source.overviewStates(selectedThread)) {
      const key = sessionId(win.app, state.thread), row = projectRows.get(key), known = rows.get(key) || local.get(key);
      const related = policy?.relatedState?.(key, state);
      if (row || related || key === sessionId(win.app, snap?.chat?.thread) && (!known?.workspace || belongs(known))) {
        const previous = row || (related ? known : null);
        const value = { ...previous, ...state, id: key, title: state.title || previous?.title || '',
          lastUsed: state.lastUsed || previous?.lastUsed || 0 };
        policy?.reconcileRow?.(value, known, state);
        projectRows.set(key, value);
      }
    }
    for (const [key, row] of projectRows) {
      const record = readLibrary()[win.app]?.[key];
      if (!key || row.host || row.archived || record?.archived || record?.deleted || excluded.sessions.has(fusionSessionKey(win.app, key, windowId))
          || policy?.excludeRow?.(key, row, rows, catalog)) continue;
      const s = { ...row, busy: row.busy ?? row.running };
      const placement = policy?.project?.({ roots, row: s, key, local, verified, belongs, source, observations: windowObservations });
      const workspace = placement?.workspace ?? localFilePath(row.workspace || (roots.length === 1 ? roots[0].root : ''), !row.host && IS_WIN);
      const host = placement?.host ?? (row.host || '');
      const project = projectId(win.app, workspace, host, windowId);
      if (!projects.has(project)) projects.set(project, { projectId: project, win: id, windowId, app: win.app,
        workspace, host, project: path.posix.basename(workspace) || workspace || windowName(win.title, agentDefinitions[win.app]?.name), loading: false });
      const cachedPreview = source.previews.get(key);
      const preview = key !== sessionId(win.app, snap?.chat?.thread) || cachedPreview?.at >= source.updatedAt ? cachedPreview?.value : null;
      const value = {
        win: id, windowId, threadId: key, app: win.app, projectId: project, title: record?.title || s.title || '未命名会话',
        busy: !!s.busy, waiting: s.waitingKind === 'question' ? 'q:' : s.waiting || '',
        waitingText: s.waitingText || '', last: preview?.available ? preview.last : s.last || '',
        run: s.run || null, statusKnown: s.statusKnown ?? (!!s.busy || !!s.waiting || !!s.run || !!placement?.idle),
        observedAt: s.observedAt || source.updatedAt || 0,
        startedAt: s.busy ? (s.run?.startedAt || (Number.isFinite(s.runAt) ? s.runAt : Number.isFinite(s.generation?.start) ? s.generation.start : 0)) : 0,
        tasks: s.tasks?.total > 0 ? { done: s.tasks.done, total: s.tasks.total, current: s.tasks.current || '' } : null,
        actions: s.actions || [], devin: !!s.devin, changed: s.changed || 0, acceptAll: !!s.acceptAll, changes: s.changes || null, lastUsed: Number.isFinite(s.lastUsed) ? s.lastUsed : 0,
        favorite: record?.favorite === true, lastMessageAt: Number(record?.lastMessageAt) || 0,
        workspace, host,
        ...placement?.fields,
      };
      policy?.normalizeStatus?.(value, s);
      const identity = JSON.stringify([placement?.identity || project, key]), previous = collected.get(identity);
      const quality = Number(!!s.run && s.run.status !== 'unknown') * 4 + Number(!!s.run) * 2
        + Number(placement?.current ?? (key === sessionId(win.app, snap?.chat?.thread)));
      const owner = placement?.owner ?? Number(belongs({ ...row, workspace }));
      if (!previous || owner > previous.owner || owner === previous.owner && ((s.run?.startedAt || 0) > (previous.value.run?.startedAt || 0)
        || (s.run?.startedAt || 0) === (previous.value.run?.startedAt || 0)
          && (quality > previous.quality || quality === previous.quality && source.updatedAt > previous.updatedAt)))
        collected.set(identity, { value, quality, owner, updatedAt: source.updatedAt });
    }
  }
  const api = { windows: [], sessions: [] };
  for (const id of overviewOrder) {
    if (!selection || id === selectedApp)
      AGENT_REGISTRY[id].overview.collect({ deviceId, selection, selectedThread, headless, now, excluded, projectId, collected, api, selectionMatches });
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
    const record = readLibrary()[row.app]?.[sessionLibraryKey(row.app, row.threadId, row.windowId)];
    sessions.push({ ...row, project: projects.get(row.projectId)?.project || row.project,
      title: record?.title || row.title, favorite: record?.favorite === true,
      lastMessageAt: Math.max(Number(record?.lastMessageAt) || 0, row.lastMessageAt || 0),
      dormant: AGENT_REGISTRY[row.app]?.overview?.dormant?.() ?? false });
  }
  const present = new Set(sessions.map(s => s.app + ':' + s.threadId));
  for (const app of desktopAgentIds) {
    if (selection && app !== selectedApp) continue;
    const policy = AGENT_REGISTRY[app]?.overview;
    const rows = new Map((nativeSessionCatalog(app)?.rows || []).map(row => [sessionId(app, row.id), row]));
    const library = readLibrary()[app] || {};
    for (const [id, record] of selection ? [[selectedThread, library[selectedThread]]] : Object.entries(library)) {
      if (!record?.favorite || record.archived || record.deleted || present.has(app + ':' + id) || rows.get(id)?.archived
          || policy?.archived?.(id)
          || excluded.sessions.has(fusionSessionKey(app, id, app)) || policy?.excludeFavorite?.(id)
          || !selectionMatches(selection, app, app)) continue;
      const saved = storedProjectSession(app, id);
      const native = rows.get(id), row = { ...saved, ...native };
      if (row.host) continue;
      const dormant = !policy?.liveFavorite?.(id, row);
      const statusKnown = !dormant && typeof native?.running === 'boolean';
      sessions.push({ win: app, windowId: saved?.ownerWindow || app, threadId: id, app,
        projectId: projectId(app, localFilePath(row.workspace, !row.host && IS_WIN), row.host || '', saved?.ownerWindow || app),
        project: row.workspace ? path.posix.basename(localFilePath(row.workspace, !row.host && IS_WIN)) : '项目', title: record.title || row.title || '未命名会话',
        workspace: row.workspace || '', host: row.host || '', dormant, busy: statusKnown && native.running, waiting: '', waitingText: '', last: row.last || '',
        run: null, statusKnown, startedAt: 0, tasks: null, actions: [], devin: false, ...policy?.favoriteFields, changed: 0, acceptAll: false, changes: null,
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
      if (observations?.has(row.app)) row.dormant = true;
    }
  }
  for (const row of sessions) {
    if (!row.dormant && row.statusKnown === true && row.busy === false && !row.waiting && !row.pending
        && ['running', 'unknown'].includes(row.run?.status)) Object.assign(row, { run: null, startedAt: 0, waitingText: '' });
  }
  if (rememberStatus) rememberSessionStatuses(sessions.map(row => ({ ...row, statusTransport: transportScope(row.app, row.windowId, row.transport) })));
  for (const row of sessions) {
    const previous = storedSessionStatus(row.app, row.threadId, row.host || '', transportScope(row.app, row.windowId, row.transport));
    // Keep historical activity even when the current native state is unknown.
    row.lastActivityAt = Math.max(...[row.lastMessageAt, row.run?.startedAt, previous?.lastActivityAt ?? previous?.run?.startedAt]
      .filter(at => Number.isFinite(at) && at > 0 && at <= now), 0);
    if (!previous || row.statusKnown === true || !(row.dormant || row.statusKnown === false || row.run?.status === 'unknown')) continue;
    if (previous.busy || previous.waiting || previous.run?.status === 'running') continue;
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

export function overviewSession(deviceId, { win, windowId, threadId }) {
  const sessions = overviewSnapshot(deviceId, { win, windowId, threadId }).sessions;
  let session = sessions.find(row => row.win === win && row.windowId === windowId && row.threadId === threadId);
  const app = String(win).split(':')[0];
  if (!session && AGENT_REGISTRY[app]?.overview?.relocateSelection) {
    const matches = sessions.filter(row => row.app === app && row.threadId === threadId && selectionMatches({ windowId }, app, row.windowId) && !row.dormant);
    if (matches.length === 1) [session] = matches;
  }
  if (!session) throw new Error('会话已从目录移除，请刷新概览');
  const target = nativeTargets().find(row => row.app === session.app && (row.pageId || row.id) === session.windowId);
  return { session, target };
}

export async function overviewPreview(deviceId, { win, windowId, threadId }) {
  await AGENT_REGISTRY[win]?.overview?.settle?.(threadId);
  const { session, target } = overviewSession(deviceId, { win, windowId, threadId });
  const policy = AGENT_REGISTRY[session.app]?.overview;
  const preview = await policy?.preview?.(deviceId, session, { win, windowId, threadId });
  if (preview) return preview;
  if (session.dormant) return { win, windowId, threadId, available: false, last: '', text: '' };
  const preferred = policy?.previewSource?.(session, threadId, windowId);
  const source = preferred ? await preferred : target && nativeWindowAt(target.ws);
  if (!source) return { win, windowId, threadId, available: false, last: '', text: '' };
  const value = await source.preview(threadId, session);
  return { win, windowId, threadId, available: value.available, last: value.last || '', text: value.text || '',
    model: value.model || '', effort: value.effort || '', tasks: value.tasks || null, tools: value.tools || [] };
}
