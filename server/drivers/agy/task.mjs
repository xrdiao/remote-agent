import { TaskAdapterError, evidence, taskBinding, TASK_ADAPTER_VERSION } from '../../integrations/ra-mcp/task-adapter.mjs';
import { workspaceAllowsSession } from '../../integrations/ra-mcp/workspace.mjs';
import { nativeDefaultApproval } from '../../agent/new-task-approval.mjs';
import { AGY, AGY_TRANSPORT, agy, agyDirectory, idValue, unsupported, rejectUnsupported } from './state.mjs';
import { createAgyDriver, turnIds } from './driver.mjs';
import { historyAttachments } from './content.mjs';
import { agyMcpAvailable } from './fusion-mcp.mjs';
import { agyQueue } from './queue.mjs';
import { agyDesktopOperations } from './desktop/task.mjs';
import { DESKTOP } from './desktop/runtime.mjs';
import { compatibilitySnapshot, warnCompatibility } from '../compatibility.mjs';
import { acpTaskQuestion, acpWaiting, prepareAcpTaskQuestion } from '../shared/acp-elicitation.mjs';
import { acpTaskQuestionObservation, answerAcpTaskQuestion } from '../shared/acp-task-questions.mjs';

const reject = (kind, code) => { throw new TaskAdapterError(kind, code); };
const deviceId = context => typeof context.device === 'string' ? context.device : context.device?.id;

function currentPending(turn, ids) {
  const [request] = turn.pending.values();
  if (turn.pending.size !== 1 || request.kind === 'question') return undefined;
  return {
    id: request.id, command: request.command, kind: 'permission', action: request.title, permission: request.title,
    options: request.options.filter(row => ['allow_once', 'reject_once'].includes(row.kind)).map(row => row.name),
    native: { requestId: request.requestId, toolUseId: request.toolUseId,
      messageId: ids.nativeMessageId, turnId: ids.nativeTurnId, sessionId: turn.binding.threadId },
  };
}

