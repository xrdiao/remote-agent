import fs from 'node:fs';
import path from 'node:path';
import { localFilePath } from '../../lib/platform.mjs';
import { workspaceRoot, workspaceAllowsSession } from '../agent/task-workspace.mjs';
import { newTaskApprovalMode } from '../agent/new-task-approval.mjs';
import { FusionAgent } from './agent.mjs';
import { validateExecution } from './cost.mjs';
import { fusionRunner, fusionRuntime } from './runner.mjs';
import { fusionRunView } from './presenter.mjs';
import { assertFusionReady, savedFusion, fusionProject, fusionState, flushFusion, newFusionRun } from './state.mjs';

function localProject(value) {
  const root = workspaceRoot();
  const real = fs.realpathSync(path.resolve(root, localFilePath(value)));
  if (!fs.statSync(real).isDirectory() || !workspaceAllowsSession({ workspace: real }))
    throw Error('workspace_not_authorized');
  return fusionProject(real);
}

function ownedRuns(device) {
  assertFusionReady();
  return savedFusion(device.id).runs.filter(run => !run.removedAt && run.projectScoped
    && workspaceAllowsSession({ workspace: run.project.root }));
}

function ownedRun(device, id) {
  const run = ownedRuns(device).find(row => row.id === id);
  if (!run) throw Error('fusion_not_found');
  return run;
}

function summary(run) {
  const binding = run.bindings.find(row => row.id === run.main.bindingId);
  return { run_id: run.id, project_path: run.project.root, status: run.status, updated: run.updated,
    main: { app: run.main.app, model: run.main.model, effort: run.main.effort, thread_id: binding?.threadId },
    ...(run.blockedReason && { blocked_reason: run.blockedReason }) };
}

