import { fusionSessionKey } from '../../../../lib/session-library.mjs';
import path from 'node:path';
import { readLibrary } from '../../../../lib/session-library.mjs';
import { projectPathAllowed } from '../../../../lib/platform.mjs';
import { safeHomePath } from '../../../agent/project-paths.mjs';
import { GROK_TRANSPORT, GROK_WINDOW } from './client.mjs';
import { grokAcp } from './state.mjs';

let catalog = [], refreshing, refreshedAt = 0;
async function refresh() {
  if (Date.now() - refreshedAt < 3000) return refreshing;
  refreshing ||= grokAcp.list().then(rows => { catalog = rows; }, () => { catalog = []; })
    .finally(() => { refreshedAt = Date.now(); refreshing = null; });
  return refreshing;
}
grokAcp.on('directory', () => { refreshedAt = 0; });
grokAcp.on('change', (_binding, _turn, terminal) => { if (terminal) refreshedAt = 0; });

export const grokOverview = {
  refresh, settle: refresh,
  collect({ selection, selectedThread, excluded, projectId, api, selectionMatches }) {
    if (!selectionMatches(selection, 'cursor', GROK_WINDOW)) return;
    const home = safeHomePath().home, library = readLibrary().cursor || {};
    const projects = new Map();
    for (const row of catalog) {
      if (selection && row.id !== selectedThread || !projectPathAllowed(row.cwd, home)
          || excluded.sessions.has(fusionSessionKey('cursor', row.id, GROK_WINDOW))
          || excluded.mainSessions.has(fusionSessionKey('cursor', row.id, GROK_WINDOW)) || library[row.id]?.archived || library[row.id]?.deleted) continue;
      const key = projectId('cursor', row.cwd, '', GROK_WINDOW);
      const window = { app: 'cursor', win: 'cursor', windowId: GROK_WINDOW, host: '', workspace: row.cwd,
        projectId: key, project: path.basename(row.cwd) };
      projects.set(key, window);
      const turn = grokAcp.active.get(row.id);
      const active = turn?.binding.projectPath === row.cwd && !turn.terminal;
      api.sessions.push({ ...window, threadId: row.id, title: row.title || 'Grok',
        transport: GROK_TRANSPORT, transportLabel: 'Grok ACP',
        routeReason: active ? 'grok_acp_writer' : 'grok_acp_directory',
        busy: !!active, waiting: active && turn.pending.size ? 'approval' : '',
        waitingText: active ? [...turn.pending.values()].map(request => request.command || request.title).filter(Boolean).join('\n') : '',
        statusKnown: !!turn, observedAt: turn?.observedAt || refreshedAt, actions: [], lastUsed: row.updatedAt,
      });
    }
    api.windows.push(...projects.values());
  },
};
