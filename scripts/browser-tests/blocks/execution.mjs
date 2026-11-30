import { attr, by } from '../context.mjs';
import { Unavailable, Unsupported } from '../browser.mjs';

async function requireDevinAction(c, app, name, serviceOnly = false) {
  if (app !== 'devin') return;
  const state = await c.b.read(`lastChat?.devinActions?.[${attr(name)}] || null`);
  if (!state) throw new Unavailable('未收到当前 Devin 原生会话的操作能力回读');
  if (state.available || serviceOnly && state.supported) return;
  if (state.status === 'unsupported') throw new Unsupported(state.reason);
  throw new Unavailable(state.reason);
}

async function startGeneration(c, target, lines, marker, { capability, expectedSelection } = {}) {
  if (capability && target.app === 'devin') await requireDevinAction(c, target.app, capability, capability === 'cancel');
  if (capability && target.app !== 'devin' && !await c.b.read(`supportsCapability(${attr(capability)},false)`))
    throw new Unsupported('当前原生会话适配器未提供该操作');
  await c.b.wait('!lastChat.busy&&!lastChat.queued?.length', '上一轮原生运行与队列结束', c.options.generationTimeout);
  const receipt = await c.send(target, `不要使用工具、执行命令或修改文件。先写出 ${marker}，然后逐行输出数字 1 到 ${lines}，每个数字单独一行。`,
    { complete: false, expectedSelection });
  try {
    await c.b.wait(`lastChat?.thread===${attr(target.thread)}&&lastChat.busy`, '同一原生会话进入生成状态');
  } catch (error) {
    if (error.message.startsWith('同一原生会话进入生成状态超时'))
      throw new Unavailable('已取得原生发送回执，未捕捉到该会话进入生成状态');
    throw error;
  }
  return receipt;
}
async function generating(c, app, lines = 400, capability = '') {
  const target = await c.target(app, 'execution', true); await c.open(target);
  await startGeneration(c, target, lines, c.marker, { capability });
  return target;
}
async function enqueue(c, marker) {
  if (!await c.b.read("document.getElementById('send').getAttribute('aria-label')===I18N.tr('排队')")) throw new Unavailable('当前原生软件未提供排队入口');
  await c.draft(`只回复 ${marker}，不运行工具。`);
  const { b } = c, at = b.events.length, sel = await b.read('viewSel');
  await b.click('#send');
  const sent = await b.wait(() => b.events.slice(at).find(row => row.type === 'send' && row.sel === sel && row.when === 'queue'),
    '该会话实际发出排队请求');
  const queued = await b.wait(`lastChat.queued?.find(q=>q.t?.includes(${attr(marker)}))||null`, '队列原生接受', undefined, () => {
    const failed = b.events.slice(at).find(row => row.type === 'native-send-failed' && row.sel === sel
      && row.requestId === sent.requestId && row.operationId === sent.operationId && !row.unknown);
    return failed && Object.assign(new Error(failed.message), { kind: 'native-rejection' });
  });
  if (sel.startsWith('devin|')) {
    const receipt = await b.wait(() => b.events.slice(at).find(row => row.type === 'native-send-ack'
      && row.sel === sel && row.requestId === sent.requestId && row.operationId === sent.operationId && row.queueId === queued.id),
    '同一 Devin 排队操作返回精确原生队列 ID');
    return { ...queued, receipt };
  }
  return queued;
}
async function cursorQueueReceipt(c, target, queued, action, eventStart) {
  const matches = event => event.id === queued.id && event.action === action && event.sel?.split('|').at(-1) === target.thread;
  const request = await c.b.wait(() => c.b.events.slice(eventStart).find(event => event.type === 'cursor-queue-request' && matches(event)), 'Cursor 队列操作请求');
  const receipt = await c.b.wait(() => c.b.events.slice(eventStart).find(event => event.type === 'cursor-queue-result'
    && matches(event) && event.requestId === request.requestId), 'Cursor 同一队列操作的原生回执');
  c.check(receipt.ok, receipt.error || '同一原生队列操作得到确认');
  return { request, receipt };
}
async function stopGeneration(c, target) {
  if (await c.b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await c.b.click('#composerFold');
  await c.b.click('#stop');
  await c.b.wait("!!document.querySelector('#askOk')", '停止确认');
  await c.b.click('#askOk');
  await c.b.wait(`lastChat.thread===${attr(target.thread)}&&!lastChat.busy`, '原生停止', c.options.generationTimeout);
}
const statsId = 'execution.live-stats';
const sampleStats = '({busy:lastChat.busy,model:lastChat.model,performance:lastChat.performance,chip:document.getElementById("perfChip").textContent})';
async function startStats(c, thread) {
  const first = await c.b.wait(`lastChat?.thread===${attr(thread)}&&lastChat.busy&&lastChat.performance&&!document.getElementById('perfChip').hidden?${sampleStats}:null`, '生成中统计入口');
  const samples = [{ at: Date.now(), ...first }];
  await c.b.click('#perfChip');
  try {
    const fields = await c.b.wait("!document.getElementById('perfPanel').hidden&&[...document.querySelectorAll('#perfPanel .perf-key')].map(e=>e.textContent)", '可见的原生统计面板');
    for (const key of ['耗时', '输入 token', '输出 token', '推理 token', '模型']) {
      const label = await c.b.read(`I18N.tr(${attr(key)})`);
      c.check(fields.includes(label), '统计面板包含 ' + key);
    }
  } finally {
    if (await c.b.has('#perfPanel')) await c.b.click('#perfChip');
  }
  return samples;
}
function statsEvidence(c, thread, samples, native) {
  c.check(samples.some(row => row.model), '生成阶段存在模型名称');
  c.check(samples.some(row => row.performance), '生成阶段返回原生性能统计');
  c.check(samples.every(row => !/NaN|Infinity/.test(row.chip)), '速度展示没有无效数值');
  return { thread, samples, native, note: '记录原生提供的计数及采样时间；不把未知速度视为速度测量通过' };
}
async function navigateDuringGeneration(c, a, b, scoped = false) {
  const result = await c.open(b);
  c.equal(result.thread, b.thread, 'A 生成未阻塞 B 导航');
  if (scoped) await c.bindNavigationTarget(b);
  c.check(await c.b.read('!lastChat.busy'), '空白 B 没有沿用 A 的生成状态');
  await c.open(a);
  c.equal(await c.b.read('lastChat.thread'), a.thread, '回到生成中的 A');
  return result.elapsedMs;
}
async function tracedNavigation(c, app) {
  const b = await c.target(app, 'B', true), a = await c.target(app, 'execution', true);
  await c.ensureCurrent(a);
  await c.registerNativeSelection(a);
  const marker = c.marker + '-NAV';
  try {
    const expectedSelection = await c.verifyNativeSelection(a);
    const receipt = await startGeneration(c, a, 400, marker, { expectedSelection });
    const running = await c.b.wait(`lastChat?.thread===${attr(a.thread)}&&lastChat.busy&&lastChat.performance?.runId
      ? { id:lastChat.performance.runId, source:lastChat.performance.source, model:lastChat.performance.model } : null`, '原生运行轮次');
    const busySince = Date.now();
    c.equal(running.source, app, '运行轮次属于实际原生应用');
    await c.captureCase(statsId, () => startStats(c, a.thread));
    await c.verifyNativeSelection(a);
    const stillBusy = await c.b.read(`lastChat.busy&&lastChat.performance?.runId===${attr(running.id)}`);
    if (!stillBusy) throw new Unavailable('原生轮次已结束，未能在运行中验证导航');
    const lastBusyAt = Date.now();
    const openBMs = await navigateDuringGeneration(c, a, b, true);
    await c.verifyNativeSelection(a);
    const observed = await c.waitNativeGeneration(a, receipt, running.id, lastBusyAt, 'A 结束并同步正文');
    await c.verifyNativeSelection(a);
    await c.b.wait(`lastChat.items.some(i=>i.k==='assistant'&&i.t?.includes(${attr(marker)}))`, '同一原生轮次完成正文');
    await c.captureCase(statsId, async samples => statsEvidence(c, a.thread, [
      ...samples, { at: Date.now(), ...await c.b.read(sampleStats) },
    ], receipt.native));
    return { a: a.thread, b: b.thread, openBMs, destinationSelection: c.nativeScopes.get(b), receipt, running, busySince, observed };
  } catch (error) {
    await c.captureCase(statsId, () => { throw new Unavailable('共享原生轮次未完成：' + error.message); });
    // Context.finish stops the original owned session if it is still running.
    throw error;
  }
}
export default [
  { id: 'execution.queue-delivery', title: '排队后按顺序自然发送', refs: ['F06'], mode: 'generate', apps: ['codex', 'cursor', 'devin'], async run(c, app) {
    const target = await generating(c, app, 120, app === 'devin' ? 'queue' : ''), marker = c.marker + '-QUEUE-NATURAL', queued = await enqueue(c, marker);
    c.check(await c.b.read('lastChat.queued.length>0'), '真实队列含待发送消息');
    await c.finishGeneration(target, '排队执行完成');
    await c.b.wait(`!lastChat.busy&&!lastChat.queued?.length&&lastChat.items.some(i=>i.k==='human'&&i.t?.includes(${attr(marker)}))`, '排队后自动执行', c.options.generationTimeout);
    const count = await c.b.read(`lastChat.items.filter(i=>i.k==='human'&&i.t?.includes(${attr(marker)})).length`);
    c.equal(count, 1, '排队原文只提交一次'); c.equal(await c.b.read('text.value'), '', '排队后草稿清空');
    return { thread: target.thread, queue: queued.id };
  } },
  { id: 'execution.queue-now', title: '已排队消息立即发送并离开队列', refs: ['F06'], mode: 'generate', apps: ['codex', 'cursor', 'devin'], async run(c, app) {
    const target = await generating(c, app, 400, app === 'devin' ? 'queueNow' : ''), marker = c.marker + '-QUEUE-NOW', queued = await enqueue(c, marker);
    const previousRun = app === 'cursor' ? await c.b.read('lastChat.performance?.runId') : null;
    const events = c.b.events.length;
    const button = `#queueBar ${by('data-q', queued.id)}[data-a="send"]`;
    if (!await c.b.has(button)) await c.b.click('#queueBar [data-qfold]');
    await c.b.click(button); await c.b.click('#askOk');
    if (app === 'cursor') {
      await cursorQueueReceipt(c, target, queued, 'send', events);
      c.check(!!previousRun, '发送前已读取被打断的 Cursor 轮次');
      await c.b.wait(`lastChat.thread===${attr(target.thread)}&&lastChat.performance?.runId&&lastChat.performance.runId!==${attr(previousRun)}`,
        'Cursor 立即发送启动独立于原有运行的新轮次');
    }
    if (app === 'devin') {
      const sameQueue = row => row.id === queued.id && row.sel?.split('|').at(-1) === target.thread;
      const request = await c.b.wait(() => c.b.events.slice(events).find(row => row.type === 'devin-queue-request'
        && row.requestId && sameQueue(row)), '本次 Devin 原生队列发送请求');
      const receipt = await c.b.wait(() => c.b.events.slice(events).find(row => row.type === 'devin-queue-result'
        && row.requestId === request.requestId && sameQueue(row)), '同一队列消息的实际原生回执');
      c.check(receipt.ok && !receipt.unknown && receipt.delivered, receipt.error || '队列回执含同一原生队列 ID 的投递证据');
      c.check(await c.b.wait(`lastChat.items.some(i=>i.k==='human'${receipt.messageId ? `&&i.i===${attr(receipt.messageId)}` : ''}
        &&i.t?.includes(${attr(marker)}))`,
        '立即发送回执的消息已在同一 Devin 原生正文同步'), '确定收到同队列消息的原生正文');
    }
    await c.b.wait(`!lastChat.queued?.some(q=>q.id===${attr(queued.id)})&&lastChat.items.some(i=>i.k==='human'&&i.t?.includes(${attr(marker)}))`, '立即发送原生回执');
    c.check(await c.b.read(`!lastChat.queued?.some(q=>q.id===${attr(queued.id)})`), '立即发送从队列移除');
    await c.finishGeneration(target, '立即发送后生成完成'); return { thread: target.thread, queue: queued.id };
  } },
  { id: 'execution.stop', title: '原生生成中停止并恢复可编辑', refs: ['F06', 'F17'], mode: 'generate', apps: true, async run(c, app) {
    const target = await generating(c, app, 400, app === 'devin' ? 'cancel' : '');
    const sent = c.b.events.findLast(event => event.type === 'native-send-ack' && event.sel?.split('|').at(-1) === target.thread);
    let devinTurn;
    if (app === 'devin') {
      c.check(!!sent?.messageId, '发送已取得同一 Devin 用户消息的原生回执');
      const ready = await c.b.wait(`(()=>{
        if(lastChat?.thread!==${attr(target.thread)}||!lastChat.items.some(item=>item.k==='human'&&item.i===${attr(sent.messageId)}))
          return null;
        if(!lastChat.busy)return {ended:true};
        const state=lastChat.devinActions;
        return state?.cancel?.available&&state.turnId!=null?{turn:state.turnId}:null;
      })()`, '同一 Devin 原生轮次已可停止').catch(error => {
        if (error.message.startsWith('同一 Devin 原生轮次已可停止超时'))
          throw new Unavailable('本轮已得到原生发送回执，尚未核实同一轮次可停止');
        throw error;
      });
      if (ready.ended) throw new Unavailable('同一 Devin 原生轮次已自然结束，未发起停止');
      devinTurn = ready.turn;
    }
    const eventStart = c.b.events.length;
    await stopGeneration(c, target);
    c.equal(await c.b.read('lastChat.thread'), target.thread, '停止后仍是已确认的原生会话');
    if (app === 'codex') c.equal(await c.b.read('lastChat.run?.status'), 'stopped', 'Codex 本轮由停止操作结束');
    if (['cursor', 'devin'].includes(app)) {
      const stop = await c.b.wait(() => c.b.events.slice(eventStart).find(event => event.type === 'native-stop-result'
        && (!event.sel || event.sel.split('|').at(-1) === target.thread)), '本次原生停止回执');
      c.check(stop.ok, '原生状态回读确认停止，不能以自然结束通过');
    }
    if (app === 'opencode' && c.options.mobile) {
      const aborted = await c.b.wait(async () => {
        return (await c.isolatedOpenCodeMessages(target)).find(row => row.info?.sessionID === target.thread && row.info.parentID === sent?.messageId
          && row.info.error?.name === 'MessageAbortedError')?.info.id;
      }, '本轮原生中断证据');
      c.check(!!aborted, 'OpenCode 本轮记录明确由停止操作结束');
    }
    c.check(await c.b.read("!document.getElementById('text').disabled"), '停止后输入框可编辑');
    const next = `只回复 ${c.marker}-AFTER-STOP，不运行工具。`;
    await c.draft(next); c.equal(await c.b.read('text.value'), next, '停止后草稿可正常写入');
    const receipt = await c.send(target, next);
    c.check(receipt.native.messageId !== sent?.messageId, '停止后在同一会话有新的原生消息回执');
    return { thread: target.thread, ...(devinTurn != null && { stoppedNativeTurn: devinTurn }),
      nextNativeMessage: receipt.native.messageId };
  } },
  { id: 'execution.steer', title: '生成时立即追加的原生回执', refs: ['F06', 'F17'], mode: 'generate', apps: true, async run(c, app) {
    const target = await generating(c, app, 400, 'steer');
    if (app === 'cursor') {
      const marker = c.marker + '-STEER', queued = await enqueue(c, marker);
      if (!queued.steerRun) throw new Unavailable('当前 Cursor 原生运行未提供 Steer 追加');
      const button = `#queueBar ${by('data-q', queued.id)}[data-a="steer"]`;
      if (!await c.b.has(button)) await c.b.click('#queueBar [data-qfold]');
      const events = c.b.events.length;
      await c.b.click(button);
      const { request, receipt } = await cursorQueueReceipt(c, target, queued, 'steer', events);
      c.equal(request.runId, queued.steerRun, '请求对应队列所属的原生轮次');
      c.equal(receipt.generationId, queued.steerRun, '原生投递仍属于追加前的轮次');
      c.check(!!receipt.messageId, '收到原生已投递的消息 ID');
      await c.b.wait(`lastChat.thread===${attr(target.thread)}&&!lastChat.queued?.some(q=>q.id===${attr(queued.id)})
          &&lastChat.items.filter(i=>i.k==='human'&&i.i===${attr(receipt.messageId)}&&i.t?.includes(${attr(marker)})).length===1`,
      '同一原生追加消息已显示并离开队列');
      return { thread: target.thread, queue: queued.id, generationId: receipt.generationId, nativeMessage: receipt.messageId };
    }
    const before = app === 'devin' ? await c.b.read('lastChat.devinActions?.turnId ?? null') : null;
    const main = await c.b.read("({split:!document.getElementById('sendNow').hidden,follow:lastChat.codex?.follow,steer:document.getElementById('send').getAttribute('aria-label')===I18N.tr('立即追加')})");
    if (app === 'devin') {
      await requireDevinAction(c, app, 'steer');
      if (before == null || before === '') throw new Unavailable('没有取得追加前的 Devin 原生轮次标识');
      c.check(main.steer || main.split, 'Devin 提供当前轮次的实际追加控件');
    }
    if (!main.split && !main.steer && main.follow !== 'steer') throw new Unavailable('该原生会话未提供本轮立即追加入口');
    const receipt = await c.send(target, `收到后只回复 ${c.marker}-STEER。`, { now: main.split, complete: app !== 'devin' });
    c.check(receipt.native.messageId, '立即追加收到本轮原生消息回执');
    if (app === 'devin') {
      c.equal(await c.b.read('lastChat.devinActions?.turnId'), before, 'Devin 追加仍属于原生运行中的同一轮');
      await c.finishGeneration(target, 'Devin 轮中追加后原生运行结束');
    }
    return { thread: target.thread, native: receipt.native };
  } },
  { id: 'execution.generating-navigation', title: '生成中返回主页并切换 B 后再回 A', refs: ['F04', 'F17', 'R05', 'R06'], mode: 'generate', apps: true, async run(c, app) {
    if (c.test.schedule?.sharedRun) return tracedNavigation(c, app);
    const b = await c.target(app, 'B', true), a = await generating(c, app);
    const openBMs = await navigateDuringGeneration(c, a, b);
    await c.finishGeneration(a, 'A 结束并同步正文');
    c.check(await c.b.read('lastChat.items.length>0'), '最终原生消息仍能加载'); return { a: a.thread, b: b.thread, openBMs };
  } },
  { id: statsId, title: '生成时统计模型、计数及速度数据', refs: ['F08', 'F16', 'R11'], mode: 'generate', apps: true, async run(c, app) {
    if (c.test.schedule?.sharedRun && c.selectedCases.has(`${app}/execution.generating-navigation`))
      throw new Unavailable('未取得共享导航用例的原生轮次，保留该次原回执');
    const standalone = async () => {
      const target = await generating(c, app), deadline = Date.now() + Math.min(c.options.generationTimeout, 30000);
      const samples = await startStats(c, target.thread);
      while (Date.now() < deadline) {
        const row = await c.b.read(sampleStats);
        samples.push({ at: Date.now(), ...row });
        if (!row.busy) break;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      const evidence = statsEvidence(c, target.thread, samples);
      if (await c.b.read('lastChat.busy')) await stopGeneration(c, target);
      return evidence;
    };
    return standalone();
  } },
  { id: 'execution.commands', title: '命令补全和 compact 菜单不误提交', refs: ['F06'], mode: 'write', apps: ['codex', 'opencode'], async run(c, app) {
    const target = await c.target(app, 'commands', true); await c.open(target);
    const events = c.b.events.length;
    try {
      await c.draft('/');
      await c.b.wait("!document.getElementById('mentionBox').hidden&&document.querySelectorAll('#mentionBox .mnRow').length>0", '原生斜杠菜单');
      const rows = await c.b.read("document.getElementById('mentionBox')._rows.map(r=>({label:r.label,section:r.section}))");
      c.check(rows.length>0, '原生命令列表非空');
      const compact = rows.findIndex(row => /compact|压缩/i.test(row.label));
      c.check(compact >= 0, '菜单含原生 compact 压缩命令');
      if (app === 'opencode') {
        await c.b.click(`#mentionBox [data-mi="${compact}"]`);
        c.equal(await c.b.read('text.value.trim()'), '/compact', '选择命令后保留草稿，等用户提交');
      }
      c.equal(c.b.events.slice(events).filter(event => event.type === 'send' && event.sel?.split('|').at(-1) === target.thread).length,
        0, '只补全没有产生发送'); return { commands: rows };
    } finally { await c.draft(''); }
  } },
];
