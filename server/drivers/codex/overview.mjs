import { fusionSessionKey } from '../../project-windows.mjs';
import path from 'node:path';
import { samePath, localFilePath } from '../../../lib/platform.mjs';
import { readLibrary, sessionId, publishSessionChange } from '../../../lib/session-library.mjs';
import { nativeTargets, nativeWindowAt, nativeSessionCatalog } from '../../native-windows.mjs';
import { codexBackend, CODEX_BACKEND } from './app-server/index.mjs';
import { adapter as codexAdapter } from './ui/index.mjs';
import { cdpRead } from '../../cdp.mjs';
import { agentDefinitions } from '../../agents/definitions.mjs';
import { assertNativeProject } from '../shared/window-session.mjs';
import { helpersCall } from '../../page/build.mjs';

const codexTransports = agentDefinitions.codex.task.transports;
const backendTransport = { transport: codexTransports.backend, transportLabel: 'App Server' };
const windowTransport = { transport: codexTransports.window, transportLabel: 'VS Code' };

function codexCardState(native, backend, hasWriter) {
  if (hasWriter) return backend;
  if (native?.nativeOwner) return native;
  if (!native || native.statusKnown === false) return backend || native;
  if (!backend || backend.statusKnown === false) return native;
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

async function refreshCodexOverview(threadId) {
  try {
    if (threadId) await codexBackend.discoverThread(threadId);
    else await codexBackend.refreshDirectory();
  } catch { /* Retain the last successful App Server directory. */ }
}

function liveCodexCatalog(now) {
  const catalog = nativeSessionCatalog('codex');
  return catalog?.observedAt >= now - 15_000 && nativeTargets().some(win =>
    win.app === 'codex' && nativeWindowAt(win.ws)?.cdp?.ws?.readyState === 1)
    ? { observedAt: catalog.observedAt, rows: new Map(catalog.rows.map(row => [sessionId('codex', row.id), row])) } : null;
}

async function relocateMcp(snapshot, { threadId, allowSession, ownerProbes, exactBackend }) {
  if (exactBackend || !nativeTargets().some(win => win.app === 'codex')) return snapshot;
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
    if (row.windowId !== CODEX_BACKEND) return [];
    const live = row.transport === codexTransports.window ? {} : {
      busy: false, waiting: '', waitingText: '', run: null, tasks: null, startedAt: 0, statusKnown: false, statusUnloaded: false,
    };
    return [{ ...row, ...live, windowId: owner.pageId, readOnly: false, codexOwner: owner,
      ...windowTransport, routeReason: 'native_window_writer' }];
  });
  return snapshot;
}

function collect({ selection, selectedThread, now, excluded, projectId, collected, api }) {
  const records = !selection ? codexBackend.records.values() : [codexBackend.records.get(selectedThread)].filter(Boolean);
  const backendStates = new Map(codexBackend.states(selectedThread).map(row => [row.thread, row]));
  const codexDirectory = liveCodexCatalog(now);
  for (const row of records) {
    const record = readLibrary().codex?.[row.id];
    if (record?.archived || record?.deleted || excluded.sessions.has(fusionSessionKey('codex', row.id, CODEX_BACKEND))) continue;
    const workspace = localFilePath(row.cwd), key = projectId('codex', workspace, '', CODEX_BACKEND);
    const desktop = collected.get(JSON.stringify([key, row.id]))?.value;
    collected.delete(JSON.stringify([key, row.id]));
    const backend = backendStates.get(row.id), writer = codexBackend.hasWriter(row.id);
    const windowWriter = !writer && !!desktop?.nativeOwner;
    let state = codexCardState(desktop, backend, writer);
    const native = codexDirectory?.rows.get(row.id);
    if (!writer && !windowWriter && !state?.statusKnown && row.status?.type === 'active') {
      const flags = row.status.activeFlags || [];
      state = { busy: true, waiting: flags.includes('waitingOnUserInput') ? 'q:' : flags.includes('waitingOnApproval') ? 'approval' : '',
        statusKnown: true, observedAt: codexBackend.directoryAt };
    }
    if (!writer && !windowWriter && !state?.statusKnown && !state?.busy && !state?.waiting && !state?.run
        && ['active', 'idle'].includes(native?.nativeStatus) && !native.archived && !native.host && samePath(native.workspace, workspace))
      state = { busy: native.running, waiting: native.waiting, statusKnown: true, observedAt: codexDirectory.observedAt };
    const question = writer ? {} : codexAdapter.backendQuestionState(row.id);
    const win = { projectId: key, win: 'codex', windowId: CODEX_BACKEND, app: 'codex', workspace, host: '', project: path.basename(workspace) };
    api.windows.push(win);
    const waiting = state?.waitingKind === 'question' ? 'q:' : state?.waiting || question.waiting;
    api.sessions.push({ ...win, threadId: row.id, title: row.title, busy: !!state?.busy, waiting, waitingText: state?.waitingText || question.waitingText,
      ...(windowWriter ? windowTransport : backendTransport),
      routeReason: windowWriter ? 'native_window_writer' : writer ? 'app_server_writer' : 'app_server_directory',
      nativeSource: row.source, nativeThreadSource: row.threadSource, nativeProjectId: row.projectId, readOnly: !codexBackend.canWrite(row.id),
      last: state?.last || '', run: state?.run || null, observedAt: state?.observedAt || 0, statusKnown: !!state?.statusKnown || !!waiting,
      statusUnloaded: !state?.statusKnown && !state?.busy && !waiting && !state?.run
        && !windowWriter && native?.nativeStatus !== 'systemError' && (!backend || backend.statusUnloaded === true),
      startedAt: state?.busy ? state.run?.startedAt || state.startedAt || state.generation?.start || 0 : 0,
      tasks: state?.tasks || null, actions: [], changed: 0, lastUsed: row.updatedAt * 1000 });
  }
  // Local window rows supply live observations for directory records. The
  // local App Server has no directory for remote editor hosts.
  for (const [key, { value }] of collected)
    if (value.app === 'codex' && !value.host) collected.delete(key);
}

