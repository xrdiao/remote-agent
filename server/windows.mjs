import { discoverCursorWindows } from './drivers/cursor/discovery.mjs';
import { discoverDevinWindows } from './drivers/devin/discovery.mjs';
import { agentDefinitions, connectionAgentIds } from './agents/definitions.mjs';
import { EDITORS } from './config.mjs';
import { discoverCodexWindows } from './drivers/codex/window/discovery.mjs';
import { editorWorkbenches } from './window-targets.mjs';

export { editorWorkbenches };

const desktopDiscovery = Object.freeze({ cursor: discoverCursorWindows, devin: discoverDevinWindows, codex: discoverCodexWindows });

const discoveryOrder = [...connectionAgentIds].sort((a, b) =>
  Number(agentDefinitions[b].ui.kind === 'window') - Number(agentDefinitions[a].ui.kind === 'window'));

export async function listWindows(report = null, app = null, { desktopOnly = false } = {}) {
  const lists = await Promise.all(EDITORS.filter(ed => !app || ed.app === app).map(async ed => {
    try {
      return await desktopDiscovery[ed.app](ed, report);
    } catch (error) {
      report?.push({ app: ed.app, windows: 0, address: ed.url, error: String(error), timeout: error.name === 'TimeoutError' });
      return [];
    }
  }));
  const wins = lists.flat();
  if (desktopOnly) return wins;
  const { getUiAdapter } = await import('./agents/registry.mjs');
  for (const id of discoveryOrder.filter(id => !app || app === id)) {
    const ui = getUiAdapter(id);
    if (ui?.kind === 'window') {
      const discover = ui.adapter.discoverAdditionalWindows
        || (!wins.some(win => win.app === id) && ui.adapter.discoverWithoutWindow);
      if (discover) wins.push(...await discover(report));
    } else if (ui) wins.push(...await ui.discover(report));
  }
  if (!wins.length) throw new Error('连不上 Cursor、Devin 或 Codex。Cursor 用调试端口 9222，Devin 用 ./scripts/start-devin.sh（端口 9223），Codex 用 ./scripts/start-codex.sh（端口 9224）');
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
