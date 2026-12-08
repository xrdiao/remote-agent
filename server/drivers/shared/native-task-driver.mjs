import { assertDriverReceipt, assertDriverSendRequest, defineDriver, DRIVER_CONTRACT_VERSION, evidence } from '../contract.mjs';

const publicModes = { idle: 'start', now: 'steer', queue: 'queue' };
const nativeModes = { start: 'idle', steer: 'now', queue: 'queue' };

function receipt(kind, binding, result) {
  const outcome = result.outcome === 'unknown' ? 'unknown'
    : ['not_submitted', 'rejected'].includes(result.outcome) ? 'not_submitted' : 'submitted';
  const ids = Object.fromEntries(['nativeRequestId', 'nativeMessageId', 'nativeTurnId', 'nativeQueueId']
    .filter(key => result[key] != null && result[key] !== '').map(key => [key, String(result[key])]));
  const exact = result.binding || binding;
  return assertDriverReceipt({ binding: exact, outcome, ids, nativeResult: result,
    reason: result.reason || (outcome === 'unknown' ? 'native_receipt_unconfirmed'
      : outcome === 'not_submitted' ? 'native_operation_rejected' : undefined),
    ...(outcome === 'submitted' && { proof: evidence(kind, exact, ids) }),
  });
}

export function createNativeTaskDriver(definition, task, discover) {
  const driver = defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: { probe: task.probeRuntime, discover },
    session: {
      listSessions: task.listSessions,
      readSession: task.readSession,
      readHistory: task.readSession,
      async createSession(input, context) {
        const plan = await task.planCreate(input, context);
        return receipt('creation', plan.binding, await task.createSession(plan, context));
      },
      async manageSession(binding, input, context) {
        const result = await task.manageSession(binding, input, context);
        return input.action === 'session_actions' ? result : receipt('session', binding, result);
      },
    },
    submission: {
      async send(binding, input, context) {
        const { mode, ...args } = assertDriverSendRequest(input);
        const send = mode === 'steer' ? task.steer : task.send;
        return receipt('submission', binding, await send(binding, { ...args, when: nativeModes[mode] }, context));
      },
      readQueue: task.readQueue,
      queueAction: task.queueAction,
    },
    control: {
      async cancel(binding, request, context) {
        return receipt('cancel', binding, await task.cancel(binding, request, context));
      },
      async approve(binding, prepared, context) {
        return receipt('permission', binding, await task.approve(binding, prepared, context));
      },
      async answerQuestion(binding, prepared, context) {
        return receipt('question', binding, await task.answerQuestion(binding, prepared, context));
      },
    },
    settings: { readSettings: task.readSettings, updateSettings: task.updateSettings },
    events: { subscribe: task.subscribeSignals },
    ledger: task.ledger,
  }, definition.task.capabilities);

  async function send(binding, args, context) {
    const value = await driver.submission.send(binding, { ...args, mode: publicModes[args.when || 'idle'] }, context);
    return value.nativeResult;
  }
  return { driver, task: { ...task, send, steer: (binding, args, context) => send(binding, { ...args, when: 'now' }, context) } };
}
