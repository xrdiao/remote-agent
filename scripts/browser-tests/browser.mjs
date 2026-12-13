import { BrowserDevTools } from '../browser-protocol.mjs';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { awaitScopedRead, readScope, pollUntil } from '../../server/read-scope.mjs';

export class Unavailable extends Error {}
export class Unsupported extends Error {}
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function browserDeadline(timeout, label, action) {
  const controller = new AbortController(), parent = readScope.getStore();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(Object.assign(new Error(`${label}超时（${timeout}ms）`), {
    code: 'QA_DEADLINE', kind: 'timeout',
  })), timeout);
  try {
    return await readScope.run(signal, () => {
      signal.throwIfAborted();
      return awaitScopedRead(Promise.resolve().then(() => { signal.throwIfAborted(); return action(signal); }));
    });
  } finally { clearTimeout(timer); }
}

// Actions use the rendered DOM and CDP input. Application globals are read only.
export class Browser {
  constructor(cdp, directory, timeout = 15000) {
    this.cdp = cdp; this.directory = directory; this.timeout = timeout;
    this.connectionId = randomUUID();
    this.events = []; this.requests = new Map(); this.steps = [];
  }
  static async connect(port, targetId, directory, timeout) {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const target = targets.find(row => row.id === targetId);
    if (!target) throw new Error('既有配对浏览器标签已关闭');
    const cdp = new BrowserDevTools(target.webSocketDebuggerUrl); await cdp.connect();
    const browser = new Browser(cdp, directory, timeout);
    const overviewCommands = new Map();
    cdp.on('Runtime.exceptionThrown', event => browser.events.push({ type: 'exception', at: Date.now(),
      message: event.exceptionDetails.exception?.description || event.exceptionDetails.text }));
    cdp.on('Network.requestWillBeSent', event => {
      const url = new URL(event.request.url);
      browser.requests.set(event.requestId, { path: url.pathname, method: event.request.method, resourceType: event.type, started: event.timestamp });
    });
    cdp.on('Network.loadingFinished', event => {
      const request = browser.requests.get(event.requestId);
      if (request) browser.events.push({ type: 'request', ...request, bytes: event.encodedDataLength,
        durationMs: Math.round((event.timestamp - request.started) * 1000) });
      browser.requests.delete(event.requestId);
    });
    cdp.on('Network.loadingFailed', event => {
      const request = browser.requests.get(event.requestId);
      if (request) browser.events.push({ type: 'network-error', path: request.path, cancelled: !!event.canceled, message: event.errorText });
      browser.requests.delete(event.requestId);
    });
    cdp.on('Network.webSocketFrameReceived', event => {
      if (event.response.opcode !== 1) return;
      let message;
      try { message = JSON.parse(event.response.payloadData); } catch { return; }
      if (message.t === 'commandResult' && overviewCommands.has(message.requestId)) {
        const clientRequestId = overviewCommands.get(message.requestId);
        overviewCommands.delete(message.requestId);
        const result = message.result;
        browser.events.push({ type: 'overview-manage-ack', clientRequestId, operationId: result?.operation_id,
          computer: result?.computer_id, ok: result?.state === 'SUCCEEDED', error: result?.error });
      }
      if (message.t === 'draftAck') browser.events.push({ type: 'draft-ack', at: Date.now(),
        sel: message.sel, epoch: message.draftEpoch, requestedEpoch: message.requestedEpoch,
        revision: message.revision, ok: message.ok, reason: message.reason });
      if (message.t === 'operation' && message.kind === 'send' && message.unknown && message.done)
        browser.events.push({ type: 'native-send-lookup-unknown', operationId: message.id, at: Date.now() });
      if (browser.traceHistory && (message.t === 'historyPage' || message.t === 'historyDone'))
        browser.events.push({ type: message.t, requestId: message.requestId, socket: event.requestId,
          sel: message.sel, thread: message.thread, before: message.before, earlier: message.earlier,
          error: message.error, pending: message.pending, ids: message.items?.map(item => item.i) });
      const receipts = message.t === 'operation' ? message.events?.map(row => row.message) || [] : [message];
      for (const receipt of receipts) if (message.t === 'operation' && receipt.t === 'overviewManaged')
        browser.events.push({ type: 'overview-manage-ack', operationId: message.id, ok: receipt.ok === true && receipt.value?.ok === true,
          error: receipt.error });
      for (const receipt of receipts) if (receipt.t === 'sent' && !receipt.pending && (receipt.messageId || receipt.queueId))
        browser.events.push({ type: 'native-send-ack', at: Date.now(), sel: receipt.sel, requestId: receipt.requestId,
          operationId: message.t === 'operation' ? message.id : undefined, messageId: receipt.messageId, turnId: receipt.turnId, queueId: receipt.queueId });
      for (const receipt of receipts) if (receipt.t === 'sendFailed' && receipt.requestId)
        browser.events.push({ type: 'native-send-failed', sel: receipt.sel || message.sel, requestId: receipt.requestId,
          operationId: message.t === 'operation' ? message.id : undefined, unknown: receipt.unknown === true, message: receipt.message });
      for (const receipt of receipts) if (receipt.t === 'clickDone' && receipt.clicked === true && String(receipt.item).startsWith('permission:'))
        browser.events.push({ type: 'native-permission-ack', sel: receipt.sel, item: receipt.item, actionId: receipt.actionId });
      for (const receipt of receipts) if (receipt.t === 'questionDone' && receipt.sel?.startsWith('devin|'))
        browser.events.push({ type: 'devin-question-result', requestId: receipt.requestId, operationId: message.id,
          sel: receipt.sel, ok: receipt.ok, unknown: receipt.unknown, error: receipt.error });
      for (const receipt of receipts) if (receipt.t === 'queueDone' && receipt.sel?.startsWith('cursor|') && ['send', 'steer'].includes(receipt.action))
        browser.events.push({ type: 'cursor-queue-result', sel: receipt.sel, requestId: receipt.requestId, id: receipt.id, action: receipt.action,
          ok: receipt.ok, generationId: receipt.generationId, messageId: receipt.messageId, error: receipt.error });
      for (const receipt of receipts) if (receipt.t === 'queueDone' && receipt.sel?.startsWith('devin|') && receipt.action === 'send')
        browser.events.push({ type: 'devin-queue-result', sel: receipt.sel, requestId: receipt.requestId, id: receipt.id,
          ok: receipt.ok, unknown: receipt.unknown, messageId: receipt.messageId, turnId: receipt.turnId,
          delivered: receipt.delivered, error: receipt.error });
      if (message.t === 'status' && message.ok === false) browser.events.push({ type: 'relay-status-error', at: Date.now(),
        sel: message.sel, navigationId: message.navigationId, message: String(message.msg || '').split('\n')[0] });
      for (const receipt of receipts) if (receipt.t === 'status' && /^(已请求停止，正在核对原生状态|停止结果未确认，请核对原生运行状态)$/.test(receipt.msg))
        browser.events.push({ type: 'native-stop-result', sel: receipt.sel || message.sel, ok: receipt.ok === true });
      if (browser.traceNavigation && message.navigationId != null && ['attached', 'attachFailed', 'thread', 'chat'].includes(message.t)) {
        const traced = browser.traceReadback;
        const reply = traced && message.chat?.thread === traced.thread
          && message.chat.items?.find(row => row.i === traced.reply && row.k === 'assistant' && typeof row.t === 'string');
        browser.events.push({ type: 'navigation-response', at: Date.now(), message: message.t, navigationId: message.navigationId,
          socket: event.requestId, sel: message.sel, thread: message.threadId || message.chat?.thread, ready: message.ready, cached: message.cached,
          ...(reply && { reply: { id: reply.i, sha256: createHash('sha256').update(reply.t).digest('hex') } }) });
      }
    });
    cdp.on('Network.webSocketFrameSent', event => {
      if (event.response.opcode !== 1) return;
      const frame = event.response.payloadData;
      const signature = frame.indexOf('\n');
      let message;
      try { message = JSON.parse(signature < 0 ? frame : frame.slice(signature + 1)); } catch { return; }
      if (message.t === 'send' && message.submit !== false)
        browser.events.push({ type: 'send', at: Date.now(), sel: message.sel, requestId: message.requestId, operationId: message.operationId, when: message.when });
      if (browser.traceHistory && message.t === 'scrollChat' && message.history === true)
        browser.events.push({ type: 'history-request', requestId: message.requestId, socket: event.requestId,
          sel: message.sel, before: message.before });
      if (message.t === 'overviewManage' && ['archive', 'close', 'delete', 'remove', 'rename'].includes(message.action))
        browser.events.push({ type: 'overview-manage-request', operationId: message.operationId, action: message.action,
          computer: message.computer, thread: message.threadId });
      if (message.t === 'command' && message.command?.action === 'manage_session') {
        const params = message.command.params;
        overviewCommands.set(message.requestId, params.client_request_id);
        browser.events.push({ type: 'overview-manage-request', clientRequestId: params.client_request_id,
          action: params.action, computer: browser.computer, thread: params.thread_id });
      }
      if (message.t === 'codexRequest' && message.sel?.startsWith('devin|'))
        browser.events.push({ type: 'devin-question-request', requestId: message.requestId, operationId: message.operationId,
          sel: message.sel, nativeRequest: message.id, choice: message.n });
      if (message.t === 'queue' && message.sel?.startsWith('cursor|') && ['send', 'steer'].includes(message.action))
        browser.events.push({ type: 'cursor-queue-request', sel: message.sel, requestId: message.requestId, id: message.id, action: message.action, runId: message.runId });
      if (message.t === 'queue' && message.sel?.startsWith('devin|') && message.action === 'send')
        browser.events.push({ type: 'devin-queue-request', sel: message.sel, requestId: message.requestId, id: message.id });
      if (browser.traceNavigation && message.navigationId != null)
        browser.events.push({ type: 'navigation-request', at: Date.now(), message: message.t, navigationId: message.navigationId,
          socket: event.requestId, id: message.id, thread: message.threadId });
    });
    try {
      await cdp.send('Runtime.enable'); await cdp.send('Network.enable'); await cdp.send('Page.enable');
      if (process.platform === 'win32') await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      return browser;
    } catch (error) { cdp.close(); throw error; }
  }
  get connected() { return this.cdp.ws?.readyState === WebSocket.OPEN; }
  beginTask(directory) {
    this.directory = directory;
    this.events = []; this.steps = [];
    this.requests.clear();
    this.traceNavigation = false;
    this.traceHistory = false;
    this.observeWait = undefined;
  }
  read(expression) { return this.cdp.evaluate(expression); }
  async wait(expression, label, timeout = this.timeout, failure) {
    const observe = this.observeWait, started = observe && performance.now();
    let status = 'failed';
    try {
      const value = await pollUntil(() => {
        const error = failure?.();
        if (error) throw error;
        return typeof expression === 'function' ? expression() : this.read(expression);
      }, { timeout, delays: [25, 50, 100] });
      if (value) { status = 'satisfied'; return value; }
      status = 'timeout';
      throw new Error(`${label}超时（${timeout}ms）`);
    } catch (error) {
      if (error?.code === 'QA_DEADLINE') status = 'timeout';
      throw error;
    } finally {
      observe?.({ label, status, limitMs: timeout, durationMs: Math.round(performance.now() - started) });
    }
  }
  async has(selector) {
    return this.read(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});return !!e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden'})()`);
  }
  async position(selector, options = {}) {
    const closed = await this.read(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),out=[];for(let p=e?.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS'&&!p.open&&!p.querySelector(':scope>summary')?.contains(e)){const parts=[];for(let n=p;n&&n!==document.body;n=n.parentElement)parts.unshift(n.tagName.toLowerCase()+':nth-child('+([...n.parentElement.children].indexOf(n)+1)+')');out.unshift('body>'+parts.join('>')+'>summary')}return out})()`);
    for (const summary of closed) await this.click(summary);
    await this.wait(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});return !!e&&e.getClientRects().length>0})()`, `控件 ${selector}`);
    const point = await this.wait(`(async()=>{const e=document.querySelector(${JSON.stringify(selector)});
      if(!e||e.disabled||e.getAttribute('aria-disabled')==='true')return null;
      const hitPoint=()=>{
        const r=e.getBoundingClientRect(),left=Math.max(0,r.left),right=Math.min(innerWidth,r.right),top=Math.max(0,r.top),bottom=Math.min(innerHeight,r.bottom);
        if(right<=left||bottom<=top)return null;
        const points=${options.edge ? '[{x:left+2,y:top+2}]' : '[.5,.85,.15].flatMap(fy=>[.5,.85,.15].map(fx=>({x:left+(right-left)*fx,y:top+(bottom-top)*fy})))'};
        return points.find(p=>e.contains(document.elementFromPoint(p.x,p.y)))||null;
      };
      // A sticky action bar can cover the nearest visible edge; retain hit testing after centering.
      for(const block of ['nearest','center']){
        e.scrollIntoView({block,inline:'nearest'});await new Promise(requestAnimationFrame);
        const point=hitPoint();if(point)return point;
      }
      return null})()`, `控件可点击 ${selector}`);
    return point;
  }
  async settled() {
    await this.read('(async()=>{await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);return true})()');
    await this.wait(`!document.getAnimations().some(a=>a.playState==='running'&&Number.isFinite(a.effect?.getComputedTiming().endTime))`, '页面过渡结束');
  }
  async click(selector, options = {}) {
    if (options.dom && !this.mobile) {
      // Overview tiles can move between computing a point and dispatching a click.
      // Activate the exact visible control in the same browser evaluation.
      await this.wait(`(()=>{
        const control=document.querySelector(${JSON.stringify(selector)});
        if (!control?.getClientRects().length || control.disabled || control.getAttribute('aria-disabled')==='true'
            || getComputedStyle(control).visibility==='hidden') return false;
        control.click(); return true;
      })()`, `控件可点击 ${selector}`);
      this.steps.push({ action: 'dom-click', selector });
    } else {
      const point = await this.position(selector, options);
      this.steps.push({ action: this.mobile ? 'tap' : 'click', selector });
      if (this.mobile) {
        await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
        await this.cdp.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
    // Fast navigation tests verify the resulting view explicitly. Waiting for
    // unrelated page animations here can mask a completed navigation.
    if (options.settle !== false) await this.settled();
  }
  async key(key, modifiers = 0) {
    const codes = { Enter: ['Enter', 13], Escape: ['Escape', 27], Backspace: ['Backspace', 8], Tab: ['Tab', 9], ArrowUp: ['ArrowUp', 38], ArrowDown: ['ArrowDown', 40] };
    const [code, vk] = codes[key] || ['Key' + key.toUpperCase(), key.toUpperCase().charCodeAt(0)];
    for (const type of ['rawKeyDown', 'keyUp']) await this.cdp.send('Input.dispatchKeyEvent',
      { type, key, code, windowsVirtualKeyCode: vk, modifiers });
  }
  async hold(selector) {
    const point = await this.position(selector);
    if (this.mobile) await this.settled();
    const step = { action: this.mobile ? 'touch-hold' : 'hold', selector };
    this.steps.push(step);
    if (this.mobile) {
      const state = "({holding:!!ovHold,held:!!ovHeld,sheet:sheetKind})";
      await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      try {
        step.touchStart = await this.read(state);
        await pause(800);
        step.beforeRelease = await this.read(state);
      } finally { await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
    } else {
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
      await pause(800);
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    }
    await this.settled();
  }
  async dialog(value, action) {
    let resolve, reject;
    const answered = new Promise((yes, no) => { resolve = yes; reject = no; });
    const timer = setTimeout(() => reject(new Error('原生确认框未出现')), this.timeout);
    this.cdp.on('Page.javascriptDialogOpening', () => {
      this.cdp.send('Page.handleJavaScriptDialog', { accept: value !== false, promptText: typeof value === 'string' ? value : '' }).then(resolve, reject);
    });
    try { await Promise.all([action(), answered]); }
    finally { clearTimeout(timer); this.cdp.handlers.delete('Page.javascriptDialogOpening'); }
  }
  async fill(selector, value) {
    await this.click(selector);
    await this.wait(`document.activeElement?.matches(${JSON.stringify(selector)})`, '输入框取得焦点 ' + selector);
    await this.key('a', 2);
    if (value) await this.cdp.send('Input.insertText', { text: value }); else await this.key('Backspace');
    this.steps.push({ action: 'fill', selector, length: value.length });
  }
  async selectComputerScope(value) {
    await this.click('[data-ov-computer]');
    const choice = `#sheet.open [data-ov-scope-choice=${JSON.stringify(value)}]`;
    await this.wait(`!!document.querySelector(${JSON.stringify(choice)})`, '电脑范围抽屉中的目标');
    await this.click(choice);
    await this.wait(`!document.querySelector('#sheet.open') && (ovS.comp || '') === ${JSON.stringify(value)}`, '电脑范围已更新');
  }
  async enterOverviewDirectory() {
    if (await this.has('[data-ov="all-sessions"]')) await this.click('[data-ov="all-sessions"]');
    await this.wait(() => this.has('#ovFilters [data-v="all"]'), '全部会话筛选');
  }
  async select(selector, value) {
    await this.read(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('选择框不存在');
      if(![...e.options].some(o=>o.value===${JSON.stringify(value)}&&!o.disabled))throw Error('原生候选不存在');
      e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
    this.steps.push({ action: 'select', selector });
  }
  async files(selector, paths) {
    const { root } = await this.cdp.send('DOM.getDocument');
    const { nodeId } = await this.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error(`文件输入不存在: ${selector}`);
    await this.cdp.send('DOM.setFileInputFiles', { nodeId, files: paths });
    this.steps.push({ action: 'upload', selector, count: paths.length });
  }
  async dismiss() {
    const unexpected = [];
    if (await this.has('#sheet.open #askNo')) { unexpected.push('confirmation'); await this.click('#sheet.open #askNo'); }
    if (await this.has('#sheet.open')) await this.click('#shade', { edge: true });
    if (await this.has('#viewer.open #vClose')) { unexpected.push('file-preview'); await this.click('#vClose'); }
    if (await this.has('[data-ov="batch-exit"]')) { unexpected.push('batch-selection'); await this.click('[data-ov="batch-exit"]'); }
    return unexpected;
  }
  async home() {
    await this.dismiss();
    if (await this.read("document.body.classList.contains('conv')")) {
      await this.click('#ovBack'); await this.wait("!document.body.classList.contains('conv')", '返回主页');
    }
  }
  async menu(action) {
    await this.dismiss();
    await this.click(await this.read("document.body.classList.contains('conv')") ? '#menuBtn' : '#ovMenu');
    if (action) await this.click(`#sheet [data-act="${action}"]`);
  }
  async viewport(width, height) {
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: !!this.mobile,
      ...(this.mobile ? { screenWidth: width, screenHeight: height,
        screenOrientation: width > height ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 } } : {}) });
    await this.wait(`innerWidth===${width}&&innerHeight===${height}`, '视口调整');
  }
  async phoneViewport() {
    this.mobile = true;
    await this.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await this.viewport(390, 844);
  }
  async restoreViewport({ width, height, touch }) {
    const current = await this.read('({ width:innerWidth, height:innerHeight, touch:navigator.maxTouchPoints })');
    if (this.mobile && current.touch !== touch) {
      this.mobile = touch > 0;
      await this.cdp.send('Emulation.setTouchEmulationEnabled', this.mobile ? { enabled: true, maxTouchPoints: touch } : { enabled: false });
    }
    if (current.width !== width || current.height !== height) await this.viewport(width, height);
  }
  async swipe(selector, direction) {
    const box = await this.read(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y,height:r.height}})()`);
    const from = box.height * (direction === 'down' ? .3 : .7), to = box.height - from;
    const point = y => ({ x: Math.round(box.x), y: Math.round(box.y + y) });
    this.steps.push({ action: 'swipe', selector, direction });
    await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(from)] });
    for (let step = 1; step <= 8; step++) {
      await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(from + (to - from) * step / 8)] });
      await pause(25);
    }
    await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  async snapshot() {
    return this.read(`({version:APP_VERSION,app:currentApp,computer:currentComputer()?.id,sel:viewSel,mode,
      ready:windowReady,thread:lastChat?.thread,project:currentProject,busy:!!lastChat?.busy,
      pending:pendingSends.size,draftLength:text.value.length,items:lastChat?.items?.length||0,
      notice:document.getElementById('msg').textContent,opening:ovOpening?{phase:ovOpening.phase,message:ovOpening.message}:null,
      conversation:document.body.classList.contains('conv'),sheet:sheetKind,width:innerWidth,height:innerHeight})`);
  }
  async screenshot(name) {
    // User transcripts and credentials are not evidence artifacts.
    await this.read(`(()=>{const e=document.createElement('style');e.id='raQaMask';e.textContent='#items,#text,#qnBar,.ov-last,.ov-q,#sheet input,#sheet textarea{visibility:hidden!important}';document.head.append(e);return true})()`);
    try {
      const result = await this.cdp.send('Page.captureScreenshot', { format: 'png' });
      await fs.writeFile(`${this.directory}/${name}.png`, Buffer.from(result.data, 'base64'));
      return name + '.png';
    } finally { await this.read("document.getElementById('raQaMask')?.remove();true"); }
  }
  close() { this.cdp.close(); }
}
