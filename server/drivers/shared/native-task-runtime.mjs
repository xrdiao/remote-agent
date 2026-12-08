import { timing } from '../../task-timing.mjs';
import { failDesktopTask as fail } from './desktop-task-errors.mjs';
import { agentDefinitions, taskCatalogAgentIds as NAMES } from '../../agents/definitions.mjs';
import { fusionProject } from '../../fusion/state.mjs';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { setAgentSetting, manageAgentSession, runAgentControl } from '../../agent/control.mjs';
import { automaticSessionReason, rememberRoutingSettings, reusableSessionReason, routingEffort, routingKey, routingSettingsIndex } from '../../core/driver.mjs';
import { IS_WIN } from '../../../lib/platform.mjs';
import { sameWindowsRealProject } from '../../../lib/platform/windows.mjs';
import { workspaceAllowsSession } from '../../agent/task-workspace.mjs';
import { assertNativeProject } from './native-task-context.mjs';
import { getAgent } from '../../agents/registry-access.mjs';

const backgroundTask = app => agentDefinitions[app]?.task?.backgroundDesktop;
const isBackground = row => {
  const background = backgroundTask(row.app);
  return !!background && background.windowId === row.windowId;
};
const desktopHook = app => getAgent(app)?.desktopTask;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{4,160}$/;
const str = value => value == null ? '' : String(value);


function deviceIdOf(device) {
  const id = device && typeof device === 'object' ? device.id : device;
  if (typeof id !== 'string' || !id) fail('invalid_device');
  return id;
}

function authScopes(auth) {
  if (!auth) return null;
  if (Array.isArray(auth.scope)) return auth.scope;
  if (typeof auth.scope === 'string') return auth.scope.split(/\s+/).filter(Boolean);
  return null;
}

function requireScope(auth, needed) {
  const scopes = authScopes(auth);
  if (!scopes || !needed.some(scope => scopes.includes(scope))) fail('scope_required');
}

function selectArgs(args, withMessage = false) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('invalid_args');
  const app = str(args.app), windowId = str(args.window_id), threadId = str(args.thread_id);
  if (!NAMES.includes(app)) fail('invalid_app');
  if (!windowId || !threadId) fail('invalid_session_ref');
  if (withMessage) {
    const message = args.message;
    if (typeof message !== 'string' || !message.length || message.length > 16000 || message.includes('\0')) fail('invalid_message');
    if (args.operation_id !== undefined && !UUID.test(str(args.operation_id))) fail('invalid_operation_id');
  }
  return { app, windowId, threadId };
}

async function evaluate(row, app, native, env, deviceId) {
  if (row.host) return { ok: false, reason: 'remote_session' };
  if (isBackground(row)) {
    const evaluate = desktopHook(app)?.evaluateBackground;
    if (evaluate) return evaluate(row, env, deviceId);
    const info = await env.backendInfo?.(row.threadId, deviceId, row);
    if (!info?.exists || !info.allowed || !info.ready) return { ok: false, reason: backgroundTask(app).unavailable };
    return { ok: true, backend: true, writer: !!info.writer, writable: info.writable, resumable: info.resumable };
  }
  return { ok: false, reason: 'native_cdp_unavailable' };
}

async function selectSession(deviceId, sel, env, reviewer, project = '', createdContext = null, requireCatalog = false) {
  if (!await env.validDevice(deviceId)) fail('device_pairing_revoked');
  const { sessions = [] } = await env.snapshot(deviceId, sel.app, sel.threadId);
  const rows = sessions.filter(row => row && row.app === sel.app
    && str(row.windowId) === sel.windowId && str(row.threadId) === sel.threadId);
  const native = await env.nativeInfo(deviceId, sel.app);
  // A newly created native session may not yet be in the overview catalog.
  // Only task callers supply a canonical authorized project, and the native
  // context must independently prove the complete app/window/thread/project.
  if (!requireCatalog && project && (!rows.length || createdContext && rows.length === 1 && !rows[0].workspace)
      && (createdContext || typeof env.readContext === 'function')) {
    const context = createdContext || await env.readContext(sel, native);
    assertNativeProject(context, project, sel.threadId);
    const row = { ...rows[0], app: sel.app, windowId: sel.windowId, threadId: sel.threadId, workspace: project };
    if (rows.length) rows[0] = row;
    else rows.push(row);
  }
  if (rows.length !== 1) fail('session_not_found_or_ambiguous');
  const row = rows[0];
  if (project && !await (env.projectMatches || sameProject)(row.workspace, project)) fail('task_project_mismatch');
  if (typeof reviewer === 'function' && !reviewer(row)) fail('session_not_allowed');
  const verdict = await evaluate(row, sel.app, native, env, deviceId);
  if (!verdict.ok) fail(verdict.reason);
  return { row, native, verdict };
}

