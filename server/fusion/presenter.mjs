import { getFusionProvider } from '../agents/registry-access.mjs';
import { agentDefinitions } from '../agents/definitions.mjs';
import { fusionSummary, fusionAttemptWorkIds, fusionUnsentMainFailure, NATIVE_UNSETTLED, stateOfFusionRun } from './state.mjs';
import { collaborationMessages, collaborationReceipt } from './collaboration.mjs';
import { fusionRouteCapabilities, fusionWorkerCollaboration } from './provider-contract.mjs';
import { fusionPendingReviews, reviewedFailure } from './control.mjs';
import { fusionAttention } from './attention.mjs';
import { indexFusionRun } from './run-index.mjs';
import { fusionRuntime } from './runner.mjs';

export const fusionViewers = new Set();

function nativeInteractions(run, runner, workIds) {
  const targets = run.tasks.filter(task => workIds.has(task.workId)).map(task => ({ task, attempt: run.attempts.findLast(row => row.taskId === task.id) }));
  targets.unshift({ attempt: run.attempts.findLast(row => row.kind === 'main' && row.bindingId === run.main.bindingId) });
  return targets.flatMap(({ task, attempt }) => {
    if (!attempt) return [];
    const workIdsForAttempt = task ? [task.workId] : fusionAttemptWorkIds(run, attempt);
    if (workIdsForAttempt.length && !workIdsForAttempt.some(id => workIds.has(id))) return [];
    const binding = run.bindings.find(row => row.id === attempt.bindingId);
    const provider = binding && !binding.remote && getFusionProvider(binding.app);
    const live = !attempt.endedAt && runner?.agent.live.get(attempt.id) || {};
    const requests = provider?.bindingRequests && provider.windowId === binding.windowId
      ? provider.bindingRequests(binding.threadId, attempt.native?.turnId)
      : live.chat?.questions?.codex ? live.chat.questions.requests || [] : [];
    const questions = live.chat?.questions?.codex ? null : live.chat?.questions;
    const openCodeQuestions = agentDefinitions[attempt.app]?.task?.approvalViaApi ? (live.chat?.items || []).filter(row => row.k === 'opencodeQuestion') : [];
    const items = (live.chat?.items || []).flatMap(item => {
      const key = item.btnItem || item.i, waiting = live.state?.waiting;
      if (live.chat?.nativeInteraction?.approval?.id && item.kind === 'permission'
          && key === 'permission:' + live.chat.nativeInteraction.approval.id) {
        const buttons = (item.b || []).flatMap((label, n) => ['once', 'reject'].includes(item.actions?.[n])
          ? [{ label, n, actionId: item.actions[n] }] : []);
        return buttons.length ? [{ i: item.i, btnItem: key, buttons }] : [];
      }
      if (agentDefinitions[attempt.app]?.task?.generationBound) {
        if (!item.approvalId || !live.state?.waitingToolIds?.includes(item.approvalId)) return [];
        const buttons = (item.b || []).flatMap((label, n) => {
          const actionId = item.actions?.[n];
          return [item.approvalId + ':accept', item.approvalId + ':reject'].includes(actionId) ? [{ label, n, actionId }] : [];
        });
        return buttons.length ? [{ i: item.i, btnItem: key, buttons }] : [];
      }
      if (typeof waiting !== 'string' || !waiting.startsWith(key + ':')) return [];
      const labels = waiting.slice(key.length + 1).split('/');
      const buttons = (item.b || []).flatMap((label, n) => labels.includes(label) ? [{ label, n, actionId: item.actions?.[n] || '' }] : []);
      return buttons.length ? [{ i: item.i, btnItem: key, buttons }] : [];
    });
    if (!requests.length && !questions?.list?.length && !items.length && !openCodeQuestions.length && !live.remoteWaiting) return [];
    return [{ id: attempt.id, taskId: task?.id || '', workId: workIdsForAttempt.length === 1 ? workIdsForAttempt[0] : '', goal: task?.goal || run.title, app: attempt.app,
      attemptId: attempt.id, bindingId: attempt.bindingId, native: attempt.native, items, requests, questions,
      ...(openCodeQuestions.length ? { openCodeQuestions } : {}), ...(live.remoteWaiting ? { remoteWaiting: live.remoteWaiting } : {}) }];
  });
}
function taskSummaries(run, index, attention) {
  const assignments = index('assignments', 'taskId'), attempts = index('attempts', 'taskId');
  const waiting = new Set(attention.map(row => row.taskId));
  return run.tasks.map(task => {
    const assignment = assignments.get(task.id), attempt = attempts.get(task.id);
    const needsUser = waiting.has(task.id);
    const state = needsUser ? 'wait' : ['failed', 'unknown', 'stopped'].includes(task.status) ? 'err'
      : task.status === 'accepted' ? 'done' : ['running', 'preparing', 'submitting', 'stopping'].includes(task.status) ? 'run' : 'idle';
    return { id: task.id, workId: task.workId, goal: task.goal, status: task.status, workerId: task.workerId,
      app: assignment?.app, state, needsUser, attemptId: attempt?.id };
  });
}

