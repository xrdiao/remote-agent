import { MOD, NAMED_KEYS, cdpRead, awaitCdpRead } from '../cdp.mjs';
import { agentDefinitions } from '../agents/definitions.mjs';
import { tapCss } from './primitives.mjs';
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
    this.focusCount = 0;
    this.focusTimer = null;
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


  liveRead(cdp, sel) {
    return cdp && cdp === this.cdp && sel === this.sel && !this.switchingThread;
  }


  async deferWindowRead(_kind, read) { return read(); }

  cancelWindowReads() {
    this.windowReadKeys?.controller.abort(new Error('窗口或连接已切换，后台读取已失效'));
    this.windowReadKeys = null;
  }



  // Focus emulation breaks real typing while it is on, so it only wraps phone-driven
  // actions that type/tap, and is switched off again shortly after they finish.
  async withChatUiDetails(fn) {
    const previous = this.chatUiDetails;
    let release;
    const pending = this.chatUiDetails = new Promise(resolve => { release = resolve; });
    try {
      if (previous) await awaitCdpRead(previous);
      while (this.focusDone) await awaitCdpRead(this.focusDone);
      cdpRead.getStore()?.throwIfAborted();
      return await fn();
    } finally {
      const done = () => { release(); if (this.chatUiDetails === pending) this.chatUiDetails = null; };
      if (previous) previous.then(done, done);
      else done();
    }
  }
  async typeWithNativeMentions(text, mentions, insert) {
    let rest = text;
    for (const mention of mentions) {
      const at = rest.indexOf(mention.token);
      if (at < 0) continue;
      if (at > 0) await this.typeText(rest.slice(0, at));
      rest = rest.slice(at + mention.token.length);
      if (await insert(mention)) rest = rest.replace(/^ /, '');
      else await this.typeText(mention.token);
    }
    if (rest) await this.typeText(rest);
  }

  async withFocus(fn) {
    while (!this.focusCount && this.chatUiDetails) await awaitCdpRead(this.chatUiDetails);
    cdpRead.getStore()?.throwIfAborted();
    this.focusCount++;
    const connections = [...new Set([this.cdp, this.editorCdp].filter(Boolean))];
    if (this.focusCount === 1) {
      this.focusDone = new Promise(resolve => { this.finishFocus = resolve; });
      clearTimeout(this.focusTimer);
      this.focusTimer = null;
      for (const c of connections) await c.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    }
    try { cdpRead.getStore()?.throwIfAborted(); return await fn(); }
    finally {
      this.focusCount = Math.max(0, this.focusCount - 1);
      if (!this.focusCount) { this.finishFocus?.(); this.focusDone = this.finishFocus = null; }
      if (!this.focusCount && !this.focusTimer) {
        this.focusTimer = setTimeout(() => {
          this.focusTimer = null;
          cdpRead.run(null, () => { for (const c of connections) c.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {}); });
        }, 1500);
      }
    }
  }

  tapCss(x, y, button = 'left', cdp = this.cdp) {
    return tapCss(cdp, x, y, button);
  }

  async key(combo, opts = {}) {
    const cdp = opts.cdp || this.cdp;
    const parts = combo.split('+');
    const name = parts.pop();
    const modifiers = parts.reduce((m, p) => m | (MOD[p] || 0), 0);
    let spec = NAMED_KEYS[name];
    if (!spec && name.length === 1) {
      const up = name.toUpperCase();
      spec = { code: /[A-Z]/.test(up) ? `Key${up}` : /\d/.test(up) ? `Digit${up}` : '', vk: up.charCodeAt(0), text: name };
    }
    if (!spec) throw new Error(`未知按键: ${combo}`);
    const withText = spec.text && !(modifiers & (MOD.Ctrl | MOD.Meta));
    const ev = { key: name, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk, modifiers };
    await cdp.send('Input.dispatchKeyEvent', { type: withText ? 'keyDown' : 'rawKeyDown', ...ev, ...(withText ? { text: spec.text } : {}) });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...ev });
  }

  async typeText(text, cdp = this.cdp) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) await this.key('Shift+Enter', { cdp });
      if (lines[i]) await cdp.send('Input.insertText', { text: lines[i] });
    }
  }

  }
