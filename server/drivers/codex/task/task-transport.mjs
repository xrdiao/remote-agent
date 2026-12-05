import { agentDefinitions, taskCatalogAgentIds as NAMES } from '../../../agents/definitions.mjs';
import { executeAgentControl, assertSendMode, readAgentSetting, setAgentSetting } from '../../../agent/control.mjs';
import { automaticSessionReason, rememberRoutingSettings, reusableSessionReason, routingEffort } from '../../../agent/task-routing.mjs';
import { nativeDefaultApproval } from '../../../agent/new-task-approval.mjs';
import { fusionProject } from '../../../fusion/state.mjs';
import { leaseWindow } from '../../../window-use.mjs';
import { PAGE_SRC } from '../../../page/build.mjs';
import { workspaceAllowsSession } from '../../../integrations/ra-mcp/workspace.mjs';
import { desktopTaskTransport as transport, desktopTaskWindowGone } from '../../shared/desktop-task-runtime.mjs';
import { isNativeWindowChange, retryNativeWindowRead } from '../../shared/desktop-task-context.mjs';
import { normalizeLegacyProgress } from './task-progress-wire.mjs';
import { codexBackendSubmission } from './task-native.mjs';
export { normalizeLegacyProgress } from './task-progress-wire.mjs';
import { canInspectInterruptedRouting, codexLegacySubmitBoundary } from './task-ledger.mjs';

const { resolveDeps, deviceIdOf, requireScope, selectArgs, selectSession, withNativeControl,
  manageNativeSession, sameProject, fail, codexRouteReadback } = transport;
const CODEX_BACKEND = 'backend', CODEX_CREATION_TRANSPORT = 'codex:app-server';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{4,160}$/;
const str = value => value == null ? '' : String(value);
const canCreateCodexSession = async env =>
  typeof env.createCodexSession === 'function' && (await env.codexCreationReady?.()) === true;

function ackResult(emitted, requestId, sel, backendTask) {
  const base = { app: sel.app, window_id: sel.windowId, thread_id: sel.threadId, request_id: requestId };
  const ack = emitted.findLast(item => item.t === 'sent' && !item.pending && (item.messageId || item.queueId));
  if (ack) {
    const queued = !!ack.queueId || ack.queued === true;
    const submission = backendTask && !queued && ack.thread === sel.threadId
      ? codexBackendSubmission(backendTask.row, requestId, str(ack.messageId), ack.turnId, backendTask.prompt) : null;
    return { ...base, state: 'ACKNOWLEDGED', native_message_id: str(ack.messageId), queued, native_queue_id: str(ack.queueId),
      ...(submission ? { native_submission: submission } : {}) };
  }
  if (emitted.some(item => item.t === 'sendFailed' || item.t === 'send_failed'))
    return { ...base, state: 'UNKNOWN', reason: 'native_send_failed' };
  if (emitted.some(item => item.t === 'sent' && item.pending))
    return { ...base, state: 'UNKNOWN', reason: 'native_receipt_pending' };
  return { ...base, state: 'UNKNOWN', reason: 'native_receipt_unconfirmed' };
}

function runIsRunning(run) {
  return !!run && ['running', 'in_progress', 'busy'].includes(str(run.status));
}

