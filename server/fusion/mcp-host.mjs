import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { localFilePath } from '../../lib/platform.mjs';
import { workspaceRoot, workspaceAllowsSession } from '../agent/task-workspace.mjs';
import { newTaskApprovalMode } from '../agent/new-task-approval.mjs';
import { FUSION_STATUS_WAIT_MS, FusionControlError } from './contract.mjs';
import { fusionProviders } from '../agents/registry-access.mjs';
import { fusionRouteCapabilities } from './provider-contract.mjs';
import { FusionAgent } from './agent.mjs';
import { validateExecution } from './cost.mjs';
import { resolveHubWorkerTargets } from './hub-worker.mjs';
import { isDeepStrictEqual } from 'node:util';
import { resolveFusionPeerGrants } from './hub-worker-tools.mjs';
import { boundedFusionPeerGrants } from './control.mjs';
import { fusionRunner, fusionRuntime } from './runner.mjs';
import { fusionNativeAgentObservations, fusionNativeCollaboration, fusionWorkflowAttention, fusionWorkflowView, fusionUndeliveredMain } from './presenter.mjs';
import { assertFusionReady, localDispatchActivity, savedFusion, fusionProject, fusionState, flushFusion, newFusionRun, fusionAttemptWorkIds, fusionUnsentMainFailure, NATIVE_UNSETTLED } from './state.mjs';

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

// deliver commits before the provider closes its turn. Do not release the
// native seat or claim that unrelated work sharing this turn has finished.
function finishingDelivery(work, attempt) {
  return attempt.kind === 'main' && attempt.status === 'running'
    && ['completed','failed'].includes(work?.status)
    && work.deliveries.at(-1)?.mainAttemptId === attempt.id;
}

function workspaceStatus(run) {
  if (run.status !== 'running' || !run.works.length
    || run.works.some(work => !['completed','failed','stopped'].includes(work.status))) return run.status;
  const active = run.attempts.filter(row => !row.endedAt && (NATIVE_UNSETTLED.includes(row.status) || row.status === 'queued'));
  return active.length && active.every(row => run.works.some(work => finishingDelivery(work, row)))
    ? 'waiting' : run.status;
}

function summary(run) {
  const binding = run.bindings.find(row => row.id === run.main.bindingId);
  const provider = fusionProviders.get(run.main.app);
  return { run_id: run.id, project_path: run.project.root, status: workspaceStatus(run), updated: run.updated,
    main: { app: run.main.app, model: run.main.model, effort: run.main.effort, thread_id: binding?.threadId,
      ...(provider && { capabilities: fusionRouteCapabilities(provider) }) },
    ...(run.blockedReason && { blocked_reason: run.blockedReason }) };
}

