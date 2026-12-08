import { agentDefinitions, connectionAgentIds } from './agents/definitions.mjs';

export async function listWindows(report = null, app = null) {
  const { getUiAdapter } = await import('./agents/registry.mjs');
  const wins = [];
  for (const id of connectionAgentIds) {
    if (app && app !== id) continue;
    const ui = getUiAdapter(id);
    if (ui?.discover) wins.push(...await ui.discover(report));
  }
  if (!wins.length) throw Error('连不上已启用的 Agent');
  return wins;
}

export function phoneWindows(wins, current) {
  const groups = Map.groupBy(wins.filter(win => connectionAgentIds.includes(win.app)),
    win => win.transportLabel ? win.id : win.app);
  return [...groups.values()].map(rows => {
    const row = rows.find(win => win.id === current) || rows[0];
    return { id: row.id, title: agentDefinitions[row.app]?.name || row.app,
      kind: row.kind, app: row.app, windowIds: rows.map(win => win.id),
      ...(row.transportLabel && { windowId: row.windowId, transportLabel: row.transportLabel }) };
  });
}
