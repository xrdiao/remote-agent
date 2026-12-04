import { timing } from '../../../task-timing.mjs';
import { cdpRead } from '../../../cdp.mjs';
import { helpersCall } from '../../../page/build.mjs';
import { routingEffort } from '../../../agent/task-routing.mjs';
import { localFilePath } from '../../../../lib/platform.mjs';
import { samePath as sameProject, str } from '../../shared/desktop-task-context.mjs';
import { CODEX_BACKEND, codexBackend } from '../app-server/state.mjs';
import { readCodexBackendModels, readCodexBackendSpeedOptions } from '../ui/model-settings.mjs';
import { preflightCodexCreate, readCodexRoutingSettings } from './task-settings.mjs';
import { cancelExactCodexBackendTurn, captureCodexNativeSubmission, prepareCodexBackendInteraction,
  readCodexBackendOccupancy, readCodexBackendTaskProgress, readCodexDispatchAcknowledgement,
  readCodexDispatchReceipt } from './task-native.mjs';

export function isBackendRow(row, app, env) {
  return app === 'codex' && (str(row.windowId) === CODEX_BACKEND || str(row.win).includes('backend')
    || (typeof env.isBackendThread === 'function' && env.isBackendThread(row)));
}

export async function evaluateCodexBackend(row, env, deviceId, ownerProbe, exactBackend) {
  if (typeof env.backendInfo !== 'function') return { ok: false, reason: 'codex_backend_unavailable' };
  const info = await env.backendInfo(str(row.threadId), deviceId, row, ownerProbe, exactBackend);
  if (!info?.exists || !info.allowed) return { ok: false, reason: 'codex_backend_unavailable' };
  if (info.nativeOwner && !exactBackend) return { ok: false, reason: 'codex_backend_native_owner' };
  if (!info.ready) return { ok: false, reason: 'codex_backend_unavailable' };
  return { ok: true, backend: true, writer: !!info.writer, writable: info.writable, resumable: info.resumable };
}

export async function verifyExistingCodexSession(device, args, auth, deps, preferred) {
  const { desktopTaskTransport: { requireScope, resolveDeps, deviceIdOf, selectArgs, selectSession, fail } } =
    await import('../../shared/desktop-task-runtime.mjs');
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

export function codexRouteReadback(row, target, actual, readFailed) {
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

export function codexDesktopTaskEnvironment(sourceFor, ownerFor) {
  return {
    async codexWindowWriter(row, nativeInfo) {
      const source = sourceFor(row, nativeInfo);
      await source.connect();
      const owner = await source.cdp.evaluate(helpersCall(
        `nativeSessionInfo('codex', ${JSON.stringify(row.threadId)}, 'owner')`), { timeout: timing('codex_owner_read') });
      return !!owner?.cwd && await sameProject(localFilePath(owner.cwd), row.workspace);
    },
    async routingTarget(project, requested) {
      const client = codexBackend.client;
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
    async routingSettings(row, native, diagnostic) {
      return readCodexRoutingSettings(codexBackend, row.threadId, diagnostic);
    },
    async readBackendContext(sel) {
      const thread = await codexBackend.readNativeMetadata(sel.threadId);
      return thread && { threadId: thread.id, cwd: thread.cwd };
    },
    async preflightCodexCreate(task) {
      const client = codexBackend.client;
      return preflightCodexCreate(task, {
        readConfig: async cwd => (await client.request('config/read', { cwd, includeLayers: false })).config,
        readModels: provider => readCodexBackendModels(client, provider),
        readSpeed: model => readCodexBackendSpeedOptions(client, model),
      });
    },
    codexCreationReady: async () => {
      try {
        await codexBackend.client.connect();
        return codexBackend.client.ready;
      } catch { return false; }
    },
    createCodexSession: (project, title, onCreated, beforeCreate, onLateCreated) => codexBackend.create(project,
      { title, onCreated, beforeCreate, onLateCreated }),
    withNewCodexWriter: (row, action) => codexBackend.withWriter(row.threadId, action),
    withCodexSendWriter: (row, action) => codexBackend.withWriter(row.threadId, action, { resumeProject: row.workspace }),
    initializeCodexApproval: (row, mode) => codexBackend.initializeNewTaskApproval(row.threadId, row.workspace, mode, { requireRequested: true }),
    exactBackendCancel: (row, receipt, options) => cancelExactCodexBackendTurn(codexBackend, row, receipt, options),
    readSubmission: (row, receipt, prompt) => captureCodexNativeSubmission(
      sourceFor({ app: row.app, windowId: row.windowId }), row, receipt, prompt),
    readDispatchReceipt: (row, requestId) => readCodexDispatchReceipt(
      sourceFor({ app: row.app, windowId: row.windowId }), row, requestId),
    readDispatchAcknowledgement: (row, requestId) => readCodexDispatchAcknowledgement(
      sourceFor({ app: row.app, windowId: row.windowId }), row, requestId),
    prepareBackendInteraction: (row, receipt, pending, options) =>
      prepareCodexBackendInteraction(codexBackend, row, receipt, pending, options),
    isBackendThread: row => row.app === 'codex' && str(row.windowId) === CODEX_BACKEND,
    backendInfo: async (id, _deviceId, row, ownerProbe, exactBackend) => {
      const backend = codexBackend;
      if (!backend.records.has(id)) return { exists: false };
      let nativeOwner = false;
      if (!exactBackend) try { nativeOwner = (await (ownerProbe || ownerFor(id)))?.role === 'owner'; }
      catch { nativeOwner = true; }
      // Like the phone path, the matching authorized background thread may
      // be the first consumer of the app-server after a relay restart.
      if (!nativeOwner) try { await backend.client.connect(); } catch { /* readiness remains false */ }
      return { exists: true, allowed: true, ready: !!backend.client.ready,
        writer: backend.hasWriter(id), writable: backend.canWrite(id),
        resumable: exactBackend ? !!row.workspace : backend.canResume(id, row.workspace), nativeOwner };
    },
    async backendProgress(row, args) {
      if (row.app === 'codex' && args.check_dispatch_occupancy) {
        const backend = codexBackend;
        await backend.client.connect();
        const generation = backend.client.generation, signal = cdpRead.getStore() || AbortSignal.timeout(timing('codex_progress_read'));
        const thread = await backend.readNativeThread(row.threadId, signal);
        const dispatchOccupancy = await readCodexBackendOccupancy(backend, row, thread, generation, signal);
        return { available:true, dispatchOccupancy };
      }
      if (row.app === 'codex' && (args.after_message_id || args.reconcile_codex_send)) {
        return readCodexBackendTaskProgress(codexBackend, row, args);
      }
    },
  };
}
