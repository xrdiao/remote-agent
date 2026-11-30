import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';
async function current(c, id) {
  return c.b.read(`fusionWorkspaces.get(${attr(c.computer)})?.runs.find(r=>r.id===${attr(id)})||null`);
}
async function overview(c) {
  await c.b.home(); await c.b.click('#ovTabs [data-v="sessions"]');
}
async function openWorkspace(c) {
  const { b } = c, workspace = `fusionWorkspaces.get(${attr(c.computer)})`;
  const previous = await b.read(`${workspace}?.requestId || ''`);
  await b.home(); await b.click('#ovTabs [data-v="fusion"]');
  return b.wait(`(()=>{const row=${workspace};return row?.requestId&&row.requestId!==${attr(previous)}
    &&Array.isArray(row.apps)?row:null;})()`, '收到本机 Fusion 主 Agent 的新目录回执');
}
async function open(c, run) {
  await c.b.home(); await c.b.click('#ovTabs [data-v="fusion"]');
  await c.b.click(`[data-fusion-open=${attr(run.id)}]${by('data-computer', c.computer)}`);
  await c.b.wait(`windowReady&&currentFusionRun()?.id===${attr(run.id)}&&lastChat?.thread===${attr(run.thread)}`, 'Fusion 主会话首屏');
}
async function openTasks(c, run) {
  const header = '#fusionHeader [data-fusion-relations]';
  await c.b.click(await c.b.has(header) ? header : '#fusionTasks');
  await c.b.wait(`fusionViewOwner?.runId===${attr(run.id)}&&fusionViewOwner.kind==='tasks'`, '关系面板身份');
}
async function create(c, project = 'fusion') {
  const b = c.b, app = c.options.fusionApp, root = path.resolve(c.workspaceDirectory, 'projects', project);
  const backendQa = app === 'codex' && c.options.targets.fusion?.backendOnly === true;
  const previous = c.fusion.find(run => run.root === root);
  if (previous) {
    // A previous test can register a QA resource before native preparation.
    // Never treat an incomplete binding as a reusable runnable workspace.
    if (!previous.thread) throw new Unavailable('上一个 Fusion QA 工作台的原生准备未完成，后续场景不应继续发送');
    return previous;
  }
  const { apps: choices, runs } = await openWorkspace(c);
  if (!choices.some(row => row.app === app && row.controller && row.connected !== false))
    throw new Unavailable(`Fusion ${app} 主 Agent 未连接或不具备控制能力`);
  await fs.mkdir(root, { recursive: true });
  const before = runs.map(run => run.id);
  await b.click(`[data-fusion-new]${by('data-computer', c.computer)}`);
  await b.select('#fusionNewForm [name="app"]', app); await b.click('#fusionNewForm [type="submit"]');
  await b.click('#sheet [data-project-path]'); await b.fill('#computerFilePath', root);
  await b.click('#computerFilePathForm button[type="submit"]');
  await b.wait(`computerFiles?.directory?.path===${attr(root.replaceAll(path.sep, '/'))}`, 'Fusion 测试项目');
  await b.click('[data-computer-project="open"]');
  const found = await b.wait(`fusionWorkspaces.get(${attr(c.computer)})?.runs.find(r=>!${JSON.stringify(before)}.includes(r.id)
    &&r.project.root===${attr(root.replaceAll(path.sep, '/'))}&&r.main.app===${attr(app)})||null`, '本项目工作台创建');
  const run = { id: found.id, app, comp: c.computer, root, thread: found.main?.target?.threadId || '' };
  c.fusion.push(run); await c.persistResources();
  await b.wait("!!document.getElementById('fusionConfigForm')", '工作台设置');
  // fusionCreated may arrive before asynchronous project preparation starts.
  // Observe the native model catalog or a real error, not the transient !preparing state.
  const prepareState = await b.wait(`(()=>{
    const r=fusionStates.get(fusionViewKey(${attr(c.computer)},${attr(run.id)},{kind:'config'}));
    if (!r) return null;
    if (!r.main.preparing && r.main.error) return {error:r.main.error};
    const models=(r.capabilities||[]).find(v=>v.app===${attr(app)})?.models||[];
    return !r.main.preparing && models.length &&
      document.querySelector('#fusionConfigForm [name="model"] option:not([value=""])')
      ? {ready:true,count:models.length} : null;
  })()`, '原生项目准备和主模型目录', 55000);
  if (prepareState.error) throw new Error('原生主控准备失败：' + prepareState.error);
  if (await b.has('[data-fusion-trust]')) {
    await b.click('[data-fusion-trust]'); await b.click('[data-project-trust="yes"]');
  }
  const preparation = await current(c, run.id);
  if (preparation.main.error) throw new Error(preparation.main.error);
  const model = await b.read(backendQa
    ? "[...document.querySelector('#fusionConfigForm [name=model]').options].find(o=>o.value==='gpt-6.2-sol'&&!o.disabled)?.value"
    : app === 'devin'
    ? "[...document.querySelector('#fusionConfigForm [name=model]').options].find(o=>/^swe-2-(flash-)?(high|medium|max)$/.test(o.value)&&!o.disabled)?.value"
    : "document.querySelector('#fusionConfigForm [name=model]')?.options[1]?.value");
  if (backendQa && !model) throw new Unavailable('原生目录没有 gpt-6.2-sol');
  if (app === 'devin' && !model) throw new Unavailable('Devin 原生模型列表没有可以验收的免费 SWE-2');
  if (model) await b.select('#fusionConfigForm [name="model"]', model);
  const effort = await b.read(backendQa
    ? "[...document.querySelector('#fusionConfigForm [name=effort]').options].find(o=>o.value.toLowerCase()==='high'&&!o.disabled)?.value"
    : "document.querySelector('#fusionConfigForm [name=effort]')?.options[1]?.value");
  if (backendQa && !effort) throw new Unavailable('原生目录没有 high 推理档位');
  if (effort) await b.select('#fusionConfigForm [name="effort"]', effort);
  if (!(await current(c, run.id)).main.bindingId) await b.click('#fusionConfigForm [type="submit"]');
  const enabled = await b.wait(`(()=>{const r=fusionWorkspaces.get(${attr(c.computer)})?.runs.find(r=>r.id===${attr(run.id)});return r?.main.bindingId&&r.main.target?.threadId?r:null})()`, '主会话绑定');
  run.thread = enabled.main.target.threadId; run.window = enabled.main.target.windowId;
  await c.persistResources();
  if (backendQa) c.equal(run.window, 'backend', 'Fusion 主控实际绑定 Codex 后台');
  await b.dismiss(); return run;
}

