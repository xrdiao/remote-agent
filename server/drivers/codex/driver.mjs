import { agentDefinitions } from '../../agents/definitions.mjs';
import { assertDriverReceipt, assertDriverSendRequest, defineDriver, DRIVER_CONTRACT_VERSION, evidence } from '../contract.mjs';
import { CODEX_BACKEND, codexBackend } from './app-server/state.mjs';
import { createCodexTaskAdapter } from './task/adapter.mjs';

const definition = agentDefinitions.codex;
const sendModes = { start: 'idle', steer: 'now', queue: 'queue' };

function mutationReceipt(kind, binding, result) {
  const outcome = result.outcome === 'unknown' ? 'unknown'
    : ['not_submitted', 'rejected'].includes(result.outcome) ? 'not_submitted' : 'submitted';
  const ids = Object.fromEntries(['nativeRequestId', 'nativeMessageId', 'nativeTurnId', 'nativeQueueId']
    .filter(key => result[key] != null && result[key] !== '').map(key => [key, String(result[key])]));
  const exact = result.binding || binding;
  return assertDriverReceipt({ outcome, binding: exact, ids, nativeResult: result,
    reason: result.reason || (outcome === 'unknown' ? 'native_receipt_unconfirmed'
      : outcome === 'not_submitted' ? 'native_operation_rejected' : undefined),
    ...(outcome === 'submitted' && { proof: evidence(kind, exact, ids) }),
  });
}

export function createCodexDriver(task = createCodexTaskAdapter(definition)) {
  return defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: {
      probe: task.probeRuntime,
      async discover(report) {
        try {
          await codexBackend.refreshDirectory();
          report?.push({ app: 'codex', windows: 1 });
          return [{ id: 'codex', app: 'codex', windowId: CODEX_BACKEND, kind: 'local', title: 'Codex' }];
        } catch (error) {
          report?.push({ app: 'codex', windows: 0, error: error.message });
          return [];
        }
      },
    },
    session: {
      listSessions: task.listSessions,
      readSession: task.readSession,
      readHistory: task.readSession,
      async createSession(binding, input, context) {
        return mutationReceipt('creation', binding, await task.createSession({ binding, input }, context));
      },
      async manageSession(binding, args, context) {
        const result = await task.manageSession(binding, args, context);
        return args.action === 'session_actions' ? result : mutationReceipt('session', binding, result);
      },
    },
    submission: {
      async send(binding, input, context) {
        const { mode, ...args } = assertDriverSendRequest(input);
        const result = await task.send(binding, { ...args, when: sendModes[mode] }, context);
        return mutationReceipt('submission', binding, result);
      },
      readQueue: task.readQueue,
      async queueAction(binding, args, context) {
        const result = await task.queueAction(binding, args, context);
        return args.queue_action === 'read' ? result : mutationReceipt('queue', binding, result);
      },
    },
    control: {
      async cancel(binding, request, context) {
        return mutationReceipt('cancel', binding, await task.cancel(binding, request, context));
      },
      async approve(binding, prepared, context) {
        return mutationReceipt('permission', binding, await task.approve(binding, prepared, context));
      },
      async answerQuestion(binding, prepared, context) {
        return mutationReceipt('question', binding, await task.answerQuestion(binding, prepared, context));
      },
    },
    settings: {
      readSettings: task.readSettings,
      async updateSettings(binding, args, context) {
        return mutationReceipt('settings', binding, await task.updateSettings(binding, args, context));
      },
    },
    events: { subscribe: task.subscribeSignals },
    ledger: task.ledger,
  }, definition.task.capabilities);
}
