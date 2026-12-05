import path from 'node:path';
import { projectPathAllowed } from '../../../lib/platform.mjs';
import { fusionSessionKey, readLibrary } from '../../../lib/session-library.mjs';
import { safeHomePath } from '../../agent/project-paths.mjs';
import { devinSource } from '../../native-windows.mjs';
import { DEVIN_ACP, DEVIN_ACP_WINDOW } from './acp/client.mjs';
import { devinAcp, devinAcpBinding } from './acp/state.mjs';

const editor = { transport: 'devin:cdp', transportLabel: 'Devin Desktop' };
const backend = { transport: DEVIN_ACP, transportLabel: 'ACP' };
let catalog = [], inFlight, refreshedAt = 0;
const refresh = () => {
  if (Date.now() - refreshedAt < 3000) return Promise.resolve();
  inFlight ||= devinAcp.list().then(rows => { catalog = rows; }, () => { catalog = []; })
    .finally(() => { refreshedAt = Date.now(); inFlight = null; });
  return inFlight;
};

function collect({ selection, selectedThread, excluded, projectId, collected, api }) {
  const { home } = safeHomePath(), library = readLibrary().devin || {};
  for (const row of catalog) {
    if (selection && row.id !== selectedThread || !projectPathAllowed(row.cwd, home) || excluded?.sessions?.has(fusionSessionKey('devin', row.id, DEVIN_ACP_WINDOW))) continue;
    const key = projectId('devin', row.cwd, '', DEVIN_ACP_WINDOW);
    const identity = JSON.stringify([key, row.id]), window = collected.get(identity);
    const turn = devinAcp.active.get(row.id);
    const local = turn?.binding.projectPath === row.cwd;
    if (!local && row.held && window?.value.currentRenderer) {
      window.value = { ...window.value, ...editor, routeReason: 'native_window_writer' };
      continue;
    }
    collected.delete(identity);
    const saved = library[row.id];
    if (row.archived || saved?.archived || saved?.deleted) continue;
    const win = { win: 'devin', app: 'devin', windowId: DEVIN_ACP_WINDOW, host: '', workspace: row.cwd, projectId: key, project: path.basename(row.cwd) };
    api.windows.push(win);
    api.sessions.push({ ...win, ...backend, threadId: row.id, title: row.title || 'Devin',
      busy: local ? !turn.terminal : row.busy, waiting: local && turn.pending.size ? 'approval' : '',
      waitingText: local ? [...turn.pending.values()].map(request => request.command || request.title).filter(Boolean).join('\n') : '',
      statusKnown: local || !row.held || !!row.state, observedAt: local ? turn.observedAt : refreshedAt,
      routeReason: local ? 'devin_acp_writer' : row.held ? 'devin_acp_external_writer' : 'devin_acp_directory',
      lastUsed: row.updatedAt, actions: [],
    });
  }
}

export const devinOverview = {
  refresh, settle: refresh, prepareMcp: refresh, collect,
  windowRows: row => !!row.workspace && !row.host,
  excludeRow: (key, _row, rows, catalog) => !rows.has(key) && catalog?.removed?.includes(key),
  project({ row, key, source, local }) {
    const currentRenderer = source.snapshot?.chat?.thread === key && !source.snapshot.chat.readonly;
    return { owner: Number(currentRenderer) * 2 + Number(key.startsWith('acp/devin-cli/') ? !!source.devinCatalog?.get(key)?.workspace
      : local.has(key) || source.devinCatalog?.has(key)), fields: { ...editor, currentRenderer } };
  },
  normalizeStatus(value, row) {
    if (value.statusKnown && row.busy === false && value.run?.status === 'unknown') value.run = null;
  },
  async preview(device, session, { win, windowId, threadId }) {
    if (session.transport !== DEVIN_ACP) return;
    const history = await devinAcp.history(devinAcpBinding(device, session.workspace, threadId)).catch(() => null);
    const text = row => row?.blocks.filter(block => block.type === 'text').map(block => block.text).join('') || '';
    const rows = history?.rows || [];
    const last = text(rows.findLast(row => row.role === 'assistant')).slice(-600);
    return { win, windowId, threadId, available: !!history, last,
      text: rows.slice(Math.max(0, rows.findLastIndex(row => row.role === 'user'))).map(text).filter(Boolean).join('\n\n').slice(-600) };
  },
  previewSource(session, threadId, windowId) {
    if (!session.host && session.workspace) return devinSource(threadId, windowId, { root: session.workspace });
  },
  favoriteFields: { devin: true },
};
