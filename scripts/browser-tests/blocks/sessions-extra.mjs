import fs from 'node:fs/promises';
import { Browser, Unavailable, browserDeadline } from '../browser.mjs';
import { Context, attr, by } from '../context.mjs';
import { editorRoots } from '../../../lib/files.mjs';
import { samePath } from '../../../lib/platform.mjs';
import { Cdp } from '../../../server/cdp.mjs';
import { helpersCall } from '../../../server/page/build.mjs';

const cardOf = target => by('data-ov-session', target.key);
const openButton = target => cardOf(target) + ' [data-ov="full"]';
const matchesRow = (row, target) => row.app === target.app && row.threadId === target.thread;
const projection = `({computer:currentComputer()?.id,app:currentApp,sel:viewSel,thread:lastChat?.thread,
  navigationId:selectedConversation.serial,pending:!!selectedConversation.navigation,ready:windowReady,
  stale:chatStale,conversation:document.body.classList.contains('conv')})`;

async function ready(c, target, b = c.b) {
  return b.wait(`(()=>{const s=${projection};return s.ready&&!s.pending&&!s.stale&&s.conversation
    &&s.computer===${attr(target.comp)}&&s.app===${attr(target.app)}&&s.thread===${attr(target.thread)}
    &&s.sel===${attr([target.app, target.window, target.thread].join('|'))}?s:null})()`, '精确会话的可见新鲜首屏');
}

async function navigation(c, from, target, outcome = 'attached', b = c.b) {
  const result = await b.wait(() => {
    const events = b.events.slice(from);
    const request = events.find(e => e.type === 'navigation-request'
      && (e.thread === target.thread || e.message === 'openAgent' && e.id === `thread:${target.window}:${target.thread}`));
    const response = request && events.find(e => e.type === 'navigation-response' && e.socket === request.socket
      && e.navigationId === request.navigationId && e.message === outcome
      && (outcome !== 'attached' || e.ready === true && e.cached !== true && e.thread === target.thread));
    return response && { request, response };
  }, outcome === 'attached' ? '同连接同导航代次的原生首屏' : '同连接同导航代次的原生失败回执');
  c.check(Number.isInteger(result.request.navigationId), '原生导航请求包含代次');
  return result;
}

async function openTraced(c, target) {
  const index = c.b.events.length;
  await c.open(target);
  const response = await navigation(c, index, target);
  const state = await ready(c, target);
  c.equal(response.response.sel, state.sel, '原生首屏与当前会话绑定一致');
  c.equal(response.request.navigationId, state.navigationId, '页面展示的是这次原生首屏');
  return { ...response, state };
}

async function showPair(c, a, b) {
  await c.refreshTarget(b);
  await c.reveal(a, 'sessions');
  await c.revealCard(b, 'sessions');
  for (const target of [a, b]) {
    const row = await c.b.read(`JSON.parse(document.querySelector(${attr(openButton(target))}).dataset.t)`);
    c.check(row.computer === target.comp && row.win === target.win && row.windowId === target.window
      && row.threadId === target.thread, '概览打开按钮绑定本轮精确目标');
  }
}