async function selectCreatedSession(id, sel, env, reviewer, args) {
  const proof = args.created_session;
  if (!proof || proof.task_id !== args.operation_id || proof.app !== sel.app || proof.project !== args.project_path
      || proof.window_id !== sel.windowId || proof.thread_id !== sel.threadId || !proof.transport
      || typeof env.readContext !== 'function') fail('native_creation_identity_mismatch');
  if (!isBackground(sel) || proof.transport !== backgroundTask(sel.app).transport)
    fail('native_creation_identity_mismatch');
  const selected = await selectSession(id, sel, env, reviewer, args.project_path, null, true);
  assertNativeProject(await env.readContext(sel, selected.native), args.project_path, sel.threadId);
  return selected;
}

function assertBinding(view, row, app, backend) {
  if (!view) fail('binding_mismatch');
  const windowId = str(row.windowId), threadId = str(row.threadId);
  const actualWindow = str(view.windowId);
  const expectedWindow = backend ? backgroundTask(app).windowId : windowId;
  if (view.app !== app || str(view.threadId) !== threadId || actualWindow !== expectedWindow
      || backend && view.nativeTransport !== expectedWindow) fail('binding_mismatch');
}

async function sameProject(workspace, project) {
  if (IS_WIN) return sameWindowsRealProject(workspace, project);
  if (str(workspace) === str(project)) return true;
  try { return fs.realpathSync(str(workspace)) === str(project); }
  catch { return false; }
}

let realDeps;
async function createRealDeps() {
  const [overview, registry, sessionModule, authModule] = await Promise.all([
    import('../../overview.mjs'), import('../../agents/registry.mjs'),
    import('../../session.mjs'), import('../../../lib/auth.mjs'),
  ]);
  const background = Object.values(registry.AGENT_REGISTRY).find(agent => agent.desktopTask?.environment);
  const backgroundEnv = background?.desktopTask.environment() || {};
  return {
    ...backgroundEnv,
    validDevice: async id => {
      const row = authModule.listDevices().find(device => device.id === id);
      return !!row && !authModule.needsTotp(row);
    },
    snapshot: (id, app, threadId, { rememberStatus } = {}) => overview.mcpOverviewSnapshot(id, app,
      { threadId, allowSession: workspaceAllowsSession, rememberStatus }),
    nativeInfo: async () => ({}),
    capabilities: async app => registry.getUiAdapter(app)?.capabilities || {},
    async routingTarget(app, project, requested) {
      if (requested.model && requested.effort) return requested;
      return app === background?.id ? backgroundEnv.routingTarget(project, requested) : requested;
    },
    routingSettings: backgroundEnv.routingSettings,
    projectMatches: sameProject,
    readContext: backgroundEnv.readBackendContext,
    manageSession: (id, row, action, name) => manageAgentSession(id, row, action, name),
    exactCancel: async (row, receipt, checkOnly, options) => {
      const verified = await backgroundEnv.exactBackendCancel(row, receipt, options);
      if (checkOnly) return { supported: true, binding: verified.binding, turnId: verified.turn.turnId,
        generationId: verified.turn.generationId };
      const ack = await verified.stop();
      return { supported: true, state: ack === true ? 'ACKNOWLEDGED' : 'UNKNOWN',
        reason: ack === true ? '' : 'native_cancel_receipt_unconfirmed', basis: 'native_exact_turn_ack' };
    },
    newRequestId: async () => crypto.randomUUID(),
    withSession: (id, client, action) => sessionModule.withTemporarySession(client, id, action),
    waitForAck: async (emitted, requestId) => {
      const ready = () => emitted.some(item => item.requestId === requestId
        && ((item.t === 'sent' && !item.pending && (item.messageId || item.queueId)) || item.t === 'sendFailed'));
      for (let i = 0; i < timing('desktop_event_ack_attempts') && !ready(); i++) await new Promise(resolve => setTimeout(resolve, timing('desktop_event_ack_poll')));
    },
    progress: async (id, row, args) => {
      const readback = await backgroundEnv.backendProgress?.(row, args);
      if (readback) return readback;
      const readPreview = async () => {
        let base;
        try { base = await overview.overviewPreview(id, { win: row.win, windowId: row.windowId, threadId: row.threadId }) || {}; }
        catch { return { available: false }; }
        const available = base.available === true;
        return {
          available,
          busy: !!row.busy,
          waiting: str(row.waiting),
          last: str(base.last),
          statusKnown: available && (row.statusKnown ?? (!!row.busy || !!row.waiting || !!row.run || !!base.run)),
          run: base.run || row.run || null,
          assistantAfter: false,
        };
      };
      return readPreview();
    },
  };
}

