import { acpWaiting, acpPwaInteraction } from '../shared/acp-elicitation.mjs';
import { manageAcpSession } from '../shared/acp-session-actions.mjs';
import { dshBinding } from './driver.mjs';
import path from 'node:path';
import { fusionSessionKey } from '../../../lib/session-library.mjs';
import { pathKey, projectPathAllowed } from '../../../lib/platform.mjs';
import { safeHomePath } from '../../agent/project-paths.mjs';
import { DSH, DSH_TRANSPORT, dsh } from './state.mjs';
import { dshDriver } from './ui.mjs';

let catalog = [], read, last = 0, revision = 0;
dsh.on('catalog', created => {
  revision++;
  last = 0;
  if (created) catalog = [...catalog.filter(row => row.transport !== DSH_TRANSPORT || row.sessionId !== created.sessionId),
    { ...created, transport: DSH_TRANSPORT }];
});
function refreshDshOverview() {
  if (read) return read;
  if (Date.now() - last < 5000) return Promise.resolve();
  const requested = revision;
  read = Promise.allSettled([dshDriver.session.listSessions()]).then(([rows]) => {
    if (requested !== revision) return;
    const { home } = safeHomePath();
    catalog = (rows.status === 'fulfilled' ? rows.value : []).map(row => ({ ...row, transport: DSH_TRANSPORT }))
      .filter(row => projectPathAllowed(row.cwd, home));
    last = Date.now();
  }).finally(() => { read = null; });
  return read;
}
export const dshOverview = {
  refresh: refreshDshOverview,
  settle: refreshDshOverview,
  prepareMcp: refreshDshOverview,
  beforeManage: refreshDshOverview,
  async manage(device, row, action, name) {
    if (row.transport !== DSH_TRANSPORT) return;
    return manageAcpSession(dshDriver, dshBinding(device, row.workspace, row.threadId, 'pwa'), action, name);
  },
  collect({ deviceId, selectedThread, headless, selection, api, selectionMatches, excluded }) {
    if (!headless && !selection) return;
    const projects = new Map();
    for (const row of selectedThread ? catalog.filter(row => row.sessionId === selectedThread) : catalog) {
      const windowId = row.cwd;
      if (selectionMatches && !selectionMatches(selection, DSH, windowId)) continue;
      const identity = fusionSessionKey(DSH, row.sessionId, windowId);
      if (row.sessionId && (excluded?.sessions?.has(identity) || !selectedThread && excluded?.mainSessions?.has(identity))) continue;
      const projectId = JSON.stringify([DSH, DSH_TRANSPORT, pathKey(row.cwd)]);
      const project = { projectId, win: DSH, app: DSH, windowId, workspace: row.cwd, host: '', project: path.basename(row.cwd),
        transport: DSH_TRANSPORT, transportLabel: 'ACP', routeReason: 'native_acp_session' };
      projects.set(projectId, project);
      if (!row.sessionId) continue;
      const turn = dsh.active.get(row.sessionId);
      const wait = acpPwaInteraction(dshBinding(deviceId, row.cwd, row.sessionId), turn).status;
      api.sessions.push({ ...project, threadId: row.sessionId, title: row.title || 'DeepSeek Harness',
        busy: Boolean(turn && !turn.terminal), ...wait, waiting: wait.waiting || '',
        waitingText: wait.waitingText || '', statusKnown: Boolean(turn?.accepted), lastUsed: row.updatedAt, actions: [] });
    }
    api.windows.push(...projects.values());
  },
};
