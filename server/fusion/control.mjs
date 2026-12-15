import { fusionExecutionPrinciples } from '../../lib/agent-execution-principles.mjs';
import { collaborationTasks, collaborationState } from './collaboration.mjs';
import { normalizeFusionQuestionOptions } from './contract.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { insidePath, localFilePath, pathKey } from '../../lib/platform.mjs';
import { workspaces } from '../../lib/files.mjs';
import { commitFusion, fusionProject, fusionEffect, newFusionAttempt, fusionAttemptWorkIds, fusionNativeReceipt, NATIVE_UNSETTLED } from './state.mjs';
import { FUSION_TIERS, validateExecution, validateCost, fusionModelView } from './cost.mjs';
import { hubWorkerTarget, verifyHubWorkerProject } from './hub-worker.mjs';
import { peerFileScopePath, peerGrantAccess } from './hub-worker-tools.mjs';
import { fusionProviders } from '../agents/registry-access.mjs';
import { indexFusionRun } from './run-index.mjs';
import { LEGACY_FUSION_ACTIONS, ACTION_FIELDS, FusionControlError, WORKSPACE_VIEWS, EVIDENCE_FIELDS, scopeList, normalizeFusionRead, validateFusionAction, validateFusionSnapshot } from './contract.mjs';
export { FUSION_TOOLS, FUSION_FAST_TOOLS } from './contract.mjs';

const FUSION_SCHEDULING = 'dependsOn 指定须先验收的前置任务。同一 Worker 顺序执行，各 Task 保有自己的输入、Attempt 和评审。';

export function unconfirmedControlDiagnostic(run, event) {
  return event.type === 'control_error' && !event.data.workId && run.effects.some(effect =>
    effect.kind === 'tool-reply' && effect.status === 'outcomeUnknown'
    && fusionNativeReceipt(effect.data)?.value === null && effect.data.eventIds.includes(event.id));
}