async function resolveDeps(deps) {
  if (deps) return deps;
  realDeps ||= await createRealDeps();
  return realDeps;
}

async function canCreateCodexSession(env) {
  return typeof env.createCodexSession === 'function' && (await env.codexCreationReady?.()) === true;
}

export async function readNativeTaskCatalog(device, reviewer, deps, options) {
  const env = await resolveDeps(deps), id = deviceIdOf(device);
  if (!await env.validDevice(id)) fail('device_pairing_revoked');
  reviewer = typeof reviewer === 'function' ? reviewer : env.allowSession;
  const [snapshot, native] = await Promise.all([env.snapshot(id, options?.app, undefined, options), env.nativeInfo(id)]);
  const rows = (snapshot.sessions || []).filter(row => row && NAMES.includes(row.app) && (!reviewer || reviewer(row)));
  return { env, id, rows, reviewer, snapshot, native };
}

export async function probeNativeTaskAgent(app, { env, id, rows, reviewer, native }, { existingSessionInteractions = false } = {}) {
  const list = rows.filter(row => row.app === app);
  const { name, task } = agentDefinitions[app];
  const impl = { create_session: !!task.capabilities.createSession, send: !!task.capabilities.send,
    cancel: !!task.capabilities.exactCancel, approve: !!task.approvalViaApi };
  // Codex can create a native session with App Server.
  const [verdicts, base, canCreateSession] = await Promise.all([
    Promise.all(list.map(row => evaluate(row, app, native, env, id))),
    env.capabilities(app),
    canCreateCodexSession(env),
  ]);
  const sessions = [], limited = [];
  for (const [index, row] of list.entries()) {
    const verdict = verdicts[index];
    const item = {
      app,
      window_id: str(row.windowId),
      thread_id: str(row.threadId),
      title: str(row.title),
      workspace: str(row.workspace),
      native: verdict.ok,
      backend: !!verdict.backend,
      sendable: verdict.ok && (verdict.writable !== false || verdict.resumable) && !row.busy && !row.waiting,
      busy: !!row.busy,
      waiting: str(row.waiting),
    };
    if (verdict.ok) sessions.push(item);
    else limited.push({ ...item, reason: verdict.reason });
  }
  const limitations = [];
  if (native.catalogReady && !native.catalogReady(app)) limitations.push('native_catalog_not_ready');
  if (limited.some(row => row.reason === 'codex_backend_native_owner')) limitations.push('codex_backend_native_owner');
  if (limited.some(row => row.reason === 'codex_backend_unavailable')) limitations.push('codex_backend_unavailable');
  if (limited.some(row => row.reason === 'native_cdp_unavailable')) limitations.push('native_cdp_unavailable');
  if (limited.some(row => row.reason === 'native_window_not_ready')) limitations.push('native_window_not_ready');
  const nativeSessionReady = sessions.length > 0;
  const writableSession = verdicts.some(verdict => verdict.ok && verdict.writable !== false);
  const canCreateTask = writableSession || canCreateSession;
  const serviceReady = nativeSessionReady || canCreateSession;
  const cancelSupported = impl.cancel && typeof env.exactCancel === 'function';
  const approveSupported = existingSessionInteractions ? task.capabilities.permissionApproval
    : impl.approve || typeof env.preparePermission === 'function';
  const canSend = impl.send && (writableSession || verdicts.some(verdict => verdict.ok && verdict.resumable));
  const canCancel = cancelSupported && writableSession;
  const canApprove = approveSupported && (existingSessionInteractions ? nativeSessionReady : canCreateTask);
  // Availability describes the adapter. A particular turn or pending request is checked separately.
  const action = (implemented, available, unavailableReason, unknown = false) => ({
    available: !!available,
    status: !implemented ? 'unsupported' : available ? 'supported' : unknown ? 'UNKNOWN' : 'temporarily_unavailable',
    reason: available ? '' : unavailableReason,
  });
  const catalogUnknown = native.catalogReady && !native.catalogReady(app);
  const supported = { create_session: canCreateSession, send: canSend, cancel: canCancel, approve: canApprove };
  const unavailable = Object.keys(impl).filter(key => !supported[key]).map(key => key + '_unavailable');
  if (!serviceReady) unavailable.push('native_service_unavailable');
  return {
    app,
    name,
    available: canCreateTask,
    native: nativeSessionReady,
    service_available: serviceReady,
    can_create_session: canCreateSession,
    can_create_task: canCreateTask,
    sessions,
    limited,
    limitations,
    actions: Object.freeze({
      create_task: action(impl.create_session || impl.send, canCreateTask, 'create_task_no_native_session', catalogUnknown),
      create_session: action(impl.create_session, canCreateSession, 'create_session_adapter_unavailable', catalogUnknown),
      send: action(impl.send, canSend, 'send_adapter_unavailable', catalogUnknown),
      cancel: action(cancelSupported, canCancel, 'native_cancel_adapter_unavailable', catalogUnknown),
      approve: action(approveSupported, canApprove, 'native_approval_adapter_unavailable', catalogUnknown),
      pause: action(false, false, 'native_pause_unsupported'),
    }),
    unavailable,
    task_submission_modes: task.submissionModes || ['idle'],
    capabilities: Object.freeze({
      ...base,
      send: canSend,
      read: list.length > 0,
      progress: nativeSessionReady,
      create_task: canCreateTask,
      create_session: canCreateSession,
      cancel: canCancel,
      approve: canApprove,
      model: nativeSessionReady && !!base.model,
      effort: nativeSessionReady && !!base.effort,
      fast: nativeSessionReady && !!base.fast,
      queue: nativeSessionReady && !!base.queue,
      steer: nativeSessionReady && !!base.steer,
      // Native registry support does not imply this MCP exposes the action;
      // override registry approval/question flags with real adapter support.
      approvals: canApprove,
      questions: task.capabilities.question && (existingSessionInteractions ? nativeSessionReady
        : serviceReady && typeof env.prepareQuestion === 'function'),
    }),
  };
}

