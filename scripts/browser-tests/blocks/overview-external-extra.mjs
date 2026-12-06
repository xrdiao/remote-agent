import { receiptTask, toolPayload } from '../../../lib/mcp-tool-result.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { samePath } from '../../../lib/platform.mjs';
import { Unavailable } from '../browser.mjs';
import { attr, by } from '../context.mjs';
import { assertOverviewPaint, makeOverviewObserver } from '../overview-state-checks.mjs';

const search = '#ovFilters [data-ov-search]';
const oneWeek = 7 * 86400000;
const blocked = (kind, message) => Object.assign(new Unavailable(message), { kind });
const timedOut = error => error.code === 'QA_DEADLINE' || error.message.includes('超时（');
const safeCode = code => /^[a-z][a-z0-9_]{0,95}$/.test(code || '') ? code : 'operation_failed';

function mcpEndpoint() {
  const token = process.env.RA_QA_OVERVIEW_MCP_TOKEN;
  if (!token) throw blocked('external-mcp-token', '缺少机主已授权的 RA_QA_OVERVIEW_MCP_TOKEN');
  let url;
  try { url = new URL(process.env.RA_QA_OVERVIEW_MCP_URL); }
  catch { throw blocked('external-mcp-endpoint', 'RA_QA_OVERVIEW_MCP_URL 必须是已授权机主端点的完整 /mcp 地址'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.pathname !== '/mcp' || url.search || url.hash || url.username || url.password
      || !(url.protocol === 'https:' || loopback && url.protocol === 'http:'))
    throw blocked('external-mcp-endpoint', 'MCP 端点须使用 HTTPS 或本地回环 HTTP，并以 /mcp 结尾');
  return new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: 'error' } });
}

async function callMcp(client, action, params, timeout) {
  const name = action === 'submit_task' ? 'ra_control' : 'ra_read';
  let reply;
  try { reply = await client.callTool({ name, arguments: { action, params } }, undefined, { timeout }); }
  catch (error) {
    const kind = [401, 403].includes(error.code) ? 'external-mcp-grant' : 'external-mcp-transport';
    throw blocked(kind, `MCP ${action} ${kind === 'external-mcp-grant' ? 'OAuth 授权被拒绝' : '传输未获确认'}`);
  }
  if (reply._meta?.['mcp/www_authenticate']) throw blocked('external-mcp-grant', `MCP ${action} 缺少有效 OAuth 授权或控制范围`);
  const value = toolPayload(reply);
  if (!value) {
    try { value = JSON.parse(reply.content.find(item => item.type === 'text')?.text || 'null'); }
    catch { throw new Error(`MCP ${action} 的回执正文无法解析`); }
  }
  if (!value || typeof value !== 'object') throw new Error(`MCP ${action} 缺少结构化回执`);
  if (reply.isError && action !== 'submit_task') {
    const code = safeCode(value.error);
    throw Object.assign(new Error(`MCP ${action} 返回 ${code}`), { code });
  }
  return value;
}

function checkTask(c, task, target, promptHash, id) {
  c.check(task?.task_id && (!id || task.task_id === id) && task.app === target.app && task.thread_id === target.thread
    && task.window_id === target.window && samePath(task.project, target.root) && task.prompt_sha256 === promptHash,
  'MCP 任务回执对应本轮专用应用、窗口、线程、项目和提示');
  return task;
}

const hasNativeReceipt = task => ['ACKNOWLEDGED', 'RUNNING', 'WAITING', 'COMPLETED'].includes(task?.state)
  && task.native_request_id === task.task_id && !!task.native_message_id && !task.native_queued;

function preserveUnknown(c, target, operationId, taskId) {
  const reason = '原操作结果未知，保留原线程和项目以便继续只读核对';
  c.cleanup.errors.push({ app: target.app, computer: target.comp, thread: target.thread, root: target.root,
    operationId, taskId, error: reason });
  c.owned.splice(c.owned.indexOf(target), 1);
  return blocked('external-mcp-unknown', `${reason}（${operationId}）`);
}

