import { createHash } from 'node:crypto';
import { isAcpQueuePredecessor } from '../../shared/persistent-prompt-queue.mjs';
import { selectBackendTaskSession } from '../../../agent/task-routing.mjs';
import { nativeDefaultApproval } from '../../../agent/new-task-approval.mjs';
import { workspaceAllowsSession } from '../../../agent/task-workspace.mjs';
import { evidence, TASK_ADAPTER_VERSION, taskBinding } from '../../../agent/task-adapter.mjs';
import { DEVIN_ACP, DEVIN_ACP_WINDOW, acpError, nativeId } from './client.mjs';
import { createDevinAcpDriver, turnIds, unsupportedAcp } from './driver.mjs';
import { devinAcpQueue } from './queue.mjs';
import { compatibilitySnapshot } from '../../compatibility.mjs';
import { devinAcp, devinProject, devinReplayResult } from './state.mjs';
import { manageAcpSession } from '../../shared/acp-session-actions.mjs';
import { mergeAcpCapabilities } from '../../shared/acp-capabilities.mjs';
import { acpPendingPermission, acpPermissionOptions, acpTaskQuestion, acpWaiting,
  prepareAcpTaskQuestion, validateAcpTaskPermission } from '../../shared/acp-elicitation.mjs';
import { acpTaskQuestionObservation, answerAcpTaskQuestion } from '../../shared/acp-task-questions.mjs';

const fail = (kind, code) => { throw acpError(kind, code); };
const scope = context => String(context.auth?.scope || '').split(/\s+/);
const deviceId = context => typeof context.device === 'string' ? context.device : context.device?.id;

function permission(turn, request = acpPendingPermission(turn)) {
  if (!request) return;
  // The task ledger only accepts 4–160 characters from its public ID alphabet.
  // Reserve a prefix for encoded IDs so raw strings cannot collide with them.
  const prefix = 'devin-acp-permission:';
  const id = /^[A-Za-z0-9_.:-]{4,160}$/.test(request.id) && !request.id.startsWith(prefix)
    ? request.id : prefix + createHash('sha256').update(JSON.stringify(request.wireId)).digest('hex');
  const options = acpPermissionOptions(request).map(option => option.optionId);
  return { kind: 'permission', requestId: id, native: {
    id, command: request.command, action: request.title, permission: request.title,
    options, ...(!options.length && { reason: 'native_permission_option_not_once' }),
    native: { requestId: id, rpcRequestId: request.wireId, toolUseId: request.toolId, messageId: turn.requestId,
      turnId: turn.requestId, sessionId: turn.binding.threadId, connectionGeneration: turn.client.generation },
  } };
}