function verifiableWaitingRequest(info) {
  const candidate = info?.waitingRequest;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const kind = str(candidate.kind), id = str(candidate.id);
  if (!['permission', 'question'].includes(kind) || !REQUEST_ID.test(id)) return null;
  const bounded = { kind, id };
  if (kind === 'permission') {
    if (candidate.permission !== undefined) bounded.permission = str(candidate.permission).slice(0, 60);
    if (candidate.scope !== undefined) bounded.scope = str(candidate.scope).slice(0, 2000);
    if (Array.isArray(candidate.patterns))
      bounded.patterns = candidate.patterns.slice(0, 20).map(value => str(value).slice(0, 1024));
    if (typeof candidate.permissionKey === 'string' && candidate.permissionKey.length <= 64000) {
      bounded.action = candidate.action;
      bounded.command = candidate.command;
      bounded.options = candidate.options;
      bounded.native = candidate.native;
      bounded.permissionKey = candidate.permissionKey;
      if (candidate.grantScope === 'turn') bounded.grantScope = 'turn';
    }
  } else if (Array.isArray(candidate.questions)) {
    bounded.questions = candidate.questions.slice(0, 20).map(question => ({
      question: str(question?.question).slice(0, 2000),
      ...(typeof question?.header === 'string' ? { header: question.header.slice(0, 500) } : {}),
      ...(Array.isArray(question?.options)
        ? { options: question.options.slice(0, 20).map(option => str(option).slice(0, 500)) } : {}),
      ...(Array.isArray(question?.optionDescriptions) ? { optionDescriptions: question.optionDescriptions.slice(0, 20).map(value => str(value).slice(0, 2000)) } : {}),
      ...(typeof question?.allowMultiple === 'boolean' ? { allowMultiple: question.allowMultiple } : {}),
      ...(typeof question?.allowCustom === 'boolean' ? { allowCustom: question.allowCustom } : {}),
      ...(question?.isSecret === true ? { isSecret: true } : {}),
    }));
  }
  if (candidate.native && typeof candidate.questionKey === 'string') {
    bounded.native = candidate.native;
    bounded.questionKey = candidate.questionKey;
  }
  return bounded;
}

export async function createNativeTaskSession(device, task, auth, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device);
  requireScope(auth, ['ra:control']);
  if (!await env.validDevice(id)) fail('device_pairing_revoked');
  const reviewer = auth?.allowSession || env.allowSession;
  const beforeCreate = () => {
    auth.authorizeDispatch?.();
    auth.beforeCreate?.();
  };
  if (!agentDefinitions[task.app]?.task?.exactWindowActions || !task.project) fail('invalid_task');
  const row = { app: task.app, windowId: CODEX_BACKEND, workspace: task.project };
  if (reviewer && !reviewer(row)) fail('session_not_allowed');
  if (!await canCreateCodexSession(env)) fail('native_creation_adapter_unavailable');
  if (!await env.validDevice(id)) fail('device_pairing_revoked');
  auth.authorizeDispatch?.();
  await env.preflightCodexCreate?.(task);
  const receipt = thread => typeof thread?.id === 'string' && thread.id
    ? { window_id: CODEX_BACKEND, thread_id: thread.id, transport: CODEX_CREATION_TRANSPORT } : null;
  let created;
  try {
    const thread = await env.createCodexSession(task.project, 'RA MCP Task ' + task.task_id.slice(0, 8),
      started => {
        created = receipt(started);
        if (created) auth.onCreated?.(created);
      }, beforeCreate, async late => {
        const proof = receipt(late);
        if (proof) await auth.onLateCreated?.(proof);
      });
    const result = receipt(thread);
    if (!result || !await (env.projectMatches || sameProject)(thread.cwd, task.project))
      fail('native_session_directory_mismatch');
    return result;
  } catch (error) {
    throw Object.assign(error, { outcomeUnknown: true, ...(created?.thread_id ? { created_session: created } : {}) });
  }

}

