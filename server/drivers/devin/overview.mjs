import { devinSource } from '../../native-windows.mjs';

export const devinOverview = {
  windowRows: row => !!row.workspace && !row.host,
  excludeRow: (key, _row, rows, catalog) => !rows.has(key) && catalog?.removed?.includes(key),
  project({ row, key, source, local }) {
    return { owner: Number(key.startsWith('acp/devin-cli/') ? !!source.devinCatalog?.get(key)?.workspace
      : local.has(key) || source.devinCatalog?.has(key)) };
  },
  normalizeStatus(value, row) {
    if (value.statusKnown && row.busy === false && value.run?.status === 'unknown') value.run = null;
  },
  previewSource(session, threadId, windowId) {
    if (!session.host && session.workspace) return devinSource(threadId, windowId, { root: session.workspace });
  },
  favoriteFields: { devin: true },
};
