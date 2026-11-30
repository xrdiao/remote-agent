import { attr } from '../context.mjs';
import { Unavailable } from '../browser.mjs';

const conditions = (b, offline) => b.cdp.send('Network.emulateNetworkConditions', {
  offline, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
});

async function restored(c, target, draft) {
  const { b } = c;
  await b.wait(`authed&&ws?.readyState===1&&windowReady&&lastChat?.thread===${attr(target.thread)}
    &&currentComputer()?.id===${attr(target.comp)}&&!selectedConversation.navigation&&!chatStale`, '真实重连及新鲜首屏');
  c.equal(await b.read('text.value'), draft, '还原到同一会话并保留本轮草稿');
}

async function showComposer(b) {
  if (await b.read("document.querySelector('#composerFold')?.getAttribute('aria-expanded')==='false'"))
    await b.click('#composerFold');
}

function sentTimeline(b) {
  const previous = b.cdp.handlers.get('Network.webSocketFrameSent'), rows = [];
  b.cdp.on('Network.webSocketFrameSent', event => {
    previous?.(event);
    const wire = event.response.payloadData, start = wire.indexOf('\n');
    if (event.response.opcode !== 1 || start < 0) return;
    try {
      const { t, sel, requestId, operationId, pendingIds, ids } = JSON.parse(wire.slice(start + 1));
      if (['send', 'operationLookup'].includes(t)) rows.push({ t, sel, requestId, operationId, pendingIds, ids });
    } catch { /* unrelated frame */ }
  });
  return { rows, close() {
    if (previous) b.cdp.on('Network.webSocketFrameSent', previous);
    else b.cdp.handlers.delete('Network.webSocketFrameSent');
  } };
}

