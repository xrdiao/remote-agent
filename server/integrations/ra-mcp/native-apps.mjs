import { fusionProject } from '../../fusion/state.mjs';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { executeAgentControl, assertSendMode, readAgentSetting, setAgentSetting, manageAgentSession, runAgentControl } from '../../agent/control.mjs';
import { automaticSessionReason, readCodexRoutingSettings, rememberRoutingSettings, reusableSessionReason, routingEffort, routingKey, routingSettingsIndex } from '../../agent/task-routing.mjs';
import { nativeDefaultApproval } from '../../agent/new-task-approval.mjs';
import { leaseWindow } from '../../window-use.mjs';
import { ConversationRef } from '../../session/binding.mjs';
import { isOpenCodeTaskCancellation } from '../../opencode/task-cancellation.mjs';
import { normalizeOpenCodeQuestions } from './questions.mjs';
import { PAGE_SRC, helpersCall } from '../../page/build.mjs';
import { IS_WIN, devinEditorApp, samePath } from '../../../lib/platform.mjs';
import { sameWindowsRealProject } from '../../../lib/platform/windows.mjs';
import { workspaceAllowsSession } from './workspace.mjs';
import { cdpRead } from '../../cdp.mjs';
import { assertNativeProject, nativeSettingWriter, readNativeContext, readNativeConversationProgress,
  inspectNativeWindow, inspectDesktopDispatchWindow, readDesktopDispatchSettings, prepareNativeView, createNativeSessionOnView, cancelExactNativeTurn, captureCodexNativeSubmission,
  prepareCursorNativeQuestion, prepareCursorNativePermission, prepareCodexNativeInteraction, prepareDevinNativePermission, prepareDevinNativeQuestion,
  readCodexBackendTaskProgress, readCodexBackendOccupancy, codexBackendSubmission, prepareCodexBackendInteraction, cancelExactCodexBackendTurn,
  readCodexDispatchReceipt, readCodexDispatchAcknowledgement, readOpenCodeTaskProgress } from './native-task-adapter.mjs';

import { preflightCodexCreate, preflightOpenCodeCreate, validateNewTaskOptions } from './task-app-adapters.mjs';

const APPS = Object.freeze({ codex: 'Codex', cursor: 'Cursor', devin: 'Devin', opencode: 'OpenCode' });
const NAMES = Object.keys(APPS);
const desktopDispatchApp = app => app === 'cursor' || app === 'devin';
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
// These native adapters recheck the exact turn inside nativeSessionAction.
const NATIVE_STOP_ADAPTERS = new Set(['codex', 'cursor', 'devin']);
const IMPLEMENTED = Object.freeze({
  codex: { create_session: true, send: true, cancel: true, approve: false },
  cursor: { create_session: true, send: true, cancel: true, approve: false },
  devin: { create_session: true, send: true, cancel: true, approve: false },
  opencode: { create_session: true, send: true, cancel: true, approve: true },
});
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

async function evaluate(row, app, native, env, deviceId, ownerProbe) {
  if (row.host) return { ok: false, reason: 'remote_session' };
  if (isBackendRow(row, app, env)) {
    if (typeof env.backendInfo !== 'function') return { ok: false, reason: 'codex_backend_unavailable' };
    const info = await env.backendInfo(str(row.threadId), deviceId, row, ownerProbe);
    if (!info?.exists || !info.allowed) return { ok: false, reason: 'codex_backend_unavailable' };
    if (info.nativeOwner) return { ok: false, reason: 'codex_backend_native_owner' };
    if (!info.ready) return { ok: false, reason: 'codex_backend_unavailable' };
    return { ok: true, backend: true, writer: !!info.writer };
  }
  if (row.dormant) return { ok: false, reason: 'native_window_not_ready' };
  if (app === 'opencode') return native.connected ? { ok: true } : { ok: false, reason: 'native_api_unavailable' };
  const targets = (native.targets || []).filter(item => item.app === app
    && str(item.pageId || item.id) === str(row.windowId) && item.ws);
  const target = targets.length === 1 ? targets[0] : null;
  if (row.codexOwner && target?.ws !== row.codexOwner.chatWs) return { ok: false, reason: 'native_cdp_unavailable' };
  return target ? { ok: true, target } : { ok: false, reason: 'native_cdp_unavailable' };
}

async function selectSession(deviceId, sel, env, reviewer, project = '', createdContext = null, requireCatalog = false, desktopDispatch = false) {
  if (!await env.validDevice(deviceId)) fail('device_pairing_revoked');
  const { sessions = [] } = await env.snapshot(deviceId, sel.app, sel.threadId);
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
  const verdict = await evaluate(row, sel.app, native, env, deviceId);
  if (!verdict.ok) fail(verdict.reason);
  return { row, native, verdict };
}

