import { randomUUID } from 'node:crypto';
import { nativeConversationKey, sameNativeConversation } from '../session/identity.mjs';
import { withSessionMutation } from '../core/driver.mjs';
import { settingFailureDetails } from '../agent/setting-feedback.mjs';
import { coordinateDispatchSeat } from '../core/driver.mjs';
import { dispatchObservationInterval, onDispatchQueueChanged, reconcileDispatchCapacity,
  registerDispatchWaiters, dispatchRecovery } from '../core/driver.mjs';
import { fusionOutboxEvent, publishFusionTaskEvent, saveFusionTerminalEvent } from './task-events.mjs';
import { publishTaskEvent } from '../core/driver.mjs';
import { fusionWorkerKernel } from '../core/clients.mjs';
import { FusionAgent } from './agent.mjs';
import { fusionWorkerPeerTools } from './hub-worker-tools.mjs';
import { toolPayload, workerReportView } from '../../lib/mcp-tool-result.mjs';
import { hubWorkerTarget, resolveHubWorkerTarget } from './hub-worker.mjs';
import { FusionController } from './controller.mjs';
import { FusionScheduler } from './scheduler.mjs';
import { workGatePending } from '../core/clients.mjs';
import { nativeCostSnapshot } from './cost.mjs';
import { COLLABORATION_MESSAGE, collaborateWithActiveTurns, communicate, mainCollaborationActor,
  collaborationEnvelope, collaborationKind, collaborationState, collaborationTasks, goalSummary } from './collaboration.mjs';
import { FUSION_READ_ACTIONS, FusionControlError, normalizeFusionRead, validateFusionAction, waitsInlineForFusionControl } from './contract.mjs';
import { fusionAttention, fusionWorkClosed, pendingFusionPlan } from './attention.mjs';
import { staleRunCandidate, staleRunReason, unfinishedFusionAttempt } from './reconcile.mjs';
import { applyFusionControl, fusionActor, fusionEventView, fusionPendingReviews, fusionReviewQueue, authorizeFusionTask, assertScopedFusionProject, fusionWorkerProject, dispatchFusionTasks, currentPlan, reviewedFailure, recordWorkDelivery, fusionDeliveryIssue, fusionDeliveryReady, unconfirmedControlDiagnostic } from './control.mjs';
import { fusionState, stateOfFusionRun, fusionEvent, fusionEffect, commitFusion, fusionAttemptWorkIds, newFusionAttempt,
  fusionReviewBatch, fusionReviewKey, recordFusionReceipt, recordFusionEventDelivery, fusionUnsentMainFailure, flushFusion, NATIVE_UNSETTLED } from './state.mjs';

function recordAttemptResult(attempt, result, fields, startedAt) {
  Object.assign(attempt, fields, { result: { text: result.text, completed: result.completed, error: result.error || '' },
    ...(result.workerReport && { workerReport: result.workerReport }),
    ...(result.resultEvidence && { resultEvidence: result.resultEvidence }),
    ...(result.operationReceipt && { operationReceipt: result.operationReceipt }),
    durationMs: (fields.endedAt || Date.now()) - (startedAt || attempt.created) });
  if (attempt.nativeTerminal) delete attempt.nativeTerminal.text;
}

function resumeUserWait(run, work) {
  if (run.status !== 'awaiting_user' && work?.status !== 'awaiting_user') return;
  const attention = fusionAttention(run);
  if (work?.status === 'awaiting_user' && !attention.some(row => row.workId === work.id)) work.status = 'running';
  if (run.status === 'awaiting_user' && !attention.length) run.status = 'running';
}

function compactWorkerResult(run, attempt) {
  const text = attempt.result?.text || '';
  const task = run.tasks.find(row => row.id === attempt.taskId);
  const files = attempt.changes?.files;
  return { workId: attempt.workId, taskId: attempt.taskId, attemptId: attempt.id, status: attempt.status,
    output: text.slice(0, 3500), truncated: text.length > 3500,
    files: Array.isArray(files) ? files.slice(0, 4) : undefined,
    changes: attempt.changes?.status?.slice(0, 400),
    error: attempt.result?.error || attempt.error,
    ...(attempt.workerReport && { worker_result: attempt.workerReport }),
    ...(attempt.resultEvidence && { result_evidence: attempt.resultEvidence }),
    ...(task && { goal: task.goal }), ...(text.length > 3500 && { read: { action: 'read_task', taskId: attempt.taskId, attemptId: attempt.id } }),
  };
}

export function fusionWakePrompt(run, pending, decisions, delivery) {
  const workIds = new Set([...pending.map(row => row.workId), ...decisions.map(row => row.data.workId),
    ...delivery.map(row => row.workId)].filter(Boolean));
  const messages = decisions.filter(row => row.type === COLLABORATION_MESSAGE).map(row => collaborationEnvelope(run, row));
  const otherEvents = decisions.filter(row => row.type !== COLLABORATION_MESSAGE).map(row => fusionEventView(run, row))
    .map(({ id, type, data }) => ({ id, type, data }));
  const results = pending.slice(0, 24).map(row => {
    const result = compactWorkerResult(run, run.attempts.find(value => value.id === row.attemptId));
    return { ...result, goal: goalSummary(result.goal), status: collaborationState(result.status),
      from: run.tasks.find(task => task.id === row.taskId)?.workerId, reference: 'attempt:' + row.attemptId };
  });
  return [
    '本次新事件',
    messages.length && '协作消息（info / help / proposal）\n' + JSON.stringify(messages),
    run.projectScoped && results.some(row => row.worker_result?.status === 'failed')
      && '明确失败也可用 deliver 和 summary 交付失败报告，不会将失败任务标记为成功。未授权时不要重试。',
    results.length && '任务结果\n' + JSON.stringify(results),
    otherEvents.length && '其他事件\n' + JSON.stringify(otherEvents),
    delivery.length && '可交付工作项\n' + JSON.stringify(delivery.map(work => work.workId)),
    '当前工作项与任务',
    JSON.stringify([...workIds].map(workId => ({ workId, title: goalSummary(run.works.find(work => work.id === workId)?.title),
      tasks: collaborationTasks(run, workId).map(({ id, ...row }) => ({ ...row, status: collaborationState(row.status) })) }))),
  ].filter(Boolean).join('\n');
}

export function batchReviewReady(run, row) {
  const attempt = run.attempts.find(value => value.id === row.attemptId);
  if (!run.projectScoped || !attempt?.batchId || attempt.wakeEach || row.outcome === 'failed') return true;
  const active = run.attempts.filter(value => value.batchId === attempt.batchId && value.id !== attempt.id && !value.endedAt);
  if (!active.length || active.some(value => value.status === 'unknown')) return true;
  if (fusionAttention(run).some(item => active.some(value => value.taskId === item.taskId))) return true;
  return run.tasks.some(task => task.workId === row.workId && task.status === 'queued' && task.dependsOn.includes(row.taskId));
}

export function fusionCanResumeRecoveredWork(run) {
  return run.stopRequested && ['reconciled_stale_after_restart', 'reconciled_native_idle'].includes(run.blockedReason);
}

