import { localFilePath } from '../../lib/platform.mjs';
import { recoverEntrySelection } from './selection-recovery.mjs';
import { cdpRead } from '../cdp.mjs';
import { listWindows } from '../windows.mjs';
import { assertFusionReady } from '../fusion/state.mjs';
import { AGENT_REGISTRY } from '../apps/index.mjs';
import { ConversationRef, isBackendBinding, SessionBinding } from './binding.mjs';

export const bindingMethods = {
  async attach(target, windows) {
    const origin = ConversationRef.capture(this);
    let request = target && typeof target === 'object' ? target : { id: target || '' };
    if (request.project?.host) throw Error('请选择目标机器的 Remote Agent 打开该项目');
    let app = String(request.id || '').split(':')[0];
    if (!app) {
      const [first] = windows || await listWindows();
      app = first.app;
      request = { ...request, id: first.id, windowId: first.windowId || request.windowId };
    }
    const adapter = AGENT_REGISTRY[app]?.adapter;
    if (!adapter?.attach) throw Error('这个会话的 Agent 已停用，请重新选择');
    if (app === 'fusion') {
      assertFusionReady();
      return adapter.attach.call(this, request);
    }
    request = await recoverEntrySelection(this.deviceId, app, request, () => origin.assertCurrent(this), !this.fusionBinding);
    origin.assertCurrent(this);
    cdpRead.getStore()?.throwIfAborted();
    if (request.project) request = { ...request, project: { ...request.project, root: localFilePath(request.project.root) } };
    return adapter.attach.call(this, request);
  },

  navigationFailed(message, error) {
    this.stopCatalogUpdates();
    const app = message.t === 'attach' ? String(message.id || '').replace(/:.*$/, '') || this.app : this.app;
    const failure = error.message;
    if (this.app !== app) this.detach();

    this.rememberedSelection = '';
    this.rememberingSelection = null;
    this.chatRead?.controller.abort(error);
    this.chatRead?.reject?.(error);
    this.chatRead = null;
    this.invalidateChatWatchers();
    this.stopChatUpdates();
    this.stopChatTimer();
    this.startupPending = this.pendingProject = null;
    this.switchingThread = false;
    this.clearViewState();
    SessionBinding.commit(this, { app, bindingReady: false, selectionHome: true, threadId: '', selectedThread: '',
      ...(!this.cdp ? { windowId: '', targetId: '' } : {}) });
    this.emit({ t: 'attachFailed', home: true, ready: false, app, appName: this.appMessage('{app}'), id: this.targetId || app,
      windowId: this.windowId || '', threadId: '', sel: this.selectionKey(), connected: !!this.cdp,
      navigationId: message.navigationId, message: failure });
  },

  suspendBackend() {
    if (isBackendBinding(this)) cdpRead.run(null, () => this.adapter?.suspendBackend?.call(this))
      ?.catch(error => console.log('[settings close]', error.message));
  },

  replaceBinding(changes) {
    cdpRead.getStore()?.throwIfAborted();
    this.releaseBinding(changes);
  },

  detach() { this.releaseBinding(); },

  releaseBinding(changes) {
    this.cancelWindowReads();
    this.navigationFirstScreen = null;
    this.suspendBackend();
    const binding = ConversationRef.capture(this);
    if (isBackendBinding(binding)) cdpRead.run(null, () => this.adapter?.detach?.call(this, binding))
      ?.catch(error => this.emit({ t: 'status', ok: false, msg: error.message }));
    this.stopCatalogUpdates();
    this.rememberedSelection = '';
    const read = this.chatRead;
    this.chatRead = null;
    this.polling = this.pollAgain = null;
    const reason = new Error('窗口已切换或断开');
    read?.controller.abort(reason);
    read?.reject?.(reason);
    this.desktopSettingsOwned = undefined;
    this.desktopSettingsSection = '';
    this.invalidateChatWatchers();
    cdpRead.run(null, () => this.stopChatUpdates());
    this.stopVisual();
    clearTimeout(this.focusTimer);
    this.focusTimer = null;
    this.focusCount = 0;
    this.stopChatTimer();
    const connections = new Set([this.cdp, this.editorCdp]);
    if (changes) this.clearViewState();
    SessionBinding.commit(this, { cdp: null, editorCdp: null, bindingReady: false, nativeTransport: '', nativeProject: '',
      sessionProject: null, sessionCwd: '', ...changes }, true);
    cdpRead.run(null, () => {
      for (const cdp of connections) {
        if (cdp) cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {})
          .finally(() => cdp.close());
      }
    });
  },

  async refreshViewport() {
    const v = await this.editorCdp.evaluate('({ w: innerWidth, h: innerHeight })');
    if (v) this.viewport = v;
  },

  beginNavigation(message, signal, collect) {
    this.cancelWindowReads();
    this.navigationFirstScreen = null;
    SessionBinding.commit(this, { navigationId: message.navigationId }, true);
    if (collect) return signal.navigation = this.navigationResult = { id: message.navigationId };
  },

  stageNavigationEvent(obj, sent) {
    const result = cdpRead.getStore()?.navigation;
    if (!result || result !== this.navigationResult) return false;
    if (obj?.t === 'attached' && !obj.closed) {
      result.attached = { ...result.attached, ...obj,
        keepQuota: result.attached ? !!result.attached.keepQuota && !!obj.keepQuota : obj.keepQuota };
      return obj.ready !== false;
    }
    if (obj?.t === 'thread') return true;
    if (obj?.t === 'chat' && obj.chat) {
      result.chat = obj;
      if (sent) result.chatSent = sent;
      return true;
    }
    if (obj?.t === 'projectReady') {
      const { chat, ...project } = obj;
      result.project = project;
      if (chat) result.chat = { sel: obj.sel, chat };
      return true;
    }
    return false;
  },

  clearNavigationResult(result) {
    if (result && this.navigationResult === result) this.navigationResult = null;
    for (const release of result?.foregroundReads?.values() || []) release();
    result?.foregroundReads?.clear();
  },

  finishNavigationResult(result) {
    if (this.navigationResult !== result) return;
    this.navigationResult = null;
    if (!this.bindingReady) return;
    const binding = result.attached;
    if (!binding) return;
    if (this.mode === 'chat' && (!result.chat || result.chat.sel !== this.selectionKey()
      || result.chat.chat.thread !== (this.threadId || ''))) throw new Error('当前会话内容尚未就绪，请重试');
    this.emit({ ...binding, ready: true, windowId: this.windowId || '', threadId: this.threadId || '',
      sel: this.selectionKey(), ...(result.chat ? { chat: result.chat.chat } : {}),
      ...(result.project ? { projectReady: result.project } : {}) }, result.chatSent, true);
  },

};
