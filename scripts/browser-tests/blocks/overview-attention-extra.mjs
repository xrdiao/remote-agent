import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';
import { assertOverviewPaint, makeOverviewObserver } from '../overview-state-checks.mjs';
import { withWire } from './models-extra.mjs';

const statusButton = value => `#ovSummary ${by('data-v', value)}`;
const requestButton = (id, n) => `#qnBar ${by('data-request', id)}${by('data-action', n)}`;
const question = { prefix: 'async:', waiting: 'q:', actions: ['Skip'], badge: '问题' };
const approval = { prefix: 'approval:', waiting: 'approval', actions: ['decline', 'cancel'], badge: '待确认' };
const terminalCards = {
  stopped: { badge: '已停止', group: '需要你', state: 'err' },
  error: { badge: '执行失败', group: '需要你', state: 'err' },
  unknown: { badge: '状态待确认', group: '状态待确认', state: 'unknown' },
};

function chatScope(target, sel) {
  return `(authed&&windowReady&&!selectedConversation.navigation&&!chatStale&&viewSel===${attr(sel)}
    &&currentComputer()?.id===${attr(target.comp)}&&lastChat?.thread===${attr(target.thread)})`;
}

function missingSample(message, prerequisite = 'codex-native-sample') {
  return Object.assign(new Unavailable(message), { prerequisite, kind: 'native-sample' });
}

async function ownBackend(c, app, slot) {
  const target = await c.target(app, slot, true);
  await c.ensureCurrent(target);
  const { sel, window } = await c.nativeSelection(target);
  if (window !== 'backend') throw missingSample('需要独立 Codex 后台会话及可核对的原生轮次 ID');
  return { target, sel, scope: chatScope(target, sel) };
}

async function sendOnce(c, wire, { target, sel }, prompt) {
  const since = wire.mark();
  const receipt = await c.sendGeneration(target, prompt, { complete: false });
  const ack = await wire.operation(since, request => request.t === 'send' && request.sel === sel
    && request.requestId === receipt.native.requestId, 'sent', 'Codex 原生发送');
  const turn = ack.result.turnId;
  c.check(!!turn && ack.result.messageId === receipt.native.messageId && ack.operationId === receipt.native.operationId,
    '签名发送回执匹配原生消息与轮次');
  c.assertSingleDispatch(receipt);
  return { receipt, turn };
}

