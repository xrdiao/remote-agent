// Compatibility entry points for RA MCP/Hub. The resolver owns dispatch;
// legacy transport code stays behind the Task Adapter binding.
import fs from 'node:fs';
import { localFilePath, samePath } from '../../lib/platform.mjs';
import { mcpOverviewSnapshot } from '../overview.mjs';
import { hasSubmissionEvidence, nativeObservationReason, progressResult, terminalEvidence } from '../session/execution-evidence.mjs';
import { withSessionMutation } from './session-mutation.mjs';
import { compatibilityReport } from '../drivers/compatibility.mjs';
import { currentTaskDiagnostic, diagnosticEvent, taskDiagnostic, withTaskDiagnostic } from '../agent/task-diagnostics.mjs';
import { AGENT_REGISTRY } from '../agents/registry.mjs';
import { executionAgentIds, hasTaskAddress, taskAddressCapability } from '../agents/definitions.mjs';
import { TaskAdapterError, hasExactEvidence, sameBinding, taskBinding } from '../agent/task-adapter.mjs';
import { taskContext } from './native-task-adapter.mjs';
import { readNativeTaskCatalog } from '../drivers/shared/native-task-runtime.mjs';
import { workspaceAllowsSession } from '../integrations/ra-mcp/workspace.mjs';

export const nativeTaskLedger = app => AGENT_REGISTRY[app]?.task?.ledger;

export async function checkNativeTaskSettings(task) {
  const check = AGENT_REGISTRY[task.app]?.desktopTask?.settingsCheck;
  if (!check) return { state: 'unsupported', reason: 'native_settings_preflight_unavailable' };
  try { return await check(task); }
  catch { return { state: 'unobserved', reason: 'native_settings_catalog_unavailable' }; }
}

export async function resolveSessionWindow(device, { app, thread_id, project_path }) {
  const project = project_path && fs.realpathSync(localFilePath(project_path));
  const sessionSnapshot = () => mcpOverviewSnapshot(device.id, app, { threadId: thread_id, allowSession: workspaceAllowsSession });
  const sessions = await listNativeSessions(device, { app, project_path: project }, {
    auth: { scope: 'ra:read', allowSession: workspaceAllowsSession }, sessionSnapshot,
  });
  const windows = new Set(sessions.filter(row => row.app === app && row.threadId === thread_id && !row.host
    && workspaceAllowsSession(row) && (!project || row.workspace && samePath(localFilePath(row.workspace), project)))
    .map(row => row.windowId).filter(window => window && hasTaskAddress(app, window, thread_id)));
  if (windows.size !== 1) throw Error('session_not_found_or_ambiguous');
  return windows.values().next().value;
}

const wire = (value, project) => value && (Object.hasOwn(value, 'legacy') ? value.legacy : project(value));
const sessionRow = ref => ({
  ...ref.session, app: ref.app, windowId: ref.windowId, threadId: ref.threadId, workspace: ref.projectPath, host: '',
});
const creationResult = ({ binding, modelUnconfirmed }) => ({
  window_id: binding.windowId, thread_id: binding.threadId, transport: binding.transportAddress || binding.transportId,
  ...(modelUnconfirmed ? { model_unconfirmed: true } : {}),
});
const submissionResult = (result, pending, failure) => ({
  ...(result.nativeSubmitObservation && { native_submit_observation: result.nativeSubmitObservation }),
  app: result.binding.app, window_id: result.binding.windowId, thread_id: result.binding.threadId,
  ...((!result.binding.windowId || taskAddressCapability(result.binding.app, result.binding.windowId, 'requiresProjectPath'))
    && result.binding.projectPath ? { project_path: result.binding.projectPath, transport: result.binding.transportId } : {}),
  request_id: result.nativeRequestId, state: failure ? 'FAILED' : result.outcome === 'submitted' ? 'ACKNOWLEDGED' : 'UNKNOWN',
  ...(failure ? { error: failure.code, native_error: failure.message } : {}),
  ...(result.nativeMessageId ? { native_message_id: result.nativeMessageId } : {}),
  ...(result.nativeTurnId != null ? { native_turn_id: result.nativeTurnId } : {}),
  ...(result.generationId ? { native_generation_id: result.generationId } : {}),
  queued: !!result.queued, native_queue_id: result.nativeQueueId || '',
  ...(result.nativeSubmission ? { native_submission: result.nativeSubmission } : {}),
  ...(result.nativeAppend ? { native_append: result.nativeAppend } : {}),
  ...(pending ? { pending } : {}),
  ...(result.reason ? { reason: result.reason } : {}),
  ...(result.approvalInitialization ? { approval_initialization: result.approvalInitialization } : {}),
});
function traceNativeReceipt(phase, reason, binding, result, task, details = {}) {
  const { exactIds } = result?.proof || {};
  diagnosticEvent(phase, {
    reason, native_reason: result?.errorCode || result?.reason,
    window_id: binding.windowId, thread_id: binding.threadId,
    native_request_id: result?.nativeRequestId, native_queue_id: result?.nativeQueueId || result?.queueId,
    observed_message_id: result?.nativeMessageId, native_result_id: exactIds?.resultId,
    observed_turn_id: result?.nativeTurnId, observed_generation_id: result?.generationId,
    expected_message_id: task?.native_message_id || task?.dispatch_boundary?.message_id,
    expected_turn_id: task?.native_turn_id, expected_generation_id: task?.native_generation_id,
    request_id: result?.pendingRequest?.requestId, kind: result?.pendingRequest?.kind,
    ...details,
  });
}

