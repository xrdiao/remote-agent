import { readGrokQuota } from './quota.mjs';
import { readGrokContext } from './context.mjs';
import { createAcpWindowUi } from '../../shared/acp-window-ui.mjs';
import { GROK_WINDOW } from './client.mjs';
import { grokAcp, grokBinding, grokProject } from './state.mjs';
import { grokDriver, unsupportedGrok } from './driver.mjs';
import { grokQueue } from './queue.mjs';

const labels = {
  grok_acp_executable_unavailable: '未在 PATH 或 ~/.local/bin 找到可执行的 Grok CLI',
  grok_acp_executable_path_invalid: 'RA_CURSOR_BIN 必须是绝对可执行路径',
  grok_acp_handshake_failed: 'Grok CLI 的 ACP 握手失败',
  grok_acp_protocol_unsupported: '当前 Grok CLI 的 ACP 接口不兼容',
  grok_acp_authentication_required: 'Grok CLI 尚未登录，请在本机登录',
  grok_acp_connection_closed: 'Grok CLI 的 ACP 连接已断开',
  native_session_claimed: '这个会话由其他连接持有',
};
export const grokUi = createAcpWindowUi({
  app: 'cursor', name: 'Grok Build', windowId: GROK_WINDOW, makeBinding: grokBinding,
  project: grokProject, runtime: grokAcp, driver: grokDriver, queue: grokQueue,
  unsupported: unsupportedGrok, labels, renderImages: true, effort: true,
  accountUsage: readGrokQuota, readContext: readGrokContext,
  startView: () => grokDriver.runtime.probe(),
  mainContext(view, required) {
    const run = view.fusionRun;
    if (!run || run.removedAt || run.deviceId !== view.deviceId) return;
    const binding = run.bindings.find(row => row.id === run.main.bindingId && row.app === 'cursor'
      && row.windowId === GROK_WINDOW && row.threadId === view.threadId
      && row.project.root === view.nativeProject && !row.project.host);
    if (!binding) return;
    const context = view.fusionWorker().controller.context;
    if (context?.ref.deviceId === 'fusion:' + binding.id && context.fusionMcp) return context;
    if (required) throw Error('Grok Fusion 主会话的 MCP 通道尚未就绪');
  },
  capabilities: { effort: true, usage: true },
});
