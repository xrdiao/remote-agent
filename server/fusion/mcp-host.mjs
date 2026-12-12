import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { localFilePath } from '../../lib/platform.mjs';
import { workspaceRoot, workspaceAllowsSession } from '../agent/task-workspace.mjs';
import { newTaskApprovalMode } from '../agent/new-task-approval.mjs';
import { FUSION_STATUS_WAIT_MS } from './contract.mjs';
import { FusionAgent } from './agent.mjs';
import { validateExecution } from './cost.mjs';
import { resolveHubWorkerTargets } from './hub-worker.mjs';
import { isDeepStrictEqual } from 'node:util';
import { resolveFusionPeerGrants } from './peer-tools.mjs';
import { fusionCanResumeRecoveredWork, fusionRunner, fusionRuntime } from './runner.mjs';
import { fusionWorkflowAttention, fusionWorkflowView } from './presenter.mjs';
import { assertFusionReady, savedFusion, fusionProject, fusionState, flushFusion, newFusionRun, fusionAttemptWorkIds, NATIVE_UNSETTLED } from './state.mjs';

function localProject(value) {
  const root = workspaceRoot();
  const real = fs.realpathSync(path.resolve(root, localFilePath(value)));
  if (!fs.statSync(real).isDirectory() || !workspaceAllowsSession({ workspace: real }))
    throw Error('workspace_not_authorized');
  return fusionProject(real);
}

function ownedRuns(device, controllerClient) {
  assertFusionReady();
  return savedFusion(device.id).runs.filter(run => !run.removedAt && run.projectScoped
    && workspaceAllowsSession({ workspace: run.project.root })
    && (!controllerClient || run.externalAuthority?.principal_id===controllerClient));
}

function ownedRun(device, id, controllerClient) {
  const run = ownedRuns(device,controllerClient).find(row => row.id === id);
  if (!run) throw Error('fusion_not_found');
  return run;
}

function summary(run) {
  const binding = run.bindings.find(row => row.id === run.main.bindingId);
  return { run_id: run.id, project_path: run.project.root, status: run.status, updated: run.updated,
    main: { app: run.main.app, model: run.main.model, effort: run.main.effort, thread_id: binding?.threadId },
    ...(run.blockedReason && { blocked_reason: run.blockedReason }) };
}

function workObservation(run, workId) {
  if (!workId) return {};
  const work = run.works.find(row => row.id === workId);
  const current = run.attempts.filter(row => row.kind === 'main' && !row.endedAt
    && (NATIVE_UNSETTLED.includes(row.status) || row.status === 'queued') && fusionAttemptWorkIds(run, row).includes(workId));
  const nextRead = { name: 'ra_read', arguments: { action: 'fusion_status',
    params: { run_id: run.id, work_id: workId, wait_ms: FUSION_STATUS_WAIT_MS } } };
  const update = (op, scoped) => ({ name: 'ra_control', arguments: { action: 'fusion_update',
    params: { run_id: run.id, op, ...(scoped && { work_id: workId }),
      client_request_id: `fusion-${op}:${scoped ? workId : run.id}:${run.revision}` } } });
  let nextCall;
  if (current.some(row => row.status === 'unknown')) nextCall = update('reconcile', false);
  else if (work?.status === 'stopped') nextCall = update('resume', !run.stopRequested || fusionCanResumeRecoveredWork(run));
  else if (work && ['running', 'stopping'].includes(work.status)
    && (current.length || work.status === 'stopping')) nextCall = nextRead;
  return {
    main_activity: current.map(row => ({
      attempt_id: row.id, status: row.status, submission: row.submission,
      origin: row.externalRequestId ? 'submitted' : row.origin === 'events' ? 'event' : row.origin,
      work_id: workId,
      ...(row.native?.turnId && { native_turn_id: row.native.turnId }),
    })),
    ...(nextCall && { next_call: nextCall }),
  };
}

