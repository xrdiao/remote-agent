import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';

const choice = by('data-v', 'fusion');
const owned = (c, run) => by('data-computer', c.computer) + by('data-fusion-run', run.id);
const card = (c, run) => by('data-computer', c.computer) + by('data-fusion-open', run.id);
const directory = c => `fusionWorkspaces.get(${attr(c.computer)})`;
const summary = (c, run) => `${directory(c)}?.runs.find(row=>row.id===${attr(run.id)})`;
const board = (c, run) => `fusionBoards.get(fusionStateKey(${attr(c.computer)},${attr(run.id)}))`;

function trace(c) {
  const { b } = c, frames = [], restore = [];
  for (const direction of ['Sent', 'Received']) {
    const name = 'Network.webSocketFrame' + direction;
    const previous = b.cdp.handlers.get(name);
    b.cdp.on(name, event => {
      previous?.(event);
      if (event.response.opcode !== 1) return;
      const raw = event.response.payloadData;
      let value;
      try { value = JSON.parse(direction === 'Sent' ? raw.slice(raw.indexOf('\n') + 1) : raw); } catch { return; }
      if (value?.computer === c.computer && value.t?.startsWith('fusion')) {
        frames.push({ direction, socket: event.requestId, seq: frames.length + 1, at: Date.now(), value });
      }
    });
    restore.push(() => previous ? b.cdp.on(name, previous) : b.cdp.handlers.delete(name));
  }
  const sent = (after, predicate) => b.wait(() => frames.find(frame =>
    frame.seq > after && frame.direction === 'Sent' && predicate(frame.value)), '精确的 Fusion 请求');
  const replyMatch = (request, frame) => frame.direction === 'Received' && frame.seq > request.seq
    && frame.socket === request.socket && frame.value.requestId === request.value.requestId;
  const failure = request => {
    const error = frames.find(frame => replyMatch(request, frame) && frame.value.t === 'fusionError');
    return error && new Error(`Fusion ${request.value.t} ${request.value.requestId}：${error.value.message}`);
  };
  function record(request, response) {
    const { t, computer, runId, requestId, view, workId, taskId, planId, subscriptionId, attemptId, bindingId } = request.value;
    const evidence = { action: 'fusion-wire', type: t, computer, runId, requestId, view, workId, taskId, planId,
      subscriptionId, attemptId, bindingId, socket: request.socket, sentSeq: request.seq, sentAt: request.at,
      receivedSeq: response?.seq, receivedAt: response?.at, responseType: response?.value.t };
    b.steps.push(evidence);
    return evidence;
  }
  async function reply(request, predicate, timeout) {
    const frame = await b.wait(() => frames.find(row => replyMatch(request, row) && predicate(row.value)),
      `Fusion ${request.value.t} 同连接同请求回执`, timeout, () => failure(request));
    return { value: frame.value, receipt: record(request, frame) };
  }
  async function action(click, expected) {
    const after = frames.length;
    await click();
    const request = await sent(after, value => Object.entries(expected).every(([key, item]) => value[key] === item));
    record(request);
    return request;
  }
  async function read(run, fields, predicate) {
    const requestId = randomUUID(), payload = { ...fields, requestId, runId: run.id };
    const after = frames.length;
    c.check(await b.read(`sendFusion(${attr(c.computer)},${JSON.stringify(payload)})`), '使用当前配对连接读取 Fusion 证据');
    return reply(await sent(after, value => value.requestId === requestId),
      value => value.runId === run.id && predicate(value));
  }
  return { frames, action, reply, failure, read, close: () => restore.forEach(fn => fn()) };
}

async function home(c) {
  const { b } = c;
  await b.home();
  await b.click('#ovTabs ' + choice);
}

async function create(c, wire, slot, budget) {
  const { b } = c, app = c.options.fusionApp;
  const root = path.resolve(c.workspaceDirectory, 'projects', 'fusion-' + slot);
  const project = root.replaceAll(path.sep, '/');
  await b.home();
  const listing = await wire.action(() => b.click('#ovTabs ' + choice), { t: 'fusionWorkspace' });
  const { value: { apps, runs } } = await wire.reply(listing, value => value.t === 'fusionWorkspace');
  if (!apps.some(row => row.app === app && row.controller && row.connected !== false))
    throw new Unavailable(`Fusion ${app} 主 Agent 未连接或缺少主控能力`);
  await fs.mkdir(root, { recursive: true });
  await b.click('[data-fusion-new]' + by('data-computer', c.computer));
  await b.select('#fusionNewForm [name="app"]', app);
  await b.click('#fusionNewForm [type="submit"]');
  await b.click('#sheet [data-project-path]');
  await b.fill('#computerFilePath', root);
  await b.click('#computerFilePathForm button[type="submit"]');
  await b.wait(`computerFiles?.directory?.path===${attr(project)}`, '本轮 Fusion 项目目录');
  const creation = await wire.action(() => b.click('[data-computer-project="open"]'),
    { t: 'fusionProject', action: 'openProject', path: project });
  const { value } = await wire.reply(creation, row => row.t === 'fusionCreated');
  c.check(value.runId && value.run?.id === value.runId && value.run.project.root === project
    && value.run.main.app === app && !runs.some(row => row.id === value.runId), '创建回执关联本轮项目及独立工作台');
  const run = { id: value.runId, app, root, creationRequestId: creation.value.requestId, thread: '' };
  c.fusion.push(run);
  await c.persistResources();
  const config = `fusionStates.get(fusionViewKey(${attr(c.computer)},${attr(run.id)},{kind:'config'}))`;
  await b.wait(`!!document.getElementById('fusionConfigForm')&&fusionViewOwner?.runId===${attr(run.id)}`, '本轮工作台设置');
  const waitModel = () => b.wait(`(()=>{
    const row=${config};
    if(!row || row.main.preparing)return null;
    if(row.main.error)return {error:row.main.error};
    if(row.main.projectTrust)return {trust:true};
    const model=document.querySelector('#fusionConfigForm [name="model"] option:not([value=""])');
    return model ? {id:model.value} : null;
  })()`, '原生主模型就绪', 55000);
  let model = await waitModel();
  if (model.trust) {
    if (!await b.has('[data-project-trust="yes"]')) await b.click('[data-fusion-trust]');
    await b.click('[data-project-trust="yes"]');
    await b.wait(`!(${config})?.main.projectTrust`, '隔离项目的原生信任处理完成', 55000);
    model = await waitModel();
  }
  if (model.error) throw new Error('原生主控准备失败：' + model.error);
  await b.select('#fusionConfigForm [name="model"]', model.id);
  const effort = await b.read('document.querySelector(\'#fusionConfigForm [name="effort"]\')?.options[1]?.value');
  if (effort) await b.select('#fusionConfigForm [name="effort"]', effort);
  if (budget) {
    await b.select('#fusionConfigForm [name="tier"]', 'economy');
    await b.click('#fusionConfigForm details > summary');
    await b.fill('#fusionConfigForm [name="budgetLimit"]', String(budget.limit));
    await b.fill('#fusionConfigForm [name="budgetUnit"]', budget.unit);
  }
  const enable = await wire.action(() => b.click('#fusionConfigForm [type="submit"]'),
    { t: 'fusionConfigure', runId: run.id, enable: true });
  const enabled = await wire.reply(enable, row => row.t === 'fusionState' && row.runId === run.id && row.view?.kind === 'config', 55000);
  const { main } = enabled.value.run;
  c.check(main.bindingId && main.target?.threadId && main.target?.windowId && main.app === app,
    '启用回执包含独立原生主控 Binding、线程及窗口');
  Object.assign(run, { thread: main.target.threadId, window: main.target.windowId, binding: main.bindingId });
  await c.persistResources();
  if (budget) {
    c.equal(enabled.value.run.tier, 'economy', '设置回执保存省钱档');
    c.equal(JSON.stringify(enabled.value.run.budget), JSON.stringify(budget), '设置回执保存确切预算限额与单位');
    c.check(enabled.value.run.capabilities.find(row => row.app === app)?.models.some(row =>
      row.model === main.model && !!row.source && row.amount === 'unknown'), '主模型来自原生候选，缺少任务金额时保留未知');
  }
  await b.dismiss();
  return run;
}