export async function sendNativeMessage(device, args, auth, deps) {
  selectArgs(args, true);
  const when = args.when || 'idle';
  assertSendMode(args.app, when);
  return withNativeControl(device, args, auth, { allowBusy: ['now', 'queue'].includes(when), resumeCodex: true },
    async ({ view, row, verdict, env, events, requestId, sel, native, setSetting }) => {
      let actual, readFailed = false;
      const diagnostic = auth.routeDiagnostic;
      if (auth.deferredQueue || args.routing_settings) {
        try { actual = await env.routingSettings(row, native, !!diagnostic); }
        catch { readFailed = true; }
        if (actual) rememberRoutingSettings(row, actual);
      }
      if (auth.deferredQueue) {
        const state = actual?.authoritativeStatus ? actual : row;
        if (state.busy || state.waiting || state.queuePredecessor)
          throw Object.assign(Error('session_busy_or_waiting'), { outcomeUnknown: false });
      }
      if (args.routing_settings) {
        const target = { app: row.app, project: fusionProject(args.project_path), ...args.routing_settings, when };
        const reason = automaticSessionReason(target, row, actual);
        diagnostic?.step('submit_recheck', reason, row.threadId, codexRouteReadback(row, target, actual, readFailed));
        if (!reusableSessionReason(reason)) throw Object.assign(Error(reason), { outcomeUnknown: false, routingReason: reason });
        // Only these providers expose a speed setting independent of the model tuple.
        if (args.fast) {
          await setAgentSetting(view, 'fast', args.fast, events, requestId);
        }
      } else {
        for (const kind of ['model', 'effort', 'fast']) {
          const value = args[kind];
          if (value) await setSetting(kind, value,
            args.confirmed_target && kind === 'effort' ? value => routingEffort(row.app, value) : undefined);
        }
        if (args.created_session && typeof env.routingSettings === 'function') {
          const actual = await Promise.resolve(env.routingSettings(row, native)).catch(() => null);
          if (actual) rememberRoutingSettings(row, actual);
          if (args.confirmed_target && (args.confirmed_target.model && args.confirmed_target.model !== actual?.model
              || args.confirmed_target.effort !== undefined
                && routingEffort(row.app, args.confirmed_target.effort) !== routingEffort(row.app, actual?.effort)))
            fail('native_settings_receipt_unconfirmed');
        }
      }
      const dispatch = async () => {
        let approval;
        if (args.created_session) {
          await view.controlAuthorization();
          auth.beforeAction?.();
          const requestedApproval = args.new_task_approval_mode;
          approval = verdict.backend
            ? await env.initializeCodexApproval(row, requestedApproval)
            : nativeDefaultApproval(row.threadId, requestedApproval);
          auth.onApprovalInitialization?.(approval);
          if (approval.state === 'blocked') fail('native_task_approval_initialization_blocked');
        }
        try {
          if (!verdict.backend) {
            view.mcpCodexSend = true;
            view.onCodexReceipt = auth.onCodexReceipt;
          }
          if (verdict.backend && auth.beforeBackendSubmit) {
            view.mcpCodexBackendSubmit = auth.beforeBackendSubmit;
            view.mcpCodexBackendReceipt = auth.onBackendReceipt;
          }
          if (!verdict.backend) auth.beforeSubmit?.({ requestId, threadId:sel.threadId, method:'send' });
          await executeAgentControl(view, { action: 'send', text: args.message, when, requestId });
          if (typeof env.waitForAck === 'function') await env.waitForAck(events, requestId);
        } catch (error) { throw Object.assign(error, { outcomeUnknown: error.outcomeUnknown ?? true }); }
        const backendTask = (args.task_dispatch === true || args.capture_native_submission === true) && verdict.backend
          ? { row, prompt: args.message } : null;
        let outcome = ackResult(events.filter(event => str(event.requestId) === requestId), requestId, sel, backendTask);
        if ((args.task_dispatch === true || args.capture_native_submission === true) && !verdict.backend && outcome.state === 'ACKNOWLEDGED' && !outcome.queued) {
          try {
            if (typeof env.readSubmission !== 'function') fail('native_submission_receipt_unavailable');
            outcome.native_submission = await env.readSubmission(row, outcome.native_message_id, args.message);
            if (!outcome.native_submission) fail('native_submission_receipt_unverifiable');
          } catch (error) {
            outcome = { ...outcome, state: 'UNKNOWN', reason: error.code || error.message || 'native_submission_receipt_unverifiable' };
          }
        }
        if (when === 'now' && outcome.queued) outcome = { ...outcome, state: 'UNKNOWN', reason: 'native_immediate_send_unconfirmed_still_queued' };
        return approval ? { ...outcome, approval_initialization: approval } : outcome;
      };
      return args.created_session && verdict.backend ? env.withNewCodexWriter(row, dispatch) : dispatch();
    }, deps);
}