export function createDevinAcpTask({ runtime = devinAcp, driver = createDevinAcpDriver(runtime), allows = workspaceAllowsSession } = {}) {
  function authorize(binding, context, write) {
    if (write && !scope(context).includes('ra:control')) fail('definitely_not_applied', 'scope_required');
    context.assertDevice?.();
    const row = { app: 'devin', threadId: binding.threadId, workspace: binding.projectPath, host: '' };
    if (binding.transportId !== DEVIN_ACP || binding.windowId !== DEVIN_ACP_WINDOW || binding.deviceId !== deviceId(context)
        || !binding.projectPath || !allows(row) || context.auth?.allowSession && !context.auth.allowSession(row))
      fail('binding_mismatch', 'native_project_context_mismatch');
  }
  const forWrite = (binding, context) => () => { authorize(binding, context, true); context.auth?.authorizeDispatch?.(); };
  async function resolved(binding, context, write) {
    if (!binding.projectPath) {
      const rows = (await driver.session.listSessions()).filter(row => row.id === binding.threadId);
      if (rows.length !== 1) fail('binding_mismatch', 'native_session_missing');
      binding = { ...binding, projectPath: rows[0].cwd };
    }
    authorize(binding, context, write);
    return binding;
  }
  const owned = (binding, request, context) => {
    authorize(binding, context, true);
    const task = request.task;
    if (task.device !== deviceId(context) || task.native_request_id !== task.task_id)
      fail('binding_mismatch', 'native_receipt_task_mismatch');
    const turn = runtime.find(binding, task.task_id);
    if (!turn?.accepted || !runtime.owns(turn) || turn.requestId !== task.native_message_id)
      fail('binding_mismatch', 'native_turn_changed');
    return turn;
  };
  const response = (binding, turn, outcome) => {
    const ids = turnIds(turn), pending = acpTaskQuestion(turn, ids) || permission(turn);
    return { binding, ...ids, outcome, reason: turn.reason,
      ...(pending && { pendingRequest: pending }),
      nativeSubmitObservation: { receipt_id_kind: 'acp_client_message', ...(turn.accepted && { observed_message_id: turn.requestId }) },
      proof: evidence('submission', binding, { ...ids, requestId: pending?.requestId }),
      ...(turn.state === 'failed' && { failure: { code: turn.reason, message: turn.reason } }),
    };
  };

  async function observe(binding, request, context) {
    authorize(binding, context, false);
    const task = request.task, requestId = task?.native_request_id || task?.task_id || request.args?.operation_id;
    const turn = runtime.find(binding, requestId);
    if (!turn) {
      const row = await driver.session.readSession(binding).catch(() => null);
      // Replay does not carry the original prompt response's stopReason.
      // A matching assistant block can be partial output from a cancelled turn.
      return { binding, state: 'unknown', reason: row?.held ? 'native_session_claimed' : 'devin_acp_original_receipt_unavailable',
        dispatchLiveness: row?.held ? 'unavailable' : row ? 'idle' : 'gone', proof: evidence('observation', binding) };
    }
    const ids = turnIds(turn), pending = acpTaskQuestion(turn, ids) || permission(turn);
    if (turn.state === 'completed' && !turn.resultId && !runtime.active.has(binding.threadId)) {
      const replay = await driver.session.readHistory(binding).then(history => devinReplayResult(history.rows, requestId, task?.prompt)).catch(() => null);
      if (replay?.resultId && replay.output?.trim() === turn.output.trim()) turn.resultId = replay.resultId;
    }
    return { binding, ...ids, accepted: turn.accepted, state: pending ? 'waiting' : turn.state,
      activeTurn: !turn.terminal && ids, pendingRequest: pending, output: turn.output, reason: turn.reason,
      errorCode: turn.state === 'failed' ? turn.reason : undefined, error: turn.state === 'failed' ? turn.reason : undefined,
      submissionFailed: turn.state === 'failed' && !turn.accepted,
      dispatchLiveness: turn.state === 'unknown' ? 'gone' : undefined,
      proof: evidence('observation', binding, { ...ids, requestId: pending?.requestId, resultId: turn.resultId,
        ...(!turn.accepted && turn.state === 'failed' && { submissionMessageId: requestId }) }),
      ...acpTaskQuestionObservation(turn, task, binding, ids, pending),
    };
  }

  const visible = (context, row) => {
    const scope = { app: 'devin', threadId: row.id, workspace: row.cwd, host: '' };
    return !row.archived && allows(scope) && (context.auth?.allowSession?.(scope) ?? context.allowSession?.(scope) ?? true);
  };
  const ref = (context, row) => {
    const active = runtime.active.get(row.id);
    return {
      app: 'devin', deviceId: deviceId(context), transportId: DEVIN_ACP, windowId: DEVIN_ACP_WINDOW,
      threadId: row.id, projectPath: row.cwd,
      session: { title: row.title, held: !!row.held, sharedDirectory: true, updated: row.updatedAt,
        busy: !!row.busy || Boolean(active && !active.terminal), waiting: acpWaiting(active).waiting,
        statusKnown: !!row.state || row.held === false },
    };
  };
  return {
    contractVersion: TASK_ADAPTER_VERSION,
    async listSessions(context, query = {}) {
      if (query.routing && !scope(context).includes('ra:control')) fail('definitely_not_applied', 'scope_required');
      context.assertDevice?.();
      const native = await driver.runtime.probe();
      if (!native.available) return query.routing ? selectBackendTaskSession(query, [], () => ({}), native.reason) : { sessions: [] };
      const project = query.routing?.project?.root || query.project_path;
      let rows;
      try { rows = await driver.session.listSessions(project); }
      catch (error) {
        if (!query.routing) return { sessions: [], listFailed: true };
        if (error.kind !== 'temporarily_unavailable' && error.kind !== 'unsupported'
            && !String(error.code || '').startsWith('devin_acp_')) throw error;
        return selectBackendTaskSession(query, [], () => ({}), error.code || 'native_interface_changed');
      }
      const sessions = rows.filter(row => visible(context, row)).map(row => ref(context, row));
      if (!query.routing) return { sessions };
      return selectBackendTaskSession(query, sessions, row => {
        const active = runtime.active.get(row.threadId);
        const config = active?.config || runtime.routingConfig?.(row.threadId, row.projectPath);
        return { busy: row.session.busy || row.session.held,
          queuePredecessor: devinAcpQueue.list(row).some(isAcpQueuePredecessor),
          model: config?.model?.value, effort: config?.effort?.value };
      });
    },
    async probeRuntime(context) {
      const native = await driver.runtime.probe();
      let sessions = [], listFailed = false;
      if (native.available) {
        try {
          sessions = (await driver.session.listSessions()).filter(row => visible(context, row)).map(row => ref(context, row));
        } catch { listFailed = true; }
      }
      return { ...native, sessions, listFailed };
    },
    async planCreate(input, binding, context) {
      binding = { ...binding, windowId: DEVIN_ACP_WINDOW };
      authorize(binding, context, true);
      if (input.fast) unsupportedAcp();
      if (await devinProject(binding.projectPath) !== binding.projectPath) fail('binding_mismatch', 'native_project_context_mismatch');
      const probe = await driver.runtime.probe();
      if (!probe.available) fail('temporarily_unavailable', probe.reason);
      return { input, binding };
    },
    createSession({ binding }, context) {
      return driver.session.createSession(binding, {
        beforeCreate() { forWrite(binding, context)(); context.auth?.beforeCreate?.(); },
        onCreated(exact) { return context.auth?.onCreated?.({ window_id: exact.windowId, thread_id: exact.threadId, transport: DEVIN_ACP }); },
      });
    },
    async verifyBinding(binding, _request, context) {
      authorize(binding, context, true);
      await driver.session.readSession(binding);
      return { binding, proof: evidence('binding', binding) };
    },
    async readSession(binding, args, context) {
      const visible = await context.selectSession(args);
      const exact = { ...binding, projectPath: visible.workspace };
      authorize(exact, context, false);
      const { rows, config } = await driver.session.readHistory(exact);
      context.assertDevice?.();
      context.observeSession?.({ workspace: exact.projectPath, model: config?.model?.value,
        waiting: acpWaiting(runtime.active.get(exact.threadId)).waiting });
      const end = args.before ? rows.findIndex(row => row.nativeId === args.before) : rows.length;
      if (end < 0) fail('binding_mismatch', 'history_cursor_expired');
      const start = Math.max(0, end - (args.limit || 30));
      return { app: 'devin', window_id: exact.windowId, thread_id: exact.threadId, transport: DEVIN_ACP,
        busy: runtime.active.has(exact.threadId), status_known: true, history_status: 'available',
        ...(start > 0 && rows[start].nativeId && { next_before: rows[start].nativeId }),
        messages: rows.slice(start, end).map(row => ({
          id: row.nativeId || row.id, ...(row.nativeId ? {} : { id_kind: 'ra_display' }), role: row.role,
          text: row.blocks.filter(block => block.type === 'text').map(block => block.text).join('').slice(0, 8000),
          ...(row.tool && { tool: { id: row.tool.toolCallId, status: row.tool.status, title: row.tool.title, content: row.tool.content } }),
        })),
      };
    },
    async send(binding, args, context) {
      binding = await resolved(binding, context, true);
      if (args.when === 'now' || args.fast || args.attachments?.length || args.file_references?.length) unsupportedAcp();
      const id = args.operation_id;
      if (!nativeId(id) || context.taskId && context.taskId !== id) fail('binding_mismatch', 'native_submit_identity_mismatch');
      if (typeof args.message !== 'string' || !args.message.trim()) fail('definitely_not_applied', 'invalid_task_prompt');
      if (args.when === 'queue') {
        if (context.taskId || !context.auth?.queueClient || args.effort) unsupportedAcp();
        await driver.session.readSession(binding);
        const queued = devinAcpQueue.enqueue(binding, { requestId: id, text: args.message, client: context.auth.queueClient });
        const ids = { nativeRequestId: id, nativeQueueId: queued.id };
        return { binding, ...ids, outcome: 'submitted', queued: true, proof: evidence('queue', binding, ids) };
      }
      const created = args.created_session;
      if (created && (created.task_id !== context.taskId || created.thread_id !== binding.threadId || created.project !== binding.projectPath))
        fail('binding_mismatch', 'native_creation_identity_mismatch');
      const approval = created && nativeDefaultApproval(binding.threadId, args.new_task_approval_mode);
      if (approval) context.auth?.onApprovalInitialization?.(approval);
      const result = await driver.submission.send(binding, { mode: 'start', native: {
        requestId: id, model: args.model, effort: args.effort, content: [{ type: 'text', text: args.message }],
        authorize: forWrite(binding, context),
        beforeSubmit() {
          forWrite(binding, context)();
          context.auth?.beforeAction?.();
          context.auth?.beforeSubmit?.({ requestId: id, threadId: binding.threadId, method: 'session/prompt', messageId: id });
        },
      } });
      return { ...response(binding, result.nativeResult, result.outcome), approvalInitialization: approval };
    },
    readProgress: observe,
    verifyCancel: observe,
    async reconcile(binding, request, context) {
      if (request.task) return observe(binding, request, context);
      authorize(binding, context, false);
      const turn = runtime.find(binding, request.args?.operation_id);
      return turn?.accepted ? response(binding, turn, 'submitted') : null;
    },
    async prepareCancel(binding, request, context) {
      const turn = owned(binding, request, context);
      return { binding, supported: true, native: { native: turn.client.generation, transport: DEVIN_ACP, turnId: turn.requestId } };
    },
    async cancel(binding, request, context) {
      const turn = owned(binding, request, context), guard = request.options.binding;
      if (guard?.native !== turn.client.generation || guard?.turnId !== turn.requestId || guard.transport !== DEVIN_ACP)
        fail('binding_mismatch', 'native_cancel_turn_changed');
      await driver.control.cancel(binding, { turn });
      return { binding, action: 'cancel', outcome: 'acknowledged', proof: evidence('cancel', binding, turnIds(turn)) };
    },
    async prepareApproval(binding, request, context) {
      const turn = owned(binding, request, context), nativeRequest = acpPendingPermission(turn);
      const pending = permission(turn, nativeRequest), requestId = request.options.request_id;
      if (turn.client !== runtime.client) fail('binding_mismatch', 'native_approval_not_current');
      validateAcpTaskPermission(request.task, request.options, pending, nativeRequest, fail);
      return { binding, turn, nativeRequest, requestId, decision: request.options.decision,
        approvalPlan: { keepWaitingUntilConfirmed: true, turnId: turn.requestId } };
    },
    async approve(binding, ready, context) {
      authorize(binding, context, true);
      const { turn, requestId, nativeRequest, decision } = ready;
      if (turn.client !== runtime.client || turn.pending.get(nativeRequest.id) !== nativeRequest)
        fail('binding_mismatch', 'native_approval_not_current');
      const answered = await driver.control.approve(binding, { turn, requestId: nativeRequest.id, decision });
      const ids = turnIds(turn);
      return { binding, action: 'approve', outcome: answered.nativeProgressId ? 'confirmed' : 'acknowledged', requestId,
        proof: evidence('approve', binding, { ...ids, requestId, toolUseId: answered.toolId,
          nativeProgressId: answered.nativeProgressId,
          ...(!turn.pending.size && runtime.owns(turn) && { runningTurnId: turn.requestId }) }) };
    },
    prepareQuestion(binding, request, context) {
      const turn = owned(binding, request, context);
      return prepareAcpTaskQuestion(binding, turn, turnIds(turn), request.task, request.options, fail);
    },
    answerQuestion(binding, ready, context) {
      forWrite(binding, context)();
      if (!runtime.owns(ready.turn)) fail('binding_mismatch', 'native_approval_not_current');
      return answerAcpTaskQuestion(runtime, binding, ready, turnIds(ready.turn));
    },
    steer: unsupportedAcp,
    subscribeSignals: (_context, notify) => driver.events.subscribe((binding, turn) =>
      notify({ app: 'devin', binding, nativeMessageId: turn?.accepted ? turn.requestId : undefined, changed: true, terminal: turn?.terminal })),
    async readSettings(binding, args, context) {
      return driver.settings.readSettings(await resolved(binding, context, false), args.kind).then(setting => ({ ...setting, applies: 'requires_idle' }));
    },
    async updateSettings(binding, args, context) {
      binding = await resolved(binding, context, true);
      return { ...await driver.settings.updateSettings(binding, args.kind, args.value, forWrite(binding, context)), state: 'CONFIRMED', applies: 'requires_idle' };
    },
    async manageSession(binding, args, context) {
      const readOnly = args.action === 'session_actions';
      binding = await resolved(binding, context, !readOnly);
      return manageAcpSession(driver, binding, readOnly ? 'actions' : args.session_action, args.name, forWrite(binding, context));
    },
    async readQueue(binding, args, context) {
      const exact = await resolved(binding, context, false);
      return { app: exact.app, thread_id: exact.threadId, window_id: exact.windowId, queued: devinAcpQueue.list(exact), capabilities: devinAcpQueue.capabilities };
    },
    async queueAction(binding, args, context) {
      const exact = await resolved(binding, context, args.queue_action !== 'read');
      const row = devinAcpQueue.action(exact, args.queue_id, args.queue_action, args.text);
      return args.queue_action === 'clear' ? row : { ...row, queue_id: row.id, queued: row.state === 'QUEUED' };
    },
  };
}