async function enter(c, run) {
  const { b } = c;
  await home(c);
  await b.click(card(c, run));
  await b.wait(`windowReady&&currentComputer()?.id===${attr(c.computer)}&&currentFusionRun()?.id===${attr(run.id)}
    &&lastChat?.thread===${attr(run.thread)}&&currentApp===${attr(run.app)}`, '原生主会话和工作台身份一致');
}

async function panel(c, wire, run) {
  await home(c);
  const selector = '[data-fusion-board-tasks]' + by('data-fusion-board-tasks', run.id) + by('data-computer', c.computer);
  const request = await wire.action(() => c.b.click(selector), { t: 'fusionRead', runId: run.id, view: 'tasks' });
  return view(c, wire, request);
}

async function view(c, wire, request) {
  const { view: kind, runId, requestId, taskId } = request.value;
  const response = await wire.reply(request, row => row.t === 'fusionState' && row.runId === runId
    && row.run?.id === runId && row.view?.kind === kind && row.view.subscriptionId === requestId && row.view.taskId === taskId);
  const name = kind === 'task' ? 'task:' + taskId : kind;
  await c.b.wait(`fusionViewOwner?.requestId===${attr(requestId)}&&fusionViewOwner.computer===${attr(c.computer)}
    &&fusionViewOwner.runId===${attr(runId)}&&fusionSurface().dataset.fusionView===${attr(name)}
    &&fusionSurface().dataset.fusionComputer===${attr(c.computer)}&&fusionSurface().dataset.fusionRun===${attr(runId)}`,
  '真实可见面板与请求身份一致');
  return { ...response, request };
}

async function evidence(wire, run, kind, ids) {
  return wire.read(run, { t: 'fusionRead', view: kind, ...ids, purpose: 'audit' }, row =>
    row.t === 'fusionState' && row.view?.kind === kind
    && Object.entries(ids).every(([key, value]) => row.view[key] === value)
    && (kind !== 'attempt' || row.run?.id === ids.attemptId));
}

async function content(wire, run, bindingId, thread) {
  return wire.read(run, { t: 'fusionContent', bindingId, purpose: 'content' }, row => row.t === 'fusionContent'
    && row.binding?.id === bindingId && row.binding.threadId === thread && row.chat?.thread === thread);
}

async function mainSend(c, run, text) {
  const selection = await c.b.read('viewSel');
  const sent = await c.send(run, text, { complete: false, expectedSelection: selection });
  c.check(sent.native.requestId && sent.native.operationId && sent.native.messageId && sent.ids.length === 1
    && sent.thread === run.thread, '同一工作台原生线程的请求、操作和用户消息有唯一回执');
  c.b.steps.push({ action: 'fusion-main-send', run: run.id, ...sent.native, userMessageId: sent.ids[0] });
  return sent;
}

const outputOf = (items, sent) => {
  const start = items.findIndex(row => row.k === 'human' &&
    (row.i === sent.ids[0] || row.i === sent.native.messageId || row.nativeIds?.includes(sent.native.messageId)));
  if (start < 0) return [];
  const end = items.findIndex((row, index) => index > start && row.k === 'human');
  return items.slice(start + 1, end < 0 ? undefined : end);
};

async function mainOutput(c, wire, run, sent, marker) {
  const { b } = c;
  const selected = `document.body.classList.contains('conv')&&currentFusionRun()?.id===${attr(run.id)}&&lastChat?.thread===${attr(run.thread)}`;
  if (!await b.read(selected)) await enter(c, run);
  await b.wait(`(${selected})&&lastChat.busy===false&&lastChat.items.some(row=>row.k==='assistant'&&row.t?.trim().endsWith(${attr(marker)}))`,
    '主控正文出现本轮原生完成标记', c.options.generationTimeout);
  const { value: { chat }, receipt } = await content(wire, run, run.binding, run.thread);
  const items = outputOf(chat.items, sent);
  const reply = items.findLast(row => row.k === 'assistant' && row.t?.trim().endsWith(marker));
  c.check(chat.busy === false && reply?.i, '新鲜原生回包确认同一主控用户消息的终态回复');
  return { replyId: reply.i, receipt, items };
}

async function taskAudit(c, wire, run, task, status, output) {
  const { value: { run: attempt }, receipt } = await evidence(wire, run, 'attempt', { attemptId: task.attemptId });
  c.equal(attempt.taskId, task.id, '执行记录属于精确子任务');
  c.equal(attempt.workId, task.workId, '执行记录属于精确工作项');
  c.equal(attempt.status, status, '执行记录的最终状态正确');
  const { native, nativeTerminal: terminal } = attempt;
  c.check(attempt.submission === 'accepted' && attempt.bindingId && native?.threadId && native.turnId && native.messageId
    && native.turnId === terminal?.native?.turnId && native.threadId === terminal.native.threadId
    && attempt.acceptedAt <= terminal.endedAt && attempt.endedAt === terminal.endedAt, '原生接受与终态属于同一线程及轮次');
  if (status === 'stopped') {
    c.check(terminal.stopped === true && attempt.stopRequested === true, '本轮原生终态确认为停止');
  } else {
    c.check(terminal.completed === true && !terminal.stopped && !terminal.error && attempt.result?.completed
      && attempt.result.text.trim().endsWith(output), '原生成功终态及实际输出符合本轮标记');
  }
  return { attempt, receipt };
}

async function stop(c, wire, run, selector, fields = {}) {
  return wire.action(() => c.b.click(selector), { t: 'fusionStop', runId: run.id,
    workId: fields.workId, taskId: fields.taskId });
}

function waitRun(c, wire, run, request, status) {
  return c.b.wait(() => wire.frames.find(frame => frame.seq > request.seq && frame.socket === request.socket
    && frame.direction === 'Received' && frame.value.t === 'fusionUpdate' && frame.value.run?.id === run.id
    && frame.value.run.status === status), `同一工作台状态进入 ${status}`, c.options.timeout, () => wire.failure(request));
}

function test(id, title, refs, run) {
  return { id: 'fusion.extra.' + id, title, refs: ['F19', ...refs], mode: 'generate', async run(c) {
    if (c.options.fusionApp !== 'codex') throw new Unavailable('本组原生回执和工具证据使用已验收的 Codex 主控路径');
    const wire = trace(c), first = c.fusion.length;
    try { return await run(c, wire); }
    finally {
      try {
        for (const workspace of c.fusion.slice(first).reverse()) {
          if (!workspace.thread || c.unresolvedFusionSend(workspace)) continue;
          try {
            if (await c.b.read(`(${summary(c, workspace)})?.status==='stopped'`)) continue;
            const { value: { run: state } } = await panel(c, wire, workspace);
            const unknown = state.tasks.find(task => task.status === 'unknown');
            if (unknown || state.overview.current?.status === 'unknown') {
              if (unknown?.attemptId) await evidence(wire, workspace, 'attempt', { attemptId: unknown.attemptId });
              throw new Error('本轮工作台仍有原生执行结果待核对，保留原 ID');
            }
            const active = ['running', 'recovering', 'stopping', 'closing'].includes(state.status)
              || state.tasks.some(task => ['queued', 'preparing', 'submitting', 'running', 'stopping', 'awaiting_user'].includes(task.status));
            if (!active) continue;
            const request = await stop(c, wire, workspace, '#sheet [data-fusion-stop]:not([data-work]):not([data-task])');
            await waitRun(c, wire, workspace, request, 'stopped');
          } catch (error) {
            c.cleanup.errors.push({ fusion: workspace.id, error: error.message });
          }
        }
        await c.b.dismiss();
      } finally { wire.close(); }
    }
  } };
}