function observeManagement(c, targets) {
  const b = c.b, requests = [], receipts = [], navigationErrors = [], previous = new Map(), lookups = new Set();
  const listen = (method, onMessage) => {
    const original = b.cdp.handlers.get(method);
    previous.set(method, original);
    b.cdp.on(method, event => {
      original?.(event);
      if (event.response.opcode !== 1) return;
      const frame = event.response.payloadData;
      let message;
      try { message = JSON.parse(frame.slice(frame.indexOf('\n') + 1)); } catch { return; }
      onMessage(message, event.requestId);
    });
  };
  listen('Network.webSocketFrameSent', (m, socket) => {
    if (m.t !== 'overviewManage' || !m.operationId
        || !targets.some(t => t.comp === m.computer && t.thread === m.threadId)) return;
    requests.push({ action: m.action, operationId: m.operationId, thread: m.threadId, computer: m.computer,
      window: m.windowId, sel: m.sel, socket });
  });
  listen('Network.webSocketFrameReceived', (m, socket) => {
    if (m.t === 'attachFailed' && m.app === 'opencode')
      navigationErrors.push({ socket, navigationId: m.navigationId, sel: m.sel, reason: m.message });
    if (m.t !== 'operation' || m.kind !== 'overviewManage' || m.done !== true) return;
    const request = requests.find(r => r.operationId === m.id && (r.socket === socket || lookups.has(m.id)) && r.sel === m.sel);
    const received = request && m.events.find(row => row.message.t === 'overviewManaged')?.message;
    if (received && !receipts.some(r => r.operationId === m.id))
      receipts.push({ operationId: m.id, socket, sel: m.sel, ok: received.ok === true && received.value?.ok === true, error: received.error });
  });
  return {
    requests, navigationErrors,
    async wait(target, action) {
      const find = () => requests.find(r => r.action === action && r.thread === target.thread && r.computer === target.comp
        && r.window === target.window && r.sel === [target.app, target.window, target.thread].join('|'));
      const result = () => {
        const request = find(), receipt = request && receipts.find(r => r.operationId === request.operationId);
        return receipt && { request, receipt };
      };
      try { return await b.wait(result, '同一操作 ID 的原生会话管理回执'); }
      catch (error) {
        const request = find(), id = request?.operationId;
        if (id && b.connected) {
          try {
            lookups.add(id);
            const sent = await b.read(`(()=>{
              if(!authed||ws?.readyState!==1||currentComputer()?.id!==${attr(target.comp)})return false;
              ws.sendCommand({t:'operationLookup',pendingIds:[${attr(id)}]}); return true;
            })()`);
            if (sent) return await b.wait(result, '只回读原会话管理操作 ID');
          } catch (lookupError) {
            b.steps.push({ action: 'original-management-lookup', operationId: id, error: lookupError.message });
          }
        }
        const owned = c.owned.indexOf(target);
        if (owned >= 0) {
          c.cleanup.errors.push({ thread: target.thread, root: target.root, computer: target.comp,
            operationId: id, action, error: '原始删除结果待核对' });
          c.owned.splice(owned, 1);
        }
        throw error;
      }
    },
    stop() {
      for (const [method, original] of previous) b.cdp.on(method, original);
      b.steps.push({ action: 'session-management-wire', requests, receipts });
      for (const request of requests) {
        const target = targets.find(t => t.comp === request.computer && t.thread === request.thread);
        const owned = c.owned.indexOf(target);
        if (owned < 0 || receipts.some(r => r.operationId === request.operationId)) continue;
        c.cleanup.errors.push({ thread: target.thread, root: target.root, computer: target.comp,
          operationId: request.operationId, action: request.action, error: '原始删除结果待核对' });
        c.owned.splice(owned, 1);
      }
    },
  };
}

async function nativeSession(c, target) {
  c.check(c.owned.includes(target) && target.app === 'opencode' && target.comp === c.computer
    && target.thread && target.root && target.owned, '原生直读限于本轮登记的 OpenCode 会话');
  const { OpenCodeClient } = await import('../../../server/drivers/opencode/client.mjs');
  const client = new OpenCodeClient(c.options.registryConfig?.relay?.env?.OPENCODE_URL);
  try {
    const result = await client.request('/session/' + encodeURIComponent(target.thread),
      { directory: target.root, signal: AbortSignal.timeout(c.options.timeout), response: true });
    const row = await result.json();
    c.check(row.id === target.thread && samePath(row.directory, target.root), 'OpenCode 原生会话 ID 与本轮项目路径一致');
    return result.status;
  } catch (error) {
    if (error.status === 404) return 404;
    throw error;
  }
}