async function submitOnce(c, call, target, prompt, promptHash, operationId) {
  const params = { app: target.app, project_path: target.root, window_id: target.window, thread_id: target.thread,
    prompt, when: 'idle', operation_id: operationId, detail: true };
  let receipt;
  try { receipt = await call('submit_task', params, c.options.generationTimeout); }
  catch (error) {
    if (error.kind === 'external-mcp-grant') throw error;
    c.b.steps.push({ action: 'overview-mcp-submit-uncertain', operationId });
  }
  const confirmOperation = value => c.check(value.operation_id === operationId && value.operation === 'submit_task' && value.computer_id === target.comp,
    '持久回执对应同一电脑和唯一提交操作 ID');
  if (receipt?.operation) confirmOperation(receipt);
  if (receipt?.operation_id) c.equal(receipt.operation_id, operationId, 'MCP 返回原提交操作 ID');
  if (receipt?.state === 'UNKNOWN' || !receipt) {
    let taskId = receipt?.task_id;
    c.b.steps.push({ action: 'overview-mcp-original-lookup', operationId, taskId });
    try {
      receipt = await c.b.wait(async () => {
        let original;
        try { original = await call('operation_status', { operation_id: operationId, detail: true }); }
        catch (error) { if (error.code === 'operation_not_found') return null; throw error; }
        confirmOperation(original);
        if (original.state !== 'UNKNOWN') return original;
        if (!original.task_id) return null;
        taskId = checkTask(c, receiptTask(original), target, promptHash, taskId).task_id;
        const recovered = checkTask(c, await call('get_task', { task_id: taskId, detail: true }), target, promptHash, taskId);
        return hasNativeReceipt(recovered) ? { ...original, state: recovered.state, result: recovered } : null;
      }, '只读查询外部派发原操作及其原任务 ID');
    } catch (error) {
      const unknown = preserveUnknown(c, target, operationId, taskId);
      throw timedOut(error) || error.kind?.startsWith('external-mcp-') ? unknown : error;
    }
  }
  const task = receipt.result && checkTask(c, receiptTask(receipt), target, promptHash);
  if (!hasNativeReceipt(task)) {
    const code = safeCode(task?.error || receipt.error);
    if (receipt.state === 'QUEUED' || receipt.state === 'BLOCKED' || /(?:_unavailable|_not_ready|_outside_paired_root|_not_connected)$/.test(code))
      throw blocked('external-native-dispatch', `${target.app} 外部任务派发受阻（${receipt.state || code} / ${code}）`);
    throw Object.assign(new Error(`${target.app} 缺少唯一原生派发回执（${receipt.state || code} / ${code}）`), { kind: 'native-rejection' });
  }
  c.equal(receipt.operation_id, operationId, '原生回执已关联持久化提交操作');
  c.b.steps.push({ action: 'overview-mcp-native-receipt', operationId, taskId: task.task_id,
    requestId: task.native_request_id, messageId: task.native_message_id, state: task.state, app: task.app, thread: task.thread_id });
  return task;
}

async function showScope(c, query) {
  const { b } = c;
  await b.home();
  await b.click('#ovTabs [data-v="sessions"]');
  if (await b.read('ovS.comp') !== c.computer) await b.selectComputerScope(c.computer);
  await b.fill(search, query);
  await b.wait(`ovS.level==='sessions'&&ovS.status==='total'&&!ovS.proj&&!ovS.open
    &&ovS.comp===${attr(c.computer)}&&ovS.query===${attr(query)}&&document.visibilityState==='visible'`, '配对手机概览的专用搜索范围');
}

async function signedRows(c, target, control) {
  const snapshot = await c.overview();
  c.equal(snapshot.id, c.computer, '签名服务端概览来自正确电脑');
  const select = session => {
    const rows = snapshot.sessions.filter(row => row.app === session.app && row.threadId === session.thread
      && !row.host && samePath(row.workspace, session.root));
    c.check(rows.length <= 1, '签名目录的专用项目和线程没有重复行');
    if (!rows.length) return null;
    const { windowId, busy, waiting, statusKnown, run, dormant, favorite, lastMessageAt, lastActivityAt } = rows[0];
    return { windowId, known: statusKnown, busy, waiting, run: run || null, dormant: !!dormant,
      favorite: !!favorite, lastMessageAt: lastMessageAt || 0, lastActivityAt: lastActivityAt || 0 };
  };
  return { at: snapshot.now, target: select(target), control: select(control) };
}

