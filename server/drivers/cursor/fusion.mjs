import { DesktopWindowProvider } from '../shared/desktop-window-provider.mjs';

export class CursorWindowProvider extends DesktopWindowProvider {
  interaction(agent, context, action) {
    if (action.kind === 'question') return this.action(agent, context, 'question', action);
    if (action.kind === 'button') return this.action(agent, context, 'permission', action.actionId);
    return super.interaction(agent, context, action);
  }
}
