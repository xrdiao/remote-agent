import { evidence, assertDriverSendRequest, defineDriver, DRIVER_CONTRACT_VERSION } from '../../contract.mjs';
import { acpError } from '../../shared/acp-stdio-client.mjs';
import { grokAcp } from './state.mjs';

export const unsupportedGrok = () => { throw acpError('unsupported', 'native_operation_unsupported'); };
export const grokTurnIds = turn => ({
  nativeRequestId: turn.requestId, ...(turn.accepted && { nativeMessageId: turn.requestId, nativeTurnId: turn.requestId }),
});

export function createGrokDriver(runtime = grokAcp) {
  return defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: { probe: () => runtime.probe(), discover: project => runtime.list(project) },
    session: {
      listSessions: project => runtime.list(project),
      readSession: binding => runtime.exact(binding),
      readHistory: (binding, options) => runtime.history(binding, options),
      async createSession(binding, { beforeCreate, onCreated, mcpServers } = {}) {
        const exact = await runtime.create(binding, beforeCreate, mcpServers);
        await onCreated?.(exact);
        return { binding: exact, outcome: 'submitted', proof: evidence('creation', exact) };
      },
      async manageSession(binding, { action, authorize }) {
        if (action === 'close') return runtime.closeSession(binding, authorize);
        if (action !== 'actions') unsupportedGrok();
        await runtime.exact(binding);
        return { actions: ['close'], closeSupported: true, archiveSupported: false };
      },
    },
    submission: {
      async send(binding, input) {
        const { mode, native } = assertDriverSendRequest(input);
        if (mode !== 'start') unsupportedGrok();
        const turn = await runtime.start(binding, native);
        return await runtime.accepted(turn)
          ? { outcome: 'submitted', binding, ids: grokTurnIds(turn), nativeResult: turn,
            proof: evidence('submission', binding, grokTurnIds(turn)) }
          : { outcome: turn.state === 'failed' ? 'not_submitted' : 'unknown', binding, ids: grokTurnIds(turn), nativeResult: turn,
            reason: turn.reason || 'grok_acp_receipt_timeout' };
      },
    },
    control: {
      cancel(_binding, { turn }) { return runtime.cancel(turn); },
      async approve(_binding, { turn, requestId, decision }) {
        const request = runtime.answer(turn, requestId, decision);
        return { ...request, nativeProgressId: await runtime.approvalEvidence(request) };
      },
      answerQuestion: unsupportedGrok,
    },
    settings: {
      async readSettings(binding, kind) {
        const setting = (await runtime.history(binding)).config[kind];
        if (!setting) throw acpError('unsupported', 'native_setting_not_available');
        return setting;
      },
      updateSettings: (binding, kind, value, authorize) => runtime.setSetting(binding, kind, value, authorize),
    },
    events: { subscribe(notify) { runtime.on('change', notify); return () => runtime.off('change', notify); } },
  });
}

export const grokDriver = createGrokDriver();