function routingDirectoryRejection(row, seen, auth, project) {
  if (row.host) return 'remote_session';
  if (!row.threadId || !row.windowId) return 'missing_binding';
  if (row.dormant) return 'dormant';
  if (row.archived) return 'archived';
  if (row.workspaceMissing) return 'workspace_missing';
  if (seen.get(row.threadId) !== 1) return 'ambiguous_thread';
  if (auth.allowSession && !auth.allowSession(row)) return 'access_denied';
  return fusionProject(row.workspace)?.id !== project.id ? 'project_mismatch' : '';
}

export async function reusableNativeSessions(device, { app, project, model, effort, when }, auth, free, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device);
  const diagnostic = auth.routeDiagnostic;
  requireScope(auth, ['ra:control']);
  if (!await env.validDevice(id)) fail('device_pairing_revoked');
  const requested = { model: model || undefined, effort: effort || undefined };
  const snapshot = await env.snapshot(id, app);
  const { sessions = [] } = snapshot;
  const native = await env.nativeInfo(id, app);
  let defaults;
  try { defaults = await env.routingTarget(app, project, requested, native, snapshot); }
  catch { defaults = requested; }
  const target = { app, project, ...defaults, when };
  const seen = new Map(), reasons = new Set();
  for (const row of sessions) if (row.app === app) seen.set(row.threadId, (seen.get(row.threadId) || 0) + 1);
  diagnostic?.step('directory', 'snapshot', null, { threads: seen.size });
  const index = routingSettingsIndex();
  const order = row => {
    const last = index[routingKey(row)];
    const hint = last?.model === target.model && last?.effort === routingEffort(app, target.effort);
    const idle = row.statusKnown && row.busy === false && !row.waiting;
    const queue = when === 'queue' && (row.busy || row.waiting);
    return (queue || idle && when !== 'queue' ? 0 : 2) + (hint ? 0 : 1);
  };
  let idleQueueTarget;
  const queueCandidates = [];
  for (const row of sessions.slice().sort((a, b) => order(a) - order(b))) {
    if (row.app !== app) continue;
    const backendQueue = when === 'queue' && isBackground(row);
    const inFlight = backendQueue && auth.inFlight?.(row) === true;
    if (isBackground(row) && row.readOnly && !inFlight) continue;
    const filtered = routingDirectoryRejection(row, seen, auth, project);
    if (filtered) {
      diagnostic?.candidate(filtered, !row.host && row.workspace === project.root && filtered !== 'access_denied' ? row.threadId : null);
      continue;
    }
    let actual, readFailed = false;
    try { actual = await env.routingSettings(row, native, !!diagnostic); }
    catch { readFailed = true; }
    if (actual) rememberRoutingSettings(row, actual);
    const reason = automaticSessionReason(target, row, actual);
    const readback = diagnostic && desktopHook(app)?.routingReadback?.(row, target, actual, readFailed);
    if (!reusableSessionReason(reason)) {
      diagnostic?.candidate(reason, row.threadId, readback);
      reasons.add(reason);
      if (backendQueue && reason === 'tuple_unconfirmed' && (inFlight || actual?.busy === true || row.statusKnown && row.busy)
          && (!actual?.model || !target.model || actual.model === target.model)
          && (actual?.effort === undefined || target.effort === undefined
            || routingEffort(app, actual.effort) === routingEffort(app, target.effort))
          && (await evaluate(row, app, native, env, id)).ok) {
        queueCandidates.push({ window_id: row.windowId, thread_id: row.threadId, sessionRoute: 'reused',
          reason, settings: defaults });
      }
      continue;
    }
    let holder;
    if (!free({ app, threadId: row.threadId, project }, diagnostic && (kind => { holder = kind; }))) {
      diagnostic?.candidate('ra_held', row.threadId, { ...readback, holder });
      reasons.add('target_busy'); continue;
    }
    const verdict = await evaluate(row, app, native, env, id);
    if (!verdict.ok) {
      diagnostic?.candidate(verdict.reason, row.threadId, readback);
      reasons.add('tuple_unconfirmed'); continue;
    }
    diagnostic?.candidate(reason, row.threadId, readback);
    const selected = { window_id: row.windowId, thread_id: row.threadId, sessionRoute: 'reused', reason, settings: defaults };
    if (!backgroundTask(app) || when !== 'queue') return selected;
    if (reason === 'exact_tuple_queue' || inFlight) queueCandidates.push(selected);
    else idleQueueTarget ??= selected;
  }
  if (queueCandidates.length > 1) return { reason: 'ambiguous_reusable_session', settings: defaults };
  return queueCandidates[0] || idleQueueTarget
    || { reason: reasons.has('target_busy') ? 'target_busy'
    : reasons.has('tuple_unconfirmed') || !target.model || target.effort === undefined ? 'tuple_unconfirmed' : 'tuple_mismatch', settings: defaults };
}

