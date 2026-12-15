import { localFilePath, samePath } from '../../../../lib/platform.mjs';
import { codexTaskLedger } from './task-ledger.mjs';
import { readDesktopSession } from '../../shared/read-native-session.mjs';
import { codexSignals } from './task-signals.mjs';
import { evidence, TASK_ADAPTER_VERSION, TaskAdapterError, taskBinding } from '../../../agent/task-adapter.mjs';
import { codexTaskOutput, codexTaskReply } from './task-progress-wire.mjs';

const protocol = () => import('./task-transport.mjs');
const directory = () => import('../../shared/native-task-runtime.mjs');
const unknown = code => new TaskAdapterError('outcome_unknown', code);
const known = value => value == null || value === '' ? undefined : value;

export function createCodexTaskAdapter(definition) {
  const app = definition.id, settings = definition.task;
  const bind = (context, input) => taskBinding(definition, context.device, input);
  const result = (binding, context, payload) => ({ binding, operationId: context.operationId,
    clientRequestId: context.clientRequestId, idempotencyKey: context.idempotencyKey, observedAt: Date.now(), ...payload });
  const receipt = (binding, context, value) => {
    const ids = { nativeRequestId: value.request_id, nativeMessageId: known(value.native_message_id),
      nativeTurnId: known(value.native_turn_id ?? value.native_submission?.turnId), nativeQueueId: known(value.native_queue_id) };
    return result(binding, context, { ...ids, queued: !!value.queued, nativeSubmission: value.native_submission,
      approvalInitialization: value.approval_initialization, reason: value.reason,
      outcome: value.state === 'ACKNOWLEDGED' ? 'submitted' : 'unknown', proof: evidence('submission', binding, ids) });
  };
  const send = async (binding, input, context) => {
    const auth = context.auth;
    const transportAuth = { ...auth,
      beforeBackendSubmit: auth?.beforeNativeCommit || auth?.beforeBackendSubmit,
      ...(auth?.onLateReceipt ? {
        onBackendReceipt: value => auth.onLateReceipt(value, 'backend'),
      } : {}),
    };
    return receipt(binding, context, await (await protocol()).sendNativeMessage(context.device, input, transportAuth, context.deps));
  };

  async function observe(binding, input, context) {
    const native = await protocol();
    const value = input.task ? await native.readTaskNativeProgress(context.device, input.task, input.options, context.deps)
      : native.normalizeLegacyProgress(await native.readNativeProgress(context.device, input.args, context.deps));
    const ids = { nativeMessageId: known(value.lastUserMessageId), nativeTurnId: known(value.nativeTurnId),
      generationId: known(value.nativeGenerationId) };
    const pending = value.pending;
    return result(binding, context, { ...ids,
      state: value.confirmedCancellation ? 'cancelled' : value.confirmedCompletion ? 'completed' : value.confirmedFailure ? 'failed'
        : !value.available ? 'unknown' : value.waiting ? 'waiting' : value.busy ? 'running' : 'idle',
      activeTurn: value.currentTurn || value.exactActive ? ids : undefined, nativeActive: value.exactActive, waiting: value.waiting,
      pendingRequest: pending && { kind: pending.kind, requestId: pending.id, native: pending },
      nativeQueue: value.nativeQueued, output: value.text, error: value.error, reason: value.note,
      nativeSubmission: value.nativeSubmission, reconciledRequestId: value.reconciledRequestId, queueId: value.queueId,
      notSubmitted: value.notSubmitted, dispatchOccupancy: value.dispatchOccupancy, dispatchLiveness: value.dispatchLiveness,
      approvalEvidence: value.approvalEvidence, approvalBlocker: value.approvalBlocker, commandApproval: value.commandApproval,
      proof: evidence('observation', binding, { ...ids, requestId: pending?.id, resultId: value.resultId,
        ...value.waitingBinding,
        reconciledRequestId: value.reconciledRequestId, queueId: value.queueId }),
    });
  }

  async function prepare(binding, { task, options }, context) {
    const prepared = await (await protocol()).prepareNativeTaskApproval(context.device, task, options, context.auth, context.deps);
    return { ...prepared, binding, requestId: options.request_id, task, approvalPlan: codexTaskLedger.approvalPlan(task, options) };
  }

  async function decide(action, prepared, context) {
    const { binding, task, requestId, approvalPlan } = prepared;
    const native = await prepared.submit();
    const ids = { requestId, nativeRequestId: task.pending.native?.requestId, nativeMessageId: task.native_message_id,
      nativeTurnId: approvalPlan.turnId };
    return result(binding, context, { action, ...ids, outcome: native === true ? (approvalPlan.deferred ? 'acknowledged' : 'confirmed')
      : native === 'UNCONFIRMED' ? 'acknowledged' : 'unknown', proof: evidence(action, binding, ids) });
  }

  const control = async (action, input, context) =>
    (await protocol()).controlNativeSession(context.device, { ...input, action }, context.auth, context.deps);

  return {
    contractVersion: TASK_ADAPTER_VERSION,
    ledger: codexTaskLedger,
    async probeRuntime(context) {
      const { readNativeTaskCatalog, probeNativeTaskAgent } = await directory();
      const snapshot = await (context.legacyCatalog?.() || readNativeTaskCatalog(context.device, context.allowSession, context.deps));
      const report = await probeNativeTaskAgent(app, snapshot);
      const { codexBackend } = await import('../app-server/state.mjs');
      const client = codexBackend.client;
      const native = client.ready && client.compatibilityProbe.snapshot();
      return { app, state: report.service_available ? 'ready' : 'unavailable',
        compatibility: [...(await snapshot.native.compatibility?.(app) || []),
          ...(native ? [{ ...native, protected: client.protected ?? null }] : [])], observedAt: Date.now(),
        operations: report.actions, sessions: report.sessions.map(row => bind(context, row)),
        ready: !!snapshot.snapshot.ready, pendingWindows: Number(snapshot.snapshot.pendingWindows) || 0, legacy: report };
    },
    async listSessions(context, query) {
      if (query.routing) {
        const { nativeTaskTransport } = await directory();
        const route = await nativeTaskTransport.routeSession(context.device, query.routing, context.auth, query.free, context.deps);
        return { route, sessions: route?.thread_id ? [bind(context, { ...route, project: query.routing.project.root })] : [] };
      }
      const snapshot = await context.sessionSnapshot();
      return { sessions: snapshot.sessions.filter(row => row.app === app && !row.host)
        .map(row => ({ ...bind(context, row), session: row })) };
    },
    async readSession(binding, args, context) {
      const selectSession = async ref => {
        try { return await context.selectSession(ref); }
        catch (error) {
          if (ref.window_id !== 'backend' || error.message !== 'session_not_found_or_remote') throw error;
          // The ordinary directory hides archives. Ask App Server for the exact
          // thread and enforce the same workspace boundary before reading history.
          const { codexBackend } = await import('../app-server/state.mjs');
          if (!codexBackend.archivedThreads.has(binding.threadId)) throw error;
          const thread = await codexBackend.readNativeMetadata(binding.threadId).catch(() => null);
          if (thread?.id !== binding.threadId || !thread.cwd) throw error;
          const workspace = localFilePath(thread.cwd);
          const row = { app, workspace, host: '', threadId: binding.threadId, windowId: 'backend',
            archived: true, busy: false, waiting: '', statusKnown: true,
            transport: binding.transportId, routeReason: 'native_archived_thread' };
          if (binding.projectPath && !samePath(workspace, binding.projectPath)
              || !context.auth?.allowSession?.(row)) throw error;
          return row;
        }
      };
      const row = await selectSession(args);
      const history = await readDesktopSession(binding, args, { ...context, selectSession }, row);
      return row.archived ? { ...history, archived: true } : history;
    },
    validateTask({ model }) { return { model }; },
    planCreate(input, context) {
      return { input, binding: bind(context, { ...input, window_id: 'backend', thread_id: undefined, transportId: settings.createTransport }) };
    },
    async createSession({ input, binding }, context) {
      const native = await (await protocol()).createNativeTaskSession(context.device, input, context.auth, context.deps);
      const exact = bind(context, { ...input, ...native, transportId: binding.transportId });
      return result(exact, context, { outcome: 'submitted', proof: evidence('creation', exact) });
    },
    async verifyBinding(binding, { args }, context) {
      const { verifyExistingCodexSession } = await import('./environment.mjs');
      const row = await verifyExistingCodexSession(context.device, args, context.auth, context.deps);
      // The catalog path has already been verified against the requested
      // directory. Preserve that verified spelling in the receipt.
      const exact = bind(context, { ...row, project_path: args.project_path || row.workspace });
      return { binding: exact, proof: evidence('binding', exact) };
    },
    send,
    steer: (binding, input, context) => send(binding, { ...input, when: 'now' }, context),
    readProgress: observe,
    async readArchivedOccupancy(binding, task) {
      if (binding.windowId !== 'backend' || !binding.threadId || !task.native_turn_id) return null;
      const { codexBackend } = await import('../app-server/state.mjs');
      const metadata = await codexBackend.readNativeMetadata(binding.threadId, { timeout: 5000 }).catch(() => null);
      const archived = row => row?.id === binding.threadId && samePath(row.cwd, binding.projectPath)
        && /[\\/]archived_sessions[\\/]/.test(row.path || '');
      if (!archived(metadata)) return null;
      const thread = await codexBackend.readNativeThread(binding.threadId, AbortSignal.timeout(8000)).catch(() => null);
      if (!archived(thread)) return null;
      if (thread.status?.type === 'active' || thread.turns.some(turn => turn.status === 'inProgress')
          || [...codexBackend.requests.values()].some(request => request.params?.threadId === binding.threadId))
        return { exact: false, occupancy: 'active' };
      const terminal = new Map([['completed', 'COMPLETED'], ['failed', 'FAILED'], ['interrupted', 'CANCELLED']]);
      if (!thread.turns.every(turn => terminal.has(turn.status))) return null;
      const turn = thread.turns.find(turn => turn.id === task.native_turn_id);
      if (!turn) return { exact: false, occupancy: 'archived' };
      const user = turn.items.find(item => item.type === 'userMessage' && item.clientId === task.native_request_id);
      if (!user || task.native_message_id !== `${binding.threadId}:user-message:${user.clientId}`)
        return { exact: false, occupancy: 'archived' };
      const reply = codexTaskReply(turn, user);
      return { occupancy: 'archived', exact: true, state: terminal.get(turn.status),
        native_turn_id: turn.id, native_message_id: task.native_message_id,
        ...(reply && { output: codexTaskOutput(reply.text, turn.status === 'completed'), native_result_id: reply.id }) };
    },
    reconcile(binding, input, context) {
      return input.task ? observe(binding, input, context) : null;
    },
    async prepareCancel(binding, { task, options }, context) {
      const value = await (await protocol()).cancelNativeTask(context.device, task, { ...options, checkOnly: true }, context.deps);
      return { binding, supported: value.supported, native: value.binding, reason: value.reason };
    },
    async cancel(binding, { task, options }, context) {
      const value = await (await protocol()).cancelNativeTask(context.device, task, options, context.deps);
      const ids = { requestId: task.native_request_id, nativeMessageId: task.native_message_id, nativeTurnId: options.binding?.turnId };
      return result(binding, context, { ...ids, action: 'cancel', reason: value.reason,
        outcome: value.state === 'ACKNOWLEDGED' ? 'acknowledged' : value.supported === false ? 'rejected' : 'unknown',
        proof: evidence('cancel', binding, ids) });
    },
    verifyCancel: observe,
    prepareApproval: prepare,
    prepareQuestion: prepare,
    approve: (_binding, prepared, context) => decide('approve', prepared, context),
    answerQuestion: (_binding, prepared, context) => decide('answer', prepared, context),
    subscribeSignals: (context, notify) => codexSignals(app, context, notify),
    readSettings: (_binding, args, ctx) => control('read_setting', args, ctx),
    updateSettings: (_binding, args, ctx) => control('set_setting', args, ctx),
    readQueue: (_binding, args, ctx) => control('read_queue', args, ctx),
    queueAction: (_binding, args, ctx) => control('queue', args, ctx),
    manageSession: (_binding, args, ctx) => control(args.action, args, ctx),
  };
}
