import { acpWaiting } from '../shared/acp-elicitation.mjs';
import path from 'node:path';
import { projectPathAllowed } from '../../../lib/platform.mjs';
import { fusionSessionKey, readLibrary } from '../../../lib/session-library.mjs';
import { safeHomePath } from '../../agent/project-paths.mjs';
import { devinSource } from '../../native-windows.mjs';
import { DEVIN_ACP, DEVIN_ACP_WINDOW } from './acp/client.mjs';
import { devinAcp, devinAcpBinding } from './acp/state.mjs';
import { devinAcpDriver } from './acp/driver.mjs';
import { manageAcpSession, previewAcpSession } from '../shared/acp-session-actions.mjs';

const editor = { transport: 'devin:cdp', transportLabel: 'Devin Desktop' };
const backend = { transport: DEVIN_ACP, transportLabel: 'ACP' };
let catalog = [], inFlight, refreshedAt = 0, revision = 0;
const refresh = () => {
  if (Date.now() - refreshedAt < 3000) return Promise.resolve();
  const snapshot = revision;
  const commit = rows => {
    if (snapshot !== revision) return;
    catalog = rows;
    refreshedAt = Date.now();
  };
  inFlight ||= devinAcp.list().then(commit, () => commit([])).finally(() => { inFlight = null; });
  return inFlight;
};
devinAcp.on('directory', () => { revision++; refreshedAt = 0; });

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
      busy: local ? !turn.terminal : row.busy, ...acpWaiting(local ? turn : null),
      statusKnown: local || !row.held || !!row.state, observedAt: local ? turn.observedAt : refreshedAt,
      routeReason: local ? 'devin_acp_writer' : row.held ? 'devin_acp_external_writer' : 'devin_acp_directory',
      lastUsed: row.updatedAt, actions: [],
    });
  }
}

export const devinOverview = {
  refresh, settle: refresh, prepareMcp: refresh, collect,
  beforeManage: refresh,
  async manage(device, session, action, name) {
    if (session.transport !== DEVIN_ACP) return;
    const binding = devinAcpBinding(device, session.workspace, session.threadId);
    const result = await manageAcpSession(devinAcpDriver, binding, action === 'remove' ? 'archive' : action, name);
    if (result.action === 'archive') catalog = catalog.filter(row => row.id !== session.threadId);
    else if (result.action === 'rename') catalog = catalog.map(row => row.id === session.threadId ? { ...row, title: result.title } : row);
    return result;
  },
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
  preview(device, session, target) {
    if (session.transport !== DEVIN_ACP) return;
    return previewAcpSession(devinAcpDriver, devinAcpBinding(device, session.workspace, session.threadId), target);
  },
  previewSource(session, threadId, windowId) {
    if (!session.host && session.workspace) return devinSource(threadId, windowId, { root: session.workspace });
  },
  favoriteFields: { devin: true },
};
