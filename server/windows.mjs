import { discoverCursorWindows } from './drivers/cursor/discovery.mjs';
import { discoverDevinWindows } from './drivers/devin/discovery.mjs';
import { agentDefinitions, connectionAgentIds, isHeadlessAgent } from './agents/definitions.mjs';
import { EDITORS } from './config.mjs';
import { openCodeDriver } from './drivers/opencode/index.mjs';
import { codexBinary } from './drivers/codex/app-server/index.mjs';
import { codexWindows } from './drivers/codex/window/index.mjs';
import { editorWorkbenches } from './window-targets.mjs';

export { editorWorkbenches };

const desktopDiscovery = Object.freeze({ cursor: discoverCursorWindows, devin: discoverDevinWindows });

export async function listWindows(report = null, app = null) {
  const lists = await Promise.all(EDITORS.filter(ed => !app || ed.app === app).map(async ed => {
    try {
      if (ed.app === 'codex') {
        const pages = await codexWindows(ed.url, !!report, '', false);
        report?.push({ app: ed.app, windows: pages.length, address: ed.url });
        if (!pages.length) return [];
        // Several VS Code windows are agents inside one Codex entry, not separate phone windows.
        return [{ id: 'codex', title: 'Codex', ws: pages[0].ws, port: ed.url, app: 'codex', kind: 'local' }];
      }
      return await desktopDiscovery[ed.app](ed, report);
    } catch (error) {
      report?.push({ app: ed.app, windows: 0, address: ed.url, error: String(error), timeout: error.name === 'TimeoutError' });
      return [];
    }
  }));
  const wins = lists.flat();
  if ((!app || app === 'codex') && !wins.some(win => win.app === 'codex')) {
    try {
      await codexBinary();
      wins.push({ id: 'codex', title: 'Codex', app: 'codex', kind: 'api' });
    } catch (error) { report?.push({ app: 'codex', windows: 0, error: error.message }); }
  }
  if (!app || app === 'opencode') wins.push(...await openCodeDriver.runtime.discover(report));
  const headless = connectionAgentIds.filter(id => (!app || app === id) && isHeadlessAgent(id));
  if (headless.length) {
    const { getUiAdapter } = await import('./agents/registry.mjs');
    for (const id of headless) {
      const discover = getUiAdapter(id)?.discover;
      if (discover) wins.push(...await discover(report));
    }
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
