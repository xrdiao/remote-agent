import { isAcpQueuePredecessor } from '../../shared/persistent-prompt-queue.mjs';
import { selectBackendTaskSession } from '../../../agent/task-routing.mjs';
import { nativeDefaultApproval } from '../../../agent/new-task-approval.mjs';
import { workspaceAllowsSession } from '../../../agent/task-workspace.mjs';
import { evidence, TASK_ADAPTER_VERSION, taskBinding } from '../../../agent/task-adapter.mjs';
import { compatibilitySnapshot } from '../../compatibility.mjs';
import { acpError } from '../../shared/acp-stdio-client.mjs';
import { mergeAcpCapabilities } from '../../shared/acp-capabilities.mjs';
import { acpPendingPermission, acpPermissionOptions, acpTaskQuestion, acpWaiting,
  prepareAcpTaskQuestion, validateAcpTaskPermission } from '../../shared/acp-elicitation.mjs';
import { acpTaskQuestionObservation, answerAcpTaskQuestion } from '../../shared/acp-task-questions.mjs';
import { GROK_TRANSPORT, GROK_WINDOW, requestIdValue } from './client.mjs';
import { createGrokDriver, grokTurnIds, unsupportedGrok } from './driver.mjs';
import { grokQueue } from './queue.mjs';
import { grokAcp, grokBinding, grokProject, grokText, isGrokThread } from './state.mjs';

const app = 'cursor';
const fail = (kind, code) => { throw acpError(kind, code); };
const idOf = context => typeof context.device === 'string' ? context.device : context.device?.id;
const scope = context => String(context.auth?.scope || '').split(/\s+/);
const idsFor = turn => ({ ...grokTurnIds(turn), generationId: turn.client.generation });
const limited = { available: false, status: 'unsupported', reason: 'native_operation_unsupported' };
const support = { available: true, status: 'supported', reason: 'native_interface_present' };
const editorLimit = { available: false, status: 'unsupported', reason: 'grok_build_remote_debugging_disabled' };
const missing = new Set(['grok_acp_executable_unavailable', 'grok_acp_executable_path_invalid', 'grok_acp_handshake_failed',
  'grok_acp_authentication_required', 'grok_acp_connection_closed', 'grok_acp_protocol_unsupported',
  'grok_acp_request_failed', 'grok_acp_receipt_invalid', 'grok_acp_receipt_timeout']);

function pendingPermission(turn, request = acpPendingPermission(turn)) {
  if (!request) return;
  const ids = idsFor(turn);
  const options = acpPermissionOptions(request).map(option => option.optionId);
  return { kind: 'permission', requestId: request.id, native: {
    id: request.id, command: request.command, action: request.title, permission: request.title,
    options, ...(!options.length && { reason: 'native_permission_option_not_once' }),
    native: { requestId: request.id, rpcRequestId: request.wireId, toolUseId: request.toolId, messageId: ids.nativeMessageId,
      turnId: ids.nativeTurnId, generationId: ids.generationId, sessionId: turn.binding.threadId },
  } };
}

function submission(binding, turn, outcome) {
  const ids = idsFor(turn), pending = acpTaskQuestion(turn, ids) || pendingPermission(turn);
  return { binding, ...ids, outcome, reason: turn.reason,
    proof: evidence('submission', binding, { ...ids, requestId: pending?.requestId }),
    nativeSubmitObservation: { receipt_id_kind: 'acp_request', native_prompt_id: turn.resultId },
    ...(pending && { pendingRequest: pending }),
    ...(turn.state === 'failed' && { failure: { code: turn.reason, message: turn.reason } }),
  };
}

