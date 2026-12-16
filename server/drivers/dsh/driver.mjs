import { defineDriver, DRIVER_CONTRACT_VERSION, assertDriverSendRequest, evidence } from '../contract.mjs';
import { acpDriverEvents } from '../shared/acp-driver.mjs';
import { DSH, DSH_TRANSPORT, dsh, dshDirectory, turnId, unsupported, rejectUnsupported } from './state.mjs';
import { fileMentions, prepareContent, uploadAttachment } from './content.mjs';

export const dshBinding = (deviceId, projectPath, threadId, origin) => ({
  bindingVersion: 1, app: DSH, transportId: DSH_TRANSPORT, deviceId,
  projectPath, threadId, nativeSessionId: threadId, ...(origin && { origin }),
});
export const turnIds = turn => ({
  nativeRequestId: turn.requestId, nativeMessageId: turn.requestId, nativeTurnId: turnId(turn),
});

function receipt(kind, binding, ids = {}, nativeResult) {
  return { outcome: 'submitted', binding, ids, proof: evidence(kind, binding, ids), nativeResult };
}

export function createDshDriver(runtime = dsh, queue) {
  return defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: {
      probe: () => runtime.probe(), requireRuntime: () => runtime.connect(), close: () => runtime.close(),
      async discover(report) {
        const state = await runtime.probe();
        report?.push({ app: DSH, windows: state.available ? 1 : 0, ...(state.reason && { error: state.reason }) });
        return state.available ? [{ id: DSH, app: DSH, name: 'DeepSeek Harness', title: 'DeepSeek Harness', kind: 'local' }] : [];
      },
    },
    session: {
      listSessions: project => runtime.list(project),
      readSession: binding => runtime.readSession(binding),
      readHistory: async binding => {
        const row = await runtime.load(binding);
        return { rows: row.rows, config: row.config };
      },
      async createSession(binding, { beforeCreate, onCreated } = {}) {
        const project = await dshDirectory(binding.projectPath);
        const native = await runtime.createSession(project, beforeCreate);
        const exact = { ...binding, threadId: native.sessionId, nativeSessionId: native.sessionId };
        await onCreated?.(exact);
        return receipt('creation', exact, {}, native);
      },
      async manageSession(binding, { action, authorize }) {
        if (action === 'actions') {
          await runtime.readSession(binding);
          const capabilities = runtime.client?.info?.agentCapabilities?.sessionCapabilities;
          const closeSupported = Boolean(capabilities?.close);
          const archiveSupported = Boolean(capabilities?.delete);
          return { actions: [...(closeSupported ? ['close'] : []), ...(archiveSupported ? ['archive'] : [])],
            closeSupported, archiveSupported };
        }
        if (action === 'close') return receipt('close', binding, {}, await runtime.closeSession(binding, authorize));
        if (action === 'archive') {
          const native = await runtime.archiveSession(binding, authorize);
          return { ...receipt('session', binding, {}, native), confirmed: true, archived: true, action: 'archive' };
        }
        throw unsupported();
      },
    },
    submission: {
      async send(binding, input) {
        const { mode, native } = assertDriverSendRequest(input);
        if (mode === 'queue' && queue)
          return receipt('queue', binding, { nativeRequestId: native.requestId }, await queue.enqueue(binding, native));
        if (mode !== 'start') throw unsupported();
        const turn = await runtime.start(binding, native);
        return { outcome: 'unknown', binding, ids: { nativeRequestId: turn.requestId },
          reason: 'native_receipt_pending', nativeResult: turn };
      },
      async readReceipt(turn) {
        return await runtime.accepted(turn) ? receipt('submission', turn.binding, turnIds(turn), turn)
          : { outcome: 'unknown', binding: turn.binding, ids: { nativeRequestId: turn.requestId },
            reason: turn.reason || 'dsh_native_receipt_timeout', nativeResult: turn };
      },
      readQueue: binding => queue?.list(binding) || [],
      queueCapabilities: queue?.capabilities,
      queueAction(binding, id, action, value) {
        if (!queue) throw unsupported();
        return queue.action(binding, id, action, value);
      },
    },
    control: {
      cancel(_binding, { turn }) { return runtime.cancel(turn); },
      approve(_binding, { turn, requestId, decision }) { return runtime.answer(turn, requestId, decision); },
      answerQuestion: rejectUnsupported,
    },
    settings: {
      readSettings: (binding, kind) => runtime.readSetting(binding, kind),
      updateSettings: (binding, kind, value, authorize) => runtime.updateSetting(binding, kind, value, authorize),
    },
    files: { fileMentions, prepareContent, uploadAttachment },
    events: acpDriverEvents(runtime),
  }, { fileMentions: true, attachments: true });
}
export { unsupported };
