import { timing } from '../../task-timing.mjs';
import { randomUUID } from 'node:crypto';
import { setImmediate as nextTick } from 'node:timers/promises';
import { claudeCode, claudeDirectory } from './state.mjs';
import { claudeSettings } from './settings.mjs';
import { claudeDriver, createClaudeDriver } from './driver.mjs';
import { beginNativeAppend, readMcpNativeAppend,
  readQueueCancellation, updateNativeAppend } from './queue.mjs';
import { CLAUDE_AUTH_FAILURE, contentText, matchesUser, UUID } from './protocol.mjs';
import { evidence, TASK_ADAPTER_VERSION, TaskAdapterError, taskBinding } from '../../agent/task-adapter.mjs';
import { CLAUDE_PROJECT_EDITS, appApprovalModes } from '../../agent/new-task-approval.mjs';
import { workspaceAllowsSession } from '../../agent/task-workspace.mjs';

const transport = 'claude:agent-sdk';
const requestUuid = value => typeof value === 'string' && UUID.test(value);
const answerRejected = () => new TaskAdapterError('definitely_not_applied', 'native_approval_not_current');

// A moving alias is reusable only if the current native catalog resolves it
// to the model actually seen on the previous turn.
export function matchesClaudeModel(requested, actual, catalog) {
  if (!requested || !actual) return false;
  if (requested === actual) return true;
  const entry = catalog.find(row => row.value === requested);
  if (!entry) return false;
  if (entry.resolvedModel && entry.resolvedModel !== requested) return entry.resolvedModel === actual;
  if (!['haiku', 'sonnet', 'opus', 'fable'].includes(requested)) return false;
  const match = /^(Haiku|Sonnet|Opus|Fable) (\d+)(?:\.(\d+))?$/i.exec(entry.displayName || '');
  if (!match) return false;
  const model = ['claude', match[1].toLowerCase(), match[2], match[3]].filter(Boolean).join('-');
  return actual === model || actual.replace(/-\d{8}$/, '') === model;
}

