import { automaticSessionReason, rememberRoutingSettings, reusableSessionReason, routingEffort } from '../../agent/task-routing.mjs';
import { nativeDefaultApproval } from '../../agent/new-task-approval.mjs';
import { fusionProject } from '../../fusion/state.mjs';
import { leaseWindow, windowOperationLocked } from '../../window-use.mjs';
import { devinActionProfileKey, isDevinAcpReceipt, prepareDevinAcpCancel, prepareDevinLegacyCancel, prepareDevinNativePermission,
  prepareDevinNativeQuestion, readDevinActionProfile, readDevinActionProfiles, readDevinProgress,
  devinQueueTextProof, devinRecoveryWindow, readDevinQueuedSubmission, recoverDevinSubmission } from './task-native.mjs';
import { matchesDevinNativePrompt } from '../../integrations/ra-mcp/devin-receipt.mjs';
import { readNativeContext, assertNativeProject } from '../shared/desktop-task-context.mjs';
import { readDesktopSession } from '../shared/read-desktop-session.mjs';
import { retryNativeWindowRead } from '../shared/desktop-task-context.mjs';
import { desktopSignals } from '../shared/desktop-signals.mjs';
import { workspaceAllowsSession } from '../../integrations/ra-mcp/workspace.mjs';
import { evidence, TASK_ADAPTER_VERSION, TaskAdapterError, taskBinding } from '../../integrations/ra-mcp/task-adapter.mjs';

const desktopRuntime = () => import('../shared/desktop-task-runtime.mjs');
const transportFor = async () => (await desktopRuntime()).desktopTaskTransport;
const fail = (kind, code) => { throw new TaskAdapterError(kind, code); };
const mismatch = code => fail('binding_mismatch', code);
const unsupported = code => fail('unsupported', code || 'native_operation_unsupported');
const scopeRead = ['ra:read', 'ra:control'], scopeWrite = ['ra:control'];
const idValue = value => typeof value === 'string' && !!value && value.length <= 300 && !/[\0\r\n]/.test(value);
const deviceId = context => typeof context.device === 'string' ? context.device : context.device?.id;
const addressed = task => ({ app: task.app, thread_id: task.thread_id, window_id: task.window_id, project_path: task.project });
const result = (binding, context, fields) => ({ binding, operationId: context.operationId,
  clientRequestId: context.clientRequestId, idempotencyKey: context.idempotencyKey, observedAt: Date.now(), ...fields });
const reportAction = (supported, available, reason, unknown) => ({
  available: !!available, status: !supported ? 'unsupported' : available ? 'supported' : unknown ? 'UNKNOWN' : 'temporarily_unavailable',
  reason: available ? '' : reason,
});