async function recordRemoval(c, target, receipt) {
  c.check(receipt.receipt.ok, '删除操作的原生回执确认成功');
  c.equal(await nativeSession(c, target), 404, '同一原生会话持久回读为 404');
  const catalog = await c.overview();
  c.check(catalog.id === target.comp && !catalog.sessions.some(row => matchesRow(row, target)),
    '签名会话目录已移除同一原生 ID');
  await fs.rmdir(target.root);
  c.cleanup.sessions.push({ thread: target.thread, root: target.root, ok: true, action: 'delete', native: receipt });
  c.owned.splice(c.owned.indexOf(target), 1);
  await c.persistResources();
}

async function deleteThroughCard(c, target, wire) {
  const b = c.b;
  c.equal(await nativeSession(c, target), 200, '删除前读到本轮原生会话');
  await b.click(cardOf(target) + ' [data-ov="session-menu"]');
  await b.wait(`sheetKind==='agent-actions'&&agentActionTarget?.comp===${attr(target.comp)}
    &&agentActionTarget?.threadId===${attr(target.thread)}&&!!document.querySelector('#sheet [data-agent-action="delete"]')`,
    '本轮精确会话的原生删除菜单');
  await b.click('#sheet [data-agent-action="delete"]');
  await b.wait("sheetKind==='ask'&&!!document.querySelector('#askOk')", '单会话删除确认');
  await b.click('#askOk');
  const deletion = await wire.wait(target, 'delete');
  await recordRemoval(c, target, deletion);
  return deletion;
}

async function withStaleOverview(c, removed, run) {
  const b = c.b;
  // Only defer real overview snapshots that reflect this exact owned deletion.
  // The socket, signed requests and native responses follow the normal path.
  await b.read(`(()=>{
    const original=ovApply, computer=${attr(removed.comp)}, thread=${attr(removed.thread)};
    let latest, held=0;
    const restore=()=>{
      ovApply=original;
      if(latest){original(...latest);ovRender();}
      delete globalThis.qaSessionOverviewLag;
      return held;
    };
    globalThis.qaSessionOverviewLag={restore,held:()=>held};
    ovApply=(entry,state,data)=>{
      if(entry.id===computer&&!data.sessions.some(row=>row.app==='opencode'&&row.threadId===thread)){
        latest=[entry,state,data];held++;return;
      }
      return original(entry,state,data);
    };
    return true;
  })()`);
  try { return await run(); }
  finally {
    const held = await b.read('globalThis.qaSessionOverviewLag.restore()');
    b.steps.push({ action: 'defer-real-overview', thread: removed.thread, held });
  }
}

const connectionProof = `(async()=>{
  if(typeof authed==='undefined'||!authed||ws?.readyState!==1)return null;
  const current=currentComputer(), auth=linkForComputerKey(current?.key)?.auth;
  if(!current?.id||!auth?.resumeId||!auth.commandSession)return null;
  const response=await api('/api/me'), me=response.ok&&await response.json();
  if(!me?.paired||me.id!==current.id||me.device!==current.device||me.device!==auth.device)return null;
  const digest=async value=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))]
    .map(byte=>byte.toString(16).padStart(2,'0')).join('');
  return {computer:me.id,origin:location.origin,version:APP_VERSION,worker:navigator.serviceWorker?.controller?.scriptURL,
    device:await digest(me.device),resume:await digest(auth.resumeId),command:await digest(auth.commandSession)};
})()`;

