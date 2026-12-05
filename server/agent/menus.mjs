import { isWindowlessUi } from '../agents/definitions.mjs';
import { cdpRead } from '../cdp.mjs';
import { runAdapterMethod } from '../apps/index.mjs';
// 菜单：模型/参数/设置/额度
import { PAGE_SRC, helpersCall } from '../page/build.mjs';
import { appPlans } from './primitives.mjs';
import { nativeWindow } from '../native-windows.mjs';
import { ConversationRef } from '../session/binding.mjs';

export const methods = {
  refreshModelChat() {
    nativeWindow(this.cdp)?.invalidate();
    return this.pollChat(true);
  },
  async openModelList() {
    if (await this.cdp.evaluate(helpersCall('clickModelListTrigger()'))) return true;
    const target = await this.cdp.evaluate(helpersCall('modelListTrigger()'));
    if (!target) return false;
    await this.tapCss(target.x, target.y);
    return true;
  },
  async ensureSettings(editorCdp = this.editorCdp) {
    const shell = typeof this.desktopSettingsOwned === 'function';
    const waitOpen = () => editorCdp.evaluate(helpersCall(`waitSettings('open', '', ${shell ? 5000 : 1200}, ${shell})`));
    if (await editorCdp.evaluate(helpersCall(`settingsOpen(${shell})`))) return;
    // Click the gear directly. A coordinate click on the 24px footer button often misses.
    if (await editorCdp.evaluate(helpersCall(`clickSettingsButton(${shell})`))) {
      if (await waitOpen()) return;
      if (shell) throw new Error('Devin 原生设置页面尚未就绪');
    }
    // Cursor and Devin both bind Settings to Ctrl+Comma.
    const comma = { key: ',', code: 'Comma', windowsVirtualKeyCode: 188, modifiers: 2 };
    await editorCdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...comma });
    await editorCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...comma });
    if (await waitOpen()) return;
    throw new Error('设置没有打开');
  },
  async closeSettings(editorCdp = this.editorCdp, devinThread = '') {
    const how = await editorCdp.evaluate(helpersCall(`clickCloseSettings(${JSON.stringify(devinThread)})`));
    if (how === 'tab') await this.key('Ctrl+w', { cdp: editorCdp });
  },
  async showSettings(requestId = 0, section = '') {
    return runAdapterMethod(this, 'showSettings', requestId, section);
  },
  async closeDesktopSettings() {
    const owned = this.desktopSettingsOwned;
    try {
      if (typeof owned === 'function') await owned();
      else if (owned && this.editorCdp) await this.closeSettings();
    } finally {
      if (this.desktopSettingsOwned === owned) {
        this.desktopSettingsOwned = undefined;
        this.desktopSettingsSection = '';
      }
    }
  },
  async toggleSetting(label, value) {
    await this.ensureSettings();
    const args = `${JSON.stringify(this.desktopSettingsSection || '')}, ${JSON.stringify(this.app)}`;
    const before = JSON.stringify(await this.editorCdp.evaluate(helpersCall(`desktopSettingsData(${args})`)));
    if (typeof value === 'string') {
      if (!await this.editorCdp.evaluate(helpersCall(`desktopSettingValue(${JSON.stringify(label)}, ${JSON.stringify(value)})`))) throw new Error('设置未生效，请重新读取后重试');
    }
    else {
      const pos = await this.editorCdp.evaluate(helpersCall(`settingTarget(${JSON.stringify(label)})`));
      if (!pos) throw new Error('找不到这项设置');
      await this.tapCss(pos.x, pos.y, 'left', this.editorCdp);
    }
    const data = await this.editorCdp.evaluate(`(async()=>{const read=()=>${helpersCall(`desktopSettingsData(${args})`)};const start=Date.now();let data;do{data=read();if(JSON.stringify(data)!==${JSON.stringify(before)})return data;await new Promise(r=>setTimeout(r,30))}while(Date.now()-start<1200);return data})()`);
    this.emit({ t:'settings', ...data });
    if (JSON.stringify(data) === before) throw new Error('设置未生效，请重新读取后重试');
    this.emit({ t:'status', ok:true, msg:'已更新设置' });
  },
  showUsage(automatic = false) {
    if (this.app === 'fusion') return this.fusionUsage(automatic);
    if (this.usageRead?.sel === this.sel) {
      if (!automatic) this.usageRead.manual = true;
      return this.usageRead.promise;
    }
    const request = { sel: this.sel, manual: !automatic };
    this.usageRead = request;
    request.promise = this.fetchUsage(request).finally(() => {
      if (this.usageRead === request) this.usageRead = null;
    });
    return request.promise;
  },
  async fetchUsage(request) {
    const automatic = !request.manual;
    const binding = ConversationRef.capture(this), { cdp, sel, key: selection, app } = binding;
    const native = isWindowlessUi(app) || binding.nativeTransport || binding.codexBackend;
    const current = () => binding.isCurrent(this) && (native
      ? this.connectionView.matchesDelivery() && !cdpRead.getStore()?.aborted && !this.switchingThread
      : this.liveRead(cdp, sel));
    if (!current()) return;
    let context;
    try { context = await runAdapterMethod(this, 'usageContext'); }
    catch { context = undefined; }
    if (context !== undefined && current()) this.emit({ t: 'usage', sel: selection, context, automatic: true });
    if (!current()) return;
    try {
      const account = await runAdapterMethod(this, 'accountUsage', request, automatic);
      if (!current()) return;
      if (typeof account?.plan === 'string' && account.plan) appPlans[app] = account.plan;
      if (!account && !request.manual) return;
      if (!account) throw new Error('没有读到额度');
      this.emit({ t: 'usage', sel: selection, automatic: !request.manual, updated: Date.now(), ...(context === undefined ? {} : { context }), ...account });
    } catch (e) {
      if (!current()) return;
      const error = /timeout|timed out|超时/i.test(e.message) ? '额度查询超时' : '额度接口请求失败';
      this.emit({ t: 'usage', sel: selection, error, detail: e.message, automatic: !request.manual, ...(context === undefined ? {} : { context }) });
    }
  },
  async pressControl(name) {
    if (this.app === 'codex' && name === 'permission') {
      const binding = await this.codexPermissionBinding();
      const thread = binding.threadId || '';
      const target = `codexButtonPoint('permission', ${JSON.stringify(thread)})`;
      const pos = await this.cdp.evaluate(helpersCall(target)) || await this.waitFor(target, 50);
      binding.assertCurrent(this);
      if (!pos) throw new Error('Codex 原生权限菜单尚未就绪，请重试');
      if (!pos.open) await this.tapCss(pos.x, pos.y);
      return;
    }
    const clicked = await this.cdp.evaluate(helpersCall(`clickControl(${JSON.stringify(name)})`));
    if (clicked) return;
    const pos = await this.cdp.evaluate(helpersCall(`control(${JSON.stringify(name)})`));
    if (!pos) throw new Error(this.appMessage('当前窗口里没有这个按钮（可能是 {app} 版本或布局不同）'));
    await this.tapCss(pos.x, pos.y);
  },


  // Menus are read by opening them in Cursor, then closed again so the desktop UI is left as it was.
  async openEffortMenu() {
    await this.pressControl('model');
    const pos = await this.waitFor('effortTrigger()');
    if (!pos) { await this.closeMenus(); throw new Error('当前模型没有可选的思考强度'); }
    await this.tapCss(pos.x, pos.y);
    await this.waitFor('menuItems("effort").length');
  },
  async openMenu(kind, requestId) {
    const read = () => this.readMenu(kind, requestId);
    return this.app === 'cursor' && (kind === 'model' || kind === 'effort')
      ? this.withCursorUiRead(read) : read();
  },
  async readMenu(kind, requestId) {
    if (this.app === 'devin' && kind === 'mode') return this.readWindowsDevinMode(requestId);
    if (this.app === 'cursor' && (kind === 'model' || kind === 'effort' || kind === 'mode' || kind === 'fast'))
      return this.readCursorMenu(kind, requestId);
    if (this.app === 'codex' && (kind === 'model' || kind === 'effort' || kind === 'fast'))
      return runAdapterMethod(this, 'readModelMenu', kind, requestId);
    if (this.app === 'codex' && kind === 'permission' && await runAdapterMethod(this, 'readPermissionMenu', requestId)) return;
    const sel = this.sel;
    const fastCall = helpersCall(`fastInfo(${JSON.stringify(this.app === 'devin' ? this.threadId || '' : '')})`);
    if (kind === 'effort') {
      let items = await this.cdp.evaluate(helpersCall('effortItems(true)'));
      let fast = await this.cdp.evaluate(fastCall);
      if (!items.length) {
        await this.pressControl('model');
        await this.waitFor('menuOpen()');
        fast = await this.cdp.evaluate(fastCall);
        const pos = await this.cdp.evaluate(helpersCall('effortTrigger()'));
        if (pos) {
          await this.tapCss(pos.x, pos.y);
          await this.waitFor('menuItems("effort").length');
          items = await this.cdp.evaluate(helpersCall('menuItems("effort")'));
        }
        await this.closeMenus();
      }
      const chat = await this.cdp.evaluate(helpersCall('extract()'));
      const pricing = this.app === 'devin' ? await this.cdp.evaluate(helpersCall('devinPricing()')) : null;
      if (this.sel === sel) this.emit({ t: 'menu', kind, items, fast, pricing, model: chat?.model, requestId, sel: this.selectionKey() });
      return;
    }
    if (kind === 'model') {
      // Devin can read the picker options without opening the menu.
      const [items, fast, fusion] = await Promise.all([
        this.cdp.evaluate(helpersCall('modelItemsFast()')),
        this.cdp.evaluate(fastCall),
        this.cdp.evaluate(helpersCall('fusionConfig(true)')),
      ]);
      if (items?.length) {
        if (fusion) this.fusion = fusion;
        const model = this.app === 'devin' && fusion ? 'Fusion' : (await this.cdp.evaluate(helpersCall('extract()')))?.model;
        if (this.sel === sel) this.emit({ t: 'menu', kind, items, fast, fusion, model, requestId, sel: this.selectionKey() });
        return;
      }
    }
    await this.pressControl(kind);
    let items = [];
    let fast = null;
    for (let i = 0; i < 12 && !items.length; i++) {
      await new Promise(r => setTimeout(r, 150));
      if (kind === 'model') fast ||= await this.cdp.evaluate(fastCall);
      items = await this.cdp.evaluate(helpersCall(`menuItems(${JSON.stringify(kind)})`));
      if (kind === 'model' && !items.length) {
        await this.openModelList();
      }
    }
    const max = kind === 'model' ? await this.cdp.evaluate(helpersCall('maxToggle()?.on ?? null')) : null;
    let fusion = null;
    if (kind === 'model') {
      fusion = await this.cdp.evaluate(helpersCall('fusionConfig(true)'));
      if (fusion) this.fusion = fusion;
    }
    await this.closeMenus();
    if (kind === 'model' && !items.length) throw new Error('模型列表未加载，请确认电脑端模型菜单可以打开');
    if (this.sel === sel) this.emit({ t: 'menu', kind, items, max, fusion, fast, requestId, sel: this.selectionKey() });
  },
  async closeMenus() {
    if (await this.cdp.evaluate(helpersCall('closeModelMenu()'))) await new Promise(r => setTimeout(r, 150));
    if (this.app === 'codex') {
      await this.cdp.evaluate(helpersCall('closeCodexMenu()'));
      return;
    }
    for (let i = 0; i < 3 && await this.cdp.evaluate(helpersCall('menuOpen()')); i++) {
      await this.key('Escape');
      await new Promise(r => setTimeout(r, 120));
    }
  },

  async waitModel(label) {
    const name = JSON.stringify(String(label));
    const selected = await this.waitFor(this.app === 'devin' || this.app === 'codex'
      ? `modelItemsFast()?.some(item => item.checked && item.label === ${name})`
      : `agentModelName() === ${name}`);
    if (!selected) throw new Error(`尚未确认切换到 ${label}，请重新读取模型列表`);
  },


  // Leaves the parameter submenu open; callers must closeMenus().
  async openParamMenu(model) {
    const id = JSON.stringify(String(model));
    await this.pressControl('model');
    const row = await this.waitFor(`modelTarget(${id})`);
    if (!row) { await this.closeMenus(); throw new Error('模型列表里找不到这个模型'); }
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: row.x, y: row.y });
    const edit = await this.waitFor(`modelTarget(${id}, 'edit')`, 6);
    if (!edit) { await this.closeMenus(); throw new Error('这个模型没有可调的参数'); }
    await this.tapCss(edit.x, edit.y);
    const params = await this.waitFor('modelParams()');
    if (!params) { await this.closeMenus(); throw new Error(this.appMessage('参数菜单没有打开（可能 {app} 版本不同）')); }
    return params;
  },
  async showParams(model, label) {
    try {
      this.emit({ t: 'params', model, label, sections: await this.openParamMenu(model) });
    } finally {
      await this.closeMenus();
    }
  },
  async pickParam(model, label, section, value) {
    try {
      await this.openParamMenu(model);
      const pos = await this.cdp.evaluate(helpersCall(`paramTarget(${JSON.stringify(String(section))}, ${JSON.stringify(String(value))})`));
      if (!pos) throw new Error(`没找到参数：${section} / ${value}`);
      await this.tapCss(pos.x, pos.y);
      await new Promise(r => setTimeout(r, 250));
    } finally {
      await this.closeMenus();
    }
    await this.showParams(model, label);
    this.refreshSoon(300);
  },
  async syncFast(on, binding) {
    const cdp = binding?.cdp || this.cdp;
    const result = await cdp.evaluate(`(async () => {
      const h = ${PAGE_SRC};
      const deadline = performance.now() + 1200;
      do {
        const fast = h.fastInfo(${JSON.stringify(binding?.threadId || '')});
        if (fast?.on === ${on}) {
          const fusion = h.fusionConfig(true);
          return { fast, fusion, ...(${this.app === 'devin'} && !fusion ? { effort: { items: h.effortItems(true), pricing: h.devinPricing() } } : {}) };
        }
        await new Promise(resolve => setTimeout(resolve, 30));
      } while (performance.now() < deadline);
      return null;
    })()`);
    binding?.assertCurrent(this);
    if (!result) throw new Error('Fast 模式未同步到电脑，请重试');
    const { effort, ...state } = result;
    if (state.fusion) this.fusion = state.fusion;
    this.emit({ t: 'fastState', sel: this.selectionKey(), ...state });
    if (effort) this.emit({ t: 'menu', kind: 'effort', ...effort, sel: this.selectionKey() });
  },
  async pickMenu(kind, label, name, confirmedFullAccess = false) {
    if (this.app === 'devin' && kind === 'mode') return this.pickWindowsDevinMode(label);
    if (this.app === 'cursor' && (kind === 'model' || kind === 'effort' || kind === 'mode' || kind === 'fast'))
      return this.withCursorUiRead(() => this.pickCursorMenu(kind, label));
    if (this.app === 'codex' && (kind === 'model' || kind === 'effort' || kind === 'fast'))
      return runAdapterMethod(this, 'pickModelSetting', kind, label, name);
    if (this.app === 'codex' && kind === 'permission') {
      const result = await runAdapterMethod(this, 'pickPermissionSetting', label, confirmedFullAccess);
      if (result) return result?.pending ? result : undefined;
    }
    if (kind === 'fast') {
      const on = label === 'on';
      const binding = this.app === 'devin' ? ConversationRef.capture(this) : null;
      const picked = await this.cdp.evaluate(helpersCall(`pickFast(${on}, ${JSON.stringify(binding?.threadId || '')})`));
      binding?.assertCurrent(this);
      if (!picked) {
        let pos = await this.cdp.evaluate(helpersCall('fastTarget()'));
        if (!pos) {
          await this.pressControl('model');
          pos = await this.cdp.evaluate(helpersCall('fastTarget()')) || await this.waitFor('fastTarget()');
        }
        if (!pos) { await this.closeMenus(); throw new Error('当前模型不支持 Fast'); }
        const current = await this.cdp.evaluate(helpersCall('fastInfo()'));
        if (current.on !== on) await this.cdp.evaluate(helpersCall('clickCursorFast()'));
      }
      try { await this.syncFast(on, binding); }
      finally { if (!binding || binding.isCurrent(this)) await this.closeMenus(); }
      binding?.assertCurrent(this);
      this.emit({ t: 'status', ok: true, msg: '设置已更新' });
      return;
    }
    if (kind === 'effort') {
      const picked = await this.cdp.evaluate(helpersCall(`pickEffort(${JSON.stringify(label)})`));
      if (!picked) {
        await this.openEffortMenu();
        const pos = await this.waitFor(`menuItem("effort", ${JSON.stringify(label)})`);
        if (!pos) { await this.closeMenus(); throw new Error('没有找到这个思考强度'); }
        await this.tapCss(pos.x, pos.y);
        await this.closeMenus();
      }
      this.refreshModelChat().catch(() => {});
      return;
    }
    if (kind === 'codex-run') return this.codexRunPick(String(label || ''));
    if (kind === 'codex-chat') return this.codexChatPick(String(label || ''), name ? String(name).slice(0, 80) : '');
    if (kind === 'model' && await runAdapterMethod(this, 'pickModelMenu', label)) return;
    await this.pressControl(kind);
    const permission = this.app === 'codex' && kind === 'permission' ? ConversationRef.capture(this) : null;
    if (kind === 'model') {
      for (let i = 0; i < 8; i++) {
        if (await this.cdp.evaluate(helpersCall('menuItems("model").length'))) break;
        if (await this.openModelList()) break;
        await new Promise(r => setTimeout(r, 120));
      }
    }
    const target = `menuItem(${JSON.stringify(kind)}, ${JSON.stringify(String(label))}${this.app === 'codex' && kind === 'permission' ? ', ' + JSON.stringify(this.threadId || '') : ''})`;
    let pos = await this.cdp.evaluate(helpersCall(target));
    for (let i = 0; i < 10 && !pos; i++) {
      await new Promise(r => setTimeout(r, 100));
      pos = await this.cdp.evaluate(helpersCall(target));
    }
    if (!pos) {
      await this.closeMenus();
      throw new Error(`没找到选项：${label}`);
    }
    permission?.assertCurrent(this);
    await this.tapCss(pos.x, pos.y);
    if (kind === 'model') {
      await this.waitModel(label);
      await this.closeMenus();
      if (this.app === 'devin') this.fusion = await this.cdp.evaluate(helpersCall('fusionConfig(true)'));
      this.refreshModelChat().catch(() => {});
      return;
    }
    if (this.app === 'codex' && kind === 'permission') {
      const check = `codexThread() === ${JSON.stringify(permission.threadId || '')} && (
        ${label === 'Full access' ? `nativeSessionInfo('codex', ${JSON.stringify(permission.threadId || '')}, 'permissionConfirmation') ? "confirm" :` : ''}
        extract()?.permission === ${JSON.stringify(label)} ? "saved" : null)`;
      const result = await this.cdp.evaluate(helpersCall(check)) || await this.waitFor(check);
      permission.assertCurrent(this);
      if (result === 'confirm') {
        this.emit({ t: 'status', ok: true, msg: '请确认 Codex 原生 Full access 提示' });
        this.refreshSoon(500);
        return { pending: true };
      }
      if (result !== 'saved')
        throw new Error('Codex 尚未确认权限设置，请重新读取');
    }
    this.emit({ t: 'status', ok: true, msg: `已切换到 ${label}` });
    this.refreshSoon(500);
  }
};
