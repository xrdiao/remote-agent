import { randomUUID } from 'node:crypto';
import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';
import { assertOverviewPaint, makeOverviewObserver } from '../overview-state-checks.mjs';

const tab = level => `#ovTabs ${by('data-v', level)}`;
const filter = level => `#ovFilters ${by('data-v', level)}`;
const search = '#ovFilters [data-ov-search]';

async function cardSend(c, target, prompt, card) {
  const { b } = c;
  if (c.options.targets?.[target.app]?.model) { await c.open(target); await c.selectSendModel(target); }
  await c.expand(target);
  const offset = b.events.length;
  const selection = await b.read('viewSel');
  c.check(selection.split('|').at(-1) === target.thread, '卡片发送前绑定本轮原生会话');
  await c.draft(prompt, card + ' [data-ov-input]');
  await b.click(card + ' [data-ov="send"]');
  const command = await b.wait(() => b.events.slice(offset).find(event => event.type === 'send'
    && event.sel === selection && event.operationId), '指定卡片的真实发送操作');
  const ack = await b.wait(() => b.events.slice(offset).find(event => event.type === 'native-send-ack'
    && event.requestId === command.requestId && event.sel === selection && event.messageId && !event.queueId
    && (!event.operationId || event.operationId === command.operationId)),
  '同一卡片和请求的真实原生接受', b.timeout, () => {
    const failure = b.events.slice(offset).find(event => event.type === 'native-send-failed'
      && event.requestId === command.requestId && event.sel === selection && !event.unknown);
    return failure && new Error(failure.message || '卡片原生发送明确失败');
  });
  return { ids: [ack.messageId], native: { selection, requestId: command.requestId, operationId: command.operationId, messageId: ack.messageId } };
}

function nativeOutcomeUnknown(c, target, requestId, error) {
  const entry = { app: target.app, thread: target.thread, root: target.root, requestId,
    error: '原生发送原 ID 待核对，保留本轮会话和项目' };
  c.b.steps.push({ action: 'overview-native-submit-unverified', ...entry });
  c.cleanup.errors.push(entry);
  c.owned.splice(c.owned.indexOf(target), 1);
  return Object.assign(new Unavailable(entry.error), { cause: error, prerequisite: 'native-send-unknown' });
}

async function nativeSourceSend(c, target, prompt) {
  if (target.app === 'opencode') {
    const { OpenCodeClient, createMessageID } = await import('../../../server/drivers/opencode/client.mjs');
    const url = c.options.registryConfig.relay.env.OPENCODE_URL;
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url || '')) throw new Unavailable('需要已登记的本机 OpenCode 原生接口');
    const open = new OpenCodeClient(url), endpoint = '/session/' + encodeURIComponent(target.thread);
    const request = { directory: target.root, signal: AbortSignal.timeout(c.options.timeout) };
    const session = await open.request(endpoint, request);
    c.check(session.id === target.thread && session.directory === target.root, '本机原生接口回读本轮目标，目录和会话均相符');
    const model = c.options.targets?.opencode?.nativeModel;
    if (model) {
      const { providers } = await open.request('/config/providers', request);
      const configured = providers.find(row => row.id === model.providerID)?.models?.[model.modelID];
      if (!configured || configured.id !== model.modelID)
        throw new Unavailable('OpenCode 原生模型目录没有本轮专用 providerID/modelID');
    }
    const messageId = createMessageID(), posted = await open.request(endpoint + '/prompt_async', { directory: target.root,
      signal: AbortSignal.timeout(c.options.timeout), method: 'POST', response: true,
      body: { messageID: messageId, ...(model && { model }), parts: [{ type: 'text', text: prompt }] } }).catch(error => {
      if (error.status >= 400 && error.status < 500) throw error;
      throw nativeOutcomeUnknown(c, target, messageId, error);
    });
    c.equal(posted.status, 204, 'OpenCode 本机原生派发返回实际 HTTP 204');
    const receipt = await c.b.wait(async () => {
      const all = await c.isolatedOpenCodeMessages(target);
      return all.find(row => row.info?.id === messageId && row.info.role === 'user' && row.info.sessionID === target.thread
        && row.parts.some(part => part.type === 'text' && part.text === prompt))?.info;
    }, '本机原生消息持久回读').catch(error => { throw nativeOutcomeUnknown(c, target, messageId, error); });
    return { ids: [messageId], native: { messageId, acceptedAt: receipt.time.created, source: 'opencode-native-http',
      status: posted.status, ...(model && { expectedModel: model }) } };
  }

  const windowId = c.options.targets?.overview?.desktopWindows?.[target.app];
  if (!windowId) throw new Unavailable('需要 --targets 登记本轮可用的独立原生桌面窗口 overview.desktopWindows');
  const { Cdp } = await import('../../../server/cdp.mjs');
  const { listWindows } = await import('../../../server/windows.mjs');
  const { codexWindows } = await import('../../../server/drivers/codex/window/index.mjs');
  const { CODEX_CDP_URL } = await import('../../../server/config.mjs');
  const { PAGE_SRC } = await import('../../../server/page/build.mjs');
  const windows = target.app === 'codex'
    ? (await codexWindows(c.options.registryConfig.relay.env.CODEX_CDP_URL || CODEX_CDP_URL, false, windowId)).map(row => ({ id: row.pageId, ws: row.chatWs }))
    : await listWindows(null, target.app);
  const window = windows.find(row => row.id === windowId && row.ws);
  if (!window) throw new Unavailable('登记的独立桌面窗口没有可读原生对话面板');
  const desktop = new Cdp(window.ws), app = attr(target.app), id = attr(target.thread), requestId = randomUUID();
  const call = (body) => desktop.evaluate(`(async()=>{const h=${PAGE_SRC}; ${body}})()`, { timeout: c.options.timeout });
  const selected = `h.activeThread()===${id}`;
  try {
    await desktop.connect();
    const initial = await call(`
      if (!(${selected})) return null;
      const owner=await h.nativeSessionInfo(${app},${id},'context');
      const state=h.agentStates(${app}).find(row=>row.thread===${id});
      return (${selected})&&owner?.cwd===${attr(target.root)}&&!owner.host&&!state?.busy&&!state?.waiting
        &&!h.composerDraft()?{cwd:owner.cwd}:null;
    `);
    if (!initial) throw new Unavailable('桌面未独立选中本轮创建的空闲 QA 会话，保持原选择与草稿');
    const ok = await call(`
      if (!(${selected})||h.composerDraft()) return false;
      if (${app}==='cursor') return h.nativeSessionAction(${app},${id},'send',{text:${attr(prompt)},requestId:${attr(requestId)},when:'idle',requireActive:true});
      if (!h.setComposerDraft(${attr(prompt)},${target.app === 'codex' ? id : 'undefined'})||!(${selected})) return false;
      return ${app}==='codex'?h.submitCodexMessage('',true,${attr(requestId)},${id}):true;
    `).catch(error => { throw nativeOutcomeUnknown(c, target, requestId, error); });
    if (ok === false) throw new Error('精确桌面目标的原生发送没有确认提交');
    if (target.app === 'devin') {
      await c.b.wait(() => call(`return (${selected})&&h.hasComposer()&&h.composerDraft()===${attr(prompt)};`), 'Devin 桌面原生输入回读');
      const submitted = await call(`
        if (!(${selected})||h.composerDraft()!==${attr(prompt)}) return false;
        return h.nativeSessionAction(${app},${id},'submitPrompt',{});
      `).catch(error => { throw nativeOutcomeUnknown(c, target, requestId, error); });
      if (submitted === false) throw new Error('精确桌面会话或原生草稿已变化，未提交');
    }
    const native = await c.b.wait(() => call(`
      if (!(${selected})) return null;
      const message=(await h.extract())?.items?.find(o=>o.k==='human'&&o.t?.trim()===${attr(prompt.trim())});
      return message && { id: message.i, ids: message.nativeIds || [] };
    `), '精确桌面渲染器出现实际原生用户消息').catch(error => { throw nativeOutcomeUnknown(c, target, requestId, error); });
    c.check(native.id, '独立桌面原生消息有精确标识');
    return { ids: [native.id, ...native.ids], native: { window: window.id, requestId, messageId: native.id, source: 'desktop-native-renderer' } };
  } finally { desktop.close(); }
}