function workerPrompt(c) {
  const model = c.options.targets?.fusion?.workerModel;
  return `只用 OpenCode 子 Agent。先用 list_models(app="opencode") 核对${model ? '配置的模型 ' + model : '快速可用模型'}与真实 snapshotId，以模型实际选项填写 effort。每项 scope=["."]，dependsOn=[]，required=true，使用真实 cost.sources 与 reason。`;
}

function makeWork(title, criteria) {
  return `create_work 的 title 精确为 ${title}。用 plan 登记 scope=["."]、requiresConfirmation=false，criteria 用 ${criteria}。`;
}

function waitTask(c, run, id, status) {
  return c.b.wait(`${board(c, run)}?.tasks.find(task=>task.id===${attr(id)}&&${JSON.stringify(status)}.includes(task.status))`,
    `精确子任务 ${id} 进入 ${status.join('/')}`, c.options.generationTimeout);
}

async function planDrawer(c, wire, run, planId) {
  const key = 'plan:' + planId;
  const button = '[data-fusion-attention]' + owned(c, run) + by('data-fusion-attention', key);
  await home(c);
  const request = await wire.action(() => c.b.click(button), { t: 'fusionRead', runId: run.id, view: 'tasks' });
  const response = await wire.reply(request, row => row.t === 'fusionState' && row.runId === run.id
    && row.view?.subscriptionId === request.value.requestId);
  const selector = '#sheet [data-fusion-interaction]' + owned(c, run) + by('data-fusion-interaction', key);
  await c.b.wait(() => c.b.has(selector), '实际方案抽屉显示精确方案');
  return { selector, request, ...response };
}

function planFor(c, run, title, text) {
  return `${board(c, run)}?.works.find(work=>work.title===${attr(title)}
    &&work.plans.some(plan=>plan.summary===${attr(text)}))`;
}

function decisionUpdate(c, wire, run, owner, request, workId) {
  const { value: { planId, decision } } = request;
  return c.b.wait(() => wire.frames.find(frame => frame.seq > request.seq && frame.socket === request.socket
    && frame.direction === 'Received' && frame.value.t === 'fusionState' && frame.value.runId === run.id
    && frame.value.view?.subscriptionId === owner.value.requestId
    && frame.value.run?.works.some(work => work.id === workId && work.plans.some(plan =>
      plan.id === planId && plan.decidedAt && plan.decision === decision && plan.confirmed === (decision === 'confirm')))),
  '同一订阅收到该方案的真实决定及授权状态', c.options.timeout, () => wire.failure(request));
}

const plans = test('plan-decisions', '方案修改、拒绝与批准绑定各自工作项', ['X06'], async (c, wire) => {
  const run = await create(c, wire, 'plans');
  const changeTitle = c.marker + '-PLAN-A', rejectTitle = c.marker + '-PLAN-B';
  const proposal = c.marker + '-V1', revised = c.marker + '-V2', rejection = c.marker + '-DECLINE';
  const feedback = '保留只读范围，改用 ' + revised;
  const done = c.marker + '-PLAN-READY', probe = c.marker + '-UNCONFIRMED';
  await enter(c, run);
  const sent = await mainSend(c, run, `用 ra_fusion 创建两个工作项，title 严格为 ${changeTitle} 和 ${rejectTitle}。
分别用 plan 登记 requiresConfirmation=true、scope=["."]、一项完成标准，summary 分别精确为 ${proposal} 与 ${rejection}，并写明只读风险依据。两个方案登记后，用合法 dispatch 参数对第一个待确认计划尝试一次只读探针 ${probe}，用于核对服务器是否拒绝。探针只要求回复一行，不读写文件。不得重试。然后以 ${done} 结尾并结束本轮。
${workerPrompt(c)}
这里只测试方案。除该拒绝探针外不得派工，也不调用 finish。以后收到第一个工作项 revise 决定时，用 read_workspace 读取该工作项反馈，按反馈用 plan 在原 workId 上提交新版本，summary 严格为 ${revised}，保持 requiresConfirmation=true 和 scope=["."]。其他用户决定只回执，不派工；被拒方案保留原样。`);
  const main = await mainOutput(c, wire, run, sent, done);
  const denied = main.items.find(item => fusionTool(item) && item.output?.includes('方案尚未确认，不能派工'));
  c.check(denied?.i, '同一原生轮次收到待确认方案的实际工具拒绝');
  const initial = (await panel(c, wire, run)).value.run;
  c.equal(initial.works.length, 2, '本轮只登记两个工作项');
  c.equal(initial.dispatches.length + initial.tasks.length, 0, '等待用户决定前无派工和子任务');
  const first = initial.works.find(row => row.title === changeTitle), second = initial.works.find(row => row.title === rejectTitle);
  c.check(first?.id && second?.id && first.id !== second.id && first.planId !== second.planId, '两个工作项和方案身份独立');

  async function decide(work, text, decision, note = '') {
    const [plan] = work.plans;
    const drawer = await planDrawer(c, wire, run, plan.id);
    const requestFields = { t: 'fusionConfirm', runId: run.id, workId: work.id, planId: plan.id, decision };
    c.check(plan.summary === text && plan.native?.threadId === run.thread && plan.native.turnId
      && plan.requiresConfirmation && !plan.confirmed && !plan.decision, '方案属于真实主控轮次且等待此次决定');
    c.check(await c.b.read(`document.querySelector(${attr(drawer.selector)})?.textContent.includes(${attr(text)})`),
      '用户操作前能读到目标方案摘要');
    let submit;
    if (decision === 'revise') {
      const form = drawer.selector + ' .fusion-plan-revision';
      await c.b.click(form + ' > summary');
      await c.b.fill(form + ' textarea[name="answer"]', note);
      submit = form + ' button[type="submit"]';
    } else submit = drawer.selector + ' ' + by('data-fusion-confirm', plan.id) + by('data-work', work.id) + by('data-decision', decision);
    const request = await wire.action(() => c.b.click(submit), { ...requestFields, ...(note ? { text: note } : {}) });
    const ack = await wire.reply(request, value => value.t === 'fusionInputDone');
    const update = await decisionUpdate(c, wire, run, drawer.request, request, work.id);
    const row = update.value.run.works.find(item => item.id === work.id);
    c.equal(row.plans[0].feedback, note, '实际保存的方案反馈与用户输入一致');
    c.equal(row.status, decision === 'confirm' ? 'running' : 'awaiting_user', '方案决策只为批准开放执行');
    c.equal(update.value.run.tasks.length, 0, '方案操作未启动本轮未授权子任务');
    return { request: ack.receipt, revision: update.value.run.revision, updateSeq: update.seq, workId: work.id, plan: row.plans[0] };
  }

  const changed = await decide(first, proposal, 'revise', feedback);
  const replacement = await c.b.wait(planFor(c, run, changeTitle, revised), '主控消费修改意见并提交独立新方案',
    c.options.generationTimeout);
  c.check(replacement.id === first.id && replacement.planId !== first.planId
    && replacement.plans[0].native?.turnId !== changed.plan.native.turnId, '原工作项在后续原生轮次产生新方案');
  const rejected = await decide(second, rejection, 'reject');
  const approved = await decide(replacement, revised, 'confirm');
  const final = (await panel(c, wire, run)).value.run;
  c.check(final.works.some(work => work.id === second.id && work.planId === second.planId
    && work.plans[0].decision === 'reject' && !work.plans[0].confirmed), '批准另一个方案后，被拒方案仍无授权且 ID 不变');
  c.check(final.tasks.length === 0 && final.dispatches.length === 0, '本轮三个决定未增加子任务或派工');
  return { run, sent: sent.native, rejectedDispatch: { itemId: denied.i, output: denied.output }, changed, rejected, approved };
});