export class FusionRunner {
  constructor(run, { scheduler = new FusionScheduler(), adapterRegistry, agent, controller, authorizeDispatch, getAgentPeer,
    onDispose = () => {} } = {}) {
    this.run = run;
    this.scheduler = scheduler;
    this.onDispose = onDispose;
    this.authorizeDispatch = authorizeDispatch;
    this.agent = agent || new FusionAgent({ adapterRegistry, authorizeDispatch, getAgentPeer, onEvent: () => this.wake(),
      controllerContext: async () => { await this.controller.start(); return this.controller.context; } });
    this.controller = controller || new FusionController(this);
    this.jobs = new Map();
    this.stops = new Map();
    this.waiters = new Map();
  }
  commit(edit) { return commitFusion(this.run, edit); }
  report(stage, error) {
    const state = stateOfFusionRun(this.run);
    if (error.fusionStoreError) {
      if (!this.writeBlocked) {
        this.writeBlocked = true;
        state.notify(this.run);
      }
    } else state.report(stage, error, this.run);
  }
  blockMain(error) {
    this.report('controller', error);
    if (this.writeBlocked || this.closed) return;
    try {
      this.commit(next => {
        delete next.reviewBlock;
        next.status = next.stopRequested ? 'stopping' : 'blocked';
        next.blockedReason = error.message;
      });
    } catch (failure) { this.report('controller', failure); }
  }
  setup(action) {
    if (this.settingUp) throw new Error('主 Agent 正在准备，请等待当前操作结果');
    this.settingUp = Promise.resolve().then(action).finally(() => {
      this.settingUp = null; stateOfFusionRun(this.run).notify(this.run);
    });
    stateOfFusionRun(this.run).notify(this.run);
    return this.settingUp;
  }
  async start() {
    if (!this.run.main.bindingId) return;
    await this.controller.start();
    this.wake();
  }
  async ensureMain() {
    if (!this.run.main.bindingId || this.run.stopRequested) return;
    if (!this.controller.context || this.recovering) {
      try { await this.recover(); }
      catch (error) { this.blockMain(error); throw error; }
    }
    if (this.controller.profileReady === false) await this.controller.check();
    if (!this.controller.context || this.controller.profileReady === false)
      throw new Error('Fusion 主会话的原生工具尚未就绪，请在当前轮次结束后重试');
  }
  async refreshWorkerModels(specs) {
    const apps = new Set(specs.filter(row => !row.target).map(row => row.execution?.app).filter(Boolean));
    const missing = [...apps].filter(app => !this.run.capabilities.some(snapshot => snapshot.app === app && snapshot.available));
    if (!missing.length) return;
    const snapshots = await Promise.all(missing.map(app => this.agent.capabilities(this.run, app, { worker: true })));
    this.commit(next => next.capabilities.unshift(...snapshots));
  }
  async submitGoal({ workId, title, prompt, requestId, batch, peerGrants, workerTargets }) {
    const run = this.run;
    const placements = batch && await this.workerPlacements(batch.tasks, { peerGrants });
    if (batch && !run.works.some(row => row.initialBatch?.requestId === requestId))
      await this.refreshWorkerModels(batch.tasks);
    const result = this.commit(next => {
      const prior = next.attempts.find(row => row.externalRequestId === requestId);
      if (prior) return { run_id: run.id, work_id: prior.workId, attempt_id: prior.id, status: prior.status };
      const priorBatch = next.works.find(row => row.initialBatch?.requestId === requestId);
      if (priorBatch) return priorBatch.initialBatch.receipt;
      if (next.stopRequested) throw Error('fusion_stopped');
      if (next.attempts.some(row => row.kind === 'main' && row.status === 'unknown'))
        throw Error('fusion_native_unknown');
      let work = workId && next.works.find(row => row.id === workId);
      if (workId && !work) throw Error('fusion_work_not_found');
      if (work && ['stopping', 'stopped', 'awaiting_user'].includes(work.status)) throw Error('fusion_busy');
      if (!work) {
        const plan = { id: randomUUID(), summary: prompt, scope: ['.'], criteria: [{ id: 'delivery', text: prompt }],
          confirmed: true, requiresConfirmation: false, created: Date.now() };
        work = { id: randomUUID(), title: title || Array.from(prompt.trim().split(/\r?\n/)[0]).slice(0, 80).join(''),
          goal: prompt, project: next.project, created: Date.now(), status: 'running', plans: [plan], planId: plan.id,
          deliveries: [], candidate: null, ...(peerGrants && { peerGrants }),
          ...(workerTargets && { workerTargets }) };
        next.works.push(work);
      } else {
        work.status = 'running';
      }
      delete next.reviewBlock;
      if (batch) {
        const dispatched = dispatchFusionTasks(next, work, { tasks: batch.tasks }, null, this.agent.providers, placements);
        const receipt = { run_id: run.id, work_id: work.id, batch_id: dispatched.batchId,
          attempts: dispatched.tasks, status: 'queued' };
        work.initialBatch = { requestId, receipt };
        if (next.status === 'ready') next.status = 'waiting';
        return receipt;
      }
      const attempt = newFusionAttempt(next, null, null, 'main');
      Object.assign(attempt, { externalRequestId: requestId, origin: 'events', bindingId: next.main.bindingId, workId: work.id,
        workExecutions: [{ workId: work.id, planId: work.planId, confirmed: true, at: Date.now() }],
        prompt: '用户目标与授权资源\n'
          + JSON.stringify({ workId: work.id, goal: prompt, requestId: attempt.id, project: next.project.root,
            ...(work.peerGrants && { authorizedPeers: work.peerGrants }),
            remoteTargets: Object.entries(work.workerTargets ?? {}).map(([target, value]) => ({
              target, computer: hubWorkerTarget(value.project), root: value.project.root, app: value.app, model: value.model, effort: value.effort,
              mode: value.mode,
              worker_collaboration: value.worker_collaboration ?? 'next_turn_inbox',
            })),
            executors: next.capabilities.filter(row => row.available).slice(0, 6).map(row => {
              const model = row.models.find(value => value.model === next.main.model)
                || row.models.find(value => value.isDefault) || row.models[0];
              return { app: row.app, model: model?.model, effort: row.app === next.main.app ? next.main.effort : model?.defaultEffort,
                efforts: model && settingFailureDetails('effort', model.efforts.map(value =>
                  typeof value === 'string' ? { id: value } : value))?.available_values };
            }),
            workers: next.agents.filter(row => row.status === 'idle').slice(-12).map(({ id, label }) => {
              const assignment = next.assignments.findLast(row => row.agentId === id);
              return { id, label, app: assignment?.app, model: assignment?.model, effort: assignment?.effort };
            }),
            priorTasks: next.tasks.filter(row => row.workId === work.id).slice(-12).map(row => ({
              taskId: row.id, workerId: row.workerId, status: row.status, goal: row.goal,
              verified: row.reviews.at(-1)?.summary,
            })) }) });
      fusionEffect(next, 'execute', { attemptId: attempt.id }, attempt.id);
      return { run_id: run.id, work_id: work.id, attempt_id: attempt.id, status: attempt.status };
    });
    await stateOfFusionRun(run).flush();
    this.wake();
    return result;
  }
  workerPlacements(specs, work) {
    return Promise.all(specs.map(spec => spec?.target && typeof spec.target === 'object'
      ? resolveHubWorkerTarget(spec.target, this.agent.hubCommands(this.run), undefined, 'scoped', work?.peerGrants ?? []) : null));
  }
  async control(action, native) {
    const run = this.run, key = fusionActor(run, native);
    const previous = run.commands.find(row => row.key === key);
    if (!previous) {
      action = normalizeFusionRead(action);
      if (run.projectScoped && action && !Object.hasOwn(action, 'workId')
          && ['dispatch', 'deliver', 'ask_user'].includes(action.action)) {
        const main = run.attempts.find(row => row.kind === 'main' && !row.endedAt && !row.nativeTerminal
          && row.native?.threadId === native.threadId && row.native.turnId === native.turnId);
        const workIds = main ? fusionAttemptWorkIds(run, main) : [];
        if (workIds.length === 1) action = { ...action, workId: workIds[0] };
      }
    }
    const query = previous ? null : validateFusionAction(action);
    if (action.action === 'peer') {
      if (!run.projectScoped || !run.externalAuthority) throw Error('fusion_peer_not_authorized');
      const actor = mainCollaborationActor(run, native, action.workId);
      const work = run.works.find(row => row.id === actor.workId);
      const plan = currentPlan(work);
      if (!work.peerGrants || work.project.host || !plan?.confirmed) throw Error('fusion_peer_not_authorized');
      const transport = this.agent.getAgentPeer?.();
      if (!transport) throw Error('fusion_peer_transport_unavailable');
      const authorized = () => !this.closed && !run.stopRequested
        && this.agent.authorizeDispatch?.(run.externalAuthority) === true
        && run.attempts.some(row => row.id === actor.attemptId && row.status === 'running' && !row.endedAt && !row.nativeTerminal)
        && run.works.some(row => row.id === actor.workId && !fusionWorkClosed(row));
      const channel = fusionWorkerPeerTools({ grants: work.peerGrants, access: 'write', transport,
        deviceId: run.deviceId, clientId: run.externalAuthority.principal_id,
        delegation:run.externalAuthority.hub_grant,
        refreshAuthority: report => this.authorizeDispatch?.(run.externalAuthority,'fusion_submit',true,report),
        local: { id: 'main:' + work.id, root: work.project.root, scope: plan.scope }, authorized,
        audit: entry => this.commit(next => {
          const attempt = next.attempts.find(row => row.id === actor.attemptId);
          attempt.peerCalls = [...(attempt.peerCalls || []).slice(-63), entry];
        }),
      });
      const result = await channel.invoke(action.peer);
      await stateOfFusionRun(run).flush();
      return { peer: toolPayload(result), events: this.pendingEvents() };
    }
    if (action.action === 'communicate') {
      const value = await communicate(run, mainCollaborationActor(run, native, action.workId), action.message, () => this.wake(), this.authorizeDispatch)
        .catch(error => {
          if (!error.collaborationFeedback) throw error;
          const { field, expected } = error.collaborationFeedback;
          throw new FusionControlError(error.message, 'message.' + field, expected, { action: 'read_workspace', workId: action.workId });
        });
      return { ...value, events: this.pendingEvents().filter(event => event.type !== COLLABORATION_MESSAGE) };
    }
    if (action?.action === 'list_models' && !previous) {
      if (!query.snapshotIds) {
        const apps = action.app === 'all' ? (await this.agent.softwareCapabilities())
          .filter(row => row.effectiveCapabilities?.worker?.available ?? (row.worker && row.connected)).map(row => row.app) : [action.app];
        const snapshots = await Promise.all(apps.map(async app => {
          try { return await this.agent.capabilities(run, app, { worker: true }); }
          catch (error) { return { ...nativeCostSnapshot(app, [], null, { read: 'native-model-catalog' }), error: error.message }; }
        }));
        commitFusion(run, next => { next.capabilities.unshift(...snapshots); });
        query.snapshotIds = snapshots.map(snapshot => snapshot.id);
        action = { ...action, query };
      }
    }
    // A remote work uses the target's native catalog, never the controller machine's model list.
    if (!previous && ['dispatch', 'continue_task'].includes(action.action)) {
      const workId = action.workId || run.tasks.find(row => row.id === action.taskId)?.workId;
      const work = run.works.find(row => row.id === workId);
      if (work && !work.project.host) {
        const specs = action.action === 'dispatch' ? action.tasks : [action];
        const task = run.tasks.find(row => row.id === action.taskId);
        if (Array.isArray(specs) && !task?.workerProject) await this.refreshWorkerModels(specs);
      }
    }
    const placements = !previous && action.action === 'dispatch' && Array.isArray(action.tasks)
      ? await this.workerPlacements(action.tasks, run.works.find(row => row.id === action.workId)) : undefined;
    let result = applyFusionControl(run, action, native, { providers: this.agent.providers, placements });
    if (run.projectScoped && ['dispatch', 'continue_task', 'deliver'].includes(action.action)) {
      await stateOfFusionRun(run).flush();
      this.wake();
      if (waitsInlineForFusionControl(run, action)) {
        const dispatched = action.action === 'dispatch';
        const ids = new Set(dispatched ? result.tasks.map(row => row.attemptId) : [result.attemptId]);
        const attempts = () => run.attempts.filter(row => ids.has(row.id));
        const ready = () => run.stopRequested || attempts().every(row => row.endedAt)
          || attempts().some(row => ['failed', 'unknown', 'stopped'].includes(row.status))
          || fusionAttention(run).some(item => attempts().some(row => row.taskId === item.taskId));
        if (!ready()) {
          const waiterKey = this.waitKey(native);
          const received = await new Promise(resolve => {
            const timeout = setTimeout(() => {
              this.waiters.delete(waiterKey);
              resolve(true);
            }, 15000);
            this.waiters.set(waiterKey, { native, ready, resolve: value => { clearTimeout(timeout); resolve(value); } });
            this.wake();
          });
          if (!received || run.stopRequested) return { cancelled: true };
        }
        const results = attempts().map(row => {
          const { taskId, attemptId, status, output, truncated, files, changes, error, read, worker_result } = compactWorkerResult(run, row);
          return { taskId, attemptId, status, ...(output && { output }), ...(truncated && { truncated, read }),
            ...(files?.length && { files }), ...(changes && { changes }), ...(error && { error }), ...(worker_result && { worker_result }) };
        });
        return { ...(dispatched ? { workId: result.workId } : result), results, events: this.pendingEvents() };
      }
      return { ...result, events: this.pendingEvents() };
    }
    const attempt = run.attempts.find(row => row.kind === 'main' && row.native?.threadId === native.threadId && row.native.turnId === native.turnId);
    if (attempt && !previous) {
      const workIds = new Set([action.workId, result.workId, run.tasks.find(row => row.id === action.taskId)?.workId,
        ...(action.action === 'read_workspace' ? (result.events || []).map(row => row.data.workId) : []),
      ].filter(Boolean));
      for (const workId of workIds) await this.recordMainWork(attempt, workId);
    }
    if (action.action === 'read_workspace') {
      result = { ...result, ...(result.view === 'overview' ? { apps: await this.agent.softwareCapabilities() } : {}), management: { threadId: native.threadId, turnId: native.turnId,
        evidenceReference: `main-turn:${native.turnId}` } };
    }
    await stateOfFusionRun(run).flush();
    this.wake();
    if (action.action === 'wait' && run.stopRequested) return { cancelled: true };
    const deliveryAction = ['wait', 'review'].includes(action.action)
      || action.action === 'read_workspace' && result.view === 'overview';
    let deliveryReady = deliveryAction ? fusionDeliveryReady(run, native.turnId) : [];
    if (action.action === 'wait' && !deliveryReady.length && !this.pendingEvents().length && this.hasPendingWork() && !run.stopRequested) {
      const delivered = await new Promise(resolve => this.waiters.set(this.waitKey(native), { native, resolve }));
      if (!delivered) return { cancelled: true };
      deliveryReady = fusionDeliveryReady(run, native.turnId);
    }
    return { ...result, events: this.pendingEvents(), pendingReviews: fusionReviewQueue(run),
      ...(deliveryReady.length ? { deliveryReady, next: '可用交付动作：finish' } : {}) };
  }
  async recordMainWork(attempt, workId) {
    const work = this.run.works.find(row => row.id === workId);
    if (!work) return;
    const plan = work.plans.find(row => row.id === work.planId);
    if (attempt.workExecutions?.some(row => row.workId === workId && row.planId === work.planId && row.confirmed === !!plan?.confirmed)) return;
    const entry = { workId, planId: work.planId, confirmed: !!plan?.confirmed, at: Date.now() };
    this.commit(next => {
      (next.attempts.find(row => row.id === attempt.id).workExecutions ||= []).push(entry);
    });
  }
  pendingEvents() {
    const reserved = new Set(this.run.projectScoped ? this.run.attempts.filter(row => row.kind === 'main' && !row.endedAt)
      .flatMap(row => row.eventIds || []) : []);
    const events = this.run.events.filter(row => !row.deliveredTo && !reserved.has(row.id)
      && (row.type !== COLLABORATION_MESSAGE || row.data.to === 'main'));
    return (this.run.projectScoped ? events.slice(0, 24) : events).map(row => fusionEventView(this.run, row));
  }
  pendingPlanDecisions() {
    const run = this.run;
    const notified = new Set(run.attempts
      .filter(row => row.kind === 'main' && row.planDecisionIds && (!row.endedAt || row.submission !== 'not_submitted'))
      .flatMap(row => row.planDecisionIds));
    return run.events.filter(event => {
      if (event.deliveredTo || (!run.projectScoped || event.type !== COLLABORATION_MESSAGE) && notified.has(event.id)) return false;
      const work = run.works.find(row => row.id === event.data.workId);
      if (event.type === COLLABORATION_MESSAGE) return event.data.to === 'main' && work && !fusionWorkClosed(work);
      if (event.type === 'user_input' && !event.data.native)
        return !work || !['stopping', 'stopped'].includes(work.status);
      if (run.projectScoped && work && !fusionWorkClosed(work) && event.data.taskId) {
        const attempt = run.attempts.find(row => row.id === event.data.attemptId);
        if (event.type === 'native_error' && attempt?.status === 'unknown') return true;
        if (event.type === 'task_result' && attempt?.status === 'stopped') return true;
        if (event.type === 'native_question' && !attempt?.endedAt)
          return fusionAttention(run).some(row => row.taskId === event.data.taskId && row.kind === 'native');
      }
      return ['plan_confirmed', 'plan_feedback'].includes(event.type)
        && work?.planId === event.data.planId && !['completed', 'stopping', 'stopped'].includes(work.status);
    });
  }
  hasPendingWork() {
    return fusionPendingReviews(this.run).length > 0
      || this.run.tasks.some(task => ['queued', 'preparing', 'submitting', 'running', 'stopping'].includes(task.status))
      || fusionAttention(this.run).length > 0;
  }
  waitKey(native) { return JSON.stringify([native.threadId, native.turnId, String(native.requestId)]); }
  acceptedInput(turnId) {
    for (const [key, waiter] of this.waiters) if (waiter.native.turnId === turnId) {
      this.waiters.delete(key); waiter.resolve(true);
    }
    const queued = this.run.attempts.filter(row => row.kind === 'main' && row.origin === 'events'
      && row.submission === 'not_submitted' && !row.endedAt);
    if (queued.length || this.run.reviewBlock) this.commit(next => {
      delete next.reviewBlock;
      for (const attempt of next.attempts.filter(row => queued.some(old => old.id === row.id)))
        Object.assign(attempt, { status: 'cancelled', endedAt: Date.now() });
    });
    for (const attempt of queued) this.scheduler.cancelAttempt(this.run.id, attempt.id);
  }
  cancelWait(native) {
    const key = this.waitKey(native), waiter = this.waiters.get(key);
    if (waiter) { this.waiters.delete(key); waiter.resolve(false); }
  }
  recordDelivery(next, native, eventIds, value) {
    recordFusionEventDelivery(next, eventIds, native.turnId);
    if (value) recordFusionReceipt(next, native, value);
  }
  rescanCollaboration(delay, pendingKey = '') {
    if (pendingKey && pendingKey === this.collaborationPendingKey) return;
    const due = Date.now() + delay;
    if (this.closed || this.collaborationRescan?.due <= due) return;
    clearTimeout(this.collaborationRescan?.timer);
    if (pendingKey) this.collaborationPendingKey = pendingKey;
    this.collaborationRescan = { due, timer: setTimeout(() => {
      this.collaborationRescan = null;
      this.wake();
    }, delay).unref() };
  }
  wake() {
    if (this.closed || this.writeBlocked) return;
    if (this.waking) { this.wakeAgain = true; return this.waking; }
    this.waking = Promise.resolve().then(async () => {
      for (const attempt of this.run.attempts.filter(row => row.status === 'cancelled')) this.scheduler.cancelAttempt(this.run.id, attempt.id);
      for (const effect of this.run.effects.filter(row => row.status === 'pending')) {
        if (effect.kind === 'execute') this.schedule(effect.data.attemptId);
        if (effect.kind === 'stop') this.stopAttempt(effect.data.attemptId).catch(error => this.report('stop', error));
      }
      this.scheduler.drain();
      if (this.run.stopRequested) { this.finishStop(); return; }
      for (const [key, waiter] of this.waiters) {
        if (!(waiter.ready ? waiter.ready() : this.pendingEvents().length || !this.hasPendingWork())) continue;
        this.waiters.delete(key); waiter.resolve(true);
      }
      collaborateWithActiveTurns(this);
      await this.reviewResults();
    }).catch(error => this.blockMain(error)).finally(() => {
      this.waking = null;
      if (this.wakeAgain) { this.wakeAgain = false; this.wake(); }
    });
    return this.waking;
  }
  async reviewResults() {
    const run = this.run;
    const mainUnavailable = () => this.closed || this.writeBlocked || this.waiters.size || run.stopRequested
      || run.attempts.some(row => row.kind === 'main' && (NATIVE_UNSETTLED.includes(row.status) || row.status === 'queued'));
    const mainActive = () => ['waiting', 'running'].includes(run.status) || run.status === 'blocked' && !!run.reviewBlock;
    if (mainUnavailable() || !mainActive()) return;
    const ready = () => {
      const reviews = fusionPendingReviews(run);
      const key = fusionReviewKey(run, reviews);
      const blocked = run.reviewBlock?.key === key;
      const pending = blocked ? [] : reviews.filter(row => !row.waitingFor && batchReviewReady(run, row)
        && (!run.projectScoped || run.events.some(event => event.data.attemptId === row.attemptId && ['task_result', 'native_error'].includes(event.type) && !event.deliveredTo)));

      const previousMain = run.attempts.findLast(row => row.kind === 'main');
      if (pending.length && previousMain?.status === 'failed') {
        this.blockMain(new Error(previousMain.error || previousMain.result?.error || '主控原生执行失败，待核对后继续'));
        return null;
      }
      const delivery = run.projectScoped || previousMain?.status !== 'ended' ? [] : fusionDeliveryReady(run).filter(work => !run.attempts.some(attempt =>
        (!attempt.endedAt || attempt.submission !== 'not_submitted')
        && attempt.delivery?.some(row => row.workId === work.workId && row.planId === work.planId)));
      const messages = this.pendingPlanDecisions();
      const priority = event => event.type !== COLLABORATION_MESSAGE ? 2 : collaborationKind(event) === 'info' ? 1 : 0;
      // A batch terminal callback has a single work owner. Leave other events
      // pending for the next wake instead of consuming them under the wrong batch.
      const focus = run.projectScoped && pending[0]?.workId;
      const decisions = run.projectScoped ? messages.filter(row => !focus || row.data.workId === focus)
        .sort((a, b) => priority(a) - priority(b)).slice(0, 24) : messages;
      return { pending: focus ? pending.filter(row => row.workId === focus) : pending, delivery, decisions, key, blocked };
    };
    const actionable = batch => batch && (batch.pending.length || batch.delivery.length || batch.decisions.length);
    const current = ready();
    if (!current) return;
    if (run.reviewBlock && !current.blocked) this.commit(next => {
      delete next.reviewBlock;
      if (next.status === 'blocked') { next.status = 'waiting'; next.blockedReason = ''; }
    });
    if (!actionable(current)) {
      if (current.blocked && run.status !== 'blocked') this.commit(next => {
        next.status = 'blocked'; next.blockedReason = next.reviewBlock.reason;
      });
      return;
    }
    if (!await this.controller.idle() || mainUnavailable() || !mainActive()) return;
    const batch = ready();
    if (!actionable(batch)) return;
    const { pending, delivery, decisions, key } = batch;
    const id = this.commit(next => {
      const attempt = newFusionAttempt(next, null, null, 'main');
      const reviewIds = new Set((run.projectScoped ? pending.slice(0, 24) : pending).map(row => row.attemptId));
      const decisionIds = new Set(decisions.map(event => event.id));
      if (pending.length && !run.projectScoped) fusionReviewBatch(attempt, [...reviewIds]).key = key;
      Object.assign(attempt, { origin: 'events', bindingId: next.main.bindingId,
        ...(next.projectScoped && reviewIds.size && { batchReview: true }),
        eventIds: next.events.filter(row => decisionIds.has(row.id)
          || reviewIds.has(row.data.attemptId) && ['task_result', 'native_error'].includes(row.type)).map(row => row.id),
        ...(delivery.length ? { delivery } : {}),
        ...(decisions.length ? { planDecisionIds: [...decisionIds] } : {}),
        prompt: fusionWakePrompt(run, pending, decisions, delivery) });
      return attempt.id;
    });
    this.schedule(id);
  }
  workIsBlocked(work, task) {
    const plan = work.plans.find(row => row.id === work.planId);
    return !plan?.confirmed || this.run.questions.some(question => !question.answeredAt && question.workId === work.id
      && (!question.taskId || question.taskId === task.id));
  }
  schedule(attemptId, recovering) {
    if (this.jobs.has(attemptId)) return this.jobs.get(attemptId);
    if (this.closed || this.writeBlocked) return;
    const run = this.run;
    const attempt = () => run.attempts.find(row => row.id === attemptId);
    const row = attempt();
    if (!row || !unfinishedFusionAttempt(row)) return;
    recovering ??= row.submission !== 'not_submitted';
    const main = row.kind === 'main';
    const task = () => run.tasks.find(value => value.id === row.taskId);
    if (!main && (!task() || task().executor === 'main')) return;
    const work = () => run.works.find(value => value.id === task().workId);
    const ready = () => {
      if (this.writeBlocked || this.closed) return false;
      if (recovering) return true;
      if (run.stopRequested || attempt().endedAt || attempt().submission !== 'not_submitted') return false;
      if (main) return !run.attempts.some(value => value.id !== attemptId && value.kind === 'main' && !value.endedAt
        && (NATIVE_UNSETTLED.includes(value.status)
          || !row.externalRequestId && value.externalRequestId && value.status === 'queued'));
      const assignment = run.assignments.find(value => value.id === row.assignmentId);
      const workerBusy = assignment?.workerSelection?.serial && run.attempts.some(value => !value.endedAt
        && value.id !== attemptId && NATIVE_UNSETTLED.includes(value.status)
        && run.assignments.find(candidate => candidate.id === value.assignmentId)?.agentId === assignment.agentId);
      return !workerBusy && !this.workIsBlocked(work(), task()) && !['stopping', 'stopped'].includes(work().status)
        && !task().stopRequested && !['cancelled', 'stopping'].includes(task().status)
        && task().dependsOn.every(id => run.tasks.find(value => value.id === id)?.status === 'accepted');
    };
    // A persisted preparing attempt already owns its seat. Continue it under
    // the original attempt and creation IDs even if the app is full.
    const localWorker = !main && !task().isolation && !fusionWorkerProject(work(), task()).host;
    const dispatch = !recovering && localWorker && row.status !== 'preparing'
      ? { id: attemptId, app: row.app, project: main ? run.project.id : work().project.id, order: row.created, owner: run.deviceId }
      : undefined;
    let capacityChecked = false;
    const occupy = () => this.commit(next => {
      const attempt = next.attempts.find(value => value.id === attemptId);
      attempt.status = 'preparing';
      attempt.startedAt = Date.now();
      if (!main) {
        const task = next.tasks.find(value => value.id === row.taskId);
        task.status = 'preparing';
        attempt.inputIds = task.inputs.filter(input => !input.deliveredAt).map(input => input.id);
      }
      const effect = next.effects.find(value => value.kind === 'execute' && value.data.attemptId === attemptId);
      if (effect) { effect.status = 'executing'; effect.startedAt ||= Date.now(); }
    });
    const assertAuthorized = () => {
      if (run.externalAuthority && this.authorizeDispatch?.(run.externalAuthority) !== true)
        throw Error('durable_dispatch_not_authorized');
      if (run.projectScoped) assertScopedFusionProject(run.project);
    };
    const claim = () => {
      if (!recovering && run.projectScoped) assertScopedFusionProject(run.project);
      if (dispatch) {
        if (dispatchRecovery(row.app)) return false;
        const binding = run.bindings.find(value => value.id === attempt().bindingId);
        const admission = coordinateDispatchSeat({ app: row.app, source: 'fusion', id: attemptId,
          device: run.deviceId, binding, pool: 'fusion' }, occupy);
        if (admission.admitted) return true;
        if (admission.reason === 'dispatch_capacity_full') {
          if (!capacityChecked) {
            this.commit(next => {
              const { inUse, limit, sources } = admission.capacity;
              const waiting = next.attempts.find(value => value.id === attemptId);
              waiting.capacityWait = { at: Date.now(), inUse, limit,
                sources: sources.filter(source => source.holderCount).map(({ source, holderCount }) => ({ source, holderCount })) };
              saveFusionTerminalEvent(next, waiting, { type: 'blocked', state: 'dispatch_capacity_full',
                occurrence: 'dispatch_capacity_full', at: waiting.capacityWait.at, deliveries: {} });
            });
            capacityChecked = true;
            publishFusionTaskEvent(run, attempt(), 'blocked', 'dispatch_capacity_full', 'dispatch_capacity_full');
            reconcileDispatchCapacity({ app: row.app, pool: 'fusion' }).catch(error => this.report('capacity', error));
          }
          return false;
        }
        return false;
      }
      if (!recovering) occupy();
      return true;
    };
    const job = this.scheduler.submit({
      runId: run.id, lane: main ? 'main' : 'worker', app: row.app, attemptId,
      priority: main ? Number(Boolean(row.externalRequestId)) : task().priority, dispatch,
      ...(!recovering && !main && { gated: () => workGatePending(work().id) }),
      ready, claim, execute: async () => {
        if (!ready()) {
          if (!main && this.workIsBlocked(work(), task()))
            throw Object.assign(new Error('工作项等待用户确认'), { awaitingUser: true });
          throw Object.assign(new Error('未提交的 Fusion 任务已取消'), { cancelled: true });
        }
        if(!recovering&&run.externalAuthority&&await this.authorizeDispatch?.(run.externalAuthority,'fusion_submit',true)!==true)
          throw Error('durable_dispatch_not_authorized');
        return this.agent.execute(run, attemptId, attempt().prompt, recovering, () => {
          if (this.writeBlocked || this.closed) throw new Error('Fusion 执行已暂停');
          if (!recovering) assertAuthorized();
          if (main) return;
          if (this.workIsBlocked(work(), task())) throw Object.assign(new Error('工作项等待用户确认'), { awaitingUser: true });
          authorizeFusionTask(work(), task(), run.projectScoped === true);
        });
      },
    }).then(result => main ? this.mainEnded(attemptId, result) : this.completed(attemptId, result))
      .catch(error => this.attemptFailed(attemptId, error, main))
      .catch(error => this.report('attempt', error))
      .finally(() => {
        this.jobs.delete(attemptId);
        this.wake();
      });
    this.jobs.set(attemptId, job);
    return job;
  }
  completeAttempt(run, attempt, result) {
    if (attempt.endedAt) return;
    recordAttemptResult(attempt, result, { status: result.completed && !result.error ? 'awaiting_review' : result.stopped ? 'stopped' : 'failed',
      endedAt: result.endedAt || Date.now(), usage: result.usage || null, changes: result.changes || null }, attempt.acceptedAt);
    const task = run.tasks.find(row => row.id === attempt.taskId);
    if (task?.attemptIds.at(-1) === attempt.id) {
      task.status = (result.integrationFailed || !result.completed && result.workerReport
        && !result.stopped && !result.circuitOpen)
        ? 'retryable' : attempt.status;
    }
    const agent = task && run.agents.find(row => row.id === task.workerId);
    if (agent) agent.status = 'idle';
    fusionEvent(run, result.workerReport || !result.error || run.projectScoped && result.stopped ? 'task_result' : 'native_error',
      { workId: attempt.workId, taskId: attempt.taskId, attemptId: attempt.id,
        ...(result.workerReport && { worker_result: result.workerReport }),
        ...(result.resultEvidence && { result_evidence: result.resultEvidence }) }, `result:${attempt.id}`);
    this.settleExecution(run, attempt, 'done');
    saveFusionTerminalEvent(run, attempt);
  }
  async completed(attemptId, result, { wake = true } = {}) {
    const attempt = () => this.run.attempts.find(row => row.id === attemptId);
    const active = attempt();
    if (!this.closed && !active?.endedAt && (active?.nativeTerminal || active?.remoteObservation?.terminal)) {
      await flushFusion(this.run);
      const outcome = await fusionWorkerKernel(this.run, active, 'terminal');
      if (outcome?.abandoned) {
        await this.settleAbandonedWorkers();
        return;
      }
      if (outcome) {
        const report = outcome.result;
        const missing = report.source === 'fallback' && result.completed && !result.error && !result.stopped
          && !active.remoteObservation?.isolated_workspace;
        const success = result.completed && !result.error && !result.stopped && !outcome.user_cancelled
          && !result.integrationFailed && (report.status === 'succeeded' || missing && Boolean(result.text?.trim()));
        const workerReport = workerReportView(report, missing);
        result = { ...result, workerReport, circuitOpen: outcome.circuit_open,
          ...(missing && { resultEvidence: 'worker_report_missing' }),
          completed: success, stopped: outcome.user_cancelled,
          error: success || outcome.user_cancelled ? '' : result.error || (missing ? 'native_output_unavailable' : report.summary || 'worker_failed'),
          text: result.text || (missing ? '' : report.summary) };
      }
    }
    if (!this.closed && !attempt()?.endedAt) {
      this.commit(next => this.completeAttempt(next, next.attempts.find(row => row.id === attemptId), result));
      const event = fusionOutboxEvent(this.run, attempt());
      if (event?.deliveries) publishTaskEvent(event);
    }
    if (wake) this.wake();
  }
  settleExecution(run, attempt, status) {
    const effect = run.effects.find(row => row.kind === 'execute' && row.data.attemptId === attempt.id);
    if (effect && effect.status !== 'cancelled') Object.assign(effect, { status, endedAt: Date.now() });
  }
  attemptFailed(attemptId, error, main = false) {
    if (this.closed) return;
    if (!error.awaitingUser && !error.cancelled) this.report('attempt', error);
    if (this.writeBlocked) return;
    const attempt = this.run.attempts.find(row => row.id === attemptId);
    if (!attempt || attempt.endedAt || attempt.nativeTerminal) return;
    if (error.awaitingUser && attempt.submission === 'not_submitted') {
      this.commit(next => {
        const row = next.attempts.find(value => value.id === attemptId);
        row.status = next.tasks.find(value => value.id === row.taskId).status = 'queued';
        const effect = next.effects.find(value => value.kind === 'execute' && value.data.attemptId === attemptId);
        if (effect) effect.status = 'pending';
        saveFusionTerminalEvent(next, row, { type: 'blocked', state: 'awaiting_user',
          occurrence: 'awaiting_user', at: Date.now(), deliveries: {} });
      });
      publishFusionTaskEvent(this.run, this.run.attempts.find(value => value.id === attemptId), 'blocked', 'awaiting_user', 'awaiting_user');
      return;
    }
    const unknown = !error.cancelled && !error.nativeRejected && attempt.submission !== 'not_submitted';
    const stopUnknown = unknown && attempt.stopRequested;
    const failedEvent = !error.cancelled && !unknown && !error.creationUnknown
      && error.message !== 'native_task_approval_initialization_blocked';
    this.commit(next => {
      const row = next.attempts.find(value => value.id === attemptId);
      Object.assign(row, { status: error.cancelled ? 'cancelled' : unknown ? 'unknown' : 'failed', error: stopUnknown ? 'stop_unknown' : error.message,
        outcomeUnknown: unknown, endedAt: unknown ? null : Date.now() });
      const task = next.tasks.find(value => value.id === row.taskId);
      if (task?.attemptIds.at(-1) === row.id) task.status = row.status;
      const agent = task && next.agents.find(value => value.id === task.workerId);
      if (agent) agent.status = unknown ? 'unknown' : error.creationUnknown ? 'blocked' : 'idle';
      if (!error.cancelled) fusionEvent(next, 'native_error', { workId: row.workId, taskId: row.taskId, attemptId,
        reason: error.message, submission: row.submission }, `error:${attemptId}`);
      this.settleExecution(next, row, error.cancelled ? 'cancelled' : unknown ? 'outcomeUnknown' : 'failed');
      if (failedEvent) saveFusionTerminalEvent(next, row, {
        type: 'failed', state: 'failed', occurrence: 'failed', at: row.endedAt, deliveries: {},
      });
      if (!error.cancelled && !unknown && !error.creationUnknown && error.message === 'native_task_approval_initialization_blocked')
        saveFusionTerminalEvent(next, row, { type: 'blocked', state: 'approval_initialization_blocked',
          occurrence: 'approval_initialization_blocked', at: Date.now(), deliveries: {} });
      if (main && !error.cancelled) {
        delete next.reviewBlock;
        next.status = next.stopRequested ? 'stopping' : 'blocked';
        next.blockedReason = error.message;
      }
    });
    if (!error.cancelled && !unknown && !error.creationUnknown) {
      if (error.message === 'native_task_approval_initialization_blocked')
        publishFusionTaskEvent(this.run, this.run.attempts.find(value => value.id === attemptId), 'blocked', 'approval_initialization_blocked', 'approval_initialization_blocked');
      else {
        const saved = this.run.attempts.find(value => value.id === attemptId);
        const event = fusionOutboxEvent(this.run, saved);
        if (event?.deliveries) publishTaskEvent(event);
      }
    }
    this.wake();
  }
  async mainEnded(attemptId, turn) {
    const run = this.run, attempt = run.attempts.find(row => row.id === attemptId);
    if (!attempt || attempt.endedAt) return;
    for (const waiter of this.waiters.values()) if (waiter.native.threadId === attempt.native?.threadId
        && waiter.native.turnId === attempt.native?.turnId) this.cancelWait(waiter.native);
    const entries = await Promise.all((attempt.workExecutions || []).filter(row => row.baseline).map(async entry => {
      const work = run.works.find(row => row.id === entry.workId);
      return { ...entry, changes: await this.agent.workspaceEvidence(run, work.project, entry.scope) };
    }));
    const belongs = row => row.kind === 'task' && attempt.native?.threadId && row.native?.threadId === attempt.native.threadId
      && row.native?.turnId === attempt.native.turnId && !row.endedAt;
    const selfChanges = new Map(await Promise.all(run.attempts.filter(belongs).map(async self => {
      const task = run.tasks.find(row => row.id === self.taskId), work = run.works.find(row => row.id === self.workId);
      return [self.id, await this.agent.workspaceEvidence(run, work.project, task.scope)];
    })));
    if (this.closed || run.attempts.find(row => row.id === attemptId).endedAt) return;
    this.commit(next => {
      const main = next.attempts.find(row => row.id === attemptId);
      const stopped = turn.stopped && !turn.completed;
      recordAttemptResult(main, { ...turn, text: turn.text || '', completed: !!turn.completed }, {
        status: stopped ? 'stopped' : turn.error || !turn.completed ? 'failed' : 'ended',
        endedAt: turn.endedAt || Date.now(), usage: turn.usage || main.usage }, main.acceptedAt);
      for (const entry of entries) Object.assign(main.workExecutions.find(row => row.workId === entry.workId
        && row.planId === entry.planId && row.confirmed === entry.confirmed), { changes: entry.changes });
      for (const self of next.attempts.filter(belongs))
        this.completeAttempt(next, self, { text: turn.text, completed: turn.completed, error: turn.error, stopped, changes: selfChanges.get(self.id) });
      for (const work of next.works.filter(row => main.native?.turnId && row.candidate?.nativeTurnId === main.native.turnId)) {
        const candidate = work.candidate;
        const arrived = next.events.some(event => {
          const receivedReadError = event.type === 'control_error' && FUSION_READ_ACTIONS.includes(event.data.action) && event.data.details
            && main.native?.threadId && event.data.native?.threadId === main.native.threadId
            && event.data.native?.turnId === candidate.nativeTurnId && event.deliveredTo === candidate.nativeTurnId;
          return !candidate.eventIds.includes(event.id) && (!event.data.workId || event.data.workId === work.id)
            && !receivedReadError && !unconfirmedControlDiagnostic(next, event);
        });
        const unresolved = fusionDeliveryIssue(next, work);
        const stopping = stopped || next.stopRequested || ['stopping', 'stopped'].includes(work.status);
        if (!turn.completed || turn.error || arrived || unresolved || stopping || candidate.planId !== work.planId) {
          if (!turn.supersededBy) work.status = stopping ? work.status === 'stopped' ? 'stopped' : 'stopping' : 'running';
          fusionEvent(next, 'delivery_pending', { workId: work.id, reason: '交付候选后有新事实或本轮没有成功完成，需要重新核对' });
        } else {
          work.deliveries.push({ ...candidate, endedAt: main.endedAt, mainAttemptId: main.id });
          work.status = 'completed';
        }
        work.candidate = null;
      }
      if (next.projectScoped && main.acceptedAt && main.native?.turnId)
        this.recordDelivery(next, main.native, main.eventIds || []);
      const batch = main.reviewBatch;
      if (batch) {
        const pending = fusionPendingReviews(next), ids = new Set(batch.attemptIds);
        const remaining = pending.filter(row => ids.has(row.attemptId));
        batch.remaining = remaining.map(row => row.attemptId); batch.endedAt = main.endedAt;
        batch.outcome = stopped ? 'stopped' : !remaining.length ? 'done' : remaining.every(row => row.waitingFor) ? 'waiting'
          : remaining.length < ids.size || batch.key !== fusionReviewKey(next, pending) ? 'progress' : 'incomplete';
      }
      if (turn.supersededBy) return;
      if (next.projectScoped) for (const id of fusionAttemptWorkIds(next, main)) {
        const work = next.works.find(row => row.id === id);
        const failures = work && reviewedFailure(next, work, main);
        if (failures) recordWorkDelivery(work, main, main.result.text, [], failures);
      }
      if (!next.stopRequested && !stopped && (turn.error || !turn.completed)) {
        delete next.reviewBlock;
        next.status = 'blocked'; next.blockedReason = turn.error || '主控原生轮次被中断或未完成，等待用户继续';
      } else if (!next.projectScoped && !next.stopRequested && main.origin === 'events' && batch?.outcome === 'incomplete') {
        const tasks = [...new Set(batch.remaining.map(id => next.attempts.find(row => row.id === id).taskId))];
        const reason = `主控本轮有 ${batch.remaining.length} 项结果未处置：${tasks.slice(0, 3).join('、')}${tasks.length > 3 ? '…' : ''}。需继续审核。`;
        next.reviewBlock = { attemptId: main.id, key: fusionReviewKey(next, fusionPendingReviews(next)), reason };
        next.status = 'blocked'; next.blockedReason = reason;
      } else if (!next.stopRequested) { next.status = 'waiting'; next.blockedReason = ''; }
    });
    this.finishStop();
    this.wake();
  }
  confirm(planId, decision = 'confirm', feedback = '') {
    if (!['confirm', 'revise', 'reject'].includes(decision)) throw new Error('请选择确认、要求修改或拒绝方案');
    if (decision === 'revise' && !feedback.trim()) throw new Error('请输入希望修改的内容');
    commitFusion(this.run, next => {
      const work = next.works.find(row => row.planId === planId), plan = work && pendingFusionPlan(work);
      if (!plan || next.stopRequested || next.status === 'stopped' || fusionWorkClosed(work))
        throw new Error('待确认方案已改变，请重新读取');
      Object.assign(plan, { decision, feedback, decidedAt: Date.now(), confirmed: decision === 'confirm' });
      if (plan.confirmed) plan.confirmedAt = plan.decidedAt;
      work.status = 'awaiting_user';
      resumeUserWait(next, work);
      fusionEvent(next, decision === 'confirm' ? 'plan_confirmed' : 'plan_feedback', { workId: work.id, planId, decision, text: feedback });
    });
    this.wake();
  }
  input({ workId, taskId, questionId, text, requestId }) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('请输入补充内容');
    commitFusion(this.run, next => {
      if (next.events.some(row => row.id === requestId)) return;
      const question = questionId && next.questions.find(row => row.id === questionId);
      if (question?.answeredAt) throw new Error('这个问题已回答，请重新读取');
      const task = taskId && next.tasks.find(row => row.id === taskId);
      const work = next.works.find(row => row.id === (question?.workId || task?.workId || workId));
      if ((workId || taskId || questionId) && !work) throw new Error('请选择补充所属工作项');
      if (!next.main.bindingId) throw new Error('请先启用主 Agent');
      if (questionId && !question) throw new Error('这个问题已不存在');
      if (question) {
        if (next.stopRequested || next.status === 'stopped' || fusionWorkClosed(work)) throw new Error('这个问题已关闭，请重新读取');
        Object.assign(question, { answer: text, answeredAt: Date.now(), inputId: requestId });
        resumeUserWait(next, work);
      }
      const target = task || next.tasks.find(row => row.id === question?.taskId);
      if (target) target.inputs.push({ id: requestId, text, created: Date.now(), deliveredAt: null });
      fusionEvent(next, 'user_input', { workId: work?.id || '', taskId: task?.id || question?.taskId || '', questionId, text }, requestId);
    });
    this.wake();
  }
  markStopped(next, attempt) {
    const task = next.tasks.find(row => row.id === attempt.taskId);
    attempt.stopRequested = true;
    if (attempt.submission === 'not_submitted') {
      Object.assign(attempt, { status: 'cancelled', endedAt: Date.now() });
      this.settleExecution(next, attempt, 'cancelled');
      if (task?.attemptIds.at(-1) === attempt.id) task.status = 'cancelled';
      const worker = task && next.agents.find(row => row.id === task.workerId);
      if (worker) worker.status = 'idle';
    } else {
      attempt.status = 'stopping';
      if (task?.attemptIds.at(-1) === attempt.id) task.status = 'stopping';
    }
    for (const effect of next.effects.filter(row => row.kind === 'stop' && row.data.attemptId === attempt.id && row.status === 'pending'))
      Object.assign(effect, { status: 'done', endedAt: Date.now() });
  }
  stopAttempt(attemptId, { marked = false } = {}) {
    if (this.stops.has(attemptId)) return this.stops.get(attemptId);
    const job = Promise.resolve().then(async () => {
      let attempt = this.run.attempts.find(row => row.id === attemptId);
      if (!attempt) return;
      if (!marked) this.commit(next => {
        const row = next.attempts.find(value => value.id === attemptId);
        if (!row.endedAt) this.markStopped(next, row);
        else for (const effect of next.effects.filter(value => value.kind === 'stop' && value.data.attemptId === attemptId && value.status === 'pending'))
          Object.assign(effect, { status: 'done', endedAt: Date.now() });
      });
      attempt = this.run.attempts.find(row => row.id === attemptId);
      if (attempt.submission === 'not_submitted') { this.scheduler.cancelAttempt(this.run.id, attemptId); return; }
      if (attempt.endedAt) return;
      if (attempt.kind === 'main' && attempt.origin !== 'events') return this.controller.stop(attempt);
      if (attempt.nativeTerminal) return;
      if (this.run.tasks.find(row => row.id === attempt.taskId)?.executor === 'main') {
        const main = this.run.attempts.find(row => row.kind === 'main' && row.native?.threadId === attempt.native?.threadId
          && row.native?.turnId === attempt.native?.turnId);
        if (!main) throw new Error('主控实际轮次待核对');
        return this.stopAttempt(main.id);
      }
      if (!this.jobs.has(attemptId)) this.schedule(attemptId, true);
      return this.agent.stop(attemptId);
    }).catch(error => {
      this.report('stop', error);
      if (!this.writeBlocked) this.commit(next => {
        const row = next.attempts.find(row => row.id === attemptId);
        if (row.endedAt || row.nativeTerminal) return;
        row.stopError = error.message;
        if (row.kind === 'task' && !error.nativeRejected) {
          Object.assign(row, { status: 'unknown', error: 'stop_unknown', outcomeUnknown: true, stopOutcomeUnknown: true });
          const task = next.tasks.find(value => value.id === row.taskId);
          if (task?.attemptIds.at(-1) === row.id) task.status = 'unknown';
        }
      });
    }).finally(() => { this.stops.delete(attemptId); this.wake(); });
    this.stops.set(attemptId, job);
    return job;
  }
  async stop({ workId = '', taskId = '' } = {}) {
    const run = this.run;
    if (workId && !run.works.some(row => row.id === workId)) throw new Error('没有这个工作项');
    if (taskId && !run.tasks.some(row => row.id === taskId && (!workId || row.workId === workId))) throw new Error('没有这个任务');
    const all = !workId && !taskId;
    const targets = this.commit(next => {
      if (all) { next.stopRequested = true; next.status = 'stopping'; }
      if (workId && !taskId) next.works.find(row => row.id === workId).status = 'stopping';
      next.questions = next.questions.filter(row => row.answeredAt || workId && row.workId !== workId || taskId && row.taskId !== taskId);
      for (const work of next.works.filter(row => all || workId && !taskId && row.id === workId)) {
        if (pendingFusionPlan(work)) work.planId = '';
        if (all && work.status === 'awaiting_user') work.status = 'running';
      }
      for (const task of next.tasks.filter(row => (!workId || row.workId === workId) && (!taskId || row.id === taskId))) task.stopRequested = true;
      if (!all) resumeUserWait(next, next.works.find(row => row.id === (workId || next.tasks.find(task => task.id === taskId)?.workId)));
      const targets = next.attempts.filter(row => unfinishedFusionAttempt(row) && (!workId || fusionAttemptWorkIds(next, row).includes(workId))
        && (!taskId || row.taskId === taskId));
      for (const row of targets) this.markStopped(next, row);
      return targets.map(row => row.id);
    });
    if (all) for (const waiter of this.waiters.values()) this.cancelWait(waiter.native);
    await Promise.all(targets.map(id => this.stopAttempt(id, { marked: true })));
    this.finishStop();
  }
  finishStop() {
    const run = this.run;
    const works = run.works.filter(work => work.status === 'stopping'
      && !run.attempts.some(row => fusionAttemptWorkIds(run, row).includes(work.id) && unfinishedFusionAttempt(row))).map(row => row.id);
    const status = run.stopRequested ? run.attempts.some(unfinishedFusionAttempt) ? 'stopping' : 'stopped' : run.status;
    if (works.length || status !== run.status) this.commit(next => {
      next.status = status;
      for (const work of next.works.filter(row => works.includes(row.id))) work.status = 'stopped';
    });
  }
  async settlePersistedTerminals(matches = () => true) {
    const pending = this.run.attempts.filter(row => !row.endedAt && row.nativeTerminal && !this.jobs.has(row.id) && matches(row));
    if (!pending.length) return;
    for (const attempt of pending) {
      if (attempt.kind === 'main') await this.mainEnded(attempt.id, attempt.nativeTerminal);
      else await this.completed(attempt.id, attempt.nativeTerminal, { wake: false });
    }
    this.finishStop();
    return true;
  }
  async reconcile(workId) {
    const run = this.run;
    const matches = row => !workId || fusionAttemptWorkIds(run, row).includes(workId);
    await this.settleAbandonedWorkers(matches);
    await this.settlePersistedTerminals(matches);
    await this.agent.reconcileRemoteEffects?.(run, matches);
    const unresolved = run.attempts.filter(row => row.status === 'unknown' && row.bindingId
      && row.submission !== 'not_submitted' && !row.endedAt && matches(row));
    // A work-scoped check must never stop unrelated work in the same controller.
    if (!unresolved.length) {
      if (!workId) return this.reconcileStale();
      const work = run.works.find(row => row.id === workId);
      const main = run.attempts.findLast(row => row.kind === 'main' && matches(row));
      if (work && reviewedFailure(run, work, main)) this.commit(next => {
        const current = next.works.find(row => row.id === workId);
        const review = next.attempts.find(row => row.id === main.id);
        const failures = reviewedFailure(next, current, review);
        if (failures) recordWorkDelivery(current, review, review.result.text, [], failures);
      });
      return;
    }
    // Reopen only the original native bindings. Recovery never resubmits an attempt.
    for (const row of unresolved) {
      if (row.kind !== 'main' || row.origin === 'events') this.schedule(row.id, true);
    }
    if (unresolved.some(row => row.kind === 'main' && row.origin !== 'events')) {
      await this.controller.start();
      for (const row of unresolved.filter(row => row.kind === 'main' && row.origin !== 'events'))
        await this.controller.reconcile(row);
    }
  }
  async settleAbandonedWorkers(matches = () => true) {
    for (const attempt of this.run.attempts.filter(row => row.kind === 'task' && row.status === 'unknown' && !row.endedAt && matches(row))) {
      const observed = await fusionWorkerKernel(this.run, attempt, 'read');
      if (!observed?.abandoned) continue;
      this.commit(next => {
        const row = next.attempts.find(value => value.id === attempt.id);
        if (row.endedAt || row.status !== 'unknown') return;
        row.endedAt = Date.now();
        this.settleExecution(next, row, 'cancelled');
        const task = next.tasks.find(value => value.id === row.taskId);
        if (task?.attemptIds.at(-1) === row.id) task.status = 'retryable';
        const worker = next.agents.find(value => value.id === task?.workerId);
        if (worker) worker.status = 'idle';
      });
      if (this.run.attempts.find(row => row.id === attempt.id)?.endedAt) {
        this.agent.active?.get(attempt.id)?.abort.abort(Error('dispatch_abandoned'));
        this.scheduler.cancelAttempt(this.run.id, attempt.id);
      }
    }
  }
  async reconcileStale({ startup = false } = {}) {
    await this.settleAbandonedWorkers();
    const { run } = this;
    const canCheck = () => staleRunCandidate(run) && !this.closed && !this.writeBlocked
      && !this.settingUp && !this.recovering && !this.controller.context && !this.controller.starting
      && !this.jobs.size && !this.stops.size && !this.waiters.size && !this.agent.active?.size;
    if (!canCheck()) return false;
    if (await this.settlePersistedTerminals() || !canCheck()) return false;
    const revision = run.revision, observed = await staleRunReason(run, this.agent);
    if (!observed || revision !== run.revision || !canCheck()) return false;
    const reason = startup && observed === 'reconciled_native_idle' ? 'reconciled_stale_after_restart' : observed;
    this.commit(next => {
      Object.assign(next, { status: 'stopped', stopRequested: true, blockedReason: reason });
      for (const work of next.works.filter(row => !fusionWorkClosed(row) || row.status === 'stopping')) work.status = 'stopped';
      for (const attempt of next.attempts.filter(unfinishedFusionAttempt)) {
        if (attempt.submission === 'not_submitted') this.markStopped(next, attempt);
        else Object.assign(attempt, { status: 'unknown', outcomeUnknown: true, error: attempt.error || reason });
      }
      fusionEvent(next, 'status_reconciled', { reason, evidence: observed });
    });
    return true;
  }
  async resume({ workId, taskId } = {}) {
    if (workId || taskId) {
      const recoverRun = Boolean(workId && !taskId && fusionCanResumeRecoveredWork(this.run));
      this.commit(next => {
        if (next.stopRequested && !recoverRun) throw Error('fusion_stopped');
        const task = taskId && next.tasks.find(row => row.id === taskId && (!workId || row.workId === workId));
        const work = next.works.find(row => row.id === (workId || task?.workId));
        if (!work || taskId && !task) throw Error('fusion_work_not_found');
        if (work.status === 'stopping' || task?.status === 'stopping') throw Error('fusion_busy');
        if (!task && work.status === 'stopped') work.status = 'running';
        for (const row of next.tasks.filter(value => task ? value.id === task.id : value.workId === work.id))
          delete row.stopRequested;
        if (recoverRun) {
          delete next.reviewBlock;
          Object.assign(next, { stopRequested: false, blockedReason: '', status: 'recovering' });
        }
      });
      if (recoverRun) {
        this.writeBlocked = false;
        await this.recover();
      } else this.wake();
      return;
    }
    this.commit(next => {
      delete next.reviewBlock;
      next.stopRequested = false; next.blockedReason = ''; next.status = 'recovering';
      for (const task of next.tasks) delete task.stopRequested;
    });
    this.writeBlocked = false;
    await this.recover();
  }
  remove() { return this.setup(() => this.removeBindings()); }
  async removeBindings() {
    const run = this.run;
    if ([run.main, ...run.agents].some(owner => owner.creations?.some(row => ['creating', 'unknown'].includes(row.status)))
      || run.attempts.some(row => row.status === 'queued' || NATIVE_UNSETTLED.includes(row.status)))
      throw new Error('工作台仍有未结束或结果待核对的执行，请先停止并核对');
    this.commit(next => { next.stopRequested = true; });
    await this.controller.close();
    const targets = new Map();
    for (const binding of run.bindings.filter(row => row.threadId)) {
      const key = JSON.stringify([binding.project.id, nativeConversationKey(binding)]);
      if (!targets.has(key) || binding.role === 'main') targets.set(key, binding);
    }
    const bindings = [...targets.values()].sort((a, b) => Number(a.role === 'main') - Number(b.role === 'main'));
    this.commit(next => {
      next.removal = { total: bindings.length, done: bindings.filter(binding => binding.cleanup?.confirmed).length,
        historyPreserved: bindings.filter(binding => binding.cleanup?.historyPreserved === true).length, error: '' };
    });
    for (const binding of bindings.filter(row => row.cleanup?.confirmed !== true)) {
      if (binding.role === 'main' && run.removal.error) break;
      try {
        const receipt = await withSessionMutation(binding, 'fusion', () => this.agent.cleanupBinding(run, binding));
        this.commit(next => {
          next.removal.done++;
          if (receipt.historyPreserved) next.removal.historyPreserved++;
          for (const row of next.bindings.filter(row => row.project.id === binding.project.id && sameNativeConversation(row, binding)))
            row.cleanup = receipt;
        });
      } catch (error) {
        if (error.fusionStoreError) throw error;
        this.commit(next => {
          next.bindings.find(row => row.id === binding.id).cleanup = { confirmed: false, error: error.message, at: Date.now() };
          if (!next.removal.error) {
            const label = next.agents.find(row => row.bindingId === binding.id)?.label || binding.threadId;
            next.removal.error = `${binding.app} · ${label} · ${error.message}`;
            next.removal.target = { app: binding.app, label };
          }
        });
      }
    }
    if (run.removal.error) throw new Error(run.removal.error);
    this.commit(next => { next.removedAt = Date.now(); next.favorite = false; });
    await this.dispose();
  }
  recover() {
    if (this.closed) return;
    this.recovering ||= this.restore().finally(() => { this.recovering = null; });
    return this.recovering;
  }
  async restore() {
    const run = this.run;
    await this.settleAbandonedWorkers();
    const interrupted = run.effects.filter(row => row.status === 'executing'
      && (row.kind === 'stop' || row.kind !== 'execute' && this.recoveringFromDisk));
    if (interrupted.length) this.commit(next => {
      for (const effect of next.effects.filter(row => interrupted.some(old => old.id === row.id)))
        effect.status = 'outcomeUnknown';
    });
    this.recoveringFromDisk = false;
    await this.settlePersistedTerminals();
    await this.agent.reconcileRemoteEffects?.(run);
    const unfinished = run.attempts.filter(unfinishedFusionAttempt);
    const legacyStops = unfinished.filter(row => row.status === 'stopping' && row.stopRequested === undefined);
    if (legacyStops.length) this.commit(next => {
      for (const row of next.attempts.filter(row => legacyStops.some(old => old.id === row.id))) {
        row.stopRequested = true;
        row.stopOutcomeUnknown = true;
      }
    });
    const unsent = unfinished.filter(row => row.submission === 'not_submitted' && (run.stopRequested
      || row.kind === 'main' && row.origin === 'events' && !row.externalRequestId && !this.jobs.has(row.id)));
    if (unsent.length) this.commit(next => {
      for (const attempt of next.attempts.filter(row => unsent.some(old => old.id === row.id))) this.markStopped(next, attempt);
    });
    this.finishStop();
    if (run.stopRequested && run.status === 'stopped') return;
    // Worker recovery proceeds even if the main native window cannot connect.
    for (const attempt of unfinished) {
      if (attempt.kind !== 'main' || attempt.origin === 'events')
        this.schedule(attempt.id, attempt.submission !== 'not_submitted');
    }
    try { await this.controller.start(); }
    catch (error) { this.blockMain(error); this.wake(); return; }
    if (this.closed) return;
    for (const attempt of run.attempts.filter(row => row.kind === 'main' && row.origin !== 'events' && !row.endedAt
      && NATIVE_UNSETTLED.includes(row.status))) {
      try { await this.controller.reconcile(attempt); }
      catch (error) { this.attemptFailed(attempt.id, error, true); }
    }
    if (run.status === 'recovering' && !run.attempts.some(row => row.kind === 'main' && row.status === 'unknown') && !run.reviewBlock)
      this.commit(next => {
        const works = next.works.filter(work => !fusionWorkClosed(work));
        const refusals = works.map(work => work.status === 'running' && fusionUnsentMainFailure(next, work.id));
        const refusal = !next.attempts.some(unfinishedFusionAttempt) && refusals.length && refusals.every(Boolean)
          ? refusals.at(-1) : null;
        next.status = refusal ? 'blocked'
          : next.attempts.some(row => row.kind === 'main' && row.status === 'running') ? 'running' : 'waiting';
        next.blockedReason = refusal?.error || '';
      });
    this.wake();
  }
  async dispose() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.collaborationRescan?.timer);
    for (const waiter of this.waiters.values()) this.cancelWait(waiter.native);
    this.scheduler.cancel(this.run.id);
    this.agent.dispose();
    try { await this.controller.close(); }
    finally { this.onDispose(); }
  }
}