const idle = native => native?.known === true && native.busy === false && !native.waiting;
const inactive = (native, at) => idle(native) && !native.favorite && native.run?.status !== 'unknown'
  && (!native.lastActivityAt || at - native.lastActivityAt > oneWeek);
const controlState = native => JSON.stringify([native?.known, native?.busy, native?.waiting || '',
  native?.run?.id, native?.run?.status, native?.lastMessageAt || 0, native?.lastActivityAt || 0]);

async function readConversation(c, target, marker, messageId) {
  return c.b.wait(`(()=>{
    if(currentComputer()?.id!==${attr(target.comp)}||currentApp!==${attr(target.app)}
      ||!windowReady||selectedConversation.navigation||chatStale||lastChat?.thread!==${attr(target.thread)}||lastChat.busy)return null;
    const items=lastChat.items, matching=items.filter(row=>row.k==='human'&&row.t?.includes(${attr(marker)}));
    const human=matching[0], latest=items.findLast(row=>row.k==='human');
    const reply=human&&items.slice(items.indexOf(human)+1).findLast(row=>row.k==='assistant'&&row.t?.trim()===${attr(marker)});
    return {markedUsers:matching.length,hasMarker:items.some(row=>row.t?.includes(${attr(marker)})), humanId:human?.i||null,
      exactReceipt:!!human&&(human.i===${attr(messageId)}||human.nativeIds?.includes(${attr(messageId)})),
      latestHuman:latest?.i||null,replyId:reply?.i||null,turnId:lastChat.run?.id||lastChat.performance?.runId||null};
  })()`, '精确线程的非陈旧原生对话');
}