async function reconnectWithOldSnapshot(c, target, observer, before) {
  const { b } = c, route = new URL('/api/overview', c.options.appUrl).href;
  const previous = b.cdp.handlers.get('Fetch.requestPaused');
  let held, fault;
  b.cdp.on('Fetch.requestPaused', event => {
    if (event.request.url !== route || held) return b.cdp.send('Fetch.continueResponse', { requestId: event.requestId });
    return (async () => {
      try {
        const body = await b.cdp.send('Fetch.getResponseBody', { requestId: event.requestId });
        const data = JSON.parse(body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body);
        const original = data.id === target.comp && data.sessions.find(row => row.app === target.app && row.threadId === target.thread);
        if (original?.run?.id === before.native.run?.id && data.now > before.directoryAt) {
          held = { requestId: event.requestId, directoryAt: data.now, runId: original.run.id, status: original.run.status };
          return;
        }
        await b.cdp.send('Fetch.continueResponse', { requestId: event.requestId });
      } catch (error) { fault = error; }
    })();
  });
  try {
    await b.cdp.send('Fetch.enable', { patterns: [{ urlPattern: route, requestStage: 'Response' }] });
    const old = await b.wait(() => held, '留住指定会话的真实总览响应', b.timeout, () => fault);
    await b.read(`(()=>{
      const active=linkForComputerKey(currentComputer()?.key);
      if (active?.expectedId!==${attr(target.comp)}||active.socket?.readyState!==1) throw Error('签名连接已经变化');
      globalThis.qaOverviewOldSocket=active.socket;
      active.socket.close(4000,'RA QA reconnect');
      return true;
    })()`);
    await b.wait(`(()=>{
      const active=linkForComputerKey(currentComputer()?.key);
      return active?.expectedId===${attr(target.comp)}&&active.authed&&active.socket?.readyState===1&&active.socket!==globalThis.qaOverviewOldSocket;
    })()`, '原配对电脑建立真实新连接', 5500);
    await b.cdp.send('Fetch.continueResponse', { requestId: old.requestId });
    const applied = await b.wait(async () => {
      const value = await observer.read();
      if (value.directoryAt === old.directoryAt) throw Error('上一签名连接的迟到响应覆盖了当前目录');
      return value.directoryAt > old.directoryAt && value.native?.run?.id === old.runId && value;
    }, '刷新后仅接收新连接的同一原生轮次');
    c.check(applied.native.lastActivityAt >= before.native.lastActivityAt && applied.common, '恢复保留真实活动及精确会话归属');
    return { ignored: old, appliedAt: applied.directoryAt };
  } finally {
    await b.cdp.send('Fetch.disable');
    if (previous) b.cdp.on('Fetch.requestPaused', previous);
    else b.cdp.handlers.delete('Fetch.requestPaused');
    await b.read('delete globalThis.qaOverviewOldSocket');
  }
}

async function verifyOverviewScopes(c, target, card, observer) {
  const { b } = c;
  await b.click(tab('sessions'));
  await c.revealCard(target, 'sessions');
  const all = await observer.read();
  c.check(all.card?.state === 'idle' && all.common && !all.unread && !all.opened, '会话入口未改变原已读空闲状态');
  const title = await b.read(`ovRecs().find(r=>r.key===${attr(target.key)})?.title`);
  await b.fill(search, title);
  c.check(await b.read(`ovS.query===${attr(title)}&&!!document.querySelector(${attr(card)})`), '总览真实搜索仍命中精确会话');
  await b.fill(search, '');
  const favorite = async expected => {
    if (!await b.has(card)) await c.revealCard(target, ovLevelForFavorite(expected));
    await b.hold(card + ' .ov-title');
    await b.click('#sheet [data-agent-action="favorite"]');
    await b.wait(`ovRecs().find(r=>r.key===${attr(target.key)})?.favorite===${expected}`, '同一自有会话真实收藏回执');
  };
  const ovLevelForFavorite = expected => expected ? 'sessions' : 'favorites';
  await favorite(true);
  try {
    await b.click(filter('favorites'));
    const shown = await observer.observe('favorites/read-idle', native => native?.favorite,
      state => state.level === 'favorites' && state.card?.state === 'idle' && state.common && !state.unread);
    c.equal(shown.native.run.id, all.native.run.id, '收藏使用原会话和原自然收尾轮次');
  } finally { await favorite(false); }
  await b.click(filter('all'));
  await c.reveal(target);
  const beforeRefresh = await observer.read();
  await b.cdp.send('Page.reload', { ignoreCache: false });
  await b.wait(`typeof authed!=='undefined'&&authed&&ws?.readyState===1&&currentComputer()?.id===${attr(target.comp)}`, '重载仍由原签名设备连接');
  await c.reveal(target);
  const afterRefresh = await observer.observe('refresh/read-idle', native => native?.known && native.run?.id === beforeRefresh.native.run.id,
    state => state.scope === target.project && state.common && state.card?.state === 'idle' && !state.unread && !state.native.favorite);
  c.check(afterRefresh.directoryAt > beforeRefresh.directoryAt, '重载只以新的真实目录确认已读状态');
  return { searchTitle: title, old: beforeRefresh.directoryAt, fresh: afterRefresh.directoryAt };
}