export function createGrokTask({ runtime = grokAcp, driver = createGrokDriver(runtime), queue = grokQueue,
  allowWorkspace = workspaceAllowsSession } = {}) {
  const allowed = (context, row) => allowWorkspace(row) && (context.auth?.allowSession?.(row) ?? context.allowSession?.(row) ?? true);

  function authorize(binding, context, write) {
    if (write && !scope(context).includes('ra:control')) fail('definitely_not_applied', 'scope_required');
    context.assertDevice?.();
    const row = { app, threadId: binding.threadId, workspace: binding.projectPath, host: '' };
    if (binding.app !== app || binding.transportId !== GROK_TRANSPORT || binding.windowId !== GROK_WINDOW
        || binding.deviceId !== idOf(context) || !binding.projectPath || !allowed(context, row))
      fail('binding_mismatch', 'native_project_context_mismatch');
  }

  async function checked(binding, context, write) {
    if (binding.app !== app || binding.transportId !== GROK_TRANSPORT || binding.windowId !== GROK_WINDOW
        || binding.deviceId !== idOf(context)) fail('binding_mismatch', 'binding_mismatch');
    if (!binding.projectPath) {
      const row = (await driver.session.listSessions()).find(row => row.id === binding.threadId);
      if (!row) fail('binding_mismatch', 'native_session_missing');
      binding = { ...binding, projectPath: row.cwd };
    }
    authorize(binding, context, write);
    return binding;
  }
  const forWrite = (binding, context) => () => {
    authorize(binding, context, true);
    return context.auth?.authorizeDispatch?.();
  };

  const ref = (context, row) => {
    const active = runtime.active.get(row.id);
    return { ...grokBinding(idOf(context), row.cwd, row.id), session: { title: row.title || 'Grok',
      transport: GROK_TRANSPORT, routeReason: active ? 'grok_acp_writer' : 'grok_acp_directory',
      busy: !!active && !active.terminal, waiting: acpWaiting(active).waiting, statusKnown: !!active, updated: row.updatedAt,
    } };
  };

  function owned(binding, task, context) {
    authorize(binding, context, true);
    const turn = runtime.find(binding, task?.task_id);
    if (task?.device !== idOf(context) || task.native_request_id !== task.task_id || !turn?.accepted || !runtime.owns(turn)
        || task.native_message_id !== turn.requestId || task.native_turn_id !== turn.requestId || task.native_generation_id !== turn.client.generation)
      fail('binding_mismatch', 'native_turn_changed');
    return turn;
  }

  async function observe(binding, request, context) {
    binding = await checked(binding, context, false);
    const { task, args } = request;
    const id = task?.native_request_id || task?.task_id || args?.operation_id;
    const turn = runtime.find(binding, id);
    if (!turn) {
      const row = await driver.session.readSession(binding).catch(() => null);
      // History replay contains no original prompt stopReason. Do not
      // convert a partial reply into a confirmed terminal result.
      return { binding, state: 'unknown', reason: 'grok_acp_original_receipt_unavailable', dispatchLiveness: row ? 'idle' : 'gone',
        proof: evidence('observation', binding) };
    }
    const ids = idsFor(turn), pending = acpTaskQuestion(turn, ids) || pendingPermission(turn);
    return { binding, ...ids, accepted: turn.accepted, state: pending ? 'waiting' : turn.state,
      ...(turn.accepted && !turn.terminal && { activeTurn: ids }),
      ...(pending && { pendingRequest: pending }), output: turn.output, reason: turn.reason,
      errorCode: turn.state === 'failed' ? turn.reason : undefined, error: turn.state === 'failed' ? turn.reason : undefined,
      submissionFailed: turn.state === 'failed' && !turn.accepted,
      dispatchLiveness: turn.state === 'unknown' && turn.terminal ? 'gone' : undefined,
      proof: evidence('observation', binding, { ...ids, requestId: pending?.requestId, resultId: turn.resultId,
        ...(turn.state === 'failed' && !turn.accepted && { submissionMessageId: id }) }),
      ...acpTaskQuestionObservation(turn, task, binding, ids, pending),
    };
  }

  return {
    contractVersion: TASK_ADAPTER_VERSION,
    async probeRuntime(context) {
      const native = await driver.runtime.probe();
      const unavailable = { available: false, status: 'temporarily_unavailable', reason: native.reason };
      const actions = Object.fromEntries(['list_sessions','read_history','create_session','create_task','send','queue',
        'cancel','approve','question','read_settings','write_settings','manage_session','close'].map(name => [name, native.available ? support : unavailable]));
      Object.assign(actions, { steer: limited, archive: limited, fast: limited, attachments: limited,
        effort: native.available ? support : unavailable, editor_sessions: editorLimit, shared_session_directory: { ...limited, reason: 'grok_native_session_stores_separate' } });
      const compatibility = { ...compatibilitySnapshot(app, GROK_TRANSPORT, { versions: { cli: native.version }, acpDiagnostic: native.acpDiagnostic,
        actions, reason: native.reason || 'native_interface_not_observed' }),
        protected: native.protected, protocol_version: native.protocolVersion,
        support_boundaries: { editor_sessions: editorLimit, history_assistant_ids: 'not_reported_by_native_acp' },
      };
      const sessions = native.available ? (await this.listSessions(context).catch(() => ({ sessions: [] }))).sessions : [];
      return { ...native, actions, sessions, compatibility };
    },
    async listSessions(context, query = {}) {
      context.assertDevice?.();
      if (query.routing && !scope(context).includes('ra:control')) fail('definitely_not_applied', 'scope_required');
      const project = query.routing?.project?.root || query.project_path;
      let unavailable;
      const rows = await driver.session.listSessions(project).catch(error => {
        if (!missing.has(error.code)) throw error;
        unavailable = error.code;
        return [];
      });
      const sessions = rows.filter(row => allowed(context, { app, workspace: row.cwd, threadId: row.id, host: '' }))
        .map(row => ref(context, row));
      if (!query.routing) return { sessions };
      return selectBackendTaskSession(query, sessions, row => {
        const active = runtime.active.get(row.threadId);
        const config = active?.config || runtime.fresh.get(row.threadId)?.config || runtime.routingConfig?.(row.threadId, row.projectPath);
        return { statusKnown: true, queuePredecessor: !!queue.list?.(row)?.some(isAcpQueuePredecessor),
          model: config?.model?.value, effort: config?.effort?.value };
      }, unavailable);
    },
    async planCreate(input, binding, context) {
      const exact = { ...binding, windowId: GROK_WINDOW };
      authorize(exact, context, true);
      if (input.fast) unsupportedGrok();
      if (await grokProject(exact.projectPath) !== exact.projectPath) fail('binding_mismatch', 'native_project_context_mismatch');
      const state = await driver.runtime.probe();
      if (!state.available) fail('temporarily_unavailable', state.reason);
      return { input, binding: exact };
    },
    createSession({ binding }, context) {
      return driver.session.createSession(binding, {
        async beforeCreate() { await forWrite(binding, context)(); await context.auth?.beforeCreate?.(); },
        onCreated(exact) {
          return context.auth?.onCreated?.({ window_id: exact.windowId, thread_id: exact.threadId, transport: GROK_TRANSPORT });
        },
      });
    },
    async verifyBinding(binding, _request, context) {
      const exact = await checked(binding, context, true);
      await driver.session.readSession(exact);
      return { binding: exact, proof: evidence('binding', exact) };
    },
    async readSession(binding, args, context) {
      const exact = await checked(binding, context, false);
      const { rows, config } = await driver.session.readHistory(exact);
      context.assertDevice?.();
      context.observeSession?.({ workspace: exact.projectPath, model: config?.model?.value,
        waiting: acpWaiting(runtime.active.get(exact.threadId)).waiting });
      const end = args.before ? rows.findIndex(row => row.id === args.before) : rows.length;
      if (end < 0) fail('binding_mismatch', 'history_cursor_expired');
      const start = Math.max(0, end - (args.limit || 30));
      return { app, window_id: exact.windowId, thread_id: exact.threadId, transport: GROK_TRANSPORT,
        busy: !!runtime.active.get(exact.threadId) && !runtime.active.get(exact.threadId).terminal,
        history_status: 'available', ...(start > 0 && { next_before: rows[start].id }),
        messages: rows.slice(start, end).map(row => ({
          id: row.id, ...(row.nativeId ? {} : { id_kind: 'ra_display' }), role: row.role, text: grokText(row.blocks).slice(0, 8000),
          ...(row.tool && { tool: { id: row.tool.toolCallId, status: row.tool.status, title: row.tool.title } }),
          ...(row.blocks.some(block => block.type === 'image') && {
            attachments: row.blocks.filter(block => block.type === 'image').map(block => ({ type: 'image', mime_type: block.mimeType })),
          }),
        })) };
    },
    async send(binding, args, context) {
      const exact = await checked(binding, context, true);
      if (args.when === 'now' || args.fast || args.attachments?.length || args.file_references?.length) unsupportedGrok();
      const id = args.operation_id;
      if (!requestIdValue(id) || context.taskId && context.taskId !== id) fail('binding_mismatch', 'native_submit_identity_mismatch');
      if (typeof args.message !== 'string' || !args.message.trim()) fail('definitely_not_applied', 'invalid_task_prompt');
      if (args.when === 'queue') {
        if (context.taskId || !context.auth?.queueClient) unsupportedGrok();
        await driver.session.readSession(exact);
        const item = queue.enqueue(exact, { requestId: id, text: args.message, client: context.auth.queueClient });
        const ids = { nativeRequestId: id, nativeQueueId: item.id };
        return { binding: exact, ...ids, outcome: 'submitted', queued: true, proof: evidence('queue', exact, ids) };
      }
      const created = args.created_session;
      if (created && (created.task_id !== context.taskId || created.thread_id !== exact.threadId || created.project !== exact.projectPath))
        fail('binding_mismatch', 'native_creation_identity_mismatch');
      const approval = created && nativeDefaultApproval(exact.threadId, args.new_task_approval_mode);
      if (approval) context.auth?.onApprovalInitialization?.(approval);
      const { nativeResult, outcome } = await driver.submission.send(exact, { mode: 'start', native: {
        requestId: id, model: args.model, effort: args.effort, content: [{ type: 'text', text: args.message }],
        authorize: forWrite(exact, context),
        async beforeSubmit() {
          await forWrite(exact, context)();
          await context.auth?.beforeAction?.();
          await context.auth?.beforeSubmit?.({ requestId: id, threadId: exact.threadId, method: 'session/prompt', messageId: id });
        },
      } });
      return { ...submission(exact, nativeResult, outcome), approvalInitialization: approval };
    },
    readProgress: observe,
    verifyCancel: observe,
    async reconcile(binding, request, context) {
      if (request.task) return observe(binding, request, context);
      const exact = await checked(binding, context, false);
      const turn = runtime.find(exact, request.args?.operation_id);
      return turn?.accepted ? submission(exact, turn, 'submitted') : null;
    },
    async prepareCancel(binding, { task }, context) {
      const turn = owned(binding, task, context);
      return { binding, supported: true, native: { native: turn.client.generation, generationId: turn.client.generation,
        transport: GROK_TRANSPORT, turnId: turn.requestId } };
    },
    async cancel(binding, { task, options }, context) {
      const turn = owned(binding, task, context), guard = options.binding, ids = idsFor(turn);
      if (guard?.native !== ids.generationId || guard.generationId !== ids.generationId
          || guard.transport !== GROK_TRANSPORT || guard.turnId !== ids.nativeTurnId)
        fail('binding_mismatch', 'native_cancel_turn_changed');
      await driver.control.cancel(binding, { turn });
      return { binding, ...ids, action: 'cancel', outcome: 'acknowledged', proof: evidence('cancel', binding, ids) };
    },
    async prepareApproval(binding, { task, options }, context) {
      const turn = owned(binding, task, context), permission = acpPendingPermission(turn);
      const pending = pendingPermission(turn, permission);
      if (turn.client !== runtime.client) fail('binding_mismatch', 'native_approval_not_current');
      validateAcpTaskPermission(task, options, pending, permission, fail);
      return { binding, turn, permission, requestId: pending.requestId, decision: options.decision,
        approvalPlan: { keepWaitingUntilConfirmed: true, turnId: turn.requestId } };
    },
    async approve(binding, ready, context) {
      await forWrite(binding, context)();
      if (ready.turn.client !== runtime.client || ready.turn.pending.get(ready.requestId) !== ready.permission)
        fail('binding_mismatch', 'native_approval_not_current');
      const request = await driver.control.approve(binding, ready), ids = idsFor(ready.turn);
      return { binding, action: 'approve', outcome: request.nativeProgressId ? 'confirmed' : 'acknowledged', requestId: request.id,
        proof: evidence('approve', binding, { ...ids, requestId: request.id, toolUseId: request.toolId,
          nativeProgressId: request.nativeProgressId,
          ...(!ready.turn.pending.size && runtime.owns(ready.turn) && { runningTurnId: ids.nativeTurnId }) }) };
    },
    steer: unsupportedGrok,
    prepareQuestion(binding, { task, options }, context) {
      const turn = owned(binding, task, context);
      return prepareAcpTaskQuestion(binding, turn, idsFor(turn), task, options, fail);
    },
    async answerQuestion(binding, ready, context) {
      await forWrite(binding, context)();
      if (!runtime.owns(ready.turn)) fail('binding_mismatch', 'native_approval_not_current');
      return answerAcpTaskQuestion(runtime, binding, ready, idsFor(ready.turn));
    },
    subscribeSignals: (_context, notify) => driver.events.subscribe((binding, turn, terminal) =>
      notify({ app, binding, nativeMessageId: turn?.accepted ? turn.requestId : undefined, changed: true, terminal })),
    async readSettings(binding, args, context) {
      return driver.settings.readSettings(await checked(binding, context, false), args.kind).then(setting => ({ ...setting, applies: 'requires_idle' }));
    },
    async updateSettings(binding, args, context) {
      const exact = await checked(binding, context, true);
      return { ...await driver.settings.updateSettings(exact, args.kind, args.value, forWrite(exact, context)), state: 'CONFIRMED', applies: 'requires_idle' };
    },
    async manageSession(binding, args, context) {
      const exact = await checked(binding, context, args.action !== 'session_actions');
      return driver.session.manageSession(exact, { action: args.action === 'session_actions' ? 'actions' : args.session_action,
        authorize: forWrite(exact, context) });
    },
    async readQueue(binding, _args, context) {
      const exact = await checked(binding, context, false);
      return { app, thread_id: exact.threadId, window_id: exact.windowId, queued: queue.list(exact), capabilities: queue.capabilities };
    },
    async queueAction(binding, args, context) {
      const exact = await checked(binding, context, args.queue_action !== 'read');
      const row = queue.action(exact, args.queue_id, args.queue_action, args.text);
      return args.queue_action === 'clear' ? row : { ...row, queue_id: row.id, queued: row.state === 'QUEUED' };
    },
  };
}

