import { defineDriver, DRIVER_CONTRACT_VERSION, evidence, assertDriverSendRequest } from '../../contract.mjs';
import { acpError } from './client.mjs';
import { devinAcp } from './state.mjs';

export const unsupportedAcp = () => { throw acpError('unsupported', 'native_operation_unsupported'); };
export const turnIds = turn => ({
  nativeRequestId: turn.requestId, ...(turn.accepted && { nativeMessageId: turn.requestId, nativeTurnId: turn.requestId }),
});

export function createDevinAcpDriver(runtime = devinAcp) {
  return defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: { probe: () => runtime.probe(), discover: project => runtime.list(project) },
    session: {
      listSessions: project => runtime.list(project),
      readSession: binding => runtime.exact(binding),
      readHistory: binding => runtime.history(binding),
      async createSession(binding, { beforeCreate, onCreated } = {}) {
        const exact = await runtime.create(binding, beforeCreate);
        await onCreated?.(exact);
        return { binding: exact, outcome: 'submitted', proof: evidence('creation', exact) };
      },
      async manageSession(binding, { action, title, authorize }) {
        if (action === 'actions') {
          const row = await runtime.exact(binding);
          if (row.busy || row.waiting || runtime.active.has(binding.threadId) || runtime.locks.has(binding.threadId)) return { actions: [] };
          if (runtime.releasePending.has(binding.threadId)) return { actions: ['close'] };
          if (row.held || row.archived) return { actions: [] };
          return { actions: ['rename', ...(runtime.supportsArchive(runtime.client) ? ['archive'] : []), 'close'] };
        }
        if (!['rename', 'archive', 'close'].includes(action)) return unsupportedAcp();
        return runtime.changeSession(binding, action, title, authorize);
      },
    },
    submission: {
      async send(binding, input) {
        const { mode, native } = assertDriverSendRequest(input);
        if (mode !== 'start') unsupportedAcp();
        const turn = await runtime.start(binding, native);
        const accepted = await runtime.accepted(turn), ids = turnIds(turn);
        return { binding, ids, outcome: accepted ? 'submitted' : 'unknown', nativeResult: turn,
          ...(accepted ? { proof: evidence('submission', binding, ids) } : { reason: turn.reason || 'native_submit_unconfirmed' }) };
      },
    },
    control: {
      cancel(_binding, { turn }) { return runtime.cancel(turn); },
      async approve(_binding, { turn, requestId, decision }) {
        const request = runtime.answer(turn, requestId, decision);
        return { ...request, nativeProgressId: await runtime.approvalEvidence(request) };
      },
      answerQuestion: unsupportedAcp,
    },
    settings: {
      async readSettings(binding, kind) {
        const setting = (await runtime.history(binding)).config[kind];
        if (!setting) throw acpError('unsupported', 'native_setting_not_available');
        return setting;
      },
      updateSettings: (binding, kind, value, authorize) => runtime.setSetting(binding, kind, value, authorize),
    },
    events: {
      subscribe(notify) { runtime.on('change', notify); return () => runtime.off('change', notify); },
    },
  });
}

export const devinAcpDriver = createDevinAcpDriver();
