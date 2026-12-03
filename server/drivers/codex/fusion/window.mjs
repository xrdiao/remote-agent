import { Cdp } from '../../../cdp.mjs';
import { helpersCall } from '../../../page/build.mjs';
import { CODEX_CDP_URL } from '../../../config.mjs';
import { codexWindows } from '../window/discovery.mjs';
import { NativeAgentProvider } from '../../../fusion/providers/window.mjs';
import { answerCodexNative, callCodexWindow, cancelCodexNative, submitCodexNative, updateCodexNativeSettings } from '../operations.mjs';

export class CodexWindowProvider extends NativeAgentProvider {
  callCarrier(context, code, native) { return context.source.composerCall(code, native); }
  requiresRequestId(action) { return action.kind === 'codexRequest' && String(action.id).startsWith('async:'); }

  async prepareCarriers(pages) {
    const ready = await Promise.allSettled(pages.map(async page => {
      const cdp = new Cdp(page.ws);
      try {
        await cdp.connect();
        return await cdp.evaluate(helpersCall("nativeSessionInfo('codex', '', 'creationReady')")) ? page : null;
      } finally { cdp.close(); }
    }));
    pages = ready.flatMap(row => row.status === 'fulfilled' && row.value ? [row.value] : []);
    if (!pages.length) throw new Error('已打开的 Codex 面板未提供 Fusion 所需的原生会话管理接口');
    return pages;
  }

  async carriers() {
    const app = this.app;
    return (await codexWindows(CODEX_CDP_URL, false)).filter(row => row.chatWs)
      .map(row => ({ id: row.pageId, app, editorWs: row.ws, ws: row.chatWs, title: row.rawTitle }));
  }

  constructor(definition) {
    super({ app: definition.id, name: definition.name, transport: definition.fusion.routes.window.transport,
      mcpNamespace: 'ra-fusion' });
    this.toolReceiptSource = 'thread/read';
    this.legacyDispatch = '旧原生工具若没有tasks[].worker，把Worker选择放在input中，格式是按task ID索引的JSON字符串；若cost结构要求selfExecute、delegate、overhead，填简短估计或未知。';
  }

  info(agent, context, catalog, value = null) {
    return callCodexWindow(code => agent.call(context, code), context.native.threadId, 'nativeSessionInfo', catalog, value);
  }

  action(agent, context, action, value) {
    const id = context.native.threadId, call = code => agent.call(context, code);
    if (action === 'send') return submitCodexNative({ call, id, value });
    if (action === 'stop') return cancelCodexNative({ call, id, value });
    if (['model', 'effort'].includes(action)) return updateCodexNativeSettings({ call, id, action, value });
    return callCodexWindow(call, id, 'nativeSessionAction', action, value);
  }

  interaction(agent, context, action) {
    if (action.kind !== 'codexRequest') return super.interaction(agent, context, action);
    return answerCodexNative({ call: code => agent.call(context, code),
      args: [String(action.id), Number(action.n), action.fields || []] });
  }
}