// A completed native turn alone cannot establish a successful business outcome.
// Derive this on read so recovered runs and later continuations use the same evidence.
export function fusionUndeliveredMain(run, work) {
  if (!run.projectScoped || work?.status !== 'running' || work.candidate || run.stopRequested
      || !['waiting', 'running'].includes(run.status)) return;
  const main = run.attempts.findLast(row => row.kind === 'main' && fusionAttemptWorkIds(run, row).includes(work.id));
  if (!main?.endedAt || main.status !== 'ended' || !main.result?.completed || main.result.error) return;
  if (run.attempts.some(row => !row.endedAt && (row.status === 'queued' || NATIVE_UNSETTLED.includes(row.status))
      && fusionAttemptWorkIds(run, row).includes(work.id))) return;
  // A fresh result can still wake the controller before the next attempt has been queued.
  if (run.events.some(row => !row.deliveredTo && row.data.workId === work.id
      && (['task_result', 'native_error', 'user_input'].includes(row.type)
        || row.type === 'collaboration_message' && row.data.to === 'main'))) return;
  return main;
}

function fusionWorkPhase(run, work, tasks, attention, undelivered) {
  if (work.status === 'completed' || work.status === 'failed' && work.deliveries.at(-1)?.outcome === 'failed') return 'delivered';
  if (['stopped', 'stopping'].includes(work.status)) return work.status;
  if (run.stopRequested) return run.status === 'stopped' ? 'stopped' : 'stopping';
  if (work.status === 'awaiting_user' || attention.some(row => !row.workId || row.workId === work.id)) return 'awaiting_input';
  if (tasks.some(task => task.status === 'unknown')
      || run.attempts.some(attempt => attempt.kind === 'main' && attempt.status === 'unknown' && !attempt.endedAt && fusionAttemptWorkIds(run, attempt).includes(work.id)))
    return 'blocked';
  if (tasks.some(task => ['queued', 'preparing', 'submitting', 'running', 'stopping'].includes(task.status))) return 'executing';
  if (run.status === 'blocked' || work.status === 'running' && fusionUnsentMainFailure(run, work.id)) return 'blocked';
  if (undelivered) return 'delivery_missing';
  if (tasks.length) return 'verifying';
  return 'planning';
}
function controllerView(run, tasks, index, runner, attention) {
  const { app, model, effort, bindingId, windowId, error } = run.main;
  const preparing = !!runner?.settingUp;
  const failure = stateOfFusionRun(run).failures.get(JSON.stringify(['write', run.deviceId, run.id, '']));
  const counts = { run: 0, wait: 0, done: 0, err: 0, idle: 0 };
  for (const task of tasks) counts[task.state]++;
  const tasksById = new Map(tasks.map(task => [task.id, task])), worksById = index('works');
  const attemptsById = index('attempts');
  const executing = run.attempts.filter(row => !row.endedAt && (row.status === 'queued' || NATIVE_UNSETTLED.includes(row.status)));
  const unknown = executing.find(row => row.status === 'unknown');
  const pending = tasks.length ? fusionPendingReviews(run, index).filter(row => !['stopped', 'cancelled'].includes(tasksById.get(row.taskId)?.status)) : [];
  const failedReview = pending.find(row => row.outcome === 'failed');
  const currentAttempt = unknown || executing.findLast(row => row.kind === 'main') || executing.at(-1)
    || attemptsById.get((failedReview || pending[0])?.attemptId);
  const currentTask = tasks.find(row => row.needsUser) || tasksById.get(currentAttempt?.taskId);
  const currentWork = worksById.get(currentAttempt?.workExecutions?.at(-1)?.workId || currentAttempt?.workId);
  const currentInput = currentAttempt?.kind === 'main' ? run.events.findLast(event => event.type === 'user_input'
    && (currentAttempt.native?.turnId && event.data.native?.turnId === currentAttempt.native.turnId || currentAttempt.eventIds?.includes(event.id))) : null;
  const current = currentTask ? { text: currentTask.goal,
    status: currentAttempt?.taskId === currentTask.id ? currentAttempt.status : currentTask.status, needsUser: currentTask.needsUser }
    : currentAttempt ? { text: currentWork?.title || currentInput?.data.text?.slice(0, 200) || run.title,
      status: currentAttempt.status, needsUser: false } : null;
  const state = failure || runner?.writeBlocked || run.status === 'stopped' ? 'err'
    : run.stopRequested || run.status === 'stopping' ? 'run' : attention.length ? 'wait'
      : run.status === 'blocked' ? 'err' : run.status === 'recovering' ? 'run'
      : unknown ? 'err' : executing.length || preparing ? 'run' : failedReview ? 'err'
        : run.works.length && run.works.every(row => row.status === 'completed') ? 'done' : pending.length ? 'run' : 'idle';
  const binding = run.bindings.find(row => row.id === bindingId);
  const provider = getFusionProvider(app);
  const target = binding && provider?.windowId === binding.windowId ? {
    computer: run.computer, win: binding.app, windowId: binding.windowId, threadId: binding.threadId,
    project: { root: binding.project.root, host: binding.host || '' },
  } : null;
  return { ...fusionSummary(run), ...(failure || runner?.writeBlocked ? { blockedReason: 'Fusion 状态写入失败，请检查 Relay 日志并继续核对' } : {}), main: { app, model, effort, bindingId, windowId, preparing, error, target,
      ...(provider && { capabilities: fusionRouteCapabilities(provider) }) },
    overview: { state, counts, apps: [...new Set([app, ...tasks.map(row => row.app)].filter(Boolean))], attention,
      current } };
}
export function fusionControllerView(run, runner = fusionRuntime.runners.get(run)) {
  const index = indexFusionRun(run), attention = fusionAttention(run);
  return controllerView(run, taskSummaries(run, index, attention), index, runner, attention);
}