function workObservation(run, workId, selected, needsInput = false, checked = false) {
  if (!workId) return {};
  const work = run.works.find(row => row.id === workId);
  const current = run.attempts.filter(row => row.kind === 'main' && !row.endedAt
    && (NATIVE_UNSETTLED.includes(row.status) || row.status === 'queued') && fusionAttemptWorkIds(run, row).includes(workId));
  const finishing = current.filter(row => finishingDelivery(work, row));
  const nextRead = { name: 'ra_read', arguments: { action: 'fusion_status',
    params: { run_id: run.id, work_id: workId, wait_ms: FUSION_STATUS_WAIT_MS } } };
  const reconcile = { name: 'ra_control', arguments: { action: 'fusion_update',
    params: { run_id: run.id, op: 'reconcile', work_id: workId,
      client_request_id: `fusion-reconcile:${workId}:${run.revision}` } } };
  const refusal = work?.status === 'running' && fusionUnsentMainFailure(run, workId);
  const authorizationRecovery = refusal?.error === 'durable_dispatch_not_authorized' && !run.stopRequested && !current.length;
  let nextCall;
  const unknown = run.attempts.some(row => !row.endedAt && row.status === 'unknown'
    && fusionAttemptWorkIds(run, row).includes(workId));
  if (unknown || selected?.failure_report_ready) nextCall = checked ? undefined : reconcile;
  else if (!needsInput && selected?.main_result?.truncated)
    nextCall = { name: 'ra_read', arguments: { action: 'fusion_status', params: { work_id: workId, detail: true } } };
  else if (!needsInput && selected?.status === 'running' && selected.phase !== 'blocked') nextCall = nextRead;
  return {
    ...(selected && { status: selected.status, run_status: workspaceStatus(run), work_id: workId,
      work_status: selected.status, work_phase: selected.phase }),
    ...(selected?.phase === 'delivery_missing' && { recovery: selected.failure_report_ready ? {
      reason: 'worker_failure_reported', action: 'reconcile', work_id: workId,
      hint: 'Reconcile the existing negative result. No worker or controller will be resubmitted.',
    } : {
      reason: 'main_ended_without_delivery', action: 'fusion_submit', work_id: workId,
      hint: 'Review works[0].main_result and any artifacts. If a formal delivery is needed, continue this work_id with a new prompt asking the controller to verify and deliver. Waiting or reconciling cannot create a delivery.',
    } }),
    ...(finishing.length && { native_finishing: finishing.map(row => row.id) }),
    main_activity: current.filter(row => !finishing.includes(row)).map(row => ({
      attempt_id: row.id, status: row.status, submission: row.submission,
      origin: row.externalRequestId ? 'submitted' : row.origin === 'events' ? 'event' : row.origin,
      work_id: workId,
      ...(row.native?.turnId && { native_turn_id: row.native.turnId }),
    })),
    ...(nextCall && { next_call: nextCall }),
    ...(refusal && { work_blocked_reason: refusal.error }),
    ...(authorizationRecovery && { recovery: {
      reason: refusal.error, attempt_id: refusal.id, submission: refusal.submission,
      action: 'fusion_submit', work_id: workId, requires_new_authorized_request: true,
      hint: 'The original turn was not sent. Restore Hub control authorization for this Work. With explicit approval, continue the same work_id with a new request and your continuation instructions.',
    } }),
  };
}

