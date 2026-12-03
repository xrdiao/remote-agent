import { agentDefinitions } from '../../agents/definitions.mjs';
import { assertDriverReceipt, assertDriverSendRequest, defineDriver, DRIVER_CONTRACT_VERSION,
  evidence, taskBinding, TaskAdapterError } from '../contract.mjs';
import { openCode } from './state.mjs';
import { openCodeAttachment } from './attachments.mjs';
import { manageOpenCodeSession } from './session-management.mjs';
import { abortOpenCodeTurn, postOpenCodeInput, replyOpenCodeRequest, sessionRoute } from './native-operations.mjs';
import { readOpenCodeSetting, updateOpenCodeSetting } from './task-settings.mjs';

export const openCodeBinding = (threadId, directory, device) => taskBinding(agentDefinitions.opencode, device,
  { threadId, windowId: directory, projectPath: directory });

const directoryOf = binding => binding.projectPath || binding.windowId;
const scoped = (binding, options) => ({ ...options, directory: directoryOf(binding) });

function receipt(kind, binding, outcome, { nativeRequestId, nativeMessageId, reason, nativeResult } = {}) {
  const ids = Object.fromEntries(Object.entries({ nativeRequestId, nativeMessageId }).filter(([, value]) => value != null && value !== ''));
  return assertDriverReceipt({ outcome, binding, ids, ...(outcome === 'submitted' && { proof: evidence(kind, binding, ids) }), reason, nativeResult });
}

export function createOpenCodeDriver(state = openCode) {
  async function reply(binding, kind, args, options) {
    const result = await replyOpenCodeRequest(state.client, { ...args, kind }, scoped(binding, options));
    return receipt(kind, binding, result === true ? 'submitted' : 'unknown', {
      nativeRequestId: args.id, nativeResult: result, reason: result === true ? undefined : 'native_approval_receipt_unconfirmed',
    });
  }

  return defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: {
      probe: signal => state.client.health(signal),
      discover: report => state.discover(report),
      connect: () => state.connect(),
      close: () => state.close(),
      isConnected: () => state.connected,
      readConfig: (directory, options) => state.client.request('/config', { ...options, directory }),
      readProject: (directory, options) => state.client.request('/project/current', { ...options, directory }),
    },
    session: {
      listSessions: () => [...state.sessions.values()],
      readSession: (binding, options) => state.client.request(sessionRoute(binding.threadId), scoped(binding, options)),
      readHistory(binding, { raw = false, before, signal, ...options } = {}) {
        return raw ? state.client.request(sessionRoute(binding.threadId) + '/message', scoped(binding, { signal, ...options }))
          : state.loadMessages(binding.threadId, before, signal);
      },
      async createSession(binding, { body = {}, onCreated, signal, ...options } = {}) {
        const nativeResult = await state.createSession(directoryOf(binding), body, onCreated, signal, options);
        if (!nativeResult?.id) return receipt('creation', binding, 'unknown', { nativeResult, reason: 'native_creation_identity_mismatch' });
        const exact = { ...binding, threadId: nativeResult.id, nativeSessionId: nativeResult.id };
        return receipt('creation', exact, 'submitted', { nativeResult });
      },
      manageSession: (binding, { action, name }, options) =>
        manageOpenCodeSession(state, binding.threadId, action, name, options?.signal),
      readStatus: (directory, options) => state.client.request('/session/status', { ...options, directory }),
    },
    submission: {
      async send(binding, args, options) {
        assertDriverSendRequest(args);
        if (args.mode !== 'start') throw new TaskAdapterError('unsupported', 'native_operation_unsupported');
        const nativeResult = await postOpenCodeInput(state.client, binding.threadId, args, scoped(binding, options));
        // An HTTP response is not a native user message or a terminal receipt.
        return receipt('submission', binding, 'unknown', {
          nativeRequestId: args.requestId, nativeMessageId: args.messageId, nativeResult, reason: 'native_receipt_pending',
        });
      },
    },
    control: {
      async cancel(binding, { nativeMessageId } = {}, { response = true, ...options } = {}) {
        const value = await abortOpenCodeTurn(state.client, binding.threadId, scoped(binding, { ...options, response }));
        const nativeResult = response ? value.status === 204 || await value.json() === true : value;
        return receipt('cancel', binding, nativeResult === true ? 'submitted' : 'unknown', {
          nativeMessageId, nativeResult, reason: nativeResult === true ? undefined : 'native_cancel_receipt_unconfirmed',
        });
      },
      approve: (binding, args, options) => reply(binding, 'permission', args, options),
      answerQuestion: (binding, args, options) => reply(binding, 'question', args, options),
      readRequests: (directory, kind, options) => state.client.request('/' + kind, { ...options, directory }),
    },
    settings: {
      readSettings: (binding, kind) => readOpenCodeSetting(state, binding, kind),
      updateSettings: (binding, kind, value) => updateOpenCodeSetting(state, binding, kind, value),
    },
    files: { uploadAttachment: openCodeAttachment },
    events: { subscribe: listener => state.subscribe(listener) },
  }, { attachments: true });
}

export const openCodeDriver = createOpenCodeDriver();
