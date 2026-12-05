import { randomUUID } from 'node:crypto';
import { helpersCall } from '../../page/build.mjs';
import { normalizeReceiptText } from '../../../lib/shared-rules.mjs';
import { matchesDevinNativePrompt } from '../../integrations/ra-mcp/devin-receipt.mjs';
import { diagnosticEvent } from '../../agent/task-diagnostics.mjs';
import { timing } from '../../task-timing.mjs';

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
    const record = (phase, reason, observation) => diagnosticEvent(phase, {
      ...observation, reason, thread_id: id, native_request_id: requestId,
    });
    const notTriggered = (observation, cause) => {
      const reason = observation.failure_reason;
      record('receipt', 'native_devin_submission_not_triggered', observation);
      return Object.assign(new Error('Devin 未触发原生发送（' + reason + '）', { cause }), {
        code: 'native_devin_submission_not_triggered', outcomeUnknown: false, nativeSubmitObservation: observation,
      });
    };
    let dispatched = false, draftObserved = false, handlerObserved = false, rejected, queueBaseline;
    try {
      const inQueue = await this.submitPromptKey(null, queued, before => {
        dispatched = true;
        if (now && before.turnId != null && Number.isSafeInteger(before.confirmedCount) && !before.queued.length) {
          const anchor = before.human.at(-1)?.i;
          if (anchor) queueBaseline = { anchor, turnId: before.turnId, count: before.confirmedCount };
        }
        return target.cdp.evaluate(helpersCall(
          `nativeSessionAction('devin', ${JSON.stringify(id)}, ${JSON.stringify(action)}, ${JSON.stringify({
            now: !!now, when, imageCount: target.imageCount, requestId,
            ...(now && before.turnId != null && { expectedTurnId: before.turnId }),
            ...(!mentions?.length && { draftText: text }),
          })})`,
        ));
      }, { ...target, text }, {
        preHandlerWindow: action === 'submitPrompt'
          ? timing('devin_composer_ready') + timing('devin_send_control_ready') + timing('desktop_prompt_poll') : 0,
        readEvidence: (cdp, target, timeout) => cdp.evaluate(helpersCall(
          `nativeSessionInfo('devin', ${JSON.stringify(target.thread)}, 'receipt', ${JSON.stringify(requestId)})`,
        ), { timeout }),
        observeSubmission: observation => {
          if (!observation) return;
          receipt.native_submit_observation = observation;
          if (observation.draft_ready_at && !draftObserved) {
            draftObserved = true;
            record('submit', 'composer_draft_ready', observation);
          }
          if (observation.handler_called_at && !handlerObserved) {
            handlerObserved = true;
            record('submit', 'composer_handler_called', observation);
          }
          if (observation.failure_reason && observation.failure_reason !== rejected) {
            rejected = observation.failure_reason;
            record('receipt', observation.handler_called_at ? 'composer_handler_rejected' : 'composer_handler_not_called', observation);
          }
          if (observation.failure_reason && !observation.handler_called_at) throw notTriggered(observation);
        },
        canAcceptReceipt: () => !!receipt.native_submit_observation?.handler_called_at,
        allowRepeatedQueueText: !this.devinTaskSend,
        requireUniqueEvidence: !!this.devinTaskSend,
        matchesText: (native, expected) => matchesDevinNativePrompt(normalizeReceiptText(native), normalizeReceiptText(expected)),
        isNewUser: (item, before, dispatchedAt) => before.confirmedCount === undefined
          || /^acp\d+$/.test(item.i) && Number(item.i.slice(3)) >= before.confirmedCount
            && (!item.sentAt || item.sentAt >= dispatchedAt),
        observeDuringSubmit: now || (!when || when === 'idle') && action === 'submitPrompt',
      });
      if (receipt.messageId || receipt.queueId) {
        Object.assign(receipt.native_submit_observation ||= {}, {
          accepted_at: Date.now(), ...(receipt.messageId && { native_message_id: receipt.messageId }),
          ...(receipt.queueId && { native_queue_id: receipt.queueId }),
        });
        if (receipt.queueId && queueBaseline && receipt.native_submit_observation.handler === 'onEnqueue')
          receipt.queueBaseline = { ...queueBaseline, sentAt: receipt.native_submit_observation.handler_called_at };
        if (now && receipt.messageId) {
          const { previousTurnId, turnId } = receipt;
          const disposition = previousTurnId == null || turnId == null ? 'turn_unconfirmed'
            : previousTurnId === turnId ? 'same_turn' : 'next_turn';
          Object.assign(receipt.native_submit_observation, { disposition, expected_turn_id: previousTurnId, observed_turn_id: turnId });
          receipt.message = disposition === 'same_turn' ? 'Devin 已确认同轮追加'
            : disposition === 'next_turn' ? 'Devin 已接收，并开启了下一轮' : 'Devin 已接收，所属轮次待核对';
        }
        record('receipt', 'readback_matched', receipt.native_submit_observation);
      }
      return inQueue;
    } catch (error) {
      if (dispatched || error.cancelled) throw error;
      throw notTriggered({ failure_reason: 'receipt_baseline_unavailable' }, error);
    }
  },
};