async function enablePlan(c, scope) {
  const { b } = c;
  if (await b.read(`${scope}&&lastChat.codex?.plan`)) return;
  if (await b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await b.click('#composerFold');
  await b.click('#add');
  if (!await b.has('#sheet [data-add="plan"]')) throw missingSample('独立 Codex 会话没有原生 Plan 模式入口');
  await b.click('#sheet [data-add="plan"]');
  await b.wait(`${scope}&&lastChat.codex?.plan===true`, '当前独立会话的原生 Plan 模式回读');
}

async function enableAsk(c, target) {
  const mode = 'Ask for approval';
  const choices = await c.menu('permission');
  const ask = choices.find(row => row.label === mode && !row.disabled);
  if (!ask) throw missingSample('独立 Codex 会话没有原生手动审批模式');
  if (!ask.checked) {
    await c.verifyNativeSelection(target);
    await c.b.click(`#sheet [data-kind="permission"]${by('data-label', mode)}`);
    await c.b.wait('!menuPending&&!modelSwitchRequest', '独立会话的手动审批设置回执');
    c.check((await c.menu('permission')).some(row => row.label === mode && row.checked), '原生权限菜单回读手动审批');
  }
  await c.b.dismiss();
}

async function nativeRequest(c, scope, turn, marker, branch) {
  const label = '本轮带标记的 Codex 原生请求';
  const outcome = await c.b.wait(`(()=>{
    if(!${scope}||lastChat.run?.id!==${attr(turn)})return null;
    const request=lastChat.questions?.requests?.find(row=>row.id.startsWith(${attr(branch.prefix)})
      &&row.text.includes(${attr(marker)})${branch === approval ? "&&row.text.includes('printf')&&!row.submitOnly&&!row.fields?.length" : ''});
    if(request)return {id:request.id,buttons:request.buttons.map(button=>button.label),chatWaiting:lastChat.waiting};
    return lastChat.busy?null:{ended:lastChat.run.status};
  })()`, label, c.options.generationTimeout).catch(error => {
    if (error.message.startsWith(label + '超时')) throw missingSample('规定时间内没有获得本轮带标记的真实请求');
    throw error;
  });
  if (outcome.ended) throw missingSample(`原生轮次已进入 ${outcome.ended}，期间未观察到指定请求`);
  return outcome;
}

async function projectObserver(c, target) {
  const card = await c.reveal(target);
  return { card, observer: makeOverviewObserver(c, target, card) };
}

async function showState(c, target, view, stage, nativeMatches, { badge, group, state }) {
  const { b } = c, { card, observer } = view;
  const words = await b.read(`[ovT(${attr(badge)}),ovT(${attr(group)})]`);
  await b.position(`${card} > .ov-state .ov-badge`);
  const snapshot = await observer.observe(stage, nativeMatches, value => value.scope === target.project
    && !value.conversation && value.card?.visible && value.card.badge === words[0]
    && value.card.divider?.split(' · ')[0] === words[1] && value.card.state === state);
  assertOverviewPaint(c, snapshot, state);
  return snapshot;
}

async function applyFilter(c, target, observer, filter, nativeMatches, included) {
  await c.b.click(statusButton(filter));
  await c.b.wait(`document.querySelector(${attr(statusButton(filter))})?.getAttribute('aria-pressed')==='true'`, `概览选中 ${filter} 筛选`);
  return observer.observe(`filter/${filter}`, nativeMatches, value => value.scope === target.project && !value.conversation
    && value.filter === filter && Boolean(value.card) === included);
}

async function waitingCard(c, target, view, matches, badge) {
  const rendered = await showState(c, target, view, 'paint/waiting', matches, { badge, group: '需要你', state: 'wait' });
  c.check(rendered.waitingCount >= 1, '项目待处理统计包含该会话');
  const included = await applyFilter(c, target, view.observer, 'wait', matches, true);
  c.check(included.waitingCount >= 1, '待处理筛选下的统计包含该会话');
  await applyFilter(c, target, view.observer, 'run', matches, false);
  await applyFilter(c, target, view.observer, 'total', matches, true);
  return { rendered, included };
}

async function waitingCase(c, app, branch) {
  const isQuestion = branch === question;
  const source = await ownBackend(c, app, isQuestion ? 'overview-question' : 'overview-approval');
  const { b } = c, { target, sel, scope } = source;
  await c.registerNativeSelection(target);
  if (isQuestion) await enablePlan(c, scope);
  else {
    if (await b.read(`${scope}&&lastChat.codex?.plan`)) throw missingSample('审批样本需要可调用原生命令的常规模式');
    await enableAsk(c, target);
  }
  const marker = `${c.marker}-${isQuestion ? 'QUESTION' : 'APPROVAL'}`;
  const prompt = isQuestion
    ? `只调用一次原生 request_user_input，问题正文写「${marker} 请选择」，提供 QA_ONE、QA_TWO、QA_THREE 选项。收到工具结果后直接结束，不执行命令或改文件。`
    : `仅尝试使用原生 exec_command 调用 printf '%s\\n' '${marker}'。调用必须设置 sandbox_permissions 为 require_escalated，审批说明带上 ${marker}。等待批准或拒绝。拒绝后直接结束，不重试，不执行其他命令，不修改文件或访问网络。`;
  return withWire(b, async wire => {
    const { receipt, turn } = await sendOnce(c, wire, source, prompt);
    const request = await nativeRequest(c, scope, turn, marker, branch);
    const [threadId, turnId, requestId] = JSON.parse(request.id.slice(branch.prefix.length));
    c.check(threadId === target.thread && turnId === turn && requestId != null, '原生请求 ID 对应独立会话、原轮次和请求');
    const native = { ...request, requestId, turn, selection: sel };
    b.steps.push({ action: 'overview-native-request', ...native });

    const view = await projectObserver(c, target);
    const sameWaitingTurn = row => row?.known && row.run?.id === turn && !!row.waiting;
    const ready = await view.observer.observe('native/waiting', sameWaitingTurn, state => state.scope === target.project && !state.conversation);
    if (isQuestion) c.check(String(ready.native.waiting).startsWith(branch.waiting), '原生问题的目录等待键为 q:');
    else c.equal(ready.native.waiting, branch.waiting, '原生审批的目录等待键为 approval');
    const waiting = row => sameWaitingTurn(row) && (isQuestion ? String(row.waiting).startsWith(branch.waiting) : row.waiting === branch.waiting);
    const { rendered, included } = await waitingCard(c, target, view, waiting, branch.badge);
    c.equal(rendered.totalCount, 1, '概览统计范围精确限定独立项目');
    c.equal(rendered.waitingCount, 1, '独立项目只有本轮这一条待处理会话');
    c.equal(included.waitingCount, rendered.waitingCount, '待处理筛选保留独立项目统计');
    c.equal(rendered.runningCount, 0, '等待中的原生轮次只计入待处理统计');

    const actionLabel = branch.actions.find(label => request.buttons.includes(label));
    if (!actionLabel) throw missingSample(`真实请求缺少本轮需要的 ${branch.actions.join(' / ')} 入口`);
    const action = request.buttons.indexOf(actionLabel);
    await b.click(`${view.card} [data-ov="full"]`);
    await b.wait(`${scope}&&lastChat.run?.id===${attr(turn)}&&lastChat.questions?.requests?.some(r=>r.id===${attr(request.id)})`,
      '从同一张卡片打开原生会话后同一请求仍在');
    const since = wire.mark();
    await b.click(requestButton(request.id, action));
    const ack = await wire.operation(since, row => row.t === 'codexRequest' && row.sel === sel && row.id === request.id && row.n === action,
      'questionDone', `原生 ${actionLabel}`);
    c.check(ack.result.ok === true && !ack.result.unknown && !ack.result.advanced && !ack.result.selectionOnly, '同一原生请求确认处理');
    await b.wait(`${scope}&&lastChat.run?.id===${attr(turn)}&&!lastChat.questions?.requests?.some(r=>r.id===${attr(request.id)})`,
      '原生线程移除已处理的请求');
    await c.reveal(target);
    const cleared = await view.observer.observe('paint/cleared', row => row?.known && row.run?.id === turn && !row.waiting,
      state => state.scope === target.project && !state.conversation && state.card && state.card.state !== 'wait' && state.waitingCount === 0);
    c.equal(cleared.waitingCount, 0, '处理后卡片与统计同时移除等待状态');
    c.assertSingleDispatch(receipt);
    return { thread: target.thread, receipt, native, resolution: { action: actionLabel, operationId: ack.operationId,
      requestId: ack.request.requestId, ok: ack.result.ok }, snapshots: view.observer.snapshots };
  });
}

function terminalMatches(turn, status) {
  return row => row?.run?.id === turn && row.run.status === status && !row.busy && !row.waiting
    && (status === 'unknown' || row.known === true);
}

async function terminalCard(c, target, view, turn, status, matches = terminalMatches(turn, status)) {
  const rendered = await showState(c, target, view, `paint/${status}`, matches, terminalCards[status]);
  c.check(rendered.unread?.runId !== turn, '同一轮次未被显示为成功完成未读');
  await applyFilter(c, target, view.observer, 'run', matches, false);
  await applyFilter(c, target, view.observer, 'wait', matches, false);
  await applyFilter(c, target, view.observer, 'total', matches, true);
  return view.observer.snapshots;
}

async function nativeStop(c, app, entry = 'composer') {
  const { b } = c, source = await ownBackend(c, app, 'overview-stop');
  const { target, sel, scope } = source;
  if (await b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await b.click('#composerFold');
  return withWire(b, async wire => {
    const { receipt, turn } = await sendOnce(c, wire, source,
      `不要运行工具或修改文件。先输出 ${c.marker}-STOP，再逐行输出从 1 到 800 的所有整数，每行一个。`);
    const sameTurn = `${scope}&&lastChat.run?.id===${attr(turn)}`;
    const running = `${sameTurn}&&lastChat.busy&&lastChat.run.status==='running'&&!lastChat.waiting`;
    const sample = await b.wait(`${sameTurn}&&lastChat.run`, '同一发送回执的原生轮次');
    b.steps.push({ action: 'overview-native-run-before-stop', selection: sel, run: sample });
    if (!await b.read(running)) throw missingSample('原生轮次已结束或进入等待，未获得可停止的运行样本');
    let stopSelector = '#stop';
    if (entry === 'card') {
      const card = await c.expand(target);
      stopSelector = card + ' [data-ov-control="stop"] #stop';
      await b.wait(`document.querySelector(${attr(stopSelector)})?.getClientRects().length`, '总览卡片挂载当前原生会话的实际停止控件');
      if (!await b.read(running)) throw missingSample('卡片停止控件就绪前原生任务已结束或进入等待');
    }
    await b.click(stopSelector, { settle: false });
    if (!await b.read(running)) throw missingSample('确认停止前，原生轮次已离开运行状态');
    const since = wire.mark();
    await b.click('#askOk', { settle: false });
    const sent = await wire.request(since, row => row.t === 'stop' && row.sel === sel && row.operationId, '同一独立会话的停止操作');
    const { operationId } = sent.message;
    b.steps.push({ action: 'overview-native-stop-request', selection: sel, turn, operationId });
    const settled = await wire.reply(since, sent, row => row.t === 'operation' && row.kind === 'stop' && row.id === operationId
      && row.sel === sel && row.done, '原停止操作的回执');
    const rejection = settled.events.find(({ message }) => message.t === 'status' && message.ok === false)?.message;
    c.check(!settled.unknown && !rejection, rejection?.msg || '原停止操作收到明确回执');
    const stopped = await b.wait(`${sameTurn}&&!lastChat.busy&&lastChat.run`, '同一轮次读回原生停止终态', c.options.generationTimeout);
    if (stopped.status === 'completed') throw missingSample('停止请求抵达前原生任务已自然完成');
    c.equal(stopped.status, 'stopped', '原生轮次明确停止');
    b.steps.push({ action: 'overview-native-stopped', selection: sel, run: stopped, operationId });
    const view = await projectObserver(c, target);
    const snapshots = await terminalCard(c, target, view, turn, 'stopped');
    c.assertSingleDispatch(receipt);
    return { entry, thread: target.thread, receipt, stopped, operationId, snapshots };
  });
}

// Each failure/unknown/stopped entry under --targets <app>.overviewAttention is
// { "owned": true, "thread": "native thread ID", "root": "signed workspace path", "runId": "original turn ID" }.
// A waiting entry uses the exact signed waitingKey and can also bind a runId.
// Register an operator-owned QA thread on the paired computer. Opening the
// conversation can reconcile unknown or acknowledge stopped, so only read Overview.
async function declaredSample(c, app, slot, status = slot) {
  const registration = `--targets ${app}.overviewAttention.${slot}`;
  const sample = c.options.targets?.[app]?.overviewAttention?.[slot];
  const waiting = status === 'waiting', keyField = waiting ? 'waitingKey' : 'runId';
  const isText = value => typeof value === 'string' && !!value.trim();
  if (sample?.owned !== true || ![sample.thread, sample.root, sample[keyField]].every(isText)
      || waiting && sample.runId !== undefined && !isText(sample.runId))
    throw missingSample(`需要 ${registration} 显式登记自有 QA 样本（owned、thread、root、${keyField}）`, registration);
  const { b } = c, { thread, root, runId, waitingKey } = sample;
  const matches = waiting ? row => row?.known === true && row.waiting === waitingKey && (!runId || row.run?.id === runId)
    : terminalMatches(runId, status);
  const signed = await b.read(`(async()=>{
    const entry=ovList.find(e=>e.id===${attr(c.computer)}&&e.c&&!e.foreign);
    if(!entry)return {problem:'缺少当前电脑的配对目录'};
    const result=await ovRead(entry.c,entry.c.relay);
    if(result.data?.id!==entry.id)return {problem:'签名目录不可读或电脑身份不一致'};
    const rows=result.data.sessions.filter(r=>r.app===${attr(app)}&&r.threadId===${attr(thread)}&&!r.host&&r.workspace===${attr(root)});
    if(rows.length!==1)return {problem:'签名目录中没有唯一的已登记 QA 会话'};
    const row=rows[0];
    return {computer:entry.id,projectId:row.projectId,directoryAt:result.data.now,run:row.run,known:row.statusKnown,
      busy:row.busy,waiting:row.waiting,dormant:row.dormant};
  })()`);
  b.steps.push({ action: 'overview-signed-sample', registration, thread, expectedRun: runId, expectedWait: waitingKey, ...signed });
  if (signed.problem || signed.dormant || !matches(signed))
    throw missingSample(`${registration} 缺少当前 ${status} 样本：${signed.problem || (signed.dormant ? '项目未打开' : '已登记会话没有所需的原生状态')}`, registration);
  const project = `${signed.computer}|${signed.projectId}`;
  const target = { app, comp: signed.computer, thread, root, project, key: `${project}|${thread}`, host: '' };
  if (status === 'stopped' && await b.read(`ovStoppedSeen[${attr(target.key)}]===${attr(runId)}`))
    throw missingSample(`${registration} 的停止轮次已在当前配对浏览器中读过`, registration);
  const view = await projectObserver(c, target);
  c.equal(target.project, project, '目录及卡片匹配同一已登记 QA 项目');
  const stillCurrent = (row, observation) => {
    if (!(observation.directoryAt >= signed.directoryAt)) return false;
    if (!matches(row)) throw missingSample(`${registration} 的样本在概览刷新时已离开 ${status} 分支`, registration);
    return true;
  };
  if (waiting) await waitingCard(c, target, view, stillCurrent, waitingKey.startsWith(question.waiting) ? question.badge : approval.badge);
  else await terminalCard(c, target, view, runId, status, stillCurrent);
  return { registration, thread, runId, signed, snapshots: view.observer.snapshots };
}

export default [
  { id: 'overview.waiting-approval', title: '原生审批在概览显示待确认', refs: ['F03', 'F09'], mode: 'generate', apps: ['codex'],
    run: (c, app) => waitingCase(c, app, approval) },
  { id: 'overview.waiting-question', title: '原生提问在概览显示问题', refs: ['F03', 'F09'], mode: 'generate', apps: ['codex'],
    run: (c, app) => waitingCase(c, app, question) },
  { id: 'overview.native-stop', title: '原生停止在概览显示已停止', refs: ['F03', 'F06'], mode: 'generate', apps: ['codex'], run: nativeStop },
  { id: 'overview.card-stop', title: '卡片直接停止后的同一原生回执和总览状态', refs: ['F03', 'F06'], mode: 'generate', apps: ['codex'],
    run: (c, app) => nativeStop(c, app, 'card') },
  { id: 'overview.native-failure', title: '已登记原生失败在概览显示执行失败', refs: ['F03', 'F09'], mode: 'read', apps: true,
    run: (c, app) => declaredSample(c, app, 'failure', 'error') },
  { id: 'overview.native-unknown', title: '已登记原生未知轮次在概览显示状态待确认', refs: ['F03', 'F09'], mode: 'read', apps: true,
    run: (c, app) => declaredSample(c, app, 'unknown') },
  { id: 'overview.native-waiting-sample', title: '已登记原生等待在概览显示对应徽标', refs: ['F03', 'F09'], mode: 'read', apps: true,
    run: (c, app) => declaredSample(c, app, 'waiting') },
  { id: 'overview.native-stop-sample', title: '已登记原生停止在概览显示已停止', refs: ['F03', 'F06'], mode: 'read', apps: true,
    run: (c, app) => declaredSample(c, app, 'stopped') },
];
