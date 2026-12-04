import { createAcpWindowUi } from '../../shared/acp-window-ui.mjs';
import { DEVIN_ACP_WINDOW } from './client.mjs';
import { devinAcp, devinAcpBinding, devinProject } from './state.mjs';
import { devinAcpDriver, unsupportedAcp } from './driver.mjs';
import { devinAcpQueue } from './queue.mjs';

const labels = {
  devin_acp_executable_unavailable: '找不到可执行的 Devin CLI',
  devin_acp_executable_path_invalid: 'RA_DEVIN_BIN 必须是绝对路径',
  devin_acp_handshake_failed: 'Devin CLI 的 ACP 握手失败',
  devin_acp_protocol_unsupported: '当前 Devin CLI 版本不支持受管的 ACP 连接',
  devin_acp_authentication_required: 'Devin CLI 尚未登录，请在电脑上登录',
  native_session_claimed: '此会话由另一 Devin 客户端持有，请使用原窗口或等它关闭会话',
};
const view = createAcpWindowUi({
  app: 'devin', name: 'Devin', windowId: DEVIN_ACP_WINDOW, makeBinding: devinAcpBinding, project: devinProject,
  runtime: devinAcp, driver: devinAcpDriver, queue: devinAcpQueue, unsupported: unsupportedAcp, labels,
});
export const attachDevinAcp = view.attach;
export const setDevinAcpMode = view.setMode;
export const devinAcpChat = view.chat;
export const devinAcpUi = view;