async function returnToOverview(c, target) {
  const { b } = c;
  await b.dismiss();
  if (await b.read("document.body.classList.contains('conv')")) {
    await b.click('#ovBack', { settle: false });
  }
  await b.wait(`(()=>{
    const board=document.getElementById('ovBoard');
    return !document.body.classList.contains('conv')&&board?.getClientRects().length
      &&authed&&ws?.readyState===1&&currentComputer()?.id===${attr(target.comp)};
  })()`, '同一签名设备的 Overview 已可见');
}

export async function liveTransitions(c, app, entry = 'composer') {
  const { b } = c, compareApp = entry === 'recovery' && c.options.targets?.overview?.comparisonApp;
  if (compareApp && (!['codex', 'cursor', 'devin', 'opencode'].includes(compareApp) || compareApp === app))
    throw new Unavailable('overview.comparisonApp 需要与启动入口不同且已就绪的真实应用');
  const control = compareApp ? await c.target(compareApp, 'overview-cross-agent-control', true) : null;
  const target = await c.target(app, 'live-transitions', true);
  const card = await c.reveal(target), observer = makeOverviewObserver(c, target, card);
  const other = control && makeOverviewObserver(c, control);
  const controlState = value => ({ known: value.native?.known, busy: value.native?.busy, run: value.native?.run?.id,
    waiting: value.native?.waiting, activity: value.native?.lastActivityAt, common: value.common, bucket: value.bucket, unread: value.unread });
  const controlBefore = other && await other.read();
  if (other && !(controlBefore.native?.known && !controlBefore.native.busy && !controlBefore.native.waiting && !controlBefore.native.run))
    throw new Unavailable('另一软件没有本轮状态已知的独立空闲对照线程');
  const verifyOther = async phase => {
    if (!other) return;
    const actual = await other.read();
    c.equal(JSON.stringify(controlState(actual)), JSON.stringify(controlState(controlBefore)), `${phase} 未改变另一软件的线程活动或分组`);
    return controlState(actual);
  };
  const observe = (stage, nativeMatches, cardMatches, timeout) => observer.observe(stage, (native, state) => {
    if (native?.waiting) throw new Unavailable(`原生会话等待外部确认，完成路径无法继续 ${stage}`);
    return nativeMatches(native) && !state.conversation && state.scope === target.project;
  }, cardMatches, timeout);
  const painted = state => state.card?.visible && state.card.chromeSurface;
  const idle = state => state.card?.state === 'idle' && !!state.card.badge && !state.unread && state.runningCount === 0;
  let initial;
  try {
    initial = await observe('idle/infrequent', native => native?.known && !native.busy && !native.run,
      state => idle(state) && state.common === false && state.bucket === 'inactive' && state.card.group === 'inactive');
  } catch (error) {
    const state = await observer.read();
    if (state.native?.known === false && !state.native.busy && !state.native.waiting && !state.native.run)
      throw new Unavailable(`${app} 未得到状态已知的不常用原生基线`);
    throw error;
  }
  assertOverviewPaint(c, initial, 'idle');
  const marker = c.marker + '-OVERVIEW-' + entry;
  const prompt = app === 'devin'
    ? `Count from 1 to 180 on separate lines and finish with ${marker}. Do not use tools or write files.`
    : `Run exactly one local terminal command: sleep 15. Wait for it to exit successfully, then reply only ${marker}. Do not change files.`;
  let receipt;
  if (entry === 'card') {
    receipt = await cardSend(c, target, prompt, card);
    await b.wait(`!pendingSends.has(${attr(receipt.native.requestId)})`, '卡片处理同一发送回执');
    if (await b.read(`ovS.open===${attr(target.key)}`)) {
      await b.click(card + ' .ov-close', { settle: false });
      await b.wait(`ovS.open!==${attr(target.key)}`, '同一实际卡片关闭扩展输入');
    }
  } else if (entry === 'desktop' || entry === 'native-api') {
    const first = b.events.length;
    c.check(!initial.opened && !initial.conversation, '独立原生触发前目标卡片和对话保持关闭');
    receipt = await nativeSourceSend(c, target, prompt);
    c.check(!b.events.slice(first).some(event => event.type === 'send' && event.sel?.endsWith('|' + target.thread)),
      '该消息从独立原生入口接受');
  } else {
    await c.open(target);
    receipt = await c.sendGeneration(target, prompt, { complete: false });
    await returnToOverview(c, target);
  }
  const running = await observe('running', native => native?.busy,
    state => painted(state) && state.card.state === 'run' && !!state.card.badge && state.runningCount === 1 && !state.unread
      && state.common === true && state.bucket === 'run');
  assertOverviewPaint(c, running, 'run');
  c.check(running.card.background !== initial.card.background && running.card.border !== initial.card.border,
    '运行卡片的底色和边框均区别于空闲卡片');
  c.check(running.native.lastActivityAt > 0 && running.native.lastActivityAt <= running.directoryAt,
    '近期活动取自同一中继时钟及该会话的原生证据');
  await b.click('#ovSummary [data-ov="status"][data-v="run"]');
  const filtered = await observer.read();
  c.check(filtered.filter === 'run' && filtered.runningCount === 1 && filtered.card?.state === 'run',
    '运行筛选保留精确目标及同作用域计数');
  await b.click('#ovSummary [data-ov="status"][data-v="total"]');
  const runId = running.native.run?.id;
  if (!runId || running.native.run.status !== 'running') {
    // The real running card and count are in the evidence even when the directory has no run identity.
    await c.open(target);
    await c.finishGeneration(target, '结束目录没有轮次标识的原生生成');
    if (receipt.native.selection) c.assertSingleDispatch(receipt);
    throw Object.assign(new Error(`${app} 专用会话已实际运行，概览目录没有原生运行轮次标识，未读完成无法关联`), { kind: 'product' });
  }
  if (target.app === 'codex' && ['card', 'desktop'].includes(entry))
    receipt.nativeStandard = await c.verifyCodexTurnTier(target, runId);
  await verifyOther('目标正在运行');
  const reconnect = entry === 'recovery' ? await reconnectWithOldSnapshot(c, target, observer, running) : null;
  const isCompleted = native => native?.known && !native.busy && native.run?.id === runId && native.run.status === 'completed';
  const completed = await observe('completed/unread', isCompleted,
    state => painted(state) && state.card.state === 'done' && !!state.card.badge && state.runningCount === 0 && state.unread?.runId === runId
      && state.common && state.bucket === 'done', c.options.generationTimeout);
  assertOverviewPaint(c, completed, 'done');
  if (receipt.native.expectedModel) {
    const model = receipt.native.expectedModel;
    const reply = await b.wait(async () => (await c.isolatedOpenCodeMessages(target)).find(row => row.info?.role === 'assistant'
      && row.info.sessionID === target.thread && row.info.parentID === receipt.native.messageId
      && row.info.time?.completed === completed.native.run.completedAt),
    'OpenCode 原生回复确认同一完成轮次与专用模型');
    c.equal(reply.info.providerID, model.providerID, '原生回复使用登记 provider');
    c.equal(reply.info.modelID, model.modelID, '原生回复使用登记 model');
    receipt.native.replyId = reply.info.id;
    const part = reply.parts.find(row => row.type === 'text' && !row.synthetic && row.text?.includes(marker));
    c.check(!!part?.id, '同一 OpenCode 原生完成回复包含本轮正文标记');
    receipt.native.replyPartId = part.id;
    b.steps.push({ action: 'overview-opencode-native-reply', thread: target.thread, messageId: receipt.native.messageId,
      replyId: reply.info.id, partId: part.id });
  }
  c.check(completed.native.run.completedAt >= running.native.run.startedAt, '轮次起止时间来自同一原生运行');
  c.check(running.card.badge !== initial.card.badge && completed.card.badge !== running.card.badge, '卡片实际切换三种状态文案');

  await b.click(tab('sessions'));
  await c.revealCard(target, 'sessions');
  if (control) {
    await c.revealCard(control, 'sessions');
    const otherCard = await other.read();
    c.check(otherCard.card?.visible && otherCard.card.state === 'idle' && otherCard.card.group === 'inactive'
      && (await observer.read()).card?.state === 'done', '同一签名页面同时显示一个软件完成、另一软件不常用空闲');
  }
  const order = await b.read(`(()=>{
    const tile=document.querySelector(${attr(card)}), rows=[...tile.parentElement.children];
    const index=rows.indexOf(tile), pending=rows.filter(el=>el.matches('.ov-st-run,.ov-st-wait,.ov-st-idle,.ov-inactive'));
    return {index,after:pending.filter(el=>rows.indexOf(el)>index).length,total:pending.length,
      section:rows.slice(0,index).findLast(el=>el.classList.contains('ov-div'))?.textContent,
      expectedSection:ovT('已完成')};
  })()`);
  c.check(order.section?.startsWith(order.expectedSection + ' · '), '未读会话位于实际已完成分组');
  c.check(order.total > 0 && order.after === order.total, '已完成未读卡片排在待确认、正在运行和空闲分组之前');
  b.steps.push({ action: 'overview-completed-order', ...order });

  // Opening this exact card consumes its unread state.
  await b.click(`${card} [data-ov="full"]`);
  const nativeReply = await b.wait(`(()=>{
    if(!windowReady||selectedConversation.navigation||chatStale||lastChat?.thread!==${attr(target.thread)}||lastChat.busy)return null;
    const items=lastChat.items, ids=new Set(${JSON.stringify(receipt.ids)});
    const human=items.filter(item=>item.k==='human'&&(ids.has(item.i)||item.nativeIds?.some(id=>ids.has(id))));
    if(human.length!==1||!human[0].t?.includes(${attr(marker)}))return null;
    const replyPart=${JSON.stringify(receipt.native.replyPartId || '')};
    return items.slice(items.indexOf(human[0])+1).find(item=>item.k==='assistant'&&(!replyPart||item.i===replyPart)
      &&item.t?.includes(${attr(marker)}))?.i;
  })()`, '打开未读卡片回读同一原生轮的完成回复');
  await returnToOverview(c, target);
  await c.reveal(target);
  const read = await observe('read/idle/common', isCompleted, state => idle(state) && state.common === true && state.bucket === 'idle' && state.card.group === 'idle');
  c.check(read.native.lastActivityAt >= running.native.lastActivityAt && !read.native.favorite,
    '自然完成和阅读后仍按实际活动保持常用，无需收藏');
  const toggle = '#ovBoard ' + by('data-ov', 'group') + by('data-id', target.project + '|idle');
  await b.click(toggle);
  await b.wait(`document.querySelector(${attr(toggle)})?.getAttribute('aria-expanded')==='false'&&!document.querySelector(${attr(card)})`,
    '常用空闲组真实折叠并隐藏目标卡片');
  await b.click(toggle);
  await b.wait(`document.querySelector(${attr(toggle)})?.getAttribute('aria-expanded')==='true'&&!!document.querySelector(${attr(card)})`,
    '常用空闲组重新展开显示原会话');
  if (receipt.native.selection) c.assertSingleDispatch(receipt);
  const surfaces = entry === 'recovery' ? await verifyOverviewScopes(c, target, card, observer) : null;
  const neighbor = control && { app: control.app, thread: control.thread, after: await verifyOther('完成与恢复后') };
  return { entry, thread: target.thread, receipt, runId, nativeReply, order, reconnect, surfaces, neighbor, snapshots: observer.snapshots };
}