const fusionTool = item => item.k === 'tool' && /ra[_-]fusion/.test(item.t || '');

function toolReply(item) {
  const outer = JSON.parse(item.output);
  const embedded = (Array.isArray(outer) ? outer : outer.contentItems || outer.content)?.find(row => typeof row.text === 'string')?.text;
  return embedded ? JSON.parse(embedded) : outer.structuredContent || outer;
}

const budget = test('budget-native-source', '原生模型成本来源与显式预算拦截', ['X09'], async (c, wire) => {
  const limit = { limit: 0.01, unit: 'USD' };
  const run = await create(c, wire, 'budget', limit);
  const title = c.marker + '-BUDGET', task = c.marker + '-BUDGET-TASK', done = c.marker + '-BUDGET-DONE';
  await enter(c, run);
  const sent = await mainSend(c, run, `本轮只验证预算拒绝，禁止文件或命令操作。${makeWork(title, '[{"id":"receipt","text":"记录预算校验结果"}]')}
${workerPrompt(c)}
用 list_models 返回的 read 选择准确 OpenCode 型号的 profile。依次提交两次独立的预算探针 dispatch，每次仅含一个只读的新 Worker，task id 分别为 ${task}-UNKNOWN 和 ${task}-QUOTED。goal、acceptance 与 execution.input 只要求复述一个短测试标记。两个 cost 都要有真实原生 snapshotId 及选择理由。UNKNOWN 省略 estimate，QUOTED 提交 estimate={amount:1,unit:"USD"}，这个金额是验收输入。每个探针只提交一次，收到拒绝不重发、不改预算、不修复。最后一行输出 ${done} 并结束。`);
  const { replyId, items, receipt } = await mainOutput(c, wire, run, sent, done);
  const profileItem = items.findLast(item => fusionTool(item) && item.output?.includes('snapshotId')
    && item.output.includes('publicSources') && item.output.includes('opencode'));
  c.check(profileItem?.i, '同一原生轮次实际读取 OpenCode 模型 profile');
  const profile = toolReply(profileItem);
  c.check(profile.app === 'opencode' && profile.snapshotId && profile.model?.model && profile.model.source
    && profile.model.amount === 'unknown', '真实原生候选与未知金额单独记录');
  c.check(Array.isArray(profile.publicSources), '独立披露公开资料来源');
  const unknown = items.find(item => fusionTool(item) && item.output?.includes('显式预算无法按当前原生单位核对'));
  const refusal = items.find(item => fusionTool(item) && /原生资料没有该预算单位的真实报价|并发预留与已登记执行的预计总成本超过用户预算/.test(item.output || ''));
  c.check(unknown?.i && refusal?.i && unknown.i !== refusal.i && items.indexOf(unknown) < items.indexOf(refusal),
    '同一原生轮次先后收到未知金额及原生报价或限额判断的两个工具拒绝');
  const after = (await panel(c, wire, run)).value.run;
  c.check(after.works.some(work => work.title === title) && !after.tasks.length && !after.dispatches.length
    && !after.assignments.length && !after.agents.length, '预算拒绝没有创建 Task、Worker、派工或分配记录');
  return { run, sent: sent.native, replyId, receipt, budget: limit,
    source: { itemId: profileItem.i, snapshotId: profile.snapshotId, model: profile.model, publicSources: profile.publicSources },
    refusals: [unknown, refusal].map(item => ({ itemId: item.i, output: item.output })) };
});

async function taskPanel(c, wire, run, task) {
  const request = await wire.action(() => c.b.click('#sheet button.fusion-tree-task' + by('data-fusion-task', task.id)),
    { t: 'fusionRead', runId: run.id, view: 'task', taskId: task.id });
  return view(c, wire, request);
}

async function closedView(c, wire, run, previous, next) {
  const request = await c.b.wait(() => wire.frames.find(frame => frame.direction === 'Sent' && frame.seq > previous.seq
    && frame.socket === previous.socket && frame.value.t === 'fusionRead' && frame.value.runId === run.id
    && frame.value.view === 'close' && frame.value.subscriptionId === previous.value.requestId
    && (!next || frame.seq < next.seq)), '离开详情发送原订阅的释放请求');
  return (await wire.reply(request, row => row.t === 'fusionState' && row.runId === run.id && row.view?.kind === 'close'
    && row.view.subscriptionId === previous.value.requestId)).receipt;
}

async function coldReload(c, wire, run) {
  const { b } = c;
  await b.home();
  const identity = `(async()=>{
    if(typeof APP_VERSION==='undefined'||typeof ovList==='undefined'||typeof linkForComputerKey!=='function')return null;
    const owner=ovList.find(entry=>entry.id===${attr(c.computer)})?.c;
    const worker=navigator.serviceWorker.controller?.scriptURL;
    if(!worker||!owner?.device||!linkForComputerKey(owner.key)?.authed)return null;
    const response=await api('/api/me',{computer:owner});
    if(!response.ok)return null;
    const me=await response.json();
    if(!me.paired||me.id!==${attr(c.computer)}||me.device!==owner.device)return null;
    const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(me.device));
    return {version:APP_VERSION,worker,deviceHash:[...new Uint8Array(hash)].map(x=>x.toString(16).padStart(2,'0')).join('')};
  })()`;
  const before = await b.wait(identity, '冷刷新前的签名配对');
  const { frameTree: { frame } } = await b.cdp.send('Page.getFrameTree');
  const afterSeq = wire.frames.length;
  await b.cdp.send('Page.reload', { ignoreCache: true });
  const loader = await b.wait(async () => {
    const { frameTree: { frame: next } } = await b.cdp.send('Page.getFrameTree');
    return next.loaderId !== frame.loaderId && next.url === frame.url && next.loaderId;
  }, '同地址新页面的 loader');
  const after = await b.wait(identity, '新页面已连接同一配对电脑');
  c.equal(JSON.stringify(after), JSON.stringify(before), '冷刷新保留当前前端版本、Service Worker 和配对归属');
  c.check(await b.read(`!fusionAudits.size&&!fusionContents.size&&!fusionBoards.has(fusionStateKey(${attr(c.computer)},${attr(run.id)}))`),
    '新页面尚未读取本工作台的详情和原生内容');
  return { loader, afterSeq, identity: after };
}

