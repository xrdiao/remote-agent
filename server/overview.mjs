import { allFusionRuns, fusionSummary, FUSION_ACTIVE } from './fusion/state.mjs';
import { readLibrary, sessionLibraryKey, rememberSessionStatuses, storedSessionStatus } from '../lib/session-library.mjs';
import { pathKey } from '../lib/platform.mjs';
import { workspaceLabel } from '../lib/files.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { fusionTargets } from './project-windows.mjs';
import { AGENT_REGISTRY } from './agents/registry.mjs';
import { agentDefinitions, sessionTransport } from './agents/definitions.mjs';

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
  const api = { windows: [], sessions: [] };
  for (const id of overviewOrder) {
    if (!selection || id === selectedApp)
      AGENT_REGISTRY[id]?.overview?.collect({ deviceId, selection, selectedThread, headless, now, excluded, projectId, collected, api, selectionMatches });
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
  return { session };
}

export async function overviewPreview(deviceId, { win, windowId, threadId }) {
  await AGENT_REGISTRY[win]?.overview?.settle?.(threadId);
  const { session, target } = overviewSession(deviceId, { win, windowId, threadId });
  const policy = AGENT_REGISTRY[session.app]?.overview;
  const preview = await policy?.preview?.(deviceId, session, { win, windowId, threadId });
  if (preview) return preview;
  return { win, windowId, threadId, available: false, last: '', text: '' };
}
