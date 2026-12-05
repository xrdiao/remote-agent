import { fusionSessionKey, rememberSessionStatuses } from '../../../lib/session-library.mjs';
import path from 'node:path';
import { localFilePath, pathKey, projectPathAllowed } from '../../../lib/platform.mjs';
import { observeSessionTitle, syncLibrarySessions } from '../../../lib/session-library.mjs';
import { safeHomePath } from '../../agent/project-paths.mjs';
import { claudeCode } from './state.mjs';
import { claudeChat, claudeWaitingText, conversationRows, runOf } from './chat.mjs';
import { isPrompt, lastRun, transcriptRows } from './transcript.mjs';

// The overview is read synchronously, so the native catalog is cached here and
// refreshed through the SDK. Only recent, moderate transcripts are summarized.
const FRESH_MS = 5000;
const SUMMARIZED = 30;
const SUMMARY_BYTES = 16 * 1024 * 1024;
const transportId = 'claude:agent-sdk';

const sessions = new Map();
const mutated = new Map();
let refreshedAt = 0, reading = null, summarizing = null, revision = 0;

export const claudeRef = (deviceId, threadId, projectPath) => ({ app: 'claude', transportId, deviceId, threadId, projectPath });
export const noteSessionMutation = id => {
  mutated.set(id, ++revision);
  sessions.delete(id);
  refreshedAt = 0;
};
export const catalogSession = id => sessions.get(id);
export const sessionTitle = row => row.customTitle || row.summary || row.firstPrompt || '';

function lastText(rows) {
  const row = rows.findLast(item => item.role === 'assistant' && item.content.some(block => block.type === 'text' && block.text?.trim()));
  return row ? row.content.filter(block => block.type === 'text').map(block => block.text).join('\n').slice(-600) : '';
}

async function summarize(entry) {
  const stamp = entry.updated + ':' + entry.size;
  if (entry.stamp === stamp || entry.size > SUMMARY_BYTES || claudeCode.viewing(entry.ref)) return;
  const rows = transcriptRows(await claudeCode.history(entry.ref));
  if (sessions.get(entry.id) === entry && stamp === entry.updated + ':' + entry.size)
    Object.assign(entry, { stamp, run: lastRun(rows), last: lastText(rows) });
}

async function read(started) {
  const at = Date.now();
  const rows = await claudeCode.catalog();
  const { home } = safeHomePath();
  const seen = new Set();
  for (const row of rows) {
    if (!projectPathAllowed(row.cwd, home) || mutated.get(row.sessionId) > started) continue;
    seen.add(row.sessionId);
    const previous = sessions.get(row.sessionId);
    const entry = previous?.directory === row.cwd ? previous : {};
    sessions.set(row.sessionId, Object.assign(entry, { id: row.sessionId, title: sessionTitle(row), directory: row.cwd,
      updated: row.lastModified, size: row.fileSize || 0, ref: claudeRef('', row.sessionId, row.cwd) }));
    if (row.customTitle) observeSessionTitle('claude', row.sessionId, { title: row.customTitle, at });
  }
  for (const id of sessions.keys()) if (!seen.has(id)) sessions.delete(id);
  // A native prompt unarchives a session. Deleted sessions are absent here.
  syncLibrarySessions('claude', new Map([...seen].map(id => [id, 'active'])));
  for (const [id, value] of mutated) if (value <= started) mutated.delete(id);
  refreshedAt = revision === started ? at : 0;
}

async function summarizeRecent() {
  const recent = [...sessions.values()].sort((a, b) => b.updated - a.updated).slice(0, SUMMARIZED);
  for (const entry of recent) await summarize(entry).catch(() => {});
}

function refreshCatalog(force = false) {
  if (reading) return reading;
  if (!force && Date.now() - refreshedAt < FRESH_MS) return Promise.resolve();
  const started = revision;
  return reading = read(started).then(() => {
    summarizing ??= summarizeRecent().finally(() => { summarizing = null; });
  }, () => {
    if (revision === started) refreshedAt = Date.now();
  }).finally(() => { reading = null; });
}

export async function refreshClaudeOverview() {
  await refreshCatalog();
  await summarizing;
}

// An exact Claude lookup waits only for its catalog entry.
export async function settleClaudeOverview(threadId, timeout = 2500) {
  if (sessions.has(threadId) || claudeCode.activeTurns().some(turn => turn.binding.threadId === threadId)) return;
  let timer;
  try { await Promise.race([refreshCatalog(true), new Promise(resolve => { timer = setTimeout(resolve, timeout); })]); }
  finally { clearTimeout(timer); }
}

