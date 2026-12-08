import { devinAcpUi } from './acp/ui.mjs';
import { DEVIN_ACP_WINDOW } from './acp/client.mjs';
import { devinAcp, devinNativeId } from './acp/state.mjs';

export const adapter = {
  attach(request) {
    const address = request.windowId || (request.id?.startsWith('devin:') ? request.id : '');
    if (address && !['devin', DEVIN_ACP_WINDOW, 'devin:' + DEVIN_ACP_WINDOW].includes(address))
      throw Error('所选 Devin 窗口已退役，请选择 Devin ACP');
    if (request.threadId && !devinNativeId(request.threadId)) throw Error('找不到此 Devin ACP 会话');
    return devinAcpUi.attach.call(this, request);
  },
  setMode: devinAcpUi.setMode,
  detach: devinAcpUi.detach,
  currentRoots: devinAcpUi.roots,
  terminalProject() { return devinAcpUi.roots.call(this)[0]; },
  async sessionMissing(selection) {
    if (!devinNativeId(selection.threadId)) return;
    const probe = await devinAcp.probe();
    return probe.available && !(await devinAcp.list(selection.project.root)).some(row => row.id === selection.threadId);
  },
  async discoverAdditionalWindows(report) {
    const status = await devinAcp.probe();
    if (status.available) return [{ id: 'devin:' + DEVIN_ACP_WINDOW, app: 'devin', title: 'Devin', kind: 'local',
      windowId: DEVIN_ACP_WINDOW, transportLabel: 'Devin ACP' }];
    report?.push({ app: 'devin', windows: 0, error: status.reason });
    return [];
  },
};

export const nativeCapabilities = { headless: devinAcpUi, backend: devinAcpUi };