function waitForWork(run, id, duration, signal) {
  const ready = () => {
    const work = run.works.find(row => row.id === id);
    if (!work || ['completed', 'failed', 'stopping', 'stopped', 'awaiting_user'].includes(work.status)
      || ['blocked', 'stopping', 'stopped'].includes(run.status)
      || run.attempts.some(row => !row.endedAt && row.status === 'unknown'
        && fusionAttemptWorkIds(run, row).includes(id))) return true;
    const view = fusionWorkflowAttention(run, id);
    return view.nativeInteractions.length > 0 || view.attention.length > 0 || Boolean(fusionUndeliveredMain(run, work));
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

function listWorkbenches(rows, capacity) {
  // Counts come from the host Core. Only expose identifiers from this caller's filtered runs.
  const byRun = rows.map(run => ({ run, seats: localDispatchActivity(run)
    .filter(row => row.pool === 'fusion' && row.occupies !== false) }));
  const page = byRun.sort((a, b) => Number(!!b.seats.length) - Number(!!a.seats.length)
    || b.run.updated - a.run.updated).slice(0, 20);
  const listed = new Map();
  const runs = page.map(({ run, seats }) => {
    const workers = seats.map(row => {
      if (!listed.has(row.app)) listed.set(row.app, new Set());
      listed.get(row.app).add(row.threadId || row.id);
      return { app: row.app, state: row.status, attempt_id: row.attemptId || row.id,
        work_id: run.tasks.find(task => task.id === row.taskId)?.workId };
    });
    return { ...summary(run), ...(workers.length && { occupied_workers: workers }) };
  });
  const pools = capacity.flatMap(({ app, fusion_workers: pool }) => {
    const visible = listed.get(app)?.size || 0;
    if (!pool || !pool.in_use && !visible) return [];
    return [{ app, host_in_use: pool.in_use, listed_in_use: visible, host_limit: pool.limit,
      ...(pool.in_use !== visible && { hint: 'The pool is shared by all callers on this host. Only authorized matching workbenches are listed. Do not infer a stale seat from this list.' }) }];
  });
  return { runs, ...(rows.length > page.length && { runs_total: rows.length }),
    ...(pools.length && { worker_pools: pools }) };
}

export async function readFusion(device, args, signal, controllerClient, dispatchSlots) {
  const { run_id, work_id, project_path, detail, wait_ms } = args;
  if (wait_ms && !work_id) throw Error('fusion_target_required');
  if (!run_id && !work_id) {
    const project = project_path && localProject(project_path);
    const agent = new FusionAgent({ adapterRegistry: fusionRuntime.adapterRegistry });
    const [resources, capacity] = await Promise.all([agent.softwareCapabilities(), dispatchSlots?.() ?? []]);
    const runs = ownedRuns(device,controllerClient).filter(run => !project || run.project.id === project.id);
    return { ...listWorkbenches(runs, capacity), controllers: resources.filter(row => row.controller && row.connected).map(row => row.app),
      workers: resources.filter(row => row.worker && row.connected).map(row => row.app), apps: resources };
  }
  const run = run_id ? ownedRun(device,run_id,controllerClient) : ownedRuns(device,controllerClient).find(row => row.works.some(work => work.id === work_id));
  if (!run) throw Error('fusion_work_not_found');
  if (project_path && localProject(project_path).id !== run.project.id) throw Error('fusion_target_conflict');
  if (wait_ms) await waitForWork(run, work_id, wait_ms, signal);
  if (signal?.aborted) throw Error('request_cancelled');
  const { nativeInteractions, attention, ...view } = fusionWorkflowView(run, { workId: work_id, detail });
  const selected = work_id && view.works[0];
  if (work_id && !selected) throw Error('fusion_work_not_found');
  const nativeCollaboration = fusionNativeCollaboration(run);
  const snapshot = { ...summary(run), revision: run.revision, ...view,
    ...workObservation(run, work_id, selected, attention.length || nativeInteractions.length) };
  // A condition wait already consumed the caller's wait budget. Use the live transcript there.
  const nativeAgents = await fusionNativeAgentObservations(run, new Set(view.works.map(work => work.id)), { cachedOnly: Boolean(wait_ms) });
  if (signal?.aborted) throw Error('request_cancelled');
  return { ...snapshot,
    attention: fusionInteractionCalls(run.id, attention, nativeInteractions),
    ...(nativeAgents.length && { native_agents: nativeAgents }),
    ...(nativeCollaboration && { native_collaboration: nativeCollaboration }),
    ...(detail && { native_interactions: nativeInteractions }),
  };
}

export async function selectFusionController(args, reusable, providers, discover, validate) {
  if (args.app !== undefined) {
    if (!providers.get(args.app)?.controller)
      throw new FusionControlError('fusion_controller_unsupported', 'app', { app: args.app });
    return args.app;
  }
  const bound = reusable.filter(row => row.main.bindingId);
  const discovered = (await discover()).filter(row => row.controller);
  const connected = new Set(discovered.filter(row => row.connected).map(row => row.app));
  const existing = bound.find(row => row.main.app === args.preferred_app && connected.has(row.main.app))
    ?? bound.find(row => connected.has(row.main.app));
  if (existing) return existing.main.app;
  // Use the project as the stable tie-breaker between equivalent ready hosts.
  const order = app => createHash('sha256').update(JSON.stringify([args.project_path, app])).digest('hex');
  const rank = app => {
    if (app === args.preferred_app) return -1;
    const index = reusable.findIndex(row => row.main.app === app);
    return index < 0 ? reusable.length : index;
  };
  const ready = discovered.filter(row => row.connected).sort((left, right) =>
    rank(left.app) - rank(right.app) || order(left.app).localeCompare(order(right.app)));
  const unavailable = discovered.filter(row => !row.connected).map(row => ({ app: row.app, reason: row.reason || 'offline' }));
  for (const { app } of ready) {
    try {
      await validate(app);
      return app;
    } catch (error) {
      unavailable.push({ app, reason: error.message });
    }
  }
  throw new FusionControlError('fusion_controller_unavailable', 'app',
    { controllers: unavailable, ...(args.model && { model: args.model }), ...(args.effort && { effort: args.effort }) });
}

function controllerExecution(spec, snapshot, providers = fusionProviders) {
  const provider = providers.get(spec.app);
  const models = spec.model ? snapshot.models.filter(row => row.model === spec.model)
    : snapshot.models.toSorted((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  const implicit = provider.nativeDefaultSettings && (spec.explicitSettings
    ?? { model: Boolean(spec.model), effort: Boolean(spec.effort) });
  const useNativeDefault = implicit && !implicit.model && !implicit.effort;
  const candidates = useNativeDefault ? [undefined] : models;
  let mismatch;
  for (const model of candidates) {
    const first = model?.efforts[0];
    const effort = spec.effort || (!provider.nativeDefaultSettings && (model?.defaultEffort || first?.id || first)) || '';
    try {
      return validateExecution({ capabilities: [snapshot] }, {
        app: spec.app, model: model?.model || '', effort, ...(implicit && { explicitSettings: implicit }),
      }, providers, 'controller');
    } catch (error) { mismatch = error; }
  }
  throw mismatch ?? Error(spec.model ? 'fusion_controller_model_unavailable' : 'fusion_controller_model_catalog_unavailable');
}

async function prepare(run, runner, signal, selection) {
  if (!run.main.bindingId) await runner.setup(async () => {
    if (run.workerTargetsRequested && !run.workerTargets) {
      const workerTargets = await resolveHubWorkerTargets(run.workerTargetsRequested, runner.agent.hubCommands(run), signal);
      runner.commit(next => { next.workerTargets = workerTargets; });
    }
    await runner.agent.prepareProject(run, selection?.windowId);
    const snapshot = selection?.snapshot ?? await runner.agent.capabilities(run, run.main.app);
    const execution = selection?.execution ?? controllerExecution(run.main, snapshot, runner.agent.providers);
    runner.commit(next => {
      next.capabilities.unshift(snapshot);
      Object.assign(next.main, execution);
    });
    await runner.agent.prepareMain(run);
  });
  await runner.start();
  await runner.ensureMain();
}

function boundModelReadback(run, kind = 'model') {
  const binding = run.bindings.find(row => row.id === run.main.bindingId);
  if (!binding?.threadId) return;
  return { name: 'ra_read', arguments: { action: 'read_session', params: { app: run.main.app, window_id: binding.windowId,
    thread_id: binding.threadId, project_path: run.project.root, view: 'settings', kind } } };
}

function fusionReceiptFailure(error, run) {
  const details = error instanceof FusionControlError && error.feedback;
  const validation = details && { field: details.field, expected: details.expected };
  if (run || validation) error.fusionReceipt = {
    ...(run && { run_id: run.id, next_call: { name: 'ra_read', arguments: {
      action: 'fusion_status', params: { run_id: run.id },
    } } }),
    ...(validation && { validation }),
  };
  if (run && error.fusionModelReadback) {
    const next = boundModelReadback(run, error.fusionModelReadback);
    if (next) error.fusionReceipt.next_call = next;
  }
  return error;
}

export async function submitFusion(device, args, options) {
  const { operation_id: id, run_id, work_id, project_path, prompt } = args;
  if (!run_id && !work_id && !project_path) throw Error('fusion_target_required');
  if (args.batch !== undefined && (work_id || !Array.isArray(args.batch.tasks) || !args.batch.tasks.length || args.batch.tasks.length > 24
      || args.batch.tasks.some(task => !task || typeof task.goal !== 'string'
        || task.worker !== undefined || task.cost !== undefined)))
    throw Error('fusion_invalid_update');
  if ((run_id || work_id) && args.session_policy === 'new') throw Error('fusion_target_conflict');
  const authority = options.fusionAuthority?.();
  if (!authority) throw Error('durable_dispatch_not_authorized');
  if (args.peer_computers !== undefined && (work_id || authority.authorization_ref === 'paired-hub-peer'))
    throw Error('fusion_invalid_peer_grant');
  let peerGrants;
  if (args.peer_computers !== undefined) {
    try { peerGrants = resolveFusionPeerGrants(args.peer_computers, fusionRuntime.getAgentPeer?.(), device); }
    catch (error) {
      if (!error.peerGrantDenial) throw error;
      const denial = fusionReceiptFailure(new FusionControlError(error.message, 'peer_computers', error.peerGrantDenial));
      denial.fusionReceipt.next_call = { name: 'ra_read', arguments: { action: 'list_nodes', params: { detail: true } } };
      throw denial;
    }
  }
  for (const [index, spec] of (args.batch?.tasks ?? []).entries()) {
    if (spec.peerGrants === undefined) continue;
    try { boundedFusionPeerGrants({ id: work_id, peerGrants }, spec.peerGrants); }
    catch (cause) {
      const code = cause.message === 'fusion_peer_not_authorized' ? cause.message : 'fusion_invalid_peer_grant';
      throw fusionReceiptFailure(new FusionControlError(code, `batch.tasks[${index}].peerGrants`,
        cause.feedback?.expected ?? { instructions: 'Provide an object keyed by the authorized computer ID.' }));
    }
  }
  const sameCaller = value => value?.principal_id === authority.principal_id
    && value.authorization_ref === authority.authorization_ref && value.workspace_scope === authority.workspace_scope;
  const project = project_path && localProject(project_path);
  let run = run_id ? ownedRun(device, run_id) : work_id
    ? ownedRuns(device).find(row => row.works.some(work => work.id === work_id)) : null;
  if (work_id && !run) throw Error('fusion_work_not_found');
  if (run && !sameCaller(run.externalAuthority)) throw Error('fusion_not_found');
  if (run && project && run.project.id !== project.id) throw Error('fusion_target_conflict');
  const targetMatches = row => args.worker_targets === undefined
    || isDeepStrictEqual(row.workerTargetsRequested, args.worker_targets);
  if (run && !targetMatches(run)) throw Error('fusion_target_conflict');
  let app, selection;
  if (!run) {
    const rows = ownedRuns(device).filter(row => sameCaller(row.externalAuthority));
    run = rows.find(row => row.createRequestId === id);
    if (!run) {
      const reusable = args.session_policy === 'new' ? [] : rows.filter(row => row.project.id === project.id
        && (args.app === undefined || row.main.app === args.app)
        && (args.model === undefined || row.main.model === args.model) && (args.effort === undefined || row.main.effort === args.effort)
        && (args.approval_mode === undefined || row.main.approvalMode === args.approval_mode)
        && targetMatches(row) && !row.stopRequested && fusionProviders.get(row.main.app)?.controller)
        .sort((a, b) => b.updated - a.updated);
      const agent = new FusionAgent({ adapterRegistry: fusionRuntime.adapterRegistry });
      app = await selectFusionController(args, reusable, fusionProviders, () => agent.softwareCapabilities(), async candidate => {
        const pending = reusable.find(row => row.main.app === candidate)?.main;
        const provider = agent.providers.forProject(candidate, project, 'main', pending?.windowId);
        await provider.prepareProject?.(project);
        const snapshot = await agent.capabilities({ project }, candidate);
        const execution = controllerExecution(pending ?? { app: candidate, model: args.model, effort: args.effort }, snapshot, agent.providers);
        selection = { snapshot, execution, windowId: provider.windowId };
      });
      const matching = reusable.filter(row => row.main.app === app);
      run = matching.find(row => row.main.bindingId) ?? matching[0];
    }
  }
  if (!run) {
    const approvalMode = newTaskApprovalMode(args.approval_mode);
    run = fusionState.create({ ...newFusionRun(device.id, project, { app, model: args.model || '', effort: args.effort || '', approvalMode,
      explicitSettings: { model: Boolean(args.model), effort: Boolean(args.effort) } }),
      projectScoped: true, externalAuthority: authority, createRequestId: id,
      ...(args.worker_targets !== undefined && { workerTargetsRequested: args.worker_targets }) });
    await flushFusion(run);
  } else {
    const field = ['app', 'model', 'effort', 'approval_mode'].find(key => args[key] !== undefined
      && run.main[key === 'approval_mode' ? 'approvalMode' : key] !== args[key]);
    if (field) {
      const error = new FusionControlError('fusion_target_conflict', field, {
        configured: run.main[field === 'approval_mode' ? 'approvalMode' : field], requested: args[field],
        instructions: 'The existing Fusion controller keeps its configured tuple. For a different model, inspect native settings and explicitly create a new run if authorized.',
      });
      if (['model', 'effort'].includes(field)) error.fusionModelReadback = field;
      throw fusionReceiptFailure(error, run);
    }
  }
  if (run.stopRequested) throw Error('fusion_stopped');
  const runner = fusionRunner(run);
  let submitted;
  try {
    if (runner.settingUp) await runner.settingUp;
    if (run.main.bindingId && run.main.model && run.main.explicitSettings?.model !== false) {
      const catalog = await runner.agent.capabilities(run, run.main.app).catch(() => null);
      if (catalog?.available && catalog.models?.length && !catalog.models.some(row => row.model === run.main.model)) {
        const error = new FusionControlError('fusion_controller_model_unavailable', 'model', {
          configured: run.main.model, available: catalog.models.slice(0, 16).map(row => row.model),
          instructions: 'Inspect the native choices and explicitly create a new Fusion run for a different model if authorized.',
        });
        error.code = error.message;
        error.fusionModelReadback = 'model';
        throw error;
      }
    }
    await prepare(run, runner, options.signal, selection);
    if (!options.authorized()) throw Error('device_pairing_revoked');
    submitted = await runner.submitGoal({ workId: work_id, title: args.title, prompt, requestId: id, batch: args.batch, peerGrants,
      ...(args.worker_targets !== undefined && { workerTargets: run.workerTargets }) });
  } catch (error) {
    if (!options.authorized()) throw Error('device_pairing_revoked');
    if (error instanceof FusionControlError && !error.code) error.code = 'fusion_invalid_update';
    throw fusionReceiptFailure(error, run);
  }
  const { main_activity } = workObservation(run, submitted.work_id);
  const work = run.works.find(row => row.id === submitted.work_id);
  return { ...submitted, run_status: workspaceStatus(run), ...(work && { work_status: work.status }),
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
  if (op !== 'answer' && args.text !== undefined)
    throw fusionReceiptFailure(new FusionControlError('fusion_invalid_update', 'text',
      { op, instructions: 'Omit text. Use run_id and optionally work_id or task_id for stop/resume.' }), run);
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
    : replies || attemptId || args.text || args.decision || !['stop', 'resume', 'reconcile'].includes(op))
    throw Error('fusion_invalid_update');
  if (workId && !run.works.some(work => work.id === workId)) throw Error('fusion_work_not_found');
  if (op === 'reconcile' && taskId)
    throw fusionReceiptFailure(new FusionControlError('fusion_invalid_update', 'task_id',
      { instructions: 'Reconcile the original run_id or work_id. Omit task_id.' }), run);
  if (op === 'stop') await runner.stop({ workId, taskId });
  if (op === 'resume') await runner.resume({ workId, taskId });
  if (op === 'reconcile') await runner.reconcile(workId);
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
  const view = workId && fusionWorkflowView(run, { workId });
  const selected = view?.works[0];
  const unknown = run.attempts.filter(row => row.status === 'unknown' && !row.endedAt
    && (!workId || fusionAttemptWorkIds(run, row).includes(workId)));
  return { run_id: run.id, status: workspaceStatus(run),
    ...workObservation(run, workId, selected, view?.attention.length || view?.nativeInteractions.length, op === 'reconcile'),
    ...((selected?.main_result || selected?.delivery) && { works: [selected] }),
    ...(unknown.length && { unresolved: 'fusion_native_unknown' }),
    ...(unknown.some(row => row.error === 'stop_unknown') && { error: 'stop_unknown' }) };
}