export async function readNativeSendAcknowledgement(device, args, auth, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device), sel = selectArgs(args);
  requireScope(auth, ['ra:read', 'ra:control']);
  if (sel.app !== 'codex' || sel.windowId === CODEX_BACKEND || !UUID.test(args.operation_id || ''))
    return null;
  const reviewer = auth?.allowSession || env.allowSession;
  const { row, verdict } = await selectSession(id, sel, env, reviewer, '', null, true);
  if (verdict.backend || typeof env.readDispatchAcknowledgement !== 'function') return null;
  const proof = await env.readDispatchAcknowledgement(row, args.operation_id);
  if (!proof || !await env.validDevice(id)) return null;
  return { app: sel.app, window_id: sel.windowId, thread_id: sel.threadId,
    request_id: args.operation_id, ...proof };
}

export async function readTaskNativeProgress(device, row, { reconcileSubmission = false, terminalOnly = false, occupancy = false } = {}, deps) {
  const legacy = codexLegacySubmitBoundary(row);
  const state=await readNativeProgress(device,{
    app:row.app,window_id:row.window_id,thread_id:row.thread_id,
    project_path:row.project,after_message_id:row.native_message_id || row.dispatch_boundary?.message_id
      || legacy?.receipt || (row.native_queued ? row.native_queue_id : ''),expected_prompt:row.prompt,
    expected_native_submission:row.native_submission,native_queued:row.native_queued,
    expected_native_queue_id:row.native_queue_id,
    expected_codex_submit:row.codex_submit,
    reconcile_codex_send:reconcileSubmission,terminal_only:terminalOnly,
    expected_legacy_boundary:legacy,
    // Terminal-only reconciliation can also reattach the original in-flight turn.
    recover_writer:!occupancy && !legacy && ['ACKNOWLEDGED', 'RUNNING', 'WAITING'].includes(row.state),
    observe_dispatch:occupancy,
    check_dispatch_occupancy:canInspectInterruptedRouting(row),
    expected_native_request_id:row.native_request_id,
    expected_command_approval:row.approval_response?.state==='UNCONFIRMED'
      || row.app==='codex' && row.window_id==='backend' && row.approval_response?.decision==='reject'
      ? row.approval_native_command : undefined,
    expected_turn_id:row.native_turn_id ?? row.approval_native_turn_id,
    expected_native_generation_id:row.cancel_native_generation_id || row.native_generation_id,
    expected_cancel_turn_id:row.note==='native_cancel_requested_unconfirmed' ? row.cancel_native_turn_id
      : row.app==='codex' && row.approval_response?.decision==='reject' ? row.native_submission?.turnId ?? row.approval_native_turn_id : undefined,
    auth:{scope:'ra:read',allowSession:workspaceAllowsSession}}, deps, { taskProof: true });
  return normalizeLegacyProgress(state);
}

export async function readNativeProgress(device, args, deps, { taskProof = false } = {}) {
  const env = await resolveDeps(deps);
  const id = deviceIdOf(device);
  requireScope(args?.auth, ['ra:read', 'ra:control']);
  const sel = selectArgs(args);
  const reviewer = typeof args?.auth?.allowSession === 'function' ? args.auth.allowSession : env.allowSession;
  try {
    return await retryNativeWindowRead(() => selectSession(id, sel, env, reviewer, args.project_path),
      (selected, reselect) => readSelectedNativeProgress(id, sel, args, env, selected, reselect, taskProof));
  }
  catch (error) {
    const gone = args.observe_dispatch && sel.windowId !== 'backend'
      && await desktopTaskWindowGone({ deviceId: id, app: sel.app, windowId: sel.windowId }, env).catch(() => false);
    return { app: sel.app, window_id: sel.windowId, thread_id: sel.threadId, available: false,
      ...(gone ? { dispatch_liveness: 'gone' } : {}),
      busy: false, waiting: '', last_reply: '', status_known: false, assistant_after: false,
      can_confirm_completion: false, waiting_request: null, approval_available: false,
      last_user_message_id: '', reason: gone ? 'native_window_closed' : isNativeWindowChange(error) ? 'native_read_binding_changed' : error.code || 'session_unavailable' };
  }
}

