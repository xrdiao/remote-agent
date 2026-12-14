import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { browserDeadline, Unavailable, pause } from './browser.mjs';

export const attr = value => JSON.stringify(String(value));
export const by = (name, value) => `[${name}=${attr(value)}]`;
const platform = await import(process.platform === 'win32' ? './platform/windows.mjs' : './platform/posix.mjs');
const p0GenerationSlots = new Set(['generated-images', 'rich-rendering', 'live-transitions', 'native-tasks']);

async function inspectRenderedHealth(rowId, expectedText) {
  const root = document.getElementById('items');
  if (!root) return { missing: '#items' };
  const rows = [...root.querySelectorAll('.msg[data-i]')];
  if (rowId != null && !rows.some(row => row.dataset.i === rowId)) return { missing: `#items [data-i="${rowId}"]` };
  // Signed images are created without src while the renderer requests their bytes.
  await Promise.allSettled(rows.map(row => row.chatImagesReady).filter(Boolean));
  const images = [...root.querySelectorAll('img')];
  const describeImage = img => ({ row: img.closest('.msg[data-i]')?.dataset.i, image: img.dataset.chatImage || img.alt || 'img' });
  const loading = images.filter(img => !img.complete).map(describeImage);
  if (loading.length) return { loading };

  const tagPattern = /<\/?(?:a|article|b|blockquote|br|button|caption|code|dd|details|div|dl|dt|em|figure|figcaption|h[1-6]|hr|i|iframe|img|input|li|math|ol|p|pre|script|section|small|span|strong|style|summary|svg|table|tbody|td|textarea|tfoot|th|thead|tr|ul)\b(?:\s[^<>\r\n]*?)?\/?>/gi;
  const nativeRows = new Map();
  let humanText = '';
  for (const item of lastChat?.items || []) {
    if (item.k === 'human') humanText = item.t || '';
    nativeRows.set(String(item.i), { source: item.t || '', humanText });
  }
  const leakedTags = [];
  for (const row of rows) {
    if (!row.matches('.assistant')) continue;
    const native = nativeRows.get(row.dataset.i);
    const expected = rowId === row.dataset.i ? expectedText : null;
    const source = expected ?? native?.source ?? '';
    const literalTags = (source.match(/(?:&lt;|&#0*60;|&#x0*3c;|\\<)[^<>\r\n]*?(?:&gt;|&#0*62;|&#x0*3e;|\\>|>)/gi) || [])
      .map(tag => tag.replace(/^(&lt;|&#0*60;|&#x0*3c;|\\<)/i, '<')
        .replace(/(&gt;|&#0*62;|&#x0*3e;|\\>)$/i, '>'));
    if (expected == null) {
      const requested = native?.humanText.match(tagPattern) || [];
      for (const tag of source.match(tagPattern) || []) {
        const index = requested.indexOf(tag);
        if (index < 0) continue;
        literalTags.push(tag);
        requested.splice(index, 1);
      }
    }
    const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let text = walk.nextNode(); text && leakedTags.length < 5; text = walk.nextNode()) {
      const node = text.parentElement;
      if (node.closest('pre, code, textarea, [hidden], .msg:not(.assistant), .btns') || node.closest('.msg') !== row) continue;
      for (const match of text.nodeValue.matchAll(tagPattern)) {
        const tag = match[0];
        const literal = literalTags.indexOf(tag);
        if (literal >= 0) { literalTags.splice(literal, 1); continue; }
        leakedTags.push({ row: row.dataset.i, node: node.localName, tag: tag.replace(/\s[^>]+(?=>)/, ' …'), offset: match.index });
        if (leakedTags.length === 5) break;
      }
    }
  }
  return {
    brokenImages: images.filter(img => img.complete && img.naturalWidth === 0).map(describeImage),
    leakedTags, scrollWidth: document.documentElement.scrollWidth, innerWidth, images: images.length,
  };
}

export class Context {
  constructor(browser, options, directory, workspaceDirectory) {
    this.b = browser; this.options = options; this.directory = directory;
    this.workspaceDirectory = workspaceDirectory ?? (options.mobile
      ? path.join(options.registryConfig.relay.env.HOME, 'qa-work', path.basename(directory)) : directory);
    this.owned = []; this.terminals = []; this.fusion = []; this.data = new Map();
    this.marker = 'RAQA-' + path.basename(directory); this.cleanup = { sessions: [], terminals: [], errors: [] };
    this.assertions = [];
    this.prerequisites = new Map();
    this.dispatchFailures = new Map();
    this.sharedCases = new Map();
    this.nativeScopes = new Map();
    this.cleanupParking = new Map();
    this.phaseDispatches = new Map();
    this.nativeCreateMs = 0;
  }
  async prerequisite(key, action) {
    if (this.prerequisiteCase !== this.test) {
      this.prerequisiteCase = this.test;
      this.prerequisites.clear();
    }
    if (this.prerequisites.has(key)) throw new Unavailable(`前置条件 ${key} 已失败：${this.prerequisites.get(key)}`);
    try { return await action(); }
    catch (error) { this.prerequisites.set(key, error.message); error.prerequisite ||= key; throw error; }
  }
  check(value, message) { this.assertions.push(message); assert(value, message); }
  equal(actual, expected, message) { this.assertions.push(message); assert.equal(actual, expected, message); }
  async assertRenderedHealth({ rowId = null, expectedText = null } = {}) {
    const expression = `(${inspectRenderedHealth})(${JSON.stringify(rowId == null ? null : String(rowId))}, ${JSON.stringify(expectedText)})`;
    let loading;
    let report;
    try {
      report = await this.b.wait(async () => {
        const state = await this.b.read(expression);
        loading = state.loading;
        return loading ? null : state;
      }, '正文图片加载终态');
    } catch (error) {
      if (loading?.length) error.message += `，仍在加载 ${JSON.stringify(loading)}`;
      throw error;
    }
    this.check(!report.missing, `正文渲染节点存在${report.missing ? ` (${report.missing})` : ''}`);
    this.check(!report.brokenImages.length, `#items 无加载失败的图片 ${JSON.stringify(report.brokenImages)}`);
    this.check(!report.leakedTags.length, `助手正文无未转义 HTML 泄漏 ${JSON.stringify(report.leakedTags)}`);
    this.check(report.scrollWidth - report.innerWidth <= 1,
      `页面横向溢出不超过 1 px (documentElement.scrollWidth=${report.scrollWidth}, innerWidth=${report.innerWidth})`);
    return report;
  }
  async captureCase(id, action) {
    const key = `${this.test.app}/${id}`;
    if (!this.selectedCases?.has(key)) return;
    const previously = this.sharedCases.get(key);
    if (previously?.error) return;
    const assertions = this.assertions.length, steps = this.b.steps.length, events = this.b.events.length;
    const captured = previously || { source: this.test.id, assertions: [], steps: [], events: [] };
    try { captured.evidence = await action(captured.evidence); }
    catch (error) { captured.error = error; }
    finally {
      captured.assertions.push(...this.assertions.splice(assertions));
      captured.steps.push(...this.b.steps.slice(steps));
      captured.events.push(...this.b.events.slice(events));
      this.sharedCases.set(key, captured);
    }
  }
  async nativeSelection(target) {
    assert(this.owned.includes(target) && target.thread && target.comp === this.computer, '只使用本轮归属确认的原生会话');
    const selected = await this.b.read(`({sel:viewSel,computer:currentComputer()?.id,app:currentApp,
      thread:lastChat?.thread,ready:windowReady&&!selectedConversation.navigation})`);
    const [app, window, thread] = selected.sel.split('|');
    assert(selected.ready && selected.computer === this.computer && selected.app === target.app
      && selected.thread === target.thread && app === target.app && thread === target.thread && window,
    '原生阶段绑定确认失败');
    return { sel: selected.sel, window };
  }
  async verifyNativeSelection(target) {
    const { sel } = await this.nativeSelection(target);
    this.equal(sel, this.nativeScopes.get(target), '阶段切换后电脑、原生窗口及会话一致');
    return sel;
  }
  async registerNativeSelection(target) {
    const { sel } = await this.nativeSelection(target);
    this.nativeScopes.set(target, sel);
  }
  async bindNavigationTarget(target) {
    // Opening a parked Cursor project can choose another real renderer.
    // Confirm its physical binding from the signed directory before using it.
    const { sel, window } = await this.nativeSelection(target);
    const match = `r.app===${attr(target.app)}&&!r.host&&r.threadId===${attr(target.thread)}
      &&r.windowId===${attr(window)}&&(r.workspace||r.cwd)===${attr(target.root)}`;
    await this.b.wait(`(async()=>{const r=await api('/api/overview');if(!r.ok)throw Error('原生目录读取失败');
      return (await r.json()).sessions.some(r=>${match})})()`, '导航目的窗口与原项目和会话一致');
    this.nativeScopes.set(target, sel);
    return sel;
  }
  async ensureCurrent(target) {
    const current = await this.b.read(`windowReady&&!selectedConversation.navigation
      &&document.body.classList.contains('conv')&&currentComputer()?.id===${attr(this.computer)}
      &&currentApp===${attr(target.app)}&&lastChat?.thread===${attr(target.thread)}`);
    if (!current) await this.open(target);
  }
  async waitNativeGeneration(target, receipt, originalRun, lastBusyAt, label) {
    const sel = this.nativeScopes.get(target);
    assert(sel && receipt.ids.length === 1 && receipt.native.messageId && originalRun, '生成等待需要唯一原生消息与轮次');
    const matched = `currentComputer()?.id===${attr(this.computer)}&&viewSel===${attr(sel)}
      &&windowReady&&!selectedConversation.navigation&&lastChat?.thread===${attr(target.thread)}`;
    const status = `(()=>{
      if (!(${matched})) throw Error('生成等待期间原生绑定已改变');
      if (!lastChat.items.some(item=>item.k==='human'&&item.i===${attr(receipt.ids[0])}))
        throw Error('原生发送消息不再属于当前会话');
      if (lastChat.performance?.runId!==${attr(originalRun)}) throw Error('生成等待期间原生轮次已改变');
      return lastChat.busy;
    })()`;
    const waitingAt = Date.now();
    await this.b.wait(async () => {
      if (await this.b.read(status) === false) return true;
      lastBusyAt = Date.now();
      return false;
    }, label, this.options.generationTimeout);
    return { waitingAt, lastBusyAt, terminalAt: Date.now() };
  }
  async start() {
    this.original = await this.b.read(`(()=>{
      const computer=currentComputer()?.id, conversation=document.body.classList.contains('conv');
      const [,windowId,selectedThread]=viewSel.split('|'), threadId=lastChat?.thread||selectedThread;
      const target=conversation&&windowReady&&!selectedConversation.navigation&&threadId ?
        {app:currentApp,windowId,threadId} : null;
      // Official preflight captures the old page before its update. A page without the status filter shows all sessions.
      const status=Object.hasOwn(ovS, 'status') ? ovS.status : 'total';
      return {computer,view:{conversation,target,level:ovS.level,allSessions:ovS.allSessions,query:ovS.query,comp:ovS.comp,proj:ovS.proj,open:ovS.open,status,
        mode,inputExpanded:document.getElementById('composerFold').getAttribute('aria-expanded')},
        width:innerWidth,height:innerHeight,touch:navigator.maxTouchPoints,draft:text.value,draftKey:activeDraft};
    })()`);
    this.computer = this.options.computer || this.original.computer;
    if (!this.computer) throw new Unavailable('没有已配对的执行电脑');
    if (this.options.computer && this.options.computer !== this.original.computer)
      throw new Unavailable('请先在既有配对浏览器选择 --computer 指定的电脑');
    this.b.computer = this.computer;
    this.initial = await this.b.snapshot();
  }
  async rows(app) {
    await this.b.wait(`!!ovSt.get(${attr(this.computer)})?.data`, '已配对电脑的会话目录');
    return this.b.read(`ovRecs().filter(r=>r.comp===${attr(this.computer)}${app ? `&&r.app===${attr(app)}` : ''}&&!r.fusion&&!r.off)
      .map(r=>({key:r.key,project:r.project,app:r.app,comp:r.comp,thread:r.threadId,window:r.windowId,win:r.win,
        root:r.workspace||'',state:r.state,title:r.title,missing:r.workspaceMissing}))`);
  }
  async target(app, slot = 'A', owned = false) {
    if (owned) {
      if (['fold', 'models', 'commands', 'terminal'].includes(slot)) slot = 'A';
      const previous = this.owned.find(row => row.app === app && row.slot === slot);
      if (previous && !previous.thread && previous.creationRequested) throw new Unavailable(`${app} 的 ${slot} 测试会话创建结果待核对`);
      const target = await this.prerequisite(`create:${app}:${slot}`, () => previous?.thread ? previous : this.create(app, slot, previous));
      return target;
    }
    const selected = this.options.targets?.[app]?.[slot];
    if (slot === 'long' && !selected) throw new Unavailable(`${app} 需要通过 --targets 登记真实 long 会话，不用普通空闲会话替代`);
    const label = selected ? `${app} 已登记的 ${slot} 会话` : `${app} 可读的空闲会话`;
    // Default real QA candidates must be loadable. A previously failed
    // native session can still be present in Overview, but it is not a
    // suitable source for a live read/control scenario.
    const candidate = selected ? `r.threadId===${attr(selected)}`
      : "r.threadId&&r.threadId!=='empty-state-draft'&&['idle','done','wait'].includes(r.state)";
    try {
      await this.b.wait(`ovRecs().some(r=>r.comp===${attr(this.computer)}&&r.app===${attr(app)}
        &&!r.off&&!r.workspaceMissing&&(${candidate}))`, label);
    } catch (error) {
      if (error.message.startsWith(label + '超时')) throw new Unavailable(error.message);
      throw error;
    }
    const rows = await this.rows(app);
    const target = selected ? rows.find(row => row.thread === selected && !row.missing)
      : rows.find(row => row.thread && row.thread !== 'empty-state-draft' && ['idle', 'done', 'wait'].includes(row.state) && !row.missing);
    if (!target) throw new Unavailable(`${app} 没有可读的空闲会话`);
    return target;
  }
  async reveal(target, level = 'projects') {
    await this.refreshTarget(target);
    const b = this.b; await b.home();
    await b.click('#ovTabs [data-v="sessions"]');
    await b.enterOverviewDirectory();
    if (['projects', 'favorites'].includes(level)) await b.click(`#ovFilters [data-v="${level}"]`);
    return this.revealCard(target, level);
  }
  async revealCard(target, level) {
    const b = this.b;
    const project = `[data-ov="proj"]${by('data-id', target.project)}`;
    const card = by('data-ov-session', target.key);
    if (await b.read(`ovCollapsed.has(${attr(target.comp)})`)) {
      const fold = `[data-ov="fold"]${by('data-id', target.comp)}`;
      await b.click(fold);
    }
    if (level === 'projects') {
      await b.click(project, { dom: true });
      await b.wait(`ovS.proj===${attr(target.project)}`, '所选项目');
    }
    if (!await b.has(card)) {
      const groups = await b.read("[...document.querySelectorAll('[data-ov=group][aria-expanded=false]')].map(e=>e.dataset.id)");
      for (const group of groups) {
        const toggle = `[data-ov="group"]${by('data-id', group)}`;
        // Wait for this group to commit independently of other Overview animations.
        await b.click(toggle, { settle: false });
        await b.wait(`document.querySelector(${attr(toggle)})?.getAttribute('aria-expanded')==='true'`, '会话分组展开');
        if (await b.has(card)) break;
      }
    }
    await b.wait(`!!document.querySelector(${attr(card)})`, '会话卡片');
    return card;
  }
  async open(target) {
    return this.prerequisite(`open:${target.app}:${target.thread || target.root}`, async () => {
      if (!target.thread) {
        const started = Date.now(); await this.openProject(target);
        return { elapsedMs: Date.now() - started, ...await this.b.snapshot() };
      }
      const b = this.b, card = await this.reveal(target), started = Date.now();
      const eventStart = b.events.length;
      const enter = `${card} [data-ov="full"]`;
      if (!await b.has(enter)) await b.click(`${card} .ov-title`);
      await b.click(enter);
      const outcome = await b.wait(`ovOpening?.phase==='error'?{error:ovOpening.message}:
        windowReady&&!selectedConversation.navigation&&lastChat?.thread===${attr(target.thread)}&&currentApp===${attr(target.app)}&&document.body.classList.contains('conv')?{ready:true}:null`, '会话新鲜首屏');
      if (outcome.error) throw new Error('会话打开失败：' + outcome.error);
      const error = b.events.slice(eventStart).find(event => event.type === 'relay-status-error'
        && event.sel?.split('|').at(-1) === target.thread);
      if (error) throw Object.assign(new Error('打开会话时中继报错：' + error.message), { kind: 'product' });
      await this.refreshTarget(target);
      return { elapsedMs: Date.now() - started, ...await b.snapshot() };
    });
  }
  async coldRead(target, reply) {
    const b = this.b;
    const identity = `(async()=>{
      if(typeof authed==='undefined'||!authed||typeof ws==='undefined'||ws?.readyState!==1||currentComputer()?.id!==${attr(target.comp)})return null;
      const response=await api('/api/me');
      if(!response.ok)return null;
      const me=await response.json();
      if(!me.paired||me.id!==${attr(target.comp)}||!me.device||me.device!==currentComputer().device)return null;
      const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(me.device));
      const active=(await navigator.serviceWorker?.getRegistration())?.active;
      return {computer:currentComputer().id,deviceHash:[...new Uint8Array(bytes)].map(x=>x.toString(16).padStart(2,'0')).join(''),
        version:APP_VERSION,worker:active?.scriptURL||null,workerState:active?.state||null};
    })()`;
    const before = await b.wait(identity, '冷回读前的签名配对');
    await b.home();
    const overviewInFront = `(()=>{const area=document.getElementById('overview');
      return !document.body.classList.contains('conv')&&area?.contains(document.elementFromPoint(innerWidth/2,innerHeight/2));})()`;
    await b.wait(overviewInFront, '对话已离开且主页在视口前层');
    const { frameTree: { frame } } = await b.cdp.send('Page.getFrameTree');
    await b.cdp.send('Page.reload', { ignoreCache: true });
    const loaderId = await b.wait(async () => {
      const { frameTree: { frame: next } } = await b.cdp.send('Page.getFrameTree');
      return next.loaderId !== frame.loaderId && next.url === frame.url && next.loaderId;
    }, '冷刷新产生同地址的新页面');
    const after = await b.wait(identity, '冷刷新恢复原有签名配对');
    this.equal(after.deviceHash, before.deviceHash, '冷刷新保持原配对身份');
    this.equal(after.version, before.version, '冷刷新保持前端版本');
    this.equal(after.worker, before.worker, '冷刷新保持原 Service Worker');
    this.equal(after.workerState, before.workerState, '冷刷新保持 Service Worker 激活状态');
    await b.home();
    const events = b.events.length, trace = b.traceNavigation;
    b.traceNavigation = true;
    b.traceReadback = { thread: target.thread, reply: reply.id };
    try {
      await this.open(target);
      const selection = await b.read('viewSel');
      const receipt = await b.wait(() => {
        const wire = b.events.slice(events);
        const request = wire.find(event => event.type === 'navigation-request'
          && (event.thread === target.thread || event.id === target.thread || event.id?.endsWith(':' + target.thread)));
        const response = request && wire.find(event => event.type === 'navigation-response'
          && event.socket === request.socket && event.navigationId === request.navigationId
          && event.cached !== true && event.sel === selection && event.thread === target.thread && event.reply?.id === reply.id);
        return response && { request, response };
      }, '本次导航收到精确原生线程的非缓存正文');
      this.equal(receipt.response.reply.sha256, createHash('sha256').update(reply.text).digest('hex'), '非缓存原生回包正文与刷新前一致');
      await b.wait(`currentComputer()?.id===${attr(target.comp)}&&currentApp===${attr(target.app)}
        &&viewSel===${attr(selection)}&&lastChat?.thread===${attr(target.thread)}&&windowReady&&!selectedConversation.navigation&&!chatStale`, '同一原生线程的新鲜正文');
      const evidence = { action: 'cold-native-read', ignoreCache: true, loaderId, identity: after, ...receipt };
      b.steps.push(evidence);
      return evidence;
    } finally { b.traceReadback = undefined; b.traceNavigation = trace; }
  }
  async expand(target) {
    const card = await this.reveal(target);
    if (!await this.b.has(`${card} .ov-close`)) await this.b.click(`${card} .ov-title`);
    if (!await this.b.has(`${card} [data-ov-input]`)) await this.b.click(`${card} [data-ov="quick-reply"]`);
    await this.b.wait(`!!document.querySelector(${attr(card + ' [data-ov-input]')})&&!document.querySelector(${attr(card + ' [data-ov-input]')}).disabled`, '卡片输入就绪');
    return card;
  }
  async manageCard(target) {
    const card = await this.reveal(target);
    const more = `${card} [data-ov="session-menu"]`;
    if (!await this.b.has(more)) await this.b.click(`${card} .ov-title`);
    await this.b.click(more);
  }
  async create(app, slot, previous) {
    const started = performance.now();
    const seed = this.owned.find(row => row.app === app && row.thread) || await this.target(app, slot === 'native-tasks' ? 'seed' : 'A');
    const root = path.resolve(this.workspaceDirectory, 'projects', app, slot);
    await fs.mkdir(root, { recursive: true });
    await this.ensureCurrent(seed);
    const target = previous || { app, comp: this.computer, thread: '', root, slot, owned: true };
    if (!previous) { this.owned.push(target); await this.persistResources(); }
    if (app === 'codex' && p0GenerationSlots.has(slot)) this.cleanupParking.set(target, seed);
    await this.openProject(target);
    if (!target.projectRead) {
      if (target.thread) await this.refreshTarget(target);
      target.projectRead = await this.verifyProject(target);
    }
    await this.persistResources();
    if (app === 'codex' && this.test?.mode === 'generate') await this.selectCodexStandard(target);
    this.nativeCreateMs += Math.round(performance.now() - started);
    return target;
  }
  async refreshTarget(target) {
    if (!target.thread) return target;
    const host = target.host == null ? '' : `&&r.host===${attr(target.host)}`;
    const row = await this.b.wait(`ovRecs().find(r=>r.comp===${attr(target.comp)}&&r.app===${attr(target.app)}&&r.threadId===${attr(target.thread)}${host})||null`, '按原生身份定位会话');
    Object.assign(target, { key: row.key, project: row.project, window: row.windowId, win: row.win });
    return target;
  }
  async openProject(target, { newFolder = false } = {}) {
    const b = this.b, { app, root } = target;
    const directory = newFolder ? path.dirname(root) : root;
    await b.click('#pickAgents'); await b.click('#sheet [data-act="projects"]');
    const opened = await b.wait(`sheetKind==='computer-files' && (computerFiles?.error ? {error:computerFiles.message}
      : (computerFiles?.directory||Array.isArray(computerFiles?.roots))&&!computerFiles.message ? {ready:true} : null)`, '项目目录入口就绪');
    if (opened.error) throw new Error(`项目目录入口读取失败：${opened.error}`);
    await b.fill('#computerFilePath', directory);
    await b.wait(`sheetKind==='computer-files'&&document.getElementById('computerFilePath')?.value===${attr(directory)}`, '路径输入框接收完整目录');
    await b.click('#computerFilePathForm button[type="submit"]');
    const folder = await b.wait(`computerFiles?.error ? {error:computerFiles.message} :
      computerFiles?.directory?.path===${attr(directory.replaceAll(path.sep, '/'))}&&!computerFiles?.message ? {ready:true} : null`, '测试项目目录');
    if (folder.error) throw new Error(`测试项目目录读取失败：${folder.error}`);
    const previous = await b.read('lastChat?.thread');
    target.creationRequested = true;
    await this.persistResources();
    const events = b.events.length;
    const projectFailure = () => {
      const rejected = b.events.slice(events).find(event => event.type === 'relay-status-error'
        && /^(?:Cursor|Devin|Codex)\s.*(?:尚未就绪|未创建)|^当前窗口不属于所选项目/u.test(event.message));
      return rejected && Object.assign(new Error(rejected.message), { kind: 'product' });
    };
    if (newFolder) await b.dialog(path.basename(root), () => b.click('[data-computer-project="new"]'));
    else await b.click('[data-computer-project="chat"]');
    const conversation = app === 'claude'
      ? `lastChat?.empty===true&&viewSel.split('|')[1]===${attr(target.root)}`
      : `lastChat?.thread&&lastChat.thread!==${attr(previous)}`;
    const ready = `windowReady&&!selectedConversation.navigation&&(${conversation})&&currentApp===${attr(app)}`;
    await b.wait(`(${ready})||!!document.querySelector('[data-project-trust="yes"]')`, '项目创建或信任确认', b.timeout, projectFailure);
    if (await b.has('[data-project-trust="yes"]')) await b.click('[data-project-trust="yes"]');
    await b.wait(ready, '新建原生会话', b.timeout, projectFailure);
    const selection = await b.read("({thread:lastChat.thread||'',win:currentWindow,window:viewSel.split('|')[1]})");
    if (p0GenerationSlots.has(target.slot)) {
      const candidate = { ...target, ...selection };
      candidate.projectRead = await this.verifyProject(candidate);
      Object.assign(target, candidate);
    } else Object.assign(target, selection);
    await this.persistResources();
  }
  async verifyProject(target) {
    const normalize = value => process.platform === 'win32' ? path.resolve(value).replaceAll('\\', '/').toLowerCase() : path.resolve(value);
    if (!target.thread) {
      assert.equal(normalize(await this.b.read("viewSel.split('|')[1]")), normalize(target.root), '未持久化项目归属一致');
      assert.equal(await this.b.read('lastChat?.empty'), true, '首次发送前保留原生空会话');
      return { thread: '', root: target.root, persisted: false };
    }
    const started = Date.now(), first = (await this.overview()).sessions.find(row => row.app === target.app && row.threadId === target.thread);
    const match = `r.app===${attr(target.app)}&&r.threadId===${attr(target.thread)}`;
    await this.b.wait(`(async()=>{const d=await(await api('/api/overview')).json(),r=d.sessions.find(r=>${match});
      const p=r?.workspace||r?.cwd||'';return ${process.platform === 'win32' ? "p.replaceAll('\\\\','/').toLowerCase()" : 'p'}===${attr(normalize(target.root))}})()`, '原生目录确认新项目归属');
    await this.refreshTarget(target);
    return { thread: target.thread, root: target.root, firstRoot: first?.workspace || first?.cwd || '', confirmedMs: Date.now() - started };
  }
  async overview() { return this.b.read("(async()=>{const r=await api('/api/overview');if(!r.ok)throw Error('原生目录 HTTP '+r.status);return r.json()})()"); }
  async preview(target) {
    const query = new URLSearchParams({ win: target.win, windowId: target.window, threadId: target.thread });
    return this.b.read(`(async()=>{const r=await api(${attr('/api/overview/preview?' + query)});if(!r.ok)throw Error('原生摘要 HTTP '+r.status);return r.json()})()`);
  }
  async input(value, selector = '#text') {
    if (selector === '#text' && await this.b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'"))
      await this.b.click('#composerFold');
    await this.b.fill(selector, value);
  }
  async draft(value, selector = '#text') {
    const sel = await this.b.read('viewSel');
    return this.prerequisite('draft:' + sel, async () => {
      const events = this.b.events.length;
      await this.input(value, selector);
      await this.b.wait(async () => {
        const state = await this.b.read('({selection:viewSel,revision:draftRevision,epoch:draftEpoch,ack:draftAckRevision,value:text.value})');
        assert.equal(state.selection, sel, '同步草稿期间当前会话未改变');
        const receipt = this.b.events.slice(events).findLast(event => event.type === 'draft-ack' && event.sel === sel
          && event.revision === state.revision && event.epoch === state.epoch
          && (event.requestedEpoch === undefined || event.requestedEpoch === state.epoch));
        if (receipt?.ok === false)
          throw Object.assign(new Error(`原生拒绝草稿回执（revision ${state.revision}，${receipt.reason || '未记录原因'}）`), { kind: 'product' });
        return receipt?.ok === true && state.ack === state.revision && state.value === value;
      }, '原生草稿回执');
    });
  }
  async waitSendReceipt(send, events, { expectedSelection, allowLookup, route } = {}) {
    const b = this.b;
    const scoped = event => event.requestId === send.requestId
      && (expectedSelection ? event.sel === expectedSelection && event.operationId === send.operationId
        : !send.operationId || !event.operationId || event.operationId === send.operationId);
    const receipt = () => b.events.slice(events).find(event => event.type === 'native-send-ack'
      && scoped(event) && event.messageId && !event.queueId);
    const failure = () => {
      const rejected = b.events.slice(events).find(event => event.type === 'native-send-failed' && scoped(event) && !event.unknown);
      if (!rejected) return null;
      const account = route && /\baccount\/read\b|^workspace routing discovery timed out$/.test(rejected.message || '');
      if (account) this.dispatchFailures.set(route, rejected.message);
      return Object.assign(new Error(rejected.message || '中继明确拒绝发送'),
        { kind: account ? 'native-preflight' : 'native-rejection', ...(account && { prerequisite: route }) });
    };
    const label = '同请求的原生消息回执';
    try { return await b.wait(receipt, label, this.options.timeout, failure); }
    catch (error) {
      if (!allowLookup || !error.message.startsWith(label + '超时') || !send.operationId || !expectedSelection) throw error;
      assert.equal(send.sel, expectedSelection, '原发送的确切会话归属');
      const start = b.events.length;
      const lookedUp = await b.read(`(()=>{
        const active=linkForComputerKey(currentComputer()?.key);
        if(!active?.authed||active.socket!==ws||ws?.readyState!==1||viewSel!==${attr(expectedSelection)}
          ||active.expectedId!==${attr(this.computer)})return false;
        ws.sendCommand({t:'operationLookup',pendingIds:[${attr(send.operationId)}]});
        return true;
      })()`);
      if (!lookedUp) throw Object.assign(new Unavailable('原发送仍待核对，配对来源或会话已变化'),
        { prerequisite: send.operationId, kind: 'native-send-unknown' });
      b.steps.push({ action: 'native-send-original-lookup', requestId: send.requestId,
        operationId: send.operationId, selection: expectedSelection });
      const exactUnknown = () => b.events.slice(start).some(event => event.type === 'native-send-lookup-unknown'
        && event.operationId === send.operationId);
      const settled = await b.wait(() => receipt() || (exactUnknown() && { unknown: true }),
        '只核对原发送操作的终态', this.options.generationTimeout, failure).catch(error => {
          if (!error.message.startsWith('只核对原发送操作的终态超时')) throw error;
          return { unknown: true };
        });
      if (settled.unknown) throw Object.assign(new Unavailable('原发送结果未确认，保留资源待核对'),
        { prerequisite: send.operationId, kind: 'native-send-unknown' });
      return settled;
    }
  }
  async send(target, text, options = {}) {
    const b = this.b;
    const backend = target.app === 'codex' && await b.read("viewSel.split('|')[1]==='backend'");
    const route = backend && 'codex-backend-account';
    const failure = route && this.dispatchFailures.get(route);
    if (failure) throw Object.assign(new Unavailable(failure), { prerequisite: route, kind: 'native-preflight' });
    const modelError = this.prerequisites.get('model:' + target.app);
    if (modelError) throw Object.assign(new Unavailable(modelError), { kind: 'environment' });
    const receipt = await this.prerequisite(`send:${target.app}:${target.thread || target.root}`, async () => {
      assert(this.owned.includes(target)
        || this.owned.some(row => row.thread && row.thread === target.thread && row.app === target.app)
        || this.fusion.some(row => row.thread === target.thread && row.app === target.app), '发送目标必须属于本轮');
      assert.equal(await b.read('lastChat?.thread'), target.thread, '发送前目标发生变化');
      const before = await b.read('(lastChat?.items||[]).filter(i=>i.k===\'human\').map(i=>i.i)');
      await this.selectSendModel(target);
      if (text) await this.draft(text);
      const events = b.events.length;
      const dispatch = options.expectedSelection && { events, selection: options.expectedSelection };
      if (dispatch) this.phaseDispatches.set(target, dispatch);
      await b.click(options.now ? '#sendNow' : '#send');
      if (options.now && await b.has('#sheet.open #askOk')) await b.click('#askOk');
      const send = await b.wait(() => b.events.slice(events).find(event => event.type === 'send'
        && (!dispatch || event.sel === dispatch.selection)), '发送请求');
      const ack = await this.waitSendReceipt(send, events, { expectedSelection: dispatch?.selection,
        allowLookup: Boolean(target.id && this.fusion.some(run => run.id === target.id)), route });
      if (dispatch) {
        assert(send.sel === dispatch.selection && ack.sel === dispatch.selection,
          '原生请求和回执必须属于同一已确认电脑、窗口及会话');
        dispatch.confirmed = true;
      }
      await b.wait(`!pendingSends.has(${attr(send.requestId)})&&(lastChat?.items||[]).some(i=>i.k==='human'&&!${JSON.stringify(before)}.includes(i.i)${text ? `&&i.t?.includes(${attr(text)})` : '&&i.images?.length'})`, '原生发送接受', this.options.timeout);
      if (!target.thread) {
        target.thread = await b.read('lastChat.thread');
        assert(target.thread, '首次发送获得真实会话 ID');
        await this.persistResources(); await this.refreshTarget(target);
      }
      const receipt = await b.read(`({thread:lastChat.thread,draftLength:text.value.length,pending:pendingSends.size,
        ids:lastChat.items.filter(i=>i.k==='human'&&!${JSON.stringify(before)}.includes(i.i)).map(i=>i.i)})`);
      assert.equal(receipt.ids.length, 1, '同一次发送出现重复原生用户消息');
      assert.equal(receipt.thread, ack.sel?.split('|').at(-1), '回执与本次原生会话一致');
      receipt.native = { requestId: send.requestId, operationId: send.operationId, messageId: ack.messageId, selection: ack.sel };
      if (target.app === 'codex' && this.test?.mode === 'generate') {
        const turn = ack.turnId || await b.wait(`viewSel===${attr(ack.sel)}&&lastChat?.thread===${attr(target.thread)}&&lastChat.run?.id`, '原生 Codex 用户消息所在轮次');
        receipt.nativeStandard = await this.verifyCodexTurnTier(target, turn);
      }
      const fusion = target.app === 'cursor' && this.fusion.find(row => row.app === target.app && row.thread === target.thread);
      if (fusion) b.steps.push({ action: 'fusion-native-accept', run: fusion.id, thread: receipt.thread, messageId: receipt.ids[0],
        ...await b.read('({model:lastChat.model,effort:lastChat.effort})') });
      return receipt;
    });
    if (options.complete !== false) await this.finishGeneration(target, '原生生成完成');
    return receipt;
  }
  async sendGeneration(target, prompt, { complete = true } = {}) {
    await this.registerNativeSelection(target);
    const expectedSelection = this.nativeScopes.get(target);
    const receipt = await this.send(target, prompt, { complete: false, expectedSelection }).catch(error => {
      if (error.kind === 'native-preflight') throw Object.assign(new Unavailable(error.message), { prerequisite: error.prerequisite, kind: error.kind });
      throw error;
    });
    this.check(receipt.native.operationId && receipt.native.messageId, '记录同一操作的原生消息回执');
    this.b.steps.push({ action: 'generation-receipt', ...receipt });
    if (complete) await this.finishGeneration(target, '本轮原生生成结束');
    return receipt;
  }
  assertSingleDispatch(receipt) {
    const sends = this.b.events.filter(event => event.type === 'send' && event.sel === receipt.native.selection);
    this.equal(sends.length, 1, '从发送到最终回读只派发一次');
    this.equal(sends[0].operationId, receipt.native.operationId, '唯一派发对应原生回执中的操作');
  }
  async selectSendModel(target) {
    const label = this.options.targets?.[target.app]?.model;
    if (label) {
      const choices = await this.menu('model');
      const match = choices.find(row => row.label === label && !row.disabled);
      if (!match) throw new Unavailable(`原生菜单没有配置的测试模型 ${label}`);
      if (!match.checked) {
        await this.b.click(`#sheet [data-kind="model"]${by('data-label', label)}`);
        await this.b.wait('!modelSwitchRequest', '选定测试模型回执');
        assert((await this.menu('model')).some(row => row.label === label && row.checked), '原生回读确认测试模型');
      }
      await this.b.dismiss();
    }
    if (target.app === 'codex' && (this.ownsCodexTarget(target) && (label || this.test?.mode === 'generate')))
      await this.selectCodexStandard(target);
  }
  ownsCodexTarget(target) {
    return target.app === 'codex' && target.thread && (this.owned.some(row => row.app === 'codex'
      && row.thread === target.thread && row.root === target.root)
      || this.fusion.some(row => row.app === 'codex' && row.id === target.id && row.thread === target.thread && row.root === target.root));
  }
  async verifyCodexTurnTier(target, turnId) {
    assert(this.ownsCodexTarget(target), '速度核对只读取本轮自有 Codex 原生归档');
    assert(/^[0-9a-f-]{36}$/i.test(target.thread) && typeof turnId === 'string' && turnId, '核对原生轮次身份');
    const home = this.options.registryConfig?.relay?.env;
    const codexHome = home?.CODEX_HOME || (home?.HOME && path.join(home.HOME, '.codex'));
    if (!codexHome) throw new Unavailable('未登记正式 Codex 原生归档路径');
    const millis = Number.parseInt(target.thread.slice(0, 13).replace('-', ''), 16);
    const directories = [path.join(codexHome, 'archived_sessions')];
    for (const offset of [-1, 0, 1]) {
      const date = new Date(millis + offset * 86400000);
      const parts = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0'));
      directories.push(path.join(codexHome, 'sessions', ...parts));
    }
    const proof = await this.b.wait(async () => {
      const all = [];
      for (const directory of directories) {
        const files = await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
        all.push(...files.filter(name => name.startsWith('rollout-') && name.endsWith('-' + target.thread + '.jsonl'))
          .map(name => path.join(directory, name)));
      }
      if (!all.length) return null;
      assert.equal(all.length, 1, '专用会话只对应一份本机原生归档');
      const text = await fs.readFile(all[0], 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
      const rows = text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line));
      if (!rows.length) return null;
      const meta = rows[0].payload;
      assert(rows[0].type === 'session_meta' && meta.id === target.thread && path.resolve(meta.cwd) === path.resolve(target.root),
        '归档会话及项目与专用测试资源一致');
      const at = rows.findIndex(row => row.payload?.type === 'task_started' && row.payload.turn_id === turnId);
      if (at < 0) return null;
      const next = rows.findIndex((row, index) => index > at && row.payload?.type === 'task_started');
      const turnRows = rows.slice(at, next < 0 ? undefined : next);
      const turnContext = turnRows.find(row => row.type === 'turn_context' && row.payload.turn_id === turnId);
      const isSettings = row => row.payload?.type === 'thread_settings_applied' && row.payload.thread_id === target.thread;
      const before = rows.slice(0, at).findLast(isSettings);
      const applied = turnRows.find(isSettings);
      if (!turnContext || !before || !applied) return null;
      return { thread: target.thread, turn: turnId, started: rows[at].timestamp, before: before.timestamp,
        applied: applied.timestamp, beforeTier: before.payload.thread_settings.service_tier,
        actualTier: applied.payload.thread_settings.service_tier, model: turnContext.payload.model,
        effort: turnContext.payload.reasoning_effort || turnContext.payload.effort, source: all[0] };
    }, '本轮 Codex 原生归档确认精确轮次速度');
    this.b.steps.push({ action: 'codex-native-turn-tier', ...proof });
    this.equal(proof.beforeTier, 'default', '实际派发前同一原生 Codex 会话为 Standard');
    this.equal(proof.actualTier, 'default', '该原生轮次实际以 Standard 执行');
    return proof;
  }
  async selectCodexStandard(target) {
    assert(this.ownsCodexTarget(target), '只设置本轮归属确认的 Codex 专用会话');
    const { b } = this;
    const sel = await b.read(`currentComputer()?.id===${attr(this.computer)}&&currentApp==='codex'
      &&windowReady&&!selectedConversation.navigation&&lastChat?.thread===${attr(target.thread)} ? viewSel : null`);
    assert(sel?.split('|').at(-1) === target.thread, '设置 Standard 前确认电脑、原生窗口及线程');
    const standard = '#sheet [data-kind="fast"]:is([data-speed-id=""],[data-speed-id="default"])';
    const current = `viewSel===${attr(sel)}&&lastChat?.thread===${attr(target.thread)}&&currentComputer()?.id===${attr(target.comp)}`;
    const openSpeed = async () => {
      await this.menu('model');
      if (!await b.has('#sheet [data-speed-open]')) throw new Unavailable('原生菜单未提供可回读的 Standard 速度项');
      await b.click('#sheet [data-speed-open]');
      await b.wait(`${current}&&menuSheetKind==='fast'&&!menuPending&&document.querySelectorAll(${attr(standard)}).length===1`,
        '专用线程原生 Standard 档位');
    };
    try {
      await openSpeed();
      const checked = `${current}&&document.querySelector(${attr(standard)})?.classList.contains('cur')`;
      if (!await b.read(checked)) {
        await b.click(standard);
        await b.wait(`${checked}&&!document.querySelector(${attr(standard)})?.disabled`, '原生线程确认切换至 Standard');
        await openSpeed();
      }
      this.check(await b.read(checked), '发送前回读同一专用原生会话的 Standard 速度');
      b.steps.push({ action: 'codex-native-standard', thread: target.thread, selection: sel, speed: 'default' });
    } finally { await b.dismiss(); }
  }
  async finishGeneration(target, label) {
    const result = await this.b.wait(`(()=>{
      const failure=lastChat.items.find(item=>item.k==='notice'&&/Cannot connect to API|Unable to connect/.test(item.t||''));
      if(failure)return {error:failure.t};
      if(!lastChat.busy)return {done:true};
      const approval=lastChat.questions?.requests?.find(request=>request.id.startsWith('devin-permission:')&&request.text.includes(${attr(this.marker)}));
      return approval?{approval:approval.id}:null;
    })()`, label, this.options.generationTimeout).catch(async error => {
      if (this.owned.some(row => row.app === target.app && row.thread === target.thread)
        || this.fusion.some(row => row.app === target.app && row.thread === target.thread)) {
        try { await this.stopOwnedRun(target); }
        catch (stopError) { this.cleanup.errors.push({ thread: target.thread, error: stopError.message }); }
      }
      throw error;
    });
    if (result.error) {
      this.prerequisites.set('model:' + target.app, result.error);
      throw Object.assign(new Unavailable(result.error), { kind: 'environment' });
    }
    if (result.approval) {
      assert(this.owned.includes(target), '只审批本轮隔离测试会话的标记命令');
      await this.b.click(`#qnBar [data-request=${attr(result.approval)}][data-action="0"]`);
      await this.b.wait(`!questionSubmissions.size&&!lastChat.questions?.requests?.some(request=>request.id===${attr(result.approval)})`, '测试命令单次审批回执');
      await this.b.wait('!lastChat.busy', label, this.options.generationTimeout);
    }
  }
  async menu(kind) {
    const b = this.b; await b.dismiss();
    // The model picker belongs to the composer. A valid native session can
    // start with its composer folded; expand via the actual UI before lookup.
    if (kind === 'model' && await b.read("document.getElementById('composerFold')?.getAttribute('aria-expanded')==='false'"))
      await b.click('#composerFold');
    if (kind === 'effort') { await this.menu('model'); await b.click('#sheet [data-effort-open]'); }
    else {
    const selectors = { model: '#pickModel', permission: '#pickPerm', mode: '#pickMode' };
    if (selectors[kind] && await b.has(selectors[kind])) await b.click(selectors[kind]);
    else await b.menu(kind);
    }
    await b.wait(`!openSettingsMenuPending()&&menuSheetKind===${attr(kind)}`, kind + ' 原生菜单响应');
    const error = await b.read("document.querySelector('#sheet [role=alert]')?.textContent");
    if (error === '当前会话没有可选的原生设置') throw new Unavailable(error);
    if (error) throw new Error(error);
    return b.read(`[...document.querySelectorAll('#sheet [data-kind=${attr(kind)}]')].map(e=>({label:e.dataset.label,checked:e.classList.contains('cur'),disabled:e.disabled}))`);
  }
  async terminalMenu() {
    if (await this.b.read('sheetKind') !== 'terminals') await this.b.click('#pickTerms');
    await this.b.wait("sheetKind==='terminals'&&!terminalListRequest", '当前电脑终端列表回执');
  }
  async isolatedOpenCodeMessages(target) {
    assert(this.options.mobile && target.app === 'opencode' && this.owned.includes(target), '原生直读仅用于本轮隔离会话');
    const url = new URL(`/session/${encodeURIComponent(target.thread)}/message`, this.options.registryConfig.relay.env.OPENCODE_URL);
    url.searchParams.set('directory', target.root);
    const response = await fetch(url, { signal: AbortSignal.timeout(this.options.timeout) });
    if (!response.ok) throw new Error('原生消息读取 HTTP ' + response.status);
    return response.json();
  }
  async stopOwnedRun(target) {
    const b = this.b;
    const matches = `currentApp===${attr(target.app)}&&lastChat?.thread===${attr(target.thread)}`;
    if (!await b.read(`(${matches})&&lastChat.busy`)) return;
    if (await b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await b.click('#composerFold');
    const state = await b.wait(`(()=>{
      if (!(${matches})) throw Error('清理时选中的原生会话已变化');
      if (!lastChat.busy) return 'idle';
      const stop=document.getElementById('stop');
      if (!stop?.getClientRects().length || stop.disabled) return null;
      stop.click(); return 'confirm';
    })()`, '测试会话已结束或可停止');
    if (state === 'idle') return;
    await b.wait(`(()=>{
      if (!(${matches})) throw Error('确认停止时选中的原生会话已变化');
      const button=document.getElementById(lastChat.busy?'askOk':'askNo');
      if (!button?.getClientRects().length || button.disabled) return false;
      button.click(); return true;
    })()`, '测试会话停止确认');
    await b.wait(`(${matches})&&!lastChat.busy`, '停止本轮测试会话后清理');
  }
  async cleanupSession(target) {
    const b = this.b; await b.dismiss();
    await this.open(target);
    const dispatch = this.phaseDispatches.get(target);
    if (dispatch && !dispatch.confirmed) {
      await this.verifyNativeSelection(target);
      const original = b.events.slice(dispatch.events).find(event => event.type === 'send' && event.sel === dispatch.selection);
      assert(original?.operationId && original.requestId, '发起过发送但原操作 ID 不明，保留资源待核对');
      const receipt = () => b.events.slice(dispatch.events).find(event => event.requestId === original.requestId
        && event.operationId === original.operationId && event.sel === dispatch.selection
        && (event.type === 'native-send-ack' && event.messageId || event.type === 'native-send-failed' && !event.unknown));
      if (!receipt()) {
        await b.read(`ws.sendCommand({t:'operationLookup',pendingIds:[${attr(original.operationId)}]})`);
        await b.wait(receipt, '只回读发起的原操作 ' + original.operationId);
      }
    }
    await this.stopOwnedRun(target);
    // A Codex archive notification reattaches an empty successor when the archived thread is still selected.
    const parked = this.cleanupParking.get(target);
    if (parked) await this.ensureCurrent(parked);
    await this.manageCard(target);
    const action = await b.wait(`sheetKind==='agent-actions'&&['delete','archive','close'].find(action=>
      document.querySelector('#sheet [data-agent-action="'+action+'"]:not(:disabled)'))`, '原生会话清理操作加载');
    const events = b.events.length;
    await b.click(`#sheet [data-agent-action="${action}"]`);
    if (await b.has('#askOk')) await b.click('#askOk');
    let native;
    if (action === 'close' || p0GenerationSlots.has(target.slot)) {
      native = await b.wait(() => {
        const wire = b.events.slice(events), request = wire.find(event => event.type === 'overview-manage-request'
          && (event.clientRequestId || event.operationId) && event.action === action && event.computer === target.comp && event.thread === target.thread);
        const ack = request && wire.find(event => event.type === 'overview-manage-ack' && (!event.computer || event.computer === target.comp)
          && (request.clientRequestId ? event.clientRequestId === request.clientRequestId : event.operationId === request.operationId));
        return ack && { request, ack };
      }, '精确归属会话的原生清理操作回执');
      if (!native.ack.ok) throw new Error(native.ack.error || '原生清理未获确认');
    }
    if (action === 'close') return { ...native, historyPreserved: true };
    const query = `!d.sessions.some(r=>r.app===${attr(target.app)}&&r.threadId===${attr(target.thread)})`;
    await b.wait(`(async()=>{const d=await(await api('/api/overview')).json();return ${query}})()`, '原生清理确认');
    return native;
  }
  async persistResources() {
    await fs.writeFile(`${this.directory}/resources.json`, JSON.stringify({ sessions: this.owned, terminals: this.terminals, fusion: this.fusion }, null, 2));
  }
  async stressProgress(progress) {
    await fs.appendFile(path.join(this.directory, 'stress-progress.jsonl'), JSON.stringify({ at: Date.now(), ...progress }) + '\n');
    if (progress.phase === 'overview' && progress.state === 'started')
      console.log(`stress.last-target/${progress.app} · ${progress.iteration}/${this.options.iterations}`);
  }
  async codexRestoreTarget(target) {
    const catalog = await this.overview();
    if (catalog.id !== this.original.computer || !Array.isArray(catalog.sessions))
      throw new Error('原电脑的 Codex 会话目录不可用');
    const matches = catalog.sessions.filter(row => row.app === 'codex' && row.threadId === target.threadId);
    const row = matches.find(row => row.windowId === target.windowId) || (matches.length === 1 ? matches[0] : null);
    if (!row && matches.length) throw new Error('无法确认原 Codex 会话的窗口归属');
    if (!row && catalog.ready !== true) throw new Error('原电脑的 Codex 会话目录不可用');
    if (!row) return { reason: '原 Codex 会话已不在当前目录' };
    if (row.workspaceMissing) return { reason: '原 Codex 会话的项目目录已移除' };
    const params = new URLSearchParams({ computer: catalog.id, win: row.win, windowId: row.windowId, threadId: row.threadId });
    const result = await this.b.read(`(async()=>{
      const response=await api(${attr('/api/overview/session?' + params)});
      const result=await response.json();
      if(!response.ok)throw Error(result.error||'Codex 原生目录 HTTP '+response.status);
      return result;
    })()`);
    if (result.threadId !== target.threadId) throw new Error('Codex 原生目录返回了不同的会话');
    if (result.status === 'missing') return { reason: '原 Codex 会话已从原生目录移除' };
    if (result.status === 'archived') return { reason: '原 Codex 会话已归档' };
    if (result.status === 'workspace-missing') return { reason: '原 Codex 会话的项目目录已移除' };
    if (result.status !== 'available') throw new Error('Codex 原生会话目录不可用');
    return { row: { app: row.app, comp: catalog.id, thread: row.threadId, host: row.host || '' } };
  }
  async restoreOriginal() {
    const b = this.b, { computer, view, draft, draftKey } = this.original;
    await b.dismiss();
    if (await b.has('#transferClose')) await b.click('#transferClose');
    if (await b.has('#vClose')) await b.click('#vClose');
    // Restoring a visible overview does not need to wait for every unrelated
    // page animation to settle after Back. Verify the actual view instead.
    if (await b.read("document.body.classList.contains('conv')")) {
      await b.click('#ovBack', { settle: false });
      await b.wait("!document.body.classList.contains('conv')", '恢复概览');
    }
    await b.restoreViewport(this.original);
    assert.equal(await b.read('currentComputer()?.id'), computer, '恢复时电脑已变化');
    const tab = ['fusion', 'devices'].includes(view.level) ? view.level : 'sessions';
    if (await b.read(`document.querySelector('#ovTabs [aria-current=page]')?.dataset.v`) !== tab)
      await b.click(`#ovTabs [data-v="${tab}"]`);
    // Restore the complete visible Overview scope, not just the bottom tab.
    // The QA scenarios deliberately modify project, computer and search filters.
    // Restoring only ovS.level silently leaves the user in the wrong subview.
    if ((await b.read('ovS.comp')) !== view.comp)
      await b.selectComputerScope(view.comp || '');
    if (['sessions', 'projects', 'favorites'].includes(view.level)) {
      const current = await b.read('({level:ovS.level,allSessions:ovS.allSessions,proj:ovS.proj})');
      if (view.level === 'sessions' && view.allSessions === false) {
        if (current.level !== view.level || current.allSessions || current.proj) await b.click('#ovTabs [data-v="sessions"]');
      } else if (current.level !== view.level || current.allSessions !== view.allSessions || current.proj !== view.proj) {
        await b.enterOverviewDirectory();
        await b.click(`#ovFilters [data-v="${view.level === 'sessions' ? 'all' : view.level}"]`);
      }
      if (view.proj && (await b.read('ovS.proj')) !== view.proj) {
        // Do not let a QA search hide the original project before reopening it.
        if (await b.read('ovS.query')) await b.fill('#ovFilters [data-ov-search]', '');
        const project = `#ovBoard [data-ov="proj"]${by('data-id', view.proj)}`;
        const folded = `[data-ov="fold"]${by('data-id', view.proj.split('|')[0])}[aria-expanded="false"]`;
        if (await b.has(folded)) await b.click(folded);
        await b.click(project);
      }
      if ((await b.read('ovS.query')) !== view.query)
        await b.fill('#ovFilters [data-ov-search]', view.query || '');
      if ((await b.read('ovS.status')) !== view.status)
        await b.click(`#ovSummary [data-v="${view.status}"]`);
      const open = await b.read('ovS.open');
      if (view.open && open !== view.open)
        await b.click(`#ovBoard [data-ov="sess"]${by('data-id', view.open)}`);
      else if (!view.open && open)
        await b.click(`${by('data-ov-session', open)} .ov-close`);
    } else if ((await b.read('ovS.query')) !== view.query) {
      // Search is hidden in Work/Devices. Set it through the actual UI before
      // returning to the original tab; never inject the application state.
      await b.click('#ovTabs [data-v="sessions"]');
      await b.enterOverviewDirectory();
      await b.fill('#ovFilters [data-ov-search]', view.query || '');
      await b.click(`#ovTabs [data-v="${view.level}"]`);
    }
    assert.equal(await b.read('ovS.level'), view.level, '原概览层级未恢复');
    assert.equal(await b.read('ovS.allSessions'), view.allSessions, '原全部会话层级未恢复');
    assert.equal(await b.read('ovS.comp'), view.comp, '原电脑筛选未恢复');
    assert.equal(await b.read('ovS.proj'), view.proj, '原项目筛选未恢复');
    assert.equal(await b.read('ovS.query'), view.query, '原搜索条件未恢复');
    assert.equal(await b.read('ovS.open'), view.open, '原展开卡片未恢复');
    assert.equal(await b.read('ovS.status'), view.status, '原会话状态筛选未恢复');

    let restoration = { status: 'overview' };
    if (view.conversation) {
      const target = view.target;
      if (!target) throw new Error('启动时的可见会话身份未确认');
      const result = target.app === 'codex' ? await this.codexRestoreTarget(target)
        : { row: (await this.rows(target.app)).find(row => row.thread === target.threadId) };
      if (result.row) {
        const opened = await this.open(result.row);
        assert(opened.conversation && opened.computer === computer && opened.app === target.app && opened.thread === target.threadId,
          '打开的会话与原可见会话不一致');
        if (view.mode === 'terminal') await b.click('#tabTerm');
        if (view.mode === 'chat' && await b.read("document.getElementById('composerFold').getAttribute('aria-expanded')") !== view.inputExpanded)
          await b.click('#composerFold');
        restoration = { status: 'exact', thread: target.threadId };
      } else if (result.reason) restoration = { status: 'overview-fallback', thread: target.threadId, exact: false, reason: result.reason };
      else throw new Error('原会话已不在目录中');
    }

    this.cleanup.restored = await b.snapshot();
    assert.equal(this.cleanup.restored.computer, computer, '未恢复到原电脑');
    assert.equal(this.cleanup.restored.conversation, restoration.status === 'exact', '未恢复预期的可见视图');
    assert.equal(this.cleanup.restored.width, this.original.width, '原视口宽度未恢复');
    assert.equal(this.cleanup.restored.height, this.original.height, '原视口高度未恢复');
    const retainedDraft = restoration.status === 'exact' ? 'text.value'
      : `activeDraft===${attr(draftKey)}?text.value:(drafts.get(${attr(draftKey)})||'')`;
    assert.equal(await b.read(retainedDraft), draft, '原归属的草稿未恢复');
    return restoration;
  }
  async restore() {
    try { this.cleanup.restoration = await browserDeadline(this.options.timeout, '恢复原可见视图', () => this.restoreOriginal()); }
    catch (error) {
      this.cleanup.restoration = { status: 'failed', reason: error.message };
      this.cleanup.errors.push({ restore: error.message });
    }
    return this.cleanup;
  }
  unresolvedFusionSend(run) {
    for (const [target, dispatch] of this.phaseDispatches) {
      if (target.id !== run.id || dispatch.confirmed) continue;
      const events = this.b.events.slice(dispatch.events);
      const sent = events.find(event => event.type === 'send' && event.sel === dispatch.selection);
      const terminal = sent?.operationId && events.some(event => event.operationId === sent.operationId
        && event.requestId === sent.requestId && event.sel === sent.sel && (event.type === 'native-send-ack' && event.messageId
          || event.type === 'native-send-failed' && !event.unknown));
      if (!terminal) return sent?.operationId || run.id;
    }
    return null;
  }
  async finish({ restore = true } = {}) {
    this.prerequisites.clear();
    const b = this.b;
    const cleanupNative = async () => {
      for (const run of this.fusion.slice().reverse()) {
        try {
          const unresolved = this.unresolvedFusionSend(run);
          if (unresolved) throw new Error(`保留结果未确认的 Fusion 原操作 ${unresolved}`);
          await b.home(); await b.click('#ovTabs [data-v="fusion"]');
          const card = `[data-fusion-open]${by('data-fusion-open', run.id)}${by('data-computer', this.computer)}`;
          await b.hold(card); await b.click('#sheet [data-agent-action="remove"]');
          if (await b.has('#askOk')) await b.click('#askOk');
          const outcome = await b.wait(`(()=>{
            const r=fusionWorkspaces.get(${attr(this.computer)})?.runs.find(row=>row.id===${attr(run.id)});
            return !r ? { removed: true } : r.removal?.error ? { error: r.removal.error } : null;
          })()`, '测试工作台删除回执');
          if (outcome.error) throw new Error('原生工作台清理被拒绝：' + outcome.error);
          (this.cleanup.fusion ||= []).push({ id: run.id, ok: true });
        } catch (error) { this.cleanup.errors.push({ fusion: run.id, error: error.message }); }
      }
      for (const terminal of this.terminals.slice().reverse()) {
        const { id } = terminal;
        try {
          const owner = this.owned.find(row => row.thread === terminal.thread && row.app === terminal.app);
          await this.open(owner); await b.click('#tabTerm');
          await this.terminalMenu();
          await b.click(by('data-term-del', id)); await b.click('#askOk');
          await this.terminalMenu();
          await b.wait(`!document.querySelector(${attr(by('data-term', id))})`, '终端关闭后从原生列表移除');
          await b.dismiss();
          this.cleanup.terminals.push({ id, ok: true });
        } catch (error) { this.cleanup.errors.push({ terminal: id, error: error.message }); }
      }
      for (const target of this.owned.slice().reverse()) {
        try {
          if (!target.thread) {
            const directory = await this.overview();
            const matches = directory.sessions.filter(row => row.app === target.app && !row.host && (row.workspace || row.cwd) === target.root);
            if (p0GenerationSlots.has(target.slot) && target.creationRequested && (matches.length !== 1 || !matches[0].threadId))
              throw new Error('专用项目创建结果未确认，保留登记和目录待原生回读');
            if (matches.length) { target.thread = matches[0].threadId; await this.persistResources(); }
          }
          const native = target.thread ? await this.cleanupSession(target) : undefined;
          this.cleanup.sessions.push({ thread: target.thread, root: target.root, ok: true, native });
        }
        catch (error) { this.cleanup.errors.push({ thread: target.thread, error: error.message }); }
      }
    };
    await cleanupNative();
    const canRemoveProjects = !this.cleanup.errors.length && !this.cleanup.sessions.some(row => row.native?.historyPreserved)
      && (this.owned.length > 0 || this.fusion.length > 0);
    if (restore) await this.restore();
    else {
      try {
        await b.dismiss();
        if (await b.has('#transferClose')) await b.click('#transferClose');
        if (await b.has('#vClose')) await b.click('#vClose');
      } catch (error) { this.cleanup.errors.push({ overlay: error.message }); }
    }
    if (canRemoveProjects) {
      try { this.cleanup.platform = await platform.cleanupProjects(this.workspaceDirectory, this.options.registryConfig, this.computer, () => this.overview()); }
      catch (error) { this.cleanup.errors.push({ projects: error.message }); }
    }
    for (const name of ['files', 'downloads', 'office-downloads', 'preview-downloads', 'zip-downloads']) {
      try { await fs.rm(path.join(this.directory, name), { recursive: true, force: true }); }
      catch (error) { this.cleanup.errors.push({ temporary: name, error: error.message }); }
    }
    await this.persistResources(); return this.cleanup;
  }
}