function createAgyAcpTaskAdapter(definition, { runtime = agy, driver = createAgyDriver(runtime, agyQueue), allowWorkspace = workspaceAllowsSession } = {}) {
  const bind = (context, row) => taskBinding(definition, context.device, row);
  const allowed = (context, projectPath, threadId) => {
    const row = { app: AGY, workspace: projectPath, threadId, host: '' };
    return allowWorkspace(row) && (context.auth?.allowSession?.(row) ?? context.allowSession?.(row) ?? true);
  };
  function authorize(context, write) {
    if (write && !String(context.auth?.scope || '').split(/\s+/).includes('ra:control'))
      reject('definitely_not_applied', 'write_scope_required');
    context.assertDevice?.();
  }
  async function checked(binding, context, write) {
    authorize(context, write);
    if (binding.app !== AGY || binding.transportId !== AGY_TRANSPORT || binding.deviceId !== deviceId(context)
        || binding.windowId || !idValue(binding.threadId) || await agyDirectory(binding.projectPath) !== binding.projectPath
        || !allowed(context, binding.projectPath, binding.threadId))
      reject('binding_mismatch', 'native_project_context_mismatch');
    return binding;
  }
  const info = row => ({ title: row.title || '', busy: runtime.active.has(row.sessionId),
    waiting: acpWaiting(runtime.active.get(row.sessionId)).waiting, updated: row.updatedAt, transport: AGY_TRANSPORT, routeReason: 'native_acp_session' });
  const session = (context, row) => ({ ...bind(context, { project: row.cwd, threadId: row.sessionId }), session: info(row) });
  const response = (binding, turn, outcome) => {
    const ids = turn.accepted ? turnIds(turn) : { nativeRequestId: turn.requestId };
    const permission = turn.accepted && currentPending(turn, ids);
    const pending = acpTaskQuestion(turn, ids) || (permission && { kind: 'permission', requestId: permission.id, native: permission });
    return {
      binding, ...ids, outcome, observedAt: Date.now(), proof: evidence('submission', binding, { ...ids, requestId: pending?.requestId }),
      nativeSubmitObservation: { receipt_id_kind: 'acp_request',
        ...(turn.nativeMessageId && { observed_message_id: turn.nativeMessageId }) },
      ...(turn.reason && { reason: turn.reason }),
      ...(pending && { pendingRequest: pending }),
      ...(turn.state === 'failed' && { failure: { code: turn.reason,
        message: turn.reason === 'agy_authentication_failed' ? 'Antigravity CLI 尚未登录' : 'Antigravity 拒绝了原生请求' } }),
    };
  };
  const validate = input => {
    if (input.fast || input.when === 'now') throw unsupported();
    return { model: input.model };
  };

  async function observe(binding, request, context) {
    const exact = await checked(binding, context);
    const task = request.task;
    const requestId = task?.native_request_id || task?.dispatch_boundary?.request_id || request.args?.operation_id;
    const turn = idValue(requestId) && runtime.find(exact, requestId);
    if (!turn || !turn.accepted && turn.state !== 'failed') return {
      binding: exact, state: 'unknown', reason: turn?.reason || 'agy_original_receipt_unavailable',
      dispatchLiveness: 'gone', proof: evidence('observation', exact),
    };
    const ids = turnIds(turn);
    const permission = currentPending(turn, ids);
    const pending = acpTaskQuestion(turn, ids) || (permission && { kind: 'permission', requestId: permission.id, native: permission });
    return {
      binding: exact, ...ids, state: pending ? 'waiting' : turn.state, accepted: turn.accepted,
      ...(['running','waiting'].includes(turn.state) && { activeTurn: ids }),
      ...(pending && { pendingRequest: pending }),
      reason: turn.reason, output: turn.output, errorCode: turn.state === 'failed' ? turn.reason : undefined,
      error: turn.state === 'failed' ? turn.reason : undefined,
      ...(turn.state === 'unknown' && { dispatchLiveness: 'gone' }),
      submissionFailed: turn.state === 'failed' && !turn.accepted,
      proof: evidence('observation', exact, { ...ids, resultId: turn.resultId, requestId: pending?.requestId,
        ...(turn.state === 'failed' && !turn.accepted && { submissionMessageId: turn.requestId }) }),
      ...acpTaskQuestionObservation(turn, task, exact, ids, pending),
    };
  }
  async function targetTurn(binding, task, context) {
    const exact = await checked(binding, context, true);
    if (task.device !== deviceId(context) || task.native_request_id !== task.task_id)
      reject('binding_mismatch', 'native_receipt_task_mismatch');
    const turn = runtime.find(exact, task.task_id);
    if (!turn?.accepted || runtime.active.get(exact.threadId) !== turn || turnIds(turn).nativeMessageId !== task.native_message_id)
      reject('binding_mismatch', 'native_cancel_turn_changed');
    return { exact, turn, ids: turnIds(turn) };
  }

  let compatibilityWarning;
  return {
    contractVersion: TASK_ADAPTER_VERSION,
    async probeRuntime(context) {
      const native = await driver.runtime.probe();
      const caps = native.capabilities || {};
      const availability = (supported = true, reason = 'native_interface_missing') => !native.available
        ? { available: false, status: 'temporarily_unavailable', reason: native.reason }
        : supported ? { available: true, status: 'supported', reason: 'native_interface_present' }
          : { available: false, status: 'unsupported', reason };
      const actions = Object.fromEntries(['create_task', 'create_session', 'send', 'queue', 'cancel', 'approve', 'question', 'settings']
        .map(name => [name, availability()]));
      for (const [name, reason] of Object.entries({
        steer: 'native_operation_unsupported', archive: 'native_session_archive_unsupported',
        history_ids: 'agy_native_history_ids_unavailable', image_history: 'agy_native_image_history_unavailable',
      })) actions[name] = { available: false, status: 'unsupported', reason };
      actions.main = availability(agyMcpAvailable(native), 'agy_fusion_mcp_not_ready');
      actions.list_sessions = availability(Boolean(caps.sessionCapabilities?.list));
      actions.read_history = !caps.loadSession || !native.available ? availability(false)
        : { available: true, status: 'degraded', reason: 'agy_native_history_ids_unavailable' };
      actions.close = availability(Boolean(caps.sessionCapabilities?.close));
      actions.attach_image = availability(Boolean(caps.promptCapabilities?.image));
      actions.attach_file = availability(Boolean(caps.promptCapabilities?.embeddedContext));
      let rows = [];
      if (actions.list_sessions.available) {
        try { rows = await driver.session.listSessions(); }
        catch { actions.list_sessions = { available: false, status: 'degraded', reason: 'native_interface_changed' }; }
      }
      const compatibility = {
        ...compatibilitySnapshot(AGY, AGY_TRANSPORT, { versions: { cli: native.version },
          reason: native.reason || 'native_interface_not_observed', actions: {
            ...actions,
            read_settings: actions.settings, write_settings: actions.settings, manage_session: actions.close,
          } }),
        protocol_version: native.protocolVersion, protected: native.protected,
      };
      if (native.available) compatibilityWarning = warnCompatibility(AGY, compatibility, compatibilityWarning);
      return { app: AGY, state: native.available ? 'ready' : 'unavailable', reason: native.reason, observedAt: Date.now(),
        ready: native.available, sessions: rows.filter(row => allowed(context, row.cwd, row.sessionId)).map(row => session(context, row)),
        operations: actions, compatibility: [compatibility] };
    },
    async listSessions(context, query = {}) {
      authorize(context, !!query.routing);
      const project = query.routing?.project?.root || query.project_path;
      const rows = await driver.session.listSessions(project).catch(error => {
        if (query.routing || !['temporarily_unavailable', 'unsupported'].includes(error.kind)) throw error;
        return [];
      });
      const sessions = rows.filter(row => allowed(context, row.cwd, row.sessionId)).map(row => session(context, row));
      if (!query.routing) return { sessions };
      const candidates = sessions.filter(row => (!row.session.busy && !row.session.waiting || query.routing.when === 'queue')
        && (!query.free || query.free(row)));
      for (const row of candidates) {
        if (query.routing.model || query.routing.effort) {
          // Match cached explicit-session observations only. Do not replay
          // historical conversations as part of automatic routing.
          const config = runtime.sessions.get(row.threadId)?.config;
          if (query.routing.model && config?.model?.value !== query.routing.model
              || query.routing.effort && config?.effort?.value !== query.routing.effort) continue;
        }
        return { sessions: [row], route: { thread_id: row.threadId, window_id: '', sessionRoute: 'reused', reason: 'agy_acp_session_reusable' } };
      }
      return { sessions: [], route: { reason: 'no_reusable_session' } };
    },
    async readSession(binding, args, context) {
      const exact = await checked(binding, context);
      const rows = await driver.session.readHistory(exact);
      context.observeSession?.({ workspace: exact.projectPath, model: runtime.sessions.get(exact.threadId)?.config?.model?.value,
        waiting: acpWaiting(runtime.active.get(exact.threadId)).waiting });
      const before = args.before ? rows.findIndex(row => row.id === args.before) : rows.length;
      if (before < 0) reject('binding_mismatch', 'native_history_cursor_invalid');
      const recent = rows.slice(0, before).slice(-Math.min(60, args.limit || 30));
      return { app: AGY, thread_id: exact.threadId, transport: AGY_TRANSPORT, busy: runtime.active.has(exact.threadId),
        history_status: 'available',
        native_image_history: runtime.client?.info.agentInfo?.version === '1.5.23' ? 'unavailable' : 'unverified',
        messages: recent.map(row => ({
          id: row.nativeId || row.id, ...(row.nativeId ? {} : { id_kind: 'ra_display' }), role: row.role,
          text: row.blocks.filter(block => block.type === 'text').map(block => block.text).join('').slice(0, 16000),
          ...(row.tool && { tool: { id: row.tool.toolCallId, title: row.tool.title, status: row.tool.status, content: row.tool.content } }),
          attachments: historyAttachments(row.blocks),
        })), ...(before > recent.length && { next_before: recent[0].id }) };
    },
    validateTask: validate,
    async planCreate(input, context) {
      authorize(context, true);
      validate(input);
      const project = await agyDirectory(input.project || input.project_path);
      if (!allowed(context, project)) reject('binding_mismatch', 'session_not_allowed');
      await driver.runtime.requireRuntime();
      return { input, binding: bind(context, { project, projectScope: input.project_scope }) };
    },
    async createSession({ binding }, context) {
      const result = await driver.session.createSession(binding, {
        beforeCreate() { context.auth?.authorizeDispatch?.(); return context.auth?.beforeCreate?.(); },
        onCreated(exact) { return context.auth?.onCreated?.({ window_id: '', thread_id: exact.threadId, transport: AGY_TRANSPORT }); },
      });
      return { binding: result.binding, outcome: result.outcome, proof: result.proof, observedAt: Date.now() };
    },
    async verifyBinding(binding, { preferred }, context) {
      const exact = await checked(binding, context, true);
      if (preferred && preferred.thread_id !== exact.threadId) reject('binding_mismatch', 'task_continuation_mismatch');
      const row = await driver.session.readSession(exact);
      return { binding: { ...exact, session: info(row) }, proof: evidence('binding', exact) };
    },
    async send(binding, args, context) {
      const exact = await checked(binding, context, true);
      validate(args);
      const id = args.operation_id;
      if (!idValue(id) || context.taskId && context.taskId !== id) reject('binding_mismatch', 'native_submit_identity_mismatch');
      const created = args.created_session;
      if (created && (created.task_id !== context.taskId || created.thread_id !== exact.threadId
          || created.project !== exact.projectPath || created.transport !== AGY_TRANSPORT))
        reject('binding_mismatch', 'native_creation_identity_mismatch');
      const content = await driver.files.prepareContent(exact, args.message, args);
      for (const kind of ['model','effort']) if (args[kind]) await driver.settings.updateSettings(exact, kind, args[kind], context.auth?.authorizeDispatch);
      const initialization = created && nativeDefaultApproval(exact.threadId, args.new_task_approval_mode);
      if (initialization) context.auth?.onApprovalInitialization?.(initialization);
      const target = context.taskId ? exact : { ...exact, origin: 'mcp-direct' };
      const { nativeResult: turn } = await driver.submission.send(target, { mode: 'start', native: {
        requestId: id, content, beforeSubmit() {
          authorize(context, true);
          context.auth?.authorizeDispatch?.();
          context.auth?.beforeAction?.();
          context.auth?.beforeSubmit?.({ threadId: exact.threadId, requestId: id, messageId: id, method: 'session/prompt' });
        },
      } });
      const result = await driver.submission.readReceipt(turn);
      return { ...response(exact, turn, result.outcome), reason: result.reason || turn.reason, approvalInitialization: initialization };
    },
    readProgress: observe,
    async reconcile(binding, request, context) {
      if (request.task) return observe(binding, request, context);
      const exact = await checked(binding, context);
      const turn = runtime.find(exact, request.args?.operation_id);
      return turn?.accepted ? response(exact, turn, 'submitted') : null;
    },
    ledger: {
      preflightUncommitted: task => task.dispatch_boundary?.phase === 'submit_preflight',
      manualLateSubmission: true,
    },
    async prepareCancel(binding, { task }, context) {
      const { exact, turn, ids } = await targetTurn(binding, task, context);
      return { binding: exact, supported: true,
        native: { native: turn.client.generation, transport: AGY_TRANSPORT, turnId: ids.nativeTurnId } };
    },
    async cancel(binding, { task, options }, context) {
      const { exact, turn, ids } = await targetTurn(binding, task, context);
      if (options.binding?.native !== turn.client.generation || options.binding.turnId !== ids.nativeTurnId)
        reject('binding_mismatch', 'native_cancel_turn_changed');
      await driver.control.cancel(exact, { turn });
      return { binding: exact, ...ids, action: 'cancel', outcome: 'acknowledged', proof: evidence('cancel', exact, ids) };
    },
    verifyCancel: observe,
    async prepareApproval(binding, { task, options }, context) {
      const { exact, turn, ids } = await targetTurn(binding, task, context);
      const pending = currentPending(turn, ids);
      if (!pending || pending.id !== options.request_id || pending.id !== task.pending?.id
          || JSON.stringify(pending.native) !== JSON.stringify(task.pending?.native))
        reject('binding_mismatch', 'native_approval_not_current');
      return { binding: exact, requestId: pending.id, turn, decision: options.decision, ids };
    },
    async approve(binding, ready, context) {
      const exact = await checked(binding, context, true);
      const { turn, ids, requestId, decision } = ready;
      if (runtime.find(exact, turn.requestId) !== turn) reject('binding_mismatch', 'native_approval_not_current');
      const request = await driver.control.approve(exact, { turn, requestId, decision });
      return { binding: exact, action: 'approve', outcome: 'confirmed', requestId, nativeTurnId: ids.nativeTurnId,
        proof: evidence('approve', exact, { ...ids, requestId, toolUseId: request.toolUseId,
          sdkAnsweredRequestId: requestId, runningTurnId: turn.pending.size ? undefined : ids.nativeTurnId }) };
    },
    async prepareQuestion(binding, { task, options }, context) {
      const { exact, turn, ids } = await targetTurn(binding, task, context);
      return prepareAcpTaskQuestion(exact, turn, ids, task, options, reject);
    },
    async answerQuestion(binding, ready, context) {
      const exact = await checked(binding, context, true);
      if (runtime.active.get(exact.threadId) !== ready.turn) reject('binding_mismatch', 'native_approval_not_current');
      context.auth?.authorizeDispatch?.();
      return answerAcpTaskQuestion(runtime, exact, ready, turnIds(ready.turn));
    },
    subscribeSignals: (_context, notify) => driver.events.subscribe((binding, turn, terminal) =>
      notify({ app: AGY, binding, nativeMessageId: turn && turnIds(turn).nativeMessageId, changed: true, terminal })),
    async readSettings(binding, args, context) { return driver.settings.readSettings(await checked(binding, context), args.kind); },
    async updateSettings(binding, args, context) {
      const exact = await checked(binding, context, true);
      return { ...await driver.settings.updateSettings(exact, args.kind, args.value, context.auth?.authorizeDispatch), state: 'CONFIRMED' };
    },
    async manageSession(binding, args, context) {
      if (args.action !== 'session_actions' && args.session_action !== 'close') throw unsupported();
      const exact = await checked(binding, context, args.action !== 'session_actions');
      const result = await driver.session.manageSession(exact, { action: args.action === 'session_actions' ? 'actions' : args.session_action });
      return result.nativeResult || result;
    },
    async enqueue(binding, args, context) {
      const exact = await checked(binding, context, true);
      if (!context.auth?.queueClient || args.attachments?.length || args.file_references?.length) throw unsupported();
      await driver.session.readSession(exact);
      const row = await driver.submission.send(exact, { mode: 'queue',
        native: { requestId: args.operation_id, text: args.message, client: context.auth.queueClient } });
      return { ...row.nativeResult, queued: true, queue_id: args.operation_id, thread_id: exact.threadId };
    },
    async readQueue(binding, _args, context) { return { queue: 'ra_next_turn', items: driver.submission.readQueue(await checked(binding, context)) }; },
    async queueAction(binding, args, context) {
      return driver.submission.queueAction(await checked(binding, context, true), args.queue_id, args.queue_action, args.text);
    },
  };
}

