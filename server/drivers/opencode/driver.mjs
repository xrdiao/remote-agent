import { agentDefinitions } from '../../agents/definitions.mjs';
import { assertDriverReceipt, assertDriverSendRequest, defineDriver, DRIVER_CONTRACT_VERSION,
  evidence, taskBinding, TaskAdapterError } from '../contract.mjs';
import { openCode } from './state.mjs';
import { openCodeSessionMissing } from './client.mjs';
import { openCodeAttachment } from './attachments.mjs';
import { manageOpenCodeSession } from './session-management.mjs';
import { abortOpenCodeTurn, postOpenCodeInput, replyOpenCodeRequest, sessionRoute } from './native-operations.mjs';
import { readOpenCodeSetting, updateOpenCodeSetting } from './task-settings.mjs';

export const openCodeBinding = (threadId, directory, device) => taskBinding(agentDefinitions.opencode, device,
  { threadId, windowId: directory, projectPath: directory });

function directoryOf(binding) {
  const directory = binding?.projectPath || binding?.windowId;
  if (binding?.bindingVersion !== 1 || binding.app !== 'opencode' || binding.transportId !== 'opencode:api'
      || typeof directory !== 'string' || !directory)
    throw new TaskAdapterError('binding_mismatch', 'native_project_context_mismatch');
  return directory;
}
function scoped(binding, options) {
  if (typeof binding?.threadId !== 'string' || !binding.threadId)
    throw new TaskAdapterError('binding_mismatch', 'native_session_missing');
  return { ...options, directory: directoryOf(binding) };
}

function receipt(kind, binding, outcome, { nativeRequestId, nativeMessageId, reason, nativeResult } = {}) {
  const ids = Object.fromEntries(Object.entries({ nativeRequestId, nativeMessageId }).filter(([, value]) => value != null && value !== ''));
  return assertDriverReceipt({ outcome, binding, ids, ...(outcome === 'submitted' && { proof: evidence(kind, binding, ids) }), reason, nativeResult });
}

export function createOpenCodeDriver(state = openCode) {
  async function reply(binding, kind, args, { consume = false, ...options } = {}) {
    const result = await replyOpenCodeRequest(state.client, { ...args, kind }, scoped(binding, options));
    if (consume && result === true) {
      (kind === 'question' ? state.questions : state.permissions).delete(args.id);
      if (kind === 'permission') state.approvalErrors.delete(args.id);
      state.changed(binding.threadId);
    }
    return receipt(kind, binding, result === true ? 'submitted' : 'unknown', {
      nativeRequestId: args.id, nativeResult: result, reason: result === true ? undefined : 'native_approval_receipt_unconfirmed',
    });
  }

  return defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: {
      probe: async signal => (await state.client.request('/global/health', { signal })).healthy === true,
      discover: report => state.discover(report),
      connect: () => state.connect(),
      close: () => state.close(),
      isConnected: () => state.connected,
      readConfig: (directory, options) => state.client.request('/config', { ...options, directory }),
      readProject: (directory, options) => state.client.request('/project/current', { ...options, directory }),
      listCommands: (directory, options) => state.client.request('/command', { ...options, directory }),
      listProviders: (directory, options) => state.client.request('/config/providers', { ...options, directory }),
    },
    session: {
      listSessions: () => [...state.sessions.values()],
      readSession: (binding, options) => state.client.request(sessionRoute(binding.threadId), scoped(binding, options)),
      cachedSession: id => state.sessions.get(id),
      overview: id => state.overview(id),
      async isMissing(binding, options) {
        try { await this.readSession(binding, options); }
        catch (error) { return openCodeSessionMissing(error); }
        return false;
      },
      async preview(threadId) {
        await state.connect();
        await Promise.all([state.loadMessages(threadId), state.loadTasks(threadId)]);
        const rows = state.messageRows(threadId);
        const turn = rows.findLastIndex(row => row.info.role === 'user' && [...row.parts.values()]
          .some(part => part.type === 'text' && !part.synthetic && part.text?.trim()));
        return {
          chat: state.chat(threadId, { rows: rows.slice(Math.max(0, turn)), tools: new Set() }),
          run: state.overviewRun(threadId, rows), statusKnown: state.connected,
        };
      },
      async recentChat(threadId, limit, signal) {
        await state.loadMessages(threadId, undefined, signal);
        return state.chat(threadId, { rows: state.messageRows(threadId).slice(-limit), tools: new Set(), children: false });
      },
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
      async manageSession(binding, { action, name }, options) {
        const { unprojected, ...readOptions } = options || {};
        const value = await manageOpenCodeSession(state, binding.threadId, action, name,
          { ...readOptions, unprojectedDirectory: unprojected ? directoryOf(binding) : undefined });
        if (action === 'actions') return value;
        const confirmed = !unprojected || value === true;
        return receipt(action, binding, confirmed ? 'submitted' : 'unknown', {
          nativeResult: value, reason: confirmed ? undefined : 'native_management_receipt_unconfirmed',
        });
      },
      readStatus: (directory, options) => state.client.request('/session/status', { ...options, directory }),
      readChanges: (binding, options) => state.client.request(sessionRoute(binding.threadId) + '/diff', scoped(binding, options)),
    },
    submission: {
      async send(binding, args, options) {
        assertDriverSendRequest(args);
        if (args.mode !== 'start') throw new TaskAdapterError('unsupported', 'native_operation_unsupported');
        const method = args.method || 'prompt_async';
        if (!['prompt_async', 'command', 'summarize'].includes(method))
          throw new TaskAdapterError('unsupported', 'native_operation_unsupported');
        const nativeResult = await postOpenCodeInput(state.client, binding.threadId, { ...args, method }, scoped(binding, options));
        const user = method !== 'summarize' && state.messages.get(binding.threadId)?.get(args.messageId)?.info;
        const accepted = user?.role === 'user' && user.id === args.messageId && user.sessionID === binding.threadId && !user.synthetic;
        return receipt('submission', binding, accepted ? 'submitted' : 'unknown', {
          nativeRequestId: args.requestId, nativeMessageId: args.messageId, nativeResult,
          reason: accepted ? undefined : 'native_receipt_pending',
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
      readSettings: (binding, kind, options) => readOpenCodeSetting(state, binding, kind, options),
      async updateSettings(binding, kind, value, options) {
        const nativeResult = updateOpenCodeSetting(state, { ...binding, workspace: directoryOf(binding) }, kind, value, options);
        return receipt('settings', binding, 'submitted', { nativeResult });
      },
      confirmedSelection: id => state.confirmedSelection(id),
      isAutomatic: id => state.automaticSessions.has(id),
      setPermissionRules: (binding, permission, options) =>
        state.client.request(sessionRoute(binding.threadId), scoped(binding, { ...options, method: 'PATCH', body: { permission } })),
    },
    files: { uploadAttachment: openCodeAttachment },
    events: { subscribe: listener => state.subscribe(listener) },
  }, { attachments: true });
}

export const openCodeDriver = createOpenCodeDriver();