function waitForWork(run, id, duration, signal) {
  const ready = () => {
    const work = run.works.find(row => row.id === id);
    if (!work || ['completed', 'stopping', 'stopped', 'awaiting_user'].includes(work.status)
      || ['blocked', 'stopping', 'stopped'].includes(run.status)
      || run.attempts.some(row => !row.endedAt && row.status === 'unknown'
        && fusionAttemptWorkIds(run, row).includes(id))) return true;
    const view = fusionWorkflowAttention(run, id);
    return view.nativeInteractions.length > 0 || view.attention.length > 0;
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

function questionLabels(prompts) {
  return prompts?.map(({ question, text, label, options, multiple, custom }) => ({
    question: question || text || label,
    ...(options && { options: options.map(value => value.label || value.text || value) }),
    ...(multiple !== undefined && { multiple }), ...(custom !== undefined && { custom }),
  }));
}

export function fusionInteractionCalls(runId, attention, nativeInteractions, responses) {
  const response = (identity, fields, requiredFields = [], workId) => {
    const key = createHash('sha256').update(JSON.stringify([runId, identity, fields])).digest('hex').slice(0, 32);
    responses?.set(key, { fields, requiredFields });
    return { name: 'ra_control', arguments: { action: 'fusion_update', params: {
      run_id: runId, op: 'answer', client_request_id: 'fusion-answer-' + key, response_id: key, ...(workId && { work_id: workId }),
    } }, ...(requiredFields.length ? { required_fields: requiredFields } : {}) };
  };
  const rows = attention.map(row => {
    if (row.kind === 'question') return { ...row, next_call: response(row.questionId, { question_id: row.questionId }, ['text'], row.workId) };
    if (row.kind === 'plan') return { ...row, choices: ['confirm', 'revise', 'reject'].map(decision => ({
      decision, next_call: response([row.planId, decision], { plan_id: row.planId, decision }, decision === 'revise' ? ['text'] : [], row.workId),
    })) };
    return row;
  });
  for (const item of nativeInteractions) {
    const choose = (identity, native_action, required) => response([item.attemptId, identity],
      { attempt_id: item.attemptId, native_action: { ...native_action, bindingId: item.bindingId } }, required, item.workId);
    const prefix = { kind: 'native_interaction', app: item.app,
      ...(item.workId && { workId: item.workId }), ...(item.taskId && { taskId: item.taskId }) };
    for (const request of item.requests) {
      const choices = request.buttons.flatMap((button, index) => {
        if (button.disabled) return [];
        const n = button.n ?? index;
        const fields = button.role === 'submit' && request.fields?.length ? request.fields.map((field, i) => ({ n: field.n ?? i, value: '' })) : [];
        return [{ label: button.label, next_call: choose([request.id, request.text, button.label],
          { kind: 'codexRequest', id: request.id, n, fields }, fields.length ? ['answers'] : []) }];
      });
      const questions = request.fields?.map(({ label, title, text }, index) => ({
        question: label || title || text || 'Field ' + (index + 1),
      }));
      rows.push({ ...prefix, text: request.text, choices, ...(questions?.length && { questions }) });
    }
    for (const entry of item.items) rows.push({ ...prefix, text: entry.title || '原生审批', choices: entry.buttons.map(button => ({
      label: button.label, next_call: choose([entry.btnItem, button.n], { kind: 'button', item: entry.btnItem, ...button }),
    })) });
    for (const form of item.openCodeQuestions || []) {
      const id = form.requestID;
      rows.push({ ...prefix, text: '原生问题', questions: questionLabels(form.questions || form.fields), choices: [
        { label: 'submit', next_call: choose([id, 'submit'], { kind: 'opencodeQuestion', id, answers: [], reject: false }, ['answers']) },
        { label: 'decline', next_call: choose([id, 'decline'], { kind: 'opencodeQuestion', id, answers: [], reject: true }) },
      ] });
    }
    const question = item.questions;
    if (question?.list?.length) {
      const questionKey = JSON.stringify(question), listId = question.id || 'list:' +
        JSON.stringify([question.textKey || '', question.pager?.cur ?? 0, question.list.map(field => field.text)]);
      const option = (part, qi, oi, label, required = []) => ({
        label, ...(['option', 'text'].includes(part) && { question: question.list[qi].text }),
        next_call: choose(listId, { kind: 'question', id: listId, questionKey, part, qi, oi }, required),
      });
      rows.push({ ...prefix, text: '原生问题', choices: [
        ...question.list.flatMap((field, qi) => [
          ...(field.options || []).map((value, oi) => option('option', qi, oi, value.label || value.text || value)),
          ...(field.allowCustom || field.textEntry ? [option('text', qi, 0, 'text', ['text'])] : []),
        ]),
        ...(question.canSkip ? [option('skip', 0, 0, 'skip')] : []),
        ...((question.hasSubmit ?? !question.devin) && question.canSubmit ? [option('submit', 0, 0, 'submit')] : []),
        ...(question.pager?.cur > 0 ? [option('prev', 0, 0, 'prev')] : []),
        ...(question.pager?.cur + 1 < question.pager?.total ? [option('next', 0, 0, 'next')] : []),
      ] });
    }
    if (item.remoteWaiting?.kind === 'permission') {
      const { id, permission, patterns, requestedPath } = item.remoteWaiting;
      rows.push({ ...prefix, text: permission,
        ...(Array.isArray(patterns) ? { paths: patterns } : requestedPath ? { paths: [requestedPath] } : {}), choices: ['once', 'reject'].map(reply => ({
        label: reply, next_call: choose([id, reply], { kind: 'remotePermission', id, reply }),
      })) });
    }
    if (item.remoteWaiting?.kind === 'question') {
      const { id } = item.remoteWaiting;
      rows.push({ ...prefix, text: '原生问题', questions: questionLabels(item.remoteWaiting.questions),
        next_call: choose([id, item.remoteWaiting.questions], { kind: 'remoteQuestion', id }, ['answers']) });
    }
  }
  return rows;
}

export function resolveFusionResponse(runId, args, attention, nativeInteractions) {
  const responses = new Map();
  fusionInteractionCalls(runId, attention, nativeInteractions, responses);
  const response = responses.get(args.response_id);
  if (!response) throw Error('fusion_response_expired');
  const { fields, requiredFields } = response;
  const { text, answers } = args;
  if (requiredFields.includes('text') ? !text?.trim() : text !== undefined) throw Error('fusion_invalid_update');
  if (requiredFields.includes('answers') ? !Array.isArray(answers) || !answers.length : answers !== undefined)
    throw Error('fusion_invalid_update');
  const nativeAction = fields.native_action;
  if (!nativeAction) return { ...fields, text };
  if (nativeAction.kind === 'codexRequest' && nativeAction.fields.length) {
    if (answers.length !== nativeAction.fields.length || answers.some(row => !Array.isArray(row)
        || row.length !== 1 || typeof row[0] !== 'string')) throw Error('fusion_invalid_update');
    return { ...fields, native_action: { ...nativeAction,
      fields: nativeAction.fields.map((field, index) => ({ ...field, value: answers[index][0] })) } };
  }
  if (answers?.some(row => !Array.isArray(row) || row.some(value => typeof value !== 'string')))
    throw Error('fusion_invalid_update');
  return { ...fields, native_action: { ...nativeAction, ...(text !== undefined && { text }), ...(answers && { answers }) } };
}

export async function readFusion(device, args, signal, controllerClient) {
  const { run_id, work_id, project_path, detail, wait_ms } = args;
  if (wait_ms && !work_id) throw Error('fusion_target_required');
  if (!run_id && !work_id) {
    const project = project_path && localProject(project_path);
    const runs = ownedRuns(device,controllerClient).filter(run => !project || run.project.id === project.id)
      .sort((a, b) => b.updated - a.updated).slice(0, 20).map(summary);
    const agent = new FusionAgent({ adapterRegistry: fusionRuntime.adapterRegistry });
    const resources = await agent.softwareCapabilities();
    return { runs, controllers: resources.filter(row => row.controller && row.connected).map(row => row.app),
      workers: resources.filter(row => row.worker && row.connected).map(row => row.app) };
  }
  const run = run_id ? ownedRun(device,run_id,controllerClient) : ownedRuns(device,controllerClient).find(row => row.works.some(work => work.id === work_id));
  if (!run) throw Error('fusion_work_not_found');
  if (project_path && localProject(project_path).id !== run.project.id) throw Error('fusion_target_conflict');
  if (wait_ms) await waitForWork(run, work_id, wait_ms, signal);
  if (signal?.aborted) throw Error('request_cancelled');
  const { nativeInteractions, attention, ...view } = fusionWorkflowView(run, { workId: work_id, detail });
  const selected = work_id && view.works[0];
  if (work_id && !selected) throw Error('fusion_work_not_found');
  return { ...summary(run), revision: run.revision, ...view, ...workObservation(run, work_id),
    ...(selected && { run_status: run.status, work_id: selected.id, work_status: selected.status, work_phase: selected.phase }),
    attention: fusionInteractionCalls(run.id, attention, nativeInteractions),
    ...(detail && { native_interactions: nativeInteractions }),
  };
}

async function prepare(run, runner, signal) {
  if (!run.main.bindingId) await runner.setup(async () => {
    if (run.workerTargetsRequested && !run.workerTargets) {
      const workerTargets = await resolveHubWorkerTargets(run.workerTargetsRequested, runner.agent.hubCommands(run), signal);
      runner.commit(next => { next.workerTargets = workerTargets; });
    }
    await runner.agent.prepareProject(run);
    const provider = runner.agent.providers.forProject(run.main.app, run.project, 'main', run.main.windowId);
    const snapshot = await runner.agent.capabilities(run, run.main.app);
    const selected = snapshot.models.find(row => row.model === run.main.model)
      ?? (!run.main.model && (snapshot.models.find(row => row.isDefault) || snapshot.models[0]));
    if (!selected && (!provider.nativeDefaultSettings || run.main.model || run.main.effort))
      throw Error('fusion_controller_unavailable');
    const first = selected?.efforts[0];
    const effort = run.main.effort || (!provider.nativeDefaultSettings && (selected?.defaultEffort || first?.id || first)) || '';
    runner.commit(next => {
      next.capabilities.unshift(snapshot);
      const execution = validateExecution(next, { app: next.main.app, model: selected?.model || '', effort,
        ...(provider.nativeDefaultSettings && { explicitSettings: next.main.explicitSettings
          ?? { model: Boolean(next.main.model), effort: Boolean(next.main.effort) } }) });
      Object.assign(next.main, execution);
    });
    await runner.agent.prepareMain(run);
  });
  await runner.start();
  await runner.ensureMain();
}

export async function submitFusion(device, args, options) {
  const { operation_id: id, run_id, work_id, project_path, prompt } = args;
  if (!run_id && !work_id && !project_path) throw Error('fusion_target_required');
  if (args.batch !== undefined && (work_id || !Array.isArray(args.batch.tasks) || !args.batch.tasks.length || args.batch.tasks.length > 24
      || args.batch.tasks.some(task => !task || typeof task.goal !== 'string'
        || task.worker !== undefined || task.cost !== undefined || task.execution?.app && !task.target && task.execution.app !== (args.app ?? 'codex'))))
    throw Error('fusion_invalid_update');
  if ((run_id || work_id) && args.session_policy === 'new') throw Error('fusion_target_conflict');
  const authority = options.fusionAuthority?.();
  if (!authority) throw Error('durable_dispatch_not_authorized');
  if (args.peer_computers !== undefined && (work_id || authority.authorization_ref === 'paired-hub-peer'))
    throw Error('fusion_invalid_peer_grant');
  const peerGrants = args.peer_computers === undefined ? undefined
    : resolveFusionPeerGrants(args.peer_computers, fusionRuntime.getAgentPeer?.(), device);
  const sameCaller = value => value?.principal_id === authority.principal_id
    && value.authorization_ref === authority.authorization_ref && value.workspace_scope === authority.workspace_scope;
  const project = project_path && localProject(project_path);
  let run = run_id ? ownedRun(device, run_id) : work_id
    ? ownedRuns(device).find(row => row.works.some(work => work.id === work_id)) : null;
  if (work_id && !run) throw Error('fusion_work_not_found');
  if (run && !sameCaller(run.externalAuthority)) throw Error('fusion_not_found');
  if (run && project && run.project.id !== project.id) throw Error('fusion_target_conflict');
  const app = args.app ?? 'codex';
  const targetMatches = row => args.worker_targets === undefined
    || isDeepStrictEqual(row.workerTargetsRequested, args.worker_targets);
  if (run && !targetMatches(run)) throw Error('fusion_target_conflict');
  if (!run) {
    const rows = ownedRuns(device).filter(row => sameCaller(row.externalAuthority));
    run = rows.find(row => row.createRequestId === id)
      ?? (args.session_policy !== 'new' && rows.filter(row => row.project.id === project.id && row.main.app === app
        && (!args.model || row.main.model === args.model) && (!args.effort || row.main.effort === args.effort)
        && (!args.approval_mode || row.main.approvalMode === args.approval_mode) && targetMatches(row) && !row.stopRequested)
        .sort((a, b) => b.updated - a.updated)[0]);
  }
  if (!run) {
    const approvalMode = newTaskApprovalMode(args.approval_mode);
    run = fusionState.create({ ...newFusionRun(device.id, project, { app, model: args.model || '', effort: args.effort || '', approvalMode,
      explicitSettings: { model: Boolean(args.model), effort: Boolean(args.effort) } }),
      projectScoped: true, externalAuthority: authority, createRequestId: id,
      ...(args.worker_targets !== undefined && { workerTargetsRequested: args.worker_targets }) });
    await flushFusion(run);
  } else if (['app', 'model', 'effort'].some(key => args[key] !== undefined && run.main[key] !== args[key])
    || args.approval_mode && run.main.approvalMode !== args.approval_mode) throw Error('fusion_target_conflict');
  if (run.stopRequested) throw Error('fusion_stopped');
  const runner = fusionRunner(run);
  if (runner.settingUp) await runner.settingUp;
  await prepare(run, runner, options.signal);
  if (!options.authorized()) throw Error('device_pairing_revoked');
  const submitted = await runner.submitGoal({ workId: work_id, title: args.title, prompt, requestId: id, batch: args.batch, peerGrants,
    ...(args.worker_targets !== undefined && { workerTargets: run.workerTargets }) });
  const { main_activity } = workObservation(run, submitted.work_id);
  const work = run.works.find(row => row.id === submitted.work_id);
  return { ...submitted, run_status: run.status, ...(work && { work_status: work.status }),
    ...(submitted.attempt_id && { attempt_status: submitted.status }), main_activity, next_call: { name: 'ra_read',
    arguments: { action: 'fusion_status', params: { work_id: submitted.work_id, wait_ms: FUSION_STATUS_WAIT_MS } } } };
}

export async function updateFusion(device, args, options) {
  const run = ownedRun(device,args.run_id,options?.pairedAuthority?options.controllerClient:undefined);
  if (run.works.some(work => work.peerGrants) && options?.controllerClient !== run.externalAuthority?.principal_id)
    throw Error('fusion_not_found');
  const runner = fusionRunner(run);
  const op = args.op ?? args.action;
  if (!op || args.op && args.action && args.op !== args.action) throw Error('fusion_invalid_update');
  if (args.response_id !== undefined) {
    if (op !== 'answer' || ['question_id', 'plan_id', 'attempt_id', 'native_action', 'decision'].some(key => args[key] !== undefined))
      throw Error('fusion_invalid_update');
    const { attention, nativeInteractions } = fusionWorkflowAttention(run, args.work_id);
    args = { ...args, ...resolveFusionResponse(run.id, args, attention, nativeInteractions) };
  } else if (args.answers !== undefined) throw Error('fusion_invalid_update');
  const { work_id: workId, task_id: taskId, question_id: questionId, plan_id: planId,
    attempt_id: attemptId, native_action: nativeAction, operation_id: requestId } = args;
  const replies = [questionId, planId, nativeAction].filter(Boolean).length;
  if (op === 'answer' ? replies !== 1 || !!attemptId !== !!nativeAction
    : replies || attemptId || args.text || args.decision || !['stop', 'resume'].includes(op) && (workId || taskId))
    throw Error('fusion_invalid_update');
  if (op === 'stop') await runner.stop({ workId, taskId });
  if (op === 'resume') await runner.resume({ workId, taskId });
  if (op === 'reconcile') await runner.reconcile();
  if (op === 'answer') {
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
  return { run_id: run.id, status: run.status, ...workObservation(run, workId),
    ...(run.attempts.some(row => row.status === 'unknown' && !row.endedAt) && { unresolved: 'fusion_native_unknown' }) };
}
