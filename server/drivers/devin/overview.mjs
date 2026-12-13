import path from 'node:path';
import { projectPathAllowed } from '../../../lib/platform.mjs';
import { fusionSessionKey, readLibrary } from '../../../lib/session-library.mjs';
import { safeHomePath } from '../../agent/project-paths.mjs';
import { DEVIN_ACP, DEVIN_ACP_WINDOW } from './acp/client.mjs';
import { devinAcp, devinAcpBinding, devinSessionStatus } from './acp/state.mjs';
import { devinAcpDriver } from './acp/driver.mjs';
import { manageAcpSession, previewAcpSession } from '../shared/acp-session-actions.mjs';
import { acpPwaInteraction } from '../shared/acp-elicitation.mjs';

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
devinAcp.on('directory', created => {
  revision++;
  refreshedAt = 0;
  if (created) catalog = [...catalog.filter(row => row.id !== created.id), created];
});

devinAcp.on('change', (binding, turn) => {
  if (!turn.terminal) return;
  revision++;
  refreshedAt = 0;
  catalog = catalog.map(row => row.id === binding.threadId && row.cwd === binding.projectPath
    ? { ...row, state: undefined, busy: false, waiting: '' } : row);
});

function collect({ deviceId, selection, selectedThread, excluded, projectId, api }) {
  const { home } = safeHomePath(), library = readLibrary().devin || {};
  for (const row of catalog) {
    if (selection && row.id !== selectedThread || !projectPathAllowed(row.cwd, home) || excluded?.sessions?.has(fusionSessionKey('devin', row.id, DEVIN_ACP_WINDOW))) continue;
    const key = projectId('devin', row.cwd, '', DEVIN_ACP_WINDOW);
    const turn = devinAcp.active.get(row.id);
    const local = turn?.binding.projectPath === row.cwd;
    const saved = library[row.id];
    if (row.archived || saved?.archived || saved?.deleted) continue;
    const interaction = acpPwaInteraction(devinAcpBinding(deviceId, row.cwd, row.id), turn).status;
    // The daemon's directory state carries no permission/question ID or owner.
    const status = local ? { busy: !turn.terminal && !interaction.waiting, statusKnown: true } : devinSessionStatus(row);
    const external = !local && row.held && row.state === 'waiting';
    const win = { win: 'devin', app: 'devin', windowId: DEVIN_ACP_WINDOW, host: '', workspace: row.cwd, projectId: key, project: path.basename(row.cwd) };
    api.windows.push(win);
    api.sessions.push({ ...win, ...backend, threadId: row.id, title: row.title || 'Devin',
      ...status, ...interaction,
      ...(external && { interactionUnavailable: 'other_owner' }),
      observedAt: local ? turn.observedAt : refreshedAt,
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
  normalizeStatus(value) {
    if (value.statusKnown && value.run?.status === 'unknown') value.run = null;
  },
  preview(device, session, target) {
    if (session.transport !== DEVIN_ACP) return;
    return previewAcpSession(devinAcpDriver, devinAcpBinding(device, session.workspace, session.threadId), target);
  },
  favoriteFields: { devin: true },
};