async function confirmedReply(c, target, marker, sent, b) {
  const selection = `lastChat?.thread===${attr(target.thread)}&&viewSel===${attr(sent.native.selection)}
    &&windowReady&&!selectedConversation.navigation&&!chatStale`;
  const rendered = await b.wait(`(()=>{
    if(!(${selection})||lastChat.busy)return null;
    const human=lastChat.items.find(i=>i.k==='human'&&i.i===${attr(sent.native.messageId)});
    const reply=lastChat.items.find(i=>i.k==='assistant'&&i.t?.includes(${attr(marker)}));
    const element=reply&&[...document.querySelectorAll('#items .assistant[data-i]')].find(e=>e.dataset.i===reply.i);
    return human&&element?.textContent.includes(${attr(marker)})?{reply:reply.i}:null;
  })()`, '另一视图显示同一轮次的完成正文', c.options.generationTimeout);
  const native = await b.wait(async () => {
    const messages = await c.isolatedOpenCodeMessages(target);
    return messages.find(row => row.info?.role === 'assistant' && row.info?.sessionID === target.thread
      && row.info.parentID === sent.native.messageId && row.info.time?.completed
      && row.parts.some(part => part.id === rendered.reply && part.text?.includes(marker)));
  }, 'OpenCode 持久化同一原生轮次的完成回读');
  c.check(!native.info.error,
    'OpenCode 原生完成记录关联同一会话、用户消息与助手正文');
  return { thread: target.thread, message: sent.native, reply: rendered.reply, nativeReply: native.info.id };
}