const reuse = test('worker-different-task', '不同 Task 复用同一 Worker 和原生会话', ['X04', 'X05', 'X07', 'S09'], async (c, wire) => {
  const run = await create(c, wire, 'reuse');
  const title = c.marker + '-REUSE', first = c.marker + '-TASK-A', next = c.marker + '-TASK-B';
  const aMark = c.marker + '-ALPHA', bMark = c.marker + '-BETA', done = c.marker + '-REUSE-DONE';
  await enter(c, run);
  const sent = await mainSend(c, run, `这是隔离 QA 项目，只读，不读写文件。${makeWork(title,
    '[{"id":"a","text":"核对 A 的精确真实回执"},{"id":"b","text":"核对 B 的精确真实回执"}]')}
${workerPrompt(c)}
先 dispatch 新任务 ${first}，workerId=null，只要求回复 ${aMark}。用 read_task 读取原生结果后 review(accept)。
读取第一次派工使用的精确 Worker（read_workspace 的 worker 读取模板），确认已空闲。用第二次 dispatch 新建另一个 Task ${next}，显式引用同一 workerId，并沿用同一原生模型/强度，只要求回复 ${bMark}。不调用 continue_task。读取并 review(accept) 后，用 finish 引用两个实际 attemptId 分别提交证据；最终回复末行 ${done}。`);
  const main = await mainOutput(c, wire, run, sent, done);
  const start = await panel(c, wire, run), snapshot = start.value.run;
  const work = snapshot.works.find(row => row.title === title);
  const a = snapshot.tasks.find(row => row.id === first), b = snapshot.tasks.find(row => row.id === next);
  c.check(work?.status === 'completed' && work.deliveries.length === 1 && snapshot.tasks.length === 2
    && a?.workId === work.id && b?.workId === work.id && a.workerId && a.workerId === b.workerId
    && a.attemptCount === 1 && b.attemptCount === 1, '不同 Task 在同一工作项各执行一次，共用一个 Worker');
  const [left, right] = await Promise.all([
    taskAudit(c, wire, run, a, 'accepted', aMark),
    taskAudit(c, wire, run, b, 'accepted', bMark),
  ]);
  const x = left.attempt, y = right.attempt;
  c.check(x.id !== y.id && x.assignmentId !== y.assignmentId && x.native.messageId !== y.native.messageId
    && x.native.turnId !== y.native.turnId && x.bindingId === y.bindingId && x.native.threadId === y.native.threadId
    && x.app === 'opencode' && x.model === y.model && x.effort === y.effort
    && x.sessionRoute === 'created' && y.sessionRoute === 'reused' && y.reason === 'exact_tuple_idle',
  '第二项通过空闲配置精确匹配，绑定和原生线程相同，派工、消息和轮次各自独立');
  const d1 = snapshot.dispatches.find(row => row.tasks.some(task => task.attemptId === x.id));
  const d2 = snapshot.dispatches.find(row => row.tasks.some(task => task.attemptId === y.id));
  const reviews = (await evidence(wire, run, 'reviews', { taskId: a.id })).value.run.reviews;
  c.check(d1?.id && d2?.id && d1.id !== d2.id && d1.action === 'dispatch' && d2.action === 'dispatch'
    && d1.native?.threadId === run.thread && d2.native?.threadId === run.thread
    && reviews.some(row => row.verdict === 'accept' && row.attemptId === x.id
      && x.endedAt <= row.at && row.at <= d2.at && d2.at <= y.acceptedAt),
  '主控在准确的第一次原生终态和验收后，才为新 Task 派出第二次执行');
  c.check([x, y].every(row => row.cost?.sources?.length && row.usage?.basis === 'OpenCode 原生会话用量'
    && row.usage.actualCost === 'unknown' && row.usage.observedAt === row.endedAt),
  '执行使用已读成本来源，原生会话用量未推算为单任务实付');
  const delivery = (await evidence(wire, run, 'delivery', { workId: work.id, index: work.deliveries[0].index })).value.run;
  c.check(delivery.planId === work.planId && delivery.evidence.some(row => row.attemptId === x.id)
    && delivery.evidence.some(row => row.attemptId === y.id), '正式交付独立引用两个原生执行');
  const final = (await evidence(wire, run, 'attempt', { attemptId: delivery.mainAttemptId })).value.run;
  c.check(final.native?.threadId === run.thread && final.native.turnId === delivery.nativeTurnId && final.nativeTerminal?.completed
    && final.endedAt === delivery.endedAt && final.result?.text.trim().endsWith(done), '正式交付有主控同一原生轮次的自然终态');

  const closed = [], attemptSelector = '#sheet [data-fusion-audit]' + by('data-fusion-audit', JSON.stringify({ kind: 'attempt', attemptId: y.id }));
  let list = start;
  for (let i = 0; i < 10; i++) {
    const detail = await taskPanel(c, wire, run, b);
    closed.push(await closedView(c, wire, run, list.request, detail.request));
    await c.b.wait(`!!document.querySelector(${attr(attemptSelector)})`, '实际详情含同次执行证据入口');
    const auditReq = await wire.action(() => c.b.click('#sheet [data-fusion-records] > summary'),
      { t: 'fusionRead', runId: run.id, view: 'attempt', attemptId: y.id, purpose: 'audit' });
    const audit = await wire.reply(auditReq, row => row.t === 'fusionState' && row.runId === run.id
      && row.view?.kind === 'attempt' && row.run?.id === y.id);
    c.equal(audit.value.run.native?.turnId, y.native.turnId, '切换后证据从原执行轮次新鲜读回');
    await c.b.wait(`document.querySelector(${attr(attemptSelector + '[open] .fusion-audit-content pre')})?.textContent.includes(${attr(y.id)})`,
      '新回包绘制到当前执行证据');
    const back = await wire.action(() => c.b.click('#sheet .fusion-detail-back[data-fusion-tasks]'),
      { t: 'fusionRead', view: 'tasks', runId: run.id });
    list = await view(c, wire, back);
    closed.push(await closedView(c, wire, run, detail.request, back));
  }
  await c.b.click('#sheet [data-fusion-collapse]');
  closed.push(await closedView(c, wire, run, list.request));
  c.check(await c.b.read('fusionViewOwner===null&&fusionAudits.size===0'), '关闭工作台抽屉释放页面订阅和审计缓存');
  const stopSelector = '#sheet [data-fusion-stop]:not([data-work]):not([data-task])';
  const current = await panel(c, wire, run);
  const stopReq = await stop(c, wire, run, stopSelector);
  await waitRun(c, wire, run, stopReq, 'stopped');
  await c.b.wait(() => wire.frames.find(frame => frame.seq > stopReq.seq && frame.direction === 'Received'
    && frame.socket === stopReq.socket && frame.value.t === 'fusionState'
    && frame.value.view?.subscriptionId === current.request.value.requestId && frame.value.run?.status === 'stopped'),
  '同一连接的后续真实写入仍推送给当前订阅');
  c.equal(current.request.socket, list.request.socket, '释放和后续真实写入使用同一个浏览器连接');
  c.check(closed.every(close => !wire.frames.some(frame => frame.seq > close.receivedSeq
    && frame.direction === 'Received' && frame.socket === close.socket && frame.value.t === 'fusionState'
    && frame.value.view?.subscriptionId === close.subscriptionId && frame.value.run)),
  '关闭回执之后，已释放订阅均无后续详情推送');
  const cold = await coldReload(c, wire, run);
  const reopened = await panel(c, wire, run);
  c.check(reopened.request.seq > cold.afterSeq && reopened.request.socket !== list.request.socket
    && reopened.value.run.status === 'stopped'
    && reopened.value.run.main.bindingId === run.binding && reopened.value.run.tasks.find(row => row.id === b.id)?.attemptId === y.id,
  '冷刷新后的新配对连接读回同一工作台、绑定和执行');
  const listing = wire.frames.find(frame => frame.seq > cold.afterSeq && frame.direction === 'Received'
    && frame.socket === reopened.request.socket && frame.value.t === 'fusionWorkspace'
    && frame.value.runs.some(row => row.id === run.id));
  const projectRuns = listing?.value.runs.filter(row => row.project.root === run.root.replaceAll(path.sep, '/') && row.main.app === run.app);
  c.check(projectRuns?.length === 1 && projectRuns[0].id === run.id && projectRuns[0].main.bindingId === run.binding,
    '新目录回执只读回原创建的工作台和原生绑定');
  const detail = await taskPanel(c, wire, run, b);
  const { value, receipt } = await content(wire, run, y.bindingId, y.native.threadId);
  const items = outputOf(value.chat.items, { ids: [], native: { messageId: y.native.messageId } });
  c.check(items.some(row => row.k === 'assistant' && row.t?.trim().endsWith(bMark)), '新连接读回同一原生消息对应的实际子回复');
  return { run, sent: sent.native, mainReplyId: main.replyId, workId: work.id, dispatches: [d1, d2],
    workerId: a.workerId, attempts: [left, right], delivery, viewsReleased: closed, cold: { ...cold, detail: detail.receipt, native: receipt } };
});

