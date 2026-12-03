import { DesktopWindowProvider } from '../shared/desktop-window-provider.mjs';

export class DevinWindowProvider extends DesktopWindowProvider {
  interaction(agent, context, action) {
    if (['codexRequest', 'question'].includes(action.kind)) return this.action(agent, context, 'question', action);
    return super.interaction(agent, context, action);
  }
}