function traceFusion(c, run) {
  const b = c.b, states = [], pending = new Map(), restore = [];
  let sequence = 0;
  for (const direction of ['Sent', 'Received']) {
    const method = `Network.webSocketFrame${direction}`, original = b.cdp.handlers.get(method);
    b.cdp.on(method, event => {
      original?.(event);
      if (event.response.opcode !== 1) return;
      const frame = event.response.payloadData;
      const offset = direction === 'Sent' ? frame.indexOf('\n') + 1 : 0;
      let value;
      try { value = JSON.parse(frame.slice(offset)); } catch { return; }
      if (value?.computer !== c.computer || value.runId !== run.id) return;
      const at = Date.now(), seq = ++sequence;
      if (direction === 'Received' && value.t === 'fusionState' && value.view?.kind === 'tasks') {
        states.push({ seq, at, requestId: value.requestId, revision: value.run.revision,
          tasks: value.run.tasks, dispatches: value.run.dispatches });
      }
      const request = pending.get(value.requestId);
      if (!request) return;
      if (direction === 'Sent' && value.t === request.type) {
        request.socket = event.requestId;
        request.sentSeq = seq;
      } else if (direction === 'Received' && request.socket === event.requestId) {
        request.response = { value, at, seq };
      }
    });
    restore.push(() => original ? b.cdp.on(method, original) : b.cdp.handlers.delete(method));
  }
  async function read(fields, expected) {
    const requestId = randomUUID(), request = { type: fields.t };
    const payload = { ...fields, requestId, runId: run.id };
    pending.set(requestId, request);
    try {
      c.check(await b.read(`sendFusion(${attr(c.computer)},${JSON.stringify(payload)})`), '从本轮配对连接发出 Fusion 读取请求');
      const { value, at, seq } = await b.wait(() => request.response, `Fusion ${fields.view || fields.t} 请求 ${requestId} 回执`);
      if (value.t === 'fusionError') throw new Error(`Fusion ${fields.view || fields.t} ${requestId}：${value.message}`);
      c.check(expected(value), `Fusion 回执 ${requestId} 的视图和目标身份一致`);
      const receipt = { requestId, socket: request.socket, computer: c.computer, runId: run.id, sentSeq: request.sentSeq, seq, at };
      b.steps.push({ action: 'fusion-read-receipt', ...fields, ...receipt });
      return { value, receipt };
    } finally { pending.delete(requestId); }
  }
  return {
    states,
    async audit(kind, ids) {
      const { value, receipt } = await read({ t: 'fusionRead', view: kind, ...ids, purpose: 'audit' }, row =>
        row.t === 'fusionState' && row.view?.kind === kind && Object.entries(ids).every(([key, id]) => row.view[key] === id)
        && (kind !== 'attempt' || row.run?.id === ids.attemptId));
      return { row: value.run, receipt };
    },
    async native(attempt) {
      const { native, bindingId } = attempt;
      const { value, receipt } = await read({ t: 'fusionContent', bindingId, purpose: 'content' }, row =>
        row.t === 'fusionContent' && row.binding?.id === bindingId && row.binding.threadId === native.threadId
        && row.chat?.thread === native.threadId);
      const { busy, items, performance: perf, generation, waiting } = value.chat;
      const human = items.findLast(item => item.k === 'human');
      return { ...receipt, attemptId: attempt.id, bindingId, native, busy, waiting, generationEnd: generation?.end,
        performance: perf && { source: perf.source, runId: perf.runId, busy: perf.busy, completedAt: perf.completedAt },
        sameMessage: human?.i === native.messageId || human?.nativeIds?.includes(native.messageId) };
    },
    close: () => restore.forEach(fn => fn()),
  };
}

function dispatchSnapshot(state, taskIds) {
  const dispatch = state.dispatches.find(row => row.action === 'dispatch' && row.tasks.length === taskIds.length
    && taskIds.every(id => row.tasks.some(task => task.taskId === id)));
  if (!dispatch) return null;
  const tasks = taskIds.map(id => state.tasks.find(task => task.id === id));
  return { seq: state.seq, at: state.at, requestId: state.requestId, revision: state.revision, dispatch, tasks };
}

function activeNative(sample) {
  return sample.sameMessage && sample.busy === true && !sample.waiting && sample.generationEnd == null
    && sample.performance?.busy === true && !!sample.performance.runId && sample.performance.completedAt == null
    && sample.performance.source === 'opencode' && sample.performance.runId !== sample.native.messageId;
}