async function withNativeControl(device, args, auth, options, action, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device);
  requireScope(auth, options.readOnly ? ['ra:read', 'ra:control'] : ['ra:control']);
  const sel = selectArgs(args), requestId = str(args.operation_id) || await env.newRequestId();
  const reviewer = typeof auth?.allowSession === 'function' ? auth.allowSession : env.allowSession;
  const select = () => selectSession(id, sel, env, reviewer, args.project_path);
  const run = (selected, recheckRead) => runNativeControl({ env, id, sel, requestId, reviewer, args, auth, options, action, select },
    selected, recheckRead);
  return run(args.created_session ? await selectCreatedSession(id, sel, env, reviewer, args) : await select());
}

async function runNativeControl({ env, id, sel, requestId, reviewer, args, auth, options, action, select },
  { row, native, verdict }, recheckRead) {
  const canAcquire = verdict => options.resumeCodex && verdict.resumable && typeof env.withCodexSendWriter === 'function';
  if (!options.readOnly && verdict.writable === false && !canAcquire(verdict)) fail('codex_runtime_owner_unverified');
  const events = [], client = Object.assign(new EventEmitter(), { readyState: 1,
    send(raw) { const message = JSON.parse(raw); events.push(message); },
    ping(payload) { this.emit('pong', payload); } });
  const req = { id: sel.app, windowId: sel.windowId, threadId: sel.threadId, backend: true };
  let started = false;
  const control = () => env.withSession(id, client, async view => {
    view.visible = view.notifyVisible = false;
    view.controlAuthorization = async () => {
      if (!await env.validDevice(id)) fail('device_pairing_revoked');
      if (reviewer && !reviewer(row)) fail('session_not_allowed');
      auth.authorizeDispatch?.();
    };
    auth.authorizeDispatch?.();
    await view.attach(req, []);
    assertBinding(view, row, sel.app, true);
      // Recheck authorization and the transport after attaching/selecting.
      const reselect = async () => {
        const current = await (recheckRead || select)();
        if (current.verdict.backend !== verdict.backend || current.verdict.target?.ws !== verdict.target?.ws)
          fail('native_window_context_changed');
        if (!options.readOnly && current.verdict.writable === false && !canAcquire(current.verdict)) fail('codex_runtime_owner_unverified');
        return current;
      };
      const current = await reselect();
      const setSetting = (kind, value, normalize) => setAgentSetting(view, kind, value, events, requestId, normalize);
      const result = await runAgentControl(view, () => {
        auth.beforeAction?.();
        started = true;
        const execute = () => action({ view, row: current.row, verdict, env, events, requestId, sel, native, setSetting });
        if (current.verdict.writable === false && canAcquire(current.verdict))
          return env.withCodexSendWriter(current.row, async () => { await view.controlAuthorization(); return execute(); });
        return execute();
      });
      if (recheckRead) {
        await recheckRead();
        assertBinding(view, row, sel.app, verdict.backend);
      }
      return result;
  });
  try { return await control(); }
  catch (error) {
    if (error.outcomeUnknown === undefined) error.outcomeUnknown = started && !options.readOnly;
    throw error;
  }
}

async function manageNativeSession(device, args, auth, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device), sel = selectArgs(args);
  requireScope(auth, args.action === 'session_actions' ? ['ra:read', 'ra:control'] : ['ra:control']);
  const { row, verdict } = await selectSession(id, sel, env, auth?.allowSession || env.allowSession, args.project_path, null, true);
  if (typeof env.manageSession !== 'function') fail('native_operation_unsupported');
  const action = args.action === 'session_actions' ? 'actions' : args.session_action;
  if (verdict.writable === false && !verdict.resumable) {
    if (action === 'actions') return { actions: [] };
    fail('codex_runtime_owner_unverified');
  }
  if (args.action === 'manage_session' && !['rename', 'archive', 'delete'].includes(action)) fail('native_operation_unsupported');
  if (action === 'rename' && !str(args.name).trim()) fail('invalid_name');
  try { return await env.manageSession(id, row, action, args.name); }
  catch (error) { throw Object.assign(error, { outcomeUnknown: args.action === 'manage_session' }); }
}

export const nativeTaskTransport = Object.freeze({
  resolveDeps, deviceIdOf, requireScope, selectArgs, selectSession, evaluate, sameProject, fail,
  withNativeControl, manageNativeSession, routeSession: reusableNativeSessions,
});