export default [
  { id: 'connection.cache-version-recovery', title: '真实旧版页面升级后保留配对并回收旧缓存',
    refs: ['F01', 'F15', 'F20', 'R12'], mode: 'read', async run(c) {
      const proof = c.b.officialPageTransition, before = proof?.before, after = proof?.after;
      if (!before || !after || before.controller?.version !== before.version
          || Number(before.version.slice(1)) >= Number(after.version.slice(1)))
        throw new Unavailable('本次正式 Worker 没有真实正在执行的旧版 PWA 样本。只复用已保留的旧版正常配对标签');
      const signed = proof.beforeIdentity;
      if (signed?.signed !== 200 || !signed.expectedDeviceMatches || signed.computer !== c.computer)
        throw new Unavailable('旧版页面尚未取得正式 Worker 的同一签名配对证明');
      c.equal(before.active?.version, before.version, '刷新前的浏览器确实运行旧版 Service Worker');
      c.check(before.cacheVersions.includes(before.version), '刷新前有真实旧版预缓存');
      c.equal(after.controller?.version, after.version, '正式新页面与激活的 Worker 同版本');
      c.equal(after.cacheVersions.join(','), after.version, '同一作用域只保留新版缓存');
      c.check(!proof.resources.mismatches.length, '正式新缓存内的资源哈希匹配冻结构建');
      c.check(proof.afterIdentity.signed === 200 && proof.afterIdentity.expectedDeviceMatches
        && proof.afterIdentity.computer === signed.computer, '跨版本刷新保留原设备签名和电脑身份');
      return { before, after, computer: proof.afterIdentity.computer, hashes: proof.resources.hashes };
    } },
  { id: 'connection.offline-draft', title: '浏览器断网时保留草稿且不派发，恢复原会话',
    refs: ['F01', 'F06', 'R12', 'S06'], mode: 'write', apps: true, async run(c, app) {
      const { b } = c, target = await c.target(app, 'offline-draft', true);
      await c.open(target);
      await showComposer(b);
      const draft = c.marker + '-OFFLINE-DRAFT', start = b.events.length;
      await c.draft(draft);
      try {
        await conditions(b, true);
        // Chrome's per-tab fault control does not close every existing
        // WebSocket. Close this owned page's real socket, leaving reconnect offline.
        await b.read(`(() => {
          if(lastChat?.thread!==${attr(target.thread)}||currentComputer()?.id!==${attr(c.computer)}) throw Error('断线目标已切换');
          if(ws?.readyState===WebSocket.OPEN) ws.close(1000,'RAQA offline');
          return true;
        })()`);
        await b.wait('!navigator.onLine&&!authed&&ws?.readyState!==1', '本页真实断网，已有连接已断开');
        c.equal(await b.read('text.value'), draft, '未连接时保留原草稿');
        const disabled = await b.read("document.querySelector('#send').disabled");
        if (!disabled) {
          await b.click('#send');
          await b.wait("!pendingSends.size&&document.getElementById('msg').textContent.trim()", '断线发送有明确结果且没有待派发操作');
        }
        c.check(!b.events.slice(start).some(row => row.type === 'send'), '断网期间未发出任何原生发送请求');
        return { thread: target.thread, disabled, requestSent: false };
      } finally {
        await conditions(b, false);
        await restored(c, target, draft);
        c.check(await b.read(`!lastChat.items.some(i=>i.k==='human'&&i.t?.includes(${attr(draft)}))`), '重连未产生离线草稿对应的原生用户消息');
        await c.draft('');
      }
    } },
  { id: 'connection.unknown-send-resume', title: '原生发送回执与断线交叉时只核对原操作',
    refs: ['F01', 'F06', 'R12', 'S06'], mode: 'generate', apps: ['codex'], async run(c, app) {
      const { b } = c, target = await c.target(app, 'unknown-send', true);
      await c.open(target);
      await showComposer(b);
      await c.registerNativeSelection(target);
      const selection = c.nativeScopes.get(target), prompt = c.marker + '-ONCE';
      const text = `仅回复 ${prompt}，不使用工具，不改文件。`;
      await c.draft(text);
      const wire = sentTimeline(b);
      const events = b.events.length;
      // Timing fixture: observe and withhold the real matching receipt, then
      // break this tab's wire. It never fabricates application messages.
      const fixture = await b.read(`(() => {
        const socket=ws, original=socket?.onmessage, key=crypto.randomUUID();
        if(!authed||typeof original!=='function'||viewSel!==${attr(selection)}
          ||currentComputer()?.id!==${attr(c.computer)}) throw Error('连接归属已变化');
        const proof={socket,original};
        (window.__raBrowserReceiptGates ||= new Map()).set(key,proof);
        const close=()=>{proof.unknown=pendingSends.get(proof.receipt?.requestId)?.state||''};
        socket.addEventListener('close',close,{once:true});
        proof.release=()=>{socket.onmessage=original;socket.removeEventListener('close',close);};
        socket.onmessage=function(event){
          let row;
          try {row=JSON.parse(event.data)} catch {return original.call(this,event);}
          const receipts=row.t==='operation'?row.events?.map(e=>e.message)||[]:[row];
          const accepted=receipts.find(r=>r.t==='sent'&&r.messageId&&!r.queueId&&r.sel===${attr(selection)}
            &&pendingSends.get(r.requestId)?.text===${attr(text)});
          if(!accepted) return original.call(this,event);
          proof.receipt={requestId:accepted.requestId,operationId:row.t==='operation'?row.id:null,sel:accepted.sel,messageId:accepted.messageId};
          proof.release=()=>{socket.onmessage=original;}; // keep the close observation
          socket.onmessage=original;
          socket.close(1000,'RAQA native receipt withheld');
        };
        return key;
      })()`);
      const pageProof = `window.__raBrowserReceiptGates.get(${attr(fixture)})`;
      try {
        await b.click('#send', { settle: false });
        const request = await b.wait(() => wire.rows.find(row => row.t === 'send' && row.sel === selection && row.operationId), '本轮真实签名派发');
        const dispatch = { events, selection, confirmed: false };
        c.phaseDispatches.set(target, dispatch);
        const state = await b.wait(`(() => {
          const p=${pageProof};return p?.receipt&&p.unknown!==undefined?{receipt:p.receipt,unknown:p.unknown}:null;
        })()`, '真实原生 ACK 到达断线边界', c.options.timeout,
          () => b.events.slice(events).find(row => row.type === 'native-send-failed' && row.requestId === request.requestId && !row.unknown)
            ? new Error('原生明确拒绝本轮发送') : null);
        if (state.unknown !== 'unknown')
          throw new Unavailable('本次压测中聊天快照先核对了发送结果，未获得真实未知状态窗口');
        c.equal(state.receipt.requestId, request.requestId, '被截留的真实 ACK 精确对应原请求');
        if (state.receipt.operationId) c.equal(state.receipt.operationId, request.operationId, '断线前原生回执属于原操作');
        const matching = await b.wait(`(()=>{
          if(!authed||ws?.readyState!==1||!windowReady||chatStale||selectedConversation.navigation
            ||lastChat?.thread!==${attr(target.thread)}||viewSel!==${attr(selection)}||currentComputer()?.id!==${attr(target.comp)}
            ||ws===${pageProof}.socket||pendingSends.has(${attr(request.requestId)})) return null;
          const messages=lastChat.items.filter(i=>i.k==='human'&&i.t?.includes(${attr(prompt)})).map(i=>i.i);
          return messages.length ? messages : null;
        })()`, '恢复实际连接后同一线程出现本轮原生用户消息');
        c.equal(matching.length, 1, '未知结果恢复后只有一条原生用户消息');
        const originalRequest = wire.rows.filter(row => row.t === 'send' && row.sel === selection);
        c.equal(originalRequest.length, 1, '重连没有重复派发原输入');
        const lookup = wire.rows.find(row => row.t === 'operationLookup' && [...row.pendingIds || [], ...row.ids || []].includes(request.operationId));
        const acks = b.events.slice(events).filter(row => row.type === 'native-send-ack' && row.requestId === request.requestId && row.sel === selection
          && row.messageId === state.receipt.messageId);
        const recoveredAck = acks.length > 1;
        c.check(!!lookup || recoveredAck, '恢复沿原操作查询或再次收到同一原生回执');
        dispatch.confirmed = true;
        await c.finishGeneration(target, '本轮原生生成完成');
        const finalMessages = await b.read(`lastChat.items.filter(i=>i.k==='human'&&i.t?.includes(${attr(prompt)})).map(i=>i.i)`);
        c.equal(JSON.stringify(finalMessages), JSON.stringify(matching), '原生收尾后仍只有同一条用户消息');
        return { request, receipt: state.receipt, lookup, recoveredAck, messageIds: finalMessages };
      } finally {
        wire.close();
        await b.read(`(()=>{const gate=${pageProof};gate?.release();window.__raBrowserReceiptGates.delete(${attr(fixture)});})()`);
      }
    } },
];
