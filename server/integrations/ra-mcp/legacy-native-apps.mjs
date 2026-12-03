import { agentDefinitions, taskCatalogAgentIds as NAMES, isDesktopDispatchAgent as desktopDispatchApp } from '../../agents/definitions.mjs';
import { fusionProject } from '../../fusion/state.mjs';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { setAgentSetting, manageAgentSession, runAgentControl } from '../../agent/control.mjs';
import { automaticSessionReason, rememberRoutingSettings, reusableSessionReason, routingEffort, routingKey, routingSettingsIndex } from '../../agent/task-routing.mjs';
import { leaseWindow } from '../../window-use.mjs';
import { ConversationRef } from '../../session/binding.mjs';
import { PAGE_SRC, helpersCall } from '../../page/build.mjs';
import { IS_WIN, devinEditorApp, localFilePath, samePath } from '../../../lib/platform.mjs';
import { sameWindowsRealProject } from '../../../lib/platform/windows.mjs';
import { workspaceAllowsSession } from './workspace.mjs';
import { cdpRead } from '../../cdp.mjs';
import { assertNativeProject, nativeSettingWriter, readNativeContext, inspectNativeWindow, inspectDesktopDispatchWindow,
  readDesktopDispatchSettings, prepareNativeView, createNativeSessionOnView } from './native-task-adapter.mjs';
import { isNativeWindowChange, retryNativeWindowRead } from './desktop-task-context.mjs';
import { readNativeConversationProgress, cancelExactNativeTurn, captureCodexNativeSubmission, prepareCodexNativeInteraction,
  readCodexBackendTaskProgress, readCodexBackendOccupancy, prepareCodexBackendInteraction, cancelExactCodexBackendTurn,
  readCodexDispatchReceipt, readCodexDispatchAcknowledgement } from '../../codex/task-native.mjs';
import { prepareCursorNativeQuestion, prepareCursorNativePermission } from '../../cursor/task-native.mjs';
import { preflightCodexCreate, readCodexRoutingSettings } from '../../codex/task-settings.mjs';

const desktopWindowDispatches = new Map();

// A carrier is used only to prepare and submit. Native turns keep running after its release.
async function onDesktopDispatchWindow(app, windowId, action) {
  const key = JSON.stringify([app, windowId]);
  const previous = desktopWindowDispatches.get(key);
  const current = Promise.resolve(previous).catch(() => {}).then(() => {
    cdpRead.getStore()?.throwIfAborted();
    return action();
  });
  desktopWindowDispatches.set(key, current);
  try { return await current; }
  finally { if (desktopWindowDispatches.get(key) === current) desktopWindowDispatches.delete(key); }
}
const CODEX_BACKEND = 'backend';
const CODEX_CREATION_TRANSPORT = 'codex:app-server';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{4,160}$/;
const str = value => value == null ? '' : String(value);
const fail = (code, message) => { throw Object.assign(new Error(message || code), { code, outcomeUnknown: false }); };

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

function isBackendRow(row, app, env) {
  return app === 'codex' && (str(row.windowId) === CODEX_BACKEND || str(row.win).includes('backend')
    || (typeof env.isBackendThread === 'function' && env.isBackendThread(row)));
}

async function evaluate(row, app, native, env, deviceId, ownerProbe, exactBackend = false) {
  if (row.host) return { ok: false, reason: 'remote_session' };
  if (isBackendRow(row, app, env)) {
    if (typeof env.backendInfo !== 'function') return { ok: false, reason: 'codex_backend_unavailable' };
    const info = await env.backendInfo(str(row.threadId), deviceId, row, ownerProbe, exactBackend);
    if (!info?.exists || !info.allowed) return { ok: false, reason: 'codex_backend_unavailable' };
    if (info.nativeOwner && !exactBackend) return { ok: false, reason: 'codex_backend_native_owner' };
    if (!info.ready) return { ok: false, reason: 'codex_backend_unavailable' };
    return { ok: true, backend: true, writer: !!info.writer, writable: info.writable, resumable: info.resumable };
  }
  if (row.dormant) return { ok: false, reason: 'native_window_not_ready' };
  const targets = (native.targets || []).filter(item => item.app === app
    && str(item.pageId || item.id) === str(row.windowId) && item.ws);
  const target = targets.length === 1 ? targets[0] : null;
  if (row.codexOwner && target?.ws !== row.codexOwner.chatWs) return { ok: false, reason: 'native_cdp_unavailable' };
  return target ? { ok: true, target } : { ok: false, reason: 'native_cdp_unavailable' };
}