export function createNativeTaskRoutes(resolveRegistry = () => AGENT_REGISTRY) {
  const definitions = () => Object.values(resolveRegistry()).map(entry => entry.definition);
  function adapterFor(app, operation, unsupported = 'native_operation_unsupported') {
    const entry = resolveRegistry()[app];
    if (!entry?.definition?.task) throw new TaskAdapterError('unsupported', 'invalid_app');
    if (!entry.task) throw new TaskAdapterError('temporarily_unavailable', 'native_creation_adapter_unavailable');
    if (typeof entry.task[operation] !== 'function') throw new TaskAdapterError('unsupported', unsupported);
    return entry;
  }

  function selected(app, operation, device, input, auth, deps, unsupported) {
    const { definition, task } = adapterFor(app, operation, unsupported);
    return { adapter: task, binding: taskBinding(definition, device, input), context: taskContext(device, auth, deps, input) };
  }

  async function prepareInteraction(device, task, options, auth, deps, question) {
    const prepare = question ? 'prepareQuestion' : 'prepareApproval';
    const execute = question ? 'answerQuestion' : 'approve';
    const { adapter, binding, context } = selected(task.app, prepare, device, task, auth, deps);
    const prepared = await adapter[prepare](binding, { task, options }, context);
    if (prepared?.requestId !== options.request_id || !sameBinding(binding, prepared.binding)) {
      prepared?.release?.();
      throw new TaskAdapterError('binding_mismatch', 'native_request_identity_mismatch');
    }
    let receipt;
    return {
      submit: async () => {
        const result = await adapter[execute](binding, prepared, context);
        if (result.outcome === 'confirmed' && result.action === (question ? 'answer' : 'approve')
            && result.requestId === options.request_id && hasExactEvidence(binding, result)) {
          const ids = result.proof.exactIds;
          if (ids.toolUseId === task.pending?.native?.toolUseId) {
            if (ids.nativeResultId) receipt = { toolUseId: ids.toolUseId, nativeResultId: ids.nativeResultId };
            if (ids.requestId === result.requestId && ids.nativeTurnId === task.native_turn_id
                && ids.nativeMessageId === task.native_message_id) {
              const fields = ['nativeProgressId', 'nativeAssistantId'];
              const evidence = Object.fromEntries(fields.filter(key => ids[key]).map(key => [key, ids[key]]));
              if (ids.sdkAnsweredRequestId === result.requestId) evidence.sdkAnsweredRequestId = ids.sdkAnsweredRequestId;
              if (receipt || Object.keys(evidence).length) {
                receipt = { ...receipt, toolUseId: ids.toolUseId, ...evidence,
                  ...(ids.runningTurnId === task.native_turn_id && { running: true }) };
              }
            }
          }
          return true;
        }
        return result.outcome === 'acknowledged' && hasExactEvidence(binding, result) ? 'UNCONFIRMED' : false;
      },
      receipt: () => receipt,
      ...(prepared.nativeMessageId ? { nativeMessageId: prepared.nativeMessageId, previousMessageId: prepared.previousMessageId } : {}),
      ...(prepared.rejection ? { rejection: prepared.rejection } : {}),
      ...(prepared.approvalPlan ? { approvalPlan: prepared.approvalPlan } : {}),
      ...(prepared?.release ? { release: () => prepared.release() } : {}),
    };
  }

  return {
    async discoverNativeApps(device, allowSession, deps, only, options = {}) {
      const { awaitScopedRead, readScope } = await import('../read-scope.mjs');
      const { capabilityRow, unavailableCapabilityRow } = await import('../integrations/ra-mcp/capability-query.mjs');
      const { view = 'detail', includeSessions = true, timeoutMs = 3500, signal } = options;
      const catalogIds = executionAgentIds(definitions(), 'catalogOrder').filter(app => !only || only.includes(app));
      const deadline = AbortSignal.timeout(timeoutMs);
      const probeSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
      const projection = { view, includeSessions };
      const reports = await readScope.run(probeSignal, () => Promise.all(catalogIds.map(async app => {
        const entry = resolveRegistry()[app];
        let snapshot;
        const legacyCatalog = () => snapshot ??= readNativeTaskCatalog(device, allowSession, deps, { ...options, app });
        try {
          probeSignal.throwIfAborted();
          const { task } = adapterFor(app, 'probeRuntime');
          const report = await awaitScopedRead(task.probeRuntime({
            ...taskContext(device, undefined, deps), allowSession, legacyCatalog, signal: probeSignal,
          }));
          const row = capabilityRow(entry, report, projection, ref => creationResult({ binding: ref }), compatibilityReport);
          if (task.scopedExecution === true) row.scoped_execution = true;
          return { app, report, row };
        } catch {
          const reason = deadline.aborted ? 'native_capability_probe_timeout' : 'native_capability_probe_failed';
          return { app, row: unavailableCapabilityRow(entry, reason, projection) };
        }
      })));
      signal?.throwIfAborted();
      const apps = Object.fromEntries(reports.map(({ app, row }) => [app, row]));
      const observed = reports.flatMap(({ report }) => report ? [report] : []);
      const partial = observed.length < reports.length;
      const ready = only ? Object.values(apps).some(row => row.service_available === true)
        : observed.some(report => report.ready ?? report.state === 'ready');
      return { device: typeof device === 'string' ? device : device.id, ready: ready || (partial ? null : false),
        pending_windows: Math.max(0, ...observed.map(report => report.pendingWindows || 0)), partial, apps,
        ...(includeSessions && { sessions: Object.values(apps).flatMap(app => app.sessions.filter(item => item.sendable)) }) };
    },
    async listNativeSessions(device, args, context) {
      const apps = args.app ? [args.app] : executionAgentIds(definitions());
      return (await Promise.all(apps.map(async app => {
        const { task } = adapterFor(app, 'listSessions');
        return wire(await task.listSessions({ ...taskContext(device), ...context }, args), result => result.sessions.map(sessionRow));
      }))).flat();
    },
    async readNativeSession(device, args, context) {
      const route = selected(args.app, 'readSession', device, args, context.auth, context.deps);
      const deps = { ...context.deps, readSessionHistory: context.deps?.readSessionHistory || readSessionHistory };
      return route.adapter.readSession(route.binding, args, { ...route.context, ...context, deps });
    },
    validateNativeTask(input) {
      if (input.native_scope && resolveRegistry()[input.app]?.task?.scopedExecution !== true)
        throw new TaskAdapterError('definitely_not_applied', 'native_task_scope_unsupported');
      const { task } = adapterFor(input.app, 'validateTask');
      return task.validateTask(input);
    },
    async createNativeTaskSession(device, task, auth, deps) {
      const creation = task.thread_id ? { ...task, window_id: undefined, thread_id: undefined } : task;
      const { adapter, binding, context } = selected(task.app, 'planCreate', device, creation, auth, deps);
      const plan = await adapter.planCreate(creation, context);
      if (!sameBinding(binding, plan?.binding)) throw new TaskAdapterError('binding_mismatch', 'native_creation_identity_mismatch');
      const result = await adapter.createSession(plan, context);
      if (result.outcome !== 'submitted' || !hasExactEvidence(plan.binding, result))
        throw new TaskAdapterError(
        result.outcome === 'not_submitted' ? 'definitely_not_applied' : 'outcome_unknown',
        result.reason || 'native_creation_identity_mismatch');
      return creationResult(result);
    },
    async verifyExistingTaskSession(device, args, auth, deps, preferred) {
      const { adapter, binding, context } = selected(args.app, 'verifyBinding', device, args, auth, deps);
      const result = await adapter.verifyBinding(binding, { args, preferred }, context);
      if (!hasExactEvidence(binding, result)) throw new TaskAdapterError('binding_mismatch', 'binding_mismatch');
      return sessionRow(result.binding);
    },
    async reusableNativeSessions(device, query, auth, free, deps) {
      const { task } = adapterFor(query.app, 'listSessions');
      const result = await task.listSessions(taskContext(device, auth, deps), { routing: query, free });
      return wire(result, result => result.route ?? { reason: 'no_reusable_session' });
    },
    async sendNativeMessage(device, args, auth, deps) {
      const { adapter, binding, context } = selected(args?.app, 'send', device, args, auth, deps);
      if (args.when === 'queue' && adapter.enqueue)
        return adapter.enqueue(binding, args, context);
      const send = args.when === 'now' && adapter.steer ? adapter.steer : adapter.send;
      let result;
      try { result = await withSessionMutation(binding, 'mcp', () => send.call(adapter, binding, args, context)); }
      catch (error) {
        traceNativeReceipt('receipt', error, binding, result, null, error?.nativeSubmitObservation);
        throw error;
      }
      const exactSubmission = result?.outcome === 'submitted'
        && hasSubmissionEvidence(binding, result, context.taskId || args.operation_id);
      traceNativeReceipt('receipt', exactSubmission ? result.failure?.code || 'readback_matched'
        : result?.outcome === 'submitted' ? 'native_submission_receipt_mismatch'
          : result?.reason || 'readback_unconfirmed', binding, result, null, {
        exact: !!exactSubmission, ...result?.nativeSubmitObservation,
      });
      if (result?.outcome === 'not_submitted') throw new TaskAdapterError('definitely_not_applied', result.reason || 'native_send_failed');
      if (!result || result.outcome === 'submitted' && !exactSubmission || !sameBinding(binding, result.binding))
        throw new TaskAdapterError('outcome_unknown', 'native_submit_identity_mismatch');
      if (result.outcome === 'unknown' && result.lateSend && result.nativeQueueId
          && hasSubmissionEvidence(binding, result, args.operation_id) && result.proof.exactIds.nativeQueueId === result.nativeQueueId)
        context.auth?.onUnconfirmedSend?.(result);
      const pending = result.outcome === 'submitted' && result.pendingRequest && result.nativeTurnId != null
        ? progressResult({ ...result, state: 'waiting' }, binding).pending : undefined;
      const failure = result.failure && typeof result.failure.code === 'string' && typeof result.failure.message === 'string'
        && result.failure.message.trim() && hasExactEvidence(binding, result)
        && result.nativeRequestId && result.proof.exactIds.nativeRequestId === result.nativeRequestId
        && result.nativeRequestId === (context.taskId || args.operation_id) ? result.failure : undefined;
      return submissionResult(result, pending, failure);
    },
    async readNativeSendAcknowledgement(device, args, auth, deps) {
      const { adapter, binding, context } = selected(args?.app, 'reconcile', device, args, auth, deps);
      const result = await adapter.reconcile(binding, { args }, context);
      return result?.outcome === 'submitted' && hasSubmissionEvidence(binding, result, args.operation_id)
        ? result.directAcknowledgement ?? submissionResult(result) : null;
    },
    async readNativeProgress(device, args, deps) {
      const { adapter, binding, context } = selected(args?.app, 'readProgress', device, args, args?.auth, deps);
      return progressResult(await adapter.readProgress(binding, { args }, context), binding);
    },
    async readQueueCancellation(device, task) {
      const entry = resolveRegistry()[task.app];
      if (!entry?.task?.readQueueCancellation) return null;
      return entry.task.readQueueCancellation(taskBinding(entry.definition, device, task), task);
    },
    async readArchivedTaskOccupancy(device, task) {
      const entry = resolveRegistry()[task.app];
      if (!entry?.task?.readArchivedOccupancy) return null;
      const binding = taskBinding(entry.definition, device, task);
      return entry.task.readArchivedOccupancy(binding, task);
    },
    async readTaskNativeProgress(device, task, options = {}, deps) {
      const operation = options.reconcileSubmission || options.manualSubmission ? 'reconcile'
        : task.cancel_requested || ['native_cancel_requested_unconfirmed', 'native_cancel_confirmation_timeout'].includes(task.note)
          ? 'verifyCancel' : 'readProgress';
      const { adapter, binding, context } = selected(task.app, operation, device, task, undefined, deps);
      return withTaskDiagnostic(taskDiagnostic(task), async () => {
        try {
          const observed = await adapter[operation](binding, { task, options }, context);
          const progress = progressResult(observed, binding, task, nativeTaskLedger(task.app));
          traceNativeReceipt('receipt', nativeObservationReason(binding, observed, progress, task), binding, observed, task, {
            available: progress.available, busy: progress.busy, waiting: !!progress.waiting,
            native_idle: !!progress.nativeIdle, native_gone: !!progress.nativeGone,
            terminal: !!(progress.confirmedCompletion || progress.confirmedCancellation || progress.confirmedFailure),
            exact: !!(observed && terminalEvidence(binding, observed, task)),
          });
          return progress;
        } catch (error) {
          traceNativeReceipt('receipt', error, binding, undefined, task, { available: false });
          throw error;
        }
      });
    },
    async cancelNativeTask(device, task, options = {}, deps) {
      if (!task || typeof task !== 'object' || Array.isArray(task)) throw new TaskAdapterError('definitely_not_applied', 'invalid_task');
      const operation = options.checkOnly ? 'prepareCancel' : 'cancel';
      const { adapter, binding, context } = selected(task.app, operation, device, task, options.auth, deps);
      const result = await adapter[operation](binding, { task, options }, context);
      return options.checkOnly
        ? sameBinding(binding, result.binding)
          ? { supported: result.supported, binding: result.native, reason: result.reason }
          : { supported: false, reason: 'binding_mismatch' }
        : { supported: result.outcome !== 'rejected', state: result.action === 'cancel' && ['acknowledged', 'confirmed'].includes(result.outcome)
          && hasExactEvidence(binding, result) && (options.binding?.turnId == null
            || terminalEvidence(binding, result, task) && result.nativeTurnId === options.binding.turnId
              && (!options.binding.generationId || result.generationId === options.binding.generationId))
          ? 'ACKNOWLEDGED' : 'UNKNOWN', reason: result.reason,
          ...(result.cancelWaiting && options.binding?.turnId != null && terminalEvidence(binding, result, task)
            && result.nativeTurnId === options.binding.turnId && { cancel_waiting: result.cancelWaiting }) };
    },
    prepareNativeTaskApproval(device, task, options, auth, deps) {
      return prepareInteraction(device, task, options, auth, deps, (options.kind || task.pending?.kind) === 'question');
    },
    prepareNativeTaskQuestion(device, task, options, auth, deps) {
      return prepareInteraction(device, task, options, auth, deps, true);
    },
    async controlNativeSession(device, args, auth, deps) {
      const operation = {
        read_setting: 'readSettings', set_setting: 'updateSettings', read_queue: 'readQueue',
        queue: 'queueAction', session_actions: 'manageSession', manage_session: 'manageSession',
      }[args.action];
      const { adapter, binding, context } = selected(args.app, operation, device, args, auth, deps);
      const action = { set_setting: 'set_session_setting', manage_session: 'manage_session', queue: 'queue_action' }[args.action];
      const run = async () => {
        if (args.action === 'manage_session' && args.session_action === 'archive') {
          const { archiveFusionAttemptSession } = await import('../fusion/attempt-archive.mjs');
          const archived = await archiveFusionAttemptSession(args, auth);
          if (archived) return archived;
        }
        if (operation === 'queueAction' && args.queue_action !== 'clear' && !args.queue_id)
          throw new TaskAdapterError('definitely_not_applied', 'invalid_args');
        const apply = () => adapter[operation](binding, args, context);
        return operation === 'queueAction' && args.queue_action !== 'read'
          ? withSessionMutation(binding, 'mcp', apply) : apply();
      };
      const trace = currentTaskDiagnostic();
      if (!trace || !action) return run();
      const details = { action, transport: binding.transportId, window_id: binding.windowId, thread_id: binding.threadId };
      diagnosticEvent('selection', details);
      try {
        const result = await run();
        const confirmation = result?.state?.toLowerCase() ?? (result?.confirmed || result?.ok ? 'confirmed' : 'acknowledged');
        diagnosticEvent('receipt', { ...details, confirmation, reason: result?.reason });
        return result;
      } catch (error) {
        diagnosticEvent('receipt', { ...details, confirmation: error.outcomeUnknown ? 'pending' : 'failed',
          reason: error, acp: error.acpDiagnostic });
        throw error;
      }
    },
  };
}

export const {
  discoverNativeApps, listNativeSessions, readNativeSession, validateNativeTask,
  createNativeTaskSession, verifyExistingTaskSession, reusableNativeSessions, sendNativeMessage,
  readNativeSendAcknowledgement, readNativeProgress, readTaskNativeProgress, readQueueCancellation, readArchivedTaskOccupancy, cancelNativeTask,
  prepareNativeTaskApproval, prepareNativeTaskQuestion, controlNativeSession,
} = createNativeTaskRoutes();

function readSessionHistory(row, options) {
  return import('../integrations/ra-mcp/session-history.mjs').then(module => module.readSessionHistory(row, options));
}