async function raSnapshot(c, surface) {
  const b = c.b;
  await b.selectComputerScope(c.computer);
  await b.wait(`document.querySelector('[data-ra-${surface}="ready"]')?.dataset.raSource===${attr(c.computer)}`, '当前电脑的 RA Core 快照');
  return b.read(`(async()=>{
    const owner=peerRelay(currentComputer()), response=await api('/api/ra-core/snapshot',{computer:owner});
    if(!response.ok) throw Error('RA Core 快照 HTTP '+response.status);
    return response.json();
  })()`);
}

export default [
  { id: 'overview.live-transitions', title: '原生运行、完成未读和已读状态在概览实时迁移', refs: ['F03', 'R01'],
    mode: 'generate', apps: true, run: liveTransitions },
  { id: 'overview.card-transitions', title: '卡片直接发送后的同一原生状态、分组及未读恢复', refs: ['F03', 'F06', 'R01'],
    mode: 'generate', apps: true, run: (c, app) => liveTransitions(c, app, 'card') },
  { id: 'overview.desktop-transitions', title: '桌面原生输入后的同一状态、归属与分组', refs: ['F03', 'R01'],
    mode: 'generate', apps: ['codex', 'cursor', 'devin'], run: (c, app) => liveTransitions(c, app, 'desktop') },
  { id: 'overview.native-api-transitions', title: '本机 OpenCode 原生接口派发后的同一状态与分组', refs: ['F03', 'R01'],
    mode: 'generate', apps: ['opencode'], run: (c, app) => liveTransitions(c, app, 'native-api') },
  { id: 'overview.status-source-recovery', title: '真实重连丢弃迟到目录、筛选搜索和原状态恢复', refs: ['F01', 'F03', 'R01', 'R12'],
    mode: 'generate', apps: true, run: (c, app) => liveTransitions(c, app, 'recovery') },
  { id: 'overview.actions', title: '长按卡片管理菜单及可用操作', refs: ['F03', 'F05'], mode: 'read', apps: true, async run(c, app) {
    const target = await c.target(app), card = await c.reveal(target);
    await c.b.hold(`${card} .ov-title`); await c.b.wait("sheetKind==='agent-actions'", '卡片管理菜单');
    const actions = await c.b.read("[...document.querySelectorAll('#sheet [data-agent-action]')].map(e=>e.dataset.agentAction)");
    c.check(actions.includes('rename'), '卡片提供重命名操作');
    c.check(actions.includes('archive') || actions.includes('delete'), '卡片提供原生归档或删除操作');
    await c.b.dismiss(); return { actions };
  } },
  { id: 'overview.levels', title: '概览、工作台、设备三项底部导航', refs: ['F03'], mode: 'read', async run(c) {
    const b = c.b;
    await b.home();
    c.check(await b.read(`[...document.querySelectorAll('#ovTabs > button')].map(e=>e.textContent.trim()).join('|')
      ===[ovT('概览'),ovT('工作台'),I18N.tr('设备')].join('|')`), '底部恰有三项，顺序和标签正确');
    try {
      for (const level of ['sessions', 'fusion', 'devices']) {
        await b.click(tab(level));
        c.equal(await b.read('ovS.level'), level, '主页栏目切换 ' + level);
        c.equal(await b.read("document.querySelector('#ovTabs [aria-current=page]')?.dataset.v"), level, '选中项与可见栏目一致');
        c.equal(await b.has(search), level === 'sessions', '筛选位于概览');
      }
    } finally { await b.click(tab('sessions')); }
    return { visited: ['sessions', 'fusion', 'devices'] };
  } },
  { id: 'overview.filters', title: '项目入口、搜索、收藏及批量入口保留', refs: ['F03', 'F05'], mode: 'read', async run(c) {
    const b = c.b;
    await b.home(); await b.click(tab('sessions'));
    for (const state of ['wait', 'run']) {
      await b.click(`#ovSummary [data-v="${state}"]`);
      c.check(await b.read(`ovS.status===${attr(state)} &&
        document.querySelector('#ovSummary [aria-pressed=true]')?.dataset.v===${attr(state)} &&
        [...document.querySelectorAll('#ovBoard [data-ov-session]')].every(el=>el.classList.contains('ov-st-'+${attr(state)})
          || (${attr(state)}==='wait' && el.classList.contains('ov-st-err')))`),
      '会话统计筛选对应真实卡片状态 ' + state);
    }
    await b.click('#ovSummary [data-v="total"]');
    await b.wait(`ovSt.get(${attr(c.computer)})?.data?.windows.some(w=>w.project&&w.app!=='fusion')`, '真实项目目录');
    const project = await b.read(`(()=>{
      const row=ovSt.get(${attr(c.computer)}).data.windows.find(w=>w.project&&w.app!=='fusion');
      return {key:${attr(c.computer)}+'|'+row.projectId,name:row.project};
    })()`);
    await b.selectComputerScope(c.computer);
    await b.click(filter('projects'));
    await b.fill(search, project.name);
    const fold = `[data-ov="fold"]${by('data-id', c.computer)}[aria-expanded="false"]`;
    if (await b.has(fold)) await b.click(fold);
    const tile = `[data-ov="proj"]${by('data-id', project.key)}`;
    c.check(await b.has(tile), '真实项目可通过筛选和搜索找到');
    await b.click(tile);
    c.equal(await b.read('ovS.proj'), project.key, '保留原项目导航身份');
    await b.click('#ovUp');
    await b.wait(`ovS.level==='projects'&&!ovS.proj&&document.querySelector(${attr(search)})?.value===${attr(project.name)}`, '历史返回保留项目筛选与查询');
    await b.fill(search, '');
    c.check(await b.has(`[data-ov="computer-editor"]${by('data-id', c.computer)}`), '项目所在电脑的文件入口保留');
    await b.click(filter('favorites'));
    c.equal(await b.read('ovS.level'), 'favorites', '收藏筛选仍使用既有收藏状态');
    const favorites = await b.read(`(()=>{
      const rows=ovScopedRecs(), rendered=[...document.querySelectorAll('#ovBoard [data-ov-session],#ovBoard [data-ov-menu]')];
      return {count:rows.length,valid:rows.every(row=>row.favorite), visible:rendered.every(el=>rows.some(row=>row.key===(el.dataset.ovSession||el.dataset.ovMenu)))};
    })()`);
    c.check(favorites.valid && favorites.visible, '收藏只显示当前范围里已有的收藏');
    await b.menu('overviewBatch');
    c.check(await b.has('[data-ov="batch-all"]'), '收藏筛选中的批量入口可用');
    await b.dismiss();
    await b.selectComputerScope('');
    await b.click(tab('sessions'));
    return { project: project.key, favoriteCount: favorites.count };
  } },
  { id: 'overview.batch-search', title: '批量删除确认与搜索范围一致', refs: ['F03', 'F05'], mode: 'read', apps: true, async run(c, app) {
    const target = await c.target(app), b = c.b;
    const card = await c.reveal(target, 'sessions');
    try {
      try { await b.menu('overviewBatch'); }
      catch (error) {
        const state = await b.read(`(()=>{
          const menu=document.querySelector('#sheet'), control=menu?.querySelector('[data-act=overviewBatch]');
          const r=control?.getBoundingClientRect(),cx=r?(r.left+r.right)/2:0,cy=r?(r.top+r.bottom)/2:0;
          const hit=r?document.elementFromPoint(cx,cy):null;
          return {level:ovS.level,app:currentApp,conversation:document.body.classList.contains('conv'),
            kind:sheetKind,open:menu?.classList.contains('open'),button:!!control,
            bounds:r&&{top:r.top,left:r.left,bottom:r.bottom,right:r.right},
            hit:hit?.tagName,hitId:hit?.id,hitClass:hit?.className?.toString().slice(0,80),
            within:!!control?.contains(hit),shade:document.querySelector('#shade')?.className,
            sheetStyle:menu&&{z:getComputedStyle(menu).zIndex,visible:getComputedStyle(menu).visibility,transform:getComputedStyle(menu).transform}};
        })()`);
        throw new Error(error.message + '；菜单前景诊断 ' + JSON.stringify(state));
      }
      await b.click(`${card} .ov-title`);
      c.equal(await b.read('ovBatch.selected.size'), 1, '选中一个真实会话');
      await b.click('[data-ov="batch-remove"]');
      const confirmation = await b.read("document.querySelector('#sheet .askQ')?.textContent");
      c.check(confirmation?.includes(target.thread) && confirmation.includes(target.comp), '删除确认显示会话和电脑的具体身份');
      await b.click('#askNo');
      await b.fill(search, `RAQA-no-match-${target.thread}`);
      c.check(!await b.has(card), '搜索已隐藏原卡片');
      c.equal(await b.read('ovBatch.selected.size'), 0, '隐藏的会话已取消选择');
      c.check(await b.has('[data-ov-batch-pruned]'), '批量工具栏显示取消选择的原因');
      c.check(await b.read("document.querySelector('[data-ov=batch-remove]')?.disabled"), '没有符合范围的选择时禁用删除');
      await b.fill(search, '');
      c.equal(await b.read('ovBatch.selected.size'), 0, '恢复搜索词不会恢复旧选择');
      return { thread: target.thread, cancelled: true };
    } finally {
      await b.dismiss();
      await b.click(tab('sessions'));
    }
  } },
  { id: 'overview.ra-devices', title: '已配对设备、能力状态和手动控制', refs: ['F03'], mode: 'read', async run(c) {
    const b = c.b;
    await b.home();
    try {
      await b.click(tab('devices'));
      const { nodes } = await raSnapshot(c, 'devices');
      c.check(await b.has('[data-ra-devices] [data-ov="ra-peer"]') && await b.has('[data-ra-devices] [data-ov="ra-phone"]'), '设备页保留电脑与手机手动入口');
      const rendered = await b.read(`[...document.querySelectorAll('[data-ra-node]')].map(el=>({
        id:el.dataset.raNode, unregistered:!!el.querySelector('[data-ra-registration="unregistered"]'),
        capabilities:[...el.querySelectorAll('[data-ra-capability]')].map(cap=>({id:cap.dataset.raCapability,workspace:cap.closest('[data-ra-workspace]')?.dataset.raWorkspace||'',state:cap.querySelector('[data-state]').dataset.state}))
      }))`);
      const local = nodes.find(n => n.kind === 'local' && n.id === c.computer);
      c.check(local?.capabilities.length, '实际快照包含当前电脑的本机能力');
      const expected = nodes.flatMap(node => [
        ...(node.capabilities || []).map(cap => ({ id: node.id, cap, workspace: '' })),
        ...(node.workspaces || []).flatMap(work => (work.capabilities || []).map(cap => ({ id: node.id, cap, workspace: work.id }))),
      ]);
      for (const { id, cap, workspace } of expected) {
        const label = rendered.find(row => row.id === id)?.capabilities.find(row => row.id === cap.id && row.workspace === workspace);
        c.equal(label?.state, cap.availability, '能力使用真实快照状态 ' + cap.id);
      }
      await b.selectComputerScope('');
      await b.wait(`document.querySelector('[data-ra-devices="ready"]')?.dataset.raSource===${attr(c.computer)}`, '全部电脑范围的设备页已就绪');
      const known = await b.read('ovList.map(row=>row.id)');
      const expectedUnregistered = [...new Set([...known, ...nodes.map(row => row.id)])]
        .filter(id => id !== c.computer && !nodes.find(row => row.id === id)?.workspaces?.length);
      await b.wait(`!ovS.comp&&[...document.querySelectorAll('[data-ra-registration="unregistered"]')]
        .map(el=>el.closest('[data-ra-node]').dataset.raNode).sort().join('|')===${attr(expectedUnregistered.sort().join('|'))}`,
        '全部电脑范围的未登记状态完成渲染', 8000);
      const unregistered = await b.read("[...document.querySelectorAll('[data-ra-registration=unregistered]')].map(el=>el.closest('[data-ra-node]').dataset.raNode)");
      c.equal(unregistered.sort().join('|'), expectedUnregistered.sort().join('|'), '未登记标签对应无工作区绑定的电脑');
      return { nodes: nodes.length, unavailable: expected.filter(row => row.cap.availability === 'unavailable').length, unregistered: unregistered.length };
    } finally { await b.click(tab('sessions')); }
  } },
  { id: 'overview.ra-phone-scope', title: '手机选择器读取设备页所选电脑', refs: ['F03'], mode: 'read', async run(c) {
    const b = c.b;
    await b.home();
    const method = 'Network.requestWillBeSent', previous = b.cdp.handlers.get(method), requests = [];
    try {
      await b.click(tab('devices'));
      const source = await b.read(`(()=>{
        const entry=ovList.find(row=>row.id!==currentComputer()?.id&&row.c?.device&&!row.foreign&&linkForComputerKey(row.c.key)?.authed);
        if(!entry)return null;
        return {id:entry.id,device:entry.c.device,origin:new URL(peerRelay(entry.c).relay).origin,
          currentOrigin:new URL(peerRelay(currentComputer()).relay).origin};
      })()`);
      if (!source || source.origin === source.currentOrigin) throw new Unavailable('需要两台已配对且中继地址不同的在线电脑');
      await b.selectComputerScope(source.id);
      const picker = '[data-ra-devices] [data-ov="ra-phone"]';
      await b.wait(`document.querySelector(${attr(picker)})?.dataset.id===${attr(source.id)}`, '手机入口更新为所选电脑');
      b.cdp.on(method, event => {
        previous?.(event);
        const url = new URL(event.request.url);
        if (url.pathname !== '/api/phone' || event.request.method === 'OPTIONS') return;
        requests.push({ method: event.request.method, origin: url.origin,
          signed: Object.keys(event.request.headers).some(name => name.toLowerCase() === 'x-ra-proof') });
      });
      await b.click(picker);
      await b.wait(() => requests[0], '手机选择器首个网络请求');
      c.equal(await b.read("document.querySelector('#sheet [data-phone-relay]')?.value"), source.id, '手机选择器锁定到所选电脑');
      c.check(await b.read(`(()=>{const el=document.querySelector('#sheet [data-phone-source]');const select=document.querySelector('#sheet [data-phone-relay]');
        return select.disabled&&select.options.length===1&&el.textContent.includes(${attr(source.id)})&&el.textContent.includes(${attr(source.device)});})()`), '选择器显示同一个电脑和配对设备 ID');
      c.equal(requests[0].origin, source.origin, '首个手机请求发往所选中继');
      c.check(requests[0].signed, '手机列表请求携带配对签名');
      await b.dismiss();
      c.check(requests.every(row => row.method === 'GET' && row.origin === source.origin), '打开和关闭选择器只读取所选中继');
      c.equal(await b.read('currentComputer()?.id'), c.computer, '打开选择器保留当前会话电脑');
      return { source: source.id, requests: requests.length };
    } finally {
      if (previous) b.cdp.on(method, previous); else b.cdp.handlers.delete(method);
      await b.dismiss();
      await b.selectComputerScope('');
      await b.click(tab('sessions'));
    }
  } },
  { id: 'overview.ra-work', title: '工作页原会话回执与自主编排工作台', refs: ['F03', 'F19'], mode: 'read', async run(c) {
    const b = c.b;
    await b.home();
    try {
      await b.click(tab('fusion'));
      const snapshot = await raSnapshot(c, 'work');
      c.check(await b.has('#ra-work-title') && await b.has('#ra-orchestration-title'), '关联操作与自主编排分别可见');
      c.equal(await b.read("document.querySelector('#ra-orchestration-title')?.textContent"), await b.read("I18N.tr('自主编排')"), '工作台使用产品名称');
      c.check(!await b.has('[data-ra-work] [data-ov-session]'), '关联操作区未复制普通会话卡片');
      const id = await b.read("document.querySelector('[data-ra-origin]')?.value||''");
      if (!id) {
        c.equal(snapshot.origins.length, 0, '无原会话时显示真实空态');
        c.check(await b.has('[data-ra-work] [role=status]'), '工作页有空态提示');
        return { operations: 0, hasOrigin: false };
      }
      const rows = await b.read(`(async()=>{
        const response=await api('/api/ra-core/work?'+new URLSearchParams({originId:${attr(id)}}),{computer:peerRelay(currentComputer())});
        if(!response.ok)throw Error('关联操作 HTTP '+response.status);
        return (await response.json()).operations.map(row=>row.id);
      })()`);
      await b.wait(`document.querySelector('[data-ra-records="ready"]')&&[...document.querySelectorAll('[data-ra-work] [data-ov="ra-operation"]')].map(el=>el.dataset.id).join('|')===${attr(rows.join('|'))}`, '关联操作对应真实持久化回执');
      if (rows.length) {
        await b.click(`[data-ra-work] [data-ov="ra-operation"]${by('data-id', rows[0])}`);
        c.check(await b.read(`sheetKind==='ra-core-receipt'&&document.querySelector('#sheet').textContent.includes(${attr(rows[0])})`), '可展开对应操作回执');
        await b.dismiss();
      }
      return { operations: rows.length, hasOrigin: true };
    } finally {
      await b.dismiss();
      await b.selectComputerScope('');
      await b.click(tab('sessions'));
    }
  } },
  { id: 'overview.ra-origin', title: '卡片跨设备入口锁定真实原会话', refs: ['F03', 'R01'], mode: 'read', apps: true, async run(c, app) {
    const target = await c.target(app), b = c.b;
    // The RA origin is a live native binding, not a cached overview record.
    // Confirm that binding first instead of treating a pending composer attach
    // as a remote-authorization failure.
    const opened = await c.open(target);
    c.equal(opened.thread, target.thread, '原生会话已完成准确绑定');
    const card = await c.expand(target);
    const entry = `${card} [data-ov="ra-access"]`;
    if (await b.read(`!!ovRecs().find(row=>row.key===${attr(target.key)})?.host`)) throw new Unavailable('样本为非本机线程');
    c.check(await b.has(entry), '本机线程提供跨设备操作入口');
    try {
      await b.click(entry);
      await b.wait("sheetKind==='ra-core-access'&&!!document.querySelector('#sheet .ra-identity')", '卡片权限面板');
      c.equal(await b.read("document.querySelector('#sheet .ra-identity')?.textContent"), target.thread, '权限面板显示对应原生线程');
      await b.wait("!!document.querySelector('#sheet [data-ra-access]:not([data-ra-access=loading])')", '原会话绑定读取结束');
      const result = await b.read(`(async()=>{
        const owner=peerRelay(currentComputer()), response=await api('/api/ra-core/snapshot',{computer:owner});
        if(!response.ok)throw Error('RA Core 快照 HTTP '+response.status);
        const all=(await response.json()).origins;
        const matches=all.filter(row=>row.app===${attr(app)}&&row.threadId===${attr(target.thread)}
          &&row.computerId===${attr(c.computer)}&&row.deviceId===owner.device);
        const panel=document.querySelector('#sheet [data-ra-access]');
        return {ids:matches.map(row=>row.id),shown:panel?.dataset.raOrigin,state:panel?.dataset.raAccess};
      })()`);
      c.equal(result.ids.length, 1, '本机样本有唯一的会话与配对设备匹配记录');
      c.equal(result.state, 'ready', '权限面板完成原会话核对');
      c.equal(result.shown, result.ids[0], '面板绑定唯一且匹配原生线程的签名 OriginRef');
      c.check(!await b.read("!!document.querySelector('#sheet [data-ra-access-action=invoke]:not(:disabled)')"), '打开面板时执行按钮不可用');
      return { thread: target.thread };
    } finally { await b.dismiss(); }
  } },
  { id: 'overview.ra-actions', title: '显式授权面板的文件与终端动作和输入', refs: ['F03', 'R01'], mode: 'read', async run(c) {
    const b = c.b, target = await c.target('codex');
    await c.open(target);
    const card = await c.expand(target);
    await b.click(`${card} [data-ov="ra-access"]`);
    try {
      await b.wait("sheetKind==='ra-core-access' && !!document.querySelector('#sheet .ra-identity')", '跨设备原会话面板');
      await b.wait("!!document.querySelector('#sheet [data-ra-access]:not([data-ra-access=loading])')", '远端工作区读取结束');
      const nodes = await b.read("[...document.querySelectorAll('#sheet [data-ra-choice=node] option')].map(o=>o.value).filter(Boolean)");
      if (!nodes.length) throw new Unavailable('当前 QA 电脑尚未登记可用的远端工作区，真实动作面板待 B 恢复后验收');
      await b.select('#sheet [data-ra-choice=node]', nodes[0]);
      const workspaces = await b.read("[...document.querySelectorAll('#sheet [data-ra-choice=workspace] option')].map(o=>o.value).filter(Boolean)");
      if (!workspaces.length) throw new Unavailable('目标 B 无可用工作区登记');
      await b.select('#sheet [data-ra-choice=workspace]', workspaces[0]);
      const actions = await b.read("[...document.querySelectorAll('#sheet [data-ra-choice=action] option')].map(o=>o.value).filter(Boolean)");
      for (const required of ['list-files', 'read-file', 'save-file', 'send-terminal', 'read-terminal'])
        c.check(actions.includes(required), '工作区原生能力暴露 ' + required);
      await b.select('#sheet [data-ra-choice=action]', 'read-file');
      c.check(await b.has('#sheet [data-ra-arg=path]'), '读文件必须填写相对路径');
      c.check(!await b.has('#sheet [data-ra-arg=text]'), '读文件无需正文');
      await b.fill('#sheet [data-ra-arg=path]', 'notes/readme.txt');
      c.equal(await b.read("document.querySelector('#sheet [data-ra-arg=path]')?.value"), 'notes/readme.txt', '路径输入与所选动作关联');
      await b.select('#sheet [data-ra-choice=action]', 'send-terminal');
      c.check(await b.has('#sheet [data-ra-arg=text]'), '终端写入需要显式正文');
      c.check(!await b.has('#sheet [data-ra-arg=path]'), '终端操作不接受文件路径');
      await b.fill('#sheet [data-ra-arg=text]', 'echo RA-QA-NO-DISPATCH');
      c.equal(await b.read("document.querySelector('#sheet [data-ra-arg=text]')?.value"),
        'echo RA-QA-NO-DISPATCH', '终端输入保留到签名时校验');
      c.check(!await b.read("!!document.querySelector('#sheet [data-ra-access-action=invoke]:not(:disabled)')"),
        '没有激活不能执行任何终端命令');
      return { registeredNode: nodes[0], workspace: workspaces[0], actions, dispatched: false };
    } finally { await b.dismiss(); }
  } },
  { id: 'overview.card', title: '折叠卡片打开、返回、展开摘要', refs: ['F03', 'R01'], mode: 'read', apps: true, async run(c, app) {
    const target = await c.target(app), opened = await c.open(target);
    c.equal(opened.thread, target.thread, '打开指定卡片的正文');
    const card = await c.expand(target); const preview = await c.preview(target);
    c.check(preview.available, '原生摘要实际可读');
    c.equal(preview.threadId, target.thread, '卡片摘要属于当前会话');
    c.equal(preview.win, target.win, '摘要属于请求的软件路由');
    // Expanded native cards intentionally retain the complete latest message
    // (cae9908); only the compact last field and tool list have these limits.
    c.check((preview.last || '').length <= 600 && (preview.tools || []).length <= 3, '折叠摘要和工具数量遵守显示上限');
    if (['cursor', 'devin'].includes(app))
      c.equal(preview.last || '', (preview.text || '').slice(-600), '原生展开摘要保留完整文本，折叠摘要取末尾');
    if (app === 'opencode') c.check((preview.text || '').length <= 600, 'OpenCode 当前轮摘要遵守 600 字符上限');
    if (preview.last) {
      const shown = await c.b.wait(`(()=>{const p=ovPreviews.get(${attr(target.key)})?.value,el=document.querySelector(${attr(card+' .ov-last .ovRaw')});return p?.available&&p.threadId===${attr(target.thread)}&&p.text&&el?.textContent===p.text?{length:p.text.length}:null;})()`, '展开卡片显示真实完整摘要');
      c.check(shown.length > 0, '实际展开摘要非空且与原生回包一致');
    }
    c.check(await c.b.has(`${card} [data-ov="full"]`), '展开卡片保留打开正文入口');
    return { elapsedMs: opened.elapsedMs, previewCharacters: preview.text?.length || 0 };
  } },
  { id: 'overview.last-target', title: '展开 A 后打开 B，迟到内容不串会话', refs: ['F04', 'R02', 'M03'], mode: 'write', apps: true, async run(c, app) {
    const a = await c.target(app, 'A', true), b = await c.target(app, 'B', true);
    c.check(a.thread !== b.thread, '使用两个不同的真实会话'); await c.expand(a); const first = await c.open(b);
    await c.b.wait(`windowReady&&lastChat?.thread===${attr(b.thread)}&&pendingSends.size===0`, 'B 正文稳定');
    c.equal((await c.b.snapshot()).thread, b.thread, '最终目标仍为 B');
    return { from: a.thread, to: b.thread, elapsedMs: first.elapsedMs };
  } },
  { id: 'overview.status', title: '正文和展开卡片状态保存及刷新恢复', refs: ['F03', 'R01'], mode: 'read', apps: true, async run(c, app) {
    const target = await c.target(app); await c.open(target);
    const status = `sharedAgentRecord(${attr(target.thread)},${attr(app)}).statuses`;
    await c.b.wait(`Object.keys(${status}||{}).length>0`, '正文状态保存回执');
    await c.expand(target); await c.preview(target);
    const saved = await c.b.read(`JSON.stringify(${status})`);
    c.check(!!saved, '展开卡片后有已保存状态');
    await c.b.cdp.send('Page.reload', { ignoreCache: true });
    await c.b.wait('typeof authed!=="undefined"&&authed&&ws?.readyState===1', '刷新后恢复原配对连接');
    await c.b.wait(`JSON.stringify(${status})===${attr(saved)}`, '刷新后恢复相同会话状态');
    c.equal(await c.b.read(`JSON.stringify(${status})`), saved, '保存的会话状态跨刷新保留');
    return { thread: target.thread, restored: true };
  } },
  { id: 'overview.favorite', title: '收藏状态保存和恢复', refs: ['F03', 'F05'], mode: 'write', apps: true, async run(c, app) {
    const { b } = c, target = await c.target(app, 'A', true);
    await c.reveal(target);
    const row = `ovRecs().find(r=>r.comp===${attr(target.comp)}&&r.app===${attr(app)}
      &&r.project===${attr(target.project)}&&r.threadId===${attr(target.thread)})`;
    const readSaved = async () => {
      const directory = await c.overview();
      const session = directory.sessions.find(r => r.app === app && r.threadId === target.thread
        && `${directory.id}|${r.projectId}` === target.project);
      c.check(directory.id === target.comp && typeof session?.favorite === 'boolean', '中继目录返回同一电脑和项目的真实会话收藏状态');
      return session.favorite;
    };
    const before = await readSaved();
    const setFavorite = async expected => {
      // 收藏可以把会话移到另一个折叠分组，每次先按原生会话重新展开。
      const card = await c.reveal(target);
      await b.hold(`${card} .ov-title`);
      await b.click('#sheet [data-agent-action="favorite"]');
      await b.wait(`(${row})?.favorite===${expected}`, '同一会话收藏回执');
      c.equal(await readSaved(), expected, '中继独立回读收藏状态');
    };
    try {
      await setFavorite(!before);
      await b.click(filter('favorites'));
      const card = by('data-ov-session', target.key);
      await b.wait(`ovS.level==='favorites'&&!!document.querySelector(${attr(card)})===${!before}`, '同一会话在收藏筛选中的显示状态');
    } finally {
      await b.dismiss();
      await b.wait(`!ovBusy.has(${attr(target.key)})`, '收藏操作已结束');
      if (await readSaved() !== before) await setFavorite(before);
    }
    c.equal(await readSaved(), before, '收藏恢复原值');
    return { thread: target.thread, restored: true };
  } },
];
