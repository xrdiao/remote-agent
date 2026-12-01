import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Unavailable, Unsupported } from '../browser.mjs';
import { attr, by } from '../context.mjs';

const row = id => '#items > .msg' + by('data-i', id);
const ids = 'lastChat.items.map(item=>String(item.i))';
const quiet = '!chatTouching&&!chatMomentum&&!chatScrolling&&!chatMotionFrame&&!historyRendering&&!historyRequest&&!historyPagePending&&!deferredScrollRender';
const identity = target => `currentComputer()?.id===${attr(target.comp)}&&currentApp===${attr(target.app)}
  &&lastChat?.thread===${attr(target.thread)}&&windowReady&&!selectedConversation.navigation&&!chatStale`;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function mobile(c) {
  if (!c.b.mobile) throw new Unavailable('需要已配对的手机视口与真实触控');
}

async function openLong(c, app) {
  const target = await c.target(app, 'long');
  await c.open(target);
  await c.b.wait(`${identity(target)}&&!lastChat.busy&&!lastChat.waiting&&(${quiet})`, '已登记长会话的空闲新鲜正文');
  return target;
}

function listen(b, method, observe) {
  const previous = b.cdp.handlers.get(method);
  b.cdp.on(method, event => { previous?.(event); observe(event); });
  return () => previous ? b.cdp.on(method, previous) : b.cdp.handlers.delete(method);
}

function frames(b, direction, observe) {
  return listen(b, 'Network.webSocketFrame' + direction, ({ requestId, response, timestamp }) => {
    if (response.opcode !== 1) return;
    const data = response.payloadData;
    let message;
    try { message = JSON.parse(direction === 'Sent' ? data.slice(data.indexOf('\n') + 1) : data); }
    catch { return; }
    observe(message, requestId, timestamp, Buffer.byteLength(data));
  });
}

function visibleRow(selector) {
  const el = document.querySelector(selector);
  if (!el?.getClientRects().length) return null;
  const listBox = document.getElementById('list').getBoundingClientRect(), box = el.getBoundingClientRect();
  return box.bottom > listBox.top && box.top < listBox.bottom
    ? { offset: box.top - listBox.top, height: box.height, text: el.textContent.trim() } : null;
}

async function anchor(b, only = []) {
  return b.read(`(()=>{
    for(const el of document.querySelectorAll('#items > .msg[data-i]')){
      if(${only.length}&&!${JSON.stringify(only)}.includes(el.dataset.i)) continue;
      const hit=(${visibleRow})('#items > .msg[data-i="'+CSS.escape(el.dataset.i)+'"]');
      if(hit?.text)return {id:el.dataset.i,offset:hit.offset,height:hit.height};
    }
    return null;
  })()`);
}

async function nativePage(c, target, { preserveAnchor = false } = {}) {
  const { b } = c;
  while (await b.has('#cachedMore')) {
    const count = await b.read("document.querySelectorAll('#items > .msg[data-i]').length");
    await b.click('#cachedMore', { settle: false });
    await b.wait(`${identity(target)}&&(${quiet})&&document.querySelectorAll('#items > .msg[data-i]').length>${count}`,
      '本地历史展开后才能请求原生页');
  }
  if (!await b.has('#older')) return null;
  // Obtain the baseline after positioning the actual button, which can scroll the list.
  await b.position('#older');
  await b.wait(`${identity(target)}&&(${quiet})`, '分页前会话和视口已稳定');
  const before = await b.read(`({selection:viewSel,ids:${ids}})`);
  const reading = preserveAnchor && await anchor(b);
  if (preserveAnchor && !reading) throw new Unavailable('分页按钮与当前阅读条目无法同时进入视口');
  const start = b.events.length, trace = b.traceHistory, pages = [];
  b.traceHistory = true;
  const close = frames(b, 'Received', (message, socket, timestamp, bytes) => {
    if (message.t === 'historyPage' && message.sel === before.selection && message.thread === target.thread)
      pages.push({ message, socket, timestamp, bytes });
  });
  try {
    await b.click('#older', { settle: false });
    const events = () => b.events.slice(start);
    const request = await b.wait(() => events().find(event => event.type === 'history-request'
      && event.sel === before.selection), '触控发起原生历史分页');
    const matches = event => event.requestId === request.requestId && event.sel === request.sel && event.socket === request.socket;
    const done = await b.wait(() => events().find(event => event.type === 'historyDone' && matches(event)), '同套接字和请求 ID 的分页结束回执');
    c.check(!done.error && !done.pending, done.error || '原生分页返回确定结果');
    const packet = pages.find(({ message, socket }) => matches({ ...message, socket }));
    const known = new Set(before.ids);
    const added = packet?.message.items.filter(item => !known.has(String(item.i))) ?? [];
    c.check(added.length, '匹配的原生分页回执携带首屏以外的消息');
    const next = await b.wait(`${identity(target)}&&viewSel===${attr(before.selection)}&&(${quiet})
      &&lastChat.items.length>${before.ids.length}&&${ids}`, '真实原生分页合并到同一会话');
    c.equal(new Set(next).size, next.length, '合并后的消息 ID 唯一');
    c.equal(JSON.stringify(next.filter(id => known.has(id))), JSON.stringify(before.ids), '插入更早的记录后原有消息相对顺序一致');
    c.check(added.every(item => next.includes(String(item.i))), '回执中的新增消息进入同一线程');
    const pageIds = new Set(added.map(item => String(item.i)));
    c.check(next.filter(id => !known.has(id)).every(id => pageIds.has(id)), '新增 ID 归属本次原生分页');
    c.equal(events().filter(event => event.type === 'history-request' && event.sel === before.selection).length, 1,
      '一次分页触控对应一次原生请求');
    let after;
    if (reading) {
      after = await b.read(`(${visibleRow})(${attr(row(reading.id))})`);
      c.check(after && Math.abs(after.offset - reading.offset) <= 4, '插入更早消息后原可见条目保持在 4 像素内');
    }
    return { added, evidence: { request, done, bytes: packet.bytes, timestamp: packet.timestamp,
      addedIds: [...pageIds], beforeCount: before.ids.length, afterCount: next.length,
      ...(reading && { anchor: { ...reading, afterOffset: after.offset } }) } };
  } finally {
    close();
    b.traceHistory = trace;
  }
}