export function fusionWorkflowAttention(run, workId, runner = fusionRuntime.runners.get(run)) {
  const works = workId ? run.works.filter(work => work.id === workId) : run.works.slice(-12);
  const workIds = new Set(works.map(work => work.id));
  return { works, workIds, attention: fusionAttention(run).filter(row => !row.workId || workIds.has(row.workId)),
    nativeInteractions: nativeInteractions(run, runner, workIds) };
}

function fusionNativeAgentGroups(run, workIds, providers) {
  const bindings = new Map(run.bindings.filter(row => row.role === 'main' && !row.remote && !row.host && !row.project?.host)
    .map(binding => [binding.id, binding]));
  const groups = new Map();
  for (const attempt of run.attempts.filter(row => row.kind === 'main' && row.native?.turnId).reverse()) {
    const binding = bindings.get(attempt.bindingId);
    if (!binding || attempt.native.threadId !== binding.threadId) continue;
    const works = fusionAttemptWorkIds(run, attempt);
    if (!works.some(id => workIds.has(id))) continue;
    const provider = providers(binding.app);
    if (!provider?.observeNativeAgents || provider.windowId !== binding.windowId) continue;
    const group = groups.get(binding.id) ?? { binding, provider, turns: new Map() };
    groups.set(binding.id, group);
    const { turnId } = attempt.native;
    const entry = group.turns.get(turnId) ?? new Set();
    for (const work of works) entry.add(work);
    group.turns.set(turnId, entry);
  }
  return [...groups.values()];
}

function nativeAgentRows({ binding, turns }, observed) {
  return [...turns].flatMap(([turnId, works]) => {
    const agents = observed.get(turnId);
    if (agents && !agents.length) return [];
    return [{ app: binding.app, thread_id: binding.threadId, turn_id: turnId, work_ids: [...works],
      status: agents ? 'observed' : 'unknown', agents: agents ?? [] }];
  });
}

export async function fusionNativeAgentObservations(run, workIds, { providers = getFusionProvider, cachedOnly = false } = {}) {
  const groups = fusionNativeAgentGroups(run, workIds, providers);
  const rows = await Promise.all(groups.map(async group => nativeAgentRows(group,
    await group.provider.observeNativeAgents(group.binding, [...group.turns.keys()], { cachedOnly }))));
  return rows.flat();
}