export default [
  { id: 'sessions.cursor-projectless', title: 'Cursor 按配置打开无项目原生会话并只读核对正文', refs: ['F04', 'F07'], mode: 'read', apps: ['cursor'], async run(c, app) {
    const configured = c.options.targets?.cursor?.projectless;
    if (typeof configured !== 'string' || !configured.trim()) throw new Unavailable('需要在 --targets 登记 cursor.projectless 的精确原生会话 ID');
    const target = await c.target(app, 'projectless');
    const directory = await c.overview();
    c.equal(directory.id, target.comp, '签名目录属于本轮配对电脑');
    const row = directory.sessions.find(s => matchesRow(s, target) && s.windowId === target.window);
    if (!row || row.workspace || row.host || row.dormant || row.busy || row.waiting)
      throw new Unavailable('配置的 Cursor 会话缺少本机无项目空闲样本');
    const { listWindows } = await import('../../../server/windows.mjs');
    const window = (await listWindows(null, app)).find(w => w.id === row.windowId);
    if (!window) throw new Unavailable('配置的样本缺少精确 Cursor 原生窗口');
    const native = new Cdp(window.ws);
    await native.connect();
    const trace = c.b.traceNavigation;
    try {
      const [context, roots] = await Promise.all([
        native.evaluate(helpersCall(`nativeSessionInfo('cursor', ${attr(target.thread)}, 'context')`)),
        editorRoots(native, 'cursor'),
      ]);
      if (context.threadId !== target.thread || context.projectless !== true || context.cwd || context.host
          || context.roots.length || roots.length) throw new Unavailable('Cursor 原生会话或其窗口未明确证实无项目');
      const preview = await c.preview(target);
      if (!preview.available || !preview.last) throw new Unavailable('配置的无项目样本缺少可核对的原生助手正文');
      c.check(preview.computer === target.comp && preview.win === target.win && preview.windowId === target.window
        && preview.threadId === target.thread, '签名摘要回包绑定精确电脑、窗口和会话');
      c.b.traceNavigation = true;
      const opened = await openTraced(c, target);
      const reply = await c.b.wait(`(()=>{
        const i=lastChat?.items.findLast(i=>i.k==='assistant'&&i.t?.replace(/\\s+/g,' ').trim().endsWith(${attr(preview.last)}));
        return i&&[...document.querySelectorAll('#items .assistant[data-i]')].some(e=>e.dataset.i===i.i&&e.textContent.trim())?i.i:null;
      })()`, '无项目会话显示与原生摘要一致的助手正文');
      c.equal(target.window, row.windowId, '摘要、正文和原生项目核对使用同一窗口');
      c.equal((await editorRoots(native, 'cursor')).length, 0, '打开正文后原生窗口仍无项目');
      return { thread: target.thread, window: target.window, projectless: true, reply, opened };
    } finally { c.b.traceNavigation = trace; native.close(); }
  } },
  { id: 'sessions.batch-partial-native', title: '批量删除报告已消失会话的真实失败并继续删除有效目标', refs: ['F05'], mode: 'write', apps: ['opencode'], async run(c, app) {
    const parked = await c.target(app);
    const missing = await c.target(app, 'batch-missing', true), valid = await c.target(app, 'batch-valid', true);
    const b = c.b;
    await c.open(parked);
    await showPair(c, missing, valid);
    c.equal(await nativeSession(c, valid), 200, '批量成功目标初始存在于自己的原生项目');
    const wire = observeManagement(c, [missing, valid]);
    try {
      return await withStaleOverview(c, missing, async () => {
        const deletion = await deleteThroughCard(c, missing, wire);
        await b.wait('globalThis.qaSessionOverviewLag.held()>0', '已收到目标缺失的新目录，批量仍显示原卡片');
        const failedTitle = await b.read(`ovCompName(${attr(missing.comp)})+' · '+ovRecs().find(r=>r.key===${attr(missing.key)}).title`);
        await b.menu('overviewBatch');
        for (const target of [missing, valid]) await b.click(cardOf(target) + ' .ov-title');
        const selected = await b.read('[...ovBatch.selected.keys()]');
        c.equal(JSON.stringify(selected), JSON.stringify([missing.key, valid.key]), '批量仅选本轮两个目标并先处理缺失行');
        await b.click('[data-ov="batch-remove"]');
        const text = await b.wait("document.querySelector('#sheet.open .askQ')?.textContent", '批量删除确认显示精确原生 ID');
        c.check([missing, valid].every(target => text.includes(target.thread)), '确认框包含两个登记的原生会话 ID');
        await b.click('#askOk');
        const failure = await wire.wait(missing, 'remove');
        c.check(!failure.receipt.ok && failure.receipt.error === '会话已从目录移除，请刷新概览', '原生拒绝原因精确指向目录中的缺失会话');
        const success = await wire.wait(valid, 'remove');
        await recordRemoval(c, valid, success);
        c.equal(wire.requests.filter(r => r.action === 'remove').map(r => r.thread).join(','), [missing.thread, valid.thread].join(','),
          '每个批量目标只有一次精确派发，失败后继续');
        await b.wait("ovBatch?.total===2&&!ovBatch.running&&ovBatch.results.length===2", '批量执行结算');
        const report = await b.wait("document.querySelector('#ovBatch .ov-batch-report details summary')?.getClientRects().length", '可见的失败详情入口');
        c.check(report > 0, '批量报告保留了失败详情入口');
        await b.click('#ovBatch .ov-batch-report details summary');
        const result = await b.read(`(()=>{
          const e=document.querySelector('#ovBatch .ov-batch-report');
          return {summary:e.firstChild.textContent,detail:e.querySelector('details[open] p')?.textContent,
            expected:I18N.tr('已处理 2/2，成功 1，失败 1'),failed:ovBatch.results.filter(r=>!r.ok)};
        })()`);
        c.equal(result.summary, result.expected, '可见报告准确显示一成功一失败');
        c.check(result.failed.length === 1 && result.failed[0].title === failedTitle
          && result.detail === failedTitle + '：' + failure.receipt.error,
          '展开的失败详情显示该目标及原生错误原文');
        await b.click('[data-ov="batch-exit"]');
        return { deletion, failure, success, report: { success: 1, failure: 1 } };
      });
    } finally { wire.stop(); }
  } },
  { id: 'sessions.navigation-native-failure', title: '原生会话缺失显示导航失败并可打开仍有效的会话', refs: ['F01', 'F04', 'R01'], mode: 'write', apps: ['opencode'], async run(c, app) {
    const missing = await c.target(app, 'navigation-missing', true), valid = await c.target(app, 'navigation-valid', true);
    const b = c.b, trace = b.traceNavigation;
    const wire = observeManagement(c, [missing]);
    b.traceNavigation = true;
    try {
      const before = await openTraced(c, missing);
      await openTraced(c, valid);
      await showPair(c, missing, valid);
      const denied = await withStaleOverview(c, missing, async () => {
        const deletion = await deleteThroughCard(c, missing, wire);
        await b.wait('globalThis.qaSessionOverviewLag.held()>0', '已收到目标缺失的新目录，原打开按钮仍可点击');
        const from = b.events.length;
        await b.click(openButton(missing), { settle: false });
        const failure = await navigation(c, from, missing, 'attachFailed');
        const rejection = await b.wait(() => wire.navigationErrors.find(e => e.socket === failure.request.socket
          && e.navigationId === failure.request.navigationId && e.sel === failure.response.sel), '真实原生导航失败原因');
        const visible = await b.wait(`(()=>{
          const card=document.querySelector(${attr(cardOf(missing))}), error=card?.querySelector('.ov-opening-error');
          if(!error?.getClientRects().length)return null;
          return {state:${projection},message:error.textContent,retry:card.querySelector('[data-ov="full"]:enabled')?.textContent.trim(),
            expectedRetry:I18N.tr('重试打开')};
        })()`, '缺失会话卡片显示失败原因和重试入口');
        c.check(failure.response.ready === false && visible.state.navigationId === failure.request.navigationId
          && !visible.state.ready && !visible.state.pending && !visible.state.conversation
          && !visible.state.thread && !visible.state.stale, '失败结算清除旧正文与等待态并留在概览');
        c.equal(rejection.reason, 'OpenCode 会话已不存在', '原生导航回执为同一会话缺失');
        c.equal(visible.message, await b.read(`I18N.tr(${attr(rejection.reason)})`), '可见错误与原生失败回执一致');
        c.equal(visible.retry, visible.expectedRetry, '失败卡片提供可用重试入口');
        return { deletion, failure: { ...failure, rejection }, message: visible.message };
      });
      const recovered = await openTraced(c, valid);
      c.check(recovered.request.navigationId > denied.failure.request.navigationId, '后续有效打开使用新的导航代次');
      return { before, denied, recovered };
    } finally { b.traceNavigation = trace; wire.stop(); }
  } },
  { id: 'sessions.navigation-late-first-screen', title: '延后真实首屏，返回同一会话后拒绝旧导航代次', refs: ['F04', 'R02', 'S06'], mode: 'write', apps: ['opencode'], async run(c, app) {
    const a = await c.target(app, 'late-first-a', true), other = await c.target(app, 'late-first-b', true);
    const b = c.b, trace = b.traceNavigation;
    await showPair(c, a, other);
    const index = b.events.length;
    const firstId = await b.read('selectedConversation.serial+1');
    const firstSelection = [app, a.window, a.thread].join('|');
    // Delay one authentic MessageEvent at the receiving tab. The handler,
    // packet, socket and generation are unchanged when it is delivered.
    await b.read(`(()=>{
      const socket=ws, original=socket.onmessage;
      let held;
      const receive=function(event){
        const m=JSON.parse(event.data);
        if(!held&&m.t==='attached'&&m.ready===true&&m.cached!==true&&m.navigationId===${firstId}
            &&m.sel===${attr(firstSelection)}&&m.chat?.thread===${attr(a.thread)}){
          held=event;return;
        }
        return original.call(this,event);
      };
      socket.onmessage=receive;
      globalThis.qaLateSessionScreen={
        held:()=>!!held&&ws===socket&&socket.onmessage===receive,
        release:()=>{
          if(socket.onmessage===receive)socket.onmessage=original;
          delete globalThis.qaLateSessionScreen;
          if(!held||ws!==socket)return null;
          const link=linkForComputerKey(currentComputer()?.key);
          const binding=link.binding, chat=lastChat, queued=queuedChat;
          const items=document.getElementById('items'), markup=items.innerHTML, inert=items.inert;
          original.call(socket,held);
          return {sameBinding:binding===link.binding,sameChat:chat===lastChat,sameQueue:queued===queuedChat,
            samePaint:items.innerHTML===markup&&items.inert===inert};
        },
      };
      return true;
    })()`);
    b.traceNavigation = true;
    try {
      await b.click(openButton(a), { settle: false });
      const first = await navigation(c, index, a);
      c.equal(first.request.navigationId, firstId, '延后的原生首屏来自第一次 A 导航');
      await b.wait(`globalThis.qaLateSessionScreen.held()&&selectedConversation.navigation?.id===${firstId}
        &&!windowReady&&!document.body.classList.contains('conv')`, '收到 A 首屏但投影仍等待');
      const secondIndex = b.events.length;
      await b.click(openButton(other), { settle: false });
      const second = await navigation(c, secondIndex, other);
      const openedB = await ready(c, other);
      c.equal(second.response.sel, openedB.sel, 'B 的新鲜首屏独立完成');
      c.equal(second.request.navigationId, openedB.navigationId, 'B 页面绑定来自同一导航回执');
      const newest = await openTraced(c, a);
      c.check(firstId < second.request.navigationId && second.request.navigationId < newest.request.navigationId
        && newest.response.sel === first.response.sel && newest.request.socket === first.request.socket,
        '旧首屏与当前 A 同连接同原生会话，仅导航代次不同');
      const released = await b.read('globalThis.qaLateSessionScreen.release()');
      c.check(released?.sameBinding && released.sameChat && released.sameQueue && released.samePaint,
        '迟到首屏保持当前连接绑定、待绘制正文和可见正文');
      await b.settled();
      c.equal((await ready(c, a)).navigationId, newest.request.navigationId, '下一次绘制仍是最新 A 首屏');
      return { first, second, newest, released };
    } finally {
      b.traceNavigation = trace;
      await b.read('globalThis.qaLateSessionScreen?.release()');
    }
  } },
  { id: 'sessions.paired-tabs-native-sync', title: '两个已配对标签同步同一原生会话并隔离另一会话', refs: ['F04', 'F07'], mode: 'generate', apps: ['opencode'], async run(c, app) {
    const targetId = c.options.targets?.opencode?.secondaryTargetId;
    const registry = c.options.registryConfig;
    if (typeof targetId !== 'string' || !targetId || !registry?.browser?.port || targetId === registry.targetId)
      throw new Unavailable('需要 --targets 登记本 Worker 专用配对配置中已经在线的第二标签 opencode.secondaryTargetId');
    const b = c.b;
    const primary = await b.wait(connectionProof, '主标签签名配对与当前物理连接');
    let second;
    try { second = await Browser.connect(registry.browser.port, targetId, c.directory, c.options.timeout); }
    catch (error) {
      if (error.message === '既有配对浏览器标签已关闭') throw new Unavailable('同一专用配对配置内找不到登记的第二标签');
      throw error;
    }
    let peer, restore = false;
    try {
      const { frameTree: { frame } } = await second.cdp.send('Page.getFrameTree');
      if (second.cdp.wsUrl === b.cdp.wsUrl || frame.url !== registry.appUrl)
        throw new Unavailable('第二标签必须是本配置中独立且已打开的正常配对入口');
      const identity = await second.read(connectionProof);
      if (!identity || identity.computer !== c.computer || identity.device !== primary.device
          || identity.origin !== primary.origin || identity.version !== primary.version
          || !identity.worker || identity.worker !== primary.worker || identity.resume === primary.resume || identity.command === primary.command)
        throw new Unavailable('第二标签没有同一身份、独立且同时在线的连接，直接重开会争用恢复归属');
      peer = new Context(second, c.options, c.directory, c.workspaceDirectory);
      await peer.start();
      restore = true;
      const a = await c.target(app, 'tabs-native-a', true), other = await c.target(app, 'tabs-native-b', true);
      c.check(a.thread !== other.thread && !samePath(a.root, other.root), '两个标签只操作本轮创建的两个原生会话');
      await second.cdp.send('Page.bringToFront');
      if (b.mobile) await second.phoneViewport();
      await peer.open(a);
      await ready(c, a, second);
      await b.cdp.send('Page.bringToFront');
      await c.open(a);
      const markerA = c.marker + '-TABS-A';
      const sentA = await c.sendGeneration(a, `只回复 ${markerA}，不调用工具。`, { complete: false });
      await second.cdp.send('Page.bringToFront');
      const replyA = await confirmedReply(c, a, markerA, sentA, second);
      await b.cdp.send('Page.bringToFront');
      await c.open(other);
      const markerB = c.marker + '-TABS-B';
      const sentB = await c.sendGeneration(other, `只回复 ${markerB}，不调用工具。`, { complete: false });
      const replyB = await confirmedReply(c, other, markerB, sentB, b);
      await second.cdp.send('Page.bringToFront');
      const isolated = await ready(c, a, second);
      c.check(await second.read(`lastChat.items.some(i=>i.i===${attr(replyA.reply)})
        &&!lastChat.items.some(i=>i.i===${attr(replyB.reply)}||i.t?.includes(${attr(markerB)}))`),
      'A 标签保留 A 的原生回复，B 的消息没有串入');
      await peer.open(other);
      c.equal((await confirmedReply(c, other, markerB, sentB, second)).reply, replyB.reply, '打开精确 B 后读到同一原生助手消息');
      const [firstEnd, secondEnd] = await Promise.all([b.read(connectionProof), second.read(connectionProof)]);
      c.check(firstEnd?.resume === primary.resume && firstEnd?.command === primary.command
        && secondEnd?.resume === identity.resume && secondEnd?.command === identity.command, '整个用例中两个原连接均未被接管或替换');
      c.check(!second.events.some(e => e.type === 'exception'), '第二标签没有未捕获页面异常');
      c.assertSingleDispatch(sentA);
      c.assertSingleDispatch(sentB);
      return { sameDevice: true, independentConnections: true, replyA, replyB, isolated };
    } finally {
      try {
        if (restore) {
          const cleanup = await peer.restore();
          c.b.steps.push({ action: 'secondary-tab-restoration', ...cleanup.restoration });
          c.cleanup.errors.push(...cleanup.errors.map(error => ({ secondaryTab: targetId, ...error })));
        }
      } finally {
        second.close();
        await b.cdp.send('Page.bringToFront');
      }
    }
  } },
  { id: 'sessions.cross-app-same-name-stress', title: '同名项目跨 Codex 和 OpenCode 往返十次保持原生归属', refs: ['F04', 'S03'], mode: 'stress', async run(c) {
    const openCode = await c.target('opencode', 'same-project-name', true);
    const codex = await c.target('codex', 'same-project-name', true);
    c.cleanupParking.set(codex, openCode);
    c.check(!samePath(openCode.root, codex.root) && openCode.project !== codex.project, '同名项目的完整路径及目录键不同');
    const catalog = await c.overview();
    c.equal(catalog.id, c.computer, '跨应用目录归属同一签名电脑');
    for (const target of [openCode, codex]) {
      const row = catalog.sessions.find(s => matchesRow(s, target));
      c.check(row && !row.host && samePath(row.workspace, target.root), '签名目录按应用和原生 ID 核对完整项目路径');
    }
    const b = c.b, trace = b.traceNavigation, visits = [];
    b.traceNavigation = true;
    try {
      return await browserDeadline(c.options.stressTimeout, '跨应用同名项目往返总时限', async () => {
        let last = await openTraced(c, openCode);
        for (let i = 0; i < 10; i++) {
          const away = await openTraced(c, codex), back = await openTraced(c, openCode);
          c.check(last.request.navigationId < away.request.navigationId && away.request.navigationId < back.request.navigationId,
            '跨应用往返的原生首屏代次递增');
          visits.push({ away, back });
          last = back;
        }
        return { trips: visits.length, projects: [openCode.root, codex.root], visits };
      });
    } finally { b.traceNavigation = trace; }
  } },
];
