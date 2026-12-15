import { timing } from '../../task-timing.mjs';
import fs from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { IS_WIN, localFilePath } from '../../../lib/platform.mjs';
import { sameWindowsRealProject } from '../../../lib/platform/windows.mjs';
import { openCode } from './state.mjs';
import { createOpenCodeDriver } from './driver.mjs';
import { createMessageID, openCodeSessionMissing } from './client.mjs';
import { readOpenCodeDispatchStatus, readOpenCodeTaskProgress } from './task-progress.mjs';
import { readCurrentTaskTurn, readTaskRequest, ownsRequest, userText, sessionRoute, verifyRequestRejection } from './task-requests.mjs';
import { isAbortedOpenCodeRequest } from './requests.mjs';
import { isOpenCodeTaskCancellation } from './task-cancellation.mjs';
import { preflightOpenCodeCreate, prepareOpenCodeTaskSettings, routingSettings,
  taskTarget } from './task-settings.mjs';
import { automaticSessionReason, rememberRoutingSettings } from '../../core/driver.mjs';
import { nativeDefaultApproval } from '../../agent/new-task-approval.mjs';
import { normalizeOpenCodeQuestions } from './questions.mjs';
import { workspaceAllowsSession } from '../../agent/task-workspace.mjs';
import { evidence, TASK_ADAPTER_VERSION, TaskAdapterError, taskBinding } from '../../agent/task-adapter.mjs';
import { openCodeSignals } from './task-signals.mjs';
import { checkScopedApproval, installTaskScope } from './task-scope.mjs';

const modelName = /^[A-Za-z0-9._:-]+\/[A-Za-z0-9._:+-]+$/;
const transportId = 'opencode:api';
const requestIdSyntax = /^[A-Za-z0-9_.:-]{4,140}$/;
const unsupported = () => { throw new TaskAdapterError('unsupported', 'native_operation_unsupported'); };
const mismatch = code => { throw new TaskAdapterError('binding_mismatch', code); };
const bindingDirectory = binding => binding.projectPath || binding.windowId;
const deviceId = device => typeof device === 'string' ? device : device?.id;
const sameProject = (left, right) => {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
  if (IS_WIN) return sameWindowsRealProject(left, right);
  try { return fs.realpathSync(left) === fs.realpathSync(right); }
  catch { return false; }
};
const opts = (binding, timeout = timing('opencode_control')) => ({ directory: bindingDirectory(binding), signal: AbortSignal.timeout(timeout) });
const reportAction = (available, reason) => ({ available, reason: available ? '' : reason,
  status: available ? 'supported' : 'temporarily_unavailable' });

