import { NativeCdp } from '../../native-windows.mjs';
import { Cdp } from '../../cdp.mjs';
import { helpersCall } from '../../page/build.mjs';
import { DesktopWindowProvider } from '../shared/desktop-window-provider.mjs';

export class DevinWindowProvider extends DesktopWindowProvider {
  async alternateModels(agent, context, models, sourceWindow) {
    let catalogError;
    for (const page of (await agent.carriers(this.app)).filter(row => row.id !== context.page.id)) {
      const cdp = new NativeCdp(page.ws, this.app);
      try {
        await cdp.connect();
        models = await cdp.evaluate(helpersCall('modelItemsFast(true)', context.native), { timeout: 5000 });
        if (models?.length) { sourceWindow = page.id; break; }
      } catch (error) { catalogError = error; }
      finally { cdp.close(); }
    }
    return { models, sourceWindow, catalogError };
  }

  async prepareTrustedProject(Session, controller, carrier) {
    if (!await carrier.cdp.evaluate(helpersCall('hasComposer()'))) {
      const session = new Session({ readyState: 1, send() {} }, controller.deviceId, { fusionBinding: true });
      try {
        const page = carrier.page, id = `devin:${page.id}`;
        await session.openBound({ ...page, id }, page.editorWs, null, { windowId: id, deferred: true });
        session.switchingThread = true;
        await session.openEditorChat();
      } finally { session.dispose(); }
    }
  }

  initialContext(_cdp, project, threadId) {
    return { app: this.app, threadId, host: project.host || '', cwd: '', roots: [] };
  }
  models(agent, context) { return agent.call(context, 'modelItemsFast(true)', context.native); }

  async prepareCarriers(pages) {
    const editorPages = await Promise.all(pages.map(async page => {
      const editor = new Cdp(page.editorWs);
      try { await editor.connect(); return await editor.evaluate(helpersCall('devinSurface()')) === 'editor' ? page : null; }
      finally { editor.close(); }
    }));
    pages = editorPages.filter(Boolean);
    if (!pages.length) throw new Error('请先打开 Devin 的 Editor 窗口，再创建工作台');
    return pages;
  }

  interaction(agent, context, action) {
    if (['codexRequest', 'question'].includes(action.kind)) return this.action(agent, context, 'question', action);
    return super.interaction(agent, context, action);
  }
}