function claudeOverview(deviceId, threadId, excluded) {
  const windows = new Map(), rows = [];
  const active = new Map(claudeCode.activeTurns().map(turn => [turn.binding.threadId, turn]));
  const entries = new Map(sessions);
  if (active.size) {
    const { home } = safeHomePath();
    for (const [id, turn] of active) {
      const directory = turn.binding.projectPath;
      if (!entries.has(id) && projectPathAllowed(directory, home))
        entries.set(id, { id, title: turn.prompt.slice(0, 80), directory, updated: turn.startedAt });
    }
  }
  for (const entry of threadId ? [entries.get(threadId)].filter(Boolean) : entries.values()) {
    const root = localFilePath(entry.directory), projectId = JSON.stringify(['claude', '', pathKey(root)]);
    const win = windows.get(projectId) || { projectId, win: 'claude', windowId: root, app: 'claude', workspace: root, host: '',
      project: path.basename(root) || root };
    windows.set(projectId, win);
    const key = fusionSessionKey('claude', entry.id, root);
    if (excluded?.sessions?.has(key) || !threadId && excluded?.mainSessions?.has(key)) continue;
    const ref = claudeRef(deviceId, entry.id, entry.directory);
    const turn = claudeCode.viewing(ref), pending = claudeCode.interactive(ref)?.snapshot().pending;
    const run = runOf(ref, entry.run || null);
    rows.push({ ...win, threadId: entry.id, title: entry.title, busy: !!turn,
      waiting: pending?.kind === 'question' ? 'q:' : pending ? 'approval' : '',
      waitingText: claudeWaitingText(pending),
      last: turn ? (turn.snapshot().output || entry.last || '').slice(-600) : entry.last || '', run,
      statusKnown: !!run && run.status !== 'unknown', startedAt: turn ? turn.startedAt : 0,
      tasks: null, actions: [], changed: 0, lastUsed: Math.max(entry.updated || 0, turn?.startedAt || 0),
      lastMessageAt: run?.startedAt || 0 });
  }
  return { windows: [...windows.values()], sessions: rows };
}

async function claudePreview(deviceId, threadId, projectPath) {
  const ref = claudeRef(deviceId, threadId, projectPath);
  await claudeCode.info(ref, { newSession: !!claudeCode.viewing(ref) });
  const history = await claudeCode.history(ref);
  const active = claudeCode.viewing(ref);
  const rows = conversationRows(transcriptRows(history), active);
  const run = runOf(ref, lastRun(rows));
  const chat = claudeChat(ref, rows, { start: Math.max(0, rows.findLastIndex(isPrompt)), tools: new Set() });
  return { status: { app: 'claude', threadId, busy: chat.busy, waiting: chat.waiting === 'question' ? 'q:' : chat.waiting,
    run, statusKnown: !!active || !!run && run.status !== 'unknown' },
  preview: { available: true, last: (chat.items.findLast(item => item.k === 'assistant')?.t || '').slice(-600),
    text: chat.items.filter(item => item.k === 'human' || item.k === 'assistant').map(item => item.t).join('\n\n').slice(-600),
    model: chat.model, effort: chat.effort, tasks: chat.tasks, context: chat.context,
    tools: chat.items.filter(item => item.k === 'tool' && !item.actions).slice(-3).map(item => ({ id: item.i, label: item.t.slice(0, 240),
      state: item.status === 'error' ? 'error' : item.status === 'completed' ? 'done' : 'run' })) } };
}

export const claudeOverviewHooks = {
  beforeManage: settleClaudeOverview,
  manageSession: async (deviceId, { threadId, workspace }, action, name) => {
    const { manageClaudeSession } = await import('./ui.mjs');
    return manageClaudeSession(claudeRef(deviceId, threadId, workspace), action, name);
  },
  collect({ deviceId, selectedThread, headless, selection, excluded, api }) {
    if (!selection && !headless) return;
    const { windows, sessions } = claudeOverview(deviceId, selectedThread, excluded);
    api.windows.push(...windows);
    api.sessions.push(...sessions);
  },
  refresh: refreshClaudeOverview,
  settle: settleClaudeOverview,
  async preview(deviceId, session, { win, windowId, threadId }) {
    const { status, preview } = await claudePreview(deviceId, threadId, session.workspace);
    rememberSessionStatuses([status]);
    return { win, windowId, threadId, ...preview };
  },
};
