import { assertDriverReceipt, assertDriverSendRequest, defineDriver, DRIVER_CONTRACT_VERSION, evidence, TaskAdapterError } from '../contract.mjs';
import { claudeCode } from './state.mjs';
import { manageNativeClaudeSession } from './session-management.mjs';
import { claudeFileMentions } from './file-mentions.mjs';
import { claudeMcpContent, claudeUploadBlock } from './content.mjs';
import { claudeSetting, changeClaudeSetting } from './session-settings.mjs';
import { claudeQueueAction, claudeQueueRows, enqueueClaude } from './queue.mjs';
import { UUID } from './protocol.mjs';

const name = 'Claude Code';

function receipt(kind, ref, outcome, { ids = {}, reason, nativeResult } = {}) {
  const binding = { ...ref, bindingVersion: 1 };
  const exactIds = Object.fromEntries(Object.entries(ids).filter(([, value]) => typeof value === 'string' && value));
  return assertDriverReceipt({ outcome, binding, ids: exactIds, reason, nativeResult,
    ...(outcome === 'submitted' && { proof: evidence(kind, binding, exactIds) }) });
}

export function createClaudeDriver(state = claudeCode) {
  async function decide(binding, kind, { turn, prepared, requestId, decision, answers, timeout = 4500 }) {
    const response = prepared || state.prepareRequest(turn, requestId, kind, decision, answers);
    state.answer(turn, response);
    const nativeResult = await state.decisionReceipt(response, timeout);
    return receipt(kind, binding, nativeResult ? 'submitted' : 'unknown', {
      ids: { nativeRequestId: response.request.snapshot.id, nativeMessageId: turn.messageId, nativeTurnId: turn.messageId },
      reason: nativeResult ? undefined : 'claude_native_decision_unconfirmed', nativeResult,
    });
  }

  return defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: {
      probe: () => state.available(),
      async discover(report) {
        const result = await state.available();
        const reason = result.reason || (result.executable?.protected && result.executable.reason);
        const available = result.sdk && !reason;
        report?.push({ app: 'claude', windows: available ? 1 : 0, ...(reason && { error: reason }) });
        return available ? [{ id: 'claude', app: 'claude', name, title: name, kind: 'local' }] : [];
      },
      close: () => state.close(),
    },
    session: {
      listSessions: directory => state.list(directory),
      readSession: (binding, options) => state.info(binding, options),
      readHistory: (binding, options) => state.history(binding, options),
      async createSession(binding, { beforeCreate, onCreated } = {}) {
        if (!UUID.test(binding.threadId || '') || await state.info(binding, { newSession: true }))
          throw new TaskAdapterError('binding_mismatch', 'native_creation_identity_mismatch');
        await beforeCreate?.();
        await onCreated?.();
        // Claude materializes the reserved UUID when the SDK consumes the first prompt.
        return receipt('creation', binding, 'submitted', { nativeResult: { persisted: false } });
      },
      async manageSession(binding, input) {
        const nativeResult = await manageNativeClaudeSession(state, binding, input);
        if (input.action === 'actions') return nativeResult;
        const exact = input.action === 'fork' ? { ...binding, threadId: nativeResult.thread_id, nativeSessionId: nativeResult.thread_id } : binding;
        return receipt(input.action, exact, 'submitted', { nativeResult });
      },
    },
    submission: {
      async send(binding, input) {
        assertDriverSendRequest(input);
        const { mode, native } = input;
        if (mode === 'queue') {
          const row = enqueueClaude(binding, native.id, native.text, native.client);
          const submitted = row.state === 'ACKNOWLEDGED';
          return receipt('queue', binding, submitted ? 'submitted' : 'unknown', {
            ids: { nativeRequestId: native.id, nativeMessageId: row.native_message_id },
            reason: submitted ? undefined : 'native_receipt_pending', nativeResult: row,
          });
        }
        if (mode === 'steer') {
          state.appendNext(binding, native);
          return receipt('submission', binding, 'unknown', {
            ids: { nativeRequestId: native.id }, reason: 'native_receipt_pending',
          });
        }
        const turn = await state.start(binding, native);
        return receipt('submission', binding, 'unknown', {
          ids: { nativeRequestId: native.requestId, nativeMessageId: native.messageId },
          reason: 'native_receipt_pending', nativeResult: turn,
        });
      },
      async readReceipt(turn, timeout) {
        const accepted = await state.accepted(turn, timeout).catch(() => false);
        return receipt('submission', turn.binding, accepted ? 'submitted' : 'unknown', {
          ids: { nativeRequestId: turn.requestId, nativeMessageId: turn.messageId, nativeTurnId: accepted ? turn.messageId : undefined },
          reason: accepted ? undefined : 'native_receipt_pending',
        });
      },
      readQueue: claudeQueueRows,
      queueAction: claudeQueueAction,
    },
    control: {
      async cancel(binding, { turn }) {
        const nativeResult = await state.interrupt(turn);
        return receipt('cancel', binding, nativeResult ? 'submitted' : 'unknown', {
          ids: { nativeMessageId: turn.messageId, nativeTurnId: turn.messageId },
          reason: nativeResult ? undefined : 'native_cancel_receipt_unconfirmed', nativeResult,
        });
      },
      approve: (binding, args) => decide(binding, 'permission', args),
      answerQuestion: (binding, args) => decide(binding, 'question', args),
    },
    settings: {
      readSettings: (binding, kind) => claudeSetting(state, binding, kind),
      async updateSettings(binding, kind, value, authorize, options) {
        const nativeResult = await changeClaudeSetting(state, binding, kind, value, authorize, options);
        return receipt('settings', binding, 'submitted', { nativeResult });
      },
    },
    files: {
      fileMentions: claudeFileMentions,
      uploadAttachment: claudeUploadBlock,
      prepareContent: claudeMcpContent,
    },
    goal: {
      async verifyCommand(binding, prompt, hasAttachments) {
        if (!binding.threadId || hasAttachments || !/^\/goal(?:\s|$)/.test(prompt.trim()))
          throw Error('请在已绑定的 Claude 会话操作 Goal');
        const { commands } = await state.metadata(binding.projectPath);
        if (!commands.some(row => row.name === 'goal')) throw Error('当前 Claude Code 未提供 /goal');
      },
    },
    events: { subscribe: listener => state.subscribe(listener), watchView: listener => state.watchView(listener) },
  }, { fileMentions: true, attachments: true });
}

export const claudeDriver = createClaudeDriver();
