import { defineDriver, DRIVER_CONTRACT_VERSION, assertDriverSendRequest, evidence } from '../contract.mjs';
import { AGY, AGY_TRANSPORT, agy, agyDirectory, turnId, unsupported, rejectUnsupported } from './state.mjs';
import { fileMentions, prepareContent, uploadAttachment } from './content.mjs';

export const agyBinding = (deviceId, projectPath, threadId, origin) => ({
  bindingVersion: 1, app: AGY, transportId: AGY_TRANSPORT, deviceId,
  projectPath, threadId, nativeSessionId: threadId, ...(origin && { origin }),
});
export const turnIds = turn => ({ nativeRequestId: turn.requestId, nativeMessageId: turn.requestId, nativeTurnId: turnId(turn) });

function receipt(kind, binding, ids = {}, nativeResult) {
  return { outcome: 'submitted', binding, ids, proof: evidence(kind, binding, ids), nativeResult };
}
export function createAgyDriver(runtime = agy, queue) {
  const listeners = listener => { runtime.on('change', listener); return () => runtime.off('change', listener); };
  return defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: {
      probe: () => runtime.probe(), requireRuntime: () => runtime.connect(), close: () => runtime.close(),
      async discover(report) {
        const state = await runtime.probe();
        report?.push({ app: AGY, windows: state.available ? 1 : 0, ...(state.reason && { error: state.reason }) });
        return state.available ? [{ id: AGY, app: AGY, name: 'Antigravity', title: 'Antigravity', kind: 'local' }] : [];
      },
    },
    session: {
      listSessions: project => runtime.list(project),
      readSession: binding => runtime.readSession(binding),
      readHistory: async binding => (await runtime.load(binding)).rows,
      loadWithTools: (binding, tools) => runtime.load(binding, tools),
      async createSession(binding, { beforeCreate, onCreated, tools } = {}) {
        const project = await agyDirectory(binding.projectPath);
        const native = await runtime.createSession(project, beforeCreate, tools);
        const exact = { ...binding, threadId: native.sessionId, nativeSessionId: native.sessionId };
        await onCreated?.(exact);
        return receipt('creation', exact, {}, native);
      },
      async manageSession(binding, { action, authorize }) {
        if (action === 'actions') {
          await runtime.readSession(binding);
          const closeSupported = Boolean(runtime.client?.info.agentCapabilities?.sessionCapabilities?.close);
          return { actions: closeSupported ? ['close'] : [], closeSupported, archiveSupported: false };
        }
        if (action !== 'close') throw unsupported();
        return receipt('close', binding, {}, await runtime.closeSession(binding, authorize));
      },
    },
    submission: {
      async send(binding, input) {
        const { mode, native } = assertDriverSendRequest(input);
        if (mode === 'queue' && queue) return receipt('queue', binding, { nativeRequestId: native.requestId }, await queue.enqueue(binding, native));
        if (mode !== 'start') throw unsupported();
        const turn = await runtime.start(binding, native);
        return { outcome: 'unknown', binding, ids: { nativeRequestId: turn.requestId },
          reason: 'native_receipt_pending', nativeResult: turn };
      },
      async readReceipt(turn) {
        return await runtime.accepted(turn) ? receipt('submission', turn.binding, turnIds(turn), turn)
          : { outcome: 'unknown', binding: turn.binding, ids: { nativeRequestId: turn.requestId },
            reason: turn.reason || 'agy_native_receipt_timeout', nativeResult: turn };
      },
      readQueue: binding => queue?.list(binding) || [],
      queueCapabilities: queue?.capabilities,
      queueAction(binding, id, action, value) { if (!queue) throw unsupported(); return queue.action(binding, id, action, value); },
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
    events: { subscribe: listeners },
  }, { fileMentions: true, attachments: true });
}