async function witnessAdvanced(c, trace, taskIds, scenario, evidence, remaining, statusUrl) {
  const first = await c.b.wait(() => trace.states.map(state => dispatchSnapshot(state, taskIds)).find(Boolean),
    '首批精确子任务派工回执与任务快照', remaining());
  evidence.firstDispatch = first;
  c.check(first.tasks.every(task => task && task.workId === first.tasks[0].workId
    && first.dispatch.tasks.some(row => row.taskId === task.id && row.attemptId === task.attemptId)),
    '首批任务面板与同一派工记录的工作项、任务和执行 ID 一致');
  const attemptIds = first.tasks.map(task => task.attemptId);
  if (scenario === 'dependencies') {
    const successor = await trace.audit('attempt', { attemptId: attemptIds[1] });
    const predecessor = await trace.audit('attempt', { attemptId: attemptIds[0] });
    evidence.dependencyGate = { scope: '调度顺序；后继不消费前置产物', successor: { receipt: successor.receipt,
      id: successor.row.id, status: successor.row.status, submission: successor.row.submission, native: successor.row.native },
      predecessor: { receipt: predecessor.receipt, id: predecessor.row.id, status: predecessor.row.status } };
    c.check(first.tasks[0].status !== 'accepted' && first.tasks[1].status === 'queued' && successor.row.status === 'queued'
      && successor.row.submission === 'not_submitted' && !successor.row.native && !successor.row.acceptedAt
      && !successor.row.nativeTerminal && predecessor.row.status !== 'accepted',
      '首批派工后，前置尚未验收时新鲜回读后继仍排队且无原生提交');
  } else if (scenario === 'parallel') {
    await c.b.wait(() => trace.states.at(-1)?.tasks.filter(task =>
      attemptIds.includes(task.attemptId) && task.status === 'running').length === 2, '同批两个执行均进入原生运行', remaining());
    const audits = await Promise.all(attemptIds.map(attemptId => trace.audit('attempt', { attemptId })));
    evidence.parallelAttempts = audits.map(({ row, receipt }) => ({ receipt, id: row.id, status: row.status,
      submission: row.submission, native: row.native, nativeTerminal: row.nativeTerminal, endedAt: row.endedAt }));
    c.check(audits.every(({ row }) => row.status === 'running' && row.submission === 'accepted' && row.native?.threadId
      && row.native.turnId && row.native.messageId && row.bindingId && !row.nativeTerminal && !row.endedAt),
      '两个指定原生执行的新鲜审计均在运行且无终态');
    const attempts = audits.map(({ row }) => row);
    const [a, b] = attempts;
    c.check(a.native.threadId !== b.native.threadId, '实时观测使用两个不同的原生线程');
    c.check(attempts.every(row => row.app === 'opencode' && row.native.turnId === row.native.messageId),
      '两个执行均使用可按原生消息 ID 查证的 OpenCode 轮次');
    evidence.parallelNative = await c.b.wait(async () => {
      const proof = evidence.lastParallelNative = { before: await Promise.all(attempts.map(trace.native)) };
      if (!proof.before.every(activeNative)) return null;
      const requestedAt = Date.now();
      const response = await fetch(statusUrl, { signal: AbortSignal.timeout(Math.min(c.options.timeout, remaining())) });
      if (!response.ok) throw new Error('OpenCode 原生状态回读 HTTP ' + response.status);
      const statuses = await response.json();
      proof.snapshot = { path: statusUrl.pathname, requestedAt, receivedAt: Date.now(), threads: attempts.map(({ native }) =>
        ({ threadId: native.threadId, status: statuses[native.threadId]?.type || null })) };
      if (!proof.snapshot.threads.every(thread => thread.status === 'busy')) return null;
      proof.after = await Promise.all(attempts.map(trace.native));
      return proof.after.every((sample, index) => activeNative(sample)
        && sample.performance.runId === proof.before[index].performance.runId) ? proof : null;
    }, 'OpenCode 同一原生状态快照内两个精确线程同时运行', remaining(), () =>
      trace.states.at(-1)?.tasks.some(task => attemptIds.includes(task.attemptId)
        && ['awaiting_review', 'accepted', 'failed', 'stopped'].includes(task.status))
        ? new Error('精确子任务已结束，未取得同时原生运行见证') : null);
    c.check(evidence.parallelNative.snapshot.threads.length === 2, '同一 OpenCode 原生状态回应确认两个线程同时运行；前后回读确认同一轮次无终态');
  }
}

function lifecycleState(trace, task, attemptId, status, after = 0) {
  return trace.states.find(state => state.seq > after
    && state.tasks.some(row => row.id === task && row.attemptId === attemptId && row.status === status));
}

function assertNativeAttempt(c, attempt, status, marker) {
  const { id, native, nativeTerminal: terminal } = attempt;
  c.check(attempt.submission === 'accepted' && !!native?.threadId && !!native?.turnId && !!native?.messageId,
    `${id} 有同一原生执行的线程、轮次和消息回执`);
  c.equal(attempt.status, status, `${id} 的最终执行状态`);
  c.check(terminal?.completed === true && !terminal.stopped && !terminal.error && attempt.result?.completed === true
    && Number.isFinite(attempt.acceptedAt) && Number.isFinite(terminal.endedAt)
    && attempt.acceptedAt <= terminal.endedAt && attempt.endedAt === terminal.endedAt,
    `${id} 有成功的原生终态及可核对的执行区间`);
  c.check(attempt.result?.text?.trim().endsWith(marker), `${id} 的真实原生结果以本轮交付标记结尾`);
}

function advancedCase(scenario, title, refs) {
  const id = `fusion.advanced.${scenario}`;
  return { id, title, refs: ['F19', ...refs, 'X07'], mode: 'generate', async run(c) {
    let statusUrl;
    if (scenario === 'parallel') {
      const endpoint = c.options.registryConfig?.relay?.env?.OPENCODE_URL;
      if (!endpoint || !['127.0.0.1', '[::1]', 'localhost'].includes(new URL(endpoint).hostname))
        throw new Unavailable('并行原生见证需要本轮配对 registry 的回环 OpenCode 原生入口');
      statusUrl = new URL(endpoint.replace(/\/$/, '') + '/session/status');
    }
    const run = await create(c, `fusion-${scenario}`);
    statusUrl?.searchParams.set('directory', run.root);
    await open(c, run);
    const trace = traceFusion(c, run);
    try { return await runAdvanced(c, run, trace, scenario, id, statusUrl); }
    finally { trace.close(); }
  } };
}

