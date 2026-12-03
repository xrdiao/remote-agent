import { NativeAgentProvider } from '../../../fusion/providers/window.mjs';
import { answerCodexNative, callCodexWindow, cancelCodexNative, submitCodexNative, updateCodexNativeSettings } from '../operations.mjs';

export class CodexWindowProvider extends NativeAgentProvider {
  constructor(definition) {
    super({ app: definition.id, name: definition.name, transport: definition.fusion.routes.window.transport,
      mcpNamespace: 'ra-fusion' });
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
