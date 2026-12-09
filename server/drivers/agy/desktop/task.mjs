import { evidence, taskBinding } from '../../contract.mjs';
import { workspaceAllowsSession } from '../../../agent/task-workspace.mjs';
import { nativeDefaultApproval } from '../../../agent/new-task-approval.mjs';
import { agyDirectory, idValue, unsupported, rejectUnsupported } from '../state.mjs';
import { DESKTOP, DESKTOP_WINDOW, agyDesktop, agyDesktopDriver, desktopIds } from './runtime.mjs';
import { desktopError } from './launcher.mjs';

const denied = code => { throw desktopError(code, 'binding_mismatch'); };
const unavailable = code => { throw desktopError(code); };
const ownerId = context => typeof context.device === 'string' ? context.device : context.device?.id;

export function agyDesktopOperations(definition, driver = agyDesktopDriver, runtime = agyDesktop, authorizeWorkspace = workspaceAllowsSession) {
  const allowed = (context, projectPath, threadId) => {
    const row = { app: definition.id, workspace: projectPath, threadId, host: '' };
    return authorizeWorkspace(row) && (context.auth?.allowSession?.(row) ?? context.allowSession?.(row) ?? true);
  };
  function authorize(context) {
    if (!String(context.auth?.scope || '').split(/\s+/).includes('ra:control'))
      throw desktopError('write_scope_required', 'definitely_not_applied');
    context.assertDevice?.();
    context.auth?.authorizeDispatch?.();
  }
  async function verify(binding, context, { write, create } = {}) {
    context.assertDevice?.();
    if (write) authorize(context);
    if (binding.transportId !== DESKTOP || binding.windowId !== DESKTOP_WINDOW || binding.deviceId !== ownerId(context)
        || !create && !idValue(binding.threadId) || await agyDirectory(binding.projectPath) !== binding.projectPath
        || !allowed(context, binding.projectPath, binding.threadId)) denied('native_project_context_mismatch');
  }
  async function list(context, project) {
    context.assertDevice?.();
    const rows = await driver.session.listSessions(project).catch(error => {
      if (!error.code?.startsWith('agy_desktop_') && !error.code?.startsWith('agy_wrapper_')) throw error;
      return [];
    });
    return rows.filter(row => allowed(context, row.cwd, row.sessionId)).map(row => ({
      ...taskBinding(definition, context.device, { windowId: DESKTOP_WINDOW, project: row.cwd, threadId: row.sessionId }),
      session: { title: row.title, busy: row.busy, waiting: row.waiting ? 'approval' : '', transport: DESKTOP, updated: row.updatedAt,
        routeReason: 'native_desktop_conversation' },
    }));
  }
  function observed(turn, kind) {
    const ids = desktopIds(turn);
    const pending = [...turn.pending.values()][0];
    const native = pending && { requestId: pending.id, toolUseId: pending.id, messageId: turn.messageId,
      turnId: turn.turnId, sessionId: turn.binding.threadId, method: 'desktop/permission-form', receiptIdKind: 'desktop_observation' };
    const result = { binding: turn.binding, ...ids, generationId: turn.generation,
      reason: turn.reason, proof: evidence(kind, turn.binding, { ...ids, generationId: turn.generation,
        requestId: pending?.id, resultId: turn.resultId }),
      ...(native && { pendingRequest: { kind: 'permission', requestId: pending.id, native: {
        id: pending.id, command: pending.command, permission: pending.title,
        options: pending.options.map(option => option.name), native,
      } } }),
    };
    return result;
  }
  async function observe(binding, { task, args, options }, context) {
    context.assertDevice?.();
    if (!allowed(context, binding.projectPath, binding.threadId)) denied('session_not_allowed');
    const turn = runtime.find(binding, task?.native_request_id || args?.operation_id);
    if (!turn?.accepted) {
      if (options?.occupancy) {
        const rows = await driver.session.listSessions(binding.projectPath).catch(() => []);
        const native = rows.find(row => row.sessionId === binding.threadId && row.cwd === binding.projectPath);
        if (native?.busy || native?.waiting || runtime.active?.binding.threadId === binding.threadId)
          return { binding, state: 'running', proof: evidence('observation', binding) };
        return { binding, state: 'unknown', dispatchLiveness: native ? 'idle' : 'unavailable',
          proof: evidence('observation', binding) };
      }
      return { binding, state: 'unknown', dispatchLiveness: 'gone',
        reason: turn?.reason || 'agy_desktop_original_receipt_unavailable', proof: evidence('observation', binding) };
    }
    return { ...observed(turn, 'observation'), state: turn.state, accepted: true, output: turn.output,
      ...(['running', 'waiting'].includes(turn.state) && { activeTurn: desktopIds(turn) }),
      ...(turn.state === 'unknown' && { dispatchLiveness: 'gone' }) };
  }
  async function current(binding, task, context) {
    await verify(binding, context, { write: true });
    const turn = runtime.find(binding, task.native_request_id);
    if (!turn?.accepted || turn !== runtime.active || task.native_message_id !== turn.messageId
        || task.native_turn_id !== turn.turnId || task.native_generation_id !== turn.generation)
      denied('native_cancel_turn_changed');
    return turn;
  }
  return {
    list, probe: () => driver.runtime.probe(),
    async readSession(binding, args, context) {
      await verify(binding, context);
      const rows = await driver.session.readHistory(binding);
      const active = runtime.active?.binding.threadId === binding.threadId && runtime.active.binding.projectPath === binding.projectPath
        ? runtime.active : null;
      context.observeSession?.({ workspace: binding.projectPath,
        waiting: active?.pending.size ? 'approval' : '' });
      const cutoff = args.before ? rows.findIndex(row => row.id === args.before || row.nativeId === args.before) : rows.length;
      if (cutoff < 0) denied('native_history_cursor_invalid');
      const selected = rows.slice(0, cutoff).slice(-Math.min(60, args.limit || 30));
      return { app: definition.id, thread_id: binding.threadId, transport: DESKTOP,
        busy: runtime.active?.binding.threadId === binding.threadId,
        history_status: 'available', messages: selected.map(row => ({ id: row.nativeId || row.id,
          ...(!row.nativeId && { id_kind: 'ra_display' }), role: row.role, text: row.blocks[0].text })),
        ...(cutoff > selected.length && { next_before: selected[0].id }) };
    },
    planCreate: () => unavailable('agy_desktop_create_requires_message'),
    createSession: () => unavailable('agy_desktop_create_requires_message'),
    async verifyBinding(binding, { preferred }, context) {
      await verify(binding, context, { write: true });
      if (preferred && preferred.thread_id !== binding.threadId) denied('task_continuation_mismatch');
      const row = await driver.session.readSession(binding);
      return { binding: { ...binding, session: { title: row.title, busy: row.busy, waiting: row.waiting } },
        proof: evidence('binding', binding) };
    },
    async send(binding, args, context) {
      const fresh = !binding.threadId;
      await verify(binding, context, { create: fresh, write: true });
      if (args.model || args.effort || args.fast || args.attachments?.length || args.file_references?.length
          || args.when && args.when !== 'idle') throw unsupported();
      if (fresh && typeof context.auth?.onMaterialized !== 'function') unavailable('agy_desktop_create_requires_message');
      if (!idValue(args.operation_id) || context.taskId && context.taskId !== args.operation_id) denied('native_submit_identity_mismatch');
      await driver.runtime.requireRuntime();
      let initialization;
      const { nativeResult: turn } = await driver.submission.send(binding, { mode: 'start', native: {
        requestId: args.operation_id, text: args.message, directReceipt: !context.taskId,
        beforeSubmit(exact) {
          authorize(context);
          context.auth.beforeAction?.();
          return context.auth.beforeSubmit?.({ threadId: exact.threadId, requestId: args.operation_id,
            ...(!context.taskId && { messageId: args.operation_id }), method: 'desktop/send-button' });
        },
        authorizeCommit: () => authorize(context),
        onMaterialized(exact) {
          if (!allowed(context, exact.projectPath, exact.threadId)) denied('session_not_allowed');
          context.auth.onMaterialized({ window_id: DESKTOP_WINDOW, thread_id: exact.threadId, transport: DESKTOP });
          initialization = nativeDefaultApproval(exact.threadId, args.new_task_approval_mode);
          context.auth.onApprovalInitialization?.(initialization);
        },
      } });
      const receipt = await driver.submission.readReceipt(turn);
      return { ...observed(turn, 'submission'), outcome: receipt.outcome,
        reason: !context.taskId && receipt.outcome === 'unknown' ? 'native_receipt_unconfirmed' : receipt.reason,
        approvalInitialization: initialization, nativeSubmitObservation: {
          receipt_id_kind: 'desktop_observation', ...(turn.accepted && { accepted_at: turn.acceptedAt }),
        } };
    },
    readProgress: observe,
    reconcile(binding, query, context) {
      const result = observe(binding, query, context);
      return query.task ? result : result.accepted ? { ...result, outcome: 'submitted' } : null;
    },
    async prepareCancel(binding, { task }, context) {
      const turn = await current(binding, task, context);
      return { binding, supported: true, native: { native: turn.generation, transport: DESKTOP, turnId: turn.turnId, generationId: turn.generation } };
    },
    async cancel(binding, { task, options }, context) {
      const turn = await current(binding, task, context);
      if (options.binding?.turnId !== turn.turnId || options.binding.generationId !== turn.generation)
        denied('native_cancel_turn_changed');
      await driver.control.cancel(binding, { turn, authorize: () => authorize(context) });
      return { ...observed(turn, 'cancel'), action: 'cancel', outcome: 'acknowledged' };
    },
    verifyCancel: observe,
    async prepareApproval(binding, { task, options }, context) {
      const turn = await current(binding, task, context);
      const pending = observed(turn, 'observation').pendingRequest?.native;
      if (!pending || pending.id !== options.request_id || pending.id !== task.pending?.id
          || pending.native.toolUseId !== task.pending?.native?.toolUseId)
        denied('native_approval_not_current');
      return { binding, turn, requestId: pending.id, decision: options.decision,
        approvalPlan: { keepWaitingUntilConfirmed: true, retainError: true, turnId: turn.turnId } };
    },
    async approve(binding, { turn, requestId, decision }, context) {
      const confirmed = await driver.control.approve(binding, { turn, requestId, decision, authorize: () => authorize(context) });
      return { binding, action: 'approve', requestId, outcome: confirmed ? 'confirmed' : 'acknowledged',
        proof: evidence('approve', binding, { ...desktopIds(turn), requestId, toolUseId: requestId,
          ...(confirmed && { nativeProgressId: 'answered-' + requestId,
            runningTurnId: turn.state === 'running' ? turn.turnId : undefined }) }) };
    },
    prepareQuestion: rejectUnsupported, answerQuestion: rejectUnsupported,
    enqueue: rejectUnsupported, readQueue: rejectUnsupported, queueAction: rejectUnsupported,
    subscribeSignals: (_context, notify) => driver.events.subscribe((binding, turn, terminal) =>
      notify({ app: definition.id, binding, nativeMessageId: turn.messageId, changed: true, terminal })),
    async readSettings(binding, args, context) {
      await verify(binding, context);
      return driver.settings.readSettings(binding, args.kind);
    },
    async updateSettings(binding, args, context) {
      await verify(binding, context, { write: true });
      return { ...await driver.settings.updateSettings(binding, args.kind, args.value, () => authorize(context)), state: 'CONFIRMED' };
    },
    async manageSession(binding, args, context) {
      const write = args.action !== 'session_actions';
      await verify(binding, context, { write });
      await driver.session.readSession(binding);
      return driver.session.manageSession(binding, { action: write ? args.session_action : 'actions',
        authorize: () => authorize(context) });
    },
  };
}
