import { automaticSessionReason, rememberRoutingSettings, reusableSessionReason, routingEffort } from '../../../agent/task-routing.mjs';
import { nativeDefaultApproval } from '../../../agent/new-task-approval.mjs';
import { fusionProject } from '../../../fusion/state.mjs';
import { leaseWindow } from '../../../window-use.mjs';
import { prepareCursorCancel, prepareCursorNativePermission, prepareCursorNativeQuestion, promoteCursorTaskQueue, readCursorSubmission,
  readCursorSteerSubmission, readCursorSteerTarget, readCursorTaskProgress, setCursorTaskSetting } from '../../../cursor/task-native.mjs';
import { protectDesktopTaskAdapter, readDesktopSession } from './legacy.mjs';
import { desktopSignals } from './legacy-signals.mjs';
import { retryNativeWindowRead } from '../desktop-task-context.mjs';
import { workspaceAllowsSession } from '../workspace.mjs';
import { evidence, TASK_ADAPTER_VERSION, TaskAdapterError, taskBinding } from '../task-adapter.mjs';

const desktopRuntime = () => import('../legacy-native-apps.mjs');
const taskTransport = async () => (await desktopRuntime()).desktopTaskTransport;
const agentControl = () => import('../../../agent/control.mjs');

const reject = (kind, code) => { throw new TaskAdapterError(kind, code); };
const mismatch = code => reject('binding_mismatch', code);
const unsupported = () => reject('unsupported', 'native_operation_unsupported');
const readScope = ['ra:read', 'ra:control'];
const controlScope = ['ra:control'];
const idValue = value => typeof value === 'string' && !!value && value.length <= 300 && !/[\0\r\n]/.test(value);
const useful = (binding, context, fields) => ({ binding, operationId: context.operationId,
  clientRequestId: context.clientRequestId, idempotencyKey: context.idempotencyKey, observedAt: Date.now(), ...fields });

function taskInput(task) {
  return { app: task.app, thread_id: task.thread_id, window_id: task.window_id, project_path: task.project };
}

