import { agentDefinitions, connectionAgentIds } from './agents/definitions.mjs';
import { EDITORS } from './config.mjs';
import { editorWorkbenches } from './window-targets.mjs';

export { editorWorkbenches };


const discoveryOrder = [...connectionAgentIds].sort((a, b) =>
  Number(agentDefinitions[b].ui.kind === 'window') - Number(agentDefinitions[a].ui.kind === 'window'));

export async function listWindows(report = null, app = null, { desktopOnly = false } = {}) {
  const { getAgent, getUiAdapter } = await import('./agents/registry.mjs');
  const lists = await Promise.all(EDITORS.filter(ed => getAgent(ed.app)?.discoverDesktop && (!app || ed.app === app)).map(async ed => {
    try {
      return await getAgent(ed.app).discoverDesktop(ed, report);
    } catch (error) {
      report?.push({ app: ed.app, windows: 0, address: ed.url, error: String(error), timeout: error.name === 'TimeoutError' });
      return [];
    }
  }));
  const wins = lists.flat();
  if (desktopOnly) return wins;
  for (const id of discoveryOrder.filter(id => !app || app === id)) {
    const ui = getUiAdapter(id);
    if (ui?.kind === 'window') {
      const discover = ui.adapter.discoverAdditionalWindows
        || (!wins.some(win => win.app === id) && ui.adapter.discoverWithoutWindow);
      if (discover) wins.push(...await discover(report));
    } else if (ui) wins.push(...await ui.discover(report));
  }
  if (!wins.length) {
    const addresses = EDITORS.filter(ed => !app || ed.app === app)
      .map(ed => (agentDefinitions[ed.app]?.name || ed.app) + ' ' + ed.url).join('、');
    throw new Error('连不上已启用的 Agent' + (addresses ? '。请检查调试地址：' + addresses : ''));
  }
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