async function jumpTurn(c, target, control, expected) {
  const { b } = c;
  async function locate() {
    await b.click(control, { settle: false });
    return b.wait(`(()=>{
    const el=document.querySelector(${attr(row(expected) + '.human.turnHighlight')});
    if(!(${identity(target)})||!el||chatMotionFrame||scrollMode!=='freeScroll'
      ||turnNavCursor?.id!==${attr(expected)}||turnNavCursor.sel!==viewSel)return null;
    const hit=(${visibleRow})(${attr(row(expected))});
    if(!hit)return null;
    const desired=Math.max(0,Math.min(list.scrollHeight-list.clientHeight,list.scrollTop+hit.offset-8));
    return Math.abs(list.scrollTop-desired)<=4
      ? {id:el.dataset.i,offset:hit.offset,top:list.scrollTop} : null;
  })()`, '真实轮次控件高亮并定位预期用户消息');
  }
  const position = await locate().catch(async error => {
    if (target.app === 'devin') {
      const state = await b.read(`(()=>{
        const hit=document.querySelector(${attr(row(expected))});
        const button=document.querySelector(${attr(control)});
        return {matchedSelection:Boolean(${identity(target)}),mode:scrollMode,moving:Boolean(chatMotionFrame),
          activeTurn:turnNavCursor?.id??null,scrollTop:list.scrollTop,clientHeight:list.clientHeight,
          scrollHeight:list.scrollHeight,buttonHidden:button?.hidden??null,buttonDisabled:button?.disabled??null,
          targetOffset:hit?Math.round(hit.getBoundingClientRect().top-list.getBoundingClientRect().top):null,
          highlighted:hit?.classList.contains('turnHighlight')??null};
      })()`).catch(readError => ({ readError: readError.message }));
      b.steps.push({ action: 'devin-turn-navigation-failure', thread: target.thread, control, expected, ...state });
    }
    throw error;
  });
  c.equal(position.id, expected, '轮次目标为预期原生用户消息');
  return position;
}

async function signedImage(c, rowId, id) {
  const { b } = c, selector = row(rowId) + ' img' + by('data-chat-image', id);
  const dom = await b.wait(`(async()=>{
    const img=document.querySelector(${attr(selector)});
    if(!img?.complete||!img.naturalWidth||!img.currentSrc.startsWith('blob:'))return null;
    const bytes=await(await fetch(img.currentSrc)).arrayBuffer();
    const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(n=>n.toString(16).padStart(2,'0')).join('');
    return {hash,width:img.naturalWidth,height:img.naturalHeight,bytes:bytes.byteLength};
  })()`, '原生条目中的签名图片解码');
  const route = '/api/chat-image/' + id;
  const origin = await b.read('new URL(currentComputer()?.relay || base).origin');
  const requests = [];
  const close = listen(b, 'Network.requestWillBeSent', ({ requestId, request }) => {
    const url = new URL(request.url);
    if (url.origin !== origin || url.pathname !== route || request.method !== 'GET') return;
    const headers = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key.toLowerCase(), value]));
    requests.push({ requestId, signed: Boolean(headers.authorization && headers['x-ra-proof']) });
  });
  try {
    const response = await b.read(`(async()=>{
      const res=await api(${attr(route)});
      const bytes=await res.arrayBuffer(), digest=await crypto.subtle.digest('SHA-256',bytes);
      return {status:res.status,type:res.headers.get('content-type'),bytes:bytes.byteLength,
        hash:[...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join('')};
    })()`);
    const request = await b.wait(() => requests.find(request => request.signed), '同一图片 ID 的设备签名回读');
    c.check(response.status === 200 && /^image\//.test(response.type) && response.bytes > 0, '签名回读返回真实图片字节');
    c.equal(dom.hash, response.hash, '实际解码的图片与设备签名回读字节一致');
    c.equal(dom.bytes, response.bytes, '图片字节长度一致');
    return { selector, row: rowId, id, dom, response, request };
  } finally { close(); }
}