function waitForWork(run, id, duration, signal) {
  const ready = () => {
    const work = run.works.find(row => row.id === id);
    if (!work || ['completed', 'stopping', 'stopped', 'awaiting_user'].includes(work.status)
      || ['blocked', 'stopping', 'stopped'].includes(run.status)
      || run.attempts.some(row => !row.endedAt && row.status === 'unknown')) return true;
    const view = fusionRunView(run, { kind: 'tasks' });
    return view.nativeInteractions.length > 0 || view.overview.attention.length > 0;
  };
  if (ready() || signal?.aborted) return;
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const unsubscribe = fusionState.subscribe(changed => { if (changed === run && ready()) done(); });
    const timer = setTimeout(done, duration);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export async function readFusion(device, args, signal) {
  const { run_id, work_id, project_path, detail, wait_ms } = args;
  if (wait_ms && !work_id) throw Error('fusion_target_required');
  if (!run_id) {
    if (work_id) throw Error('fusion_target_required');
    const project = project_path && localProject(project_path);
    const runs = ownedRuns(device).filter(run => !project || run.project.id === project.id)
      .sort((a, b) => b.updated - a.updated).slice(0, 20).map(summary);
    const agent = new FusionAgent({ adapterRegistry: fusionRuntime.adapterRegistry });
    const resources = await agent.softwareCapabilities();
    return { runs, controllers: resources.filter(row => row.controller && row.connected).map(row => row.app),
      workers: resources.filter(row => row.worker && row.connected).map(row => row.app) };
  }
  const run = ownedRun(device, run_id);
  if (project_path && localProject(project_path).id !== run.project.id) throw Error('fusion_target_conflict');
  if (wait_ms) await waitForWork(run, work_id, wait_ms, signal);
  if (signal?.aborted) throw Error('request_cancelled');
  const works = work_id ? run.works.filter(work => work.id === work_id) : run.works.slice(-12);
  if (work_id && !works.length) throw Error('fusion_work_not_found');
  const workIds = new Set(works.map(work => work.id));
  const attemptView = ({ id, status, submission, sessionRoute, bindingId, native, acceptedAt, endedAt, durationMs, result, error, capacityWait }) => ({
    id, status, submission, session_route: sessionRoute, binding_id: bindingId, native, accepted_at: acceptedAt,
    ended_at: endedAt, duration_ms: durationMs, result, error, capacity_wait: capacityWait,
  });
  const tasks = run.tasks.filter(task => workIds.has(task.workId)).map(task => ({
    id: task.id, work_id: task.workId, worker_id: task.workerId, goal: task.goal, status: task.status,
    attempt_id: task.attemptIds.at(-1),
    ...(detail && { attempts: run.attempts.filter(row => row.taskId === task.id).map(attemptView), reviews: task.reviews }),
  }));
  const view = fusionRunView(run, { kind: 'tasks' });
  return { ...summary(run), revision: run.revision,
    works: works.map(work => ({ id: work.id, title: work.title, status: work.status,
      ...(work.deliveries.length > 0 && { delivery: detail ? work.deliveries.at(-1) :
        { summary: work.deliveries.at(-1).summary, main_attempt_id: work.deliveries.at(-1).mainAttemptId } }),
    })),
    tasks: detail ? tasks : tasks.slice(-20),
    attention: [...view.overview.attention, ...view.nativeInteractions.map(({ app, taskId, attemptId }) =>
      ({ kind: 'native_interaction', app, taskId, attemptId }))],
    ...(detail && { native_interactions: view.nativeInteractions, questions: view.questions,
      approval_initialization: run.bindings.find(row => row.id === run.main.bindingId)?.approval_initialization,
      main_attempts: run.attempts.filter(row => row.kind === 'main').slice(-20).map(attemptView),
      control_calls: run.commands.map(row => ({ action: row.action, at: row.appliedAt })),
      control_errors: run.events.filter(row => row.type === 'control_error').map(row => row.data.reason) }),
  };
}

async function prepare(run, runner) {
  if (!run.main.bindingId) await runner.setup(async () => {
    await runner.agent.prepareProject(run);
    const snapshot = await runner.agent.capabilities(run, run.main.app);
    const selected = snapshot.models.find(row => row.model === run.main.model)
      ?? (!run.main.model && (snapshot.models.find(row => row.isDefault) || snapshot.models[0]));
    if (!selected) throw Error('fusion_controller_unavailable');
    const first = selected.efforts[0];
    const effort = run.main.effort || selected.defaultEffort || first?.id || first || '';
    runner.commit(next => {
      next.capabilities.unshift(snapshot);
      const execution = validateExecution(next, { app: next.main.app, model: selected.model, effort });
      Object.assign(next.main, execution);
    });
    await runner.agent.prepareMain(run);
  });
  await runner.start();
  await runner.ensureMain();
}

export async function submitFusion(device, args, options) {
  const { operation_id: id, run_id, work_id, project_path, prompt } = args;
  if (!run_id && (!project_path || work_id)) throw Error('fusion_target_required');
  if (run_id && args.session_policy === 'new') throw Error('fusion_target_conflict');
  const authority = options.fusionAuthority?.();
  if (!authority) throw Error('durable_dispatch_not_authorized');
  const sameCaller = value => value?.principal_id === authority.principal_id
    && value.authorization_ref === authority.authorization_ref && value.workspace_scope === authority.workspace_scope;
  const project = project_path && localProject(project_path);
  let run = run_id && ownedRun(device, run_id);
  if (run && !sameCaller(run.externalAuthority)) throw Error('fusion_not_found');
  if (run && project && run.project.id !== project.id) throw Error('fusion_target_conflict');
  const app = args.app ?? 'codex';
  if (!run) {
    const rows = ownedRuns(device).filter(row => sameCaller(row.externalAuthority));
    run = rows.find(row => row.createRequestId === id)
      ?? (args.session_policy !== 'new' && rows.filter(row => row.project.id === project.id && row.main.app === app
        && (!args.model || row.main.model === args.model) && (!args.effort || row.main.effort === args.effort)
        && (!args.approval_mode || row.main.approvalMode === args.approval_mode) && !row.stopRequested)
        .sort((a, b) => b.updated - a.updated)[0]);
  }
  if (!run) {
    const approvalMode = newTaskApprovalMode(args.approval_mode);
    run = fusionState.create({ ...newFusionRun(device.id, project, { app, model: args.model || '', effort: args.effort || '', approvalMode }),
      projectScoped: true, externalAuthority: authority, createRequestId: id });
    await flushFusion(run);
  } else if (['app', 'model', 'effort'].some(key => args[key] !== undefined && run.main[key] !== args[key])
    || args.approval_mode && run.main.approvalMode !== args.approval_mode) throw Error('fusion_target_conflict');
  if (run.stopRequested) throw Error('fusion_stopped');
  const runner = fusionRunner(run);
  if (runner.settingUp) await runner.settingUp;
  await prepare(run, runner);
  if (!options.authorized()) throw Error('device_pairing_revoked');
  return runner.submitGoal({ workId: work_id, title: args.title, prompt, requestId: id });
}

export async function updateFusion(device, args) {
  const run = ownedRun(device, args.run_id);
  const runner = fusionRunner(run);
  const { action, work_id: workId, task_id: taskId, question_id: questionId, plan_id: planId,
    attempt_id: attemptId, native_action: nativeAction, operation_id: requestId } = args;
  const replies = [questionId, planId, nativeAction].filter(Boolean).length;
  if (action === 'answer' ? replies !== 1 || !!attemptId !== !!nativeAction
    : replies || attemptId || args.text || args.decision || !['stop', 'resume'].includes(action) && (workId || taskId))
    throw Error('fusion_invalid_update');
  if (action === 'stop') await runner.stop({ workId, taskId });
  if (action === 'resume') await runner.resume({ workId, taskId });
  if (action === 'reconcile') await runner.reconcile();
  if (action === 'answer') {
    if (questionId && !args.text || planId && !args.decision) throw Error('fusion_invalid_update');
    if (questionId) {
      const question = run.questions.find(row => row.id === questionId);
      if (!question || workId && question.workId !== workId || taskId && question.taskId !== taskId)
        throw Error('fusion_invalid_update');
      runner.input({ workId, taskId, questionId, text: args.text, requestId });
    }
    if (planId) runner.confirm(planId, args.decision, args.text);
    if (nativeAction) {
      try { await runner.agent.nativeAction(run, attemptId, nativeAction, requestId); }
      catch (error) {
        const effect = run.effects.findLast(row => row.kind === 'native-input' && row.data.attemptId === attemptId
          && row.data.requestId === requestId);
        if (error.outcomeUnknown || ['executing', 'outcomeUnknown'].includes(effect?.status))
          throw Object.assign(Error('fusion_native_unknown', { cause: error }), { outcomeUnknown: true });
        throw error;
      }
    }
  }
  await flushFusion(run);
  return { run_id: run.id, status: run.status,
    ...(run.attempts.some(row => row.status === 'unknown') && { unresolved: 'fusion_native_unknown' }) };
}