export function withGrokTask(definition, window, backend = createGrokTask()) {
  const route = binding => {
    const acp = binding.transportId === GROK_TRANSPORT;
    if (binding.threadId && acp !== isGrokThread(binding.threadId))
      fail('binding_mismatch', 'binding_mismatch');
    return acp ? backend : window;
  };
  const operations = ['readSession','verifyBinding','send','steer','readProgress','reconcile','prepareCancel','cancel','verifyCancel',
    'prepareApproval','approve','prepareQuestion','answerQuestion','readSettings','updateSettings','manageSession','readQueue','queueAction'];
  const byBinding = Object.fromEntries(operations.map(name => [name, (binding, ...args) => route(binding)[name](binding, ...args)]));
  return {
    ...window, ...byBinding,
    planCreate(input, context) {
      const binding = taskBinding(definition, context.device, input);
      return route(binding) === backend ? backend.planCreate(input, binding, context) : window.planCreate(input, context);
    },
    createSession(plan, context) { return route(plan.binding).createSession(plan, context); },
    async listSessions(context, query = {}) {
      if (query.routing) return backend.listSessions(context, query);
      const native = await backend.listSessions(context, query);
      const desktop = await window.listSessions(context, query);
      return { sessions: [...native.sessions, ...desktop.sessions.filter(row => row.transportId !== GROK_TRANSPORT)] };
    },
    async probeRuntime(context) {
      if (context.legacyCursorSessions) return window.probeRuntime(context);
      const [legacy, native] = await Promise.all([window.probeRuntime(context), backend.probeRuntime(context)]);
      const desktopCompatibility = legacy.compatibility || [];
      return { ...mergeAcpCapabilities(legacy, native, { app, transport: GROK_TRANSPORT, address: GROK_WINDOW,
        desktopTransport: definition.task.transports.window }),
        compatibility: [...desktopCompatibility, native.compatibility,
          ...(!desktopCompatibility.length && legacy.legacy && !legacy.legacy.service_available ? [
            compatibilitySnapshot(app, definition.task.transports.window, { reason: 'native_window_not_ready' }),
          ] : [])] };
    },
    async subscribeSignals(context, notify) {
      const stopWindow = await window.subscribeSignals(context, notify);
      const stopBackend = backend.subscribeSignals(context, notify);
      return () => { stopWindow?.(); stopBackend(); };
    },
  };
}
