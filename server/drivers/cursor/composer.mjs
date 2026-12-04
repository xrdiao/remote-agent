import { ConversationRef } from '../../session/binding.mjs';
import { readNativeContext } from '../shared/desktop-task-context.mjs';
import { readCursorSteerTarget } from './task-native.mjs';
import { finishCursorSteer } from './steer.mjs';
import { helpersCall } from '../../page/build.mjs';
import { randomUUID } from 'node:crypto';

export const cursorComposer = {
  async typeDraft(text, mentions) {
    await this.typeText(text);
  },

  async submitPrompt(now, busy, when, queued, mentions, _receipt, files, text, target) {
    const { cdp, thread } = target;
    const task = this.cursorTaskSend;
    const requestId = task?.requestId || _receipt?.requestId || randomUUID();
    const settings = task?.settings;
    const view = ConversationRef.capture(this);
    const checkBinding = async () => {
      view.assertCurrent(this);
      await this.assertSelectedThread();
      view.assertCurrent(this);
    };
    let steerTarget, row;
    if (!task && when === 'now' && busy) {
      await checkBinding();
      const context = await readNativeContext(cdp, 'cursor', thread);
      row = { app: 'cursor', windowId: view.windowId, threadId: thread, workspace: context?.cwd };
      steerTarget = await readCursorSteerTarget(cdp, row);
      if (!steerTarget?.turnId)
        throw Object.assign(Error('当前轮次无法确认，消息未提交'), { outcomeUnknown: false });
    }
    let imageCount = 0;
    if (!text.trim()) {
      await checkBinding();
      imageCount = await cdp.evaluate(helpersCall('attachmentRows(true).then(rows => rows.length)'));
      await checkBinding();
      if (!imageCount) throw Object.assign(Error('消息为空，未发送'), { outcomeUnknown: false });
    }
    const steerGenerationId = steerTarget?.generationId || task?.steerGenerationId;
    const mode = steerTarget ? 'queue' : !task && when === 'now' ? 'idle' : when || '';
    const payload = { text, requestId, when: mode, requireActive: true, steerGenerationId, settings };
    const queuedResult = await this.submitPromptKey('', queued, async () => {
      const result = await cdp.evaluate(helpersCall(
        `nativeSessionAction('cursor', ${JSON.stringify(thread)}, 'send', ${JSON.stringify(payload)})`,
      ));
      if (result?.dispatchRejected) throw Object.assign(Error(result.dispatchRejected), { outcomeUnknown: false });
      return result;
    }, { cdp, text, thread, imageCount }, {
      requireUniqueEvidence: !!task || !!steerTarget || imageCount > 0,
      ...(imageCount > 0 && { readEvidence: async (source, binding, timeout) => {
        const facts = await source.evaluate(helpersCall(
          `nativeSessionInfo('cursor', ${JSON.stringify(binding.thread)}, 'imageReceipt')`,
        ), { timeout });
        if (!facts) throw new Error('Cursor 原生图片回执尚未就绪');
        return facts;
      } }),
    });
    if (!steerTarget) return queuedResult;
    const sent = this.sendNativeReceipt;
    const { outcome, facts } = await finishCursorSteer({ cdp, row, steerTarget, requestId, text, sent,
      checkBinding, authorize: checkBinding,
    });
    if (outcome === 'submitted') {
      delete sent.queueId;
      Object.assign(sent, { messageId: facts.nativeMessageId, pending: false });
      return false;
    }
    sent.pending = true;
    sent.message = 'Cursor 原生追加待确认，请核对原轮次和队列';
    return facts.queued === true;
  },
};
