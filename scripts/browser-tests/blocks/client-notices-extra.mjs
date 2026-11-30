import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';

async function noticeStream(c, thread) {
  // Mirror the supported signed SSE read. Only retain events about this
  // test-owned session, without body text, secrets, or unrelated device events.
  const b = c.b;
  return b.read(`(async () => {
    const route='/api/events', owner=currentComputer();
    if(owner?.id!==${attr(c.computer)}) throw new Error('通知监听电脑已切换');
    const ctl=new AbortController(), id=crypto.randomUUID(), entries=[];
    (window.__raBrowserNoticeStreams ||= new Map()).set(id,{ctl,entries});
    try {
      const headers=await entryHeaders(owner,'GET',route);
      const response=await fetch(new URL(route,owner.relay),{headers,signal:ctl.signal,cache:'no-store'});
      if(!response.ok||!response.headers.get('content-type')?.startsWith('text/event-stream')) throw Error('通知流 HTTP '+response.status);
      const decoder=new TextDecoder(), reader=response.body.getReader();
      const sample=window.__raBrowserNoticeStreams.get(id);
      sample.done=(async()=>{
        let pending='';
        while(true){
          const {value,done}=await reader.read(); if(done) return;
          pending+=decoder.decode(value,{stream:true});
          let separator;
          while((separator=pending.indexOf('\\n\\n'))!==-1){
            const raw=pending.slice(0,separator); pending=pending.slice(separator+2);
            if(!raw.startsWith('data: ')) continue;
            const e=JSON.parse(raw.slice(6));
            if(e.computer!==owner.id||e.threadId!==${attr(thread)}) continue;
            const {kind,seq,createdAt,windowId,threadId}=e;
            entries.push({kind,seq,createdAt,windowId,threadId});
          }
        }
      })().catch(error=>{if(!ctl.signal.aborted)sample.error=String(error)});
      return id;
    } catch (error) {
      ctl.abort(); window.__raBrowserNoticeStreams.delete(id); throw error;
    }
  })()`);
}

export default [
  { id: 'client.notifications-wait-stop', title: '原生等待审批与停止通知归属',
    refs: ['F09', 'F15', 'R12'], mode: 'generate', apps: ['codex'], async run(c, app) {
      const { b } = c;
      const target = await c.target(app, 'notify-approval', true);
      await c.open(target);
      const permissions = await c.menu('permission');
      const ask = permissions.find(row => !row.disabled && /^(Ask for approval|请求批准|询问批准)$/i.test(row.label));
      if (!ask) throw new Unavailable('自有原生会话未提供请求批准模式');
      if (!ask.checked) {
        await b.click(`#sheet [data-kind="permission"]${by('data-label', ask.label)}`);
        await b.wait('!modelSwitchRequest', '本会话原生权限设置回执');
        c.check((await c.menu('permission')).some(row => row.label === ask.label && row.checked), '原生只对本轮会话切换到请求批准');
      }
      await b.dismiss();
      const id = await noticeStream(c, target.thread);
      const stream = `window.__raBrowserNoticeStreams.get(${attr(id)})`;
      const prompt = c.marker + '-NOTIFY-APPROVAL';
      try {
        const started = Date.now();
        const sent = await c.send(target, `此测试只验证 ${prompt} 的原生审批等待。请向用户请求一次运行只读命令 printf '${prompt}' 的原生权限，理由包含该标记，等待用户处理。若原生审批接口未提供，仅回复 NO_NATIVE_APPROVAL 并结束。不要访问网络或改文件。`, { complete: false });
        // Overview keeps the signed link alive but stops viewing the native
        // conversation, so the watcher's real notification is eligible.
        await b.home();
        const waiting = await b.wait(`(() => {
          const s=${stream}; if(s.error) throw new Error(s.error);
          const waiting=s.entries.find(e=>e.kind==='waiting'&&e.createdAt>=${started});
          return waiting||s.entries.find(e=>e.kind==='done'&&e.createdAt>=${started})||null;
        })()`, '本轮等待审批或原生完成通知', c.options.generationTimeout);
        if (waiting.kind !== 'waiting') throw new Unavailable('原生模型完成且未提供审批等待样本');
        await c.open(target);
        const approvals = await b.read(`(lastChat?.questions?.requests||[]).filter(r=>/approval|permission/i.test(r.id||'')&&
          JSON.stringify(r).includes(${attr(prompt)})).map(({id})=>id)`);
        if (approvals.length !== 1) throw new Unavailable('真实等待通知没有对应本轮标记的原生权限请求，不能视为审批已覆盖');
        c.equal(waiting.threadId, target.thread, '等待审批通知属于真实原生线程');
        const stopAt = Date.now();
        c.check(await b.read('lastChat.busy'), '停止前本轮真实轮次仍在运行');
        await c.stopOwnedRun(target);
        const end = await b.wait(`${stream}.entries.find(e=>e.kind==='end'&&e.createdAt>=${stopAt}&&e.seq>${waiting.seq})`, '停止后同线程新的终止通知');
        c.equal(end.threadId, target.thread, '停止后的通知仍属于同一线程');
        c.equal(end.windowId, waiting.windowId, '停止通知和审批通知的原生窗口一致');
        c.check(await b.read(`lastChat?.thread===${attr(target.thread)}&&!lastChat.busy`), '停止后重新读到本轮原生非运行状态');
        return { request: approvals[0], native: sent.native, waiting, end, delivery: 'signed-notification-stream' };
      } finally {
        await b.read(`(async()=>{const item=${stream};item?.ctl.abort();await item?.done;window.__raBrowserNoticeStreams.delete(${attr(id)});})()`);
      }
    } },
];