export function fusionNativeCollaboration(run, runner = fusionRuntime.runners.get(run)) {
  return runner?.controller?.context?.nativeCollaboration;
}

function cachedNativeAgentObservations(run, works) {
  return fusionNativeAgentGroups(run, new Set(works.map(row => row.id)), getFusionProvider)
    .flatMap(group => nativeAgentRows(group,
      group.provider.observeNativeAgents(group.binding, [...group.turns.keys()], { cachedOnly: true })));
}

export function fusionWorkflowView(run, { workId, detail = false } = {}, runner = fusionRuntime.runners.get(run)) {
  const { works, workIds, attention, nativeInteractions: interactions } = fusionWorkflowAttention(run, workId, runner);
  const index = indexFusionRun(run);
  const latest = index('attempts', 'taskId');
  const assignments = index('assignments', 'taskId');
  const selected = run.tasks.filter(task => workIds.has(task.workId));
  const attemptView = ({ id, status, submission, sessionRoute, bindingId, native, acceptedAt, endedAt, durationMs, result, error, capacityWait, peerCalls, permissions, nativePermissions, remoteObservation, remoteTaskId, operationReceipt, workerReport, nativeTerminal, resultEvidence }) => ({
    id, status, submission, session_route: sessionRoute, binding_id: bindingId, native, accepted_at: acceptedAt,
    ended_at: endedAt, duration_ms: durationMs, result, error, capacity_wait: capacityWait, ...(permissions && { permissions }), ...(nativePermissions && { native_permissions: nativePermissions }), ...(peerCalls && { peer_calls: peerCalls }),
    ...(remoteTaskId && { target_task_id: remoteTaskId }), ...(remoteObservation && { task_observation: remoteObservation }),
    ...(operationReceipt && { operation_receipt: operationReceipt }),
    ...(workerReport && { worker_result: workerReport }),
    ...(resultEvidence && { result_evidence: resultEvidence }),
    ...(nativeTerminal && { native_terminal: {
      completed: nativeTerminal.completed, stopped: nativeTerminal.stopped, error: nativeTerminal.error,
    } }),
  });
  const tasks = (detail ? selected : selected.slice(-24)).map(task => {
    const attempt = latest.get(task.id), text = attempt?.result?.text;
    const error = attempt?.error || attempt?.result?.error;
    const app = assignments.get(task.id)?.app;
    const route = getFusionProvider(app);
    return { id: task.id, work_id: task.workId, worker_id: task.workerId, role: 'worker', goal: task.goal, status: task.status,
      app, attempt_id: attempt?.id,
      ...(attempt?.workerReport && { worker_result: attempt.workerReport }),
      ...(attempt?.resultEvidence && { result_evidence: attempt.resultEvidence }),
      ...(attempt?.nativeTerminal && { native_terminal: {
        completed: attempt.nativeTerminal.completed, stopped: attempt.nativeTerminal.stopped, error: attempt.nativeTerminal.error,
      } }),
      transport: task.workerProject ? 'hub_task' : task.isolation ? 'local_core' : route?.transport,
      worker_collaboration: fusionWorkerCollaboration(task, attempt, route),
      ...(text && { result: text.slice(0, 800), ...(text.length > 800 && { result_truncated: true }) }),
      ...(error && { error: error.slice(0, 300) }),
      ...(error === 'fusion_permission_update_original_session_unavailable' && { requires_original_session: true }),
      ...(attempt?.remoteObservation && { task_observation: attempt.remoteObservation }),
      ...(detail && { attempts: run.attempts.filter(row => row.taskId === task.id).map(attemptView), reviews: task.reviews }) };
  });
  const blockers = [...attention, ...interactions.map(({ workId, taskId }) => ({ workId, taskId, kind: 'native' }))];
  return {
    works: works.map(work => {
      const main = fusionUndeliveredMain(run, work);
      const phase = fusionWorkPhase(run, work, selected.filter(task => task.workId === work.id), blockers, main);
      const status = phase === 'delivery_missing' ? 'awaiting_delivery'
        : ['stopped', 'stopping'].includes(phase) ? phase : work.status;
      const text = main?.result.text || '';
      const delivery = work.deliveries.at(-1);
      const recoverable = phase === 'delivery_missing' && reviewedFailure(run, work, main);
      return { id: work.id, title: work.title, goal: work.goal?.slice(0, 800), status, phase,
        ...(recoverable && { failure_report_ready: true }),
        ...(phase === 'delivery_missing' && { main_result: { attempt_id: main.id, native_status: 'completed', ended_at: main.endedAt,
          output: detail ? text : text.slice(0, 1200), truncated: !detail && text.length > 1200 } }),
        ...(detail && work.peerGrants?.length && { peer_grants: work.peerGrants.map(({ computer_id, access }) => ({ computer_id, access })) }),
        ...(delivery && { [phase === 'delivered' ? 'delivery' : 'previous_delivery']: detail ? delivery : {
          summary: delivery.summary, main_attempt_id: delivery.mainAttemptId, ...(delivery.outcome && { outcome: delivery.outcome }),
        } }),
      };
    }),
    tasks, attention, nativeInteractions: interactions,
    messages: collaborationMessages(run, workId).filter(row => workIds.has(row.data.workId)).slice(-24)
      .map(event => {
        const { id, at, data, deliveredTo, receivedAt, receiptSource } = event;
        return { id, at, ...data, kind: data.kind ?? 'info', state: deliveredTo ? 'received' : 'queued',
          receipt: collaborationReceipt(event), ...(receivedAt && { received_at: receivedAt, received_turn_id: deliveredTo }),
          ...(receiptSource && { receipt_source: receiptSource }) };
      }),
    ...(detail && {
      questions: run.questions, approval_initialization: run.bindings.find(row => row.id === run.main.bindingId)?.approval_initialization,
      main_attempts: run.attempts.filter(row => row.kind === 'main').slice(-20).map(attemptView),
      control_calls: run.commands.map(row => ({ action: row.action, at: row.appliedAt })),
      control_errors: run.events.filter(row => row.type === 'control_error').map(row => row.data.reason),
      peer_diagnostics: run.events.filter(row => row.type === 'control_error'
        && ['peerGrants', 'target'].includes(row.data.details?.field))
        .filter(({ data }) => !workId || run.attempts.some(attempt => data.native?.turnId
          && attempt.native?.turnId === data.native.turnId && fusionAttemptWorkIds(run, attempt).includes(workId)))
        .slice(-12).map(({ data }) => {
          const { field, expected } = data.details;
          return { reason: data.reason, action: data.action, field,
            ...(expected?.cause && { cause: expected.cause }),
            ...(expected?.requested && { requested: expected.requested }),
            ...(expected?.computer_id && { computer_id: expected.computer_id }),
            ...(expected?.allowed && { allowed: expected.allowed }),
          };
        }),
    }),
  };
}