async function runAdvanced(c, run, trace, scenario, id, statusUrl) {
    const b = c.b;
    const boardExpr = `fusionBoards.get(fusionStateKey(${attr(c.computer)},${attr(run.id)}))`;
    const before = await b.wait(boardExpr, 'Fusion 新工作台任务面板');
    c.equal(before.main.target.threadId, run.thread, '任务面板属于本轮专用主会话');
    c.equal(before.tasks.length + before.works.length, 0, '专用工作台开始时没有子任务和工作项');

    const marker = `${c.marker}-${scenario}`, workTitle = `${marker}-WORK`, done = `${marker}-DONE`;
    const taskIds = [`${marker}-A`, `${marker}-B`];
    const outputs = [`${marker}-RESULT-A`, `${marker}-RESULT-B`];
    const rework = scenario === 'rework-reuse';
    const dependencies = scenario === 'dependencies';
    if (rework) {
      taskIds.pop();
      outputs[1] = `${marker}-REVISED`;
    }
    const instructions = rework
      ? `工作项 plan.criteria 严格要求正式交付引用原生回复全文为 ${outputs[1]} 的修订执行。只派一个任务 ${taskIds[0]}，任务 goal 写“按本轮任务输入生成单行 QA 回执”，任务 acceptance 写“回复全文恰为本轮任务输入指定的一行”。任务 goal 和 acceptance 均不写任何固定标记。
第一次 dispatch 的 tasks[0].execution.input 只要求回复 ${outputs[0]}，用作初稿。读到真实初稿后用 review(verdict="rework") 登记尚未满足工作项的最终交付，返工记录只引用已观察到的初稿，不写修订标记。随后用 continue_task 续接同一个 taskId、同一个 Worker、同一原生软件/模型/强度。续派调用的顶层 input 填完整修订指令“仅回复 ${outputs[1]}”，必填的 execution.input 填空字符串。Fusion 将顶层 input 传给原子任务。读取修订后才 review(accept)，finish 引用修订 attemptId。`
      : `用一次 dispatch 同时登记两个独立 Worker（workerId=null）及任务 ${taskIds.join('、')}。${dependencies
        ? `第一项 dependsOn=[]，生成 80 行简短编号数据，末行输出 ${outputs[0]}；第二项 dependsOn=["${taskIds[0]}"]，只输出 ${outputs[1]}，无需读取第一项的产出。须在第一次派工中登记这个依赖，第一项实际 review(accept) 后第二项才可开始。`
        : `两项均 dependsOn=[]。为观察原生执行重叠，让两个子 Agent 各生成 120 行编号的短测试数据，每行包含该任务的编号和不同的简短字符串，最后一行仅输出各自标记 ${outputs.join(' / ')}。`}
分别读取并 review(accept) 两项的实际结果。工作方案为每项各设一条完成标准；finish 的两条证据分别引用对应 attemptId。`;
    const workerModel = c.options.targets?.fusion?.workerModel;
    const worker = workerModel ? `子 Agent 仅用 OpenCode，通过 list_models(app="opencode") 确认模型 ${workerModel}。`
      : statusUrl ? '两个子 Agent 均使用从 list_models 核对过的快速 OpenCode 模型。'
        : '用 list_models 核对可用的 OpenCode 或 Codex 子 Agent 快速模型。';
    const deadline = Date.now() + c.options.generationTimeout;
    const remaining = () => Math.max(1, deadline - Date.now());
    const sent = await c.send(run, `这是隔离 QA 项目。使用 ra_fusion 创建唯一工作项，title 精确为 ${workTitle}。用 plan 登记完成标准，scope=["."]，requiresConfirmation=false。所有子任务只读，scope=["."]，不读写文件；${worker}模型、强度及成本 sources 使用原生返回值。
${instructions}
按 read_workspace、read_task 回执模板核实任务、审阅和证据，沿 wait 等待真实结果。全部验收并调用 finish 后，在最终原生回复末尾单独一行输出 ${done}。`, { complete: false });
    const evidence = { action: 'fusion-advanced', scenario, run: run.id, thread: run.thread, taskIds, workTitle,
      native: sent.native, userMessageId: sent.ids[0], tasks: [] };
    b.steps.push(evidence);
    const findWork = `board?.works.find(w=>w.title===${attr(workTitle)})`;
    const readWork = `const board=${boardExpr}, work=${findWork};`;
    const result = await (async () => {
      await witnessAdvanced(c, trace, taskIds, scenario, evidence, remaining, statusUrl);
      return b.wait(`(()=>{${readWork}
      if (!work || work.status!=='completed' || !work.deliveries.length || lastChat?.thread!==${attr(run.thread)} || lastChat.busy!==false) return null;
      const reply = lastChat.items.findLast(i=>i.k==='assistant'&&i.t?.trim().endsWith(${attr(done)}));
      return reply?.i ? { work, replyId:reply.i, tasks:board.tasks.filter(t=>t.workId===work.id),
        dispatches:board.dispatches.filter(d=>d.tasks.some(t=>${JSON.stringify(taskIds)}.includes(t.taskId))) } : null;
    })()`, 'Fusion 本次交付和主控原生回复终态', remaining());
    })().catch(async error => {
      evidence.lastState = await b.read(`(()=>{${readWork}return {status:board?.status, blockedReason:board?.blockedReason,
        work, tasks:board?.tasks.filter(t=>t.workId===work?.id), busy:lastChat?.busy}})()`);
      evidence.lifecycleSnapshots = trace.states.filter(state => state.tasks.some(task => taskIds.includes(task.id)));
      throw error;
    });
    const { work, dispatches } = result;
    Object.assign(evidence, { workId: work.id, replyId: result.replyId, dispatches });
    c.equal(path.resolve(work.project.root), run.root, '本次正式交付属于专用项目');
    c.equal(result.tasks.map(task => task.id).sort().join(','), taskIds.join(','), '工作项只包含本轮约定的子任务 ID');
    c.check(result.tasks.every(task => task.status === 'accepted'), '本轮全部子任务终态已验收');

    await openTasks(c, run);
    const deliveryRef = work.deliveries.at(-1);
    await b.click('.fusion-work-items > summary');
    const { row: delivery } = await trace.audit('delivery', { workId: work.id, index: deliveryRef.index });
    evidence.delivery = delivery;
    c.check(!!delivery.mainAttemptId && !!delivery.nativeTurnId && delivery.planId === work.planId,
      '正式交付关联同工作项当前方案、主控执行和原生轮次');
    const { row: main } = await trace.audit('attempt', { attemptId: delivery.mainAttemptId });
    evidence.main = { id: main.id, native: main.native, status: main.status, terminal: main.nativeTerminal,
      acceptedAt: main.acceptedAt, endedAt: main.endedAt, result: main.result };
    c.equal(main.id, delivery.mainAttemptId, '交付记录精确命中主控执行');
    c.equal(main.kind, 'main', '交付轮次为主控原生执行');
    c.equal(main.bindingId, before.main.bindingId, '交付使用本轮专用主控 Binding');
    c.equal(main.native?.threadId, run.thread, '交付原生线程与主对话一致');
    c.equal(main.native?.turnId, delivery.nativeTurnId, '交付引用同一主控原生轮次');
    c.equal(main.endedAt, delivery.endedAt, '交付在所引用的原生轮次结束后确认');
    assertNativeAttempt(c, main, 'ended', done);
    evidence.screenshot = await b.screenshot(id);

    for (const taskId of taskIds) {
      const task = result.tasks.find(row => row.id === taskId);
      await b.click(`button.fusion-tree-task${by('data-fusion-task', task.id)}`);
      const view = await b.wait(`fusionViewOwner?.kind==='task'&&fusionViewOwner.taskId===${attr(task.id)}
        &&fusionRunFor(${attr(c.computer)},${attr(run.id)})`, 'Fusion 同一子任务详情');
      const { row: { reviews } } = await trace.audit('reviews', { taskId: task.id });
      const taskEvidence = { id: task.id, workerId: task.workerId, dependsOn: task.dependsOn, reviews, attempts: [] };
      evidence.tasks.push(taskEvidence);
      c.equal(view.attempts.length, rework ? 2 : 1, `${task.id} 的真实执行次数`);
      c.equal(reviews.length, view.attempts.length, `${task.id} 每次执行均有明确审阅`);
      for (const [index, { id }] of view.attempts.entries()) {
        const { row: attempt } = await trace.audit('attempt', { attemptId: id });
        const review = reviews[index], firstDraft = rework && index === 0;
        const output = outputs[rework ? index : taskIds.indexOf(taskId)];
        const resultEvent = attempt.events.find(row => row.type === 'task_result' && row.data.attemptId === id);
        const dispatch = dispatches.find(row => row.tasks.some(item => item.taskId === task.id && item.attemptId === id));
        const { native, nativeTerminal, app, model, effort, bindingId, assignmentId, sessionRoute,
          reason: sessionRouteReason, status, submittedAt, acceptedAt, endedAt, result } = attempt;
        taskEvidence.attempts.push({ id, native, nativeTerminal, app, model, effort, bindingId, assignmentId, sessionRoute,
          sessionRouteReason, status, submittedAt, acceptedAt, endedAt, result, resultEvent, dispatchId: dispatch?.id });
        c.equal(attempt.taskId, task.id, '执行属于同一子任务');
        c.equal(attempt.workId, work.id, '执行属于本次工作项');
        c.equal(attempt.kind, 'task', '执行属于原生子 Agent');
        assertNativeAttempt(c, attempt, firstDraft ? 'needs_work' : 'accepted', output);
        c.check(nativeTerminal.native?.threadId === native.threadId && nativeTerminal.native?.turnId === native.turnId,
          '子任务原生接受与成功终态属于同一原生线程和轮次');
        c.check(resultEvent?.data.taskId === task.id && resultEvent.data.workId === work.id
          && endedAt <= resultEvent.at && resultEvent.at <= review.at, '原生子任务结果事件先于同次审阅');
        c.equal(review.attemptId, id, '审阅引用准确的原生执行 ID');
        c.equal(review.verdict, firstDraft ? 'rework' : 'accept', '审阅决定与本次执行结果匹配');
        c.check(!!review.id && !!review.reason && !!review.summary && !!dispatch?.id && !!dispatch.native.turnId
          && dispatch.native.threadId === run.thread,
          '有审阅记录及同一主控原生线程的派工回执');
        if (!firstDraft) c.check(review.evidence?.some(row => row.attemptId === id)
          && delivery.evidence?.some(row => row.attemptId === id), '审阅及正式交付均引用已验收的真实执行');
      }
      const boardOwner = `owner?.computer===${attr(c.computer)}&&owner.runId===${attr(run.id)}
        &&surface.dataset.fusionComputer===owner.computer&&surface.dataset.fusionRun===owner.runId`;
      const detail = await b.read(`(()=>{
        const owner=fusionViewOwner, surface=fusionSurface();
        return ${boardOwner}&&owner.kind==='task'&&owner.taskId===${attr(task.id)}
          &&surface.dataset.fusionView===${attr('task:' + task.id)}&&owner.requestId
          ? {surfaceId:surface.id,requestId:owner.requestId} : null;
      })()`);
      c.check(!!detail, '返回控件位于同一电脑、工作台和任务的当前详情面板');
      await b.click(`#${detail.surfaceId} .fusion-detail-back[data-fusion-tasks]`);
      const board = await b.wait(async () => {
        const requestId = await b.read(`(()=>{
          const owner=fusionViewOwner, surface=fusionSurface();
          return ${boardOwner}&&owner.kind==='tasks'&&surface.dataset.fusionView==='tasks'
            &&owner.requestId!==${attr(detail.requestId)}&&surface.querySelector('.fusion-tree-task')
            ? owner.requestId : null;
        })()`);
        return requestId && trace.states.find(state => state.requestId === requestId
          && state.tasks.some(row => row.id === task.id));
      }, '收到同电脑、同工作台的新任务面板回执');
      taskEvidence.navigation = { detailRequestId: detail.requestId, boardRequestId: board.requestId, revision: board.revision };
    }

    const [first, second] = evidence.tasks;
    const [a, retry] = first.attempts;
    if (rework) {
      c.check(!!first.workerId && first.workerId === evidence.firstDispatch.tasks[0].workerId, '续派后的任务仍使用首次派工的 Worker');
      c.check(!a.result.text.includes(outputs[1]), '初稿真实结果缺少修订验收标记');
      c.check(a.id !== retry.id && a.assignmentId !== retry.assignmentId && a.native.turnId !== retry.native.turnId,
        '原任务的修订产生不同的派工、执行和原生轮次');
      c.check(retry.sessionRoute === 'reused' && retry.sessionRouteReason === 'exact_tuple_idle'
        && !!a.bindingId && a.bindingId === retry.bindingId && a.native.threadId === retry.native.threadId
        && a.app === retry.app && a.model === retry.model && a.effort === retry.effort,
        '修订因 exact_tuple_idle 复用原 Worker 的原生 Binding 和线程');
      const continuation = dispatches.find(row => row.id === retry.dispatchId);
      c.check(continuation?.action === 'continue_task' && first.reviews[0].at <= continuation.at && continuation.at <= retry.acceptedAt,
        '原执行的返工审阅先于同一任务续派及修订原生开始');
      const phases = [['awaiting_review', a.id], ['needs_work', a.id], ['queued', retry.id],
        ['awaiting_review', retry.id], ['accepted', retry.id]];
      evidence.reworkLifecycle = [];
      let after = evidence.firstDispatch.seq - 1;
      for (const [status, attemptId] of phases) {
        const state = lifecycleState(trace, first.id, attemptId, status, after);
        c.check(!!state, `任务 ${first.id} 的执行 ${attemptId} 按顺序进入 ${status}`);
        evidence.reworkLifecycle.push({ status, attemptId, seq: state.seq, at: state.at,
          requestId: state.requestId, revision: state.revision });
        after = state.seq;
      }
    } else {
      const [bAttempt] = second.attempts;
      c.check(first.workerId !== second.workerId && a.native.threadId !== bAttempt.native.threadId, '两个子任务使用独立 Worker 和原生线程');
      c.check(a.dispatchId === bAttempt.dispatchId && dispatches.find(row => row.id === a.dispatchId)?.action === 'dispatch',
        '两个精确的执行 ID 属于同一次原生派工记录');
      c.equal(first.dependsOn.length, 0, '第一项无依赖');
      if (dependencies) {
        c.equal(second.dependsOn.join(','), first.id, '第二项登记对第一项的精确依赖');
        const dispatch = dispatches.find(row => row.id === bAttempt.dispatchId);
        const awaiting = lifecycleState(trace, first.id, a.id, 'awaiting_review', evidence.firstDispatch.seq - 1);
        c.check(awaiting?.tasks.some(row => row.id === second.id && row.attemptId === bAttempt.id && row.status === 'queued'),
          '前置原生结束进入待验收时，后继仍依赖同一首批派工并保持排队');
        const accepted = lifecycleState(trace, first.id, a.id, 'accepted', awaiting.seq);
        c.check(!!accepted, '同一前置任务在原生结束后存在实际验收状态变更');
        c.check(trace.states.filter(state => state.seq >= evidence.firstDispatch.seq && state.seq < accepted.seq)
          .every(state => state.tasks.some(row => row.id === second.id && row.attemptId === bAttempt.id && row.status === 'queued')),
        '前置验收前捕获的同批任务状态中，后继始终保持排队');
        evidence.dependency = { queuedAt: dispatch.at, predecessorResult: a.resultEvent, predecessorReview: first.reviews[0],
          awaitingReviewSnapshot: awaiting, acceptedSnapshot: accepted,
          successor: { attemptId: bAttempt.id, native: bAttempt.native, submittedAt: bAttempt.submittedAt, acceptedAt: bAttempt.acceptedAt } };
        c.check(dispatch.at <= a.acceptedAt && a.resultEvent.at <= first.reviews[0].at
          && Number.isFinite(bAttempt.submittedAt) && first.reviews[0].at <= bAttempt.submittedAt
          && bAttempt.submittedAt <= bAttempt.acceptedAt, '前置原生完成及验收后才提交后继并取得原生回执');
      } else {
        c.equal(second.dependsOn.length, 0, '第二项无依赖');
        const startedAt = Math.max(a.acceptedAt, bAttempt.acceptedAt);
        const endedAt = Math.min(a.nativeTerminal.endedAt, bAttempt.nativeTerminal.endedAt);
        evidence.overlap = { source: 'RA lifecycle timestamps', startedAt, endedAt, durationMs: endedAt - startedAt };
        c.check(evidence.overlap.durationMs > 0, `RA 执行时间记录与实时重叠见证一致（${evidence.overlap.durationMs}ms）`);
      }
    }
    await b.click('[data-fusion-collapse]');
    return evidence;
}