async function selectSession(deviceId, sel, env, reviewer, project = '', createdContext = null, requireCatalog = false, desktopDispatch = false, exactBackend = false) {
  if (!await env.validDevice(deviceId)) fail('device_pairing_revoked');
  const { sessions = [] } = await env.snapshot(deviceId, sel.app, sel.threadId, undefined, exactBackend);
  const rows = sessions.filter(row => row && row.app === sel.app
    && str(row.windowId) === sel.windowId && str(row.threadId) === sel.threadId);
  const native = await env.nativeInfo(deviceId, sel.app);
  // A newly created native session may not yet be in the overview catalog.
  // Only task callers supply a canonical authorized project, and the native
  // context must independently prove the complete app/window/thread/project.
  if (!requireCatalog && project && (!rows.length || createdContext && rows.length === 1 && !rows[0].workspace)
      && !(sel.app === 'codex' && sessions.some(row => row?.codexOwner && row.threadId === sel.threadId))
      && (createdContext || typeof env.readContext === 'function')) {
    const context = createdContext || await env.readContext(sel, native);
    assertNativeProject(context, project, sel.threadId);
    const row = { ...rows[0], app: sel.app, windowId: sel.windowId, threadId: sel.threadId, workspace: project };
    if (rows.length) rows[0] = row;
    else rows.push(row);
  }
  if (rows.length !== 1) fail('session_not_found_or_ambiguous');
  let row = rows[0];
  if (desktopDispatch && row.dormant) {
    const context = createdContext || await env.readContext(sel, native);
    assertNativeProject(context, project, sel.threadId);
    row = { ...row, dormant: false };
  }
  if (project && !await (env.projectMatches || sameProject)(row.workspace, project)) fail('task_project_mismatch');
  if (typeof reviewer === 'function' && !reviewer(row)) fail('session_not_allowed');
  const verdict = await evaluate(row, sel.app, native, env, deviceId, undefined, exactBackend);
  if (!verdict.ok) fail(verdict.reason);
  return { row, native, verdict };
}

async function selectCreatedSession(id, sel, env, reviewer, args, exactBackend) {
  const proof = args.created_session;
  if (!proof || proof.task_id !== args.operation_id || proof.app !== sel.app || proof.project !== args.project_path
      || proof.window_id !== sel.windowId || proof.thread_id !== sel.threadId || !proof.transport
      || typeof env.readContext !== 'function') fail('native_creation_identity_mismatch');
  if (sel.app === 'codex' && sel.windowId === CODEX_BACKEND) {
    if (proof.transport !== CODEX_CREATION_TRANSPORT) fail('native_creation_identity_mismatch');
    const selected = await selectSession(id, sel, env, reviewer, args.project_path, null, true, false, exactBackend);
    const context = await env.readContext(sel, selected.native);
    assertNativeProject(context, args.project_path, sel.threadId);
    return selected;
  }
  // Only read-only probes are retried. No attach, selection, creation or send
  // can run until this function has returned verified readiness.
  const timeout = Math.max(1, Math.min(3000, env.creationReadyTimeoutMs ?? 3000));
  const poll = Math.max(1, Math.min(100, env.creationReadyPollMs ?? 100));
  const deadline = performance.now() + timeout;
  const probe = async () => {
    if (!await env.validDevice(id)) fail('device_pairing_revoked');
    if (performance.now() >= deadline) return null;
    const native = await env.nativeInfo(id);
    if (performance.now() >= deadline) return null;
    const targets = (native.targets || []).filter(target => target.app === sel.app
      && str(target.pageId || target.id) === sel.windowId && target.ws);
    if (targets.length > 1) fail('native_creation_window_ambiguous');
    if (!targets.length) return null;
    if (targets[0].ws !== proof.transport) fail('native_window_context_changed');
    let context;
    try { context = await env.readContext(sel, native); }
    catch { return null; } // Read failure cannot have submitted a prompt.
    if (performance.now() >= deadline) return null;
    if (!context) return null;
    if (context.host || str(context.threadId) !== sel.threadId || context.roots?.some(root => root.host))
      fail('native_project_context_mismatch');
    if (!context.cwd || !context.roots?.length) return null;
    assertNativeProject(context, args.project_path, sel.threadId);
    if (context.roots.length !== 1 || !await sameProject(context.roots[0].root, args.project_path))
      fail('native_window_project_ambiguous');
    let selected;
    try { selected = await selectSession(id, sel, env, reviewer, args.project_path, context, false,
      desktopDispatchApp(sel.app) && !!args.confirmed_target); }
    catch (error) {
      // A nonempty catalog workspace may also lag creation. Keep waiting for
      // it to agree, but only AFTER exact live native scope was proven above.
      if (['native_window_not_ready', 'task_project_mismatch'].includes(error.code)) return null;
      throw error;
    }
    if (selected.verdict.target?.ws !== proof.transport) fail('native_window_context_changed');
    return selected;
  };
  let timer;
  try {
    return await Promise.race([
      (async () => {
        while (performance.now() < deadline) {
          const selected = await probe();
          if (performance.now() >= deadline) break;
          if (selected) return selected;
          await new Promise(resolve => setTimeout(resolve, Math.min(poll, Math.max(1, deadline - performance.now()))));
        }
        fail('native_created_session_readiness_timeout');
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(
        Error('native_created_session_readiness_timeout'), { outcomeUnknown: false })), timeout); }),
    ]);
  } finally { clearTimeout(timer); }
}

function attachRequest(row, app, native, backend) {
  const windowId = str(row.windowId), threadId = str(row.threadId);
  if (backend) return { req: { id: 'codex', windowId: CODEX_BACKEND, threadId, backend: true }, windows: [] };
  const target = native.targets.find(item => item.app === app
    && str(item.pageId || item.id) === windowId && item.ws);
  return {
    req: { id: app === 'codex' ? 'codex' : windowId, windowId, threadId, projectSwitch: true,
      ...(row.codexOwner ? { nativeOwner: row.codexOwner } : {}) },
    // The navigation adapter expects the merged Codex application entry,
    // not its per-webview notification target. Keep the exact page ID in req.
    windows: [app === 'codex' ? { ...target, id: 'codex', ws: target.editorWs || target.ws } : target],
  };
}