export function fusionObservationView(run, runner = fusionRuntime.runners.get(run)) {
  const { works, tasks, messages, attention, nativeInteractions } = fusionWorkflowView(run, {}, runner);
  return { ...fusionControllerView(run, runner), revision: run.revision, workflow: {
    works, tasks, messages, native_agents: cachedNativeAgentObservations(run, works),
    native_collaboration: fusionNativeCollaboration(run, runner),
    attention: [...attention.map(({ workId, taskId, kind, text }) => ({ workId, taskId, kind, text })),
      ...nativeInteractions.map(({ workId, taskId, requests, remoteWaiting, questions, openCodeQuestions }) => ({
        workId, taskId, kind: 'native', text: requests[0]?.text || remoteWaiting?.detail
          || questions?.list?.[0]?.text || openCodeQuestions?.[0]?.questions?.[0]?.question || '',
      }))],
  } };
}

export function attachFusionPresenter(runtime = fusionRuntime, viewers = fusionViewers) {
  return runtime.state.subscribe(run => {
    const runner = runtime.runners.get(run);
    let summary, observation;
    for (const viewer of viewers) {
      if (!viewer.fusionWatching) continue;
      try {
        summary ??= fusionControllerView(run, runner);
        viewer.emit({ t: 'fusionUpdate', computer: run.computer, run: summary });
        if (viewer.fusionDetail === run.id) {
          if (run.removedAt) viewer.fusionDetail = null;
          else viewer.emit({ t: 'fusionState', computer: run.computer, runId: run.id,
            run: observation ??= fusionObservationView(run, runner) });
        }
      } catch (error) { runtime.state.report('view', error, run); }
    }
  });
}

export function safeFusionControllerView(run, runner) {
  try { return fusionControllerView(run, runner); }
  catch (error) { stateOfFusionRun(run).report('view', error, run); return null; }
}
