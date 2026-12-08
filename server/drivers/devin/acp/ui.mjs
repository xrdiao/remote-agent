import { readDevinAcpQuota } from '../quota.mjs';
import { createAcpWindowUi } from '../../shared/acp-window-ui.mjs';
import { DEVIN_ACP_WINDOW } from './client.mjs';
import { devinAcp, devinAcpBinding, devinProject } from './state.mjs';
import { devinAcpDriver, unsupportedAcp } from './driver.mjs';
import { nativeSessionSource } from '../../../native-windows.mjs';
import { devinAcpQueue } from './queue.mjs';
import { devinFusionMenu } from './fusion-menu.mjs';

const labels = {
  devin_acp_executable_unavailable: '找不到可执行的 Devin CLI',
  devin_acp_executable_path_invalid: 'RA_DEVIN_BIN 必须是绝对路径',
  devin_acp_handshake_failed: 'Devin CLI 的 ACP 握手失败',
  devin_acp_protocol_unsupported: '当前 Devin CLI 版本不支持受管的 ACP 连接',
  devin_acp_authentication_required: 'Devin CLI 尚未登录，请在电脑上登录',
  native_operation_unsupported: '当前 Devin ACP 不支持该会话操作',
  session_busy_or_waiting: '请等当前轮次结束后再修改',
  native_session_claimed: '此会话由另一 Devin 客户端持有，请使用原窗口或等它关闭会话',
};
const view = createAcpWindowUi({
  app: 'devin', name: 'Devin', windowId: DEVIN_ACP_WINDOW, makeBinding: devinAcpBinding, project: devinProject,
  runtime: devinAcp, driver: devinAcpDriver, queue: devinAcpQueue, unsupported: unsupportedAcp, labels, renderImages: true,
  effort: true, capabilities: { effort: true, usage: true },
  accountUsage: readDevinAcpQuota, modelMenu: devinFusionMenu,
  startView: () => devinAcp.probe(),
  mainContext(view, required) {
    const run = view.fusionRun;
    if (!run || run.removedAt || run.deviceId !== view.deviceId) return;
    const main = run.bindings.find(row => row.id === run.main.bindingId && row.app === 'devin'
      && row.threadId === view.threadId && row.project.root === view.nativeProject && !row.project.host);
    if (!main) return;
    const context = view.fusionWorker().controller.context;
    if (context?.ref?.deviceId === 'fusion:' + main.id && context.ref.projectPath === view.nativeProject
        && context.ref.threadId === main.threadId && context.fusionMcp) return context;
    if (required) throw Error('Devin Fusion 主会话的 MCP 通道尚未就绪');
  },
  async onClaimed(request, binding) {
    if (devinAcp.active.has(binding.threadId) || devinAcp.locks.has(binding.threadId)) return;
    const source = await nativeSessionSource('devin', binding.threadId, request.windowId, { root: binding.projectPath }, { currentOnly: true });
    return source?.win;
  },
});
export const attachDevinAcp = view.attach;
export const setDevinAcpMode = view.setMode;
export const devinAcpChat = view.chat;
export const devinAcpUi = view;