async function readSelectedNativeProgress(id, sel, args, env, selected, reselect, taskProof) {
  let submission = args.expected_native_submission;
  const reconcile = sel.app === 'codex' && !selected.verdict.backend && args.reconcile_codex_send;
  const reconcileBackend = sel.app === 'codex' && selected.verdict.backend && args.reconcile_codex_send;
  let reconciledRequestId;
  if (sel.app === 'codex' && !selected.verdict.backend && (args.native_queued || reconcile) && !submission) {
    try {
      if (reconcile && !args.after_message_id) {
        const requestId = args.expected_native_request_id;
        const receipt = await env.readDispatchReceipt(selected.row, requestId);
        if (!receipt) fail('native_submission_receipt_unverifiable');
        args = { ...args, after_message_id: receipt };
        reconciledRequestId = requestId;
      }
      submission = await env.readSubmission(selected.row, args.after_message_id, args.expected_prompt);
    }
    catch (error) {
      if (isNativeWindowChange(error)) throw error;
      return { available: false, busy: false, waiting: '', last_reply: '', can_confirm_completion: false,
        current_turn: false, reason: args.reconcile_codex_send ? 'native_submission_receipt_unverifiable' : 'native_queue_promotion_unconfirmed' };
    }
  }
  if (reconcileBackend) {
    const attempt = args.expected_codex_submit;
    const requestId = args.expected_native_request_id;
    if (['preflight','committing'].includes(attempt?.phase) && attempt.version === 1 && attempt.requestId === requestId
        && attempt.threadId === sel.threadId && REQUEST_ID.test(requestId) && !args.after_message_id) {
      args = { ...args, after_message_id: `${sel.threadId}:user-message:${requestId}` };
      reconciledRequestId = requestId;
    }
    if (args.expected_legacy_boundary?.receipt === args.after_message_id) reconciledRequestId = requestId;
  }
  let info;
  try { info = await env.progress(id, selected.row, { ...args, expected_native_submission: submission }) || {}; }
  catch (error) {
    if (!selected.verdict.backend && isNativeWindowChange(error)) throw error;
    info = { reason: error.code || 'native_info_unavailable' };
  }
  if (reconcileBackend && !await env.validDevice(id)) info = {};
  if (!selected.verdict.backend && info.available === true) {
    const current = await reselect().catch(error => {
      if (isNativeWindowChange(error)) throw error;
      return null;
    });
    if (!current)
      info = { reason: 'native_read_binding_changed' };
    else if (taskProof && env.codexWindowWriter && !(submission && (info.exactCompletion || info.exactFailure || info.exactCancellation))
        && !await env.codexWindowWriter(current.row, current.native).catch(() => false))
      info = { reason: 'codex_runtime_owner_unverified' };
  }
  if (args.expected_codex_submit?.phase === 'preflight' && !info.nativeSubmission) reconciledRequestId = undefined;
  submission = info.nativeSubmission || submission;
  const available = info.available === true;
  const busy = available && !!info.busy;
  const waiting = available ? str(info.waiting) : '';
  const waitingRequest = verifiableWaitingRequest(info);
  const approvalBlocker = info.approvalBlocker;
  const statusKnown = available && !!info.statusKnown && !runIsRunning(info.run);
  const exactCompletion = available && info.exactCompletion === true;
  const correlated = available && !!args.after_message_id && info.lastUserMessageId === args.after_message_id
    && (exactCompletion || info.currentTurn === true && !!info.assistantAfter);
  return {
    app: sel.app,
    window_id: sel.windowId,
    thread_id: sel.threadId,
    ...(submission ? { native_submission: submission } : {}),
    ...(reconciledRequestId ? { reconciled_request_id: reconciledRequestId } : {}),
    ...(info.notSubmitted === true ? { native_not_submitted: true } : {}),
    ...((reconcileBackend || args.observe_dispatch && args.native_queued) && info.reconciledQueueId ? { reconciled_queue_id: info.reconciledQueueId } : {}),
    ...(info.dispatchOccupancy && await env.validDevice(id)
      ? { dispatch_occupancy:info.dispatchOccupancy } : {}),
    available,
    busy,
    waiting,
    last_reply: available && correlated ? str(info.last).slice(0, 16000) : '',
    status_known: statusKnown,
    assistant_after: correlated && !!info.assistantAfter,
    current_turn: available && info.currentTurn === true,
    exact_active: available && info.exactActive === true,
    exact_completion: exactCompletion,
    can_confirm_failure: statusKnown && !busy && info.cancelled !== true && (info.currentTurn === true || info.exactFailure === true)
      && !!args.after_message_id && info.lastUserMessageId === args.after_message_id && ['error', 'failed'].includes(info.run?.status),
    native_error: str(info.error).slice(0, 2000),
    ...(args.native_queued && info.currentTurn === true ? { native_queued: false } : {}),
    can_confirm_completion: statusKnown && !busy && !waiting && !info.waitingRequest && !info.error && correlated
      && info.completed === true && (exactCompletion || !!str(info.last).trim()),
    can_confirm_cancellation: statusKnown && !busy && !waiting && !waitingRequest
      && info.cancelled === true && (info.currentTurn === true || info.exactCancellation === true)
      && !!args.after_message_id
      && info.lastUserMessageId === args.after_message_id,
    waiting_request: waitingRequest,
    ...(taskProof && available && waitingRequest && info.waitingBinding ? { waiting_binding: info.waitingBinding } : {}),
    ...(available && info.currentTurn === true && info.approvalEvidence
      && args.after_message_id && info.lastUserMessageId === args.after_message_id
      ? { approval_evidence: info.approvalEvidence } : {}),
    ...(available && sel.app === 'codex' && info.currentTurn === true && !waitingRequest
      && args.after_message_id && info.lastUserMessageId === args.after_message_id
      && approvalBlocker?.thread_id === sel.threadId && approvalBlocker.turn_id === info.nativeTurnId
      ? { approval_blocker: approvalBlocker } : {}),
    native_question_rejection: available && info.currentTurn === true ? info.questionRejection || null : null,
    native_permission_rejection: available && info.currentTurn === true ? info.permissionRejection || null : null,
    ...(info.resultId ? { native_result_id: info.resultId } : {}),
    ...(available && info.commandApproval ? { native_command_approval: info.commandApproval } : {}),
    approval_available: !!waitingRequest && (agentDefinitions[sel.app]?.task?.approvalViaApi === true
      || sel.app === 'codex' && selected.verdict.backend && typeof env.prepareBackendInteraction === 'function'
      || ['codex', 'cursor', 'devin'].includes(sel.app) && waitingRequest.kind === 'question' && typeof env.prepareQuestion === 'function'
      || ['codex', 'cursor', 'devin'].includes(sel.app) && !selected.verdict.backend && waitingRequest.kind === 'permission' && typeof env.preparePermission === 'function'),
    last_user_message_id: str(info.lastUserMessageId),
    ...(info.nativeTurnId !== undefined ? { native_turn_id: info.nativeTurnId } : {}),
    ...(info.nativeGenerationId ? { native_generation_id: info.nativeGenerationId } : {}),
    reason: available ? (info.reason || (correlated || info.exactActive || info.cancelled === true || waitingRequest && info.currentTurn === true ? '' : 'no_native_send_correlation')) : (info.reason || 'native_info_unavailable'),
    ...(info.run ? { run: info.run } : {}),
  };
}