async function owned(c, app, slot) {
  mobile(c);
  const target = await c.target(app, slot, true);
  await c.ensureCurrent(target);
  if (app === 'codex' && (await c.nativeSelection(target)).window !== 'backend')
    throw new Unavailable('这个用例需要 Codex 后台原生线程');
  return target;
}

function turnSnapshot(target, receipt, marker, extra = '') {
  return `(()=>{
    if(!(${identity(target)})||viewSel!==${attr(receipt.native.selection)})throw Error('当前 UI 已离开本轮原生会话');
    const rows=lastChat.items, at=rows.findIndex(item=>item.k==='human'&&item.i===${attr(receipt.ids[0])});
    if(at<0)throw Error('本轮原生用户消息不在当前会话');
    const next=rows.findIndex((item,i)=>i>at&&item.k==='human');
    if(next>=0)throw Error('本轮之后出现未归属的用户消息');
    const items=rows.slice(at+1), reply=items.findLast(item=>item.k==='assistant'&&item.t?.includes(${attr(marker)}));
    return {busy:lastChat.busy,waiting:lastChat.waiting,run:lastChat.run,perf:lastChat.performance,
      reply:reply&&{id:reply.i,text:reply.t,images:reply.images},${extra}};
  })()`;
}

async function completedReply(c, target, receipt, marker) {
  const expression = turnSnapshot(target, receipt, marker);
  return c.b.wait(`(()=>{const s=${expression};return !s.busy&&s.run?.status==='completed'&&s.reply
    &&{...s.reply,turn:s.run.id};})()`,
    '同轮 Codex 自然完成并返回带标记的正文');
}