export default [
  { id: 'fusion.catalog', title: '工作台目录、主 Agent 能力和卡片身份', refs: ['F19', 'X01', 'X02'], mode: 'read', async run(c) {
    const workspace = await openWorkspace(c);
    c.check(!!workspace, '执行电脑返回 Fusion 工作区');
    c.check(Array.isArray(workspace.runs) && Array.isArray(workspace.apps), '工作台列表与应用能力完整');
    const ids = workspace.runs.map(row => row.id); c.equal(new Set(ids).size, ids.length, '工作台身份没有重复');
    for (const run of workspace.runs.filter(r => r.main.bindingId)) {
      c.check(!!run.main.target?.threadId, '绑定后的工作台返回真实主会话导航目标');
      c.check(!!run.main.target?.windowId, '主会话包含路由窗口身份');
    }
    await overview(c);
    return { runs: ids.length, controllers: workspace.apps.filter(r => r.controller).map(r => r.app), availability: workspace.apps.map(r => ({ app: r.app, controller: r.controller, connected: r.connected, reason: r.reason || '' })) };
  } },
  { id: 'fusion.create', title: '独立项目启用并打开主工作台', refs: ['F19', 'X01', 'X02'], mode: 'write', async run(c) {
    const run = await create(c); await open(c, run);
    c.equal(await c.b.read('lastChat.thread'), run.thread, '导航使用真实主会话身份');
    const value = await current(c, run.id);
    c.equal(path.resolve(value.project.root), run.root, '工作台项目归属正确');
    return { id: run.id, app: run.app, thread: run.thread };
  } },
  { id: 'fusion.navigation', title: '工作台→普通会话→工作台与关系面板', refs: ['F19', 'R04', 'X02', 'X08', 'X11'], mode: 'write', async run(c) {
    const run = await create(c);
    await overview(c);
    const normal = await c.target(run.app, 'A', true);
    await open(c, run); await openTasks(c, run);
    c.equal(await c.b.read('currentFusionRun().id'), run.id, '关系面板绑定同一工作台');
    await overview(c);
    await c.open(normal); c.check(await c.b.read('!currentFusionRun()'), '普通会话没有残留工作台身份');
    await open(c, run); c.equal(await c.b.read('lastChat.thread'), run.thread, '重回工作台不是管理 ID 或普通会话');
    return { run: run.id, normal: normal.thread };
  } },
  { id: 'fusion.management', title: '工作台重命名、收藏及恢复不改变任务进度', refs: ['F05', 'F19', 'X11'], mode: 'write', async run(c) {
    const run = await create(c), before = await current(c, run.id), title = 'QA workbench ' + Date.now();
    const card = `[data-fusion-open=${attr(run.id)}]${by('data-computer', c.computer)}`;
    const menu = async () => {
      await c.b.home(); await c.b.click('#ovTabs [data-v="fusion"]');
      await c.b.hold(card); await c.b.wait("sheetKind==='agent-actions'", '工作台管理菜单');
    };
    try {
      await menu(); await c.b.dialog(title, () => c.b.click('#sheet [data-agent-action="rename"]'));
      await c.b.wait(`fusionWorkspaces.get(${attr(c.computer)})?.runs.find(r=>r.id===${attr(run.id)})?.title===${attr(title)}`, '工作台原生重命名回执');
      c.equal((await current(c, run.id)).title, title, '工作台显示已确认的新名称');
      await menu(); await c.b.click('#sheet [data-agent-action="favorite"]');
      await c.b.wait(`!!fusionWorkspaces.get(${attr(c.computer)})?.runs.find(r=>r.id===${attr(run.id)})?.favorite===${!before.favorite}`, '工作台收藏回执');
      c.equal((await current(c, run.id)).tasks.total, before.tasks.total, '管理操作没有创建或删除任务');
      if (!before.favorite) {
        await c.b.click('#ovTabs [data-v="sessions"]');
        await c.b.click('#ovFilters [data-v="favorites"]');
        const shown = await c.b.wait(`(()=>{
          const workspace=fusionWorkspaces.get(${attr(c.computer)})?.runs.find(row=>row.id===${attr(run.id)});
          const tile=document.querySelector(${attr(card)});
          return workspace?.favorite&&tile?.getClientRects().length
            ?{state:fusionOverviewState(workspace), css:[...tile.classList].find(name=>name.startsWith('ov-st-'))?.slice(6),
              main:workspace.main.target.threadId}:null;
        })()`, '自有工作台以 Fusion 卡片进入收藏范围');
        c.equal(shown.css, shown.state, '收藏卡片沿用工作台原生目录对应的产品状态');
        c.equal(shown.main, run.thread, '收藏卡片保持同一主 Agent 原生会话');
        await c.b.click('#ovFilters [data-v="all"]');
        c.check(!await c.b.read(`ovRecs().some(row=>row.threadId===${attr(run.thread)}||row.threadId===${attr(run.id)})
          ||document.querySelector(${attr(card)})`), '普通总览不重复统计工作台或原生主会话');
      }
    } finally {
      if (!!(await current(c, run.id)).favorite !== !!before.favorite) {
        await menu(); await c.b.click('#sheet [data-agent-action="favorite"]');
        await c.b.wait(`!!fusionWorkspaces.get(${attr(c.computer)})?.runs.find(r=>r.id===${attr(run.id)})?.favorite===${!!before.favorite}`, '工作台恢复原收藏状态');
      }
      if ((await current(c, run.id)).title !== before.title) {
        await menu(); await c.b.dialog(before.title, () => c.b.click('#sheet [data-agent-action="rename"]'));
        await c.b.wait(`fusionWorkspaces.get(${attr(c.computer)})?.runs.find(r=>r.id===${attr(run.id)})?.title===${attr(before.title)}`, '工作台恢复原名称');
      }
      await c.b.dismiss();
    }
    return { id: run.id, restored: true };
  } },
  { id: 'fusion.main-direct', title: '主 Agent 直接回复及主模型统计', refs: ['F19', 'R11', 'X03', 'X09'], mode: 'generate', async run(c) {
    const run = await create(c); await open(c, run);
    const before = (await current(c, run.id)).tasks.total;
    const marker = c.marker + '-FUSION-MAIN';
    // A submitted native user message may briefly display busy=false before
    // the real Agent turn starts. Only the NEW assistant output proves progress.
    await c.send({ ...run, app: run.app }, `只回复 ${marker}，不要创建子 Agent、工作任务或操作文件。`, { complete: false });
    const assistant = await c.b.wait(`lastChat?.thread===${attr(run.thread)}
      && lastChat.items.find(i=>i.k==='assistant'&&i.t?.includes(${attr(marker)}))?.i||null`,
      '主 Agent 原生完成标记', c.options.generationTimeout);
    c.check(!!assistant, '收到主 Agent 原生回复');
    await c.b.wait(`lastChat?.thread===${attr(run.thread)}&&!lastChat.busy`, '主 Agent 原生轮次结束', c.options.generationTimeout);
    c.equal((await current(c, run.id)).tasks.total, before, '直接答复没有多派子 Agent');
    const model = await c.b.read('lastChat.model'); c.check(!!model, '主模型数据可见');
    return { run: run.id, model };
  } },
  { id: 'fusion.dispatch', title: '子任务、审阅和交付真实闭环', refs: ['F19', 'X04', 'X05', 'X07'], mode: 'generate', async run(c) {
    const run = await create(c); await open(c, run);
    const marker = c.marker + '-CHILD';
    const started = Date.now(), deadline = started + c.options.generationTimeout, milestones = [];
    const runExpr = `fusionWorkspaces.get(${attr(c.computer)})?.runs.find(r=>r.id===${attr(run.id)})`;
    const waitPhase = async (label, condition) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Fusion ${label} 未完成，已达到全程 ${c.options.generationTimeout}ms 上限`);
      let value;
      try {
        value = await c.b.wait(`(()=>{const r=${runExpr};return r && (${condition}) ? r : null})()`, `Fusion ${label}`, remaining);
      } catch (error) {
        // Report the last REAL source-of-truth projection; no synthetic completion.
        let state = null;
        try {
          state = await c.b.read(`(()=>{const r=${runExpr};return r&&{status:r.status,tasks:r.tasks,works:r.works,busy:lastChat?.busy}})()`);
        } catch {}
        throw new Error(`${error.message}；最后状态 ${JSON.stringify(state)}`);
      }
      const elapsedMs = Date.now() - started;
      milestones.push({ stage: label, elapsedMs });
      console.log(`Fusion QA ${label}: ${elapsedMs}ms`);
      return value;
    };
    const workerModel = c.options.targets?.fusion?.workerModel;
    const worker = workerModel ? `只用 OpenCode 子 Agent。先用 list_models(app="opencode") 核对原生模型 ${workerModel}，缺失时说明原因。` : '';
    const sent = await c.send({ ...run, app: run.app }, `这是隔离测试项目。用 ra_fusion 建立一项工作并用 dispatch 派一个子 Agent 只回复 ${marker}，不读写文件。${worker}
读回任务并用 review 接受真实结果，按该工作项详情的 finish 模板提交正式交付，再回复 ${marker}-DONE。`, { complete: false });
    await waitPhase('已创建子任务', 'r.tasks?.total>0');
    await waitPhase('子任务验收', 'r.tasks?.done>0');
    const value = await waitPhase('工作正式交付', 'r.works?.done>0');
    const reply = `lastChat?.items.find(i=>i.k==='assistant'&&i.t?.includes(${attr(marker + '-DONE')}))`;
    await waitPhase('主控原生回复终态', `lastChat?.busy===false && lastChat.thread===${attr(run.thread)} && ${reply}`);
    c.check(value.tasks.total > 0 && value.tasks.done > 0 && value.works.done > 0, '真实子任务验收与工作交付已登记');
    const replyId = await c.b.read(`${reply}?.i`);
    c.check(!!replyId, '收到同一主会话的原生最终回复');
    return { run: run.id, thread: run.thread, native: sent.native, replyId, tasks: value.tasks, works: value.works, elapsedMs: Date.now() - started, milestones,
      scope: '单子任务闭环；并行、复用和返工仍见待验清单' };
  } },
  { id: 'fusion.stop', title: '停止及核对继续入口', refs: ['F19', 'X10'], mode: 'write', async run(c) {
    const run = await create(c); await open(c, run); await openTasks(c, run);
    await c.b.click('[data-fusion-stop]:not([data-work]):not([data-task])');
    await c.b.wait(`fusionWorkspaces.get(${attr(c.computer)})?.runs.find(r=>r.id===${attr(run.id)})?.status==='stopped'`, '工作台停止回执');
    c.equal((await current(c, run.id)).status, 'stopped', '停止有确定状态');
    c.check(await c.b.has('[data-fusion-resume]'), '保留人工核对继续入口'); return { id: run.id };
  } },
  advancedCase('parallel', '两个隔离子任务的原生执行区间重叠及交付', ['X04', 'X05']),
  advancedCase('dependencies', '依赖任务在前置原生执行和验收后启动及交付', ['X04', 'X05']),
  advancedCase('rework-reuse', '子任务返工、复用原生会话及修订交付', ['X04', 'X05']),
  { id: 'fusion.advanced', title: 'Fusion 高级场景的手工验收边界', refs: ['F19', 'X04', 'X05', 'X06', 'X07', 'X09', 'X10', 'X11', 'X12'], mode: 'manual',
    reason: '计划确认、原生审批／问卷、预算拦截、重启持久化恢复、双工作台串扰及其他复杂分支继续按原文档手工验收。' },
];