export async function prepareNativeTaskApproval(device, task, options, auth, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device);
  requireScope(auth, ['ra:control']);
  if (task.device !== id) fail('task_not_found');
  const question = task.pending?.kind === 'question';
  const permission = task.pending?.kind === 'permission';
  if ((!question && !permission) || task.pending.id !== options.request_id || task.pending.kind !== options.kind && options.kind !== undefined
      || task.state !== 'WAITING' || !task.project) fail('native_approval_not_current');
  if (!task.native_message_id || !task.native_request_id || task.native_request_id !== task.task_id)
    fail('native_receipt_task_mismatch');
  const { row, verdict } = await selectSession(id, { app: task.app, windowId: task.window_id, threadId: task.thread_id },
    env, auth?.allowSession || env.allowSession, task.project);
  if (verdict.backend) {
    if (typeof env.prepareBackendInteraction !== 'function') fail('native_approval_adapter_unavailable');
    const beforeAction = async () => {
      const current = await selectSession(id, { app: task.app, windowId: task.window_id, threadId: task.thread_id },
        env, auth?.allowSession || env.allowSession, task.project);
      if (!current.verdict.backend) fail('native_window_context_changed');
    };
    const submit = await env.prepareBackendInteraction(row, task.native_message_id, task.pending,
      { ...options, prompt: task.prompt, submission: task.native_submission, expectedTurnId: task.native_turn_id,
        beforeAction, approvalTaskId: task.task_id });
    return { submit };
  }
  const prepare = question ? env.prepareQuestion : env.preparePermission;
  if (typeof prepare !== 'function') fail('native_approval_adapter_unavailable');
  const release = leaseWindow(task.app, row.windowId, {}, true);
  try {
    const windowTransport = verdict.target?.ws;
    const beforeAction = async () => {
      // Pairing and the exact window transport can change after preflight.
      const current = await selectSession(id, { app: task.app, windowId: task.window_id, threadId: task.thread_id },
        env, auth?.allowSession || env.allowSession, task.project);
      if (current.verdict.target?.ws !== windowTransport) fail('native_window_context_changed');
    };
    const submit = await prepare(row, task.native_message_id, task.pending, { ...options, prompt: task.prompt, submission: task.native_submission, beforeAction });
    return { submit, release };
  } catch (error) { release(); throw error; }
}