export function createCursorTaskAdapter(definition) {
  const app = definition.id;
  const bind = (context, value) => taskBinding(definition, context.device, value);
  const deviceId = context => typeof context.device === 'string' ? context.device : context.device?.id;
  const reviewer = (context, env) => context.auth?.allowSession || env.allowSession || workspaceAllowsSession;

  async function select(binding, input, context, scope, catalog = false, currentTransport) {
    const transport = await taskTransport();
    if (scope) transport.requireScope(context.auth, scope);
    const sel = transport.selectArgs(input);
    if (binding.app !== app || sel.app !== app || binding.deviceId !== deviceId(context)
        || binding.windowId !== sel.windowId || binding.threadId !== sel.threadId
        || binding.transportId !== definition.task.transports.window) mismatch('binding_mismatch');
    context.assertDevice?.();
    const env = await transport.resolveDeps(context.deps);
    const selected = await transport.selectSession(deviceId(context), sel, env, reviewer(context, env),
      input.project_path, null, catalog);
    if (currentTransport && selected.verdict.target.ws !== currentTransport) mismatch('native_window_context_changed');
    return { ...selected, sel, env, binding: { ...binding, projectPath: binding.projectPath || selected.row.workspace,
      session: selected.row }, address: selected.verdict.target.ws };
  }

  async function writeSetting(options, args, context, kind, value) {
    const { row, view, verdict, setSetting } = options;
    if (kind === 'fast') return setSetting(kind, value);
    const binding = bind(context, args), cdp = view.cdp, address = verdict.target.ws;
    const selection = view.selectionKey();
    const authorize = async () => {
      await select(binding, args, context, controlScope, false, address);
      if (view.cdp !== cdp || cdp.wsUrl !== address || view.selectionKey() !== selection)
        mismatch('native_window_context_changed');
      await view.controlAuthorization();
    };
    return { ...await setCursorTaskSetting(cdp, row, kind, value, authorize), selection };
  }

  async function setSendSettings(options, args, context) {
    const { row, native, env, setSetting } = options;
    if (!args.routing_settings && !args.confirmed_target) {
      const model = args.model && await writeSetting(options, args, context, 'model', args.model);
      const effort = args.effort && await writeSetting(options, args, context, 'effort', args.effort);
      if (args.fast) await setSetting('fast', args.fast);
      if (args.created_session && env.routingSettings) {
        const actual = await Promise.resolve(env.routingSettings(row, native)).catch(() => null);
        if (actual) rememberRoutingSettings(row, actual);
      }
      return model || effort ? { model: model?.modelId || effort?.modelId,
        effort: effort ? effort.items.find(item => item.checked)?.id : undefined } : undefined;
    }
    const actual = await env.desktopRoutingSettings(row, native, !!args.confirmed_target).catch(() => null);
    if (actual) rememberRoutingSettings(row, actual);
    if (args.routing_settings) {
      const target = { app, project: fusionProject(args.project_path), when: args.when || 'idle', ...args.routing_settings };
      const reason = automaticSessionReason(target, { ...row,
        statusKnown: actual?.statusKnown === true, busy: actual?.busy, waiting: actual?.waiting }, actual);
      if (!reusableSessionReason(reason))
        throw Object.assign(new TaskAdapterError('definitely_not_applied', reason), { routingReason: reason });
    } else if (!actual?.statusKnown || actual.model !== args.confirmed_target.model
        || routingEffort(app, actual.effort) !== routingEffort(app, args.confirmed_target.effort)) {
      reject('definitely_not_applied', 'native_settings_receipt_unconfirmed');
    } else if (actual.busy || actual.waiting) {
      reject('definitely_not_applied', 'session_busy_or_waiting');
    }
    if (args.fast) await setSetting('fast', args.fast);
    return { model: actual.model, effort: actual.effort };
  }

  async function send(binding, args, context) {
    const transport = await taskTransport();
    const { assertSendMode, executeAgentControl } = await agentControl();
    transport.selectArgs(args, true);
    const when = args.when || 'idle';
    assertSendMode(app, when);
    const tracked = args.task_dispatch === true;
    if (tracked && when !== 'idle') reject('unsupported', 'native_task_control_receipt_unavailable');
    const desktopDispatch = tracked || !!(args.routing_settings || args.created_session && args.confirmed_target);
    return transport.withNativeControl(context.device, args, context.auth,
      { allowBusy: when !== 'idle', desktopDispatch }, async controls => {
        const { view, row, verdict, env, events, requestId, sel, native } = controls;
        const exact = { ...binding, projectPath: binding.projectPath || row.workspace };
        const receipt = (outcome, facts = {}) => {
          const ids = { nativeRequestId: requestId, nativeMessageId: facts.nativeMessageId, nativeTurnId: facts.nativeTurnId,
            generationId: facts.generationId, nativeQueueId: facts.nativeQueueId };
          return useful(exact, context, { outcome, ...facts, ...ids, proof: evidence('submission', exact, ids) });
        };

        const settings = await setSendSettings(controls, args, context);
        const cdp = view.cdp, selection = view.selectionKey();
        let steerTarget;
        if (when === 'now') {
          if (cdp.wsUrl !== verdict.target.ws) mismatch('native_window_context_changed');
          steerTarget = await readCursorSteerTarget(cdp, row);
          if (!idValue(steerTarget?.generationId))
            reject('definitely_not_applied', 'native_turn_inactive');
        }
        let approvalInitialization;
        if (args.created_session) {
          await view.controlAuthorization();
          approvalInitialization = nativeDefaultApproval(row.threadId, args.new_task_approval_mode, { requireRequested: true });
          context.auth?.onApprovalInitialization?.(approvalInitialization);
          if (approvalInitialization.state === 'blocked') reject('definitely_not_applied', 'native_task_approval_initialization_blocked');
        }
        await view.controlAuthorization();
        context.auth?.beforeAction?.();
        context.auth?.beforeSubmit?.({ requestId, threadId: sel.threadId, method: 'send' });
        // The bound Session is the existing Cursor composer transport. The
        // adapter owns the evidence and the external operation identity.
        view.cursorTaskSend = { requestId, steerGenerationId: steerTarget?.generationId, settings };
        try {
          await executeAgentControl(view, { action: 'send', text: args.message, when: steerTarget ? 'queue' : when, requestId });
          await env.waitForAck?.(events, requestId);
        } catch (cause) {
          if (cause.outcomeUnknown === false) throw cause;
          throw new TaskAdapterError('outcome_unknown', 'native_send_outcome_unknown', { cause });
        } finally { delete view.cursorTaskSend; }

        const sent = events.findLast(event => event.t === 'sent' && event.requestId === requestId
          && event.sel === view.selectionKey() && !event.pending);
        const checkBinding = async () => {
          await select(exact, taskInput({ ...args, project: row.workspace }), context, controlScope, false, verdict.target.ws);
          if (view.cdp !== cdp || cdp.wsUrl !== verdict.target.ws || view.selectionKey() !== selection)
            mismatch('native_window_context_changed');
        };
        if (steerTarget) {
          const nativeQueueId = idValue(sent?.queueId) ? sent.queueId : undefined;
          let nativeMessageId = idValue(sent?.messageId) ? sent.messageId : undefined;
          let promoted, observed;
          const lateSend = () => {
            const delivery = promoted?.delivery;
            if (nativeQueueId && nativeMessageId && idValue(steerTarget.turnId) && nativeMessageId !== steerTarget.turnId
                && promoted?.threadId === row.threadId && promoted.queueId === nativeQueueId
                && delivery?.kind === 'promoting_to_steer' && delivery.injectionId === nativeQueueId
                && delivery.messageId === nativeMessageId && delivery.expectedRunId === steerTarget.generationId)
              return steerTarget;
          };
          try {
            if (nativeQueueId) {
              promoted = await promoteCursorTaskQueue(cdp, row,
                { id: nativeQueueId, runId: steerTarget.generationId, turnId: steerTarget.turnId,
                  requestId, text: args.message }, async () => {
                  await checkBinding();
                  await view.controlAuthorization();
                });
              if (idValue(promoted?.messageId)) nativeMessageId = promoted.messageId;
            }
            await checkBinding();
            if (nativeMessageId) observed = await readCursorSteerSubmission({ cdp }, row, nativeMessageId, args.message, nativeQueueId);
            await checkBinding();
          } catch {
            return receipt('unknown', { nativeQueueId, nativeMessageId, lateSend: lateSend(), reason: 'native_steer_receipt_unconfirmed' });
          }
          const generationId = idValue(observed?.requestId) ? observed.requestId : undefined;
          const facts = { nativeQueueId, nativeMessageId, generationId };
          if (generationId && generationId !== steerTarget.generationId)
            return receipt('unknown', { ...facts, reason: 'native_steer_generation_changed',
              ...(!observed.isSteer && { nativeTurnId: observed.messageId }) });
          const delivery = promoted?.delivery;
          if (!nativeQueueId || !nativeMessageId || promoted?.threadId !== row.threadId
              || promoted.queueId !== nativeQueueId || promoted.messageId !== nativeMessageId
              || promoted.generationId !== steerTarget.generationId
              || delivery?.kind !== 'promoting_to_steer' || delivery.injectionId !== nativeQueueId
              || delivery.expectedRunId !== steerTarget.generationId || delivery.messageId !== nativeMessageId
              || !observed?.isSteer || !observed.queueConsumed || promoted.messageRequestId !== observed.requestId
              || (observed.requestId !== '' && generationId !== steerTarget.generationId) || nativeMessageId === steerTarget.turnId)
            return receipt('unknown', { ...facts, queued: promoted?.stillQueued === true, lateSend: lateSend(),
              reason: promoted?.reason || 'native_steer_receipt_unconfirmed' });
          return receipt('submitted', { ...facts, generationId: delivery.expectedRunId, nativeTurnId: steerTarget.turnId });
        }
        if (sent?.queued || sent?.queueId) {
          const queue = idValue(sent.queueId) ? { nativeQueueId: sent.queueId, queued: true } : {};
          if (queue.queued) return receipt('submitted', { ...queue, approvalInitialization });
        }
        if (!idValue(sent?.messageId)) {
          const failed = events.some(event => ['sendFailed', 'send_failed'].includes(event.t) && event.requestId === requestId);
          const pending = events.some(event => event.t === 'sent' && event.requestId === requestId && event.pending);
          return receipt('unknown', { reason: failed ? 'native_send_failed'
            : pending ? 'native_receipt_pending' : 'native_receipt_unconfirmed', approvalInitialization });
        }
        let turn;
        try {
          const source = env.sourceFor(row, native);
          if (source.cdp.wsUrl !== verdict.target.ws) mismatch('native_window_context_changed');
          await checkBinding();
          try {
            turn = await readCursorSubmission(source, row, sent.messageId, args.message);
          }
          catch (error) {
            if (error.code === 'native_project_context_mismatch' || error.code === 'native_task_scope_unverifiable') throw error;
          }
          await checkBinding();
        } catch {
          return receipt('unknown', { reason: 'native_read_binding_changed', nativeMessageId: sent.messageId, approvalInitialization });
        }
        // An exact composer receipt is already a user message. If generation
        // readback is missing, persist the exact ID for task reconciliation.
        if (tracked && !turn)
          return receipt('unknown', { reason: 'native_submission_receipt_unverifiable', nativeMessageId: sent.messageId, approvalInitialization });
        return receipt('submitted', { nativeMessageId: sent.messageId, nativeTurnId: turn?.turnId,
          generationId: turn?.generationId, approvalInitialization });
      }, context.deps);
  }

  async function reconcileSteer(binding, args, context) {
    const { lateSend, nativeMessageId, nativeQueueId, operation_id: nativeRequestId } = args;
    if (!lateSend) return null;
    const observed = await retryNativeWindowRead(() => select(binding, args, context, readScope),
      async ({ address, row, env, native }, reselect) => {
        if (!binding.projectPath && row.workspace) return null;
        const source = env.sourceFor(row, native);
        if (source.cdp.wsUrl !== address) mismatch('native_window_context_changed');
        const value = await readCursorSteerSubmission(source, row, nativeMessageId, args.message, nativeQueueId);
        await reselect();
        return value;
      });
    if (!observed?.isSteer || !observed.queueConsumed || observed.requestId !== '' && observed.requestId !== lateSend.generationId)
      return null;
    const ids = { nativeRequestId, nativeQueueId, nativeMessageId, nativeTurnId: lateSend.turnId, generationId: lateSend.generationId };
    return useful(binding, context, { outcome: 'submitted', ...ids, proof: evidence('submission', binding, ids) });
  }

  async function observe(binding, { task, args }, context) {
    const query = task ? taskInput(task) : args;
    const messageId = task ? task.native_message_id || task.dispatch_boundary?.message_id : args.after_message_id;
    const done = (fields, exact = binding) => useful(exact, context, fields);
    if (task && task.device !== deviceId(context)) return done({ state: 'unknown', reason: 'task_not_found' });
    try {
      const { selected, value } = await retryNativeWindowRead(() => select(binding, query, context, task ? undefined : readScope),
        async (selected, reselect) => {
          const { row, address, env, native } = selected;
          const source = env.sourceFor(row, native);
          if (source.cdp.wsUrl !== address) mismatch('native_window_context_changed');
          const value = await readCursorTaskProgress(source, row, { after_message_id: messageId,
            expected_prompt: task?.prompt ?? args?.expected_prompt, expected_turn_id: task?.native_turn_id ?? task?.approval_native_turn_id ?? args?.expected_turn_id,
            expected_cancel_turn_id: task?.note === 'native_cancel_requested_unconfirmed' ? task.cancel_native_turn_id : args?.expected_cancel_turn_id,
            expected_native_generation_id: task?.cancel_native_generation_id || task?.native_generation_id || args?.expected_native_generation_id });
          await reselect();
          return { selected, value };
        });
      const turn = { nativeMessageId: messageId, nativeTurnId: value.nativeTurnId, generationId: value.nativeGenerationId };
      const pending = value.waitingRequest;
      const ids = { ...turn, requestId: pending?.id, toolUseId: pending?.native?.requestId,
        ...(pending?.native ? { requestMessageId: messageId, requestTurnId: pending.native.turnId,
          requestNativeMessageId: pending.native.messageId, requestNativeId: pending.native.requestId } : {}) };
      return done({ ...turn, activeTurn: turn,
        state: value.cancelled ? 'cancelled' : value.exactFailure ? 'failed' : value.completed ? 'completed'
          : pending ? 'waiting' : value.busy ? 'running' : 'idle',
        pendingRequest: pending && { requestId: pending.id, kind: pending.kind, native: pending },
        output: value.last, error: value.error, proof: evidence('observation', selected.binding, ids) }, selected.binding);
    } catch (error) {
      return done({ state: 'unknown', reason: error.code || 'native_info_unavailable' });
    }
  }

  function validateOwnedTask(task, context) {
    if (task.device !== deviceId(context) || !task.native_request_id || task.native_request_id !== task.task_id)
      mismatch('native_receipt_task_mismatch');
    if (!task.project) mismatch('task_project_missing');
    if (!idValue(task.native_message_id)) mismatch('native_receipt_missing');
  }

  async function prepare(binding, { task, options }, context, kind) {
    validateOwnedTask(task, context);
    if (task.state !== 'WAITING' || task.pending?.kind !== kind || options.kind !== kind || task.pending.id !== options.request_id)
      mismatch('native_approval_not_current');
    const nativeRequest = task.pending.native;
    if (!nativeRequest?.generationId || task.native_generation_id && task.native_generation_id !== nativeRequest.generationId
        || task.native_turn_id && task.native_turn_id !== nativeRequest.turnId) mismatch('native_request_turn_mismatch');
    const query = taskInput(task);
    const selected = await select(binding, query, context, controlScope);
    const { env, address, row, native } = selected;
    const prepareNative = kind === 'question' ? prepareCursorNativeQuestion : prepareCursorNativePermission;
    const source = env.sourceFor(row, native);
    if (source.cdp.wsUrl !== address) mismatch('native_window_context_changed');
    const release = leaseWindow(app, row.windowId, {}, true);
    try {
      const submit = await prepareNative(source, row, task.native_message_id, task.pending, { ...options,
        beforeAction: () => select(selected.binding, query, context, controlScope, false, address) });
      return { binding: selected.binding, requestId: options.request_id, task, submit, release };
    } catch (error) { release(); throw error; }
  }

  async function decision(action, prepared, context) {
    const { task, requestId, binding } = prepared;
    const ids = { requestId, nativeMessageId: task.native_message_id, nativeTurnId: task.pending.native.turnId,
      generationId: task.pending.native.generationId, toolUseId: task.pending.native.requestId };
    return useful(binding, context, { action, ...ids, outcome: await prepared.submit() === true ? 'confirmed' : 'unknown',
      proof: evidence(action, binding, ids) });
  }

  async function checkCancel(binding, task, context) {
    validateOwnedTask(task, context);
    if (typeof task.prompt !== 'string' || !task.prompt.trim()) mismatch('native_cancel_prompt_missing');
    const selected = await select(binding, taskInput(task), context, controlScope);
    const source = selected.env.sourceFor(selected.row, selected.native);
    if (source.cdp.wsUrl !== selected.address) mismatch('native_window_context_changed');
    const checked = await prepareCursorCancel(source, selected.row, task.native_message_id,
      { prompt: task.prompt, generationId: task.cancel_native_generation_id || task.native_generation_id,
        turnId: task.cancel_native_turn_id ?? task.native_turn_id });
    return { ...selected, checked, cancelBinding: { native: checked.token, transport: selected.address,
      turnId: checked.turn.turnId, generationId: checked.turn.generationId } };
  }

  async function setting(operation, args, context) {
    const transport = await taskTransport();
    const { readAgentSetting } = await agentControl();
    return transport.withNativeControl(context.device, args, context.auth,
      { allowBusy: true, preserveDraft: true, readOnly: operation === 'read' },
      async options => {
        const { view, events, requestId, row, native, env } = options;
        const value = operation === 'read' ? await readAgentSetting(view, args.kind, events, requestId)
          : await writeSetting(options, args, context, args.kind, args.value);
        if (args.kind !== 'fast' && env.routingSettings) {
          const actual = await Promise.resolve(env.routingSettings(row, native)).catch(() => null);
          if (actual) rememberRoutingSettings(row, actual);
        }
        return value;
      }, context.deps);
  }

  return protectDesktopTaskAdapter({
    contractVersion: TASK_ADAPTER_VERSION,
    async probeRuntime(context) {
      const { desktopTaskTransport: transport, readLegacyNativeCatalog, probeLegacyNativeApp } = await desktopRuntime();
      if (context.legacyCursorSessions) {
        const env = await transport.resolveDeps(context.deps), id = deviceId(context), native = await env.nativeInfo(id, app);
        for (const row of context.legacyCursorSessions) if ((await transport.evaluate(row, app, native, env, id)).ok)
          return { app, ready: true };
        return { app, ready: false };
      }
      const snapshot = await (context.legacyCatalog?.() || readLegacyNativeCatalog(context.device, context.allowSession, context.deps));
      const report = await probeLegacyNativeApp(app, snapshot, { existingSessionInteractions: true });
      return { app, state: report.service_available ? 'ready' : 'unavailable', observedAt: Date.now(),
        sessions: report.sessions.map(row => bind(context, row)), operations: report.actions,
        ready: !!snapshot.snapshot.ready, pendingWindows: snapshot.snapshot.pendingWindows || 0, legacy: report };
    },
    async listSessions(context, query) {
      if (query.routing) {
        const transport = await taskTransport();
        const route = await transport.routeSession(context.device, query.routing, context.auth, query.free, context.deps);
        return { route, sessions: route?.thread_id ? [bind(context, { ...route, project: query.routing.project.root })] : [] };
      }
      const { sessions } = await context.sessionSnapshot();
      return { sessions: sessions.filter(row => row.app === app && !row.host)
        .map(row => ({ ...bind(context, row), session: row })) };
    },
    async readSession(binding, args, context) {
      const row = await context.selectSession(args);
      return readDesktopSession(binding, args, context, row);
    },
    validateTask({ model }) { return { model }; },
    async planCreate(input, context) {
      const transport = await taskTransport();
      transport.requireScope(context.auth, controlScope);
      const env = await transport.resolveDeps(context.deps);
      const id = deviceId(context);
      if (!await env.validDevice(id)) reject('definitely_not_applied', 'device_pairing_revoked');
      if (!input.project) mismatch('invalid_task');
      return { input, binding: bind(context, input), env, id };
    },
    async createSession(plan, context) {
      const transport = await taskTransport();
      const { input, binding, env, id } = plan;
      const result = await transport.createDesktopTaskSession(env, id, input, context.auth, reviewer(context, env), () => {
        context.auth.authorizeDispatch?.();
        context.auth.beforeCreate?.();
      });
      const created = { ...binding, windowId: result.window_id, threadId: result.thread_id,
        nativeSessionId: result.thread_id, transportAddress: result.transport };
      return useful(created, context, { outcome: 'submitted', proof: evidence('creation', created) });
    },
    async verifyBinding(binding, { args }, context) {
      const result = await select(binding, args, context, controlScope, true);
      return { binding: result.binding, proof: evidence('binding', result.binding) };
    },
    send,
    steer: (binding, args, context) => send(binding, { ...args, when: 'now' }, context),
    readProgress: observe,
    reconcile: (binding, input, context) => input.task ? observe(binding, input, context) : reconcileSteer(binding, input.args, context),
    async prepareCancel(binding, { task }, context) {
      const release = leaseWindow(app, binding.windowId, {}, true);
      try {
        const checked = await checkCancel(binding, task, context);
        return { binding: checked.binding, supported: true, native: checked.cancelBinding };
      } finally { release(); }
    },
    async cancel(binding, { task, options }, context) {
      const release = leaseWindow(app, binding.windowId, {}, true);
      try {
        const { checked, address, cancelBinding, binding: exact } = await checkCancel(binding, task, context);
        if (options.binding?.transport !== address || options.binding.native !== cancelBinding.native
            || options.binding.generationId !== cancelBinding.generationId || options.binding.turnId !== cancelBinding.turnId)
          mismatch('native_cancel_turn_changed');
        await select(exact, taskInput(task), context, controlScope, false, address);
        const ids = { requestId: task.native_request_id, nativeMessageId: task.native_message_id,
          nativeTurnId: cancelBinding.turnId, generationId: cancelBinding.generationId };
        const ack = await checked.stop();
        return useful(exact, context, { action: 'cancel', outcome: ack === true ? 'acknowledged' : 'unknown', ...ids,
          proof: evidence('cancel', exact, ids), reason: ack === true ? '' : 'native_cancel_receipt_unconfirmed' });
      } finally { release(); }
    },
    verifyCancel: observe,
    prepareApproval: (binding, input, context) => prepare(binding, input, context, 'permission'),
    prepareQuestion: (binding, input, context) => prepare(binding, input, context, 'question'),
    approve: (_binding, prepared, context) => decision('approve', prepared, context),
    answerQuestion: (_binding, prepared, context) => decision('answer', prepared, context),
    subscribeSignals: (context, notify) => desktopSignals(app, context, notify),
    readSettings: async (_binding, args, context) => ['model', 'effort'].includes(args.kind)
      ? (await taskTransport()).readDesktopNativeSetting(context.device, args, context.auth, context.deps) : setting('read', args, context),
    updateSettings: (_binding, args, context) => setting('write', args, context),
    async readQueue(_binding, args, context) {
      const transport = await taskTransport();
      return transport.withNativeControl(context.device, args, context.auth, { readOnly: true, allowBusy: true, preserveDraft: true },
        async ({ view, events }) => {
          await view.pollChat(true, true);
          const selection = view.selectionKey();
          const chat = events.findLast(event => event.t === 'chat' && event.sel === selection);
          if (!chat) reject('temporarily_unavailable', 'native_receipt_missing');
          return { selection, queued: chat.chat?.queued || [] };
        }, context.deps);
    },
    async queueAction(_binding, args, context) {
      if (!['read', 'edit', 'send', 'remove'].includes(args.queue_action)) unsupported();
      if (args.queue_action === 'edit' && !String(args.text || '').trim()) reject('definitely_not_applied', 'invalid_text');
      const transport = await taskTransport();
      const { executeAgentControl } = await agentControl();
      return transport.withNativeControl(context.device, args, context.auth,
        { allowBusy: true, preserveDraft: true, retryRead: args.queue_action === 'read' },
        async ({ view, requestId }) => {
          try {
            const { value } = await executeAgentControl(view, { action: 'queue', requestId,
              message: { action: args.queue_action, id: args.queue_id, text: args.text } });
            return { ...value, state: 'ACKNOWLEDGED' };
          } catch (cause) {
            throw new TaskAdapterError(args.queue_action === 'read' ? 'temporarily_unavailable' : 'outcome_unknown',
              cause.code || cause.message, { cause });
          }
        }, context.deps);
    },
    manageSession: async (_binding, args, context) => (await taskTransport()).manageNativeSession(context.device, args, context.auth, context.deps),
  });
}