export function createClaudeTaskAdapter(definition, {
  state = claudeCode, allowWorkspace = workspaceAllowsSession, ackTimeoutMs = timing('claude_ack'), decisionTimeoutMs = timing('claude_decision'),
} = {}) {
  const driver = state === claudeCode ? claudeDriver : createClaudeDriver(state);
  const bind = (context, project, threadId) => taskBinding(definition, context.device, {
    project, threadId, transportId: transport,
  });
  const scope = (context, write) => {
    const scopes = String(context.auth?.scope || '').split(/\s+/);
    if (write && !scopes.includes('ra:control')) throw new TaskAdapterError('definitely_not_applied', 'write_scope_required');
    context.assertDevice?.();
  };
  const permitted = (context, project, threadId) => {
    const row = { app: definition.id, workspace: project, threadId, host: '' };
    return allowWorkspace(row) && (context.auth?.allowSession?.(row) ?? context.allowSession?.(row) ?? true);
  };
  async function checked(binding, context, write = false) {
    scope(context, write);
    const project = await claudeDirectory(binding.projectPath);
    const deviceId = typeof context.device === 'string' ? context.device : context.device?.id;
    if (binding.app !== definition.id || binding.transportId !== transport || binding.windowId || project !== binding.projectPath
        || !requestUuid(binding.threadId) || binding.nativeSessionId !== binding.threadId
        || !binding.deviceId || binding.deviceId !== deviceId || !permitted(context, project, binding.threadId))
      throw new TaskAdapterError('binding_mismatch', 'native_project_context_mismatch');
    return { ...binding, projectPath: project };
  }

  const toSession = (context, project, row) => ({
    ...bind(context, project, row.sessionId),
    session: { title: row.customTitle || row.summary || '', busy: state.busy(row.sessionId) || row.nativeBusy === true,
      waiting: '', dormant: false, updated: row.lastModified },
  });
  async function sessions(context, directory) {
    const report = await driver.runtime.probe();
    const compatibility = report.compatibility;
    if (!report.sdk) return { sessions: [], reason: report.reason, compatibility };
    if (report.executable.protected && report.executable.reason)
      return { sessions: [], reason: report.executable.reason, compatibility };
    let rows;
    try { rows = await driver.session.listSessions(directory); }
    catch { return { sessions: [], reason: 'claude_session_catalog_unavailable', compatibility }; }
    const allowed = [];
    for (const row of rows) {
      const project = await claudeDirectory(row.cwd).catch(() => null);
      if (!project || directory && project !== directory || !permitted(context, project, row.sessionId)) continue;
      allowed.push(toSession(context, project, row));
    }
    return { sessions: allowed, compatibility, sdkVersion: report.version,
      bundledCliVersion: report.bundledCliVersion, runtimeReason: report.auth?.state === 'unavailable'
        ? CLAUDE_AUTH_FAILURE : report.executable.reason, auth: report.auth };
  }
  const taskIds = (request, context) => {
    const task = request.task;
    const boundary = task?.dispatch_boundary;
    if (task?.execution_source === 'pwa') {
      // The SDK's PWA turn remains directly controllable from the original UI.
      // The core correlates it through the exact fenced message, not the UI ID.
      const messageId = task.native_message_id || boundary?.message_id;
      const exact = boundary?.phase === 'submitting' && boundary.method === 'query'
        && boundary.thread_id === task.thread_id && messageId === boundary.message_id
        && boundary.request_id === task.native_request_id;
      return exact ? { messageId, requestId: task.native_request_id } : {};
    }
    const exactBoundary = boundary?.phase === 'submitting' && boundary.method === 'query'
      && boundary.request_id === task?.task_id && boundary.thread_id === task?.thread_id;
    const messageId = task?.native_message_id || (exactBoundary ? boundary.message_id : request.args?.native_message_id);
    if (task && (messageId && messageId !== task.task_id || task.native_request_id && task.native_request_id !== task.task_id
        || task.native_turn_id != null && task.native_turn_id !== messageId
        || task.cancel_native_turn_id != null && task.cancel_native_turn_id !== messageId))
      return { taskId: task.task_id };
    return { taskId: task?.task_id || context.taskId, messageId,
      requestId: task?.native_request_id || request.args?.operation_id };
  };
  const idsFor = (messageId, nativeRequestId) => ({
    ...(messageId ? { nativeMessageId: messageId, nativeTurnId: messageId } : {}),
    ...(nativeRequestId ? { nativeRequestId } : {}),
  });
  const submission = (binding, context, requestId, messageId, outcome, reason, source) => ({
    binding, ...idsFor(outcome === 'submitted' ? messageId : undefined, requestId), outcome, reason, source,
    operationId: context.operationId, clientRequestId: context.clientRequestId, idempotencyKey: context.idempotencyKey,
    observedAt: Date.now(), proof: evidence('submission', binding,
      idsFor(outcome === 'submitted' ? messageId : undefined, requestId)),
  });
  const appendTerminal = row => !!row?.native_result_id || row?.state === 'CANCELLED';
  const appendSubmission = (binding, id, row) => {
    const { state, original_native_message_id, disposition, native_result_id, user_message_uuids, native_turn_id } = row;
    const terminal = appendTerminal(row);
    const ids = { nativeMessageId: id, nativeRequestId: id, nativeTurnId: native_turn_id };
    return { binding, ...ids, outcome: terminal ? 'submitted' : 'unknown', operationId: id,
      ...(terminal ? {} : { reason: 'native_receipt_pending' }),
      nativeAppend: { state, original_native_message_id, ...(terminal && { disposition, native_result_id, user_message_uuids }) },
      proof: evidence('submission', binding, ids) };
  };
  const observation = (binding, messageId, value) => {
    const active = value.state === 'running' || value.state === 'waiting';
    const ids = idsFor(messageId, value.requestId);
    const pending = value.pending;
    const approval = value.approvalReceipt;
    return { state: value.state, binding, ...ids, reason: value.reason, output: value.output,
      error: value.error, errorCode: value.errorCode, observedAt: Date.now(),
      ...(value.state === 'failed' && value.errorCode === CLAUDE_AUTH_FAILURE && !value.accepted && { submissionFailed: true }),
      ...(pending ? { pendingRequest: { kind: pending.kind, requestId: pending.id,
        nativeToolUseId: pending.native.toolUseId, native: pending } } : {}),
      ...(active ? { activeTurn: idsFor(messageId) } : {}),
      proof: evidence('observation', binding, { ...ids, resultId: value.resultId, requestId: pending?.id,
        ...(value.errorCode === CLAUDE_AUTH_FAILURE && !value.accepted && { submissionMessageId: messageId }),
        approvalRequestId: approval?.requestId, approvalResultId: approval?.nativeResultId,
        approvalProgressId: approval?.nativeProgressId, approvalAssistantId: approval?.nativeAssistantId }),
      ...(value.terminalReason ? { terminalReason: value.terminalReason } : {}),
      ...(value.modelEvidence && { modelEvidence: value.modelEvidence }),
      ...(approval ? { approvalReceipt: approval } : {}),
      ...(value.accepted ? { accepted: true } : {}),
      ...(value.cancelToolReturned ? { cancelToolReturned: true } : {}),
      ...(value.cancelAcknowledged ? { cancelAcknowledged: true } : {}),
      ...(value.detached ? { detached: true } : {}),
    };
  };
  async function observe(binding, request, context) {
    const { taskId, messageId, requestId } = taskIds(request, context);
    if (!requestUuid(messageId)) return observation(binding, undefined, { state: 'unknown', reason: 'native_receipt_missing' });
    const exact = await checked(binding, context);
    const turn = state.find(exact, messageId, taskId);
    if (turn) {
      const snapshot = turn.snapshot();
      const approvalReceipt = turn.requests.get(request.task?.approval_response?.request_id)?.receipt;
      if (turn.accepted || snapshot.state !== 'unknown')
        return observation(exact, messageId, { ...snapshot, approvalReceipt, requestId,
          accepted: !!turn.accepted, cancelToolReturned: turn.cancelRequested && !turn.unfinishedApprovedTools().length,
          cancelAcknowledged: !!turn.cancelReceipt,
          detached: snapshot.state === 'unknown' && !!turn.released && !snapshot.resultId });
    }
    if (request.task && request.options?.terminalOnly !== true) {
      const recovered = await state.recover(exact, messageId, taskId);
      if (recovered) return observation(exact, messageId, recovered);
    }
    let accepted = false;
    let session;
    try {
      session = await driver.session.readSession(exact, { allowArchived: true });
      accepted = (await driver.session.readHistory(exact)).some(row => matchesUser(row, exact.threadId, messageId));
      if (accepted && turn && !turn.finished) {
        turn.accept('sdk_history');
        return observation(exact, messageId, { ...turn.snapshot(), requestId, accepted: true });
      }
    } catch (error) {
      if (error.kind === 'binding_mismatch') throw error;
    }
    const reason = request.task?.pending ? 'claude_pending_callback_not_live'
      : accepted ? 'claude_history_has_prompt_without_terminal_proof'
        : turn?.snapshot().reason || 'claude_exact_receipt_unavailable';
    const detached = !turn && request.task?.native_message_id === messageId
      && (!request.options?.occupancy || session && (await state.nativeOwner(exact)).state === 'clear'
        && !state.busy(exact.threadId));
    return observation(exact, accepted || detached ? messageId : undefined, { state: 'unknown', reason, detached, requestId });
  }

  function validate({ model, when, effort, fast, approval_mode: approvalMode }) {
    if (approvalMode && !appApprovalModes(definition.id).includes(approvalMode))
      throw new TaskAdapterError('unsupported', 'native_approval_mode_unsupported');
    if (when && !definition.task.submissionModes.includes(when))
      throw new TaskAdapterError('unsupported', 'native_operation_unsupported');
    if (model && !/^[A-Za-z\d._:-]{1,180}$/.test(model))
      throw new TaskAdapterError('definitely_not_applied', 'invalid_task_model');
    if (effort && !/^[a-z]{1,20}$/.test(effort) || fast && !['on', 'off'].includes(fast))
      throw new TaskAdapterError('definitely_not_applied', 'native_setting_not_available');
    return { model, effort, fast };
  }
  function action(action, binding, turn, context, outcome, ids, reason) {
    return { action, binding, outcome, reason, ...idsFor(turn.messageId, turn.requestId), requestId: ids.requestId,
      operationId: context.operationId, observedAt: Date.now(),
      proof: evidence(action, binding, { ...idsFor(turn.messageId, turn.requestId), ...ids }) };
  }
  async function prepare(binding, { task, options }, context, kind) {
    const exact = await checked(binding, context, true);
    const { taskId, messageId } = taskIds({ task }, context);
    if (!requestUuid(messageId) || !taskId) throw answerRejected();
    const turn = state.current(exact, messageId, taskId);
    if (!turn) throw new TaskAdapterError('temporarily_unavailable', 'claude_pending_callback_not_live');
    const prepared = state.prepareRequest(turn, options.request_id, kind, options.decision, options.answers);
    const native = prepared.request.snapshot.native;
    const stored = task.pending?.native;
    if (task.pending?.id !== options.request_id || task.pending?.kind !== kind
        || !stored || ['method', 'requestId', 'toolUseId', 'messageId', 'turnId', 'sessionId', 'fingerprint']
          .some(key => stored[key] !== native[key])) throw answerRejected();
    return { binding: exact, requestId: native.requestId, turn, prepared,
      ...(kind === 'permission' && options.decision === 'once' && {
        approvalPlan: { keepWaitingUntilConfirmed: true, turnId: messageId },
      }) };
  }
  async function answer(binding, { binding: exact, turn, prepared }, context, actionName) {
    const current = await checked(binding, context, true);
    if (current.projectPath !== exact.projectPath || current.threadId !== exact.threadId
        || current.deviceId !== exact.deviceId || context.taskId && turn.taskId !== context.taskId) throw answerRejected();
    const respond = actionName === 'approve' ? driver.control.approve : driver.control.answerQuestion;
    const { nativeResult: receipt } = await respond(exact, { turn, prepared, timeout: decisionTimeoutMs });
    const { id, native } = prepared.request.snapshot;
    return action(actionName, exact, turn, context, receipt ? 'confirmed' : 'acknowledged',
      { requestId: id, toolUseId: native.toolUseId, nativeResultId: receipt?.nativeResultId,
        nativeProgressId: receipt?.nativeProgressId, nativeAssistantId: receipt?.nativeAssistantId,
        sdkAnsweredRequestId: receipt?.sdkAnsweredRequestId,
        runningTurnId: receipt && state.current(current, turn.messageId, turn.taskId) === turn
          && turn.snapshot().state === 'running' ? turn.messageId : undefined },
      receipt ? undefined : 'claude_native_decision_unconfirmed');
  }

  return {
    contractVersion: TASK_ADAPTER_VERSION,
    scopedExecution: process.platform !== 'win32',
    async probeRuntime(context) {
      const catalog = await sessions(context);
      const unavailableReason = catalog.reason || catalog.runtimeReason;
      const available = !unavailableReason;
      const canQueue = available && catalog.sessions.length > 0;
      const canSteer = available && catalog.sessions.some(ref => state.appendTarget(ref, { allowOwnedTask: true }));
      const status = (value, reason) => ({ available: value, status: value ? 'supported' : 'temporarily_unavailable', reason });
      const authReason = catalog.auth?.error || unavailableReason || (catalog.auth?.state === 'ready' ? '' : 'claude_cli_auth_not_probed');
      return { app: definition.id, state: available ? 'ready' : 'unavailable', ready: available,
        observedAt: Date.now(), sessions: catalog.sessions, sdkVersion: catalog.sdkVersion,
        bundledCliVersion: catalog.bundledCliVersion, compatibility: [catalog.compatibility], auth: catalog.auth,
        reason: authReason,
        operations: {
          create_task: status(available, authReason),
          create_session: status(available, authReason),
          send: status(available && catalog.sessions.length > 0, authReason),
          queue: status(canQueue, canQueue ? '' : catalog.auth?.error || unavailableReason || 'native_session_not_confirmed'),
          steer: status(canSteer, canSteer ? '' : catalog.auth?.error || unavailableReason || 'claude_native_append_not_current'),
          cancel: status(false, unavailableReason || 'claude_exact_active_turn_required'),
          approve: status(false, unavailableReason || 'native_approval_not_current'),
        } };
    },

    async listSessions(context, query = {}) {
      scope(context, !!query.routing);
      const project = query.routing && await claudeDirectory(query.routing.project?.root);
      const catalog = await sessions(context, project);
      if (!query.routing) return catalog;
      if (catalog.reason || catalog.runtimeReason) return { sessions: [], route: { reason: catalog.reason || catalog.runtimeReason } };
      const { routing, free } = query;
      if (routing.when && !definition.task.submissionModes.includes(routing.when))
        return { sessions: [], route: { reason: 'native_operation_unsupported' } };
      const selected = ref => ({ sessions: [ref], route: {
        window_id: ref.windowId, thread_id: ref.threadId, sessionRoute: 'reused', reason: 'claude_sdk_session_reusable',
      } });
      const queueing = routing.when === 'queue';
      const explicitSettings = routing.model || routing.effort || routing.fast;
      let nativeModels, busyTarget;
      const loadModels = () => nativeModels ??= state.metadata(project).then(result => result.models, () => []);
      for (const ref of catalog.sessions) {
        if (ref.transportId !== transport || ref.session.busy && (!queueing || explicitSettings)
            || free && !free({ app: definition.id, threadId: ref.threadId, project: routing.project })) continue;
        const info = await driver.session.readSession(ref).catch(() => null);
        if (!info) continue;
        if (explicitSettings) {
          const history = await driver.session.readHistory(ref).catch(() => []);
          const user = history.findLast(row => row.type === 'user' && !row.isReplay
            && !(Array.isArray(row.message?.content) && row.message.content.length
              && row.message.content.every(block => block.type === 'tool_result')));
          if (!user || !requestUuid(user.uuid) || !matchesUser(user, ref.threadId, user.uuid)) continue;
          const assistant = history.findLast(row => row.type === 'assistant' && row.message?.model !== '<synthetic>');
          const previous = state.find(ref, user.uuid, user.uuid)?.snapshot()
            ?? await state.recover(ref, user.uuid, user.uuid);
          const proof = previous?.modelEvidence;
          if (previous?.state !== 'completed' || !proof || !assistant
              || assistant.uuid !== proof.assistant_uuid || assistant.message?.model !== proof.actual_model
              || history.lastIndexOf(assistant) < history.lastIndexOf(user)
              || routing.effort && routing.effort !== proof.submitted_settings?.effort
              || routing.fast && (routing.fast === 'on') !== proof.submitted_settings?.fast
              || routing.model && !matchesClaudeModel(routing.model, proof.actual_model,
                routing.model === proof.actual_model ? [] : await loadModels())) continue;
        }
        // The regular SDK submit fence rechecks native occupancy at delivery.
        if (!ref.session.busy && !await state.foreignWrite(ref, info)) return selected(ref);
        if (queueing && !explicitSettings) busyTarget ??= ref;
      }
      return busyTarget ? selected(busyTarget) : { sessions: [], route: { reason: 'no_reusable_session' } };
    },

    async readSession(binding, args, context) {
      const exact = await checked(binding, context);
      const info = await driver.session.readSession(exact, { allowArchived: true });
      const history = await driver.session.readHistory(exact);
      const busy = state.busy(exact.threadId) || (await state.nativeOwner(exact)).state === 'busy';
      scope(context, false);
      const before = args.before ? history.findIndex(row => row.uuid === args.before) : history.length;
      if (before < 0) throw new TaskAdapterError('binding_mismatch', 'native_history_cursor_invalid');
      const attachments = row => Array.isArray(row.message?.content) ? row.message.content.filter(block =>
        block?.type === 'image' || block?.type === 'document').map(block => ({ type: block.type, media_type: block.source?.media_type })) : [];
      const messages = history.slice(0, before).filter(row => ['user', 'assistant'].includes(row.type)
        && (contentText(row.message?.content).trim() || attachments(row).length));
      const recent = messages.slice(-Math.min(30, args.limit || 30));
      if (context.observeSession) {
        const turn = state.viewing(exact);
        const pending = turn?.snapshot().pending;
        context.observeSession({ workspace: exact.projectPath, waiting: pending?.kind === 'question' ? 'q:' : pending ? 'approval' : '',
          model: state.latest(exact)?.model || messages.findLast(row => row.type === 'assistant' && row.message?.model !== '<synthetic>')?.message?.model });
      }
      return { app: exact.app, window_id: exact.windowId, thread_id: exact.threadId, busy,
        ...(info?.archived && { archived: true }),
        messages: recent.map(row => {
          const media = attachments(row);
          return { role: row.type, text: contentText(row.message.content).slice(0, 8000), ...(media.length && { attachments: media }) };
        }),
        ...(messages.length > recent.length ? { next_before: recent[0].uuid } : {}) };
    },

    validateTask: validate,
    async planCreate(input, context) {
      scope(context, true);
      validate(input);
      const project = await claudeDirectory(input.project || input.project_path);
      const threadId = randomUUID();
      if (!permitted(context, project, threadId)) throw new TaskAdapterError('binding_mismatch', 'session_not_allowed');
      await driver.runtime.requireRuntime();
      return { input, binding: { ...bind(context, project, threadId), projectScope: input.project_scope } };
    },

    async createSession(plan, context) {
      const binding = await checked(plan.binding, context, true);
      const result = await driver.session.createSession(binding, {
        beforeCreate: async () => {
          context.auth?.authorizeDispatch?.();
          await context.auth?.beforeCreate?.();
        },
        onCreated: () => context.auth?.onCreated?.({ window_id: binding.windowId, thread_id: binding.threadId, transport }),
      });
      return { binding, outcome: result.outcome, persisted: result.nativeResult.persisted,
        observedAt: Date.now(), proof: result.proof };
    },

    async verifyBinding(binding, { preferred }, context) {
      const exact = await checked(binding, context, true);
      if (preferred && (preferred.thread_id !== exact.threadId || (preferred.window_id || undefined) !== exact.windowId))
        throw new TaskAdapterError('binding_mismatch', 'task_continuation_mismatch');
      const info = await driver.session.readSession(exact);
      return { binding: { ...exact,
        session: toSession(context, exact.projectPath, info).session },
        proof: evidence('binding', exact) };
    },

    async send(binding, args, context) {
      const exact = await checked(binding, context, true);
      validate(args);
      if (typeof args.message !== 'string' || Buffer.byteLength(args.message) > 16000
          || !args.message.trim() && !args.attachments?.length && !args.file_references?.length)
        throw new TaskAdapterError('definitely_not_applied', 'invalid_task_prompt');
      const requestId = args.operation_id || context.idempotencyKey;
      if (!requestUuid(requestId) || context.taskId && context.taskId !== requestId)
        throw new TaskAdapterError('binding_mismatch', 'native_submit_identity_mismatch');
      // The existing Core task id or raw operation UUID is also a valid stable
      // SDK user UUID. Its reuse is for readback only.
      const messageId = requestId;
      const created = args.created_session;
      if (created && (created.thread_id !== exact.threadId || (created.window_id || undefined) !== exact.windowId ||
          created.project !== exact.projectPath || created.app !== exact.app || created.transport !== transport ||
          created.task_id !== context.taskId)) throw new TaskAdapterError('binding_mismatch', 'native_creation_identity_mismatch');
      const projectEdits = args.new_task_approval_mode === CLAUDE_PROJECT_EDITS;
      if (projectEdits && (!created || !context.auth?.authorizeDispatch))
        throw new TaskAdapterError('definitely_not_applied', 'native_approval_mode_unsupported');
      const authorizeProjectEdit = projectEdits ? () => {
        scope(context, true);
        context.auth.authorizeDispatch();
        return permitted(context, exact.projectPath, exact.threadId);
      } : undefined;
      const content = await driver.files.prepareContent(exact, args.message, args);
      const stored = claudeSettings.get(exact.threadId);
      const model = args.model || stored.model;
      const effort = args.effort || (model === stored.model ? stored.effort : undefined);
      const fast = args.fast ? args.fast === 'on' : model === stored.model ? stored.fast : undefined;
      if (args.effort || args.fast) await state.checkSettings(exact.projectPath, { model, effort, fast });
      const { nativeResult: turn } = await driver.submission.send(exact, {
        mode: 'start',
        native: {
          requestId, messageId, taskId: context.taskId, prompt: args.message, content, model, effort, fast,
          sessionDefaultModel: stored.model, created: Boolean(created), authorizeProjectEdit, scopedTask: args.native_scope, beforeSubmit: () => {
            scope(context, true);
            context.auth?.authorizeDispatch?.();
            context.auth?.beforeAction?.();
            return context.auth?.beforeSubmit?.({ threadId: exact.threadId, requestId, method: 'query', messageId });
          }
        },
      });
      const { outcome } = await driver.submission.readReceipt(turn, ackTimeoutMs, { tolerateReadError: true });
      const accepted = outcome === 'submitted';
      if (turn.finished?.errorCode === CLAUDE_AUTH_FAILURE) {
        return { ...submission(exact, context, requestId, messageId, accepted ? 'submitted' : 'unknown', CLAUDE_AUTH_FAILURE, turn.accepted),
          failure: { code: CLAUDE_AUTH_FAILURE, message: turn.finished.error } };
      }
      return submission(exact, context, requestId, messageId, accepted ? 'submitted' : 'unknown',
        accepted ? undefined : turn.finished?.reason === 'session_busy_or_waiting'
          ? 'session_busy_or_waiting' : 'native_receipt_pending', turn.accepted);
    },

    async steer(binding, args, context) {
      const exact = await checked(binding, context, true);
      const id = args.operation_id;
      if (context.taskId || !requestUuid(id) || id !== context.operationId || typeof context.auth?.beforeSubmit !== 'function'
          || args.attachments?.length || args.file_references?.length)
        throw new TaskAdapterError('unsupported', 'native_operation_unsupported');
      if (!args.message?.trim() || Buffer.byteLength(args.message) > 16000)
        throw new TaskAdapterError('definitely_not_applied', 'invalid_task_prompt');
      const result = Promise.withResolvers();
      await driver.submission.send(exact, {
        mode: 'steer',
        native: {
          id, text: args.message, allowOwnedTask: true,
          beforeSubmit: async original => {
            scope(context, true);
            context.auth.authorizeDispatch?.();
            await context.auth.beforeSubmit({ threadId: exact.threadId, requestId: id, messageId: id, originalNativeMessageId: original });
            beginNativeAppend(exact, id, original, args.message, { mcp: true });
          },
          update: change => {
            const row = updateNativeAppend(exact, id, change);
            if (appendTerminal(row) || row.state === 'UNKNOWN') result.resolve(row);
          }
        },
      });
      let timer;
      try {
        const row = await Promise.race([result.promise, new Promise(resolve => {
          timer = setTimeout(() => resolve(readMcpNativeAppend(exact, id)), Math.min(timing('claude_append_wait'), ackTimeoutMs));
        })]);
        return appendSubmission(exact, id, row);
      } finally { clearTimeout(timer); }
    },

    readProgress: observe,
    async reconcile(binding, request, context) {
      if (request.task) return observe(binding, request, context);
      const requestId = request.args?.operation_id;
      if (!requestUuid(requestId)) return null;
      if (request.args.when === 'now') {
        const exact = await checked(binding, context);
        const row = readMcpNativeAppend(exact, requestId);
        return appendTerminal(row) ? appendSubmission(exact, requestId, row) : null;
      }
      const current = await observe(binding, { args: { ...request.args, native_message_id: requestId } }, context);
      return current.accepted ? submission(current.binding, context, requestId, requestId, 'submitted', undefined, 'sdk_readback') : null;
    },

    async prepareCancel(binding, { task }, context) {
      const exact = await checked(binding, context, true);
      const { taskId, messageId } = taskIds({ task }, context);
      const turn = requestUuid(messageId) && taskId && state.current(exact, messageId, taskId);
      if (!state.canInterrupt(turn))
        return { binding: exact, supported: false, reason: 'cannot_prove_active_native_turn_for_cancel' };
      return { binding: exact, supported: true,
        native: { native: exact.threadId, transport, turnId: messageId, messageId } };
    },

    async cancel(binding, { task, options }, context) {
      const exact = await checked(binding, context, true);
      const { taskId, messageId } = taskIds({ task }, context);
      const prepared = options.binding;
      const turn = requestUuid(messageId) && taskId && state.current(exact, messageId, taskId);
      if (!turn || prepared?.native !== exact.threadId || prepared.transport !== transport ||
          prepared.turnId !== messageId || prepared.messageId !== messageId)
        throw new TaskAdapterError('binding_mismatch', 'native_cancel_turn_changed');
      const interruption = driver.control.cancel(exact, { turn });
      const waiting = () => !turn.finished && !turn.closedByRelay && turn.unfinishedApprovedTools().length > 0;
      const receipt = await Promise.race([interruption, nextTick()]);
      const outcome = receipt?.outcome === 'submitted' ? 'acknowledged' : 'unknown';
      return { ...action('cancel', exact, turn, context, outcome, {},
        outcome === 'unknown' ? 'native_cancel_receipt_unconfirmed' : undefined),
        ...((!receipt || outcome === 'acknowledged') && waiting()
          && { cancelWaiting: { reason: 'native_tool_exit', detail: '等待工具结束' } }) };
    },

    verifyCancel: observe,
    prepareApproval: (binding, request, context) => prepare(binding, request, context, 'permission'),
    prepareQuestion: (binding, request, context) => prepare(binding, request, context, 'question'),
    approve: (binding, prepared, context) => answer(binding, prepared, context, 'approve'),
    answerQuestion: (binding, prepared, context) => answer(binding, prepared, context, 'answer'),
    subscribeSignals: (_context, notify) => driver.events.subscribe((binding, nativeMessageId, terminal) => notify({
      app: binding.app, binding,
      nativeMessageId, captureLocal: true, changed: true, terminal,
    })),

    async enqueue(binding, args, context) {
      const exact = await checked(binding, context, true);
      if (!context.auth?.queueClient || args.attachments?.length || args.file_references?.length)
        throw new TaskAdapterError('unsupported', 'native_operation_unsupported');
      await driver.session.readSession(exact);
      scope(context, true);
      const { nativeResult: row } = await driver.submission.send(exact, {
        mode: 'queue', native: { id: args.operation_id, text: args.message, client: context.auth.queueClient },
      });
      return { ...row, queue_id: row.id, queued: row.state === 'QUEUED', thread_id: exact.threadId };
    },
    readQueueCancellation,
    async readQueue(binding, _args, context) {
      const exact = await checked(binding, context);
      return { queue: 'ra_next_turn', items: driver.submission.readQueue(exact) };
    },
    async queueAction(binding, args, context) {
      const exact = await checked(binding, context, args.queue_action !== 'read');
      return driver.submission.queueAction(exact, args.queue_id, args.queue_action, args.text);
    },
    async readSettings(binding, args, context) {
      const exact = await checked(binding, context);
      await driver.session.readSession(exact);
      return driver.settings.readSettings(exact, args.kind);
    },
    async updateSettings(binding, args, context) {
      const exact = await checked(binding, context, true);
      await driver.session.readSession(exact);
      const { nativeResult: result } = await driver.settings.updateSettings(exact, args.kind, args.value, () => {
        scope(context, true);
        context.auth?.authorizeDispatch?.();
      }, { applyLive: false });
      return { ...result, state: 'CONFIRMED', applies_to: 'next_submission' };
    },
    async manageSession(binding, args, context) {
      const exact = await checked(binding, context, args.action !== 'session_actions');
      if (args.action === 'session_actions') {
        await driver.session.readSession(exact);
        return driver.session.manageSession(exact, { action: 'actions' });
      }
      const name = args.session_action;
      if (args.up_to_message_id && name !== 'fork')
        throw new TaskAdapterError('definitely_not_applied', 'invalid_claude_fork_boundary');
      function authorizeFork() {
        scope(context, true);
        context.auth?.authorizeDispatch?.();
      }
      async function authorizeMutation() {
        await checked(binding, context, true);
        context.auth?.authorizeDispatch?.();
      }
      const { nativeResult } = await driver.session.manageSession(exact, {
        action: name, title: (args.name || '').trim(), upToMessageId: args.up_to_message_id,
        authorize: name === 'fork' ? authorizeFork : authorizeMutation,
        allowChild: id => permitted(context, exact.projectPath, id),
      });
      return nativeResult;
    },
  };
}