export async function cancelNativeTask(device, task, options = {}, deps) {
  const env = await resolveDeps(deps);
  const id = deviceIdOf(device);
  if (!await env.validDevice(id)) fail('device_pairing_revoked');
  if (!task || typeof task !== 'object' || Array.isArray(task)) fail('invalid_task');
  requireScope(options.auth, ['ra:control']);
  const app = str(task.app), windowId = str(task.window_id), threadId = str(task.thread_id);
  if (!NAMES.includes(app)) fail('invalid_app');
  if (!windowId || !threadId) fail('task_native_session_incomplete');
  const project = str(task.project);
  if (!project) fail('task_project_missing');
  const receipt = str(task.native_message_id);
  if (!receipt || receipt.length > 300 || /[\0\r\n]/.test(receipt)) fail('native_receipt_missing');
  const expectedRequest = str(task.native_request_id);
  if (expectedRequest && expectedRequest !== str(task.task_id)) fail('native_receipt_task_mismatch');
  if ((task.device !== id || !expectedRequest || expectedRequest !== task.task_id)) fail('native_receipt_task_mismatch');
  if (app === 'codex' && windowId === CODEX_BACKEND && task.native_submission?.requestId !== expectedRequest)
    fail('native_receipt_task_mismatch');
  if ((typeof task.prompt !== 'string' || !task.prompt.trim())) fail('native_cancel_prompt_missing');
  if (!options.checkOnly && (!options.binding?.native || !options.binding.transport)) fail('native_cancel_binding_missing');
  const base = { app, window_id: windowId, thread_id: threadId, request_id: receipt };
  if (!agentDefinitions[app]?.task?.exactWindowActions) return { ...base, supported: false, reason: 'native_cancel_adapter_unavailable' };
  const { row, verdict } = await selectSession(id, { app, windowId, threadId }, env,
    options.auth?.allowSession || env.allowSession, project);
  if (!await env.projectMatches(row.workspace, project)) fail('task_project_mismatch');
  if (typeof env.exactCancel !== 'function')
    return { ...base, supported: false, reason: 'native_cancel_adapter_unavailable' };
  const transport = verdict.backend ? CODEX_BACKEND : verdict.target?.ws;
  if (options.binding && options.binding.transport !== transport) fail('native_window_context_changed');
  const release = leaseWindow(app, windowId, {}, true);
  try {
    const beforeStop = async () => {
      const current = await selectSession(id, { app, windowId, threadId }, env,
        options.auth?.allowSession || env.allowSession, project);
      if ((current.verdict.backend ? CODEX_BACKEND : current.verdict.target?.ws) !== transport) fail('native_window_context_changed');
    };
    const result = await env.exactCancel(row, receipt, !!options.checkOnly, {
      prompt: task.prompt, submission: task.native_submission, attempt: task.codex_submit,
      expectedTurnId: task.native_turn_id, binding: options.binding?.native, beforeStop,
    });
    if (result?.supported !== true) return { ...base, supported: false, reason: result?.reason || 'native_cancel_adapter_unavailable' };
    if (options.checkOnly) return { ...base, supported: true,
      binding: { native: result.binding, transport, turnId: result.turnId } };
    return { ...base, supported: true, state: result?.state === 'ACKNOWLEDGED' ? 'ACKNOWLEDGED' : 'UNKNOWN',
      reason: result?.reason || '', basis: result?.basis || '' };
  } catch (error) {
    if (options.checkOnly) throw error;
    return { ...base, supported: true, state: 'UNKNOWN', reason: error.code || error.message || 'native_stop_outcome_unknown' };
  } finally { release(); }
}