const actionState = (available, status, reason) => ({ available, status, reason });
const noForeground = actionState(false, 'unsupported', 'native_operation_unsupported');

export function withDevinAcpTask(definition, window, backend = createDevinAcpTask()) {
  const operations = ['verifyBinding','send','steer','readSession','readProgress','reconcile','prepareCancel','cancel','verifyCancel',
    'prepareApproval','approve','prepareQuestion','answerQuestion','readSettings','updateSettings','manageSession','readQueue','queueAction'];
  const choose = binding => binding.transportId === DEVIN_ACP ? backend : window;
  const byBinding = Object.fromEntries(operations.map(name => [name, (binding, ...args) => choose(binding)[name](binding, ...args)]));
  return {
    ...window, ...byBinding,
    planCreate(input, context) {
      const binding = taskBinding(definition, context.device, input);
      return binding.transportId === DEVIN_ACP ? backend.planCreate(input, binding, context) : window.planCreate(input, context);
    },
    createSession(plan, context) { return choose(plan.binding).createSession(plan, context); },
    async listSessions(context, query = {}) {
      if (query.routing) return backend.listSessions(context, query);
      // The overview already merges the shared Devin directory and preserves
      // the verified native owner when a Desktop writer holds the session.
      return window.listSessions(context, query);
    },
    async subscribeSignals(context, notify) {
      const stopWindow = await window.subscribeSignals(context, notify);
      const stopBackend = backend.subscribeSignals(context, notify);
      return () => { stopWindow?.(); stopBackend(); };
    },
    async probeRuntime(context) {
      const [desktop, native] = await Promise.all([window.probeRuntime(context), backend.probeRuntime(context)]);
      const available = (supported = true) => !native.available
        ? actionState(false, 'temporarily_unavailable', native.reason)
        : supported ? actionState(true, 'supported', 'native_interface_present') : noForeground;
      const actions = Object.fromEntries(['list_sessions','create_session','create_task','send','read_history','cancel','approve','question','read_settings','write_settings','queue','rename','close','manage_session']
        .map(name => [name, available()]));
      actions.archive = native.archive ? available() : noForeground;
      actions.effort = available();
      for (const name of ['steer','fast','attachments']) actions[name] = available(false);
      if (native.listFailed) actions.list_sessions = actionState(false, 'degraded', 'native_interface_changed');
      actions.cross_transport_active_interaction = actionState(false, 'unsupported', 'native_session_claimed');
      const supportBoundaries = {
        shared_session_directory: true,
        acp_to_desktop_history: actionState(false, 'degraded', 'native_session_claimed'),
        desktop_to_acp_history: { status: 'supported', requires: 'native_owner_release' },
      };
      const compatibility = [...(desktop.compatibility || []), {
        ...compatibilitySnapshot('devin', DEVIN_ACP, { versions: { cli: native.version }, acpDiagnostic: native.acpDiagnostic, actions, reason: native.reason }),
        protocol_version: native.protocolVersion, protected: native.protected, support_boundaries: supportBoundaries,
      }];
      return { ...mergeAcpCapabilities(desktop, { ...native, actions, sessions: native.sessions || [] }, {
        app: 'devin', transport: DEVIN_ACP, address: DEVIN_ACP_WINDOW, desktopTransport: definition.task.transports.window,
        preferDesktop: (row, desktopRow) => row.session.held
          && row.threadId === desktopRow.thread_id && row.projectPath === desktopRow.workspace,
      }), compatibility };
    },
  };
}