export function createOpenCodeTaskAdapter(definition, { state = openCode, ackTimeoutMs = timing('opencode_ack'),
  allowWorkspace = workspaceAllowsSession, } = {}) {
  const driver = createOpenCodeDriver(state);
  const app = definition.id;
  const base = context => taskBinding(definition, context.device);
  const asBinding = (context, row) => ({ ...base(context), threadId: row.threadId, nativeSessionId: row.threadId,
    windowId: row.windowId, projectPath: row.workspace, session: row });
  function authority(context, write) {
    if (!deviceId(context.device)) mismatch('invalid_device');
    if (write && !String(context.auth?.scope || '').split(/\s+/).includes('ra:control'))
      throw new TaskAdapterError('definitely_not_applied', 'scope_required');
    context.assertDevice?.();
  }
  function allowed(row, context) {
    return !row.host && allowWorkspace(row) && (context.auth?.allowSession?.(row) ?? context.allowSession?.(row) ?? true);
  }
  async function connect() {
    try { await driver.runtime.connect(); }
    catch (cause) { throw new TaskAdapterError('temporarily_unavailable', 'native_api_unavailable', { cause }); }
    if (!state.connected) throw new TaskAdapterError('temporarily_unavailable', 'native_api_unavailable');
  }
  async function readNative(read, binding) {
    try { return await read(bindingDirectory(binding), opts(binding)); }
    catch (cause) { throw new TaskAdapterError('temporarily_unavailable', 'native_info_unavailable', { cause }); }
  }
  async function verified(binding, context, write = false, allowArchived = false) {
    authority(context, write);
    const project = bindingDirectory(binding);
    if (binding.app !== app || binding.transportId !== transportId || binding.deviceId !== deviceId(context.device)
        || !binding.threadId || !binding.windowId || !await sameProject(project, binding.windowId))
      mismatch('native_project_context_mismatch');
    const row = { app, windowId: binding.windowId, threadId: binding.threadId, workspace: project, host: '' };
    if (!allowed(row, context)) mismatch('session_not_allowed');
    await connect();
    const session = await driver.session.readSession(binding, opts(binding)).catch(error => {
      if (openCodeSessionMissing(error)) throw new TaskAdapterError('temporarily_unavailable', 'native_session_missing');
      throw new TaskAdapterError('temporarily_unavailable', 'native_api_unavailable', { cause: error });
    });
    if (session?.id !== binding.threadId || !await sameProject(localFilePath(session.directory), project))
      mismatch('native_session_directory_mismatch');
    if (session.time?.archived && !allowArchived || session.parentID) mismatch('session_not_found_or_ambiguous');
    const projected = { ...session, directory: localFilePath(session.directory) };
    state.sessions.set(session.id, projected);
    return { binding: { ...binding, projectPath: project }, row: { ...row, title: session.title, statusKnown: state.connected } };
  }

  function validate({ model, fast, when }) {
    if (model && !modelName.test(model)) throw new TaskAdapterError('definitely_not_applied', 'invalid_task_model');
    if (fast || when && when !== 'idle') unsupported();
    return { model };
  }
  function rows(context) {
    const { sessions } = driver.session.overview();
    return sessions.filter(row => row.app === app && allowed(row, context));
  }
  function exactUser(binding, id, prompt, command) {
    const row = state.messages.get(binding.threadId)?.get(id);
    return !!row && row.info?.id === id && row.info.role === 'user'
      && row.info.sessionID === binding.threadId && !row.info.synthetic && (command || userText(row) === prompt);
  }
  async function readAck(binding, timeout) {
    try {
      await driver.session.readHistory(binding, { signal: AbortSignal.timeout(timeout) });
      return true;
    } catch {
      return false;
    }
  }

  function promptSubmissionError(binding, messageId) {
    const submission = state.taskPromptSubmissions.get(binding.threadId);
    if (submission?.messageId !== messageId || !submission?.error) return;
    const status = state.statuses.get(binding.threadId);
    if (status && status.type !== 'idle') return;
    const users = state.messageRows(binding.threadId).filter(({ info }) =>
      info.sessionID === binding.threadId && info.role === 'user' && !info.synthetic);
    if (!users.some(({ info }) => info.id === messageId
        || !Number.isFinite(info.time?.created) || info.time.created >= submission.startedAt))
      return submission.error;
  }
  function receipt(binding, context, nativeRequestId, nativeMessageId, outcome, reason) {
    return { binding, outcome, reason, observedAt: Date.now(), operationId: context.operationId, nativeRequestId,
      nativeMessageId, nativeTurnId: nativeMessageId,
      proof: evidence('submission', binding, { nativeRequestId, nativeMessageId, nativeTurnId: nativeMessageId }) };
  }

  async function send(binding, args, context) {
    validate(args);
    if (typeof args.message !== 'string' || !args.message.trim() || args.message.length > 16000)
      throw new TaskAdapterError('definitely_not_applied', 'invalid_message');
    const { binding: exact, row } = await verified(binding, context, true);
    const id = args.operation_id;
    if (!id || context.taskId && id !== context.taskId) mismatch('native_submit_identity_mismatch');
    if (args.created_session && (args.created_session.task_id !== id || args.created_session.app !== app
        || args.created_session.thread_id !== exact.threadId || args.created_session.window_id !== exact.windowId
        || args.created_session.transport !== transportId || !await sameProject(args.created_session.project, exact.projectPath)))
      mismatch('native_creation_identity_mismatch');

    const status = await readNative(driver.session.readStatus, exact);
    if (!status || typeof status !== 'object' || Array.isArray(status)) mismatch('native_info_unavailable');
    const chatStatus = status[exact.threadId];
    const busy = !!chatStatus && chatStatus.type !== 'idle';
    if (busy) {
      if (args.routing_settings)
        throw Object.assign(new TaskAdapterError('definitely_not_applied', 'target_busy'), { routingReason: 'target_busy' });
      throw new TaskAdapterError('definitely_not_applied', 'session_busy_or_waiting');
    }
    authority(context, true);
    context.auth?.authorizeDispatch?.();
    context.auth?.beforeAction?.();
    if (args.native_scope) {
      state.forgetAutomatic(exact.threadId);
      await installTaskScope(driver, exact, args.native_scope, opts(exact));
    }
    prepareOpenCodeTaskSettings(state, { ...row, busy, waiting: '' }, args);
    const selected = state.selection(exact.threadId), actual = state.models.get(selected.key);
    if (!actual) throw new TaskAdapterError('temporarily_unavailable', 'native_setting_not_available');
    const approvalInitialization = args.created_session
      ? nativeDefaultApproval(exact.threadId, args.new_task_approval_mode) : undefined;
    if (approvalInitialization) {
      context.auth?.onApprovalInitialization?.(approvalInitialization);
    }

    const commandMatch = !args.native_scope && /^\s*\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(args.message);
    const commands = commandMatch && await readNative(driver.runtime.listCommands, exact);
    const command = commands && commands.find(item => item.name === commandMatch[1]);
    const compact = commandMatch?.[1] === 'compact' && !command;
    if (compact && commandMatch[2]?.trim()) throw new TaskAdapterError('definitely_not_applied', 'invalid_message');
    const messageId = compact ? undefined : createMessageID();
    const method = compact ? 'summarize' : command ? 'command' : 'prompt_async';
    authority(context, true);
    context.auth?.authorizeDispatch?.();
    context.auth?.beforeAction?.();
    await context.auth?.beforeSubmit?.({ threadId: exact.threadId, requestId: id, method, messageId });
    let postResult, postError;
    const parts = command || compact ? [] : [{ type: 'text', text: args.message }];
    const model = { providerID: actual.providerID, modelID: actual.id };
    const submission = context.taskId && method === 'prompt_async' ? { messageId, startedAt: Date.now() } : null;
    if (submission) state.taskPromptSubmissions.set(exact.threadId, submission);
    else state.taskPromptSubmissions.delete(exact.threadId);
    const accepted = Promise.withResolvers();
    const unsubscribe = method === 'prompt_async' ? state.subscribe(thread => {
      if (thread === exact.threadId && exactUser(exact, messageId, args.message, command)) accepted.resolve();
    }) : undefined;
    try {
      const posted = driver.submission.send(exact, {
        mode: 'start', method, messageId, requestId: id, model, variant: selected.variant, parts,
        command: command?.name, commandArgs: commandMatch?.[2] || '',
      }, opts(exact, timing('opencode_submit_rpc'))).then(({ nativeResult }) => {
        postResult = nativeResult;
      }, error => { postError = error; });
      await (unsubscribe ? Promise.race([posted, accepted.promise]) : posted);
      if (!compact && !(postError?.status >= 400 && postError.status < 500 && postError.status !== 408)) {
        const checkAt = Date.now() + Math.min(timing('opencode_event_wait'), ackTimeoutMs);
        while (Date.now() < checkAt && !submission?.error && !exactUser(exact, messageId, args.message, command)) {
          const remaining = Math.max(0, Math.min(timing('opencode_event_poll'), checkAt - Date.now()));
          await (unsubscribe ? Promise.race([accepted.promise, wait(remaining)]) : wait(remaining));
        }
      }
    } finally { unsubscribe?.(); }

    if (compact) {
      // A successful summarize response supplies no ID to correlate the result.
      return receipt(exact, context, id, undefined, 'unknown', context.taskId && postResult === true
        ? 'native_compaction_completion_unconfirmed' : 'native_receipt_unconfirmed');
    }
    if (!exactUser(exact, messageId, args.message, command)
        && postError?.status >= 400 && postError.status < 500 && postError.status !== 408)
      return receipt(exact, context, id, undefined, 'unknown', 'native_send_failed');
    if (!exactUser(exact, messageId, args.message, command)) {
      if (!exactUser(exact, messageId, args.message, command)
          && await readAck(exact, Math.max(timing('opencode_history_min'), ackTimeoutMs - timing('opencode_event_wait')))) {
        const nativeError = submission && promptSubmissionError(exact, messageId);
        if (nativeError) throw Object.assign(
          new TaskAdapterError('definitely_not_applied', 'native_opencode_submission_failed'), { nativeError });
      }
    }
    if (exactUser(exact, messageId, args.message, command)) {
      if (submission && state.taskPromptSubmissions.get(exact.threadId) === submission)
        state.taskPromptSubmissions.delete(exact.threadId);
      const value = receipt(exact, context, id, messageId, 'submitted');
      if (approvalInitialization) value.approvalInitialization = approvalInitialization;
      return value;
    }
    return receipt(exact, context, id, undefined, 'unknown', 'native_receipt_pending');
  }

  async function observe(binding, request, context) {
    const task = request.task;
    const boundary = task?.dispatch_boundary;
    const exactBoundary = !!boundary && boundary.request_id === task.task_id && boundary.thread_id === task.thread_id;
    const query = request.args || {};
    const messageId = task?.native_message_id || (exactBoundary ? boundary.message_id : query.after_message_id);
    const unknown = (reason, detached = false) => ({ binding, state: 'unknown', reason, observedAt: Date.now(),
      nativeMessageId: detached ? messageId : undefined, detached,
      ...(detached && request.options?.occupancy ? { dispatchLiveness: 'gone' } : {}), proof: evidence('observation', binding,
        detached ? { nativeMessageId: messageId } : {}) });
    let selected;
    try { selected = await verified(binding, context, false, request.options?.occupancy === true); }
    catch (error) { return unknown(error.code || 'native_info_unavailable', error.code === 'native_session_missing'); }
    const { binding: exact, row } = selected;
    if (task?.state === 'CANCELLED' && task.note === 'native_cancel_acknowledged'
        && ['question', 'permission'].includes(task.pending?.kind) && requestIdSyntax.test(task.pending.id)) {
      const { kind, id } = task.pending;
      const [messages, requests] = await Promise.all([
        driver.session.readHistory(exact, { ...opts(exact), raw: true }),
        driver.control.readRequests(exact.projectPath, kind, opts(exact)),
      ]);
      const stale = Array.isArray(requests) && requests.find(request => request.id === id && ownsRequest(request, exact.threadId));
      if (isAbortedOpenCodeRequest(stale, messages, exact.threadId, messageId))
        return { binding: exact, state: 'idle', observedAt: Date.now(), retiredRequestId: id, proof: evidence('observation', exact) };
    }
    const args = { after_message_id: messageId, expected_prompt: task?.prompt ?? query.expected_prompt,
      expected_opencode_prompt: boundary?.method === 'prompt_async' || query.expected_opencode_prompt,
      expected_opencode_cancel: task && isOpenCodeTaskCancellation(task),
      opencode_cancel_acknowledged: task?.cancel_acknowledged === true,
      retryCancelWindow: task?.retry_reason && task.cancel_native_turn_id === messageId
        && task.native_turn_id === messageId ? task.cancel_ack_window : undefined,
      expected_opencode_creation: task?.state === 'UNKNOWN' && task.native_creation && !messageId
        && ['created','submit_preflight'].includes(boundary?.phase) };
    let native, historyRead = false;
    try {
      native = await readOpenCodeTaskProgress(state, driver, exact, row, args, async () => {
        await driver.session.readHistory(exact, opts(exact));
        historyRead = true;
        const chat = state.chat(exact.threadId, { rows: [], tools: new Set(), children: false });
        return { available: state.connected, busy: chat.busy, waiting: chat.waiting, statusKnown: state.connected };
      }, sameProject);
    } catch (error) { return unknown(error.code || 'native_info_unavailable'); }
    let dispatchLiveness;
    if (request.options?.occupancy && !args.expected_opencode_cancel) {
      const phase = await readOpenCodeDispatchStatus(driver, exact, opts(exact)).catch(() => undefined);
      if (!phase) dispatchLiveness = 'unavailable';
      if (phase === 'idle' && !native.waitingRequest) {
        dispatchLiveness = 'idle';
        native = { ...native, available: true, busy: false, waiting: '', statusKnown: true };
      }
      if (phase === 'active' && !native.exactCompletion && !native.exactFailure && !native.exactCancellation) native.busy = true;
    }
    const nativeError = native.available && historyRead && exactBoundary && boundary.method === 'prompt_async'
      && !task.native_message_id && !task.submitted && !native.busy && !native.waiting
      && promptSubmissionError(exact, messageId);
    if (nativeError) return { binding: exact, state: 'failed', observedAt: Date.now(), error: nativeError,
      submissionFailed: true, proof: evidence('observation', exact, { nativeRequestId: task.task_id,
        submissionMessageId: messageId }) };
    const precise = !!messageId && native.lastUserMessageId === messageId;
    const finished = precise && native.statusKnown && !native.busy && !native.waiting && !native.waitingRequest;
    const cancellation = finished && native.cancelled === true && native.exactCancellation === true;
    const completion = finished && native.completed === true && native.exactCompletion === true;
    const failure = finished && native.exactFailure && !native.cancelled;
    const pending = precise && native.currentTurn && native.approvalEvidence?.messageId === messageId ? native.waitingRequest : undefined;
    let safePending;
    if (pending && requestIdSyntax.test(pending.id || '')) {
      try {
        safePending = pending.kind === 'question' ? { ...pending, questions: normalizeOpenCodeQuestions(pending.questions) }
          : { ...pending, permission: pending.permission.slice(0, 60),
            patterns: pending.patterns.slice(0, 20).map(value => String(value).slice(0, 1024)) };
      } catch { /* Invalid native question shapes are never actionable. */ }
    }
    const rejected = failure && native.toolRejection;
    const rejection = rejected && task && verifyRequestRejection(task, rejected.kind, rejected);
    const currentState = !native.available ? 'unknown' : cancellation ? 'cancelled' : completion ? 'completed' : failure ? 'failed'
      : native.waiting ? 'waiting' : native.busy ? 'running' : 'idle';
    const nativeRequestId = task?.native_request_id ?? query.operation_id;
    const nativeTurnId = precise ? messageId : undefined;
    return { binding: exact, state: currentState, nativeMessageId: nativeTurnId, nativeTurnId, observedAt: Date.now(),
      activeTurn: precise && native.currentTurn ? { nativeMessageId: messageId } : undefined,
      ...(safePending ? { pendingRequest: { kind: safePending.kind, requestId: safePending.id, native: safePending,
        nativeToolUseId: native.approvalEvidence.toolUseId } } : {}),
      ...(rejection ? { rejection } : {}), waiting: native.waiting, output: native.last, error: native.error, accepted: precise && native.available === true,
      ...(completion && native.modelEvidence && modelName.test(native.modelEvidence.actual_model)
        && { modelEvidence: native.modelEvidence }),
      ...(failure ? { errorCode: rejected ? 'native_' + rejected.kind + '_rejected' : native.errorCode || 'native_turn_failed' } : {}),
      notSubmitted: native.notSubmitted === true, dispatchOccupancy: native.dispatchOccupancy, dispatchLiveness,
      reason: native.reason || (!native.available ? 'native_info_unavailable' : ''),
      proof: evidence('observation', exact, { nativeMessageId: precise ? messageId : undefined,
        nativeTurnId, nativeRequestId, requestId: safePending?.id,
        toolUseId: rejected ? rejected.callID : safePending && native.approvalEvidence.toolUseId,
        resultId: native.resultId }) };
  }

  const prepare = async (binding, { task, options }, context) => {
    const { binding: exact } = await verified(binding, context, true);
    const checked = await readTaskRequest(state, exact, task, options, opts(exact));
    return { binding: exact, requestId: options.request_id, options, task, checked,
      ...(checked.rejection ? { rejection: checked.rejection } : {}), nativeMessageId: checked.receipt,
      previousMessageId: checked.previousMessageId };
  };
  const action = (kind, exact, context, nativeMessageId, outcome, requestId, reason, toolUseId) => ({
    action: kind, binding: exact, operationId: context.operationId, observedAt: Date.now(), outcome, requestId, reason,
    nativeMessageId, nativeTurnId: nativeMessageId,
    proof: evidence(kind, exact, { requestId, nativeMessageId, nativeTurnId: nativeMessageId, toolUseId }),
  });
  async function reply(binding, prepared, context) {
    const { binding: exact } = await verified(binding, context, true);
    const { task, options, checked } = prepared;
    const latest = await readTaskRequest(state, exact, task, options, opts(exact));
    if (latest.receipt !== checked.receipt || !isDeepStrictEqual(latest.request, checked.request))
      mismatch('native_request_changed');
    authority(context, true);
    const { kind, request_id: id, decision } = options;
    if (task.native_scope && kind === 'permission' && decision !== 'reject') {
      await checkScopedApproval(driver, exact, task.native_scope, latest.request, opts(exact));
      authority(context, true);
    }
    const respond = kind === 'question' ? driver.control.answerQuestion : driver.control.approve;
    let ack;
    try { ({ nativeResult: ack } = await respond(exact, { id, decision, answers: latest.body?.answers }, { ...opts(exact), consume: true })); }
    catch (error) {
      if (error.status >= 400 && error.status < 500 && error.status !== 408)
        throw new TaskAdapterError('definitely_not_applied', 'native_http_' + error.status);
    }
    return action(kind === 'question' ? 'answer' : 'approve', exact, context, latest.receipt,
      ack === true ? 'confirmed' : 'unknown', id, ack === true ? '' : 'native_approval_receipt_unconfirmed', latest.request.tool.callID);
  }
  async function prepareCancel(binding, { task }, context) {
    const { binding: exact } = await verified(binding, context, true);
    const turn = await readCurrentTaskTurn(state, exact, task, opts(exact), 'cannot_prove_active_native_turn_for_cancel');
    const statuses = await readNative(driver.session.readStatus, exact);
    if (!['busy', 'retry'].includes(statuses?.[exact.threadId]?.type)) mismatch('cannot_prove_active_native_turn_for_cancel');
    return { binding: exact, supported: true, native: { native: exact.threadId, transport: transportId,
      nativeMessageId: turn.receipt, turnId: turn.receipt, previousMessageId: turn.previousMessageId } };
  }

  return {
    contractVersion: TASK_ADAPTER_VERSION,
    scopedExecution: !IS_WIN,
    async probeRuntime(context) {
      const ready = await connect().then(() => true, () => false);
      const serviceAvailable = ready || await driver.runtime.probe(context.signal
        || AbortSignal.timeout(timing('opencode_health'))).catch(() => false);
      const entries = ready ? rows(context) : [];
      const actions = {
        create_task: reportAction(ready, 'create_task_no_native_session'),
        create_session: reportAction(ready, 'create_session_adapter_unavailable'),
        send: reportAction(entries.length > 0, 'send_adapter_unavailable'),
        cancel: reportAction(ready, 'native_cancel_adapter_unavailable'),
        approve: reportAction(ready, 'native_approval_adapter_unavailable'),
        pause: { status: 'unsupported', available: false, reason: 'native_pause_unsupported' },
      };
      const list = entries.map(row => ({ app, window_id: row.windowId, thread_id: row.threadId, title: row.title,
        workspace: row.workspace, native: true, backend: false, sendable: !row.busy && !row.waiting, busy: !!row.busy, waiting: row.waiting || '' }));
      return { app, state: ready ? 'ready' : 'unavailable', sessions: entries.map(row => asBinding(context, row)), operations: actions, observedAt: Date.now(),
        compatibility: [state.client.compatibilityProbe?.snapshot()],
        legacy: { app, name: definition.name, available: ready, native: entries.length > 0, service_available: serviceAvailable,
          can_create_session: ready, can_create_task: ready, sessions: list, limited: [], actions,
          task_submission_modes: ['idle'], limitations: ready ? [] : ['native_api_unavailable'],
          unavailable: Object.keys(actions).filter(key => key !== 'create_task' && key !== 'pause' && !actions[key].available)
            .map(key => key + '_unavailable').concat(serviceAvailable ? [] : ['native_service_unavailable']),
          capabilities: { ...definition.ui.capabilities, model: entries.length > 0, effort: entries.length > 0, fast: false,
            read: entries.length > 0, progress: entries.length > 0, send: entries.length > 0,
            create_task: ready, create_session: ready, cancel: ready, approve: ready, approvals: ready, questions: ready, queue: false, steer: false },
        } };
    },
    async listSessions(context, query = {}) {
      authority(context, !!query.routing);
      const connected = await connect().then(() => true, () => false);
      if (!query.routing) return { sessions: connected ? rows(context).map(row => asBinding(context, row)) : [] };
      const { routing, free } = query, { project, when } = routing;
      const target = connected ? taskTarget(state, project, routing, when) : { model: routing.model, effort: routing.effort };
      const settings = { model: target.model, effort: target.effort };
      if (!connected) return { sessions: [], route: { reason: 'tuple_unconfirmed', settings } };
      let reason = target.model && target.effort !== undefined ? 'tuple_mismatch' : 'tuple_unconfirmed';
      for (const row of rows(context)) {
        const actual = routingSettings(state, row);
        if (!await sameProject(row.workspace, project.root)) continue;
        if (actual) rememberRoutingSettings(row, actual);
        const why = automaticSessionReason(target, row, actual);
        if (why === 'target_busy') reason = why;
        if (why !== 'exact_tuple_idle') continue;
        if (free && !free({ app, project, threadId: row.threadId })) { reason = 'target_busy'; continue; }
        return { sessions: [asBinding(context, row)], route: { window_id: row.windowId, thread_id: row.threadId,
          sessionRoute: 'reused', reason: why, settings } };
      }
      return { sessions: [], route: { reason, settings } };
    },
    async readSession(binding, args, context) {
      if (args.limit !== undefined || args.before !== undefined) unsupported();
      const { binding: exact } = await verified(binding, context);
      await driver.session.readHistory(exact, opts(exact));
      authority(context, false);
      const chat = state.chat(exact.threadId, { rows: state.messageRows(exact.threadId).slice(-30), tools: new Set(), children: false });
      context.observeSession?.({ workspace: exact.projectPath, model: chat.model,
        changedFiles: state.sessions.get(exact.threadId)?.summary?.files });
      return { app, thread_id: exact.threadId, busy: chat.busy, waiting: chat.waiting,
        messages: chat.items.filter(x => ['human','assistant','notice'].includes(x.k)).slice(-30)
          .map(x => ({ role: x.k === 'human' ? 'user' : x.k === 'assistant' ? 'assistant' : 'status', text: String(x.t || '').slice(0, 8000) })) };
    },
    validateTask: validate,
    async planCreate(input, context) {
      authority(context, true);
      validate(input);
      const binding = { ...base(context), projectPath: input.project, projectScope: input.project_scope, windowId: input.project };
      if (!allowed({ app, workspace: binding.projectPath, host: '' }, context)) mismatch('session_not_allowed');
      await connect();
      await preflightOpenCodeCreate(input, state);
      return { input, binding };
    },
    async createSession({ input, binding }, context) {
      authority(context, true);
      context.auth?.authorizeDispatch?.();
      await context.auth?.beforeCreate?.();
      let created;
      try {
        const { nativeResult: native } = await driver.session.createSession(binding, {
          body: { title: 'RD MCP Task ' + input.task_id.slice(0,8) }, signal: opts(binding).signal, onCreated(value) {
            if (!value?.id || !sameProject(value.directory, binding.projectPath)) return;
            created = { window_id: binding.windowId, thread_id: value.id, transport: transportId };
            context.auth?.onCreated?.(created);
          },
        });
        if (!created || native.id !== created.thread_id) mismatch('native_session_directory_mismatch');
        const exact = { ...binding, threadId: native.id, nativeSessionId: native.id };
        return { binding: exact, outcome: 'submitted', observedAt: Date.now(), proof: evidence('creation', exact) };
      } catch (error) {
        const failure = new TaskAdapterError('outcome_unknown', error.code || 'native_creation_identity_mismatch', { cause: error });
        if (created) failure.created_session = created;
        throw failure;
      }
    },
    async verifyBinding(binding, _input, context) {
      const { binding: exact } = await verified(binding, context, true);
      return { binding: exact, proof: evidence('binding', exact) };
    },
    send,
    readProgress: observe,
    reconcile: (binding, input, context) => input.task ? observe(binding, input, context) : null,
    prepareCancel,
    async cancel(binding, input, context) {
      const checked = await prepareCancel(binding, input, context);
      const expected = input.options.binding;
      if (expected?.native !== checked.native.native || expected.transport !== transportId
          || expected.nativeMessageId !== checked.native.nativeMessageId) mismatch('native_cancel_turn_changed');
      authority(context, true);
      let ack;
      try {
        ({ nativeResult: ack } = await driver.control.cancel(checked.binding, {
          nativeMessageId: checked.native.nativeMessageId,
        }, opts(binding)));
      } catch { /* Only exact native readback can settle this cancel. */ }
      return action('cancel', checked.binding, context, checked.native.nativeMessageId, ack ? 'acknowledged' : 'unknown',
        input.task.native_request_id, 'native_cancel_receipt_unconfirmed');
    },
    verifyCancel: observe,
    prepareApproval: prepare,
    prepareQuestion: prepare,
    approve: reply,
    answerQuestion: reply,
    subscribeSignals: (context, notify) => openCodeSignals(app, { openCode: context?.openCode || state }, notify),
    async readSettings(binding, args, context) {
      const { row } = await verified(binding, context);
      return driver.settings.readSettings(row, args.kind);
    },
    async updateSettings(binding, args, context) {
      const { binding: exact } = await verified(binding, context, true);
      authority(context, true);
      return (await driver.settings.updateSettings(exact, args.kind, args.value)).nativeResult;
    },
    async manageSession(binding, args, context) {
      const { binding: exact } = await verified(binding, context, args.action !== 'session_actions');
      if (args.action === 'session_actions') return { actions: ['rename','archive','delete'] };
      if (args.session_action === 'rename' && !String(args.name || '').trim())
        throw new TaskAdapterError('definitely_not_applied', 'invalid_name');
      authority(context, true);
      try { return (await driver.session.manageSession(exact, { action: args.session_action, name: args.name }, opts(binding))).nativeResult; }
      catch (cause) { throw new TaskAdapterError('outcome_unknown', 'native_operation_outcome_unknown', { cause }); }
    },
  };
}
