import { evidence, assertDriverSendRequest, defineDriver, DRIVER_CONTRACT_VERSION } from '../contract.mjs';
import { acpError } from './acp-stdio-client.mjs';

export const rejectAcpOperation = () => { throw acpError('unsupported', 'native_operation_unsupported'); };

export function acpTurnIds(turn) {
  return { nativeRequestId: turn.requestId, ...(turn.accepted && {
    nativeMessageId: turn.requestId, nativeTurnId: turn.requestId,
  }) };
}

export function acpDriverEvents(runtime) {
  return { subscribe(notify) { runtime.on('change', notify); return () => runtime.off('change', notify); } };
}

export function createAcpDriver(runtime, { manageSession, create, readHistory, unaccepted }) {
  return defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: { probe: () => runtime.probe(), discover: project => runtime.list(project) },
    session: {
      listSessions: project => runtime.list(project),
      readSession: binding => runtime.exact(binding),
      readHistory: readHistory || (binding => runtime.history(binding)),
      async createSession(binding, options = {}) {
        const exact = await create(binding, options);
        await options.onCreated?.(exact);
        return { binding: exact, outcome: 'submitted', proof: evidence('creation', exact) };
      },
      manageSession,
    },
    submission: {
      async send(binding, input) {
        const { mode, native } = assertDriverSendRequest(input);
        if (mode !== 'start') rejectAcpOperation();
        const turn = await runtime.start(binding, native);
        const accepted = await runtime.accepted(turn), ids = acpTurnIds(turn);
        return { binding, ids, nativeResult: turn, ...(accepted
          ? { outcome: 'submitted', proof: evidence('submission', binding, ids) }
          : unaccepted(turn)) };
      },
    },
    control: {
      cancel(_binding, { turn }) { return runtime.cancel(turn); },
      async approve(_binding, { turn, requestId, decision }) {
        const request = runtime.answer(turn, requestId, decision);
        return { ...request, nativeProgressId: await runtime.approvalEvidence(request) };
      },
      answerQuestion: rejectAcpOperation,
    },
    settings: {
      async readSettings(binding, kind) {
        const setting = (await runtime.history(binding)).config[kind];
        if (!setting) throw acpError('unsupported', 'native_setting_not_available');
        return setting;
      },
      updateSettings: (binding, kind, value, authorize) => runtime.setSetting(binding, kind, value, authorize),
    },
    events: acpDriverEvents(runtime),
  });
}