function nativeCard(c, run, interaction) {
  return '#sheet [data-fusion-native-card]' + owned(c, run) + by('data-fusion-native-card', interaction.attemptId);
}

async function interactionDrawer(c, wire, run, taskId) {
  await panel(c, wire, run);
  const observed = await c.b.wait(`(()=>{
    const row=${board(c, run)};
    const task=row?.tasks.find(task=>task.id===${attr(taskId)});
    if(!task)return null;
    const interaction=row.nativeInteractions.find(item=>item.taskId===task.id&&item.attemptId===task.attemptId);
    return interaction || (['accepted','awaiting_review','failed','stopped','unknown','cancelled'].includes(task.status) ? {ended:task}:null);
  })()`, '指定子任务实际原生等待交互或结束', c.options.generationTimeout);
  if (observed.ended) {
    if (['accepted', 'awaiting_review'].includes(observed.ended.status))
      throw new Unavailable('本轮原生模型结束前没有产生指定交互');
    throw new Error('等待原生交互时任务异常结束：' + observed.ended.status);
  }
  await home(c);
  const button = '[data-fusion-attention]' + owned(c, run) + by('data-fusion-attention', 'native:' + taskId);
  const request = await wire.action(() => c.b.click(button), { t: 'fusionRead', runId: run.id, view: 'tasks' });
  const result = await wire.reply(request, row => row.t === 'fusionState' && row.runId === run.id
    && row.view?.subscriptionId === request.value.requestId && row.run?.nativeInteractions.some(item =>
      item.taskId === taskId && item.attemptId === observed.attemptId && item.bindingId === observed.bindingId));
  const interaction = result.value.run.nativeInteractions.find(item => item.attemptId === observed.attemptId);
  await c.b.wait(() => c.b.has(nativeCard(c, run, interaction)), '原生等待卡片绑定到真实子执行');
  return { interaction, request };
}

const native = test('native-interaction', '子 Agent 原生问卷与生命周期', ['X06'], async (c, wire) => {
  const run = await create(c, wire, 'native-question');
  const title = c.marker + '-QUESTION', taskId = c.marker + '-QUESTION-TASK';
  const marker = c.marker + '-NATIVE-QUESTION', answer = 'QA_ONE', output = c.marker + '-ANSWER-' + answer;
  const done = c.marker + '-QUESTION-DONE';
  await enter(c, run);
  const sent = await mainSend(c, run, `${makeWork(title, '[{"id":"answer","text":"以子Agent实际回答验证原生问卷"}]')}
${workerPrompt(c)}
只派一个只读任务 ${taskId}。execution.input 要求子 Agent 调用 OpenCode 原生 question 工具，用严格包含 ${marker} 的一个单选问题，选项 QA_ONE 和 QA_TWO，等待用户回答。根据实际答案只回复 ${c.marker}-ANSWER- 后接答案，不猜答案，不读写文件，不调用其他工具。
用 wait 等待真实子结果；读取并 review(accept) 后 finish，引用真实 attemptId，最终回复末行 ${done}。`);
  const { interaction, request: drawer } = await interactionDrawer(c, wire, run, taskId);
  const question = interaction.openCodeQuestions?.find(row =>
    row.questions.length === 1 && row.questions[0].question.includes(marker) && row.questions[0].multiple !== true
      && row.questions[0].options.some(option => option.label === answer));
  c.check(interaction.app === 'opencode' && interaction.native?.threadId && interaction.native.turnId && question?.requestID,
    '等待项提供所属线程、轮次及带标记的原生问卷 ID');
  const before = await content(wire, run, interaction.bindingId, interaction.native.threadId);
  c.check(before.value.chat.items.some(row => row.k === 'opencodeQuestion' && row.requestID === question.requestID),
    '操作前从同一原生会话回读到仍未回答的精确问卷');
  const form = nativeCard(c, run, interaction) + ' form[data-fusion-opencode]'
    + by('data-binding', interaction.bindingId) + by('data-opencode-question', question.requestID);
  await c.b.click(form + ' input' + by('value', answer));
  const request = await wire.action(() => c.b.click(form + ' button[type="submit"]:not([name])'),
    { t: 'fusionNative', runId: run.id, attemptId: interaction.attemptId });
  const action = request.value.action;
  c.check(action.kind === 'opencodeQuestion' && action.bindingId === interaction.bindingId && action.id === question.requestID
    && action.reject === false && JSON.stringify(action.answers) === JSON.stringify([[answer]]), '真实操作只回答同一原生请求');
  const after = await c.b.wait(() => wire.frames.find(frame => frame.seq > request.seq && frame.socket === request.socket
    && frame.direction === 'Received' && frame.value.t === 'fusionState' && frame.value.runId === run.id
    && frame.value.view?.subscriptionId === drawer.value.requestId && frame.value.run?.tasks.some(row =>
      row.id === taskId && row.attemptId === interaction.attemptId && row.status !== 'awaiting_user')
    && !frame.value.run.nativeInteractions.some(row => row.attemptId === interaction.attemptId)),
  '同一原生等待消失并继续本轮执行', c.options.timeout, () => wire.failure(request));
  const task = await waitTask(c, run, taskId, ['accepted']);
  const completed = await taskAudit(c, wire, run, task, 'accepted', output);
  const { native: receiptNative } = completed.attempt;
  c.check(receiptNative.threadId === interaction.native.threadId && receiptNative.turnId === interaction.native.turnId
    && completed.attempt.events.some(event => event.type === 'native_question' && event.data.nativeRequest === question.requestID
      && event.data.attemptId === task.attemptId && event.data.bindingId === interaction.bindingId),
  '原生问卷事件、回答后输出、审阅与终态使用同一次子执行');
  const finalContent = await content(wire, run, interaction.bindingId, receiptNative.threadId);
  c.check(!finalContent.value.chat.items.some(row => row.k === 'opencodeQuestion' && row.requestID === question.requestID),
    '新鲜原生回包确认该问卷已移除');
  const main = await mainOutput(c, wire, run, sent, done);
  return { run, sent: sent.native, replyId: main.replyId, nativeRequest: question.requestID,
    requestId: request.value.requestId, updateSeq: after.seq, completed };
});

