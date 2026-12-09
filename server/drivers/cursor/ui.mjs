import { grokUi } from './acp/ui.mjs';
import { GROK_WINDOW } from './acp/client.mjs';
import { grokAcp, isGrokThread } from './acp/state.mjs';

export const adapter = {
  attach(request) {
    const address = request.windowId || (request.id?.startsWith('cursor:') ? request.id : '');
    if (address && address !== GROK_WINDOW && address !== 'cursor:' + GROK_WINDOW)
      throw Error('所选会话地址不可用，请选择 Grok Build');
    if (request.threadId && !isGrokThread(request.threadId)) throw Error('找不到此 Grok Build 会话');
    return grokUi.attach.call(this, request);
  },
  setMode: grokUi.setMode,
  detach: grokUi.detach,
  currentRoots: grokUi.roots,
  terminalProject() { return grokUi.roots.call(this)[0]; },
  async discoverAdditionalWindows(report) {
    const state = await grokAcp.probe();
    if (!state.available) {
      report?.push({ app: 'cursor', windows: 0, error: state.reason });
      return [];
    }
    report?.push({ app: 'cursor', windows: 1, transport: 'cursor:acp' });
    return [{ id: 'cursor:' + GROK_WINDOW, app: 'cursor', title: 'Grok Build', kind: 'local',
      windowId: GROK_WINDOW, transportLabel: 'Grok ACP' }];
  },
  async sessionMissing(selection) {
    if (selection.windowId !== GROK_WINDOW || !isGrokThread(selection.threadId)) return;
    const rows = await grokAcp.list(selection.project.root);
    return !rows.some(row => row.id === selection.threadId);
  },
};

export const nativeCapabilities = { headless: grokUi, backend: grokUi };