function assertBinding(view, row, app, backend) {
  if (!view) fail('binding_mismatch');
  const windowId = str(row.windowId), threadId = str(row.threadId);
  const actualWindow = str(backend ? view.openCodeDirectory || view.windowId : view.windowId);
  const expectedWindow = backend ? CODEX_BACKEND : windowId;
  if (view.app !== app || str(view.threadId) !== threadId || actualWindow !== expectedWindow
      || backend && view.codexBackend !== true) fail('binding_mismatch');
}

async function sameProject(workspace, project) {
  if (IS_WIN) return sameWindowsRealProject(workspace, project);
  if (str(workspace) === str(project)) return true;
  try { return fs.realpathSync(str(workspace)) === str(project); }
  catch { return false; }
}

let realDeps;
async function createRealDeps() {
  const [overview, native, registry, sessionModule, authModule, codexState, files] = await Promise.all([
    import('../../overview.mjs'),
    import('../../native-windows.mjs'),
    import('../../agents/registry.mjs'),
    import('../../session.mjs'),
    import('../../../lib/auth.mjs'),
    import('../../codex/state.mjs'),
    import('../../../lib/files.mjs'),
  ]);
  const sourceFor = (sel, info) => {
    const targets = (info?.targets || native.nativeTargets()).filter(item => item.app === sel.app
      && str(item.pageId || item.id) === str(sel.windowId));
    if (targets.length !== 1 || !targets[0].ws) fail('native_cdp_unavailable');
    const source = native.nativeWindowAt(targets[0].ws);
    if (!source) fail('native_cdp_unavailable');
    return source;
  };
  return {
    validDevice: async id => {
      const row = authModule.listDevices().find(device => device.id === id);
      return !!row && !authModule.needsTotp(row);
    },
    snapshot: (id, app, threadId, ownerProbes, exactBackend) => overview.mcpOverviewSnapshot(id, app,
      { threadId, allowSession: workspaceAllowsSession, ownerProbes, exactBackend }),
    nativeInfo: async () => ({
      targets: native.nativeTargets(),
      catalogReady: app => !!native.nativeSessionCatalog(app)?.ready,
    }),
    sourceFor,
    async codexWindowWriter(row, nativeInfo) {
      const source = sourceFor(row, nativeInfo);
      await source.connect();
      const owner = await source.cdp.evaluate(helpersCall(
        `nativeSessionInfo('codex', ${JSON.stringify(row.threadId)}, 'owner')`), { timeout: 3000 });
      return !!owner?.cwd && await sameProject(localFilePath(owner.cwd), row.workspace);
    },
    capabilities: async app => registry.getUiAdapter(app)?.capabilities || {},
    async routingTarget(app, project, requested, native) {
      if (desktopDispatchApp(app)) {
        const targets = native.targets.filter(target => target.app === app && target.ws);
        const results = await Promise.allSettled(targets.map(async target => {
          const source = sourceFor({ app, windowId: target.pageId || target.id }, native);
          if (app === 'cursor' || !requested.model) {
            const state = await inspectDesktopDispatchWindow(source.cdp, source.cdp, app);
            if (!await sameProject(state.workspace, project.root)) return null;
          }
          return source.cdp.evaluate(helpersCall(
            `nativeSessionInfo(${JSON.stringify(app)}, '', 'dispatchTarget', ${JSON.stringify(requested)})`), { timeout: 4000 });
        }));
        const resolved = new Map(results.filter(item => item.status === 'fulfilled' && item.value)
          .map(item => [JSON.stringify([item.value.model, item.value.effort]), item.value]));
        return resolved.size === 1 ? resolved.values().next().value : {};
      }
      if (requested.model && requested.effort) return requested;
      if (app !== 'codex') return requested;
      const client = codexState.codexBackend.client;
      await client.connect();
      const config = await client.request('config/read', { cwd: project.root, includeLayers: false });
      const selected = requested.model || config?.config?.model;
      if (selected && (requested.effort || selected === config?.config?.model && config.config.model_reasoning_effort))
        return { model: selected, effort: requested.effort || config.config.model_reasoning_effort };
      let cursor = null;
      do {
        const page = await client.request('model/list', { cursor, limit: 100, includeHidden: false });
        const row = page.data.find(item => selected ? (item.model || item.id) === selected : item.isDefault);
        if (row) return { model: row.model || row.id, effort: requested.effort || row.defaultReasoningEffort };
        cursor = page.nextCursor;
      } while (cursor);
      return { model: selected, effort: requested.effort };
    },
    async readDesktopSetting(row, native, kind) {
      const source = sourceFor(row, native);
      return source.cdp.evaluate(helpersCall(
        `nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(row.threadId)}, 'settingsMenu', ${JSON.stringify(kind)})`),
      { timeout: 4000 });
    },
    desktopRoutingSettings: (row, native, fresh) => readDesktopDispatchSettings(row, native.targets, sel => sourceFor(sel, native), fresh),
    async routingSettings(row, native, diagnostic) {
      if (isBackendRow(row, row.app, {})) return readCodexRoutingSettings(codexState.codexBackend, row.threadId, diagnostic);
      const source = sourceFor(row, native);
      return source.cdp.evaluate(helpersCall(`nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(row.threadId)}, 'settings')`),
        { timeout: 4000 });
    },
    projectMatches: sameProject,
    readContext: async (sel, info) => {
      if (sel.app === 'codex' && sel.windowId === CODEX_BACKEND) {
        const backend = codexState.codexBackend;
        const thread = await backend.readNativeMetadata(sel.threadId);
        return thread && { threadId: thread.id, cwd: thread.cwd };
      }
      return readNativeContext(sourceFor(sel, info).cdp, sel.app, sel.threadId);
    },
    // The shared overview manager reads the original directory key and resolves ownership itself.
    manageSession: (id, row, action, name) => manageAgentSession(id,
      row.codexOwner ? { ...row, windowId: CODEX_BACKEND } : row, action, name),
    async preflightCodexCreate(task) {
      const client = codexState.codexBackend.client;
      const { readCodexBackendModels, readCodexBackendSpeedOptions } = await import('../../apps/codex/model-settings.mjs');
      return preflightCodexCreate(task, {
        readConfig: async cwd => (await client.request('config/read', { cwd, includeLayers: false })).config,
        readModels: provider => readCodexBackendModels(client, provider),
        readSpeed: model => readCodexBackendSpeedOptions(client, model),
      });
    },
    codexCreationReady: async () => {
      try {
        await codexState.codexBackend.client.connect();
        return codexState.codexBackend.client.ready;
      } catch { return false; }
    },
    createCodexSession: (project, title, onCreated, beforeCreate, onLateCreated) => codexState.codexBackend.create(project,
      { title, onCreated, beforeCreate, onLateCreated }),
    withNewCodexWriter: (row, action) => codexState.codexBackend.withWriter(row.threadId, action),
    withCodexSendWriter: (row, action) => codexState.codexBackend.withWriter(row.threadId, action, { resumeProject: row.workspace }),
    initializeCodexApproval: (row, mode) => codexState.codexBackend.initializeNewTaskApproval(row.threadId, row.workspace, mode, { requireRequested: true }),
    prepareView: prepareNativeView,
    createOnView: createNativeSessionOnView,
    windowState: async (target, desktopDispatch) => {
      const source = sourceFor({ app: target.app, windowId: target.pageId || target.id });
      if (desktopDispatch) return inspectDesktopDispatchWindow(source.cdp, source.cdp, target.app);
      const state = await inspectNativeWindow(source.cdp, target.app);
      if (IS_WIN && target.app === 'devin' && await source.cdp.evaluate(helpersCall('devinSurface()')) !== 'editor')
        return { ...state, creationReady: false };
      if (state.context) return { ...state, workspace: state.context.cwd, host: state.context.host,
        ambiguous: state.context.roots?.length !== 1 };
      // Home/new-chat views have no thread context: read the live editor roots.
      const editor = new native.NativeCdp(target.editorWs || target.ws, target.app);
      try {
        await editor.connect();
        const roots = await files.editorRoots(editor, target.app === 'devin' ? devinEditorApp : target.app);
        return { ...state, workspace: roots[0]?.root, host: roots[0]?.host, ambiguous: roots.length !== 1 };
      } finally { editor.close(); }
    },
    exactCancel: async (row, receipt, checkOnly, options) => {
      const verified = row.app === 'codex' && row.windowId === CODEX_BACKEND
        ? await cancelExactCodexBackendTurn(codexState.codexBackend, row, receipt, options)
        : await cancelExactNativeTurn(sourceFor({ app: row.app, windowId: row.windowId }), row, receipt, options);
      if (checkOnly) return { supported: true, binding: verified.binding, turnId: verified.turn.turnId,
        generationId: verified.turn.generationId };
      const ack = await verified.stop();
      return { supported: true, state: ack === true ? 'ACKNOWLEDGED' : 'UNKNOWN',
        reason: ack === true ? '' : 'native_cancel_receipt_unconfirmed', basis: 'native_exact_turn_ack' };
    },
    readSubmission: (row, receipt, prompt) => captureCodexNativeSubmission(
      sourceFor({ app: row.app, windowId: row.windowId }), row, receipt, prompt),
    readDispatchReceipt: (row, requestId) => readCodexDispatchReceipt(
      sourceFor({ app: row.app, windowId: row.windowId }), row, requestId),
    readDispatchAcknowledgement: (row, requestId) => readCodexDispatchAcknowledgement(
      sourceFor({ app: row.app, windowId: row.windowId }), row, requestId),
    prepareQuestion: (row, receipt, pending, options) => ({ codex: prepareCodexNativeInteraction, cursor: prepareCursorNativeQuestion }[row.app])(
      sourceFor({ app: row.app, windowId: row.windowId }), row, receipt, pending, options),
    preparePermission: (row, receipt, pending, options) => {
      const prepare = { codex: prepareCodexNativeInteraction, cursor: prepareCursorNativePermission }[row.app];
      return prepare(sourceFor({ app: row.app, windowId: row.windowId }), row, receipt, pending, options);
    },
    prepareBackendInteraction: (row, receipt, pending, options) =>
      prepareCodexBackendInteraction(codexState.codexBackend, row, receipt, pending, options),
    isBackendThread: row => row.app === 'codex' && str(row.windowId) === CODEX_BACKEND,
    backendInfo: async (id, _deviceId, row, ownerProbe, exactBackend) => {
      const backend = codexState.codexBackend;
      if (!backend.records.has(id)) return { exists: false };
      let nativeOwner = false;
      if (!exactBackend) try { nativeOwner = (await (ownerProbe || registry.getUiAdapter('codex').adapter.backendOwner(id, false, '')))?.role === 'owner'; }
      catch { nativeOwner = true; }
      // Like the phone path, the matching authorized background thread may
      // be the first consumer of the app-server after a relay restart.
      if (!nativeOwner) try { await backend.client.connect(); } catch { /* readiness remains false */ }
      return { exists: true, allowed: true, ready: !!backend.client.ready,
        writer: backend.hasWriter(id), writable: backend.canWrite(id),
        resumable: exactBackend ? !!row.workspace : backend.canResume(id, row.workspace), nativeOwner };
    },
    newRequestId: async () => crypto.randomUUID(),
    withSession: (id, client, action) => sessionModule.withTemporarySession(client, id, action),
    waitForAck: async (emitted, requestId) => {
      const ready = () => emitted.some(item => item.requestId === requestId
        && ((item.t === 'sent' && !item.pending && (item.messageId || item.queueId)) || item.t === 'sendFailed'));
      for (let i = 0; i < 45 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 100));
    },
    progress: async (id, row, args) => {
      if (!isBackendRow(row, row.app, {})) {
        return readNativeConversationProgress(sourceFor({ app: row.app, windowId: row.windowId }), row, args);
      }
      if (row.app === 'codex' && args.check_dispatch_occupancy) {
        const backend = codexState.codexBackend;
        await backend.client.connect();
        const generation = backend.client.generation, signal = cdpRead.getStore() || AbortSignal.timeout(8000);
        const thread = await backend.readNativeThread(row.threadId, signal);
        const dispatchOccupancy = await readCodexBackendOccupancy(backend, row, thread, generation, signal);
        return { available:true, dispatchOccupancy };
      }
      if (row.app === 'codex' && (args.after_message_id || args.reconcile_codex_send)) {
        return readCodexBackendTaskProgress(codexState.codexBackend, row, args);
      }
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

async function creationWindows(app, project, native, env, reviewer, desktopDispatch = false) {
  if (typeof env.windowState !== 'function' || typeof env.createOnView !== 'function') return [];
  const targets = (native.targets || []).filter(target => target.app === app && target.ws);
  const checked = await Promise.all(targets.map(async target => {
    const windowId = str(target.pageId || target.id);
    if (targets.filter(item => str(item.pageId || item.id) === windowId).length !== 1) return null;
    try {
      const state = await env.windowState(target, desktopDispatch);
      const row = { app, windowId, threadId: str(state.threadId), workspace: str(state.workspace), host: state.host };
      if (!state.workspace || state.creationReady === false || state.host || !desktopDispatch && state.busy || state.waiting || state.draft || state.ambiguous
          || project && !await (env.projectMatches || sameProject)(state.workspace, project)
          || reviewer && !reviewer(row)) return null;
      return { row, target, surface: state.surface };
    } catch { return null; }
  }));
  return checked.filter(Boolean).sort((a, b) => desktopDispatch
    ? Number(b.surface === 'editor') - Number(a.surface === 'editor') || a.row.windowId.localeCompare(b.row.windowId) : 0);
}

async function canCreateCodexSession(env) {
  return typeof env.createCodexSession === 'function' && (await env.codexCreationReady?.()) === true;
}

async function createDesktopTaskSession(env, id, task, auth, reviewer, beforeCreate) {
  const native = await env.nativeInfo(id);
  const desktopDispatch = desktopDispatchApp(task.app);
  const resolvedSettings = desktopDispatch && (task.routing_settings?.model ? task.routing_settings
    : await env.routingTarget(task.app, fusionProject(task.project), { model:task.model, effort:task.effort }, native));
  const settings = resolvedSettings?.model && resolvedSettings.effort !== undefined ? resolvedSettings : undefined;
  if (desktopDispatch && (task.model || task.effort) && !settings) fail('native_task_model_unavailable');
  const candidates = await creationWindows(task.app, task.project, native, env, reviewer, desktopDispatch);
  if (!candidates.length || !desktopDispatch && candidates.length !== 1) fail('native_creation_window_missing_or_ambiguous');
  const { row, target } = candidates[0], transport = target.ws;
  const client = Object.assign(new EventEmitter(), { readyState: 1, send() {}, ping(payload) { this.emit('pong', payload); } });
  let created;
  try {
    const create = () => env.withSession(id, client, async view => {
      const release = leaseWindow(task.app, row.windowId, view, true);
      try {
        auth.authorizeDispatch?.();
        const { req, windows } = attachRequest(row, task.app, native, false);
        const attached = await view.attach(req, windows);
        if (attached?.trust?.required || view.pendingProject) fail('native_project_context_pending');
        assertBinding(view, row, task.app, false);
        auth.authorizeDispatch?.();
        let result;
        try { result = await env.createOnView(view, desktopDispatch ? { ...task, routing_settings:settings || {} } : task, beforeCreate); }
        catch (error) {
          if (error.created_session?.window_id === row.windowId)
            error.created_session.transport = transport;
          throw error;
        }
        if (str(result?.window_id) !== row.windowId || !result?.thread_id) throw Error('binding_mismatch');
        created = { ...result, transport,
          ...(desktopDispatch && !settings ? { model_unconfirmed: true } : {}) };
        auth.onCreated?.(created);
        return created;
      } finally { release(); }
    });
    return await (desktopDispatch ? onDesktopDispatchWindow(task.app, row.windowId, create) : create());
  } catch (error) {
    if (created) Object.assign(error, { outcomeUnknown: true, created_session: created });
    throw error;
  }
}

export async function hasReadyCursorSession(deviceId, sessions, deps) {
  const env = await resolveDeps(deps);
  const native = await env.nativeInfo(deviceId, 'cursor');
  for (const row of sessions) {
    if ((await evaluate(row, 'cursor', native, env, deviceId)).ok) return true;
  }
  return false;
}

export async function readLegacyNativeCatalog(device, reviewer, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device);
  if (!await env.validDevice(id)) fail('device_pairing_revoked');
  reviewer = typeof reviewer === 'function' ? reviewer : env.allowSession;
  const ownerProbes = new Map();
  const [snapshot, native] = await Promise.all([env.snapshot(id, undefined, undefined, ownerProbes), env.nativeInfo(id)]);
  const rows = (snapshot.sessions || []).filter(row => row && NAMES.includes(row.app) && (!reviewer || reviewer(row)));
  return { env, id, rows, reviewer, ownerProbes, snapshot, native };
}

export async function probeLegacyNativeApp(app, { env, id, rows, reviewer, ownerProbes, native }, { existingSessionInteractions = false } = {}) {
  const list = rows.filter(row => row.app === app);
  const { name, task } = agentDefinitions[app];
  const impl = { create_session: !!task.capabilities.createSession, send: !!task.capabilities.send,
    cancel: !!task.capabilities.exactCancel, approve: !!task.approvalViaApi };
  // Codex can create a native session with App Server.
  const [verdicts, base, canCreateSession] = await Promise.all([
    Promise.all(list.map(row => evaluate(row, app, native, env, id, ownerProbes.get(row.threadId)))),
    env.capabilities(app),
    app === 'codex' ? canCreateCodexSession(env)
      : creationWindows(app, '', native, env, reviewer, desktopDispatchApp(app)).then(ready => ready.length > 0),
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

export async function verifyExistingTaskSession(device, args, auth, deps, preferred) {
  requireScope(auth, ['ra:control']);
  const env = await resolveDeps(deps), id = deviceIdOf(device);
  let selection = selectArgs(args);
  if (preferred?.app === 'codex' && preferred.window_id === CODEX_BACKEND) {
    const { sessions = [] } = await env.snapshot(id, selection.app, selection.threadId);
    const matches = sessions.filter(row => row.app === selection.app && matchesPreferredTaskSession(row, preferred));
    if (matches.length === 1) selection = { ...selection, windowId: matches[0].windowId };
  }
  const { row, verdict } = await selectSession(id, selection, env, auth.allowSession, '', null, true);
  if (verdict.writable === false && !verdict.resumable) fail('codex_runtime_owner_unverified');
  return row;
}

function matchesPreferredTaskSession(row, preferred) {
  return preferred.thread_id === row.threadId && (preferred.window_id === row.windowId
    || preferred.app === 'codex' && preferred.window_id === CODEX_BACKEND && !!row.codexOwner);
}

const desktopRoutingState = (row, actual) => ({
  ...row, statusKnown: actual?.statusKnown === true,
  busy: actual?.statusKnown ? !!actual.busy : !!row.busy,
  waiting: actual?.statusKnown ? actual.waiting : row.waiting,
});

function codexRouteReadback(row, target, actual, readFailed) {
  const native = actual && Object.hasOwn(actual, 'statusKnown');
  const state = native ? actual : row;
  const effort = routingEffort('codex', actual?.effort), requested = routingEffort('codex', target.effort);
  return {
    transport: row.windowId === CODEX_BACKEND ? 'app_server' : 'desktop',
    source: native ? 'app_server' : 'directory',
    settings_read: readFailed ? 'failed' : actual ? 'read' : 'unconfirmed',
    model_match: actual?.model && target.model ? actual.model === target.model : null,
    effort_match: effort !== undefined && requested !== undefined ? effort === requested : null,
    busy: state.statusKnown ? !!state.busy : null,
    waiting: state.waiting === 'queue' ? 'queue' : state.waiting ? 'approval_or_input' : 'none',
    ...(row.windowId === CODEX_BACKEND && actual?.routingEvidence ? { native: actual.routingEvidence } : {}),
  };
}

function routingDirectoryRejection(row, desktopDispatch, seen, auth, project) {
  if (row.host) return 'remote_session';
  if (!row.threadId || !row.windowId) return 'missing_binding';
  if (row.dormant && !desktopDispatch) return 'dormant';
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
  const ownerProbes = new Map();
  const snapshot = await env.snapshot(id, app, undefined, ownerProbes);
  const { sessions = [] } = snapshot;
  const native = await env.nativeInfo(id, app);
  let defaults;
  const desktopDispatch = desktopDispatchApp(app) && typeof env.desktopRoutingSettings === 'function';
  try { defaults = await env.routingTarget(app, project, requested, native, snapshot); }
  catch { defaults = desktopDispatch ? {} : requested; }
  const target = { app, project, ...defaults, when };
  const reviewer = typeof auth.allowSession === 'function' ? auth.allowSession : env.allowSession;
  const windows = desktopDispatch && target.model && target.effort !== undefined
    ? await creationWindows(app, project.root, native, env, reviewer, true) : [];
  if (desktopDispatch && !windows.length)
    return { reason: target.model && target.effort !== undefined ? 'target_busy' : 'tuple_unconfirmed', settings: defaults };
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
  for (const row of sessions.slice().sort((a, b) => order(a) - order(b))) {
    if (row.app !== app) continue;
    if (row.app === 'codex' && row.windowId === CODEX_BACKEND && row.readOnly) continue;
    const filtered = routingDirectoryRejection(row, desktopDispatch, seen, auth, project);
    if (filtered) {
      diagnostic?.candidate(filtered, !row.host && row.workspace === project.root && filtered !== 'access_denied' ? row.threadId : null);
      continue;
    }
    if (desktopDispatch) {
      const carriers = windows.slice().sort((a, b) => Number(b.row.threadId === row.threadId) - Number(a.row.threadId === row.threadId));
      for (const { row: carrier } of carriers) {
        const selected = { ...row, windowId: carrier.windowId, dormant: false };
        if (reviewer && !reviewer(selected)) continue;
        const actual = await env.desktopRoutingSettings(selected, native).catch(() => null);
        const reason = automaticSessionReason(target, desktopRoutingState(selected, actual), actual);
        if (!reusableSessionReason(reason)) { reasons.add(reason); continue; }
        if (!free({ app, threadId: row.threadId, project })) { reasons.add('target_busy'); continue; }
        try {
          const context = await env.readContext(selected, native);
          assertNativeProject(context, project.root, selected.threadId);
        } catch { reasons.add('tuple_unconfirmed'); continue; }
        return { window_id: selected.windowId, thread_id: selected.threadId, sessionRoute: 'reused', reason, settings: defaults };
      }
      continue;
    }
    let actual, readFailed = false;
    try { actual = await env.routingSettings(row, native, !!diagnostic); }
    catch { readFailed = true; }
    if (actual) rememberRoutingSettings(row, actual);
    const reason = automaticSessionReason(target, row, actual);
    const readback = diagnostic && codexRouteReadback(row, target, actual, readFailed);
    if (!reusableSessionReason(reason)) {
      diagnostic?.candidate(reason, row.threadId, readback);
      reasons.add(reason); continue;
    }
    let holder;
    if (!free({ app, threadId: row.threadId, project }, diagnostic && (kind => { holder = kind; }))) {
      diagnostic?.candidate('ra_held', row.threadId, { ...readback, holder });
      reasons.add('target_busy'); continue;
    }
    const verdict = await evaluate(row, app, native, env, id, () => ownerProbes.get(row.threadId));
    if (!verdict.ok) {
      diagnostic?.candidate(verdict.reason, row.threadId, readback);
      reasons.add('tuple_unconfirmed'); continue;
    }
    diagnostic?.candidate(reason, row.threadId, readback);
    const selected = { window_id: row.windowId, thread_id: row.threadId, sessionRoute: 'reused', reason, settings: defaults };
    if (app !== 'codex' || when !== 'queue' || reason === 'exact_tuple_queue') return selected;
    idleQueueTarget ??= selected;
  }
  return idleQueueTarget || { reason: reasons.has('target_busy') ? 'target_busy'
    : reasons.has('tuple_unconfirmed') || !target.model || target.effort === undefined ? 'tuple_unconfirmed' : 'tuple_mismatch', settings: defaults };
}

async function withNativeControl(device, args, auth, options, action, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device);
  requireScope(auth, options.readOnly ? ['ra:read', 'ra:control'] : ['ra:control']);
  const sel = selectArgs(args), requestId = str(args.operation_id) || await env.newRequestId();
  const reviewer = typeof auth?.allowSession === 'function' ? auth.allowSession : env.allowSession;
  const exactBackend = !!options.resumeCodex && sel.app === 'codex' && sel.windowId === CODEX_BACKEND;
  const select = () => selectSession(id, sel, env, reviewer, args.project_path, null, false, options.desktopDispatch, exactBackend);
  const run = (selected, recheckRead) => runNativeControl({ env, id, sel, requestId, reviewer, args, auth, options, action, select, exactBackend },
    selected, recheckRead);
  if (options.readOnly || options.retryRead) return retryNativeWindowRead(select, run);
  return run(args.created_session ? await selectCreatedSession(id, sel, env, reviewer, args, exactBackend) : await select());
}

async function runNativeControl({ env, id, sel, requestId, reviewer, args, auth, options, action, select, exactBackend },
  { row, native, verdict }, recheckRead) {
  const canAcquire = verdict => options.resumeCodex && verdict.resumable && typeof env.withCodexSendWriter === 'function';
  if (!options.readOnly && verdict.writable === false && !canAcquire(verdict)) fail('codex_runtime_owner_unverified');
  const assertWindowWriter = async () => {
    if (!options.readOnly && sel.app === 'codex' && !verdict.backend && env.codexWindowWriter
        && !await env.codexWindowWriter(row, native)) fail('codex_runtime_owner_unverified');
  };
  await assertWindowWriter();
  const events = [], client = Object.assign(new EventEmitter(), { readyState: 1,
    send(raw) { const message = JSON.parse(raw); events.push(message); },
    ping(payload) { this.emit('pong', payload); } });
  const { req, windows } = attachRequest(row, sel.app, native, verdict.backend);
  let started = false;
  const control = () => env.withSession(id, client, async view => {
    view.visible = view.notifyVisible = false;
    if (exactBackend) view.codexExactBackend = true;
    view.controlAuthorization = async () => {
      if (!await env.validDevice(id)) fail('device_pairing_revoked');
      if (reviewer && !reviewer(row)) fail('session_not_allowed');
      await assertWindowWriter();
      auth.authorizeDispatch?.();
    };
    const release = !verdict.backend ? leaseWindow(sel.app, sel.windowId, view, true) : () => {};
    try {
      auth.authorizeDispatch?.();
      const attached = await view.attach(req, windows);
      if (attached?.trust?.required || view.pendingProject) fail('native_project_context_pending');
      assertBinding(view, row, sel.app, verdict.backend);
      if (!verdict.backend) {
        if (typeof env.prepareView !== 'function') fail('native_selection_adapter_unavailable');
        await env.prepareView(view, row, args.project_path || row.workspace, options);
        assertBinding(view, row, sel.app, false);
      }
      // Recheck authorization and the transport after attaching/selecting.
      const reselect = async () => {
        const current = await (recheckRead || select)();
        if (current.verdict.backend !== verdict.backend || current.verdict.target?.ws !== verdict.target?.ws)
          fail('native_window_context_changed');
        if (!options.readOnly && current.verdict.writable === false && !canAcquire(current.verdict)) fail('codex_runtime_owner_unverified');
        return current;
      };
      const current = await reselect();
      const setSetting = async (kind, value, normalize) => {
        const writer = nativeSettingWriter(current.row.app, kind);
        const receipt = writer && await writer(view, row, verdict.target?.ws, value, async () => {
          const latest = await reselect();
          if (latest.row.workspace !== row.workspace) fail('native_window_context_changed');
          await view.controlAuthorization();
        });
        return receipt ?? setAgentSetting(view, kind, value, events, requestId, normalize);
      };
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
    } finally { release(); }
  });
  try { return await (options.desktopDispatch ? onDesktopDispatchWindow(sel.app, sel.windowId, control) : control()); }
  catch (error) {
    if (error.outcomeUnknown === undefined) error.outcomeUnknown = started && !options.readOnly;
    throw error;
  }
}

async function manageNativeSession(device, args, auth, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device), sel = selectArgs(args);
  requireScope(auth, args.action === 'session_actions' ? ['ra:read', 'ra:control'] : ['ra:control']);
  const { row, verdict } = await selectSession(id, sel, env, auth?.allowSession || env.allowSession);
  if (typeof env.manageSession !== 'function') fail('native_operation_unsupported');
  const action = args.action === 'session_actions' ? 'actions' : args.session_action;
  if (verdict.writable === false) {
    if (action === 'actions') return { actions: [] };
    fail('codex_runtime_owner_unverified');
  }
  if (args.action === 'manage_session' && !['rename', 'archive', 'delete'].includes(action)) fail('native_operation_unsupported');
  if (action === 'rename' && !str(args.name).trim()) fail('invalid_name');
  try { return await env.manageSession(id, row, action, args.name); }
  catch (error) { throw Object.assign(error, { outcomeUnknown: args.action === 'manage_session' }); }
}

async function readDesktopNativeSetting(device, args, auth, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device), sel = selectArgs(args);
  requireScope(auth, ['ra:read', 'ra:control']);
  const reviewer = typeof auth?.allowSession === 'function' ? auth.allowSession : env.allowSession;
  const select = () => selectSession(id, sel, env, reviewer, args.project_path, null, true);
  return retryNativeWindowRead(select, async ({ row, native }, reselect) => {
    auth.authorizeDispatch?.();
    let receipt;
    try { receipt = await env.readDesktopSetting(row, native, args.kind); }
    catch (error) {
      if (isNativeWindowChange(error)) throw error;
      fail('native_settings_receipt_unconfirmed');
    }
    if (receipt?.context?.app !== sel.app) fail('native_settings_receipt_unconfirmed');
    assertNativeProject(receipt.context, row.workspace || '', row.threadId);
    if (!receipt.menu) fail('native_settings_receipt_unconfirmed');
    await reselect();
    auth.beforeAction?.();
    const { model, fast, items } = receipt.menu;
    return { kind: args.kind, model, fast,
      items: items.map(item => ({ ...item, value: String(item.id ?? item.label) })),
      selection: new ConversationRef(sel).key };
  });
}

export const desktopTaskTransport = Object.freeze({
  resolveDeps, deviceIdOf, requireScope, selectArgs, selectSession, evaluate, creationWindows,
  sameProject, fail, codexRouteReadback,
  createDesktopTaskSession, withNativeControl, readDesktopNativeSetting, manageNativeSession,
  routeSession: reusableNativeSessions,
});