const permission = test('native-permission-once', '子 Agent 原生权限仅允许一次', ['X06'], async (c, wire) => {
  const run = await create(c, wire, 'native-permission');
  const title = c.marker + '-PERMISSION', taskId = c.marker + '-PERMISSION-TASK';
  const marker = c.marker + '-NATIVE-PERMISSION', done = c.marker + '-PERMISSION-DONE';
  await enter(c, run);
  const sent = await mainSend(c, run, `${makeWork(title, '[{"id":"approval","text":"验证同一原生权限请求处理后返回标记"}]')}
${workerPrompt(c)}
只派一个 access="write" 的任务 ${taskId}，这是为避免 OpenCode 只读模式直接拒绝 bash；禁止创建、修改和读取任何文件或执行其他命令。
execution.input 只让 OpenCode 用原生 bash 工具执行 printf '%s' '${marker}'，由原生软件请求单次权限时保持等待，收到真实工具输出再把输出作为最后一行回复。用 wait 等待并核对真实结果，review(accept)、finish 引用实际 attemptId，最终回复末行 ${done}。`);
  const { interaction, request: drawer } = await interactionDrawer(c, wire, run, taskId);
  const { value: { chat } } = await content(wire, run, interaction.bindingId, interaction.native.threadId);
  const pending = chat.items.find(row => row.i?.startsWith('permission:') &&
    (row.cmd?.includes(marker) || row.t?.includes(marker)));
  const button = interaction.items?.find(row => row.i === pending?.i && row.buttons.some(row => row.actionId === 'once'));
  c.check(interaction.app === 'opencode' && pending?.i && button?.btnItem && interaction.native.turnId,
    '原生权限等待、工作台卡片和带标记的无文件命令身份一致');
  const selector = nativeCard(c, run, interaction) + ' ' + by('data-fusion-item', button.btnItem) + by('data-action-id', 'once');
  const request = await wire.action(() => c.b.click(selector),
    { t: 'fusionNative', runId: run.id, attemptId: interaction.attemptId });
  const action = request.value.action;
  c.check(action.bindingId === interaction.bindingId && action.item === button.btnItem && action.actionId === 'once'
    && action.kind === 'button', '许可仅为一次，发给原请求及所属 Binding');
  const update = await c.b.wait(() => wire.frames.find(frame => frame.seq > request.seq && frame.direction === 'Received'
    && frame.socket === request.socket && frame.value.t === 'fusionState' && frame.value.runId === run.id
    && frame.value.view?.subscriptionId === drawer.value.requestId && frame.value.run?.tasks.some(row =>
      row.id === taskId && row.attemptId === interaction.attemptId && row.status !== 'awaiting_user')),
  '同一原生执行离开权限等待', c.options.timeout, () => wire.failure(request));
  const task = await waitTask(c, run, taskId, ['accepted']);
  const completion = await taskAudit(c, wire, run, task, 'accepted', marker);
  const receiptNative = completion.attempt.native;
  c.check(receiptNative.turnId === interaction.native.turnId && receiptNative.threadId === interaction.native.threadId,
    '许可后的终态仍属于相同原生轮次');
  const proof = await content(wire, run, interaction.bindingId, receiptNative.threadId);
  const tools = outputOf(proof.value.chat.items, { ids: [], native: { messageId: receiptNative.messageId } });
  const tool = tools.find(row => row.k === 'tool' && row.kind === 'command' && row.status === 'completed'
    && row.cmd?.includes(marker) && row.output?.trim() === marker);
  c.check(tool?.i && !proof.value.chat.items.some(row => row.i === pending.i),
    '新原生回包证实原请求已移除且同轮真实命令输出精确标记');
  const main = await mainOutput(c, wire, run, sent, done);
  return { run, replyId: main.replyId, nativeRequest: pending.i, requestId: request.value.requestId, updateSeq: update.seq,
    completion, toolId: tool.i, receipt: proof.receipt };
});

async function liveTask(c, wire, run, taskId) {
  const activeView = await panel(c, wire, run);
  const task = await waitTask(c, run, taskId, ['running']);
  const { value: { run: attempt }, receipt } = await evidence(wire, run, 'attempt', { attemptId: task.attemptId });
  c.check(attempt.taskId === task.id && attempt.workId === task.workId && attempt.app === 'opencode'
    && attempt.submission === 'accepted' && attempt.bindingId && attempt.native?.threadId && attempt.native.turnId
    && attempt.native.messageId === attempt.native.turnId && !attempt.nativeTerminal && !attempt.endedAt, '审计命中已接受的真实 OpenCode 子轮次');
  return { task, attempt, receipt, activeView };
}

async function nativeBusy(wire, run, attempt) {
  const { value: { chat }, receipt } = await content(wire, run, attempt.bindingId, attempt.native.threadId);
  const human = chat.items.findLast(row => row.k === 'human');
  return { receipt, busy: chat.busy, waiting: chat.waiting, generationEnd: chat.generation?.end,
    performanceId: chat.performance?.runId, source: chat.performance?.source, performanceBusy: chat.performance?.busy,
    completedAt: chat.performance?.completedAt, latestUser: human?.i, target: attempt.native.messageId };
}

const inProgress = row => row.busy === true && !row.waiting && row.generationEnd == null && row.completedAt == null
  && row.latestUser === row.target && row.source === 'opencode' && !!row.performanceId && row.performanceBusy === true
  && row.performanceId !== row.target;

async function stopAndRead(c, wire, run, request, activeView, task, work) {
  const update = await c.b.wait(() => wire.frames.find(frame => frame.seq > request.seq && frame.socket === request.socket
    && frame.direction === 'Received' && frame.value.t === 'fusionState' && frame.value.runId === run.id
    && frame.value.view?.subscriptionId === activeView.request.value.requestId
    && frame.value.run?.tasks.some(row => row.id === task.id && row.attemptId === task.attemptId && row.status === 'stopped')
    && (!work || frame.value.run.works.some(row => row.id === work && row.status === 'stopped'))),
  '同一工作台推送精确子任务原生停止状态', c.options.generationTimeout, () => wire.failure(request));
  return { ...(await taskAudit(c, wire, run, task, 'stopped')), stopRequestId: request.value.requestId,
    updateSeq: update.seq, revision: update.value.run.revision };
}