export function createDevinTaskAdapter(definition) {
  const app = definition.id, implementation = definition.task.capabilities;
  const bind = (context, row) => taskBinding(definition, context.device, row);
  const reviewer = (context, env) => context.auth?.allowSession || env.allowSession || workspaceAllowsSession;

  async function select(binding, args, context, scope, { catalog = false, address } = {}) {
    const transport = await transportFor(), sel = transport.selectArgs(args);
    if (scope) transport.requireScope(context.auth, scope);
    if (sel.app !== app || binding.app !== app || binding.deviceId !== deviceId(context)
        || binding.threadId !== sel.threadId || binding.windowId !== sel.windowId
        || binding.transportId !== definition.task.transports.window) mismatch('binding_mismatch');
    context.assertDevice?.();
    const env = await transport.resolveDeps(context.deps);
    const selected = await transport.selectSession(deviceId(context), sel, env, reviewer(context, env),
      args.project_path, null, catalog);
    const target = selected.verdict.target.ws;
    if (address && target !== address) mismatch('native_window_context_changed');
    return { ...selected, address: target, env, binding: { ...binding,
      projectPath: binding.projectPath ?? selected.row.workspace, session: selected.row } };
  }

  function nativeSource({ env, row, native, address }) {
    const source = env.sourceFor(row, native);
    if (source.cdp.wsUrl !== address) mismatch('native_window_context_changed');
    return source;
  }

  function ownedTask(task, context) {
    if (task.device !== deviceId(context) || !task.native_request_id || task.native_request_id !== task.task_id)
      mismatch('native_receipt_task_mismatch');
    if (!task.project || !idValue(task.native_message_id)) mismatch('native_receipt_missing');
  }

  async function probeRuntime(context) {
    const { desktopTaskTransport: transport, readDesktopCatalog } = await desktopRuntime();
    const { env, id, rows, reviewer: allowed, native, snapshot } = await
      (context.legacyCatalog?.() || readDesktopCatalog(context.device, context.allowSession, context.deps));
    const directory = rows.filter(row => row.app === app);
    const [selections, windows, ui] = await Promise.all([
      Promise.all(directory.map(async row => ({ row, verdict: await transport.evaluate(row, app, native, env, id) }))),
      transport.creationWindows(app, '', native, env, allowed, true),
      env.capabilities(app),
    ]);
    const valid = selections.filter(item => item.verdict.ok);
    const profiles = valid.length
      ? await readDevinActionProfiles(valid, row => env.sourceFor(row, native)).catch(() => new Map()) : new Map();
    const sessions = [], limited = [];
    for (const { row, verdict } of selections) {
      const item = { app, window_id: row.windowId, thread_id: row.threadId, title: row.title || '',
        workspace: row.workspace || '', native: verdict.ok, backend: false, sendable: verdict.ok && !row.busy && !row.waiting,
        busy: !!row.busy, waiting: row.waiting || '', native_actions: profiles.get(devinActionProfileKey(row.windowId, row.threadId)) || null };
      if (verdict.ok) sessions.push(item);
      else limited.push({ ...item, reason: verdict.reason });
    }
    const supports = name => sessions.some(session => session.native_actions?.[name]?.available === true);
    const catalogUnknown = !!native.catalogReady && !native.catalogReady(app);
    const actionUnknown = catalogUnknown || sessions.length > 0 && !sessions.some(session => session.native_actions);
    const hasSessions = sessions.length > 0, create = windows.length > 0, ready = hasSessions || create;
    const actions = {
      create_task: reportAction(true, ready, 'create_task_no_native_session', catalogUnknown),
      create_session: reportAction(true, create, 'create_session_adapter_unavailable', catalogUnknown),
      send: reportAction(true, hasSessions, 'send_adapter_unavailable', catalogUnknown),
      cancel: reportAction(implementation.exactCancel, supports('cancel'), 'devin_no_confirmed_cancellable_turn', actionUnknown),
      approve: reportAction(implementation.permissionApproval, supports('questions'), 'native_approval_adapter_unavailable', actionUnknown),
      pause: reportAction(false, false, 'native_pause_unsupported'),
    };
    const limitations = [];
    if (catalogUnknown) limitations.push('native_catalog_not_ready');
    for (const reason of ['native_cdp_unavailable', 'native_window_not_ready'])
      if (limited.some(session => session.reason === reason)) limitations.push(reason);
    const unavailable = ['create_session','send','cancel','approve'].filter(action => !actions[action].available)
      .map(action => action + '_unavailable');
    if (!ready) unavailable.push('native_service_unavailable');
    return { app, state: ready ? 'ready' : 'unavailable', compatibility: await native.compatibility?.(app), operations: actions, sessions: valid.map(({ row }) => bind(context, row)),
      observedAt: Date.now(), ready: !!snapshot.ready, pendingWindows: Number(snapshot.pendingWindows) || 0,
      legacy: { app, name: definition.name, available: ready, native: hasSessions, service_available: ready, can_create_session: create,
        can_create_task: ready, sessions, limited, limitations, unavailable, actions, task_submission_modes: definition.task.submissionModes || ['idle'],
        capabilities: { ...ui, send: hasSessions, read: directory.length > 0, progress: hasSessions, create_task: ready, create_session: create,
          cancel: actions.cancel.available, approve: actions.approve.available, approvals: actions.approve.available,
          questions: supports('questions'), model: hasSessions && !!ui.model, effort: hasSessions && !!ui.effort, fast: hasSessions && !!ui.fast,
          queue: supports('queue'), steer: supports('steer') } } };
  }

  async function checkSendMode(source, row, when) {
    if (when === 'idle') return;
    const profile = await readDevinActionProfile(source, row);
    if (!profile) fail('temporarily_unavailable', 'native_info_unavailable');
    if (when === 'queue') {
      if (profile.queue?.available) return;
      if (profile.queue?.supported === false) unsupported();
      fail('temporarily_unavailable', 'native_queue_unavailable');
    }
    if (profile.runtime === 'legacy-acp' && profile.provider === 'devin-cli') unsupported();
    // Shared ACP supports mid-turn prompts or the existing native queue-now
    // workflow. An idle selected composer can submit without either.
    if (profile.steer?.available || profile.queueNow?.available || !row.busy && !row.waiting) return;
    if (profile.steer?.supported === false && profile.queueNow?.supported === false) unsupported();
    fail('temporarily_unavailable', 'send_adapter_unavailable');
  }

  async function applySettings({ row, native, env, setSetting }, args) {
    if (args.fast && (args.routing_settings || args.confirmed_target)) unsupported();
    if (!args.routing_settings && !args.confirmed_target) {
      for (const kind of ['model','effort','fast']) if (args[kind]) await setSetting(kind, args[kind]);
      if (args.created_session && env.routingSettings) {
        const actual = await Promise.resolve(env.routingSettings(row, native)).catch(() => null);
        if (actual) rememberRoutingSettings(row, actual);
      }
      return;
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
      fail('definitely_not_applied', 'native_settings_receipt_unconfirmed');
    } else if (actual.busy || actual.waiting) {
      fail('definitely_not_applied', 'session_busy_or_waiting');
    }
  }

  async function send(binding, args, context) {
    const transport = await transportFor();
    const { assertSendMode, executeAgentControl } = await import('../../agent/control.mjs');
    transport.selectArgs(args, true);
    const when = args.when || 'idle', tracked = args.task_dispatch === true;
    assertSendMode(app, when);
    if (tracked && when !== 'idle') unsupported('native_task_control_receipt_unavailable');
    const desktopDispatch = tracked || !!(args.routing_settings || args.created_session && args.confirmed_target);
    return transport.withNativeControl(context.device, args, context.auth, {
      allowBusy: when !== 'idle', desktopDispatch, requireWorkspaceTrust: true,
    }, async control => {
      const { view, row, env, verdict, events, requestId, native } = control;
      const exact = { ...binding, projectPath: binding.projectPath ?? row.workspace };
      const address = verdict.target.ws;
      let approvalInitialization, nativeSubmitObservation;
      const receipt = (outcome, facts = {}) => {
        const ids = { nativeRequestId: requestId, nativeMessageId: facts.nativeMessageId, nativeTurnId: facts.nativeTurnId,
          nativeQueueId: facts.nativeQueueId };
        return result(exact, context, { outcome, ...facts, ...ids, approvalInitialization, nativeSubmitObservation,
          proof: evidence('submission', exact, { ...ids, requestId: facts.pendingRequest?.requestId }) });
      };
      const source = nativeSource({ row, env, native, address });
      await checkSendMode(source, row, when);
      await applySettings(control, args);
      if (args.created_session) {
        await view.controlAuthorization();
        approvalInitialization = nativeDefaultApproval(row.threadId, args.new_task_approval_mode);
        context.auth?.onApprovalInitialization?.(approvalInitialization);
      }
      await view.controlAuthorization();
      context.auth?.beforeAction?.();
      context.auth?.beforeSubmit?.({ requestId, threadId: row.threadId, method: 'send' });
      view.devinTaskSend = true;
      try {
        await executeAgentControl(view, { action: 'send', text: args.message, requestId, when });
        await env.waitForAck?.(events, requestId);
      } catch (cause) {
        if (cause.code === 'native_devin_submission_not_triggered')
          throw Object.assign(new TaskAdapterError('definitely_not_applied', cause.code, { cause }), {
            nativeSubmitObservation: cause.nativeSubmitObservation,
          });
        if (cause.outcomeUnknown === false) throw cause;
        throw new TaskAdapterError('outcome_unknown', 'native_send_outcome_unknown', { cause });
      } finally { delete view.devinTaskSend; }

      const lastSent = events.findLast(event => event.t === 'sent' && event.requestId === requestId
        && event.sel === view.selectionKey());
      const sent = lastSent?.pending ? undefined : lastSent;
      nativeSubmitObservation = lastSent?.native_submit_observation;
      if (sent?.queued || sent?.queueId) {
        const queue = idValue(sent.queueId) ? { queued: true, nativeQueueId: sent.queueId } : {};
        if (when === 'now') return receipt('unknown', { ...queue,
          ...(queue.queued && { durableLateSend: true,
            lateSend: { baseline: sent.queueBaseline, textProof: devinQueueTextProof(requestId, args.message) } }),
          reason: 'native_immediate_send_unconfirmed_still_queued' });
        if (queue.queued) return receipt('submitted', queue);
      }
      if (!idValue(sent?.messageId)) {
        const failed = events.some(event => ['sendFailed','send_failed'].includes(event.t) && event.requestId === requestId);
        const pending = events.some(event => event.t === 'sent' && event.requestId === requestId && event.pending);
        return receipt('unknown', { reason: nativeSubmitObservation?.handler_called_at ? 'native_devin_submission_unconfirmed'
          : failed ? 'native_send_failed' : pending ? 'native_receipt_pending' : 'native_receipt_unconfirmed' });
      }
      const nativeMessageId = sent.messageId;
      let turn;
      try {
        await select(exact, addressed({ ...args, project: row.workspace }), context, scopeWrite, { address });
        if (isDevinAcpReceipt(nativeMessageId) && row.workspace) {
          const identity = await readNativeContext(source.cdp, app, row.threadId);
          assertNativeProject(identity, row.workspace, row.threadId);
          if (identity.app !== app) mismatch('native_project_context_mismatch');
          if (identity.provider === 'devin-cli') {
            try { turn = await readDevinProgress(source, row, { after_message_id: nativeMessageId, expected_prompt: args.message }); }
            catch (error) {
              if (error.code === 'native_project_context_mismatch' || error.code === 'native_task_scope_unverifiable') throw error;
            }
          }
        }
        await select(exact, addressed({ ...args, project: row.workspace }), context, scopeWrite, { address });
      } catch {
        return receipt('unknown', { nativeMessageId, reason: 'native_read_binding_changed' });
      }
      // The existing composer receipt proves acceptance even when the ACP
      // broker has not published its turn yet. Terminal/control proof is separate.
      const pending = turn?.waitingRequest;
      return receipt('submitted', { nativeMessageId, nativeTurnId: turn?.nativeTurnId ?? (idValue(sent.turnId) ? sent.turnId : undefined),
        ...(pending && { pendingRequest: { kind: pending.kind, requestId: pending.id, native: pending } }) });
    }, context.deps);
  }

  async function reconcileQueuedSend(binding, args, context) {
    const { lateSend, nativeQueueId, operation_id: nativeRequestId } = args;
    if (!lateSend) return null;
    const observed = await retryNativeWindowRead(() => select(binding, args, context, scopeRead),
      async (selected, reselect) => {
        const source = nativeSource(selected);
        const delivered = await readDevinQueuedSubmission(source, selected.row, nativeQueueId, {
          ...lateSend, operationId: nativeRequestId,
        });
        if (!delivered) return null;
        const baseline = lateSend.baseline;
        let append;
        if (baseline && delivered.turnId != null) {
          const disposition = delivered.turnId === baseline.turnId ? 'same_turn' : 'next_turn';
          const completed = disposition === 'next_turn' && await readDevinProgress(source, selected.row, {
            after_message_id: delivered.messageId, expected_prompt: delivered.prompt, expected_turn_id: delivered.turnId,
          }).catch(() => null);
          append = { original_native_message_id: baseline.anchor, disposition,
            state: completed?.exactCompletion && completed.resultId ? 'COMPLETED' : 'ACKNOWLEDGED',
            ...(completed?.exactCompletion && completed.resultId && { native_result_id: completed.resultId, output: completed.last }) };
        }
        await reselect();
        return { delivered, append };
      });
    if (!observed) return null;
    const { delivered, append } = observed;
    const ids = { nativeRequestId, nativeQueueId, nativeMessageId: delivered.messageId, nativeTurnId: delivered.turnId };
    return result(binding, context, { outcome: 'submitted', ...ids, nativeAppend: append, proof: evidence('submission', binding, ids) });
  }

  async function reconcileTask(binding, input, context) {
    const { task, options } = input;
    if (!options?.manualSubmission || !devinRecoveryWindow(task)) return observe(binding, input, context);
    if (task.device !== deviceId(context)) return result(binding, context, { state: 'unknown', reason: 'task_not_found' });
    try {
      return await retryNativeWindowRead(() => select(binding, addressed(task), context),
        async (selected, reselect) => {
          const found = await recoverDevinSubmission(nativeSource(selected), selected.row, task);
          await reselect();
          if (!found) return result(selected.binding, context, { state: 'unknown', reason: 'native_receipt_unconfirmed' });
          const { messageId, messageAt, userText, turnId, reply, replyId, dispatchedAt } = found;
          const ids = { nativeRequestId: task.task_id, nativeMessageId: messageId, nativeTurnId: turnId,
            resultId: replyId, dispatchedAt, messageAt };
          return result(selected.binding, context, { state: 'completed', ...ids, output: reply,
            recoveredSubmission: { dispatchedAt, messageAt, userText }, proof: evidence('observation', selected.binding, ids) });
        });
    } catch (error) {
      return result(binding, context, { state: 'unknown', reason: error.code || 'native_info_unavailable' });
    }
  }

  async function observe(binding, { task, args, options }, context) {
    if (task && task.device !== deviceId(context)) return result(binding, context, { state: 'unknown', reason: 'task_not_found' });
    const query = task ? addressed(task) : args;
    const nativeMessageId = task ? task.native_message_id || task.dispatch_boundary?.message_id : args.after_message_id;
    try {
      const { selected, value } = await retryNativeWindowRead(() => select(binding, query, context, task ? undefined : scopeRead),
        async (selected, reselect) => {
          const value = await readDevinProgress(nativeSource(selected), selected.row, { after_message_id: nativeMessageId, occupancy: options?.occupancy,
            expected_prompt: task?.prompt ?? args?.expected_prompt,
            expected_turn_id: task?.native_turn_id ?? task?.approval_native_turn_id ?? args?.expected_turn_id,
            expected_cancel_turn_id: task?.cancel_native_turn_id ?? args?.expected_cancel_turn_id });
          await reselect();
          return { selected, value };
        });
      const identity = { nativeMessageId, nativeTurnId: value.nativeTurnId };
      const pending = value.waitingRequest;
      return result(selected.binding, context, { ...identity, activeTurn: identity,
        state: value.cancelled ? 'cancelled' : value.exactFailure ? 'failed' : value.completed ? 'completed' : pending ? 'waiting' : value.dispatchIdle ? 'idle' : 'running',
        ...(value.dispatchIdle ? { dispatchLiveness: 'idle' } : {}),
        pendingRequest: pending && { kind: pending.kind, requestId: pending.id, native: pending },
        output: value.last, error: value.error,
        proof: evidence('observation', selected.binding, { ...identity, requestId: pending?.id, resultId: value.resultId }) });
    } catch (error) {
      if (options?.occupancy) {
        const { desktopTaskWindowGone, desktopTaskTransport } = await desktopRuntime();
        const env = await desktopTaskTransport.resolveDeps(context.deps);
        if (await desktopTaskWindowGone(binding, env).catch(() => false))
          return result(binding, context, { state: 'unknown', reason: 'native_window_closed', dispatchLiveness: 'gone',
            proof: evidence('observation', binding) });
      }
      return result(binding, context, { state: 'unknown', reason: error.code || 'native_info_unavailable' });
    }
  }

  async function prepare(binding, { task, options }, context, kind) {
    ownedTask(task, context);
    if (task.state !== 'WAITING' || task.pending?.kind !== kind || task.pending.id !== options.request_id || options.kind !== kind)
      mismatch('native_approval_not_current');
    const native = task.pending.native;
    if (!native || native.messageId !== task.native_message_id
        || task.native_turn_id != null && native.turnId !== task.native_turn_id) mismatch('native_request_turn_mismatch');
    const query = addressed(task);
    const selected = await select(binding, query, context, scopeWrite);
    const prepareNative = kind === 'question' ? prepareDevinNativeQuestion : prepareDevinNativePermission;
    const release = leaseWindow(app, selected.row.windowId, {}, true);
    try {
      const submit = await prepareNative(nativeSource(selected), selected.row, task.native_message_id, task.pending,
        { ...options, prompt: task.prompt, beforeAction: () => select(selected.binding, query, context, scopeWrite, { address: selected.address }) });
      return { binding: selected.binding, requestId: options.request_id, task, submit, release };
    } catch (error) { release(); throw error; }
  }

  async function decide(action, prepared, context) {
    const { task, binding, requestId } = prepared;
    const ids = { requestId, nativeMessageId: task.native_message_id, nativeTurnId: task.pending.native.turnId,
      nativeRequestId: task.pending.native.requestId ?? task.pending.native.rawId };
    return result(binding, context, { ...ids, action, outcome: await prepared.submit() === true ? 'confirmed' : 'unknown',
      proof: evidence(action, binding, ids) });
  }

  async function checkCancel(binding, task, context, expected) {
    ownedTask(task, context);
    if (typeof task.prompt !== 'string' || !task.prompt.trim()) mismatch('native_cancel_prompt_missing');
    const query = addressed(task), selected = await select(binding, query, context, scopeWrite, { address: expected?.transport });
    const prepareNative = isDevinAcpReceipt(task.native_message_id) ? prepareDevinAcpCancel : prepareDevinLegacyCancel;
    const checked = await prepareNative(nativeSource(selected), selected.row, task.native_message_id,
      { prompt: task.prompt, turnId: task.cancel_native_turn_id ?? task.native_turn_id, binding: expected?.native,
        beforeStop: () => select(selected.binding, query, context, scopeWrite, { address: selected.address }) });
    if (expected && expected.turnId !== checked.turn.turnId) mismatch('native_cancel_turn_changed');
    return { binding: selected.binding, checked, native: { native: checked.binding, transport: selected.address, turnId: checked.turn.turnId } };
  }

  function leaseCancelWindow(windowId) {
    const owner = {};
    if (windowOperationLocked(app, windowId, owner)) mismatch('native_session_claimed');
    // The ledger already owns the conversation mutation. Keep the window
    // alive and block bulk operations, but coexist with PWA read leases.
    return leaseWindow(app, windowId, owner);
  }

  async function controlSession(args, context, operation) {
    const transport = await transportFor();
    const { readAgentSetting, executeAgentControl } = await import('../../agent/control.mjs');
    const onlyRead = ['setting-read', 'queue-read'].includes(operation) || operation === 'queue-write' && args.queue_action === 'read';
    return transport.withNativeControl(context.device, args, context.auth,
      { allowBusy: true, preserveDraft: true, readOnly: onlyRead }, async options => {
        const { view, events, requestId, row, native, verdict, env, setSetting } = options;
        if (operation === 'queue-read') {
          await view.pollChat(true, true);
          const selection = view.selectionKey(), chat = events.findLast(event => event.t === 'chat' && event.sel === selection);
          if (!chat) fail('temporarily_unavailable', 'native_receipt_missing');
          return { selection, queued: chat.chat?.queued || [] };
        }
        if (operation === 'queue-write') {
          if (args.queue_action === 'send') {
            const profile = await readDevinActionProfile(nativeSource({ env, row, native, address: verdict.target.ws }), row);
            if (profile?.queueNow?.available !== true) fail('temporarily_unavailable', 'native_queue_unavailable');
          }
          try {
            const { value } = await executeAgentControl(view, { action: 'queue', requestId,
              message: { action: args.queue_action, id: args.queue_id, text: args.text } });
            return { ...value, state: 'ACKNOWLEDGED' };
          } catch (cause) {
            throw new TaskAdapterError(onlyRead ? 'temporarily_unavailable' : 'outcome_unknown', cause.code || cause.message, { cause });
          }
        }
        const value = operation === 'setting-read' ? await readAgentSetting(view, args.kind, events, requestId)
          : await setSetting(args.kind, args.value);
        if (args.kind !== 'fast' && env.routingSettings) {
          const actual = await Promise.resolve(env.routingSettings(row, native)).catch(() => null);
          if (actual) rememberRoutingSettings(row, actual);
        }
        return value;
      }, context.deps);
  }

  return {
    contractVersion: TASK_ADAPTER_VERSION,
    probeRuntime,
    async listSessions(context, query) {
      if (query.routing) {
        const transport = await transportFor();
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
      const transport = await transportFor();
      transport.requireScope(context.auth, scopeWrite);
      const env = await transport.resolveDeps(context.deps), id = deviceId(context);
      if (!await env.validDevice(id)) fail('definitely_not_applied', 'device_pairing_revoked');
      if (input.fast) throw new TaskAdapterError('unsupported', 'native_operation_unsupported');
      if (!input.project) mismatch('invalid_task');
      return { input, binding: bind(context, input), env, id };
    },
    async createSession({ input, binding, env, id }, context) {
      const transport = await transportFor();
      const value = await transport.createDesktopTaskSession(env, id, input, context.auth, reviewer(context, env), () => {
        context.auth.authorizeDispatch?.();
        context.auth.beforeCreate?.();
      });
      const created = { ...binding, windowId: value.window_id, threadId: value.thread_id,
        nativeSessionId: value.thread_id, transportAddress: value.transport };
      return result(created, context, { outcome: 'submitted', modelUnconfirmed: value.model_unconfirmed,
        proof: evidence('creation', created) });
    },
    async verifyBinding(binding, { args }, context) {
      const { binding: exact } = await select(binding, args, context, scopeWrite, { catalog: true });
      return { binding: exact, proof: evidence('binding', exact) };
    },
    send,
    steer: (binding, args, context) => send(binding, { ...args, when: 'now' }, context),
    readProgress: observe,
    ledger: {
      preflightUncommitted: task => task.dispatch_boundary?.phase === 'submit_preflight',
      canReconcileManually: task => !!devinRecoveryWindow(task),
      competesForRecoveredMessage: (task, { messageAt, userText }) => {
        const window = devinRecoveryWindow(task);
        return !!window && messageAt >= window.dispatchedAt && messageAt <= window.deadline
          && matchesDevinNativePrompt(userText, task.prompt);
      },
    },
    reconcile: (binding, input, context) => input.task ? reconcileTask(binding, input, context) : reconcileQueuedSend(binding, input.args, context),
    async prepareCancel(binding, { task }, context) {
      const release = leaseCancelWindow(binding.windowId);
      try {
        const proof = await checkCancel(binding, task, context);
        return { binding: proof.binding, supported: true, native: proof.native };
      } finally { release(); }
    },
    async cancel(binding, { task, options }, context) {
      if (!options.binding?.native || !options.binding.transport) mismatch('native_cancel_binding_missing');
      const release = leaseCancelWindow(binding.windowId);
      try {
        const proof = await checkCancel(binding, task, context, options.binding);
        const ids = { requestId: task.native_request_id, nativeMessageId: task.native_message_id, nativeTurnId: proof.native.turnId };
        let acknowledged;
        try { acknowledged = await proof.checked.stop(); }
        catch (cause) { throw new TaskAdapterError('outcome_unknown', 'native_cancel_receipt_unconfirmed', { cause }); }
        return result(proof.binding, context, { action: 'cancel', ...ids, outcome: acknowledged === true ? 'acknowledged' : 'unknown',
          proof: evidence('cancel', proof.binding, ids), reason: acknowledged === true ? '' : 'native_cancel_receipt_unconfirmed' });
      } finally { release(); }
    },
    verifyCancel: observe,
    prepareApproval: (binding, input, context) => prepare(binding, input, context, 'permission'),
    prepareQuestion: (binding, input, context) => prepare(binding, input, context, 'question'),
    approve: (_binding, prepared, context) => decide('approve', prepared, context),
    answerQuestion: (_binding, prepared, context) => decide('answer', prepared, context),
    subscribeSignals: (context, notify) => desktopSignals(app, context, notify),
    readSettings: async (_binding, args, context) => ['model','effort'].includes(args.kind)
      ? (await transportFor()).readDesktopNativeSetting(context.device, args, context.auth, context.deps)
      : controlSession(args, context, 'setting-read'),
    updateSettings: (_binding, args, context) => controlSession(args, context, 'setting-write'),
    readQueue: (_binding, args, context) => controlSession(args, context, 'queue-read'),
    queueAction: (_binding, args, context) => {
      if (!['read','edit','send','remove'].includes(args.queue_action)) unsupported();
      if (args.queue_action === 'edit' && !String(args.text || '').trim()) fail('definitely_not_applied', 'invalid_text');
      return controlSession(args, context, 'queue-write');
    },
    manageSession: async (_binding, args, context) => (await transportFor()).manageNativeSession(context.device, args, context.auth, context.deps),
  };
}
