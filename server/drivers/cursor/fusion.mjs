import { Cdp } from '../../cdp.mjs';
import { helpersCall } from '../../page/build.mjs';
import { DesktopWindowProvider } from '../shared/desktop-window-provider.mjs';

export class CursorWindowProvider extends DesktopWindowProvider {
  async projectCarrier(pages, project) {
    let page;
    for (const candidate of pages.filter(row => row.title === 'Cursor Agents')) {
      const cdp = new Cdp(candidate.ws);
      try {
        await cdp.connect();
        if (await cdp.evaluate(helpersCall(`nativeSessionInfo('cursor', '', 'projectPlacement', ${JSON.stringify(project.root)})`))) {
          page = candidate;
          break;
        }
      } finally { cdp.close(); }
    }
    return page;
  }
  releaseCarrier(agent, context) {
    return this.action(agent, context, 'release', context.leaseId);
  }
  async workspacePlacement(agent, context, project) {
    if (project.host) return null;
    const placement = await this.info(agent, context, 'projectPlacement', project.root);
    if (!placement) throw new Error('Cursor 原生窗口尚未确认所选项目');
    return placement;
  }

  interaction(agent, context, action) {
    if (action.kind === 'question') return this.action(agent, context, 'question', action);
    if (action.kind === 'button') return this.action(agent, context, 'permission', action.actionId);
    return super.interaction(agent, context, action);
  }
}
