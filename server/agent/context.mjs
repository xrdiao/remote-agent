import { agentDefinitions } from '../agents/definitions.mjs';
import { AgentServices } from './services.mjs';
import { ADAPTERS } from '../apps/index.mjs';
import { resetThinkingCaches } from './thinking-cache.mjs';
import { ConversationRef, SessionBinding } from '../session/binding.mjs';

export * from './primitives.mjs';

export class AgentContext extends AgentServices {
  constructor({ deviceId = '', emit } = {}) {
    super();
    this.deviceId = deviceId;
    if (emit) this.emit = emit;
    SessionBinding.initialize(this);
    this.lastChat = '';
    this.lastExtractedChat = '';
    this.draftRevision = this.draftGeneration = 0;
    this.pollAgain = null;
    this.resetCaches();
    this.curSession = undefined;
    this.pendingThread = '';
    this.lastPanel = '';
    this.lastBusy = null;
    this.lastTermHash = undefined;
  }



  get adapter() { return ADAPTERS[this.app]; }

  emit() {}

  resetCaches() {
    resetThinkingCaches(this);
    this.tasksTried = new Map();
    this.itemCache = new Map();
  }



  appMessage(template) {
    if (this.app === 'fusion') return template.replaceAll('{app}', 'Fusion');
    const name = agentDefinitions[this.app]?.name || '当前应用';
    return template.replaceAll('{app}', name);
  }

  selectionKey() {
    return ConversationRef.capture(this).key;
  }

  clearViewState() {
    this.expandedTools = new Set();
    this.sel = (this.sel || 0) + 1;
    this.lastChat = '';
    this.lastExtractedChat = '';
    this.pollAgain = null;
    this.lastAttachments = null;
    this.latestThink = null;
    this.thinkTries = new Map();
    resetThinkingCaches(this);
    if (this.fusionBinding) this.itemCache = new Map();
    this.pendingThread = '';
    this.polling = null;
    this.lastDraft = undefined;
  }

  acceptsChat(chat) {
    if (typeof this.desktopSettingsOwned === 'function' && this.threadId && !chat?.thread) return false;
    if (this.selectedThread && chat?.thread && chat.thread !== this.selectedThread) {
      if (this.offThread !== chat.thread) {
        this.offThread = chat.thread;
        this.emit({ t: 'status', ok: false, msg: '桌面窗口已切到其他会话，手机保留原选择；请从项目/会话重新连接' });
      }
      return false;
    }
    this.offThread = '';
    return true;
  }


  async deferWindowRead(_kind, read) { return read(); }

  cancelWindowReads() {
    this.windowReadKeys?.controller.abort(new Error('窗口或连接已切换，后台读取已失效'));
    this.windowReadKeys = null;
  }
}
