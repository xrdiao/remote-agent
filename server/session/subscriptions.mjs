import { isBackendBinding } from './binding.mjs';
import { cdpRead } from '../cdp.mjs';
import { visualCapture, visualWindows, isWayland } from '../visual/capture.mjs';
import { terminalService } from '../terminal-service.mjs';
import { bindConnectionDelivery } from './connection-view.mjs';

export const subscriptionMethods = {
  stopChatUpdates() {
    const stop = this.chatUpdatesStop;
    this.chatUpdatesStop = null;
    return stop?.();
  },

  stopTerminalUpdates() {
    this.terminalGeneration = (this.terminalGeneration || 0) + 1;
    this.terminalUpdatesStop?.();
    this.terminalUpdatesStop = null;
  },

  async selectTerminal(id, subscription) {
    this.stopTerminalUpdates();
    this.terminalId = id;
    this.terminalSubscription = subscription;
    if (!this.visible || this.mode !== 'terminal') return;
    const generation = this.terminalGeneration;
    const stop = await terminalService.subscribe(id, bindConnectionDelivery(message => {
      if (this.terminalGeneration !== generation || !this.visible || this.mode !== 'terminal' || this.disposed) return;
      this.emit({ ...message, subscription });
      if (message.t === 'termClosed') {
        this.terminalId = this.terminalSubscription = '';
        this.stopTerminalUpdates();
      }
    }));
    if (this.terminalGeneration !== generation) stop();
    else this.terminalUpdatesStop = stop;
  },

  setMode(mode, firstScreen = false, resumeNavigation = false) {
    return this.syncSubscriptions(mode, firstScreen, resumeNavigation);
  },

  invalidateChatWatchers() {
    return this.chatWatchGeneration = (this.chatWatchGeneration || 0) + 1;
  },

  stopCatalogUpdates() {
    this.catalogUpdatesStop?.();
    this.catalogUpdatesStop = null;
  },

  stopChatTimer() { clearInterval(this.chatTimer); },

  setSubscriptionsVisible(message) {
    this.notifyVisible = Boolean(message.watching);
    this.notifyPresenceAt = Date.now();
    if (this.visible === Boolean(message.v)) return;
    this.visible = Boolean(message.v);
    if (this.mode === 'terminal') {
      if (!this.visible) return this.stopTerminalUpdates();
      if (this.terminalId) return this.selectTerminal(this.terminalId, this.terminalSubscription);
      return;
    }
    if (!this.visible) {
      this.navigationFirstScreen = null;
      this.stopChatUpdates();
    }
    if (!this.editorCdp && !isBackendBinding(this) && this.mode !== 'screen') return;
    if (!this.visible && this.mode === 'screen') return this.stopVisual();
    if (this.visible) return this.setMode(this.mode, false, true);
  },

  async syncSubscriptions(mode) {
    this.invalidateChatWatchers();
    cdpRead.run(null, () => this.stopChatUpdates());
    this.stopTerminalUpdates();
    if (this.mode === 'screen' && mode !== 'screen') this.stopVisual();
    this.mode = mode === 'screen' || mode === 'terminal' ? mode : 'chat';
    if (this.fusionBinding || this.mode === 'terminal') return;
    if (this.mode === 'screen') {
      visualCapture.subscribe(this);
      await visualCapture.restore(await this.visualList());
      return;
    }
    if (isBackendBinding(this)) return (this.adapter.setBackendMode || this.adapter.setMode)?.call(this);
  },

  async visualList() {
    try {
      const windows = await visualWindows();
      this.emit({t: 'visualWindows', windows, wayland: isWayland()});
      return windows;
    } catch (error) {
      this.emit({t: 'visual', state: 'error', message: '读取绘图或仿真窗口失败：' + error.message, wayland: isWayland()});
      throw error;
    }
  },

  async visualSelect(id) {
    if (this.mode !== 'screen') return;
    await visualCapture.start(isWayland() ? 'select' : String(id));
  },

  stopVisual() { visualCapture.unsubscribe(this); },
};
