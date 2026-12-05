import { NativeAgentProvider } from '../../fusion/providers/window.mjs';

const expression = (app, id, action, value) =>
  `nativeSessionAction(${JSON.stringify(app)}, ${JSON.stringify(id)}, ${JSON.stringify(action)}, ${JSON.stringify(value)})`;

export function desktopWindowAction(call, app, id, action, value) {
  return call(expression(app, id, action, value));
}

export class DesktopWindowProvider extends NativeAgentProvider {
  constructor(definition) {
    super({ app: definition.id, name: definition.name, transport: definition.fusion.routes.window.transport });
  }
  action(agent, context, action, value) {
    return desktopWindowAction(code => agent.call(context, code), this.app, context.native.threadId, action, value);
  }
}