function oneSend(c, receipt, start) {
  const sends = c.b.events.slice(start).filter(event => event.type === 'send' && event.sel === receipt.native.selection);
  c.equal(sends.length, 1, '本阶段只派发一次原生消息');
  c.equal(sends[0].requestId, receipt.native.requestId, '本阶段请求 ID 与原生接受回执一致');
  c.equal(sends[0].operationId, receipt.native.operationId, '本阶段操作 ID 与原生接受回执一致');
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGN4YW5PEmIY1TCqYfhqAAC7eF4QkaqmZAAAAABJRU5ErkJggg==', 'base64');

export default [
  { id: 'conversation.cache-search-location', title: '全文搜索、空结果及准确定位原生历史消息', refs: ['F07', 'R07'], mode: 'read', apps: ['devin'], async run(c, app) {
    const { b } = c;
    if (!await b.read("typeof window.AgentRemoteApp?.histSearch==='function'"))
      throw new Unsupported('会话全文搜索需要 Android WebView 的原生历史数据库桥接，正式 Chrome 无此入口');
    const target = await openLong(c, app);
    const sample = await b.read(`(()=>{
      if(!SC.key)return null;
      const top=list.getBoundingClientRect().top;
      for(const el of document.querySelectorAll('#items > .human[data-i]')){
        if(el.getBoundingClientRect().bottom>=top||SC.collapsed.has(el.dataset.i))continue;
        const item=lastChat.items.find(row=>String(row.i)===el.dataset.i);
        const query=item?.t?.slice(0,120).match(/[\\p{L}\\p{N}_-]{8,40}/u)?.[0];
        if(query)return {key:SC.key,id:el.dataset.i,query};
      }
      return null;
    })()`);
    if (!sample) throw new Unavailable('需登记含较早可搜索用户正文的 Devin 长会话');
    const hit = '#scResults button' + by('data-sc-hit', sample.key) + by('data-sc-id', sample.id);
    try {
      await b.menu('cache');
      await b.fill('#scQ', sha256(c.marker + '-no-history-match'));
      await b.wait("document.querySelector('#scResults .hint')?.textContent.trim()===I18N.tr('没有找到。')&&!document.querySelector('#scResults button')",
        '原生全文检索没有命中');
      await b.fill('#scQ', sample.query);
      await b.wait(`document.querySelector(${attr(hit)})?.textContent.toLowerCase().includes(${attr(sample.query.toLowerCase())})`,
        '搜索摘要对应精确的原生消息 ID');
      await b.click(hit, { settle: false });
      const located = await b.wait(`(${identity(target)})&&SC.key===${attr(sample.key)}&&sheetKind!=='cache'
        &&(${visibleRow})(${attr(row(sample.id) + '.flash')})`, '点击结果关闭缓存面板并定位原生消息');
      c.check(located.text.toLowerCase().includes(sample.query.toLowerCase()), '实际视口中的命中消息包含原查询文本');
      return { thread: target.thread, message: sample.id, offset: located.offset };
    } finally { await b.dismiss(); }
  } },
  { id: 'conversation.turn-navigation', title: '手机上下轮按原生顺序定位及十次往返', refs: ['F07', 'R07', 'S04'], mode: 'read', apps: true, async run(c, app) {
    mobile(c);
    const { b } = c, target = await openLong(c, app);
    const visibleTurns = "[...document.querySelectorAll('#items > .human[data-i]')]";
    if (await b.read(`${visibleTurns}.length<3||document.getElementById('turnNavTrack').hidden`))
      throw new Unavailable('上下轮验收需要至少三条已渲染的原生用户消息和可滚动长会话');
    await b.swipe('#list', 'down');
    await b.wait(`(${quiet})&&scrollMode==='freeScroll'`, '真实触控离开底部跟随');
    const turns = await b.read(`(()=>{
      const rows=${visibleTurns}, top=list.getBoundingClientRect().top+6;
      const index=rows.findLastIndex(el=>el.getBoundingClientRect().top<top);
      return {later:rows[index]?.dataset.i,earlier:rows[index-1]?.dataset.i};
    })()`);
    if (!turns.earlier) throw new Unavailable('登记样本在底部手势后没有两个可向上定位的轮次');
    const first = await jumpTurn(c, target, '#previousTurn', turns.later);
    const samples = [];
    for (let index = 0; index < 10; index++) {
      const start = performance.now();
      const previous = await jumpTurn(c, target, '#previousTurn', turns.earlier);
      const next = await jumpTurn(c, target, '#nextTurn', turns.later);
      samples.push({ previous, next, elapsedMs: Math.round(performance.now() - start) });
    }
    await b.click('#toBottom');
    await b.wait('atBottom()&&isFollowingBottom()', '最新按钮恢复底部跟随');
    c.check(await b.read(identity(target)), '连续导航保留当前电脑、应用和原生会话');
    return { thread: target.thread, first, samples };
  } },
  { id: 'conversation.native-page-anchor', title: '连续原生历史分页逐次保留阅读锚点', refs: ['F07', 'R07', 'S04'], mode: 'read', apps: ['codex', 'cursor', 'opencode'], async run(c, app) {
    mobile(c);
    const target = await openLong(c, app), pages = [];
    for (let index = 0; index < 3; index++) {
      const page = await nativePage(c, target, { preserveAnchor: true });
      if (!page) break;
      pages.push(page.evidence);
    }
    if (!pages.length) throw new Unavailable('登记样本没有更早的原生页');
    return { thread: target.thread, pages };
  } },
  { id: 'conversation.live-reading-anchor', title: '同一原生轮次生成时自由阅读旧消息并持续同步', refs: ['F07', 'R07', 'S04'], mode: 'generate', apps: ['codex'], async run(c, app) {
    const target = await owned(c, app, 'live-transitions'), { b } = c;
    const seedMarker = c.marker + '-HISTORY', liveMarker = c.marker + '-LIVE';
    const seedStart = b.events.length;
    const seedText = Array.from({ length: 45 }, (_, index) => `历史阅读样本 ${index + 1}`).join('\n');
    const seed = await c.sendGeneration(target, `不使用工具。忽略下方阅读样本，只回复 ${seedMarker}。\n\n${seedText}`);
    const previous = await completedReply(c, target, seed, seedMarker);
    const liveStart = b.events.length;
    oneSend(c, seed, seedStart);
    const receipt = await c.sendGeneration(target,
      `不使用工具。第一行输出 ${liveMarker}，接着逐行输出第 1 到 300 条编号，每条编号后加“自由阅读与实时生成同步验证”，不要省略。最后另起一行输出 ${liveMarker}-DONE。`,
      { complete: false });
    const snapshot = turnSnapshot(target, receipt, liveMarker);
    const readBusy = async (expression = snapshot) => {
      const state = await b.read(expression);
      if (state.waiting) throw new Unavailable('当前原生轮次正在等待权限或输入');
      if (!state.busy) throw new Unavailable('原生轮次已结束，未取得足够的生成中阅读证据');
      return state;
    };
    const running = await b.wait(async () => {
      const state = await b.read(snapshot);
      if (state.waiting) throw new Unavailable('当前原生轮次正在等待权限或输入');
      if (!state.run?.id || state.run.id === previous.turn) return null;
      if (!state.busy && state.run.status === 'completed') throw new Unavailable('原生轮次已结束，未捕捉到生成状态');
      return state.busy && state.perf?.source === 'codex' && state.perf.runId;
    }, '同一会话的新 Codex 原生轮次进入生成状态');
    let reading;
    for (let index = 0; index < 4 && !reading; index++) {
      await b.swipe('#list', 'down');
      await b.wait(`(${quiet})&&scrollMode==='freeScroll'`, '生成中触控进入自由阅读');
      const state = await readBusy();
      c.equal(state.perf.runId, running, '触控期间保持同一原生轮次');
      reading = await anchor(b, [seed.ids[0], previous.id]);
    }
    c.check(reading, '生成中旧轮次的原生消息实际进入阅读视口');
    const readingSnapshot = turnSnapshot(target, receipt, liveMarker, `
      hint:document.getElementById('toBottom').textContent,free:!isFollowingBottom(),
      rendered:reply&&document.querySelector('#items > .assistant[data-i="'+CSS.escape(reply.i)+'"]')?.textContent,
      position:(${visibleRow})(${attr(row(reading.id))})`);
    const sample = async (minLength, minRendered) => b.wait(async () => {
      const state = await readBusy(readingSnapshot);
      c.equal(state.perf.runId, running, '自由阅读期间保持同一原生轮次');
      if (!state.free || !state.reply || state.reply.text.length <= minLength
          || !state.rendered?.includes(liveMarker) || state.rendered.length <= minRendered) return null;
      c.check(state.position, '新正文更新时既有原生行仍在实际视口');
      return { id: state.reply.id, length: state.reply.text.length, renderedLength: state.rendered.length,
        offset: state.position.offset, hint: state.hint, at: Date.now() };
    }, '自由阅读中同轮原生正文继续更新', c.options.generationTimeout);
    const first = await sample(0, 0), second = await sample(first.length, first.renderedLength);
    c.equal(first.id, second.id, '两次正文更新属于同一原生回复');
    c.check(Math.abs(first.offset - reading.offset) <= 4 && Math.abs(second.offset - reading.offset) <= 4,
      '生成期间旧消息的阅读位置保持在 4 像素内');
    c.check(/有新消息|new message/i.test(second.hint), '自由阅读时最新按钮提示新消息');
    const terminal = await c.waitNativeGeneration(target, receipt, running, second.at, '原生轮次自然结束');
    const final = await completedReply(c, target, receipt, liveMarker + '-DONE');
    c.equal(final.turn, running, '最新完成正文确属阅读时持续更新的原生轮次');
    await b.click('#toBottom');
    await b.wait(`atBottom()&&isFollowingBottom()&&document.querySelector(${attr(row(final.id))})?.textContent.includes(${attr(liveMarker + '-DONE')})`,
      '点击最新后实际显示本轮完成正文');
    oneSend(c, receipt, liveStart);
    return { seed, receipt, running, reading, first, second, terminal, final: final.id };
  } },
  { id: 'conversation.native-page-image', title: '更早原生页首次带回的图片签名解码和预览', refs: ['F07', 'F10', 'R07'], mode: 'read', apps: ['codex', 'cursor', 'opencode'], async run(c, app) {
    mobile(c);
    const target = await openLong(c, app), { b } = c, pages = [];
    const maxPages = c.options.targets?.[app]?.historyImagePages ?? 3;
    if (!Number.isSafeInteger(maxPages) || maxPages < 3) throw new Error('historyImagePages 必须为至少 3 页的整数');
    for (let index = 0; index < maxPages; index++) {
      const page = await nativePage(c, target);
      if (!page) break;
      pages.push(page.evidence);
      const photo = page.added.find(item => item.images?.some(ref => ref.startsWith('chat-image:')));
      if (!photo) continue;
      const id = photo.images.find(ref => ref.startsWith('chat-image:')).slice('chat-image:'.length);
      const image = await signedImage(c, photo.i, id);
      await b.click(image.selector);
      try {
        const preview = await b.wait(`(()=>{
          const img=document.querySelector('#viewer.open .chatImagePreview img');
          const source=document.querySelector(${attr(image.selector)});
          return img?.complete&&img.naturalWidth&&source&&img.currentSrc===source.currentSrc
            &&{width:img.naturalWidth,height:img.naturalHeight};
        })()`, '真实触控预览仍显示同一张旧页图片');
        c.equal(preview.width, image.dom.width, '预览保持旧页图片的原始宽度');
        c.equal(preview.height, image.dom.height, '预览保持旧页图片的原始高度');
      } finally { await b.dismiss(); }
      c.check(await b.read(identity(target)), '关闭旧页图片预览保留本次会话');
      return { thread: target.thread, kind: photo.k, pages, image };
    }
    throw new Unavailable(`前 ${pages.length} 个更早原生页未返回带签名图片的新增消息，需登记含早期图片的 long 会话`);
  } },
  { id: 'conversation.opencode-native-tool-attachment', title: 'OpenCode 原生读图工具附件与最终正文归属分离', refs: ['F07', 'F10', 'F18'], mode: 'generate', apps: ['opencode'], async run(c, app) {
    const target = await owned(c, app, 'native-tool-attachment'), { b } = c;
    const filename = path.join(target.root, 'qa-tool-image.png'), marker = c.marker + '-TOOL-IMAGE';
    await fs.writeFile(filename, png, { flag: 'wx' });
    const receipt = await c.sendGeneration(target,
      `用 OpenCode 原生 read 工具读取这张项目图片 ${filename}。只读，不用其他工具，不修改文件。完成后只回复纯文本 ${marker}。`);
    const native = await b.wait(async () => {
      const messages = await c.isolatedOpenCodeMessages(target);
      const users = messages.filter(message => message.info.role === 'user'
        && message.info.sessionID === target.thread && message.parts.some(part => part.type === 'text' && part.text.includes(marker)));
      const user = users.find(message => message.info.id === receipt.ids[0]);
      if (!user) return null;
      const assistant = messages.filter(message => message.info.role === 'assistant'
        && message.info.sessionID === target.thread && message.info.parentID === user.info.id);
      const final = assistant.findLast(message => message.parts.some(part => part.type === 'text' && part.text?.trim() === marker));
      return final?.info.time?.completed && { assistant, final, userCount: users.length };
    }, '独立原生会话回读取得本轮工具与完成正文');
    c.equal(receipt.native.messageId, receipt.ids[0], '原生接受回执与独立回读使用同一用户消息 ID');
    c.equal(native.userCount, 1, '原生会话仅记录一次本轮用户消息');
    c.check(!native.final.info.error, '同一条 OpenCode 原生回复自然完成');
    const parts = native.assistant.flatMap(message => message.parts);
    const tool = parts.find(part => part.type === 'tool' && part.tool === 'read' && part.state.status === 'completed'
      && part.state.input.filePath === filename);
    const attachment = tool?.state.attachments?.find(file => file.mime === 'image/png' && file.url?.startsWith('data:image/png;base64,'));
    if (!attachment) throw new Unavailable('本轮 OpenCode 原生 read 未提供可验证的 PNG 附件');
    c.equal(sha256(Buffer.from(attachment.url.split(',')[1], 'base64')), sha256(png), '原生 read 实际返回本轮 PNG 字节');
    const projection = tool.id + ':images';
    const refs = await b.wait(`(${identity(target)})&&lastChat.items.find(item=>item.i===${attr(projection)})?.images`,
      '同一原生工具调用的独立附件进入真实会话');
    c.check(refs.length === 1 && refs[0].startsWith('chat-image:'), '工具附件通过单独的签名图片引用投影');
    const image = await signedImage(c, projection, refs[0].slice('chat-image:'.length));
    c.equal(image.dom.hash, sha256(png), '工具附件的真实渲染与项目 PNG 字节一致');
    const reply = native.final.parts.find(part => part.type === 'text' && part.text.trim() === marker);
    const cold = await c.coldRead(target, { id: reply.id, text: reply.text });
    const readback = await signedImage(c, projection, image.id);
    c.equal(readback.dom.hash, image.dom.hash, '刷新后保留同一原生工具附件');
    c.check(await b.read(`document.querySelector(${attr(row(reply.id))})?.textContent.trim()===${attr(marker)}
      &&!document.querySelector(${attr(row(reply.id) + ' img')})`), '最终纯文本回复保持独立且没有工具图片');
    c.assertSingleDispatch(receipt);
    return { receipt, tool: { id: tool.id, call: tool.callID }, reply: reply.id, image, readback, cold };
  } },
  { id: 'conversation.codex-image-only-reference', title: 'Codex 最终仅图片正文及带空格的 Markdown 引用式路径', refs: ['F07', 'F10', 'F18'], mode: 'generate', apps: ['codex'], async run(c, app) {
    const target = await owned(c, app, 'generated-images'), { b } = c;
    const name = 'qa final reference.png', ref = './' + name, marker = c.marker + '-IMAGE-ONLY';
    const body = `![${marker}][qa-photo]\n\n[qa-photo]: <${ref}>`;
    await fs.writeFile(path.join(target.root, name), png, { flag: 'wx' });
    const receipt = await c.sendGeneration(target,
      `不要使用工具或修改文件。只逐字输出下方两行 Markdown 和中间的空行，保留引用式语法和路径里的空格。\n\n${body}`);
    const reply = await completedReply(c, target, receipt, marker);
    if (reply.text.trim() !== body) throw new Unavailable('原生回复没有提供指定的独立引用式图片正文');
    c.check(reply.images?.length === 1 && reply.images[0].startsWith('chat-image:'), '仅图片回复关联一个签名原图引用');
    const id = reply.images[0].slice('chat-image:'.length), selector = row(reply.id);
    const verify = async () => {
      const image = await signedImage(c, reply.id, id);
      c.equal(image.dom.hash, sha256(png), '实际图片字节与本轮引用式路径的源文件相同');
      c.check(await b.read(`(()=>{
        const row=document.querySelector(${attr(selector)}),img=row?.querySelector('p img[data-chat-image]');
        if(img?.alt!==${attr(marker)}||img.dataset.chatImage!==${attr(id)}||row.querySelectorAll('img').length!==1)return false;
        return [...img.closest('p').childNodes].every(node=>node.nodeType!==3||!node.textContent.trim());
      })()`), '实际正文段落仅含同一张图片及其路径控件');
      return image;
    };
    const warm = await verify();
    const cold = await c.coldRead(target, reply);
    const readback = await verify();
    c.assertSingleDispatch(receipt);
    return { receipt, reply: reply.id, warm, cold, readback };
  } },
  { id: 'conversation.codex-live-task-sheet', title: 'Codex 同轮原生计划在任务面板中实时推进', refs: ['F07', 'F18'], mode: 'generate', apps: ['codex'], async run(c, app) {
    const target = await owned(c, app, 'native-tasks'), { b } = c;
    const marker = c.marker + '-TASK-PROGRESS', labels = ['开始 ', '验证 '].map(label => label + marker);
    const receipt = await c.sendGeneration(target,
      `使用原生 update_plan 两次，保持步骤文字完全一致。第一次步骤为“${labels[0]}” in_progress 和“${labels[1]}” pending。接着用一个 shell 命令 sleep 8 做只读计时验证，不改文件。然后第二次把两个步骤都标记 completed，最后只回复 ${marker}。`,
      { complete: false });
    const snapshot = turnSnapshot(target, receipt, marker, "task:items.find(it=>it.k==='tasks'&&it.i===lastChat.performance?.runId+':tasks')");
    const waitProgress = (done, pane) => b.wait(`(()=>{
      const state=${snapshot},task=state.task,root=document.querySelector(${attr(pane)});
      if(!task||!root||task.done!==${done}||task.total!==2||!root.checkVisibility())return null;
      return {task,run:state.perf.runId,busy:state.busy,text:root.textContent.trim(),
        items:[...root.querySelectorAll('.tlist li')].map(li=>({t:li.querySelector('.tt').textContent,status:li.className})),
        bar:root.querySelector('.tprog i')?.style.width};
    })()`, '实际任务界面显示指定原生轮次的进度', c.options.generationTimeout);
    await b.wait(`(()=>{const s=${snapshot};return s.busy&&s.task?.done===0&&s.task.total===2&&!document.getElementById('taskChip').hidden;})()`,
      '生成中出现本轮原生任务入口', c.options.generationTimeout);
    await b.click('#taskChip', { settle: false });
    try {
      const first = await waitProgress(0, '#sheet.open');
      c.check(first.busy, '任务面板在原生运行中打开');
      c.equal(JSON.stringify(first.task.items), JSON.stringify(labels.map((t, index) => ({ t, status: index ? 'pending' : 'in_progress' }))),
        '初始原生任务文本和状态与本轮步骤一致');
      c.equal(JSON.stringify(first.items), JSON.stringify(first.task.items), '面板显示两个精确的原生任务项');
      c.equal(first.bar, '0%', '初始进度条为 0%');
      const final = await waitProgress(2, '#sheet.open');
      c.equal(final.run, first.run, '面板实时更新仍属于同一原生计划轮次');
      c.equal(final.task.i, first.task.i, '任务清单 ID 在更新时保持一致');
      c.equal(JSON.stringify(final.items), JSON.stringify(labels.map(t => ({ t, status: 'done' }))), '面板实时渲染两步完成');
      c.equal(final.bar, '100%', '任务进度达到 100%');
      await c.waitNativeGeneration(target, receipt, first.run, Date.now(), '原生计划轮次自然完成');
      const reply = await completedReply(c, target, receipt, marker);
      c.equal(reply.turn, first.run, '完成正文和任务进度来自同一原生轮次');
      c.check(!await b.has('#taskChip'), '自然完成后任务入口从顶栏收起');
      c.assertSingleDispatch(receipt);
      return { receipt, first, final, reply: reply.id };
    } finally { await b.dismiss(); }
  } },
  { id: 'conversation.rich-literal-wire', title: '原生富文本转义、引用层级与正文标签边界', refs: ['F07', 'F18'], mode: 'generate', apps: ['codex', 'cursor', 'opencode'], async run(c, app) {
    const target = await owned(c, app, 'rich-rendering'), { b } = c;
    const marker = c.marker + '-RICH-LITERAL', literal = '<span data-qa-literal=inert>literal & text</span>';
    const escaped = '&lt;span data-qa-literal=inert&gt;literal &amp; text&lt;/span&gt;';
    const code = `const sample = '${literal}';`;
    const body = [marker, '', '> Outer quotation', '>', '> > Nested quotation', '', `Literal: ${escaped}`, '',
      '~~~html', code, '~~~'].join('\n');
    const receipt = await c.sendGeneration(target, `不要使用工具。只逐字回复下面的 Markdown，保留实体转义、引用前缀和代码围栏。\n\n${body}`);
    const expression = turnSnapshot(target, receipt, marker);
    const reply = await b.wait(`(()=>{const s=${expression};return !s.busy&&s.reply;})()`, '原生同轮返回带转义文本的正文');
    if (!reply.text.includes(escaped) || !reply.text.includes('> > Nested quotation') || !reply.text.includes(code))
      throw new Unavailable('原生模型没有按原样提供转义实体、嵌套引用及代码样本');
    const checkRich = async () => {
      const layout = await b.wait(`(()=>{
        const root=document.querySelector(${attr(row(reply.id))});
        return root&&{inner:root.querySelector('blockquote blockquote')?.textContent.trim(),
          nested:root.querySelector('blockquote > p')?.textContent.trim(),
          paragraph:[...root.querySelectorAll('p')].some(p=>p.textContent.trim()===${attr('Literal: ' + literal)}),
          code:root.querySelector('pre')?.textContent.trim(),active:root.querySelectorAll('[data-qa-literal]').length};
      })()`, '读取原生富文本对应的实际 DOM 结构');
      c.equal(layout.inner, 'Nested quotation', '嵌套引用进入内层引用节点');
      c.equal(layout.nested, 'Outer quotation', '外层引用保留在自己的段落');
      c.check(layout.paragraph, '转义实体逐字呈现一次，保留尖括号和 & 字符');
      c.equal(layout.code, code, '代码围栏所含标记保持纯文本');
      c.equal(layout.active, 0, '转义及代码中的标记没有实例化为元素');
      return { layout, health: await c.assertRenderedHealth({ rowId: reply.id, expectedText: reply.text }) };
    };
    const warm = await checkRich();
    const cold = await c.coldRead(target, reply);
    const readback = await checkRich();
    c.assertSingleDispatch(receipt);
    return { receipt, reply: reply.id, warm, cold, readback };
  } },
  { id: 'conversation.opencode-page-three-tools', title: 'OpenCode 原生分页后三个惰性工具详情并存', refs: ['F07', 'F18', 'R08', 'S08'], mode: 'read', apps: ['opencode'], async run(c, app) {
    mobile(c);
    const { b } = c, target = await openLong(c, app);
    const shown = await b.read('executionRecordsShown()'), opened = [];
    const switchRecords = async () => { await b.menu('executionToggle'); await b.dismiss(); };
    const selection = await b.read('viewSel');
    const sent = [], received = [];
    const closeSend = frames(b, 'Sent', (message, socket, timestamp) => {
      if (message.t === 'toolDetails' && message.sel === selection)
        sent.push({ id: message.i, open: message.open, socket, timestamp });
    });
    const closeReceive = frames(b, 'Received', (message, socket, timestamp, bytes) => {
      if (message.t !== 'chat' || message.cached === true || message.sel !== selection || message.chat?.thread !== target.thread) return;
      received.push({ socket, timestamp, bytes, ids: message.chat.items.filter(item => item.k === 'tool' && item.details).map(item => item.i) });
    });
    try {
      if (!shown) await switchRecords();
      const page = await nativePage(c, target);
      if (!page) throw new Unavailable('登记的 OpenCode 长会话需要至少一个更早原生页');
      const tools = await b.read(`lastChat.items.filter(item=>item.k==='tool'&&item.lazy&&!item.details&&['read','command','edit'].includes(item.kind)
        &&document.querySelector('#items > .toolrow[data-i="'+CSS.escape(item.i)+'"] [data-ttoggle] .chev')).map(item=>item.i)`);
      if (tools.length < 3) throw new Unavailable('分页后需有三个可展开的真实原生工具条目');
      const selected = tools.slice(0, 3), proof = [];
      for (const id of selected) {
        const start = sent.length, toggle = row(id) + ' [data-ttoggle] .chev';
        await b.click(toggle, { settle: false });
        opened.push(id);
        const request = await b.wait(() => sent.slice(start).find(event => event.id === id && event.open), '实际工具展开请求');
        const response = await b.wait(() => received.find(event => event.socket === request.socket
          && event.timestamp >= request.timestamp && event.ids.includes(id)), '同窗口原生回包包含该工具的详情');
        await b.wait(`(${identity(target)})&&!!document.querySelector(${attr(row(id) + '.open')})
          &&[...document.querySelectorAll(${attr(row(id) + ' .tcmd, ' + row(id) + ' .tdiff')})].some(el=>el.checkVisibility()&&el.textContent.trim())`,
        '同一工具的实际正文展开');
        c.equal(sent.slice(start).filter(event => event.open && event.id === id).length, 1, '单次触控只请求自己的工具详情');
        proof.push({ request, response });
      }
      c.check(await b.read(`(${identity(target)})&&${JSON.stringify(selected)}.every(id=>
        document.querySelector('#items > .toolrow.open[data-i="'+CSS.escape(id)+'"]'))`), '三个原生工具同时展开并留在同一会话');
      return { thread: target.thread, page: page.evidence, tools: proof };
    } finally {
      try {
        for (const id of opened.reverse()) {
          const toggle = row(id) + '.open [data-ttoggle] .chev';
          if (!await b.has(toggle)) continue;
          const start = sent.length;
          await b.click(toggle, { settle: false });
          const request = await b.wait(() => sent.slice(start).find(event => event.id === id && !event.open), '只收起本轮展开的工具');
          await b.wait(() => received.find(event => event.socket === request.socket
            && event.timestamp >= request.timestamp && !event.ids.includes(id)), '原生回包撤下该工具的详情');
          await b.wait(`(${identity(target)})&&document.querySelector(${attr(row(id))})?.classList.contains('open')===false
            &&lastChat.items.some(item=>item.i===${attr(id)}&&item.details===false)`, '本轮工具已收起并回到惰性详情状态');
        }
      } finally {
        closeReceive();
        closeSend();
        if (!shown && await b.read('executionRecordsShown()')) await switchRecords();
      }
    }
  } },
];
