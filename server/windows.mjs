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

export async function listWindows(report = null, app = null) {
  const lists = await Promise.all(EDITORS.filter(ed => !app || ed.app === app).map(async ed => {
    try {
      return await desktopDiscovery[ed.app](ed, report);
    } catch (error) {
      report?.push({ app: ed.app, windows: 0, address: ed.url, error: String(error), timeout: error.name === 'TimeoutError' });
      return [];
    }
  }));
  const wins = lists.flat();
  const { getUiAdapter } = await import('./agents/registry.mjs');
  for (const id of discoveryOrder.filter(id => !app || app === id)) {
    const ui = getUiAdapter(id);
    if (ui?.kind === 'window') {
      if (!wins.some(win => win.app === id)) wins.push(...await ui.adapter.discoverWithoutWindow?.(report) || []);
    } else if (ui) wins.push(...await ui.discover(report));
  }
  if (!wins.length) throw new Error('连不上 Cursor、Devin 或 Codex。Cursor 用调试端口 9222，Devin 用 ./scripts/start-devin.sh（端口 9223），Codex 用 ./scripts/start-codex.sh（端口 9224）');
  return wins;
}

export function phoneWindows(wins, current) {
  const apps = [...new Set(wins.filter(w => connectionAgentIds.includes(w.app)).map(w => w.app))];
  return apps.map(app => {
    const rows = wins.filter(w => w.app === app);
    const row = rows.find(w => w.id === current) || rows[0];
    return { id: row.id, title: agentDefinitions[app]?.name || app,
      kind: row.kind, app, windowIds: rows.map(w => w.id) };
  });
}
