import { fusionSessionKey } from '../../../lib/session-library.mjs';
import path from 'node:path';
import { samePath, localFilePath } from '../../../lib/platform.mjs';
import { readLibrary, publishSessionChange } from '../../../lib/session-library.mjs';
import { codexBackend, CODEX_BACKEND } from './app-server/index.mjs';
import { adapter as codexAdapter } from './ui/index.mjs';
import { cdpRead } from '../../cdp.mjs';
import { agentDefinitions } from '../../agents/definitions.mjs';
import { assertNativeProject } from '../shared/window-session.mjs';
const backendTransport = { transport: agentDefinitions.codex.task.transports.backend, transportLabel: 'App Server' };

async function refreshCodexOverview(threadId) {
  try {
    if (threadId) await codexBackend.discoverThread(threadId);
    else await codexBackend.refreshDirectory();
  } catch { /* Retain the last successful App Server directory. */ }
}

function collect({ selection, selectedThread, excluded, projectId, api }) {
  const records = !selection ? codexBackend.records.values() : [codexBackend.records.get(selectedThread)].filter(Boolean);
  const backendStates = new Map(codexBackend.states(selectedThread).map(row => [row.thread, row]));
  for (const row of records) {
    const record = readLibrary().codex?.[row.id];
    if (record?.archived || record?.deleted || excluded.sessions.has(fusionSessionKey('codex', row.id, CODEX_BACKEND))) continue;
    const workspace = localFilePath(row.cwd), key = projectId('codex', workspace, '', CODEX_BACKEND);
    const writer = codexBackend.hasWriter(row.id);
    let state = backendStates.get(row.id);
    if (!state?.statusKnown && row.status?.type === 'active') {
      const flags = row.status.activeFlags || [];
      state = { busy: true, waiting: flags.includes('waitingOnUserInput') ? 'q:' : flags.includes('waitingOnApproval') ? 'approval' : '',
        statusKnown: true, observedAt: codexBackend.directoryAt };
    }
    const win = { projectId: key, win: 'codex', windowId: CODEX_BACKEND, app: 'codex', workspace, host: '', project: path.basename(workspace) };
    api.windows.push(win);
    const waiting = state?.waitingKind === 'question' ? 'q:' : state?.waiting || '';
    api.sessions.push({ ...win, threadId: row.id, title: row.title, busy: !!state?.busy, waiting, waitingText: state?.waitingText || '',
      ...backendTransport,
      routeReason: writer ? 'app_server_writer' : 'app_server_directory',
      nativeSource: row.source, nativeThreadSource: row.threadSource, nativeProjectId: row.projectId, readOnly: !codexBackend.canWrite(row.id),
      last: state?.last || '', run: state?.run || null, observedAt: state?.observedAt || 0, statusKnown: !!state?.statusKnown || !!waiting,
      statusUnloaded: !state?.statusKnown && !state?.busy && !waiting && !state?.run && (!state || state.statusUnloaded === true),
      startedAt: state?.busy ? state.run?.startedAt || state.startedAt || state.generation?.start || 0 : 0,
      tasks: state?.tasks || null, actions: [], changed: 0, lastUsed: row.updatedAt * 1000 });
  }

}

async function preview(_deviceId, session, { win, windowId, threadId }) {
  if (windowId !== CODEX_BACKEND || session.host) return;
  const thread = await codexBackend.read(threadId);
  assertNativeProject(thread && { threadId: thread.id, cwd: localFilePath(thread.cwd) }, session.workspace, threadId);
  const chat = codexBackend.chat(threadId, 60, thread);
  const start = chat.items.findLastIndex(row => row.k === 'human');
  const turn = chat.items.slice(Math.max(0, start));
  const text = turn.filter(row => ['human', 'assistant'].includes(row.k)).map(row => row.t).join('\n\n').slice(-600);
  return { win, windowId, threadId, available: true, last: (chat.items.findLast(row => row.k === 'assistant')?.t || '').slice(-600), text,
    model: chat.model, effort: chat.effort, tasks: chat.tasks, context: chat.context, changes: chat.changes,
    tools: turn.filter(row => row.k === 'tool').slice(-3).map(row => ({ id: row.i, label: row.t.slice(0, 240), state: row.status === 'completed' ? 'done' : row.status === 'failed' ? 'error' : 'run' })) };
}

export const codexOverview = {
  collect, preview, inspect, manage, readTranscript,
  threadRef: ({ threadId }) => `thread:${CODEX_BACKEND}:${threadId}`,
  copyLink: ({ threadId }) => `codex://threads/${threadId}`,
  refresh: refreshCodexOverview, settle: refreshCodexOverview,
  prepareMcp: ({ threadId }) => refreshCodexOverview(threadId),
  archived: id => codexBackend.archivedThreads.has(id),
  useCachedStatus: previous => !previous.busy && !previous.waiting && previous.run?.status !== 'running',
};

async function inspect({ threadId, workspace, workspaceMissing }) {
  if (workspaceMissing) return { status: 'workspace-missing', threadId };
  await codexBackend.client.connect();
  let thread;
  try {
    ({ thread } = await codexBackend.client.request('thread/read', { threadId, includeTurns: false }, { timeout: 8000 }));
  } catch (error) {
    if (/thread.*not found|no rollout found|thread.*does not exist/i.test(error.message)) return { status: 'missing', threadId };
    throw error;
  }
  if (thread?.id !== threadId || workspace && !samePath(thread.cwd || '', workspace)) throw new Error('Codex 原生会话或项目已变化');
  return { status: /[\\/]archived_sessions[\\/]/.test(thread.path || '') ? 'archived' : 'available', threadId };
}

async function manage(_deviceId, { threadId, windowId, workspace }, action, name) {
  if (windowId !== CODEX_BACKEND) return;
  if (action === 'actions') return { actions: codexBackend.canWrite(threadId) || codexBackend.canResume(threadId, workspace)
    ? ['rename', 'archive'] : [] };
  const title = await codexAdapter.manageBackendThread(threadId, action, name, windowId, workspace);
  publishSessionChange('codex', threadId, { action, ...(action === 'rename' ? { title } : {}) });
  return { ok: true };
}
async function readTranscript(row, limit) {
  const id = row.threadId;
  await codexBackend.client.connect();
  const thread = codexBackend.hasWriter(id) ? codexBackend.threads.get(id) : await codexBackend.readNativeThread(id, cdpRead.getStore());
  assertNativeProject(thread && { threadId: thread.id, cwd: localFilePath(thread.cwd) }, row.workspace, id);
  return codexBackend.chat(id, limit, thread, new Set());
}