async function selectCreatedSession(id, sel, env, reviewer, args) {
  const proof = args.created_session;
  if (!proof || proof.task_id !== args.operation_id || proof.app !== sel.app || proof.project !== args.project_path
      || proof.window_id !== sel.windowId || proof.thread_id !== sel.threadId || !proof.transport
      || typeof env.readContext !== 'function') fail('native_creation_identity_mismatch');
  if (sel.app === 'opencode') {
    if (proof.transport !== 'opencode:api') fail('native_creation_identity_mismatch');
    const context = await env.readContext(sel);
    assertNativeProject(context, args.project_path, sel.threadId);
    return selectSession(id, sel, env, reviewer, args.project_path, context);
  }
  if (sel.app === 'codex' && sel.windowId === CODEX_BACKEND) {
    if (proof.transport !== CODEX_CREATION_TRANSPORT) fail('native_creation_identity_mismatch');
    const selected = await selectSession(id, sel, env, reviewer, args.project_path, null, true);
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
  if (app === 'opencode') return { req: { id: 'opencode', windowId, threadId }, windows: [] };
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
  const actualWindow = str(backend || app === 'opencode' ? view.openCodeDirectory || view.windowId : view.windowId);
  const expectedWindow = backend ? CODEX_BACKEND : app === 'opencode' ? str(row.workspace || windowId) : windowId;
  if (view.app !== app || str(view.threadId) !== threadId || actualWindow !== expectedWindow
      || backend && view.codexBackend !== true) fail('binding_mismatch');
}

function ackResult(emitted, requestId, sel, backendTask) {
  const base = { app: sel.app, window_id: sel.windowId, thread_id: sel.threadId, request_id: requestId };
  const ack = emitted.findLast(item => item.t === 'sent' && !item.pending && (item.messageId || item.queueId));
  if (ack) {
    const queued = !!ack.queueId || ack.queued === true;
    const submission = backendTask && !queued && ack.thread === sel.threadId
      ? codexBackendSubmission(backendTask.row, requestId, str(ack.messageId), ack.turnId, backendTask.prompt) : null;
    return { ...base, state: 'ACKNOWLEDGED', native_message_id: str(ack.messageId), queued, native_queue_id: str(ack.queueId),
      ...(submission ? { native_submission: submission } : {}) };
  }
  if (emitted.some(item => item.t === 'sendFailed' || item.t === 'send_failed'))
    return { ...base, state: 'UNKNOWN', reason: 'native_send_failed' };
  if (emitted.some(item => item.t === 'sent' && item.pending))
    return { ...base, state: 'UNKNOWN', reason: 'native_receipt_pending' };
  return { ...base, state: 'UNKNOWN', reason: 'native_receipt_unconfirmed' };
}

function runIsRunning(run) {
  return !!run && ['running', 'in_progress', 'busy'].includes(str(run.status));
}

function verifiableWaitingRequest(info, app) {
  const candidate = info?.waitingRequest;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const kind = str(candidate.kind), id = str(candidate.id);
  if (!['permission', 'question'].includes(kind) || !REQUEST_ID.test(id)) return null;
  const bounded = { kind, id };
  if (kind === 'permission') {
    if (candidate.permission !== undefined) bounded.permission = str(candidate.permission).slice(0, 60);
    if (candidate.scope !== undefined) bounded.scope = str(candidate.scope).slice(0, 2000);
    if (Array.isArray(candidate.patterns))
      bounded.patterns = candidate.patterns.slice(0, 20).map(value => str(value).slice(0, 1024));
    if (typeof candidate.permissionKey === 'string' && candidate.permissionKey.length <= 64000) {
      bounded.action = candidate.action;
      bounded.command = candidate.command;
      bounded.options = candidate.options;
      bounded.native = candidate.native;
      bounded.permissionKey = candidate.permissionKey;
      if (candidate.grantScope === 'turn') bounded.grantScope = 'turn';
    }
  } else if (app === 'opencode') {
    try { bounded.questions = normalizeOpenCodeQuestions(candidate.questions); }
    catch { return null; }
  } else if (Array.isArray(candidate.questions)) {
    bounded.questions = candidate.questions.slice(0, 20).map(question => ({
      question: str(question?.question).slice(0, 2000),
      ...(typeof question?.header === 'string' ? { header: question.header.slice(0, 500) } : {}),
      ...(Array.isArray(question?.options)
        ? { options: question.options.slice(0, 20).map(option => str(option).slice(0, 500)) } : {}),
      ...(Array.isArray(question?.optionDescriptions) ? { optionDescriptions: question.optionDescriptions.slice(0, 20).map(value => str(value).slice(0, 2000)) } : {}),
      ...(typeof question?.allowMultiple === 'boolean' ? { allowMultiple: question.allowMultiple } : {}),
      ...(typeof question?.allowCustom === 'boolean' ? { allowCustom: question.allowCustom } : {}),
      ...(question?.isSecret === true ? { isSecret: true } : {}),
    }));
  }
  if (candidate.native && typeof candidate.questionKey === 'string') {
    bounded.native = candidate.native;
    bounded.questionKey = candidate.questionKey;
  }
  return bounded;
}

async function sameProject(workspace, project) {
  if (IS_WIN) return sameWindowsRealProject(workspace, project);
  if (str(workspace) === str(project)) return true;
  try { return fs.realpathSync(str(workspace)) === str(project); }
  catch { return false; }
}

let realDeps;
async function createRealDeps() {
  const [overview, native, registry, sessionModule, authModule, opencodeModule, codexState, files] = await Promise.all([
    import('../../overview.mjs'),
    import('../../native-windows.mjs'),
    import('../../apps/index.mjs'),
    import('../../session.mjs'),
    import('../../../lib/auth.mjs'),
    import('../../opencode/state.mjs'),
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
    snapshot: (id, app, threadId, ownerProbes) => overview.mcpOverviewSnapshot(id, app,
      { threadId, allowSession: workspaceAllowsSession, ownerProbes }),
    nativeInfo: async (_device, app) => ({
      targets: native.nativeTargets(),
      connected: (!app || app === 'opencode') && await (async () => {
        try {
          return (await opencodeModule.openCode.client.health(AbortSignal.timeout(1200))).healthy;
        } catch { return false; }
      })(),
      catalogReady: app => !!native.nativeSessionCatalog(app)?.ready,
    }),
    capabilities: async app => registry.AGENT_REGISTRY[app]?.capabilities || {},
    async devinActions(sessions) {
      const targets = Map.groupBy(sessions, ({ verdict }) => verdict.target);
      const groups = await Promise.allSettled([...targets].map(async ([target, rows]) => {
        if (!target?.ws) return [];
        const source = native.nativeWindowAt(target.ws);
        if (!source) return [];
        const ids = rows.map(({ row }) => row.threadId);
        return source.cdp.evaluate(`(() => {
          const h = ${PAGE_SRC};
          return ${JSON.stringify(ids)}.map(id => [id, h.nativeSessionInfo('devin', id, 'devinActions')]);
        })()`, { timeout: 3000 });
      }));
      return new Map(groups.flatMap(group => group.status === 'fulfilled' && Array.isArray(group.value) ? group.value : []));
    },
    async routingTarget(app, project, requested, native) {
      if (app === 'opencode') {
        const state = opencodeModule.openCode;
        await state.connect();
        const selected = state.selection(project.root);
        return { model: requested.model || selected.key,
          effort: requested.effort || (requested.model && requested.model !== selected.key ? '' : selected.variant) };
      }
      if (desktopDispatchApp(app)) {
        const targets = native.targets.filter(target => target.app === app && target.ws);
        const results = await Promise.allSettled(targets.map(async target => {
          const source = sourceFor({ app, windowId: target.pageId || target.id }, native);
          if (!requested.model) {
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
      if (row.app === 'opencode') {
        const state = opencodeModule.openCode;
        if (!state.connected || !state.sessions.has(row.threadId)) return null;
        const selected = state.confirmedSelection(row.threadId);
        return selected && { model: selected.key, effort: selected.variant };
      }
      if (isBackendRow(row, row.app, {})) return readCodexRoutingSettings(codexState.codexBackend, row.threadId, diagnostic);
      const source = sourceFor(row, native);
      return source.cdp.evaluate(helpersCall(`nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(row.threadId)}, 'settings')`),
        { timeout: 4000 });
    },
    projectMatches: sameProject,
    readContext: async (sel, info) => {
      if (sel.app === 'codex' && sel.windowId === CODEX_BACKEND) {
        const { thread } = await codexState.codexBackend.client.request('thread/read',
          { threadId: sel.threadId, includeTurns: false });
        return thread && { threadId: thread.id, cwd: thread.cwd };
      }
      if (sel.app !== 'opencode') return readNativeContext(sourceFor(sel, info).cdp, sel.app, sel.threadId);
      const openCode = opencodeModule.openCode;
      await openCode.connect();
      const session = await openCode.client.request('/session/' + encodeURIComponent(sel.threadId), { directory: sel.windowId });
      if (session?.id !== sel.threadId || !await sameProject(session.directory, sel.windowId)) fail('native_session_directory_mismatch');
      openCode.sessions.set(session.id, session);
      return { app: 'opencode', threadId: session.id, cwd: session.directory, host: '', roots: [{ root: session.directory, host: '' }] };
    },
    // The shared overview manager reads the original directory key and resolves ownership itself.
    manageSession: (id, row, action, name) => manageAgentSession(id,
      row.codexOwner ? { ...row, windowId: CODEX_BACKEND } : row, action, name),
    openCode: opencodeModule.openCode,
    preflightOpenCodeCreate: task => preflightOpenCodeCreate(task, opencodeModule.openCode),
    async preflightCodexCreate(task) {
      const client = codexState.codexBackend.client;
      const { readCodexBackendModels, readCodexBackendSpeedOptions } = await import('../../apps/codex/model-settings.mjs');
      return preflightCodexCreate(task, {
        readConfig: async cwd => (await client.request('config/read', { cwd, includeLayers: false })).config,
        readModels: provider => readCodexBackendModels(client, provider),
        readSpeed: model => readCodexBackendSpeedOptions(client, model),
      });
    },
    createAPISession: async (project, title, beforeCreate, onCreated) => {
      await opencodeModule.openCode.connect();
      const { createSession } = await import('../../apps/opencode.mjs');
      beforeCreate?.();
      return createSession(project, { title }, onCreated);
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
    initializeCodexApproval: (row, mode) => codexState.codexBackend.initializeNewTaskApproval(row.threadId, row.workspace, mode),
    prepareView: prepareNativeView,
    prepareAPIView: async row => {
      const status = await opencodeModule.openCode.client.request('/session/status', { directory: row.workspace, signal: AbortSignal.timeout(10000) });
      if (status?.[row.threadId] && status[row.threadId].type !== 'idle') fail('session_busy_or_waiting');
    },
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
    prepareQuestion: (row, receipt, pending, options) => ({ codex: prepareCodexNativeInteraction, cursor: prepareCursorNativeQuestion, devin: prepareDevinNativeQuestion }[row.app])(
      sourceFor({ app: row.app, windowId: row.windowId }), row, receipt, pending, options),
    preparePermission: (row, receipt, pending, options) => {
      const prepare = { codex: prepareCodexNativeInteraction, cursor: prepareCursorNativePermission, devin: prepareDevinNativePermission }[row.app];
      return prepare(sourceFor({ app: row.app, windowId: row.windowId }), row, receipt, pending, options);
    },
    prepareBackendInteraction: (row, receipt, pending, options) =>
      prepareCodexBackendInteraction(codexState.codexBackend, row, receipt, pending, options),
    isBackendThread: row => row.app === 'codex' && str(row.windowId) === CODEX_BACKEND,
    backendInfo: async (id, deviceId, _row, ownerProbe) => {
      const backend = codexState.codexBackend;
      if (!backend.records.has(id)) return { exists: false };
      if (!backend.canAccess(id, deviceId)) return { exists: true, allowed: false };
      let nativeOwner = false;
      try { nativeOwner = !!await (ownerProbe || registry.AGENT_REGISTRY.codex.adapter.backendOwner(id, false, '')); }
      catch { nativeOwner = true; }
      // Like the phone path, the matching authorized background thread may
      // be the first consumer of the app-server after a relay restart.
      if (!nativeOwner) try { await backend.client.connect(); } catch { /* readiness remains false */ }
      return { exists: true, allowed: backend.canAccess(id, deviceId), ready: !!backend.client.ready,
        writer: backend.hasWriter(id), nativeOwner };
    },
    newRequestId: async () => crypto.randomUUID(),
    withSession: (id, client, action) => sessionModule.withTemporarySession(client, id, action),
    waitForAck: async (emitted, requestId) => {
      const ready = () => emitted.some(item => item.requestId === requestId
        && ((item.t === 'sent' && !item.pending && (item.messageId || item.queueId)) || item.t === 'sendFailed'));
      for (let i = 0; i < 45 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 100));
    },
    progress: async (id, row, args) => {
      if (row.app !== 'opencode' && !isBackendRow(row, row.app, {})) {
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
      return row.app === 'opencode'
        ? readOpenCodeTaskProgress(opencodeModule.openCode, row, args, readPreview, sameProject)
        : readPreview();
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

export async function createNativeTaskSession(device, task, auth, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device);
  requireScope(auth, ['ra:control']);
  if (!await env.validDevice(id)) fail('device_pairing_revoked');
  validateNewTaskOptions(task);
  const reviewer = auth?.allowSession || env.allowSession;
  const beforeCreate = () => {
    auth.authorizeDispatch?.();
    auth.beforeCreate?.();
  };
  if (task.app === 'opencode' && task.project) {
    if (reviewer && !reviewer({ app: task.app, workspace: task.project })) fail('session_not_allowed');
    if (typeof env.createAPISession !== 'function') fail('native_creation_adapter_unavailable');
    auth.authorizeDispatch?.();
    await env.preflightOpenCodeCreate?.(task);
    try {
      const session = await env.createAPISession(task.project, 'RA MCP Task ' + task.task_id.slice(0, 8), beforeCreate, native => {
        if (native.id && samePath(native.directory, task.project))
          auth.onCreated?.({ window_id:task.project, thread_id:native.id, transport:'opencode:api' });
      });
      if (!session?.id || !await env.projectMatches(session.directory, task.project)) fail('native_session_directory_mismatch');
      return { window_id: task.project, thread_id: session.id, transport: 'opencode:api' };
    } catch (error) { throw Object.assign(error, { outcomeUnknown: true }); }
  }
  if (!NATIVE_STOP_ADAPTERS.has(task.app) || !task.project) fail('invalid_task');
  if (task.app === 'codex') {
    const row = { app: task.app, windowId: CODEX_BACKEND, workspace: task.project };
    if (reviewer && !reviewer(row)) fail('session_not_allowed');
    if (!await canCreateCodexSession(env)) fail('native_creation_adapter_unavailable');
    if (!await env.validDevice(id)) fail('device_pairing_revoked');
    auth.authorizeDispatch?.();
    await env.preflightCodexCreate?.(task);
    const receipt = thread => typeof thread?.id === 'string' && thread.id
      ? { window_id: CODEX_BACKEND, thread_id: thread.id, transport: CODEX_CREATION_TRANSPORT } : null;
    let created;
    try {
      const thread = await env.createCodexSession(task.project, 'RA MCP Task ' + task.task_id.slice(0, 8),
        started => {
          created = receipt(started);
          if (created) auth.onCreated?.(created);
        }, beforeCreate, async late => {
          const proof = receipt(late);
          if (proof) await auth.onLateCreated?.(proof);
        });
      const result = receipt(thread);
      if (!result || !await (env.projectMatches || sameProject)(thread.cwd, task.project))
        fail('native_session_directory_mismatch');
      return result;
    } catch (error) {
      throw Object.assign(error, { outcomeUnknown: true, ...(created?.thread_id ? { created_session: created } : {}) });
    }
  }
  const native = await env.nativeInfo(id);
  const desktopDispatch = desktopDispatchApp(task.app);
  const settings = desktopDispatch && (task.routing_settings ||
    await env.routingTarget(task.app, fusionProject(task.project), { model:task.model, effort:task.effort }, native));
  if (desktopDispatch && (!settings?.model || settings.effort === undefined)) fail('native_task_model_unavailable');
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
        try { result = await env.createOnView(view, desktopDispatch ? { ...task, routing_settings:settings } : task, beforeCreate); }
        catch (error) {
          if (error.created_session?.window_id === row.windowId)
            error.created_session.transport = transport;
          throw error;
        }
        if (str(result?.window_id) !== row.windowId || !result?.thread_id) throw Error('binding_mismatch');
        created = { ...result, transport };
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

export async function hasReadyCursorSession(deviceId, sessions) {
  const env = await resolveDeps();
  const native = await env.nativeInfo(deviceId, 'cursor');
  for (const row of sessions) {
    if ((await evaluate(row, 'cursor', native, env, deviceId)).ok) return true;
  }
  return false;
}

export async function discoverNativeApps(deviceId, allowSession, deps) {
  const env = await resolveDeps(deps);
  const id = deviceIdOf(deviceId);
  if (!await env.validDevice(id)) fail('device_pairing_revoked');
  const reviewer = typeof allowSession === 'function' ? allowSession : env.allowSession;
  const ownerProbes = new Map();
  const [snapshot, native] = await Promise.all([env.snapshot(id, undefined, undefined, ownerProbes), env.nativeInfo(id)]);
  const rows = (snapshot.sessions || []).filter(row => row && NAMES.includes(row.app)
    && (!reviewer || reviewer(row)));
  const apps = Object.fromEntries(await Promise.all(NAMES.map(async app => {
    const list = rows.filter(row => row.app === app);
    const impl = IMPLEMENTED[app];
    // OpenCode and Codex can create a native session without a desktop window.
    const [verdicts, base, canCreateSession] = await Promise.all([
      Promise.all(list.map(row => evaluate(row, app, native, env, id, ownerProbes.get(row.threadId)))),
      env.capabilities(app),
      app === 'opencode' ? !!native.connected && impl.create_session
        : app === 'codex' ? canCreateCodexSession(env)
          : creationWindows(app, '', native, env, reviewer, desktopDispatchApp(app)).then(ready => ready.length > 0),
    ]);
    const devinActions = app === 'devin'
      ? await env.devinActions?.(list.map((row, index) => ({ row, verdict: verdicts[index] })).filter(({ verdict }) => verdict.ok))
      : null;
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
        sendable: verdict.ok && !row.busy && !row.waiting,
        busy: !!row.busy,
        waiting: str(row.waiting),
        ...(app === 'devin' ? { native_actions: devinActions?.get(row.threadId) || null } : {}),
      };
      if (verdict.ok) sessions.push(item);
      else limited.push({ ...item, reason: verdict.reason });
    }
    const limitations = [];
    if (['cursor', 'devin'].includes(app)) limitations.push('task_busy_submission_receipt_unavailable_use_send_message');
    if (app !== 'opencode' && native.catalogReady && !native.catalogReady(app)) limitations.push('native_catalog_not_ready');
    if (app === 'opencode' && !native.connected) limitations.push('native_api_unavailable');
    if (limited.some(row => row.reason === 'codex_backend_native_owner')) limitations.push('codex_backend_native_owner');
    if (limited.some(row => row.reason === 'codex_backend_unavailable')) limitations.push('codex_backend_unavailable');
    if (limited.some(row => row.reason === 'native_cdp_unavailable')) limitations.push('native_cdp_unavailable');
    if (limited.some(row => row.reason === 'native_window_not_ready')) limitations.push('native_window_not_ready');
    const nativeSessionReady = sessions.length > 0;
    const canCreateTask = nativeSessionReady || canCreateSession;
    const serviceReady = app === 'opencode' ? !!native.connected : nativeSessionReady || canCreateSession;
    const devinSupports = name => sessions.some(row => row.native_actions?.[name]?.available);
    const cancelSupported = impl.cancel && (app === 'opencode' || typeof env.exactCancel === 'function');
    const approveSupported = impl.approve || typeof env.preparePermission === 'function';
    const canSend = nativeSessionReady && impl.send;
    const canCancel = cancelSupported && (app === 'devin' ? devinSupports('cancel') : app === 'opencode' ? serviceReady : nativeSessionReady);
    const canApprove = serviceReady && approveSupported;
    // Availability describes the adapter. A particular turn or pending request is checked separately.
    const action = (implemented, available, unavailableReason, unknown = false) => ({
      available: !!available,
      status: !implemented ? 'unsupported' : available ? 'supported' : unknown ? 'UNKNOWN' : 'temporarily_unavailable',
      reason: available ? '' : unavailableReason,
    });
    const catalogUnknown = app !== 'opencode' && native.catalogReady && !native.catalogReady(app);
    const supported = { create_session: canCreateSession, send: canSend, cancel: canCancel, approve: canApprove };
    const unavailable = Object.keys(impl).filter(key => !supported[key]).map(key => key + '_unavailable');
    if (!serviceReady) unavailable.push('native_service_unavailable');
    return [app, {
      app,
      name: APPS[app],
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
        cancel: action(cancelSupported, canCancel, app === 'devin' ? 'devin_no_confirmed_cancellable_turn' : 'native_cancel_adapter_unavailable',
          catalogUnknown || app === 'devin' && !sessions.some(row => row.native_actions)),
        approve: action(approveSupported, canApprove, 'native_approval_adapter_unavailable', catalogUnknown),
        pause: action(false, false, 'native_pause_unsupported'),
      }),
      unavailable,
      task_submission_modes: app === 'codex' ? ['idle', 'queue', 'now'] : ['idle'],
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
        queue: app === 'devin' ? devinSupports('queue') : nativeSessionReady && !!base.queue,
        steer: app === 'devin' ? devinSupports('steer') : nativeSessionReady && !!base.steer,
        // Native registry support does not imply this MCP exposes the action;
        // override registry approval/question flags with real adapter support.
        approvals: canApprove,
        questions: app === 'opencode' && canApprove || ['codex', 'cursor', 'devin'].includes(app) && serviceReady
          && typeof env.prepareQuestion === 'function' && (app !== 'devin' || devinSupports('questions')),
      }),
    }];
  })));
  return {
    device: id,
    ready: !!snapshot.ready,
    pending_windows: Number(snapshot.pendingWindows) || 0,
    apps,
    sessions: Object.values(apps).flatMap(app => app.sessions.filter(item => item.sendable)),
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
  const { row } = await selectSession(id, selection, env, auth.allowSession, '', null, true);
  return row;
}

export function matchesPreferredTaskSession(row, preferred) {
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
  const { row, native, verdict } = args.created_session
    ? await selectCreatedSession(id, sel, env, reviewer, args)
    : await selectSession(id, sel, env, reviewer, args.project_path, null, false, options.desktopDispatch);
  const events = [], client = Object.assign(new EventEmitter(), { readyState: 1,
    send(raw) { const message = JSON.parse(raw); events.push(message); },
    ping(payload) { this.emit('pong', payload); } });
  const { req, windows } = attachRequest(row, sel.app, native, verdict.backend);
  let started = false;
  const control = () => env.withSession(id, client, async view => {
    view.visible = view.notifyVisible = false;
    view.controlAuthorization = async () => {
      if (!await env.validDevice(id)) fail('device_pairing_revoked');
      if (reviewer && !reviewer(row)) fail('session_not_allowed');
      auth.authorizeDispatch?.();
    };
    const release = !verdict.backend && sel.app !== 'opencode' ? leaseWindow(sel.app, sel.windowId, view, true) : () => {};
    try {
      auth.authorizeDispatch?.();
      const attached = await view.attach(req, windows);
      if (attached?.trust?.required || view.pendingProject) fail('native_project_context_pending');
      assertBinding(view, row, sel.app, verdict.backend);
      if (!verdict.backend && sel.app !== 'opencode') {
        if (typeof env.prepareView !== 'function') fail('native_selection_adapter_unavailable');
        await env.prepareView(view, row, args.project_path || row.workspace, options);
        assertBinding(view, row, sel.app, false);
      }
      if (sel.app === 'opencode' && !options.allowBusy) await env.prepareAPIView(row);
      // Recheck authorization and the transport after attaching/selecting.
      const reselect = async () => {
        const current = await selectSession(id, sel, env, reviewer, args.project_path, null, false, options.desktopDispatch);
        if (current.verdict.backend !== verdict.backend || current.verdict.target?.ws !== verdict.target?.ws)
          fail('native_window_context_changed');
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
      return await runAgentControl(view, () => {
        auth.beforeAction?.();
        started = true;
        return action({ view, row: current.row, verdict, env, events, requestId, sel, native, setSetting });
      });
    } finally { release(); }
  });
  try { return await (options.desktopDispatch ? onDesktopDispatchWindow(sel.app, sel.windowId, control) : control()); }
  catch (error) {
    if (error.outcomeUnknown === undefined) error.outcomeUnknown = started && !options.readOnly;
    throw error;
  }
}

export async function controlNativeSession(device, args, auth, deps) {
  if (['session_actions', 'manage_session'].includes(args.action)) {
    const env = await resolveDeps(deps), id = deviceIdOf(device), sel = selectArgs(args);
    requireScope(auth, args.action === 'session_actions' ? ['ra:read', 'ra:control'] : ['ra:control']);
    const { row } = await selectSession(id, sel, env, auth?.allowSession || env.allowSession);
    if (typeof env.manageSession !== 'function') fail('native_operation_unsupported');
    const action = args.action === 'session_actions' ? 'actions' : args.session_action;
    if (args.action === 'manage_session' && !['rename', 'archive', 'delete'].includes(action)) fail('native_operation_unsupported');
    if (action === 'rename' && !str(args.name).trim()) fail('invalid_name');
    try { return await env.manageSession(id, row, action, args.name); }
    catch (error) { throw Object.assign(error, { outcomeUnknown: args.action === 'manage_session' }); }
  }
  if (args.action === 'read_setting' && ['cursor', 'devin'].includes(args.app)
      && ['model', 'effort'].includes(args.kind)) {
    const env = await resolveDeps(deps), id = deviceIdOf(device), sel = selectArgs(args);
    requireScope(auth, ['ra:read', 'ra:control']);
    const reviewer = typeof auth?.allowSession === 'function' ? auth.allowSession : env.allowSession;
    const { row, native, verdict } = await selectSession(id, sel, env, reviewer, args.project_path, null, true);
    auth.authorizeDispatch?.();
    let receipt;
    try { receipt = await env.readDesktopSetting(row, native, args.kind); }
    catch { fail('native_settings_receipt_unconfirmed'); }
    if (receipt?.context?.app !== sel.app) fail('native_settings_receipt_unconfirmed');
    assertNativeProject(receipt.context, row.workspace || '', row.threadId);
    if (!receipt.menu) fail('native_settings_receipt_unconfirmed');
    const current = await selectSession(id, sel, env, reviewer, args.project_path, null, true);
    if (current.verdict.target.ws !== verdict.target.ws || current.row.workspace !== row.workspace)
      fail('native_window_context_changed');
    auth.beforeAction?.();
    const { model, fast, items } = receipt.menu;
    return { kind: args.kind, model, fast,
      items: items.map(item => ({ ...item, value: String(item.id ?? item.label) })),
      selection: new ConversationRef(sel).key };
  }
  const readOnly = ['read_setting', 'read_queue'].includes(args.action);
  return withNativeControl(device, args, auth, { readOnly, allowBusy: true, preserveDraft: true },
    async ({ view, events, requestId, env, row, native, setSetting }) => {
      if (['read_setting', 'set_setting'].includes(args.action)) {
        const value = args.action === 'read_setting' ? await readAgentSetting(view, args.kind, events, requestId)
          : await setSetting(args.kind, args.value);
        if (args.kind !== 'fast' && env.routingSettings) {
          const actual = await Promise.resolve(env.routingSettings(row, native)).catch(() => null);
          if (actual) rememberRoutingSettings(row, actual);
        }
        return value;
      }
      const caps = await env.capabilities(view.app);
      if (!caps.queue) fail('native_operation_unsupported');
      if (args.action === 'read_queue') {
        if (view.app === 'codex' && !view.codexBackend) {
          const threadId = view.threadId;
          let result;
          try {
            result = await view.cdp.evaluate(`(() => {
              const helpers = ${PAGE_SRC};
              return helpers.activeThread() === ${JSON.stringify(threadId)} ? helpers.codexQueued() : null;
            })()`);
          } catch {
            fail('native_queue_unavailable');
          }
          if (!Array.isArray(result)) fail('native_thread_selection_failed');
          return { selection: view.selectionKey(), queued: result };
        }
        if (view.codexBackend || view.app === 'opencode') await view.handle({ t: 'refresh' });
        else await view.pollChat(true, true);
        const chat = events.findLast(message => message.t === 'chat' && message.sel === view.selectionKey());
        if (!chat) fail('native_receipt_missing');
        return { selection: view.selectionKey(), queued: chat.chat?.queued || [] };
      }
      if (args.action === 'queue') {
        if (!['read', 'edit', 'send', 'remove'].includes(args.queue_action)) fail('native_operation_unsupported');
        if (args.queue_action === 'edit' && !str(args.text).trim()) fail('invalid_text');
        try {
          const value = await executeAgentControl(view, { action: 'queue', requestId,
            message: { action: args.queue_action, id: args.queue_id, text: args.text } });
          return { ...value, state: 'ACKNOWLEDGED' };
        } catch (error) { throw Object.assign(error, { outcomeUnknown: args.queue_action !== 'read' }); }
      }
      fail('native_operation_unsupported');
    }, deps);
}

export async function sendNativeMessage(device, args, auth, deps) {
  selectArgs(args, true);
  const when = args.when || 'idle';
  const requestedApproval = args.created_session ? args.new_task_approval_mode : undefined;
  assertSendMode(args.app, when);
  const desktopDispatch = desktopDispatchApp(args.app) && !!(args.task_dispatch || args.routing_settings || args.created_session && args.confirmed_target);
  return withNativeControl(device, args, auth, { allowBusy: ['now', 'queue'].includes(when), desktopDispatch },
    async ({ view, row, verdict, env, events, requestId, sel, native, setSetting }) => {
      if (args.routing_settings) {
        const target = { app: row.app, project: fusionProject(args.project_path), ...args.routing_settings, when };
        const diagnostic = auth.routeDiagnostic;
        let actual, readFailed = false;
        try { actual = desktopDispatch ? await env.desktopRoutingSettings(row, native) : await env.routingSettings(row, native, !!diagnostic); }
        catch { readFailed = true; }
        if (actual) rememberRoutingSettings(row, actual);
        const reason = automaticSessionReason(target, desktopDispatch ? desktopRoutingState(row, actual) : row, actual);
        diagnostic?.step('submit_recheck', reason, row.threadId, codexRouteReadback(row, target, actual, readFailed));
        if (!reusableSessionReason(reason)) throw Object.assign(Error(reason), { outcomeUnknown: false, routingReason: reason });
        // Only these providers expose a speed setting independent of the model tuple.
        if (args.fast) {
          if (row.app !== 'codex' && row.app !== 'cursor') fail('native_operation_unsupported');
          await setAgentSetting(view, 'fast', args.fast, events, requestId);
        }
      } else if (desktopDispatch && args.confirmed_target) {
        // The creation receipt binds a fresh thread to this transport. Reuse has
        // to consult peers; first submission can read the creating owner.
        const actual = await env.desktopRoutingSettings(row, native, true).catch(() => null);
        if (!actual?.statusKnown || args.confirmed_target.model !== actual.model
            || routingEffort(row.app, args.confirmed_target.effort) !== routingEffort(row.app, actual.effort))
          fail('native_settings_receipt_unconfirmed');
        if (actual.busy || actual.waiting) fail('session_busy_or_waiting');
        if (args.fast) {
          if (row.app !== 'cursor') fail('native_operation_unsupported');
          await setAgentSetting(view, 'fast', args.fast, events, requestId);
        }
      } else {
        for (const kind of ['model', 'effort', 'fast']) {
          const value = kind === 'effort' && row.app === 'opencode' && args[kind] === 'default' ? '默认（服务端）' : args[kind];
          if (value) await setSetting(kind, value,
            args.confirmed_target && kind === 'effort' ? value => routingEffort(row.app, value) : undefined);
        }
        if (args.created_session && typeof env.routingSettings === 'function') {
          const actual = await Promise.resolve(env.routingSettings(row, native)).catch(() => null);
          if (actual) rememberRoutingSettings(row, actual);
          if (args.confirmed_target && (args.confirmed_target.model && args.confirmed_target.model !== actual?.model
              || args.confirmed_target.effort !== undefined
                && routingEffort(row.app, args.confirmed_target.effort) !== routingEffort(row.app, actual?.effort)))
            fail('native_settings_receipt_unconfirmed');
        }
      }
      const dispatch = async () => {
        let approval;
        if (requestedApproval) {
          await view.controlAuthorization();
          auth.beforeAction?.();
          approval = row.app === 'codex' && verdict.backend
            ? await env.initializeCodexApproval(row, requestedApproval) : nativeDefaultApproval(row.threadId, requestedApproval);
          auth.onApprovalInitialization?.(approval);
          if (approval.state === 'blocked') fail('native_task_approval_initialization_blocked');
        }
        try {
          if (sel.app === 'codex' && !verdict.backend) {
            view.mcpCodexSend = true;
            view.onCodexReceipt = auth.onCodexReceipt;
          }
          if (sel.app === 'codex' && verdict.backend && auth.beforeBackendSubmit) {
            view.mcpCodexBackendSubmit = auth.beforeBackendSubmit;
            view.mcpCodexBackendReceipt = auth.onBackendReceipt;
          }
          if (sel.app === 'opencode') view.beforeOpenCodeTaskSubmit = auth.beforeSubmit;
          else if (!verdict.backend) auth.beforeSubmit?.({ requestId, threadId:sel.threadId, method:'send' });
          await executeAgentControl(view, { action: 'send', text: args.message, when, requestId });
          if (typeof env.waitForAck === 'function') await env.waitForAck(events, requestId);
        } catch (error) { throw Object.assign(error, { outcomeUnknown: error.outcomeUnknown ?? true }); }
        const backendTask = args.capture_native_submission === true && sel.app === 'codex' && verdict.backend
          ? { row, prompt: args.message } : null;
        let outcome = ackResult(events.filter(event => str(event.requestId) === requestId), requestId, sel, backendTask);
        if (args.capture_native_submission === true && sel.app === 'codex' && !verdict.backend && outcome.state === 'ACKNOWLEDGED' && !outcome.queued) {
          try {
            if (typeof env.readSubmission !== 'function') fail('native_submission_receipt_unavailable');
            outcome.native_submission = await env.readSubmission(row, outcome.native_message_id, args.message);
            if (!outcome.native_submission) fail('native_submission_receipt_unverifiable');
          } catch (error) {
            outcome = { ...outcome, state: 'UNKNOWN', reason: error.code || error.message || 'native_submission_receipt_unverifiable' };
          }
        }
        if (when === 'now' && outcome.queued) outcome = { ...outcome, state: 'UNKNOWN', reason: 'native_immediate_send_unconfirmed_still_queued' };
        return approval ? { ...outcome, approval_initialization: approval } : outcome;
      };
      return requestedApproval && verdict.backend ? env.withNewCodexWriter(row, dispatch) : dispatch();
    }, deps);
}

// Reconcile an already-dispatched direct operation without acquiring a writer,
// switching the desktop session, or submitting the input again.
export async function readNativeSendAcknowledgement(device, args, auth, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device), sel = selectArgs(args);
  requireScope(auth, ['ra:read', 'ra:control']);
  if (sel.app !== 'codex' || sel.windowId === CODEX_BACKEND || !UUID.test(args.operation_id || ''))
    return null;
  const reviewer = auth?.allowSession || env.allowSession;
  const { row, verdict } = await selectSession(id, sel, env, reviewer, '', null, true);
  if (verdict.backend || typeof env.readDispatchAcknowledgement !== 'function') return null;
  const proof = await env.readDispatchAcknowledgement(row, args.operation_id);
  if (!proof || !await env.validDevice(id)) return null;
  return { app: sel.app, window_id: sel.windowId, thread_id: sel.threadId,
    request_id: args.operation_id, ...proof };
}

export function canInspectInterruptedRouting(row) {
  return row.state === 'UNKNOWN' && row.app === 'codex' && row.window_id === CODEX_BACKEND && !!row.thread_id
    && row.error === 'workspace routing discovery timed out' && !row.native_creation && !row.native_request_id
    && !row.native_message_id && !row.native_last_user_message_id && !row.native_submission && !row.codex_submit
    && !row.native_queue_id && !row.native_queued && !row.submitted && !row.cancel_operation_id
    && !row.approval_response && !row.pending;
}

export async function readTaskNativeProgress(device, row, { reconcileSubmission = false, terminalOnly = false } = {}) {
  const state=await readNativeProgress(device,{
    app:row.app,window_id:row.window_id,thread_id:row.thread_id,
    project_path:row.project,after_message_id:row.native_message_id || row.dispatch_boundary?.message_id
      || (row.native_queued ? row.native_queue_id : ''),expected_prompt:row.prompt,
    expected_opencode_prompt:row.dispatch_boundary?.method === 'prompt_async',
    expected_opencode_cancel:isOpenCodeTaskCancellation(row),
    opencode_cancel_acknowledged:row.cancel_acknowledged === true,
    expected_opencode_creation:row.app === 'opencode' && row.state === 'UNKNOWN' && row.native_creation
      && ['created','submit_preflight'].includes(row.dispatch_boundary?.phase),
    expected_native_submission:row.native_submission,native_queued:row.native_queued,
    expected_codex_submit:row.codex_submit,
    reconcile_codex_send:reconcileSubmission,terminal_only:terminalOnly,
    check_dispatch_occupancy:canInspectInterruptedRouting(row),
    expected_native_request_id:row.native_request_id,
    expected_command_approval:row.approval_response?.state==='UNCONFIRMED'
      || row.app==='codex' && row.window_id==='backend' && row.approval_response?.decision==='reject'
      ? row.approval_native_command : undefined,
    expected_turn_id:['cursor','devin'].includes(row.app) ? row.native_turn_id ?? row.approval_native_turn_id : undefined,
    expected_native_generation_id:row.cancel_native_generation_id || row.native_generation_id,
    expected_cancel_turn_id:row.note==='native_cancel_requested_unconfirmed' ? row.cancel_native_turn_id
      : row.app==='codex' && row.approval_response?.decision==='reject' ? row.native_submission?.turnId ?? row.approval_native_turn_id : undefined,
    auth:{scope:'ra:read',allowSession:workspaceAllowsSession}});
  return {available:state.available,busy:state.busy,waiting:state.waiting,text:state.last_reply,
    confirmedCompletion:state.can_confirm_completion,confirmedFailure:state.can_confirm_failure,error:state.native_error,nativeQueued:state.native_queued,confirmedCancellation:state.can_confirm_cancellation,
    currentTurn:state.current_turn,exactActive:state.exact_active,exactCompletion:state.exact_completion,note:state.reason,nativeSubmission:state.native_submission,
    reconciledRequestId:state.reconciled_request_id, notSubmitted:state.native_not_submitted === true,
    queueId:state.reconciled_queue_id, dispatchOccupancy:state.dispatch_occupancy,
    pending:state.waiting_request,approvalBlocker:state.approval_blocker,approvalEvidence:state.approval_evidence,
    lastUserMessageId:state.last_user_message_id,nativeTurnId:state.native_turn_id,nativeGenerationId:state.native_generation_id,
    rejectedQuestion:state.native_question_rejection,rejectedPermission:state.native_permission_rejection,
    commandApproval:state.native_command_approval};
}

export async function readNativeProgress(device, args, deps) {
  const env = await resolveDeps(deps);
  const id = deviceIdOf(device);
  requireScope(args?.auth, ['ra:read', 'ra:control']);
  const sel = selectArgs(args);
  const reviewer = typeof args?.auth?.allowSession === 'function' ? args.auth.allowSession : env.allowSession;
  let selected;
  try { selected = await selectSession(id, sel, env, reviewer, args.project_path); }
  catch (error) {
    return { app: sel.app, window_id: sel.windowId, thread_id: sel.threadId, available: false,
      busy: false, waiting: '', last_reply: '', status_known: false, assistant_after: false,
      can_confirm_completion: false, waiting_request: null, approval_available: false,
      last_user_message_id: '', reason: sel.app === 'opencode' && error.status === 404 ? 'native_session_missing' : error.code || 'session_unavailable' };
  }
  let submission = args.expected_native_submission;
  const reconcile = sel.app === 'codex' && !selected.verdict.backend && args.reconcile_codex_send;
  const reconcileBackend = sel.app === 'codex' && selected.verdict.backend && args.reconcile_codex_send;
  let reconciledRequestId;
  if (sel.app === 'codex' && !selected.verdict.backend && (args.native_queued || reconcile) && !submission) {
    try {
      if (reconcile && !args.after_message_id) {
        const requestId = args.expected_native_request_id;
        const receipt = await env.readDispatchReceipt(selected.row, requestId);
        if (!receipt) fail('native_submission_receipt_unverifiable');
        args = { ...args, after_message_id: receipt };
        reconciledRequestId = requestId;
      }
      submission = await env.readSubmission(selected.row, args.after_message_id, args.expected_prompt);
    }
    catch { return { available: false, busy: false, waiting: '', last_reply: '', can_confirm_completion: false,
      current_turn: false, reason: args.reconcile_codex_send ? 'native_submission_receipt_unverifiable' : 'native_queue_promotion_unconfirmed' }; }
  }
  if (reconcileBackend) {
    const attempt = args.expected_codex_submit;
    const requestId = args.expected_native_request_id;
    if (['preflight','committing'].includes(attempt?.phase) && attempt.version === 1 && attempt.requestId === requestId
        && attempt.threadId === sel.threadId && REQUEST_ID.test(requestId) && !args.after_message_id) {
      args = { ...args, after_message_id: `${sel.threadId}:user-message:${requestId}` };
      reconciledRequestId = requestId;
    }
  }
  let info;
  try { info = await env.progress(id, selected.row, { ...args, expected_native_submission: submission }) || {}; }
  catch (error) { info = { reason: error.code || 'native_info_unavailable' }; }
  if (reconcileBackend && !await env.validDevice(id)) info = {};
  if ((sel.app === 'cursor' || sel.app === 'devin') && info.available === true) {
    const current = await env.nativeInfo(id, sel.app);
    const targets = (current.targets || []).filter(target => target.app === sel.app
      && str(target.pageId || target.id) === sel.windowId && target.ws);
    if (targets.length !== 1 || targets[0].ws !== selected.verdict.target?.ws || !await env.validDevice(id))
      info = { reason: 'native_read_binding_changed' };
  }
  if (args.expected_codex_submit?.phase === 'preflight' && !info.nativeSubmission) reconciledRequestId = undefined;
  submission = info.nativeSubmission || submission;
  const available = info.available === true;
  const busy = available && !!info.busy;
  const waiting = available ? str(info.waiting) : '';
  const waitingRequest = verifiableWaitingRequest(info, sel.app);
  const approvalBlocker = info.approvalBlocker;
  const statusKnown = available && !!info.statusKnown && !runIsRunning(info.run);
  const exactCompletion = available && info.exactCompletion === true;
  const correlated = available && !!args.after_message_id && info.lastUserMessageId === args.after_message_id
    && (exactCompletion || info.currentTurn === true && !!info.assistantAfter);
  return {
    app: sel.app,
    window_id: sel.windowId,
    thread_id: sel.threadId,
    ...(submission ? { native_submission: submission } : {}),
    ...(reconciledRequestId ? { reconciled_request_id: reconciledRequestId } : {}),
    ...(info.notSubmitted === true ? { native_not_submitted: true } : {}),
    ...(reconcileBackend && info.reconciledQueueId ? { reconciled_queue_id: info.reconciledQueueId } : {}),
    ...(info.dispatchOccupancy && await env.validDevice(id)
      ? { dispatch_occupancy:info.dispatchOccupancy } : {}),
    available,
    busy,
    waiting,
    last_reply: available && correlated ? str(info.last).slice(0, 16000) : '',
    status_known: statusKnown,
    assistant_after: correlated && !!info.assistantAfter,
    current_turn: available && info.currentTurn === true,
    exact_active: available && info.exactActive === true,
    exact_completion: exactCompletion,
    can_confirm_failure: statusKnown && !busy && info.cancelled !== true && (info.currentTurn === true || info.exactFailure === true)
      && !!args.after_message_id && info.lastUserMessageId === args.after_message_id && ['error', 'failed'].includes(info.run?.status),
    native_error: str(info.error).slice(0, 2000),
    ...(args.native_queued && info.currentTurn === true ? { native_queued: false } : {}),
    can_confirm_completion: statusKnown && !busy && !waiting && !info.waitingRequest && !info.error && correlated
      && info.completed === true && (exactCompletion || !!str(info.last).trim()),
    can_confirm_cancellation: statusKnown && !busy && !waiting && !waitingRequest
      && info.cancelled === true && (info.currentTurn === true || info.exactCancellation === true)
      && !!args.after_message_id
      && info.lastUserMessageId === args.after_message_id,
    waiting_request: waitingRequest,
    ...(available && info.currentTurn === true && info.approvalEvidence
      && args.after_message_id && info.lastUserMessageId === args.after_message_id
      ? { approval_evidence: info.approvalEvidence } : {}),
    ...(available && sel.app === 'codex' && info.currentTurn === true && !waitingRequest
      && args.after_message_id && info.lastUserMessageId === args.after_message_id
      && approvalBlocker?.thread_id === sel.threadId && approvalBlocker.turn_id === info.nativeTurnId
      ? { approval_blocker: approvalBlocker } : {}),
    native_question_rejection: available && info.currentTurn === true ? info.questionRejection || null : null,
    native_permission_rejection: available && info.currentTurn === true ? info.permissionRejection || null : null,
    ...(available && info.commandApproval ? { native_command_approval: info.commandApproval } : {}),
    approval_available: !!waitingRequest && (IMPLEMENTED[sel.app]?.approve === true
      || sel.app === 'codex' && selected.verdict.backend && typeof env.prepareBackendInteraction === 'function'
      || ['codex', 'cursor', 'devin'].includes(sel.app) && waitingRequest.kind === 'question' && typeof env.prepareQuestion === 'function'
      || ['codex', 'cursor', 'devin'].includes(sel.app) && !selected.verdict.backend && waitingRequest.kind === 'permission' && typeof env.preparePermission === 'function'),
    last_user_message_id: str(info.lastUserMessageId),
    ...(info.nativeTurnId !== undefined ? { native_turn_id: info.nativeTurnId } : {}),
    ...(info.nativeGenerationId ? { native_generation_id: info.nativeGenerationId } : {}),
    reason: available ? (info.reason || (correlated || info.exactActive || info.cancelled === true || waitingRequest && info.currentTurn === true ? '' : 'no_native_send_correlation')) : (info.reason || 'native_info_unavailable'),
    ...(info.run ? { run: info.run } : {}),
  };
}

async function openCodeTaskControl(device, task, auth, operation, options = {}, deps) {
  return withNativeControl(device, { app: task.app, window_id: task.window_id, thread_id: task.thread_id,
    project_path: task.project, operation_id: task.task_id }, auth, { allowBusy: true, preserveDraft: true },
  async ({ view, env, requestId }) => {
    const native = env.openCode;
    if (!native) fail('native_api_unavailable');
    await native.loadMessages(task.thread_id, undefined, AbortSignal.timeout(10000));
    const user = native.messageRows(task.thread_id).findLast(row => row.info?.role === 'user');
    const parts = user?.parts instanceof Map ? [...user.parts.values()] : user?.parts || [];
    if (user?.info?.id !== task.native_message_id || parts.filter(part => part.type === 'text' && !part.synthetic).map(part => part.text || '').join('\n') !== task.prompt)
      fail('native_turn_changed');
    if (operation === 'stop') {
      const statuses = await native.client.request('/session/status', { directory:task.project, signal:AbortSignal.timeout(8000) });
      if (!['busy','retry'].includes(statuses?.[task.thread_id]?.type)) fail('cannot_prove_active_native_turn_for_cancel');
      if (options.checkOnly) return { supported: true };
      const result = await executeAgentControl(view, { action: 'stop', requestId });
      return { supported: true, state: result.value === true ? 'ACKNOWLEDGED' : 'UNKNOWN', basis: 'native_exact_message_abort' };
    }
    const fresh = await native.client.request('/' + options.kind, { directory: task.project, signal: AbortSignal.timeout(10000) });
    const request = Array.isArray(fresh) && fresh.find(row => row.id === options.request_id && row.sessionID === task.thread_id);
    if (!request || JSON.stringify(request) !== JSON.stringify(options.native_request)) fail('native_request_changed');
    const requests = options.kind === 'permission' ? native.permissions : native.questions;
    requests.set(request.id, request);
    const result = await executeAgentControl(view, { action: options.kind, id: request.id,
      decision: options.decision, answers: options.answers, requestId });
    return result.value;
  }, deps);
}

export async function prepareNativeTaskApproval(device, task, options, auth, deps) {
  const env = await resolveDeps(deps), id = deviceIdOf(device);
  requireScope(auth, ['ra:control']);
  if (task.device !== id) fail('task_not_found');
  if (task.app === 'opencode') {
    if (task.state !== 'WAITING' || task.pending?.id !== options.request_id || task.pending?.kind !== options.kind) fail('native_approval_not_current');
    return { submit: () => openCodeTaskControl(device, task, auth, 'answer', options, deps) };
  }
  const question = ['codex', 'cursor', 'devin'].includes(task.app) && task.pending?.kind === 'question';
  const permission = ['codex', 'cursor', 'devin'].includes(task.app) && task.pending?.kind === 'permission';
  if ((!question && !permission) || task.pending.id !== options.request_id || task.pending.kind !== options.kind && options.kind !== undefined
      || task.state !== 'WAITING' || !task.project) fail('native_approval_not_current');
  if (!task.native_message_id || !task.native_request_id || task.native_request_id !== task.task_id)
    fail('native_receipt_task_mismatch');
  const { row, verdict } = await selectSession(id, { app: task.app, windowId: task.window_id, threadId: task.thread_id },
    env, auth?.allowSession || env.allowSession, task.project);
  if (verdict.backend) {
    if (typeof env.prepareBackendInteraction !== 'function') fail('native_approval_adapter_unavailable');
    const beforeAction = async () => {
      const current = await selectSession(id, { app: task.app, windowId: task.window_id, threadId: task.thread_id },
        env, auth?.allowSession || env.allowSession, task.project);
      if (!current.verdict.backend) fail('native_window_context_changed');
    };
    const submit = await env.prepareBackendInteraction(row, task.native_message_id, task.pending,
      { ...options, prompt: task.prompt, beforeAction, approvalTaskId: task.task_id });
    return { submit };
  }
  const prepare = question ? env.prepareQuestion : env.preparePermission;
  if (typeof prepare !== 'function') fail('native_approval_adapter_unavailable');
  const release = leaseWindow(task.app, row.windowId, {}, true);
  try {
    const windowTransport = verdict.target?.ws;
    const beforeAction = async () => {
      // Pairing and the exact window transport can change after preflight.
      const current = await selectSession(id, { app: task.app, windowId: task.window_id, threadId: task.thread_id },
        env, auth?.allowSession || env.allowSession, task.project);
      if (current.verdict.target?.ws !== windowTransport) fail('native_window_context_changed');
    };
    const submit = await prepare(row, task.native_message_id, task.pending, { ...options, prompt: task.prompt, submission: task.native_submission, beforeAction });
    return { submit, release };
  } catch (error) { release(); throw error; }
}

export const prepareNativeTaskQuestion = prepareNativeTaskApproval;

export async function cancelNativeTask(device, task, options = {}, deps) {
  const env = await resolveDeps(deps);
  const id = deviceIdOf(device);
  if (!await env.validDevice(id)) fail('device_pairing_revoked');
  if (!task || typeof task !== 'object' || Array.isArray(task)) fail('invalid_task');
  requireScope(options.auth, ['ra:control']);
  const app = str(task.app), windowId = str(task.window_id), threadId = str(task.thread_id);
  if (!NAMES.includes(app)) fail('invalid_app');
  if (!windowId || !threadId) fail('task_native_session_incomplete');
  const project = str(task.project);
  if (!project) fail('task_project_missing');
  const receipt = str(task.native_message_id);
  if (!receipt || receipt.length > 300 || /[\0\r\n]/.test(receipt)) fail('native_receipt_missing');
  const expectedRequest = str(task.native_request_id);
  if (expectedRequest && expectedRequest !== str(task.task_id)) fail('native_receipt_task_mismatch');
  const acp = app === 'devin' && /^acp\d+$/.test(receipt);
  const exact = acp || app === 'codex' || app === 'cursor';
  if (exact && (task.device !== id || !expectedRequest || expectedRequest !== task.task_id)) fail('native_receipt_task_mismatch');
  if (app === 'codex' && windowId === CODEX_BACKEND && task.native_submission?.requestId !== expectedRequest)
    fail('native_receipt_task_mismatch');
  if (exact && (typeof task.prompt !== 'string' || !task.prompt.trim())) fail('native_cancel_prompt_missing');
  if (exact && !options.checkOnly && (!options.binding?.native || !options.binding.transport)) fail('native_cancel_binding_missing');
  const base = { app, window_id: windowId, thread_id: threadId, request_id: receipt };
  if (app === 'opencode') return openCodeTaskControl(device, task, options.auth, 'stop', options, deps);
  if (!NATIVE_STOP_ADAPTERS.has(app)) return { ...base, supported: false, reason: 'native_cancel_adapter_unavailable' };
  const { row, verdict } = await selectSession(id, { app, windowId, threadId }, env,
    options.auth?.allowSession || env.allowSession, project);
  if (!await env.projectMatches(row.workspace, project)) fail('task_project_mismatch');
  if (typeof env.exactCancel !== 'function')
    return { ...base, supported: false, reason: 'native_cancel_adapter_unavailable' };
  const transport = verdict.backend ? CODEX_BACKEND : verdict.target?.ws;
  if (exact && options.binding && options.binding.transport !== transport) fail('native_window_context_changed');
  const release = leaseWindow(app, windowId, {}, true);
  try {
    const beforeStop = async () => {
      const current = await selectSession(id, { app, windowId, threadId }, env,
        options.auth?.allowSession || env.allowSession, project);
      if ((current.verdict.backend ? CODEX_BACKEND : current.verdict.target?.ws) !== transport) fail('native_window_context_changed');
    };
    const result = await env.exactCancel(row, receipt, !!options.checkOnly, {
      prompt: task.prompt, submission: task.native_submission, binding: exact ? options.binding?.native : undefined, beforeStop,
    });
    if (result?.supported !== true) return { ...base, supported: false, reason: result?.reason || 'native_cancel_adapter_unavailable' };
    if (options.checkOnly) return { ...base, supported: true,
      ...(exact ? { binding: { native: result.binding, transport, turnId: result.turnId,
        ...(app === 'cursor' ? { generationId: result.generationId } : {}) } } : {}) };
    return { ...base, supported: true, state: result?.state === 'ACKNOWLEDGED' ? 'ACKNOWLEDGED' : 'UNKNOWN',
      reason: result?.reason || '', basis: result?.basis || '' };
  } catch (error) {
    if (options.checkOnly) throw error;
    return { ...base, supported: true, state: 'UNKNOWN', reason: error.code || error.message || 'native_stop_outcome_unknown' };
  } finally { release(); }
}