export class FusionRuntime {
  constructor({ state = fusionState, scheduler = new FusionScheduler(), createRunner = (run, options) => new FusionRunner(run, options) } = {}) {
    this.state = state;
    this.scheduler = scheduler;
    this.createRunner = createRunner;
    this.runners = new Map();
  }
  runner(run) {
    if (!run || run.removedAt || stateOfFusionRun(run) !== this.state) throw new Error('Fusion 工作台不属于此运行时或已移除');
    if (!this.runners.has(run)) this.runners.set(run, this.createRunner(run, {
      scheduler: this.scheduler, adapterRegistry: this.adapterRegistry, authorizeDispatch: this.authorizeDispatch, getAgentPeer: this.getAgentPeer,
      onDispose: () => this.runners.delete(run),
    }));
    return this.runners.get(run);
  }
  initialize({ adapterRegistry, dispatchReady, authorizeDispatch, getAgentPeer } = {}) {
    if (this.initialized) return [];
    this.initialized = true;
    this.adapterRegistry = adapterRegistry;
    this.authorizeDispatch = authorizeDispatch;
    this.getAgentPeer = getAgentPeer;
    this.state.initialize();
    registerDispatchWaiters('fusion', app => this.scheduler.dispatchWaiters(app), 'fusion');
    onDispatchQueueChanged(app => this.scheduler.drain(app));
    // Register both consumers before persisted jobs compete for a released seat.
    const ready = Promise.resolve(dispatchReady);
    this.reconcileTimer = setInterval(() => {
      this.reconciling ??= this.reconcileStaleRuns().finally(() => { this.reconciling = null; });
    }, dispatchObservationInterval());
    this.reconcileTimer.unref();
    return this.state.all().filter(run => run.main.bindingId || staleRunCandidate(run)).map(run => ready.then(async () => {
      const runner = this.runner(run);
      const cancelledCreations = run.agents.flatMap(owner => (owner.creations || []).filter(creation =>
        creation.status === 'creating' && creation.nativeCreationPhase === 'preflight' && !creation.nativeThreadId
        && run.attempts.some(attempt => attempt.id === creation.attemptId && attempt.endedAt
          && attempt.submission === 'not_submitted')).map(creation => creation.id));
      if (cancelledCreations.length) runner.commit(next => {
        for (const owner of next.agents) for (const creation of owner.creations || []) {
          if (cancelledCreations.includes(creation.id))
            Object.assign(creation, { status:'rejected', nativeCreationPhase:'not_dispatched', nativeCreationObservedAt:Date.now() });
        }
      });
      const settled = await runner.settlePersistedTerminals();
      if (run.stopRequested && run.status === 'stopped') return;
      if (!run.main.bindingId || !settled && await runner.reconcileStale({ startup: true })) return;
      runner.recoveringFromDisk = true;
      runner.commit(next => { next.status = next.stopRequested ? 'stopping' : 'recovering'; });
      await runner.recover();
    }).catch(error => {
      const runner = this.runners.get(run);
      if (runner) runner.blockMain(error);
      else this.state.report('recovery', error, run);
    }));
  }
  async reconcileStaleRuns() {
    for (const run of this.state.all().filter(staleRunCandidate)) {
      try { await this.runner(run).reconcileStale(); }
      catch (error) { this.state.report('reconcile', error, run); }
    }
  }
  stopReconciliation() { clearInterval(this.reconcileTimer); }
}

export const fusionRuntime = new FusionRuntime();
export function fusionRunner(run) { return fusionRuntime.runner(run); }