export async function controlNativeSession(device, args, auth, deps) {
  if (['session_actions', 'manage_session'].includes(args.action)) return manageNativeSession(device, args, auth, deps);
  const readOnly = ['read_setting', 'read_queue'].includes(args.action);
  const retryRead = args.action === 'queue' && args.queue_action === 'read';
  return withNativeControl(device, args, auth, { readOnly, retryRead, allowBusy: true, preserveDraft: true },
    async ({ view, events, requestId, env, row, native, setSetting }) => {
      if (['read_setting', 'set_setting'].includes(args.action)) {
        const value = args.action === 'read_setting' ? await readAgentSetting(view, args.kind, events, requestId)
          : await setSetting(args.kind, args.value);
        if (args.kind !== 'fast' && env.routingSettings) {
          const actual = await Promise.resolve(env.routingSettings(row, native)).catch(() => null);
          if (actual) rememberRoutingSettings(row, actual);
        }
        return value;
      }
      const caps = await env.capabilities(view.app);
      if (!caps.queue) fail('native_operation_unsupported');
      if (args.action === 'read_queue') {
        if (view.nativeTransport !== CODEX_BACKEND) {
          const threadId = view.threadId;
          let result;
          try {
            result = await view.cdp.evaluate(`(() => {
              const helpers = ${PAGE_SRC};
              return helpers.activeThread() === ${JSON.stringify(threadId)} ? helpers.codexQueued() : null;
            })()`);
          } catch {
            fail('native_queue_unavailable');
          }
          if (!Array.isArray(result)) fail('native_thread_selection_failed');
          return { selection: view.selectionKey(), queued: result };
        }
        await view.handle({ t: 'refresh' });
        const chat = events.findLast(message => message.t === 'chat' && message.sel === view.selectionKey());
        if (!chat) fail('native_receipt_missing');
        return { selection: view.selectionKey(), queued: chat.chat?.queued || [] };
      }
      if (args.action === 'queue') {
        if (!['read', 'edit', 'send', 'remove'].includes(args.queue_action)) fail('native_operation_unsupported');
        if (args.queue_action === 'edit' && !str(args.text).trim()) fail('invalid_text');
        try {
          const value = await executeAgentControl(view, { action: 'queue', requestId,
            message: { action: args.queue_action, id: args.queue_id, text: args.text } });
          return { ...value, state: 'ACKNOWLEDGED' };
        } catch (error) { throw Object.assign(error, { outcomeUnknown: args.queue_action !== 'read' }); }
      }
      fail('native_operation_unsupported');
    }, deps);
}
