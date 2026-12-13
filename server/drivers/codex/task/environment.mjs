import { timing } from '../../../task-timing.mjs';
import { readScope } from '../../../read-scope.mjs';
import { routingEffort } from '../../../core/driver.mjs';
import { CODEX_BACKEND, codexBackend } from '../app-server/state.mjs';
import { readCodexBackendModels, readCodexBackendSpeedOptions } from '../ui/model-settings.mjs';
import { inspectCodexTaskSettings, preflightCodexCreate, readCodexRoutingSettings } from './task-settings.mjs';
import { cancelExactCodexBackendTurn, prepareCodexBackendInteraction,
  readCodexBackendOccupancy, readCodexBackendTaskProgress } from './task-native.mjs';

export function isBackendRow(row, app) {
  return app === 'codex' && row.windowId === CODEX_BACKEND;
}

export async function evaluateCodexBackend(row, env, deviceId) {
  const info = await env.backendInfo?.(row.threadId, deviceId, row);
  if (!info?.exists || !info.allowed || !info.ready) return { ok: false, reason: 'codex_backend_unavailable' };
  return { ok: true, backend: true, writer: !!info.writer, writable: info.writable, resumable: info.resumable };
}

export async function verifyExistingCodexSession(device, args, auth, deps) {
  const { nativeTaskTransport: { requireScope, resolveDeps, deviceIdOf, selectArgs, selectSession, fail } } =
    await import('../../shared/native-task-runtime.mjs');
  requireScope(auth, ['ra:control']);
  const env = await resolveDeps(deps), id = deviceIdOf(device), selection = selectArgs(args);
  const { row, verdict } = await selectSession(id, selection, env, auth.allowSession, args.project_path, null, true);
  if (!verdict.backend || verdict.writable === false && !verdict.resumable) fail('codex_runtime_owner_unverified');
  if (codexBackend.nativeMailChannels.has(row.threadId)) auth.onWorkerTools?.();
  return row;
}

export function codexRouteReadback(row, target, actual, readFailed) {
  const native = actual && Object.hasOwn(actual, 'statusKnown');
  const state = native ? actual : row;
  const effort = routingEffort('codex', actual?.effort), requested = routingEffort('codex', target.effort);
  return {
    transport: 'app_server',
    source: native ? 'app_server' : 'directory',
    settings_read: readFailed ? 'failed' : actual ? 'read' : 'unconfirmed',
    model_match: actual?.model && target.model ? actual.model === target.model : null,
    effort_match: effort !== undefined && requested !== undefined ? effort === requested : null,
    busy: state.statusKnown ? !!state.busy : null,
    waiting: state.waiting === 'queue' ? 'queue' : state.waiting ? 'approval_or_input' : 'none',
    ...(row.windowId === CODEX_BACKEND && actual?.routingEvidence ? { native: actual.routingEvidence } : {}),
  };
}

export async function codexSettingsCheck(task) {
  const client = codexBackend.client;
  await client.connect();
  const native = task.thread_id && await codexBackend.readModelState(task.thread_id);
  if (task.thread_id && (!native || task.window_id !== CODEX_BACKEND)) return { state: 'unobserved' };
  return inspectCodexTaskSettings(task, {
    async readConfig(cwd) {
      const { config } = await client.request('config/read', { cwd, includeLayers: false });
      return { ...config, ...(native?.settings?.modelProvider && { model_provider: native.settings.modelProvider }),
        ...(native?.settings?.model && { model: native.settings.model }) };
    },
    readModels: provider => readCodexBackendModels(client, provider),
    readSpeed: model => readCodexBackendSpeedOptions(client, model),
  });
}

export function codexTaskEnvironment() {
  return {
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
    createCodexSession: (project, title, onCreated, beforeCreate, onLateCreated, nativeMail) => codexBackend.create(project,
      { title, onCreated, beforeCreate, onLateCreated, nativeMail }),
    withNewCodexWriter: (row, action) => codexBackend.withWriter(row.threadId, action),
    withCodexSendWriter: (row, action) => codexBackend.withWriter(row.threadId, action, { resumeProject: row.workspace }),
    initializeCodexApproval: (row, mode) => codexBackend.initializeNewTaskApproval(row.threadId, row.workspace, mode, { requireRequested: true }),
    exactBackendCancel: (row, receipt, options) => cancelExactCodexBackendTurn(codexBackend, row, receipt, options),
    prepareBackendInteraction: (row, receipt, pending, options) =>
      prepareCodexBackendInteraction(codexBackend, row, receipt, pending, options),
    backendInfo: async (id, _deviceId, row) => {
      if (!codexBackend.records.has(id)) return { exists: false };
      try { await codexBackend.client.connect(); } catch { /* readiness remains false */ }
      return { exists: true, allowed: true, ready: codexBackend.client.ready,
        writer: codexBackend.hasWriter(id), writable: codexBackend.canWrite(id),
        resumable: codexBackend.canResume(id, row.workspace) };
    },
    async backendProgress(row, args) {
      if (row.app === 'codex' && args.check_dispatch_occupancy) {
        const backend = codexBackend;
        await backend.client.connect();
        const generation = backend.client.generation, signal = readScope.getStore() || AbortSignal.timeout(timing('codex_progress_read'));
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