async function preview(_deviceId, session, { win, windowId, threadId }) {
  if (session.host || (windowId !== CODEX_BACKEND && !codexAdapter.backendThread(threadId, session.host))) return;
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
  collect, preview, relocateMcp, inspect, manage,
  readTranscript,
  relocateSelection: true,
  transcriptExpression: (_id, context, limit) => helpersCall(`extract(false, [], ${limit})`, context),
  threadRef: ({ windowId, threadId }) => `thread:${windowId}:${threadId}`,
  copyLink: ({ host, threadId }) => host ? undefined : `codex://threads/${threadId}`,
  windowActions: ['rename', 'archive'],
  windowMessage: (action, id, name) => ({ t: action === 'rename' ? 'codexRename' : 'codexArchive', id, name }),
  refresh: refreshCodexOverview, settle: refreshCodexOverview,
  prepareMcp: ({ exactBackend, threadId }) => exactBackend && threadId
    ? codexBackend.discoverThread(threadId) : refreshCodexOverview(threadId),
  relatedState: (key, state) => {
    const backend = !state.host && codexBackend.records.get(key);
    return backend && state.workspace && samePath(backend.cwd, state.workspace);
  },
  reconcileRow(value, _known, state) {
    if (state.run && state.run.status !== 'unknown') value.statusKnown = true;
  },
  excludeRow: (key, row) => codexBackend.phoneControl(key) || !row.host && codexBackend.archivedThreads.has(key),
  project: ({ row }) => ({ owner: Number(!!row.nativeOwner), fields: { nativeOwner: !!row.nativeOwner,
    ...windowTransport, routeReason: row.nativeOwner ? 'native_window_writer' : 'native_window_catalog' } }),
  archived: id => codexBackend.archivedThreads.has(id),
  liveFavorite: (id, row) => !!row.workspace && !!codexAdapter.backendThread(id, row.host || ''),
  useCachedStatus: (previous, row) => row.routeReason !== 'native_window_writer' && row.routeReason !== 'app_server_writer'
    && !previous.busy && !previous.waiting && previous.run?.status !== 'running',
};

async function inspect(session, target) {
  const { threadId, host, workspace } = session;
  if (session.workspaceMissing) return { status: 'workspace-missing', threadId };
  let state;
  if (host) {
    const source = target && nativeWindowAt(target.ws);
    if (!source) throw new Error('Codex 原生会话目录尚未就绪');
    state = await source.cdp.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(threadId)}, 'cleanup')`,
      { app: 'codex', threadId, host }));
  } else {
    await codexBackend.client.connect();
    let thread;
    try {
      ({ thread } = await codexBackend.client.request('thread/read', { threadId, includeTurns: false }, { timeout: 8000 }));
    } catch (error) {
      if (/thread.*not found|no rollout found|thread.*does not exist/i.test(error.message)) return { status: 'missing', threadId };
      throw error;
    }
    if (thread?.id !== threadId) throw new Error('Codex 原生目录返回了不同的会话');
    state = { exists: true, archived: /[\\/]archived_sessions[\\/]/.test(thread.path || ''), context: { cwd: thread.cwd } };
  }
  if (!state.exists) return { status: 'missing', threadId };
  if (state.archived) return { status: 'archived', threadId };
  if (workspace && !samePath(state.context?.cwd || '', workspace, !host)) throw new Error('Codex 原生会话项目已变化');
  return { status: 'available', threadId };
}

async function manage(_deviceId, session, action, name) {
  const { threadId, windowId } = session;
  if (!(windowId === CODEX_BACKEND || action === 'rename' && !session.host && !session.dormant)) return;
  if (action === 'actions') {
    try {
      const owner = await codexAdapter.backendOwner(threadId, false, windowId);
      const applicable = owner ? owner.role === 'owner' && samePath(owner.cwd, session.workspace)
        : codexBackend.canWrite(threadId) || codexBackend.canResume(threadId, session.workspace);
      return { actions: applicable ? ['rename', 'archive'] : [] };
    } catch { return { actions: [] }; }
  }
  const title = await codexAdapter.manageBackendThread(threadId, action, name, windowId, session.workspace);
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
