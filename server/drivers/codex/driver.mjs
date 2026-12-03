import { agentDefinitions } from '../../agents/definitions.mjs';
import { CODEX_CDP_URL } from '../../config.mjs';
import { assertDriverReceipt, assertDriverSendRequest, defineDriver, DRIVER_CONTRACT_VERSION, evidence } from '../contract.mjs';
import { codexWindows } from './window/discovery.mjs';
import { createCodexTaskAdapter } from './task/adapter.mjs';

const definition = agentDefinitions.codex;
const sendModes = { start: 'idle', steer: 'now', queue: 'queue' };

export function createCodexDriver(task = createCodexTaskAdapter(definition)) {
  return defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: {
      probe: task.probeRuntime,
      discover: reportErrors => codexWindows(CODEX_CDP_URL, reportErrors),
    },
    session: {
      listSessions: task.listSessions,
      readSession: task.readSession,
      readHistory: task.readSession,
      createSession: task.createSession,
      manageSession: task.manageSession,
    },
    submission: {
      async send(binding, input, context) {
        const { mode, ...args } = assertDriverSendRequest(input);
        const result = await task.send(binding, { ...args, when: sendModes[mode] }, context);
        const ids = Object.fromEntries(['nativeRequestId', 'nativeMessageId', 'nativeTurnId', 'nativeQueueId']
          .filter(key => result[key]).map(key => [key, result[key]]));
        return assertDriverReceipt({ outcome: result.outcome, binding: result.binding, ids,
          reason: result.outcome === 'unknown' ? result.reason || 'native_receipt_unconfirmed' : result.reason,
          nativeResult: result, ...(result.outcome === 'submitted' && { proof: evidence('submission', result.binding, ids) }) });
      },
      readQueue: task.readQueue,
      queueAction: task.queueAction,
    },
    control: {
      cancel: task.cancel,
      approve: task.approve,
      answerQuestion: task.answerQuestion,
    },
    settings: { readSettings: task.readSettings, updateSettings: task.updateSettings },
    events: { subscribe: task.subscribeSignals },
    ledger: task.ledger,
  }, definition.task.capabilities);
}