function text(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少 ${label}`);
  return value;
}
function workerLabel(value) {
  text(value, 'Worker 职责短名 label');
  if (/[\r\n]/.test(value) || Array.from(value.trim()).length > 32) throw new Error('Worker 职责短名需要单行、最多32个字符，概括职责，不复制整段任务目标');
  return value.trim();
}
function array(value, label) {
  if (!Array.isArray(value) || !value.length || value.some(item => typeof item !== 'string' || !item.trim())) throw new Error(`${label} 需要非空文字列表`);
  return value;
}
export function fusionActor(controller, native) {
  const binding = controller.bindings.find(row => row.id === controller.main.bindingId);
  if (!binding || native.threadId !== binding.threadId || !native.turnId || native.requestId === undefined)
    throw new Error('管理请求不属于已绑定主 Agent 的真实原生轮次');
  return `${binding.id}:${native.turnId}:${String(native.requestId)}`;
}
function evidenceRead(attempt, query) {
  return { action: 'read_task', taskId: attempt.taskId, attemptId: attempt.id, query };
}
function diffFiles(diff = '') {
  return diff.split(/(?=^diff --git )/m).filter(Boolean);
}
function diffFileView(diff, index) {
  return { index, header: diff.startsWith('diff --git ') ? diff.split('\n', 1)[0] : '',
    binary: /^(?:GIT binary patch|Binary files .+ differ)\r?$/m.test(diff), characters: diff.length };
}
function resultView(attempt) {
  if (!attempt.result) return null;
  const { text = '', ...result } = attempt.result;
  return { ...result, text: { preview: text.slice(0, 600), characters: text.length, read: evidenceRead(attempt, { section: 'result' }) } };
}
function snapshotView(attempt, snapshot) {
  const value = attempt[snapshot];
  if (!value) return null;
  const { diff = '', ...metadata } = value;
  return { ...metadata, diff: { characters: diff.length, files: diffFiles(diff).map((diff, index) => {
    const file = diffFileView(diff, index);
    return { ...file, ...(file.binary ? { inspect: '使用项目中的原生图片／文件查看能力核对；二进制补丁不作为聊天文本读取' }
      : { read: evidenceRead(attempt, { section: 'diff', snapshot, fileIndex: index }) }) };
  }) } };
}
export function fusionEventView(controller, event) {
  if (!['task_result', 'native_error'].includes(event.type) || !event.data.attemptId) return event;
  const { result, changes, usage, ...data } = event.data;
  const attempt = controller.attempts.find(row => row.id === data.attemptId);
  return { ...event, data: { ...data, ...(attempt ? { evidence: { status: attempt.status,
    completed: attempt.result?.completed, error: attempt.result?.error,
    preview: attempt.result?.text?.slice(0, 600),
    ...(attempt.taskId ? { read: { action: 'read_task', taskId: attempt.taskId, attemptId: attempt.id } } : {}) } } : {}) } };
}
function readEvidence(attempt, query) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) throw new Error('read_task input 需要证据读取条件的 JSON 对象');
  let value;
  const reference = { taskId: attempt.taskId, attemptId: attempt.id, section: query.section };
  if (query.section === 'result') value = attempt.result?.text || '';
  else if (query.section === 'diff') {
    const snapshot = query.snapshot ?? 'changes';
    if (!['baseline', 'changes'].includes(snapshot)) throw new Error('未知差异快照');
    const files = diffFiles(attempt[snapshot]?.diff);
    if (!Number.isInteger(query.fileIndex) || !files[query.fileIndex]) throw new Error('请选择证据目录中的差异文件 fileIndex');
    value = files[query.fileIndex];
    Object.assign(reference, { snapshot, fileIndex: query.fileIndex });
    const file = diffFileView(value, query.fileIndex);
    if (file.binary) return { ...reference, ...file, inspect: '请使用原生图片／文件查看能力核对项目文件；完整补丁保存在该 Attempt 的审计记录' };
  } else throw new Error('未知证据类型 section');
  return textPage(value, query, reference);
}
function textPage(value, query, reference) {
  const offset = query.offset ?? 0, length = query.length ?? 12000;
  if (!Number.isInteger(offset) || offset < 0 || offset > value.length) throw new Error('offset 必须是证据文本范围内的非负整数');
  if (!Number.isInteger(length) || length <= 0) throw new Error('length 必须是正整数');
  const end = Math.min(value.length, offset + length);
  return { ...reference, offset, totalCharacters: value.length, text: value.slice(offset, end), nextOffset: end < value.length ? end : null };
}
function workspaceRead(view, id, section) {
  if (view === 'work') return { action: 'read_workspace', workId: id, ...(section ? { query: { section } } : {}) };
  return { action: 'read_workspace', query: { view, ...(id ? { id } : {}) } };
}
function reviewTemplate(task, attempt) {
  return { action: 'review', taskId: task.id, attemptId: attempt.id, verdict: '', summary: '' };
}
function workSources(controller, workId) {
  return controller.attempts.filter(attempt => attempt.endedAt && attempt.result && fusionAttemptWorkIds(controller, attempt).includes(workId))
    .map(attempt => ({ attemptId: attempt.id, kind: attempt.kind, taskId: attempt.taskId, status: attempt.status,
      ...(attempt.taskId ? { read: { action: 'read_task', taskId: attempt.taskId, attemptId: attempt.id } } : { native: attempt.native }) }));
}
function deliveredFailure(work, attemptId) {
  if (!attemptId) return;
  for (const delivery of work.deliveries) {
    const evidence = delivery.evidence?.find(row => row.attemptId === attemptId && row.outcome === 'failed');
    if (evidence) return evidence;
  }
}
export function fusionPendingReviews(controller, index = indexFusionRun(controller)) {
  const tasks = index('tasks');
  const works = index('works');
  const attempts = index('attempts'), continuedThrough = new Map();
  for (const command of controller.commands) if (command.action === 'continue_task') {
    const next = attempts.get(command.result.attemptId);
    if (next) continuedThrough.set(next.taskId, Math.max(continuedThrough.get(next.taskId) || 0, next.created));
  }
  return controller.attempts.filter(attempt => {
    const task = tasks.get(attempt.taskId), work = works.get(task?.workId);
    const continued = continuedThrough.get(attempt.taskId) >= attempt.endedAt;
    return attempt.kind === 'task' && (attempt.status === 'awaiting_review' || attempt.status === 'failed' && !continued) && attempt.endedAt
      && task && (!controller.projectScoped || task.attemptIds.at(-1) === attempt.id) && !task.stopRequested && task.status !== 'cancelled' && work && !['completed', 'failed', 'stopped'].includes(work.status)
      && (attempt.status !== 'failed' || !deliveredFailure(work, attempt.id));
  }).map(attempt => {
    const work = works.get(attempt.workId), plan = work.plans.find(row => row.id === work.planId);
    const questions = controller.questions.filter(row => !row.answeredAt && row.workId === work.id
      && (row.attemptId ? row.attemptId === attempt.id : !row.taskId || row.taskId === attempt.taskId)).map(row => row.id);
    const waitingFor = { ...(questions.length ? { questions } : {}),
      ...(plan?.requiresConfirmation && !plan.confirmed && !plan.decision ? { planId: plan.id } : {}) };
    return { workId: attempt.workId, taskId: attempt.taskId, attemptId: attempt.id,
      ...(attempt.status === 'failed' ? { outcome: 'failed' } : {}),
      ...(Object.keys(waitingFor).length ? { waitingFor } : {}),
      read: { action: 'read_task', taskId: attempt.taskId, attemptId: attempt.id } };
  });
}
export function fusionReviewQueue(controller, index = indexFusionRun(controller)) {
  const items = fusionPendingReviews(controller, index);
  return { total: items.length, items: items.slice(0, 4), read: workspaceRead('reviews') };
}
function taskMemory(task) {
  const byAttempt = new Map(task.reviews.map(review => [review.attemptId, review]));
  const review = task.attemptIds.map(id => byAttempt.get(id)).findLast(Boolean);
  return { taskId: task.id, workerId: task.workerId, status: task.status,
    summary: review?.summary || null, verdict: review?.verdict || null, reviewedAt: review?.at || null,
    attemptId: review?.attemptId || task.attemptIds.at(-1),
    read: { action: 'read_task', taskId: task.id } };
}
export function fusionWorkspaceView(controller, query = {}, providers = fusionProviders) {
  if (query.view === 'dispatch') return {
    project: controller.project, tier: FUSION_TIERS[controller.tier], budget: controller.budget,
    works: controller.works.filter(work => !['completed', 'stopped'].includes(work.status))
      .map(({ id, title, status, workerTargets }) => ({ id, title, status, workerTargets, read: workspaceRead('work', id) })),
    agents: controller.agents.map(agent => {
      const { assignment, project } = workerResource(controller, agent);
      return { id: agent.id, label: agent.label, status: agent.status, app: assignment?.app, projectId: project?.id,
        read: workspaceRead('worker', agent.id) };
    }),
    protocol: workspaceRead('protocol'),
  };
  const index = indexFusionRun(controller);
  const { app, model, effort, bindingId } = controller.main;
  const assignments = index('assignments');
  const latestAssignments = new Map(controller.assignments.filter(row => row.agentId).map(row => [row.agentId, row]));
  const reviewsByAttempt = new Map(controller.tasks.flatMap(task => task.reviews.map(review => [review.attemptId, review])));
  const workerAttempts = new Map(), workerTasks = new Map(), workMemories = new Map(), unsettledTasks = new Set(), latestTaskAttempts = new Map();
  const worksById = index('works');
  for (const attempt of controller.attempts) {
    if (attempt.taskId) latestTaskAttempts.set(attempt.taskId, attempt);
    if (NATIVE_UNSETTLED.includes(attempt.status)) unsettledTasks.add(attempt.taskId);
    const id = assignments.get(attempt.assignmentId)?.agentId;
    if (id) { if (!workerAttempts.has(id)) workerAttempts.set(id, []); workerAttempts.get(id).push(attempt); }
  }
  for (const task of controller.tasks) {
    if (task.workerId) {
      if (!workerTasks.has(task.workerId)) workerTasks.set(task.workerId, []);
      workerTasks.get(task.workerId).push(task);
    }
    const review = task.reviews.at(-1);
    if (review?.summary && (!workMemories.has(task.workId) || review.at >= workMemories.get(task.workId).at))
      workMemories.set(task.workId, { ...taskMemory(task), at: review.at });
  }
  const common = { id: controller.id, revision: controller.revision, computer: controller.computer, view: query.view || 'overview',
    status: controller.status, stopRequested: controller.stopRequested, blockedReason: controller.blockedReason,
    pendingReviews: fusionReviewQueue(controller, index),
    events: controller.events.filter(event => !event.deliveredTo).map(event => fusionEventView(controller, event)) };
  if (query.view === 'reviews') return { ...common, ...textPage(JSON.stringify(fusionPendingReviews(controller, index)), query, { view: 'reviews' }) };
  if (query.view === 'history') return { ...common, ...textPage(JSON.stringify(controller.works.map(work => ({ id: work.id,
    title: work.title, status: work.status, summary: work.deliveries.at(-1)?.summary || null, read: workspaceRead('work', work.id) }))), query, { view: 'history' }) };
  const selectedWork = query.view === 'work' ? findWork(controller, query.id) : null;
  if (selectedWork && query.section) {
    if (!['plans', 'deliveries', 'sources'].includes(query.section)) throw new FusionControlError('工作项 section 需要 plans、deliveries 或 sources',
      'query.section', ['plans', 'deliveries', 'sources'], workspaceRead('work', selectedWork.id));
    const value = query.section === 'sources' ? workSources(controller, selectedWork.id) : selectedWork[query.section];
    return { ...common, ...textPage(JSON.stringify(value), query, { view: 'work', workId: selectedWork.id, section: query.section }) };
  }
  if (query.view === 'worker' && !controller.agents.some(row => row.id === query.id)) throw new FusionControlError('Worker 不存在', 'input.id', '默认agents索引中的真实id，复制其read', { action: 'read_workspace' });
  const sources = selectedWork && currentPlan(selectedWork)?.confirmed ? workSources(controller, selectedWork.id) : null;
  const result = { ...common, main: { app, model, effort, bindingId },
    project: controller.project, tier: controller.tier, budget: controller.budget, scheduling: FUSION_SCHEDULING,
    apps: providers.list().map(({ app, name, controller, worker }) => ({ app, name, controller, worker })),
    protocol: query.view !== 'protocol' ? { required: ACTION_FIELDS, read: workspaceRead('protocol'),
      views: `默认agents是子代理索引；工作详情用顶层workId，query 只填 section 及分页；其他view=${WORKSPACE_VIEWS.join('/')}，worker需id。复制read，原文沿nextOffset继续。` } : { required: ACTION_FIELDS, evidence: EVIDENCE_FIELDS,
      read_workspace: '工作详情用顶层workId，不填input.view/id；input只承载section/offset/length。其他读取复制返回read。',
      create_work: '工作项沿用主控项目。远端调用由目标 Core 管理，调用成本未知时不设数字预算。',
      plan: '登记范围和判据，派工用 dispatch。scope 填非空项目相对路径列表。文字说明写 summary。更新方案可保留仍有效的判据 ID。主控自行执行无需创建 Task。若需用户确认，等明确批准。',
      taskId: 'Task是工作记录，Worker是负责人；同一Worker可负责多个Task，各自输入、执行和评审独立，不因复用覆盖。id在工作台内唯一；主控自做不创建Task。',
      dispatch: '填 goal 和执行工作区 scope。省略 target 使用本机项目。target 可用本工作项已授权别名或 {target,workspace,app}，scope 按该目录解释。要在本机开发并读取其他电脑时，在 peerGrants 按电脑 ID 分别指定 read 和实际绝对 paths。',
      ...(providers.get(app)?.legacyDispatch && { legacyDispatch: providers.get(app).legacyDispatch }),
      wait: '等待工作台事件。传统模式存在待验收结果时会返回当前阻塞。',
      continue_task: '提供 taskId 与 prompt，续接原 Task、Worker 与原生上下文；可选 access、scope、peerGrants 更新下一轮权限，不超过该工作项原始授权。peerGrants 单独控制附加电脑和文件路径，{} 撤销全部远端授权。',
      peer: '主 Agent 可用 peer={tool:"rd_read",arguments:{action:"list_nodes"}} 发现本工作项授权的电脑，已知目标时直接调用 rd_read/rd_control。transfer_file 在接收端发起。多工作项时指定 workId。',
      workers: '按需读取已有 Worker 的近期结果。',
      list_models: '读取已登记的原生型号和可用设置。',
      review: '核对真实输出后提交 taskId、verdict 和 summary，说明核对结果。attemptId 可指定历史待审轮次。',
      finish: '用 workId 和 summary 登记实际交付。可附 evidence。系统核对用户问题、必需子任务验收和原生终态。',
      ask_user: '登记完整问题和选项，主对话使用同一问题。结果相关问题给taskId／attemptId，回答前暂停该结果处置；普通回复不另写提问。' },
    works: controller.works.filter(work => !selectedWork || work.id === selectedWork.id).map(work => {
      const current = selectedWork || !['completed', 'stopped'].includes(work.status);
      return { ...(current ? workView(work) : { id: work.id, title: work.title, status: work.status, project: work.project }),
        memory: work.status === 'completed' && work.deliveries.length
          ? { summary: work.deliveries.at(-1).summary, read: workspaceRead('work', work.id) } : workMemories.get(work.id) || null,
        read: workspaceRead('work', work.id),
        ...(selectedWork ? { readPlans: workspaceRead('work', work.id, 'plans'),
          readDeliveries: workspaceRead('work', work.id, 'deliveries') } : {}) };
    }),
    tasks: controller.tasks.filter(task => (!selectedWork || task.workId === selectedWork.id) && (task.status !== 'accepted'
      && !['completed', 'stopped'].includes(worksById.get(task.workId)?.status) || unsettledTasks.has(task.id)))
      .map(task => ({ id: task.id, workId: task.workId, goal: task.goal, status: task.status,
      nativeStatus: latestTaskAttempts.get(task.id)?.status, submission: latestTaskAttempts.get(task.id)?.submission,
      access: task.access, required: task.required, executor: task.executor, workerId: task.workerId, dependsOn: task.dependsOn,
      attemptId: task.attemptIds.at(-1), sessionRoute: latestTaskAttempts.get(task.id)?.sessionRoute,
      reason: latestTaskAttempts.get(task.id)?.reason, pendingInputIds: task.inputs.filter(row => !row.deliveredAt).map(row => row.id) })),
    ...(selectedWork ? { memory: controller.tasks.filter(task => task.workId === selectedWork.id && task.status === 'accepted').map(taskMemory) } : {}),
    agents: controller.agents.filter(agent => query.view !== 'worker' || agent.id === query.id).map(({ id, label, bindingId }) => {
      const binding = controller.bindings.find(row => row.id === bindingId);
      const assignment = latestAssignments.get(id);
      const task = controller.tasks.find(row => row.id === assignment?.taskId);
      const attempts = workerAttempts.get(id) || [];
      const active = attempts.find(row => NATIVE_UNSETTLED.includes(row.status));
      const queued = attempts.filter(row => row.status === 'queued');
      const ended = attempts.findLast(row => row.endedAt);
      const tasks = workerTasks.get(id) || [];
      const reviewedAt = tasks.reduce((at, task) => task.reviews.reduce((latest, row) => Math.max(latest, row.at || 0), at), 0);
      const detailed = query.view === 'worker';
      const review = !detailed ? null : tasks.flatMap(task => task.reviews.map(review => ({ ...review, taskId: task.id })))
        .reduce((latest, review) => !latest || review.at > latest.at ? review : latest, null);
      const verified = attempts.findLast(row => row.status === 'accepted' && reviewsByAttempt.get(row.id)?.summary);
      const memory = verified && reviewsByAttempt.get(verified.id).summary;
      return { id, label, bindingId, app: assignment?.app, model: assignment?.model, effort: assignment?.effort,
        project: binding?.project || controller.works.find(row => row.id === task?.workId)?.project,
        status: active?.status || (queued.length ? 'queued' : 'idle'), currentTaskId: active?.taskId || '',
        queuedTaskIds: queued.map(row => row.taskId), taskCount: tasks.length, lastTaskId: task?.id || '', read: workspaceRead('worker', id),
        ...(memory ? { memory: { summary: memory.slice(0, 120), characters: memory.length,
          read: { action: 'read_task', taskId: verified.taskId, attemptId: verified.id } } } : {}),
        lastActiveAt: attempts.reduce((at, row) => Math.max(at, row.created || 0, row.acceptedAt || 0, row.endedAt || 0),
          Math.max(assignment?.created || 0, reviewedAt)),
        ...(detailed ? { taskIds: tasks.map(row => row.id),
        recentTask: task ? { id: task.id, workId: task.workId, goal: task.goal, scope: task.scope, access: task.access, status: task.status } : null,
        lastResult: ended ? { taskId: ended.taskId, attemptId: ended.id, endedAt: ended.endedAt, result: resultView(ended), usage: ended.usage || null } : null,
        lastReview: review ? { taskId: review.taskId, attemptId: review.attemptId, verdict: review.verdict, at: review.at,
          summary: review.summary || null, reason: review.reason.slice(0, 240), reasonCharacters: review.reason.length,
          read: { action: 'read_task', taskId: review.taskId, attemptId: review.attemptId } } : null } : {}) };
    }),
    capabilities: controller.capabilities.filter((snapshot, index, all) => all.findIndex(row => row.app === snapshot.app) === index)
      .map(({ id, app, at, source, basis, available, error, models }) => ({ id, app, at, source, basis, available, error, modelCount: models.length })),
    questions: controller.questions.filter(question => !question.answeredAt) };
  if (query.view === 'worker') return { ...common, agents: result.agents };
  if (query.view === 'protocol') return { ...common, protocol: result.protocol };
  if (selectedWork) return { ...common, works: result.works, tasks: result.tasks, memory: result.memory,
    ...(sources ? { finish: { action: 'finish', workId: selectedWork.id, summary: '',
      evidence: currentPlan(selectedWork).criteria.map(({ id }) => ({ criterion: id, detail: '', reference: '' })) },
      sources: { total: sources.length, items: sources.slice(-4), read: workspaceRead('work', selectedWork.id, 'sources') } } : {}),
    questions: result.questions.filter(question => question.workId === selectedWork.id) };
  return result;
}
function workView(work) {
  return { id: work.id, title: work.title, goal: work.goal, project: work.project, status: work.status,
    ...(work.peerGrants && { authorizedPeers: work.peerGrants }),
    ...(work.workerTargets && { workerTargets: work.workerTargets }),
    planId: work.planId, plan: work.plans.find(plan => plan.id === work.planId), lastDelivery: work.deliveries.at(-1)?.summary || '' };
}
function findWork(controller, id) {
  const work = controller.works.find(row => row.id === id);
  if (!work) throw new FusionControlError('工作项不存在', 'workId', '默认works[].id，复制对应read', { action: 'read_workspace' });
  return work;
}
function findTask(controller, id) {
  const task = controller.tasks.find(row => row.id === id);
  if (!task) throw new FusionControlError('任务不存在', 'taskId', '实际Task ID；从tasks或Worker的read取得', { action: 'read_workspace' });
  return task;
}
export function currentPlan(work) { return work.plans.find(row => row.id === work.planId); }
// A verified negative result is deliverable, but never satisfies a dependency.
function reportedFailure(task, attempt) {
  const report = attempt?.workerReport, terminal = attempt?.nativeTerminal;
  return task && attempt && !task.stopRequested && task.attemptIds.at(-1) === attempt.id
    && attempt.endedAt && attempt.status === 'failed' && terminal?.completed && !terminal.stopped && !terminal.error
    && report?.source === 'worker' && report.status === 'failed' && report.dispatch_id === attempt.id
    && report.task_id === task.id && report.summary?.trim();
}

function failureEvidence(run, work) {
  const failures = new Map();
  for (const task of run.tasks) {
    if (task.workId !== work.id || task.required === false) continue;
    const attempt = run.attempts.find(row => row.id === task.attemptIds.at(-1) && row.workId === work.id && row.taskId === task.id);
    if (reportedFailure(task, attempt) && !deliveredFailure(work, attempt.id)) failures.set(attempt.id, task);
  }
  return failures;
}

// An event-driven review can end after reporting a negative outcome without
// another tool call. Never infer a success, a missing report, or another work's result.
export function reviewedFailure(run, work, main) {
  if (!run.projectScoped || run.stopRequested || work.status !== 'running' || work.candidate
      || main?.origin !== 'events' || main.status !== 'ended' || !main.acceptedAt || !main.endedAt
      || !main.native?.turnId || !main.result?.completed || main.result.error || !main.result.text?.trim()
      || main.nativeTerminal?.supersededBy || fusionAttemptWorkIds(run, main).length !== 1) return;
  const failures = failureEvidence(run, work);
  if (!failures.size || fusionDeliveryIssue(run, work, undefined, failures)) return;
  const seen = new Set();
  for (const event of run.events) {
    if (event.data.workId !== work.id) continue;
    if (!event.deliveredTo && (['user_input', 'task_result', 'native_error'].includes(event.type)
        || event.type === 'collaboration_message' && event.data.to === 'main')) return;
    if (event.type === 'task_result' && event.deliveredTo === main.native.turnId
        && failures.get(event.data.attemptId)?.id === event.data.taskId) seen.add(event.data.attemptId);
  }
  if (seen.size === failures.size) return failures;
}

export function recordWorkDelivery(work, main, summary, evidence, failures) {
  const now = Date.now();
  for (const [attemptId, task] of failures) {
    const item = evidence.find(row => row.attemptId === attemptId);
    const failure = item ?? { attemptId, outcome: 'failed', reference: 'attempt:' + attemptId };
    if (!item) evidence.push(failure);
    if (task.status === 'retryable') failure.retryable = true;
    task.status = 'failed';
  }
  work.deliveries.push({ summary, evidence, planId: work.planId, nativeTurnId: main.native.turnId,
    mainAttemptId: main.id, created: now, endedAt: now, ...(failures.size && { outcome: 'failed' }) });
  work.candidate = null;
  work.status = failures.size ? 'failed' : 'completed';
}

export function fusionDeliveryIssue(controller, work, turnId, failures = new Map()) {
  if (['stopping', 'stopped'].includes(work.status)) return '该工作项已停止，不能报告完成';
  if (!currentPlan(work)?.confirmed) return '工作项没有已授权的完成标准';
  if (controller.questions.some(question => question.workId === work.id && !question.answeredAt))
    return '该工作项仍有待用户答复的问题';
  if (fusionPendingReviews(controller).some(row => row.workId === work.id && !failures.has(row.attemptId)
      && (!controller.projectScoped || controller.tasks.find(task => task.id === row.taskId)?.required !== false)))
    return '仍有待核对的必需结果';
  if (controller.tasks.some(task => task.workId === work.id && task.executor !== 'main' && task.required && task.status !== 'accepted'
      && !failures.has(task.attemptIds.at(-1)) && !deliveredFailure(work, task.attemptIds.at(-1))))
    return '仍有未验收的必需任务';
  if (controller.attempts.some(attempt => fusionAttemptWorkIds(controller, attempt).includes(work.id)
      && (NATIVE_UNSETTLED.includes(attempt.status) || attempt.status === 'queued')
      && !(turnId && attempt.kind === 'main' && attempt.native?.turnId === turnId && attempt.status === 'running')))
    return '仍有原生执行未结束或结果未知';
  return '';
}

export function fusionDeliveryReady(controller, turnId) {
  return controller.works.filter(work => work.status === 'running' && !work.candidate
    && controller.tasks.some(task => task.workId === work.id && task.status === 'accepted')
    && !fusionDeliveryIssue(controller, work, turnId))
    .map(work => ({ workId: work.id, planId: work.planId, read: workspaceRead('work', work.id) }));
}
function within(root, file, project) {
  const paths = project.host ? path.posix : path;
  const identity = value => project.host ? value : pathKey(localFilePath(value));
  const base = identity(project.root);
  const relative = paths.relative(paths.resolve(base, identity(root)), paths.resolve(base, identity(file)));
  return relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative);
}
export function assertScopedFusionProject(project, scope = []) {
  const root = localFilePath(project.root);
  if (project.host || fusionProject(fs.realpathSync(root)).id !== project.id)
    throw Error('workspace_authorization_changed');
  for (const entry of scope) {
    let file = path.resolve(root, localFilePath(entry));
    // A future output can be absent. Its nearest existing parent must be in this project.
    for (;;) {
      try {
        if (!insidePath(root, fs.realpathSync(file))) throw Error('workspace_escape');
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        try { if (fs.lstatSync(file).isSymbolicLink()) throw Error('workspace_escape'); }
        catch (statError) { if (statError.code !== 'ENOENT') throw statError; }
        const parent = path.dirname(file);
        if (parent === file) throw Error('workspace_authorization_changed');
        file = parent;
      }
    }
  }
}

export function authorizeFusionTask(work, task, scoped = false) {
  const plan = currentPlan(work);
  if (!plan?.confirmed) throw new Error('方案尚未确认，不能派工');
  if (['stopping', 'stopped'].includes(work.status)) throw new Error('该工作项已停止派工');
  if (task.workerProject) {
    verifyHubWorkerProject(task.workerProject);
    return;
  }
  for (const file of task.scope) if (!plan.scope.some(root => within(root, file, work.project)))
    throw new FusionControlError(`任务范围未获授权：${file}。请选择已登记范围内实际需要的路径`,
      'task.scope', { allowed: plan.scope }, workspaceRead('work', work.id));
  if (scoped) assertScopedFusionProject(work.project, task.scope);
}
function evidenceFor(controller, criteria, evidence, workId, closingTurn = '', read = workspaceRead('work', workId)) {
  if (!Array.isArray(evidence)) throw new FusionControlError('需要逐项验收证据', 'evidence', EVIDENCE_FIELDS, read);
  // Validate the entire payload, not only entries found for required criteria.
  // Otherwise an unused null/scalar can be persisted and make the v2 run
  // unreadable after a restart.
  for (const [index, item] of evidence.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
        || typeof item.criterion !== 'string' || !item.criterion.trim()
        || typeof item.detail !== 'string' || !item.detail.trim()
        || typeof item.reference !== 'string' || !item.reference.trim()
        || (item.attemptId !== undefined && (typeof item.attemptId !== 'string' || !item.attemptId.trim())))
      throw new FusionControlError('验收证据包含无效条目', `evidence[${index}]`, EVIDENCE_FIELDS, read);
  }
  for (const criterion of criteria) {
    const index = evidence.findIndex(row => row.criterion === criterion.id), item = evidence[index];
    if (!item) throw new FusionControlError(`缺少 完成标准 ${criterion.id} 的证据说明`, 'evidence[].criterion', { id: criterion.id, meaning: EVIDENCE_FIELDS.criterion }, read);
    if (typeof item.detail !== 'string' || !item.detail.trim()) throw new FusionControlError(`缺少 完成标准 ${criterion.id} 的证据说明`, `evidence[${index}].detail`, EVIDENCE_FIELDS.detail, read);
    if (typeof item.reference !== 'string' || !item.reference.trim()) throw new FusionControlError(`缺少 完成标准 ${criterion.id} 的证据位置`, `evidence[${index}].reference`, EVIDENCE_FIELDS.reference, read);
    if (item.attemptId) {
      const attempt = controller.attempts.find(row => row.id === item.attemptId);
      if (!attempt?.endedAt || !attempt.result || attempt.workId && attempt.workId !== workId
          || attempt.kind === 'main' && !fusionAttemptWorkIds(controller, attempt).includes(workId)) throw new FusionControlError('证据未关联该工作项已结束的真实执行', `evidence[${index}].attemptId`, '选择本工作项sources中已结束的真实执行ID', read);
    } else if (item.reference !== `main-turn:${closingTurn}` || !closingTurn) throw new FusionControlError('证据需要已结束的 Attempt，或本次主控轮次的交付候选',
      `evidence[${index}].attemptId`, { source: EVIDENCE_FIELDS.attemptId, reference: EVIDENCE_FIELDS.reference, ...(closingTurn ? { currentMainReference: `main-turn:${closingTurn}` } : {}) }, read);
  }
}
function taskWorkspaceScope(work, project, scope) {
  const read = workspaceRead('work', work.id);
  if (!Array.isArray(scope)) return scopeList(scope, 'task.scope', read);
  const windows = project.platform === 'win32' || !project.host && process.platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const normalized = scope.map(value => {
    if (typeof value !== 'string') return value;
    const input = windows ? value.replaceAll('\\', '/') : value;
    if (!paths.isAbsolute(input) && !path.win32.isAbsolute(input)) return value;
    const relative = paths.isAbsolute(input) ? paths.relative(project.root, input) : '..';
    if (paths.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + paths.sep))
      throw new FusionControlError(`路径不在 Worker 执行目录内：${value}`, 'task.scope',
        { workspace: project.root, instructions: '本机 Worker 的远端文件放在 peerGrants[电脑 ID].paths。远端执行填写 target.workspace。' }, read);
    return relative.split(paths.sep).join('/') || '.';
  });
  return scopeList(normalized, 'task.scope', read);
}

function taskSpec(controller, work, spec, project = work.project) {
  const id = spec.id || crypto.randomUUID();
  text(id, 'task.id');
  if (controller.tasks.some(row => row.id === id)) throw new Error('任务 ID 已存在');
  text(spec.goal, 'task.goal');
  const { access = 'read', dependsOn = [] } = spec;
  const peerOnly = spec.scope === undefined && !spec.target && access === 'read' && spec.peerGrants !== undefined;
  const scope = peerOnly ? [] : taskWorkspaceScope(work, project, spec.scope);
  array(spec.acceptance, 'task.acceptance');
  if (!['read', 'write'].includes(access)) throw new Error('任务权限使用 read 或 write');
  if (!Array.isArray(dependsOn)) throw new Error('dependsOn 需要任务 ID 列表');
  return { id, workId: work.id, goal: spec.goal, access, scope, dependsOn,
    acceptance: spec.acceptance.map((value, index) => ({ id: `${id}:${index + 1}`, text: value })),
    required: spec.required !== false, priority: Number.isInteger(spec.priority) ? spec.priority : 0,
    status: 'planned', workerId: '', assignmentIds: [], attemptIds: [], reviews: [], inputs: [], executor: 'child' };
}
function checkDependencies(controller, work) {
  const tasks = controller.tasks.filter(row => row.workId === work.id), visiting = new Set(), done = new Set();
  const visit = task => {
    if (done.has(task.id)) return;
    if (visiting.has(task.id)) throw new Error('任务依赖形成循环');
    visiting.add(task.id);
    for (const id of task.dependsOn) {
      const target = tasks.find(row => row.id === id);
      if (!target) throw new Error(`任务依赖不存在或不属于同一工作项：${id}`);
      visit(target);
    }
    visiting.delete(task.id); done.add(task.id);
  };
  tasks.forEach(visit);
}
export function fusionWorkerProject(work, task) {
  return task?.workerProject || work?.project;
}
function workerResource(controller, worker) {
  const assignment = controller.assignments.findLast(row => row.agentId === worker.id);
  const binding = controller.bindings.find(row => row.id === worker.bindingId);
  const task = controller.tasks.find(row => row.id === assignment?.taskId);
  const project = binding?.project || fusionWorkerProject(controller.works.find(row => row.id === task?.workId), task);
  return { assignment, project };
}
function taskExecution(run, override = {}, prompt, prior = run.main) {
  const app = override.app ?? prior.app;
  const snapshot = run.capabilities.find(row => row.app === app);
  const model = override.model ?? (app === prior.app ? prior.model : undefined)
    ?? snapshot?.models.find(row => row.isDefault)?.model ?? snapshot?.models[0]?.model;
  const candidate = snapshot?.models.find(row => row.model === model);
  const first = candidate?.efforts[0];
  const effort = override.effort ?? (app === prior.app && model === prior.model ? prior.effort : undefined)
    ?? candidate?.defaultEffort ?? first?.id ?? first ?? '';
  return { app, model, effort, input: prompt ?? override.input ?? '',
    ...(run.projectScoped && { explicitSettings: { model: Boolean(override.model), effort: Boolean(override.effort) } }) };
}
function taskCost(run, execution) {
  return { reason: '原生模型目录，金额未确认。', sources: run.capabilities.filter(row =>
    row.app === execution.app && row.available).slice(0, 1).map(row => row.id) };
}
function taskPermissionView(work, requested, native) {
  if (!requested || !['read', 'write'].includes(requested.access)) return undefined;
  return {
    access: requested.access,
    scope: requested.scope,
    peerGrants: requested.peerGrants ?? [],
    state: native?.state ?? 'pending_native_confirmation',
    ...(native && { native }),
    limits: { scope: currentPlan(work)?.scope ?? [], peerGrants: work.peerGrants ?? [] },
  };
}

function assign(controller, work, task, execution, cost, selection, providers) {
  authorizeFusionTask(work, task, controller.projectScoped === true);
  if (typeof execution?.input !== 'string') throw new Error('execution.input 需要字符串；没有补充时填空字符串');
  const project = fusionWorkerProject(work, task);
  if (hubWorkerTarget(project)) {
    verifyHubWorkerProject(project);
    if (typeof execution.app !== 'string' || typeof execution.model !== 'string' || typeof execution.effort !== 'string')
      throw Error('fusion_invalid_update');
    if (controller.budget) throw new Error('远端原生计费未证实；不能对远端 Worker 承诺数字预算');
    if (!cost || typeof cost.reason !== 'string' || !cost.reason.trim() || !Array.isArray(cost.sources))
      throw new Error('远端执行需要显式成本依据及来源列表；未知成本须如实说明');
  } else {
    if (work.project.host) providers.forProject(execution?.app, work.project, 'worker');
    execution = validateExecution(controller, execution, providers);
    if (controller.budget || !controller.projectScoped) validateCost(controller, cost, execution);
  }
  let agent = controller.agents.find(row => row.id === (task.workerId || selection?.workerId));
  if (selection?.workerId !== null && selection && !agent) throw new Error('选择的 Worker 不存在');
  if (agent && selection) {
    const { project } = workerResource(controller, agent);
    if (!project || project.id !== fusionWorkerProject(work, task).id)
      throw new Error('复用 Worker 必须属于同一 host，请选择同一设备的 Worker 或明确新建');
  }
  if (!agent) {
    agent = { id: crypto.randomUUID(), label: selection.label, workId: work.id, taskId: task.id, bindingId: '', status: 'idle' };
    controller.agents.push(agent);
  }
  if (selection) agent.label = selection.label;
  task.workerId = agent.id;
  const assignment = { id: crypto.randomUUID(), taskId: task.id, agentId: agent.id,
    app: execution.app, model: execution.model, effort: execution.effort || '', input: execution.input,
    ...(execution.explicitSettings && { explicitSettings: execution.explicitSettings }),
    ...(controller.budget || !controller.projectScoped ? { cost } : {}),
    ...(selection ? { workerSelection: selection } : {}), planId: work.planId, created: Date.now() };
  controller.assignments.push(assignment); task.assignmentIds.push(assignment.id);
  const attempt = newFusionAttempt(controller, task, assignment);
  agent.status = 'queued';
  delete task.stopRequested;
  fusionEffect(controller, 'execute', { attemptId: attempt.id }, attempt.id);
  work.status = 'running';
  return { taskId: task.id, workerId: agent.id, assignmentId: assignment.id, attemptId: attempt.id, status: 'queued',
    ...(controller.projectScoped && { permissions: taskPermissionView(work, attempt.permissions) }) };
}
function cancelTask(controller, task, reason) {
  task.cancelReason = text(reason, '取消原因');
  for (const attempt of controller.attempts.filter(row => row.taskId === task.id)) {
    if (attempt.status === 'queued' || attempt.status === 'preparing' && attempt.submission === 'not_submitted') {
      attempt.status = 'cancelled'; attempt.endedAt = Date.now();
      for (const effect of controller.effects.filter(row => row.kind === 'execute' && row.data.attemptId === attempt.id)) effect.status = 'cancelled';
    } else if (NATIVE_UNSETTLED.includes(attempt.status)) {
      attempt.status = 'stopping'; fusionEffect(controller, 'stop', { attemptId: attempt.id }, `stop:${attempt.id}`);
    }
  }
  task.status = controller.attempts.some(row => row.taskId === task.id && row.status === 'stopping') ? 'stopping' : 'cancelled';
}

function readFusionTask(controller, action, query) {
  const task = findTask(controller, action.taskId);
  const attempts = controller.attempts.filter(row => row.taskId === task.id);
  const selected = action.attemptId ? attempts.find(row => row.id === action.attemptId) : attempts.at(-1);
  if (action.attemptId && !selected) throw new Error('执行记录不属于这个任务');
  const read = section => ({ action: 'read_task', taskId: task.id, query: { section } });
  if (query) {
    const sections = { inputs: task.inputs, reviews: task.reviews,
      assignments: controller.assignments.filter(row => row.taskId === task.id), history: attempts };
    if (Object.hasOwn(sections, query.section)) return textPage(JSON.stringify(sections[query.section]), query, { taskId: task.id, section: query.section });
    if (!selected) throw new Error('任务尚无执行证据');
    return readEvidence(selected, query);
  }
  const { prompt, promptContext, beforeIds, result, changes, baseline, ...attempt } = selected || {};
  const { reviews, inputs, assignmentIds, attemptIds, ...spec } = task;
  const assignment = controller.assignments.find(row => row.id === selected?.assignmentId);
  const { input, ...assignmentInfo } = assignment || {};
  const work = findWork(controller, task.workId);
  const requested = selected?.permissions ?? (selected === attempts.at(-1) ? task : undefined);
  const permissions = taskPermissionView(work, requested, selected?.nativePermissions);
  return { task: { ...spec, attemptCount: attemptIds.length, memory: taskMemory(task) }, work: workView(work),
    ...(permissions && { permissions }),
    ...(selected?.endedAt && selected.status === 'awaiting_review' ? { review: reviewTemplate(task, selected) } : {}),
    assignments: assignment ? [{ ...assignmentInfo, input: { characters: input.length, read: read('assignments') } }] : [],
    attempts: selected ? [{ ...attempt, result: resultView(selected), changes: snapshotView(selected, 'changes'), baseline: snapshotView(selected, 'baseline') }] : [],
    read: { inputs: read('inputs'), reviews: read('reviews'), assignments: read('assignments'), history: read('history') },
    binding: controller.bindings.find(row => row.id === selected?.bindingId) };
}
export function readFusionSnapshot(controller, action, native) {
  fusionActor(controller, native);
  action = normalizeFusionRead(action);
  const query = validateFusionSnapshot(action);
  if (action.action === 'read_workspace') return fusionWorkspaceView(controller, query);
  if (action.action === 'read_task') return readFusionTask(controller, action, query);
  return fusionModelView(controller, action.app, query);
}

export function boundedFusionPeerGrants(work, requested) {
  if (!requested || typeof requested !== 'object' || Array.isArray(requested) || Object.keys(requested).length > 12)
    throw Error('fusion_invalid_peer_grant');
  return Object.entries(requested).map(([id, request]) => {
    const explicit = request !== null && typeof request === 'object' && !Array.isArray(request);
    const access = explicit ? request.access : request;
    const paths = explicit ? request.paths : undefined;
    if (!/^[a-f0-9]{16}$/.test(id) || !['read', 'write'].includes(access)
        || explicit && Object.keys(request).some(key => !['access', 'paths'].includes(key))
        || paths !== undefined && (access !== 'read' || !Array.isArray(paths) || !paths.length
          || paths.length > 24 || paths.some(value => !peerFileScopePath(value))))
      throw new FusionControlError('无效的 Worker 电脑权限', 'peerGrants',
        { computer_id: id, cause: 'invalid_peer_grant_format',
          example: { access: 'read', paths: ['/absolute/path'] }, write_example: 'write',
          instructions: 'Use the computer ID as the key. Write uses "write" or {access:"write"}. Only read grants accept paths.' });
    const grant = work.peerGrants?.find(row => row.computer_id === id);
    if (!grant || access === 'write' && grant.access !== 'write')
      throw new FusionControlError('fusion_peer_not_authorized', 'peerGrants', { requested: id,
        allowed: (work.peerGrants ?? []).map(row => ({ computer_id: row.computer_id, access: row.access })) },
      workspaceRead('work', work.id));
    return { ...grant, access, ...(explicit && { independent: true }), ...(paths && { paths: [...new Set(paths.map(peerFileScopePath))] }) };
  });
}

export function updateFusionTaskPermissions(run, work, task, action, provider) {
  if (!['access', 'scope', 'peerGrants'].some(key => action[key] !== undefined)) return false;
  // The project-scoped work was created by a control-authorized user principal.
  // Legacy/native remote work has no equivalent enforceable dynamic permission contract.
  if (!run.projectScoped || !run.externalAuthority || task.workerProject || !provider?.dynamicPermissions)
    throw Error('fusion_native_dynamic_permissions_unsupported');
  const access = action.access ?? task.access;
  if (!['read', 'write'].includes(access)) throw Error('fusion_invalid_task_access');
  const scope = action.scope === undefined ? task.scope : taskWorkspaceScope(work, work.project, action.scope);
  const peerGrants = action.peerGrants === undefined ? task.peerGrants : boundedFusionPeerGrants(work, action.peerGrants);
  const proposed = { ...task, access, scope, ...(peerGrants !== undefined && { peerGrants }) };
  authorizeFusionTask(work, proposed, true);
  Object.assign(task, proposed);
  return true;
}

export function dispatchFusionTasks(next, work, action, native, providers, placements = []) {
  if (!Array.isArray(action.tasks) || !action.tasks.length) throw new Error('派工需要 tasks');
  const specs = structuredClone(action.tasks);
  const routes = [];
  const tasks = specs.map((spec, index) => {
    if (spec.peerComputers !== undefined) {
      const read = workspaceRead('work', work.id);
      const error = new FusionControlError('派工只使用 peerGrants 指定附加电脑权限', 'peerGrants',
        { instructions: '删除 peerComputers，并在 peerGrants 中指定电脑 ID 和所需权限。' }, read);
      if (spec.peerGrants !== undefined && !spec.target && Array.isArray(spec.scope)
          && !spec.scope.some(file => typeof file === 'string' && (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)))) {
        const corrected = specs.map(({ peerComputers, ...rest }) => rest);
        if (specs.every(row => row.peerComputers === undefined || row.peerGrants !== undefined))
          error.feedback.next_call = { name: 'rd_fusion', arguments: { ...action, tasks: corrected } };
      }
      throw error;
    }
    const named = work.workerTargets ?? {};
    const route = typeof spec.target === 'string' && Object.hasOwn(named, spec.target) ? named[spec.target] : placements[index];
    if (spec.target && (!route || typeof spec.target !== 'string' && (route.mode === 'core'
        || !work.peerGrants?.some(grant => grant.computer_id === hubWorkerTarget(route.project) && grant.access === 'write'))))
      throw new FusionControlError('未授权的远端 Worker 目标', 'tasks[].target',
        { allowed: Object.keys(named), instructions: '使用本工作项已授权的别名或已授权电脑上的实际工作区。' }, workspaceRead('work', work.id));
    if (route && spec.peerGrants !== undefined)
      throw new FusionControlError('远端原生 Worker 只使用其执行工作区', 'tasks[].peerGrants',
        { instructions: '需要在一个任务里同时本地开发和远端读文件时，省略 target 并使用 peerGrants。' });
    const task = taskSpec(next, work, { ...spec, acceptance: spec.acceptance ?? [spec.goal] }, route?.project);
    const isolation = spec.isolation ?? 'current';
    if (isolation !== 'current') {
      const localCore = !route && !work.project.host && next.projectScoped && next.externalAuthority
        && work.project.id === next.project.id && spec.peerGrants === undefined;
      if ((!localCore && route?.mode !== 'core') || task.access !== 'write'
          || !task.scope.includes('.') || !['worktree','clone'].includes(isolation))
        throw Error('fusion_isolation_requires_writable_core_project');
      task.isolation = isolation;
      if (spec.base !== undefined) task.base = spec.base;
      if (spec.target_branch !== undefined) task.target_branch = spec.target_branch;
    } else if (spec.base !== undefined || spec.target_branch !== undefined) {
      throw Error('invalid_task_isolation');
    }
    if (spec.peerGrants !== undefined) task.peerGrants = boundedFusionPeerGrants(work, spec.peerGrants);
    if (route) {
      routes[index] = route;
      task.workerProject = route.project;
      task.workerMode = route.mode ?? 'scoped';
    }
    return task;
  });
  if (next.projectScoped && !currentPlan(work)) {
    const plan = { id: crypto.randomUUID(), summary: work.goal, scope: [...new Set(tasks.filter(task => !task.workerProject).flatMap(task => task.scope))],
      criteria: [{ id: 'delivery', text: work.goal }], requiresConfirmation: false, confirmed: true, created: Date.now() };
    work.plans.push(plan);
    work.planId = plan.id;
  }
  const busy = new Set(next.tasks.filter(task => task.attemptIds.some(id => next.attempts.some(attempt =>
    attempt.id === id && !attempt.endedAt && (NATIVE_UNSETTLED.includes(attempt.status) || attempt.status === 'queued'))))
    .map(task => task.workerId));
  const selectedWorkers = new Set();
  if (new Set(tasks.map(row => row.id)).size !== tasks.length) throw new Error('本批任务 ID 重复');
  const legacyWorkers = action.input === undefined ? null : JSON.parse(action.input);
  const workers = specs.map(spec => spec.worker ?? legacyWorkers?.[spec.id]);
  for (const [index, task] of tasks.entries()) {
    const spec = specs[index];
    const selected = workers[index];
    const picked = spec.workerId;
    const prior = next.assignments.findLast(row => row.agentId === picked);
    const route = routes[index];
    if (route && spec.execution?.app && spec.execution.app !== route.app) throw Error('fusion_target_conflict');
    spec.execution = route ? { app: route.app, model: spec.execution?.model ?? route.model,
      effort: spec.execution?.effort ?? route.effort, input: spec.prompt ?? '' }
      : taskExecution(next, spec.execution, spec.prompt, prior);
    if (task.peerGrants && !providers.forProject(spec.execution.app, work.project, 'worker').peerTools)
      throw Error('fusion_worker_peer_unsupported');
    spec.cost ??= taskCost(next, spec.execution);
    if (!selected) {
      const execution = spec.execution;
      const reusable = next.agents.find(agent => {
        if (busy.has(agent.id) || selectedWorkers.has(agent.id)) return false;
        const { assignment, project } = workerResource(next, agent);
        return project?.id === fusionWorkerProject(work, task).id && assignment?.app === execution.app
          && assignment.model === execution.model && assignment.effort === execution.effort;
      });
      const workerId = picked ?? reusable?.id ?? null;
      if (workerId) selectedWorkers.add(workerId);
      const label = next.agents.find(agent => agent.id === workerId)?.label
        ?? Array.from(task.goal.trim().split(/\r?\n/)[0]).slice(0, 32).join('');
      workers[index] = { workerId, label: workerLabel(label), serial: true };
      continue;
    }
    if (!native) throw new Error('提交批次时直接提供 workerId');
    if (!(selected.workerId === null || typeof selected.workerId === 'string' && selected.workerId.trim()))
      throw new Error(`${task.id} 需要明确 workerId：已有 Worker 的 id，或 null 表示新建`);
    if (selected.workerId !== null && !next.agents.some(row => row.id === selected.workerId)) throw new Error('选择的 Worker 不存在');
    workers[index] = { workerId: selected.workerId, label: workerLabel(selected.label) };
  }
  next.tasks.push(...tasks); checkDependencies(next, work);
  const batchId = crypto.randomUUID();
  return { workId: work.id, batchId, tasks: tasks.map((task, index) => {
    const assigned = assign(next, work, task, specs[index].execution, specs[index].cost, workers[index], providers);
    Object.assign(next.attempts.find(row => row.id === assigned.attemptId), { batchId, wakeEach: action.wake !== 'batch' });
    return assigned;
  }) };
}

export function applyFusionControl(controller, action, native, { providers = fusionProviders, placements } = {}) {
  const key = fusionActor(controller, native);
  if (!action || !LEGACY_FUSION_ACTIONS.includes(action.action)) validateFusionAction(action);
  const previous = controller.commands.find(row => row.key === key);
  if (previous) return previous.result;
  action = normalizeFusionRead(action);
  const query = validateFusionAction(action);
  if (action.action === 'read_workspace') return fusionWorkspaceView(controller, query, providers);
  if (action.action === 'read_task') return readFusionTask(controller, action, query);
  if (action.action === 'list_projects') return workspaces().map(row => fusionProject(row.root, row.host || '')).filter(Boolean);
  if (action.action === 'list_models') return fusionModelView(controller, action.app, query);
  if (action.action === 'wait' && fusionPendingReviews(controller).some(row => !row.waitingFor)) throw new Error('工作台有待验收的执行，参见 pendingReviews');
  return commitFusion(controller, next => {
    if (next.stopRequested && !['wait', 'review'].includes(action.action)) throw new Error('工作台已停止派工，请由用户明确继续');
    let result;
    if (action.action === 'create_work') {
      text(action.title, 'title'); text(action.goal, 'goal');
      const project = action.project ? fusionProject(action.project.root, action.project.host || '') : next.project;
      if (next.projectScoped && project?.id !== next.project.id) throw new Error('工作台的协作授权限于当前项目');
      if (!project || !project.host && !fs.statSync(project.root).isDirectory()) throw new Error('请选择真实项目目录');
      if (project.host.startsWith('ra-peer:') || hubWorkerTarget(project)) throw Error('fusion_target_conflict');
      const work = { id: crypto.randomUUID(), title: action.title, goal: action.goal, project, created: Date.now(),
        status: 'planned', plans: [], planId: '', deliveries: [], candidate: null };
      next.works.push(work); result = { workId: work.id, status: work.status, read: workspaceRead('work', work.id) };
      result.plan = { action: 'plan', workId: work.id, summary: '', scope: [], criteria: [{ id: 'delivery', text: '' }],
        requiresConfirmation: null };
    } else if (action.action === 'plan') {
      const work = findWork(next, action.workId);
      text(action.summary, 'summary'); scopeList(action.scope, 'scope', workspaceRead('work', work.id));
      if (!Array.isArray(action.criteria) || !action.criteria.length) throw new Error('方案需要完成标准');
      const ids = new Set();
      for (const criterion of action.criteria) {
        text(criterion.id, 'criterion.id'); text(criterion.text, 'criterion.text');
        if (ids.has(criterion.id)) throw new Error('完成标准 ID 重复'); ids.add(criterion.id);
      }
      if (typeof action.requiresConfirmation !== 'boolean') throw new Error('方案需要明确是否要求用户确认');
      const old = currentPlan(work);
      const required = action.requiresConfirmation || !!old?.requiresConfirmation && (!old.confirmed || action.scope.some(file => !old.scope.some(root => within(root, file, work.project))));
      const plan = { id: crypto.randomUUID(), summary: action.summary, scope: action.scope, criteria: action.criteria,
        requiresConfirmation: required, confirmed: !required, policyEvidence: action.policyEvidence || '', created: Date.now() };
      work.plans.push(plan); work.planId = plan.id; work.candidate = null;
      work.status = required ? 'awaiting_user' : 'running';
      result = { workId: work.id, planId: plan.id, status: work.status, confirmed: plan.confirmed, read: workspaceRead('work', work.id),
        ...(plan.confirmed && { dispatchScope: { action: 'dispatch', workId: work.id, field: 'tasks[].scope', allowed: plan.scope,
          instructions: '选实际需要的非空相对路径。限制写 goal 或 execution.input。' } }) };
    } else if (action.action === 'dispatch') {
      result = dispatchFusionTasks(next, findWork(next, action.workId), action, native, providers, placements);
    } else if (action.action === 'continue_task') {
      const task = findTask(next, action.taskId), work = findWork(next, task.workId);
      const lastDispatch = next.attempts.findLast(row => row.taskId === task.id);
      if (task.status === 'failed' && lastDispatch?.workerReport && !deliveredFailure(work, lastDispatch.id)?.retryable)
        throw Error('worker_failure_circuit_open');
      if (['stopped', 'cancelled'].includes(task.status) && lastDispatch?.stopRequested) throw Error('task_retry_not_safe');
      if (next.attempts.some(row => row.taskId === task.id && !row.endedAt && (NATIVE_UNSETTLED.includes(row.status) || row.status === 'queued'))) throw new Error('原生执行未结束或结果未知，不能重新提交');
      const unreviewed = next.attempts.find(row => row.taskId === task.id && row.status === 'awaiting_review'
        && (!next.projectScoped || row.id === task.attemptIds.at(-1)));
      if (unreviewed && !next.projectScoped) throw new Error('原任务已有待验收结果');
      if (unreviewed && typeof action.reason === 'string' && action.reason.trim()) {
        const review = { id: crypto.randomUUID(), attemptId: unreviewed.id, verdict: 'rework',
          summary: action.reason, reason: action.reason, evidence: [], at: Date.now() };
        task.reviews.push(review);
        Object.assign(unreviewed, { status: 'needs_work', reviewedAt: review.at });
      }
      const prompt = text(action.prompt ?? action.input, 'prompt');
      if (task.executor === 'main') throw new Error('主控直接在原生会话补做，不续派历史主控Task');
      if (action.title !== undefined) next.agents.find(row => row.id === task.workerId).label = workerLabel(action.title);
      const prior = next.assignments.findLast(row => row.taskId === task.id);
      const execution = taskExecution(next, action.execution, prompt, prior);
      if (task.workerProject && execution.app !== prior.app) throw Error('fusion_target_conflict');
      const permissionChange = ['access', 'scope', 'peerGrants'].some(key => action[key] !== undefined);
      const priorAttempt = next.attempts.findLast(row => row.taskId === task.id);
      if (permissionChange && task.isolation) throw Error('invalid_task_isolation_scope');
      if (permissionChange && (!priorAttempt?.bindingId || !priorAttempt.native?.threadId
          || ['app', 'model', 'effort'].some(key => execution[key] !== prior[key])))
        throw Error('fusion_permission_update_requires_original_session');
      if (permissionChange) updateFusionTaskPermissions(next, work, task, action,
        providers.forProject(execution.app, work.project, 'worker'));
      result = assign(next, work, task, execution, action.cost ?? taskCost(next, execution), undefined, providers);
      if (permissionChange) {
        const attempt = next.attempts.find(row => row.id === result.attemptId);
        attempt.permissionResumeBindingId = priorAttempt.bindingId;
        result.permissions ??= taskPermissionView(work, attempt.permissions);
      }
    } else if (action.action === 'review') {
      const task = findTask(next, action.taskId);
      const attemptId = action.attemptId ?? task.attemptIds.at(-1);
      const attempt = next.attempts.find(row => row.id === attemptId && row.taskId === task.id);
      if (!attempt?.endedAt || attempt.status !== 'awaiting_review') throw new Error('该原生执行尚无可验收结果');
      if (!['accept', 'rework'].includes(action.verdict)) throw new Error('verdict 需要 accept 或 rework');
      const summary = text(action.summary ?? action.reason, '说明实际核对了什么、结果及待补事项');
      const evidence = action.evidence?.map(({ criterion, detail, reference }) => ({ criterion, detail, reference, attemptId: attempt.id }))
        ?? task.acceptance.map(({ id }) => ({ criterion: id, detail: summary,
          reference: 'attempt:' + attempt.id, attemptId: attempt.id }));
      if (action.verdict === 'accept') evidenceFor(next, task.acceptance, evidence, task.workId, '', { action: 'read_task', taskId: task.id, attemptId: attempt.id });
      const review = { id: crypto.randomUUID(), attemptId: attempt.id, verdict: action.verdict, summary,
        reason: action.reason ?? summary, evidence, at: Date.now() };
      task.reviews.push(review); attempt.status = action.verdict === 'accept' ? 'accepted' : 'needs_work'; attempt.reviewedAt = Date.now();
      if (task.attemptIds.at(-1) === attempt.id && task.status !== 'cancelled' && !task.stopRequested) task.status = attempt.status;
      result = { taskId: task.id, status: attempt.status, taskStatus: task.status, work: { read: workspaceRead('work', task.workId) } };
    } else if (action.action === 'ask_user') {
      const work = findWork(next, action.workId); text(action.question, 'question');
      if (action.taskId && findTask(next, action.taskId).workId !== work.id) throw new Error('问题与任务不属于同一工作项');
      const attempt = action.attemptId && next.attempts.find(row => row.id === action.attemptId && row.workId === work.id
        && (!action.taskId || row.taskId === action.taskId));
      if (action.attemptId && !attempt) throw new Error('问题与执行结果不属于同一工作项／任务');
      const question = { id: crypto.randomUUID(), workId: work.id, taskId: action.taskId || attempt?.taskId || '',
        ...(attempt ? { attemptId: attempt.id } : {}), text: action.question, options: normalizeFusionQuestionOptions(action.options), created: Date.now() };
      next.questions.push(question); work.status = 'awaiting_user'; result = { questionId: question.id, status: 'awaiting_user' };
    } else if (action.action === 'cancel_task') {
      const task = findTask(next, action.taskId); cancelTask(next, task, action.reason); result = { taskId: task.id, status: task.status };
    } else if (action.action === 'deliver') {
      if (!next.projectScoped) throw new Error('此工作台使用原有交付接口');
      const work = findWork(next, action.workId);
      const main = next.attempts.find(row => row.kind === 'main' && !row.endedAt && row.status === 'running'
        && row.native?.threadId === native.threadId && row.native.turnId === native.turnId);
      if (!main || !fusionAttemptWorkIds(next, main).includes(work.id))
        throw new Error('交付须属于当前已绑定的原生工作轮次');
      if (['completed', 'failed'].includes(work.status)) throw new Error('工作项已经交付。续接新目标后方可更新。');
      const summary = action.summary === undefined ? null : text(action.summary, '交付摘要');
      const conclusions = action.conclusions ?? [];
      if (!Array.isArray(conclusions) || !summary && !conclusions.length) throw new Error('提供交付摘要或实际核对结论');
      const seen = new Set();
      const failures = summary ? failureEvidence(next, work) : new Map();
      const evidence = conclusions.map(conclusion => {
        const attempt = next.attempts.find(row => row.id === conclusion?.attemptId && row.workId === work.id && row.kind === 'task');
        const task = attempt && next.tasks.find(row => row.id === attempt.taskId);
        if (attempt && failures.has(attempt.id) && !seen.has(attempt.id)) {
          seen.add(attempt.id);
          return { attemptId: attempt.id, outcome: 'failed', detail: text(conclusion.summary, '失败结论'), reference: 'attempt:' + attempt.id };
        }
        if (!task || seen.has(attempt.id) || task.attemptIds.at(-1) !== attempt.id || task.stopRequested
            || !attempt.endedAt || attempt.status !== 'awaiting_review' || !attempt.result?.completed || attempt.result?.error)
          throw new Error('只能验收本工作项中最新的、已有真实成功输出且待核对的执行');
        const detail = text(conclusion.summary, '每项实际核对结论');
        seen.add(attempt.id);
        const review = { id: crypto.randomUUID(), attemptId: attempt.id, verdict: 'accept', summary: detail,
          reason: detail, evidence: [], at: Date.now() };
        task.reviews.push(review);
        task.status = attempt.status = 'accepted';
        task.updated = attempt.reviewedAt = review.at;
        return { attemptId: attempt.id, detail, reference: 'attempt:' + attempt.id };
      });
      if (summary) {
        for (const task of next.tasks.filter(row => row.workId === work.id && row.required === false && row.status === 'queued')) {
          if (task.attemptIds.every(id => next.attempts.some(row => row.id === id
              && (row.endedAt || row.status === 'queued' && row.submission === 'not_submitted'))))
            cancelTask(next, task, '工作项交付时取消尚未提交的可选任务');
        }
        const issue = fusionDeliveryIssue(next, work, native.turnId, failures);
        if (issue) throw new Error(issue);
        recordWorkDelivery(work, main, summary, evidence, failures);
      }
      result = { workId: work.id, status: work.status, accepted: [...seen].filter(id => !failures.has(id)),
        ...(failures.size && { failed: [...failures.keys()] }) };
    } else if (action.action === 'finish') {
      const work = findWork(next, action.workId), plan = currentPlan(work);
      const issue = fusionDeliveryIssue(next, work, native.turnId);
      if (issue) throw new Error(issue);
      if (!next.projectScoped && next.events.some(event => !event.deliveredTo && (!event.data.workId || event.data.workId === work.id)
          && !unconfirmedControlDiagnostic(next, event)))
        throw new Error('仍有该工作项需要读取的新事件，请先 read_workspace');
      const summary = text(action.summary, 'summary');
      const evidence = action.evidence ?? plan.criteria.map(({ id }) => ({ criterion: id, detail: summary,
        reference: 'main-turn:' + native.turnId }));
      evidenceFor(next, plan.criteria, evidence, work.id, native.turnId);
      work.candidate = { summary, evidence, planId: plan.id, nativeTurnId: native.turnId,
        eventIds: next.events.map(event => event.id), created: Date.now() };
      work.status = 'closing'; result = { workId: work.id, status: 'closing', message: '交付候选已登记；等待本轮原生结束与新事件核对' };
    } else if (action.action === 'wait') result = { status: 'waiting', reason: action.reason || '通过原生工具回执等待事件' };
    const task = action.taskId && next.tasks.find(row => row.id === action.taskId);
    if (task && ['cancel_task', 'review'].includes(action.action)) task.updated = Date.now();
    next.commands.push({ id: crypto.randomUUID(), key, action: action.action, decisionId: native.decisionId,
      native: { threadId: native.threadId, turnId: native.turnId, requestId: native.requestId, callId: native.callId }, result, appliedAt: Date.now() });
    return result;
  });
}

export function fusionControllerPrompt(controller, nativeCollaboration = false) {
  const principles = fusionExecutionPrinciples(controller?.main?.app);
  return (principles ? principles + '\n\n' : '') + '你是 Fusion 主 Agent，负责用户目标和交付。按任务独立性、预期收益、关键路径耗时和协调成本自主决定是否并行。'
    + (nativeCollaboration ? '可直接执行、使用当前会话提供的原生协作、派发 Fusion Worker，或组合使用。原生协作由宿主管理，Fusion Worker 适合跨机、异构或需要独立长期会话的工作。' : '')
    + '派工只交代目标、必要输入和验收标准。可用 communicate 交换进展、处理求助和等待结果。'
    + 'scope 属于 Worker 执行工作区；本机 Worker 的远端文件用 peerGrants 指定电脑和实际路径。核对授权范围和实际结果，完成时用 deliver 登记交付。';
}

const WORKER_RULES = '你是 Fusion Worker。遵循项目 AGENTS.md 和已授权范围。read 为只读，write 限于 scope。保留原生审批。使用指定目录。派发权属于主 Agent，Worker 不得启动其他 Agent。不得创建 worktree、合并、推送、发布，或修改其他任务及普通会话。\n';
function contextHash(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
export function fusionTaskInput(controller, task, attempt, inbox = []) {
  const work = findWork(controller, task.workId), assignment = controller.assignments.find(row => row.id === attempt.assignmentId);
  const dependencies = task.dependsOn.map(id => {
    const dependency = findTask(controller, id);
    return { id, goal: dependency.goal, status: dependency.status };
  });
  const review = task.reviews.at(-1);
  const project = fusionWorkerProject(work, task);
  const fields = { project: { root: project.root, host: project.host || '' }, planId: assignment.planId,
    goal: task.goal, access: task.access, scope: task.scope, acceptance: task.acceptance,
    ...(task.isolation && { isolation: task.isolation, execution_root: 'Use the current native working directory. The listed project root is the integration source, not the execution directory.' }),
    review: review?.verdict === 'rework' ? review : null, dependencies,
    ...(task.peerGrants && { peerGrants: task.peerGrants.map(({ independent, ...row }) => ({
      ...row, access: peerGrantAccess(row.access, independent, task.access),
    })), peerToolGuide: 'Use target and the granted paths directly with ra-peer. Optional list_nodes shows effective access and local receive scope.' }) };
  const hashes = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, contextHash(value)]));
  const binding = controller.bindings.find(row => row.id === attempt.bindingId);
  const previous = binding && controller.attempts.findLast(row => row.id !== attempt.id && row.bindingId === binding.id
    && row.native?.threadId === binding.threadId && row.submission === 'accepted' && row.acceptedAt && row.endedAt);
  const collaboration = attempt.workerCollaboration === 'live'
    ? '用 rd_fusion_collaborate 的 read 查看队友和收件箱，用 ack 确认接收。可发送进展、求助或建议。'
    : '队友和收件箱随任务输入提供。运行中协作工具未挂载，进展和结果经本轮输出回报，后续消息随续接输入送达。';
  const principles = fusionExecutionPrinciples(attempt.app, { worker: true, remote: Boolean(binding?.remote) });
  const commits = task.isolation
    ? '若获授权，请把本任务的修改提交到分配的隔离分支，保持工作树干净，由 RD 检查合入。'
    : '当前工作区不得提交。';
  const rules = WORKER_RULES + commits + collaboration + '\n' + (principles ? principles + '\n\n' : '');
  const policy = contextHash(rules), known = previous?.promptContext?.version === 1 && previous.promptContext.policy === policy;
  const sameTask = known && previous.taskId === task.id;
  const changed = Object.fromEntries(Object.entries(fields).filter(([key]) => !sameTask || previous.promptContext.fields[key] !== hashes[key]));
  const inputs = task.inputs.filter(input => attempt.inputIds?.includes(input.id)).map(({ id, text }) => ({ id, text }));
  const payload = { taskId: task.id, attemptId: attempt.id, self: { workerId: task.workerId, taskId: task.id },
    ...(attempt.workerCollaboration === 'next_turn_inbox' && !binding?.remote && !task.isolation && !project.host && {
      report: '进展或问题写在正文。末行必须写 RA_WORKER_RESULT 加一个空格和以下 JSON。完成但有发现仍报 succeeded，未完成报 failed。',
      result_template: { task_id: task.id, dispatch_id: attempt.id, client_request_id: 'worker-result-' + attempt.id,
        status: '<succeeded-or-failed>', summary: '<简述结果或问题>' },
    }),
    worker_collaboration: attempt.workerCollaboration ?? 'next_turn_inbox',
    ...(known ? { basedOn: previous.id } : {}), ...changed,
    teammates: collaborationTasks(controller, task.workId).filter(row => row.id !== task.id)
      .map(({ id, ...row }) => ({ ...row, status: collaborationState(row.status) })),
    ...(assignment.input ? { input: assignment.input } : {}), ...(inputs.length ? { inputs } : {}), ...(inbox.length && { inbox }) };
  return { prompt: (!known ? rules : sameTask ? '同一任务续接，以下包含本轮输入及变更字段。\n' : '同一原生会话中的新任务。\n')
      + JSON.stringify(payload),
    context: { version: 1, policy, fields: hashes, mode: !known ? 'full' : sameTask ? 'delta' : 'task', basedOn: known ? previous.id : null } };
}
