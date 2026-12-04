import path from 'node:path';
import { pathKey, projectPathAllowed } from '../../../lib/platform.mjs';
import { safeHomePath } from '../../agent/project-paths.mjs';
import { AGY, agy } from './state.mjs';
import { agyDriver } from './ui.mjs';

let catalog = [], read, last = 0;
export function refreshAgyOverview() {
  if (read) return read;
  if (Date.now() - last < 5000) return Promise.resolve();
  read = agyDriver.session.listSessions().then(rows => {
    const { home } = safeHomePath();
    catalog = rows.filter(row => projectPathAllowed(row.cwd, home));
  }, () => { catalog = []; }).finally(() => { read = null; last = Date.now(); });
  return read;
}
export const agyOverview = {
  refresh: refreshAgyOverview,
  settle: refreshAgyOverview,
  prepareMcp: refreshAgyOverview,
  collect({ selectedThread, headless, selection, api }) {
    if (!headless && !selection) return;
    const projects = new Map();
    for (const row of selectedThread ? catalog.filter(row => row.sessionId === selectedThread) : catalog) {
      const projectId = JSON.stringify([AGY, '', pathKey(row.cwd)]);
      const project = { projectId, win: AGY, app: AGY, windowId: row.cwd, workspace: row.cwd, host: '', project: path.basename(row.cwd) };
      projects.set(projectId, project);
      const turn = agy.active.get(row.sessionId);
      api.sessions.push({ ...project, threadId: row.sessionId, title: row.title || 'Antigravity',
        busy: Boolean(turn), waiting: turn?.pending.size ? 'approval' : '', statusKnown: Boolean(turn?.accepted),
        lastUsed: row.updatedAt, actions: [] });
    }
    api.windows.push(...projects.values());
  },
};
