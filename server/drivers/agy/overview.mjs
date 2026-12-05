import path from 'node:path';
import { fusionSessionKey } from '../../../lib/session-library.mjs';
import { pathKey, projectPathAllowed } from '../../../lib/platform.mjs';
import { safeHomePath } from '../../agent/project-paths.mjs';
import { AGY, AGY_TRANSPORT, agy } from './state.mjs';
import { agyDriver } from './ui.mjs';
import { DESKTOP, DESKTOP_WINDOW, agyDesktop, agyDesktopDriver, desktopBinding } from './desktop/runtime.mjs';

let catalog = [], read, last = 0;
function refreshAgyOverview() {
  if (read) return read;
  if (Date.now() - last < 5000) return Promise.resolve();
  read = Promise.allSettled([agyDriver.session.listSessions(), agyDesktopDriver.runtime.discover()]).then(([acp, desktop]) => {
    const native = desktop.status === 'fulfilled' ? desktop.value : { projects: [], rows: [] };
    const rows = [...(acp.value || []).map(row => ({ ...row, transport: AGY_TRANSPORT })),
      ...native.rows.map(row => ({ ...row, transport: DESKTOP })),
      ...native.projects.map(cwd => ({ cwd, transport: DESKTOP }))];

    const { home } = safeHomePath();
    catalog = rows.filter(row => projectPathAllowed(row.cwd, home));
  }, () => { catalog = []; }).finally(() => { read = null; last = Date.now(); });
  return read;
}
export const agyOverview = {
  refresh: refreshAgyOverview,
  settle: refreshAgyOverview,
  prepareMcp: refreshAgyOverview,
  beforeManage: refreshAgyOverview,
  async manage(device, row, action) {
    if (row.transport !== DESKTOP) return action === 'actions' ? { actions: [] } : null;
    const binding = desktopBinding(device, row.workspace, row.threadId, 'pwa');
    if (action === 'actions') return agyDesktopDriver.session.manageSession(binding, { action });
    if (!['archive','remove'].includes(action)) throw Error('Antigravity 桌面仅支持原生归档');
    const result = await agyDesktopDriver.session.manageSession(binding, { action: 'archive' });
    catalog = catalog.filter(item => item.transport !== DESKTOP || item.sessionId !== row.threadId || item.cwd !== row.workspace);
    return { ...result, ok: true };
  },
  collect({ selectedThread, headless, selection, api, selectionMatches, excluded }) {
    if (!headless && !selection) return;
    const projects = new Map();
    for (const row of selectedThread ? catalog.filter(row => row.sessionId === selectedThread) : catalog) {
      const desktop = row.transport === DESKTOP;
      const windowId = desktop ? DESKTOP_WINDOW : row.cwd;
      if (selectionMatches && !selectionMatches(selection, AGY, windowId)) continue;
      const identity = fusionSessionKey(AGY, row.sessionId, windowId);
      if (row.sessionId && (excluded?.sessions?.has(identity) || !selectedThread && excluded?.mainSessions?.has(identity))) continue;
      const projectId = JSON.stringify([AGY, row.transport, pathKey(row.cwd)]);
      const project = { projectId, win: AGY, app: AGY, windowId, workspace: row.cwd, host: '', project: path.basename(row.cwd),
        ...(desktop && { projectAddressed: true }), transport: row.transport, transportLabel: desktop ? 'Desktop' : 'ACP', routeReason: desktop ? 'native_desktop_conversation' : 'native_acp_session' };
      projects.set(projectId, project);
      if (!row.sessionId) continue;
      const turn = desktop ? undefined : agy.active.get(row.sessionId);
      const native = agyDesktop.active;
      const pending = desktop && native?.binding.threadId === row.sessionId && native.binding.projectPath === row.cwd ? native : turn;
      api.sessions.push({ ...project, threadId: row.sessionId, title: row.title || 'Antigravity',
        busy: desktop ? row.busy : Boolean(turn), waiting: (desktop ? row.waiting : turn?.pending.size) ? 'approval' : '',
        waitingText: [...(pending?.pending.values() || [])].map(request => request.command || request.title).filter(Boolean).join('\n') || row.waitingText || '',
        statusKnown: desktop || Boolean(turn?.accepted), lastUsed: row.updatedAt, actions: [] });
    }
    api.windows.push(...projects.values());
  },
};