export function createAgyTaskAdapter(definition, options = {}) {
  const acp = createAgyAcpTaskAdapter(definition, options);
  const desktop = options.desktop || agyDesktopOperations(definition, undefined, undefined, options.allowWorkspace);
  const operations = ['readSession', 'verifyBinding', 'send', 'readProgress', 'reconcile', 'prepareCancel', 'cancel',
    'verifyCancel', 'prepareApproval', 'approve', 'prepareQuestion', 'answerQuestion', 'readSettings', 'updateSettings',
    'manageSession', 'enqueue', 'readQueue', 'queueAction'];
  const routed = Object.fromEntries(operations.map(name => [name,
    (binding, ...args) => (binding.transportId === DESKTOP ? desktop : acp)[name](binding, ...args)]));
  return {
    ...acp, ...routed,
    validateTask(input) {
      if (input.window_id === definition.task.addressing.desktop.windowId
          && (input.model || input.effort || input.fast || input.when && input.when !== 'idle')) throw unsupported();
      return acp.validateTask(input);
    },
    async listSessions(context, query = {}) {
      const result = await acp.listSessions(context, query);
      if (query.routing) return result;
      return { sessions: [...result.sessions, ...await desktop.list(context, query.project_path)] };
    },
    planCreate(input, context) {
      return input.window_id === definition.task.addressing.desktop.windowId
        ? desktop.planCreate(input, context) : acp.planCreate(input, context);
    },
    createSession(plan, context) {
      return (plan.binding.transportId === DESKTOP ? desktop : acp).createSession(plan, context);
    },
    async probeRuntime(context) {
      const [report, native] = await Promise.all([acp.probeRuntime(context), desktop.probe()]);
      const status = (supported, reason) => supported ? { status: native.available ? 'supported' : 'temporarily_unavailable',
        available: native.available, reason: native.reason || reason } : { status: 'unsupported', available: false, reason };
      const present = status(true, 'native_interface_present');
      const unsupported = reason => status(false, reason);
      const actions = {
        list_sessions: present, read_history: native.available
          ? { available: true, status: 'degraded', reason: 'agy_desktop_history_text_only' } : present,
        create_task: present, send: present, cancel: present, approve: present, read_settings: present, write_settings: present,
        archive: present, manage_session: present, close: unsupported('native_operation_unsupported'),
        write_model: unsupported('agy_desktop_model_write_unverified'),
        effort: unsupported('agy_desktop_effort_unverified'), bind_project: unsupported('agy_desktop_native_folder_picker_required'),
        create_session: unsupported('agy_desktop_create_requires_message'), steer: unsupported('native_operation_unsupported'),
        queue: unsupported('native_operation_unsupported'), attach_image: unsupported('agy_desktop_history_text_only'),
        attach_file: unsupported('agy_desktop_history_text_only'), main: unsupported('agy_desktop_fusion_unavailable'),
      };
      const compatibility = { ...compatibilitySnapshot(AGY, DESKTOP, { versions: { application: native.version }, actions,
        reason: native.reason || 'native_interface_not_observed' }),
        protected: native.protected, protocol_version: native.protocolVersion,
        shared_session_directory: false, editor_storage: 'desktop', window_id: definition.task.addressing.desktop.windowId,
        limits: Object.fromEntries(['write_model', 'effort', 'bind_project', 'attach_image', 'attach_file', 'main']
          .map(action => [action, actions[action]])) };
      const sessions = native.available ? await desktop.list(context) : [];
      return { ...report, sessions: [...report.sessions, ...sessions],
        ...(!report.ready && native.available && { ready: true, state: 'ready', reason: undefined,
          operations: { ...report.operations, ...actions } }),
        compatibility: [...report.compatibility, compatibility] };
    },
    subscribeSignals(context, notify) {
      const closeAcp = acp.subscribeSignals(context, notify);
      const closeDesktop = desktop.subscribeSignals(context, notify);
      return () => { closeAcp(); closeDesktop(); };
    },
  };
}