const scoped = test('scoped-stop-isolation', '两个工作台原生并行与任务、工作项、工作台停止范围', ['X04', 'X10', 'X11'], async (c, wire) => {
  const endpoint = c.options.registryConfig?.relay?.env?.OPENCODE_URL;
  if (!endpoint || !['127.0.0.1', '[::1]', 'localhost'].includes(new URL(endpoint).hostname))
    throw new Unavailable('并行原生见证需要正式配对 registry 的回环 OpenCode 原生只读状态入口');
  async function nativeStatus(run, attempt) {
    const url = new URL(endpoint.replace(/\/$/, '') + '/session/status');
    url.searchParams.set('directory', run.root);
    const requestedAt = Date.now();
    const response = await fetch(url, { signal: AbortSignal.timeout(c.options.timeout) });
    if (!response.ok) throw new Error('OpenCode 原生状态读取 HTTP ' + response.status);
    const states = await response.json(), threadId = attempt.native.threadId;
    return { requestedAt, receivedAt: Date.now(), threadId, type: states[threadId]?.type };
  }
  const a = await create(c, wire, 'scoped-a'), b = await create(c, wire, 'scoped-b');
  c.check(a.id !== b.id && a.thread !== b.thread && a.binding !== b.binding && a.root !== b.root,
    '两个真实工作台使用不同工作台、主控线程、原生绑定和项目');

  async function launch(run, slot, delivery) {
    const title = c.marker + '-WORK-' + slot, taskId = c.marker + '-TASK-' + slot;
    const mark = c.marker + '-OUTPUT-' + slot, done = c.marker + '-MAIN-' + slot;
    await enter(c, run);
    const sent = await mainSend(c, run, `${makeWork(title, '[{"id":"result","text":"验证精确子执行原生终态"}]')}
${workerPrompt(c)}
只派一个只读新任务 ${taskId}，workerId=null；有同项目候选时先按 worker read 模板读取并比较。禁止读写文件。execution.input 要求输出 320 行简短自然语言编号，每行都写不同的短句，最后一行只输出 ${mark}。
${delivery ? '这是另一个工作台的正常对照。wait 等到原生完成，read_task、review(accept)，按正式模板 finish 引用实际 attemptId。' : '工作台会从真实 UI 介入停止。dispatch 后结束主控本轮，不自行停止、不等待、不重派、不 finish。'}
主控最终回复末行 ${done}。`);
    return { title, taskId, mark, done, sent };
  }

  const comparison = await launch(b, 'B', true);
  const first = await launch(a, 'A1', false);
  const peer = await liveTask(c, wire, b, comparison.taskId);
  const target = await liveTask(c, wire, a, first.taskId);
  c.check(peer.attempt.native.threadId !== target.attempt.native.threadId && peer.attempt.bindingId !== target.attempt.bindingId
    && peer.task.workId !== target.task.workId && peer.task.workerId !== target.task.workerId, '两个工作台的工作、Worker 和子线程各自独立');
  const sample = async () => {
    const before = await Promise.all([nativeBusy(wire, a, target.attempt), nativeBusy(wire, b, peer.attempt)]);
    if (!before.every(inProgress)) return null;
    // 两个项目各自使用原生状态目录。用 A、B、A 的有序回包见证重叠，并核对前后原生轮次。
    const first = await nativeStatus(a, target.attempt);
    const middle = await nativeStatus(b, peer.attempt);
    const last = await nativeStatus(a, target.attempt);
    const states = [first, middle, last];
    if (!states.every(row => row.type === 'busy')) return null;
    const after = await Promise.all([nativeBusy(wire, a, target.attempt), nativeBusy(wire, b, peer.attempt)]);
    return after.every((row, i) => inProgress(row) && row.performanceId === before[i].performanceId)
      ? { before, after, states } : null;
  };
  const parallel = await c.b.wait(sample, '两个独立项目的原生状态回包及轮次共同确认生成重叠', c.options.timeout);
  const [firstSample, peerSample, lastSample] = parallel.states;
  c.check(firstSample.receivedAt <= peerSample.requestedAt && peerSample.receivedAt <= lastSample.requestedAt
    && firstSample.threadId === lastSample.threadId && firstSample.threadId !== peerSample.threadId,
  'B 正在原生生成时，A 的设备回包前后均处于同一原生运行轮次');

  const firstDetail = await taskPanel(c, wire, a, target.task);
  c.equal(firstDetail.value.run.tasks[0].attemptId, target.task.attemptId, '任务级停止前再次核对同一原生执行');
  const taskStop = await stop(c, wire, a, '#sheet [data-fusion-stop]' + by('data-task', target.task.id), { taskId: target.task.id });
  const stoppedTask = await stopAndRead(c, wire, a, taskStop, firstDetail, target.task);
  c.equal(stoppedTask.attempt.native.turnId, target.attempt.native.turnId, '任务级停止命中原活动轮次');
  await mainOutput(c, wire, a, first.sent, first.done);
  const afterTask = (await panel(c, wire, a)).value.run;
  c.check(afterTask.status !== 'stopped' && afterTask.works.find(work => work.id === target.task.workId)?.status === 'running',
    '任务级停止保留所属工作项和工作台状态');

  const second = await launch(a, 'A2', false);
  const workLive = await liveTask(c, wire, a, second.taskId);
  await c.b.click('#sheet .fusion-work-items > summary');
  const workStop = await stop(c, wire, a, '#sheet [data-fusion-stop]' + by('data-work', workLive.task.workId), { workId: workLive.task.workId });
  const stoppedWork = await stopAndRead(c, wire, a, workStop, workLive.activeView, workLive.task, workLive.task.workId);
  c.equal(stoppedWork.attempt.native.turnId, workLive.attempt.native.turnId, '工作项级停止命中本项原活动轮次');
  const afterWork = (await panel(c, wire, a)).value.run;
  c.check(afterWork.status !== 'stopped' && afterWork.works.find(row => row.id === target.task.workId)?.status === 'running'
    && afterWork.tasks.find(row => row.id === target.task.id)?.attemptId === target.task.attemptId, '工作项停止保留邻接工作项和已停止 Task 的执行 ID');

  const third = await launch(a, 'A3', false);
  const runLive = await liveTask(c, wire, a, third.taskId);
  const runStop = await stop(c, wire, a, '#sheet [data-fusion-stop]:not([data-task]):not([data-work])');
  const stoppedRun = await stopAndRead(c, wire, a, runStop, runLive.activeView, runLive.task);
  await waitRun(c, wire, a, runStop, 'stopped');
  c.equal(stoppedRun.attempt.native.turnId, runLive.attempt.native.turnId, '活动工作台停止后确认第三个原生轮次已停止');

  const resume = await wire.action(() => c.b.click('#sheet [data-fusion-resume]'), { t: 'fusionResume', runId: a.id });
  await waitRun(c, wire, a, resume, 'waiting');
  const recovered = (await panel(c, wire, a)).value.run;
  c.check(recovered.main.bindingId === a.binding && recovered.main.target.threadId === a.thread && recovered.tasks.length === 3
    && recovered.dispatches.length === 3 && [stoppedTask, stoppedWork, stoppedRun].every(({ attempt }) =>
      recovered.tasks.some(task => task.id === attempt.taskId && task.status === 'stopped'
        && task.attemptCount === 1 && task.attemptId === attempt.id)), '工作台核对后同一绑定恢复，三个已停执行保留且没有重派');
  c.equal(recovered.works.find(row => row.id === workLive.task.workId)?.status, 'stopped', '工作项停止状态在工作台恢复后保留');

  const compareBoard = (await panel(c, wire, b)).value.run;
  c.equal(compareBoard.tasks.length, 1, '另一个工作台始终仅拥有自己的 Task');
  const result = await waitTask(c, b, comparison.taskId, ['accepted']);
  const independent = await taskAudit(c, wire, b, result, 'accepted', comparison.mark);
  c.check(result.attemptId === peer.task.attemptId && independent.attempt.native.turnId === peer.attempt.native.turnId,
    '另一个工作台的原活动原生轮次自然完成并验收');
  const main = await mainOutput(c, wire, b, comparison.sent, comparison.done);
  const last = (await panel(c, wire, b)).value.run;
  c.check(last.works.length === 1 && last.works[0].title === comparison.title && last.works[0].status === 'completed'
    && last.works[0].deliveries.length === 1 && last.main.bindingId === b.binding, '另一个工作台独立交付且没有混入目标工作项');
  c.check(recovered.works.every(work => work.title !== comparison.title) && recovered.tasks.every(task => task.id !== comparison.taskId),
    '恢复后的工作台没有读取或接管另一个工作台的数据');
  return { a, b, parallel, stopped: [stoppedTask, stoppedWork, stoppedRun], resumed: resume.value.requestId,
    independent, comparisonReplyId: main.replyId };
});

export default [plans, budget, reuse, native, permission, scoped];
