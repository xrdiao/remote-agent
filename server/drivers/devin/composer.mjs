import { randomUUID } from 'node:crypto';
import { helpersCall } from '../../page/build.mjs';
import { normalizeReceiptText } from '../../../lib/shared-rules.mjs';
import { matchesDevinNativePrompt } from '../../integrations/ra-mcp/devin-receipt.mjs';

export const devinComposer = {
  async typeDraft(text, mentions) {
    if (mentions?.length) await this.typeWithMentions(text, mentions);
    else await this.typeText(text);
  },

  async submitPrompt(now, busy, when, queued, mentions, request, _files, text, target) {
    const id = target.thread || '', action = queued || now || when === 'queue' ? 'queue' : 'submitPrompt';
    if (!id && action === 'submitPrompt') return this.submitPromptKey('Enter', queued);
    const requestId = request?.requestId || randomUUID();
    const receipt = this.sendNativeReceipt;
    const notTriggered = (observation, cause) => {
      const reason = observation.failure_reason;
      return Object.assign(new Error('Devin 未触发原生发送（' + reason + '）', { cause }), {
        code: 'native_devin_submission_not_triggered', outcomeUnknown: false, nativeSubmitObservation: observation,
      });
    };
    let dispatched = false;
    try {
      const inQueue = await this.submitPromptKey(null, queued, () => {
        dispatched = true;
        return target.cdp.evaluate(helpersCall(
          `nativeSessionAction('devin', ${JSON.stringify(id)}, ${JSON.stringify(action)}, ${JSON.stringify({
            now: !!now, when, imageCount: target.imageCount, requestId, ...(action === 'submitPrompt' && !mentions?.length && { draftText: text }),
          })})`,
        ));
      }, { ...target, text }, {
        readEvidence: (cdp, target, timeout) => cdp.evaluate(helpersCall(
          `nativeSessionInfo('devin', ${JSON.stringify(target.thread)}, 'receipt', ${JSON.stringify(requestId)})`,
        ), { timeout }),
        observeSubmission: observation => {
          if (!observation) return;
          receipt.native_submit_observation = observation;
          if (observation.failure_reason && !observation.handler_called_at) throw notTriggered(observation);
        },
        canAcceptReceipt: () => !!receipt.native_submit_observation?.handler_called_at,
        allowRepeatedQueueText: !this.devinTaskSend,
        requireUniqueEvidence: !!this.devinTaskSend,
        matchesText: (native, expected) => matchesDevinNativePrompt(normalizeReceiptText(native), normalizeReceiptText(expected)),
        isNewUser: (item, before, dispatchedAt) => before.confirmedCount === undefined
          || /^acp\d+$/.test(item.i) && Number(item.i.slice(3)) >= before.confirmedCount
            && (!item.sentAt || item.sentAt >= dispatchedAt),
        observeDuringSubmit: (!when || when === 'idle') && action === 'submitPrompt',
      });
      if (receipt.messageId || receipt.queueId) Object.assign(receipt.native_submit_observation ||= {}, {
        accepted_at: Date.now(), ...(receipt.messageId && { native_message_id: receipt.messageId }),
        ...(receipt.queueId && { native_queue_id: receipt.queueId }),
      });
      return inQueue;
    } catch (error) {
      if (dispatched || error.cancelled) throw error;
      throw notTriggered({ failure_reason: 'receipt_baseline_unavailable' }, error);
    }
  },
};