async function externalTransitions(c, app) {
  const { b, options } = c;
  const transport = mcpEndpoint();
  const client = new Client({ name: 'ra-overview-browser-qa', version: '1.0.0' });
  const call = (action, params, timeout = options.timeout) => callMcp(client, action, params, timeout);
  let trace;
  try {
    let tools;
    try {
      await client.connect(transport, { timeout: options.timeout });
      ({ tools } = await client.listTools(undefined, { timeout: options.timeout }));
    } catch (error) {
      if ([401, 403].includes(error.code)) throw blocked('external-mcp-grant', '机主 MCP OAuth 授权被拒绝');
      throw blocked('external-mcp-endpoint', '机主 MCP 端点的初始化或工具发现未获确认');
    }
    const { devices } = await call('list_devices', {});
    if (!devices?.some(row => row.computer_id === c.computer))
      throw blocked('external-mcp-computer', 'OAuth MCP 授权指向另一台电脑');
    if (!tools.some(tool => tool.name === 'ra_control'))
      throw blocked('external-mcp-grant', 'OAuth MCP 授权没有 ra:control 范围');

    const operationId = randomUUID(), query = `overview-external-${operationId.slice(0, 8)}`;
    const control = await c.target(app, query + '-control', true);
    const target = await c.target(app, query + '-target', true);
    c.check(control.thread && target.thread && control.thread !== target.thread && !samePath(control.root, target.root)
      && c.owned.includes(target) && c.owned.includes(control), '目标和对照均为本轮独立项目的真实原生会话');
    const { apps } = await call('list_app_capabilities', { app, detail: true, include_sessions: true });
    const capability = apps?.[app];
    if (!capability?.service_available)
      throw blocked('external-native-provider', `${app} 原生服务不可用（${safeCode(capability?.limitations?.[0])}）`);
    const sameTarget = row => row.thread_id === target.thread && row.window_id === target.window && samePath(row.workspace, target.root);
    if (!capability.sessions?.some(row => sameTarget(row) && row.sendable))
      throw blocked('external-mcp-target', `${app} 授权范围内没有可派发的精确线程（${safeCode(capability.limited?.find(sameTarget)?.reason)}）`);

    await showScope(c, query);
    const card = by('data-ov-session', target.key);
    const observer = makeOverviewObserver(c, target, card);
    const controlObserver = makeOverviewObserver(c, control);
    try {
      await b.wait(async () => {
        const view = await observer.read();
        return inactive(view.native, view.directoryAt);
      }, '专用线程真实空闲、非近期活动且状态已知');
    } catch (error) {
      if (!timedOut(error)) throw error;
      b.steps.push({ action: 'overview-external-baseline-unavailable', view: await observer.read() });
      throw blocked('external-inactive-baseline', `${app} 无法建立状态已知的真实不常用会话`);
    }
    const baseline = await signedRows(c, target, control);
    b.steps.push({ action: 'overview-external-signed-stage', stage: '派发前', ...baseline });
    if (!inactive(baseline.target, baseline.at) || baseline.target.dormant || baseline.target.windowId !== target.window)
      throw blocked('external-inactive-baseline', `${app} 签名服务端没有确认同一窗口的真实不常用会话`);
    if (!baseline.control || baseline.control.busy || baseline.control.waiting)
      throw blocked('external-control-baseline', `${app} 未取得空闲的原生对照线程`);
    await c.revealCard(target, 'sessions');
    const labels = await b.read("({inactive:ovT('不常用'),run:ovT('运行中'),done:ovT('已完成'),idle:ovT('空闲'),runningGroup:ovT('进行中')})");
    const visible = (state, key, status = key) => !state.conversation && !state.opened && !state.scope
      && state.level === 'sessions' && state.filter === 'total' && state.visibility === 'visible' && state.card?.visible
      && state.card.state === status && state.card.badge === labels[key] && state.bucket === key
      && (status === 'idle' ? state.card.group === key
        : state.card.divider?.startsWith((key === 'run' ? labels.runningGroup : labels.done) + ' · '));
    const initial = await observer.observe('外部派发前不常用', idle,
      state => visible(state, 'inactive', 'idle') && !state.common && !state.unread && state.runningCount === 0 && state.waitingCount === 0);
    const comparison = await controlObserver.read();
    c.check(comparison.native && !comparison.unread, '独立对照线程有目录行且无本轮未读');
    assertOverviewPaint(c, initial);

    async function verifyStage(stage, ui, matches) {
      const signed = await signedRows(c, target, control);
      const neighbor = await controlObserver.read();
      b.steps.push({ action: 'overview-external-signed-stage', stage, ...signed, controlView: neighbor });
      c.check(matches(signed.target), `签名服务端确认同一线程的${stage}状态`);
      c.equal(controlState(signed.control), controlState(baseline.control), `签名对照线程在${stage}保持原活动与状态`);
      c.equal(controlState(neighbor.native), controlState(comparison.native), `页面目录中对照线程在${stage}保持原状态`);
      c.equal(neighbor.unread?.runId, comparison.unread?.runId, `对照线程在${stage}没有新增未读`);
      c.equal(neighbor.card?.state, comparison.card?.state, `对照卡片在${stage}没有切换状态`);
      c.equal(neighbor.bucket, comparison.bucket, `对照线程在${stage}没有切换分组`);
      c.equal(ui.totalCount, initial.totalCount, `${stage}仍在相同的概览统计范围`);
      assertOverviewPaint(c, ui);
    }

    const marker = `RAQA-EXTERNAL-${operationId}`;
    const prompt = `Run exactly one local terminal command: sleep 15. Wait for it to exit successfully, then reply only ${marker}. Do not change files.`;
    const promptHash = createHash('sha256').update(prompt).digest('hex');
    const eventStart = b.events.length, stepStart = b.steps.length;
    trace = b.traceNavigation;
    b.traceNavigation = true;
    b.steps.push({ action: 'overview-external-mcp-submit', operationId, app, thread: target.thread, window: target.window, root: target.root });
    let task, submitError, running;
    const dispatch = submitOnce(c, call, target, prompt, promptHash, operationId).then(value => { task = value; }, error => { submitError = error; });
    function checkNativeActivity(native) {
      if (native?.waiting || task?.state === 'WAITING') throw blocked('external-native-waiting', `${app} 原生任务等待确认`);
      if (native?.run?.id && native.run.id !== initial.native.run?.id && ['error', 'stopped'].includes(native.run.status))
        throw Object.assign(new Error(`${app} 原生轮次在预期完成前结束（${native.run.status}）`), { kind: 'native-rejection' });
    }
    try {
      running = await observer.observe('外部派发进入原生运行状态', native => {
        if (submitError) throw submitError;
        checkNativeActivity(native);
        return native?.known === true && native.busy === true && native.run?.status === 'running'
          && !!native.run.id && native.run.id !== initial.native.run?.id;
      }, state => visible(state, 'run') && state.common && state.runningCount === 1 && !state.unread, options.generationTimeout);
      await verifyStage('运行中', running, row => row?.known === true && row.busy === true
        && row.run?.id === running.native.run.id && row.run.status === 'running');
    } finally {
      await dispatch;
      if (submitError) throw submitError;
    }
    const runId = running.native.run.id;
    if (app === 'opencode') c.equal(runId, task.native_message_id, 'OpenCode 概览轮次使用原生用户消息 ID');

    const completedRun = native => idle(native) && native.run?.id === runId && native.run.status === 'completed';
    const signedComplete = row => completedRun(row) && row.lastActivityAt > baseline.target.lastActivityAt
      && row.lastActivityAt >= running.native.run.startedAt;
    const completed = await observer.observe('外部原生完成且未读', native => {
      checkNativeActivity(native);
      return completedRun(native);
    }, state => visible(state, 'done') && state.common && state.native.lastActivityAt > baseline.target.lastActivityAt
      && state.unread?.runId === runId && state.runningCount === 0, options.generationTimeout);
    await verifyStage('完成未读', completed, signedComplete);
    const terminal = await b.wait(async () => {
      const result = checkTask(c, await call('get_task', { task_id: task.task_id }), target, promptHash, task.task_id);
      if (result.state === 'WAITING') throw blocked('external-native-waiting', `${app} 原生任务等待确认`);
      return ['COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(result.state) ? result : null;
    }, '同一 MCP 任务的原生终态', options.generationTimeout);
    b.steps.push({ action: 'overview-external-native-terminal', operationId, taskId: terminal.task_id, state: terminal.state,
      messageId: terminal.native_message_id, lastUserMessageId: terminal.native_last_user_message_id });
    if (terminal.state === 'UNKNOWN') throw preserveUnknown(c, target, operationId, terminal.task_id);
    c.check(terminal.state === 'COMPLETED' && terminal.output?.trim() === marker
      && terminal.native_message_id === task.native_message_id,
    'MCP 原生终态确认同一输入回执后的专用回复');

    c.check(!b.events.slice(eventStart).some(event => event.type === 'send'
      || event.type === 'navigation-request' && (event.thread === target.thread || event.id === target.thread || event.id?.endsWith(':' + target.thread)))
      && !b.steps.slice(stepStart).some(step => step.selector?.includes(card)),
    '完成未读出现前手机没有发送或打开目标卡片');
    await b.click(`${card} [data-ov="full"]`);
    const reply = await readConversation(c, target, marker, task.native_message_id);
    c.check(reply.markedUsers === 1 && reply.exactReceipt && reply.latestHuman === reply.humanId && reply.replyId,
      '打开未读卡片后回读唯一匹配原生回执的消息和回复');
    if (app === 'codex') c.equal(reply.turnId, runId, 'Codex 概览轮次对应原生 turnId');

    await showScope(c, query);
    await c.revealCard(target, 'sessions');
    const read = await observer.observe('打开后已读并回归常用空闲', completedRun,
      state => visible(state, 'idle') && state.common && !state.unread && state.runningCount === 0);
    await verifyStage('已读', read, signedComplete);
    await c.open(control);
    c.check(!(await readConversation(c, control, marker, task.native_message_id)).hasMarker, '独立对照线程原生正文没有本轮标记');
    return { operationId, taskId: task.task_id, thread: target.thread, controlThread: control.thread,
      messageId: task.native_message_id, runId, replyId: reply.replyId, snapshots: observer.snapshots };
  } finally {
    if (trace !== undefined) b.traceNavigation = trace;
    await client.close();
  }
}

export default [{
  id: 'overview.external-transitions',
  title: '外部 OAuth MCP 派发使不常用会话迁移为运行、完成未读与已读',
  refs: ['F03', 'R01'],
  mode: 'generate',
  apps: ['codex', 'cursor', 'devin', 'opencode'],
  run: externalTransitions,
}];
