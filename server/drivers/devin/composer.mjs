import { helpersCall } from '../../page/build.mjs';
import { normalizeReceiptText } from '../../../lib/shared-rules.mjs';
import { matchesDevinNativePrompt } from '../../integrations/ra-mcp/devin-receipt.mjs';

export const devinComposer = {
  async typeDraft(text, mentions) {
    if (mentions?.length) await this.typeWithMentions(text, mentions);
    else await this.typeText(text);
  },

  async submitPrompt(now, busy, when, queued, _mentions, _receipt, _files, text, target) {
    const id = target.thread || '', action = queued || now || when === 'queue' ? 'queue' : 'submitPrompt';
    if (!id && action === 'submitPrompt') return this.submitPromptKey('Enter', queued);
    return this.submitPromptKey(null, queued, () => target.cdp.evaluate(helpersCall(
      `nativeSessionAction('devin', ${JSON.stringify(id)}, ${JSON.stringify(action)}, ${JSON.stringify({ now: !!now, when, imageCount: target.imageCount })})`,
    )), { ...target, text }, {
      readEvidence: (cdp, target, timeout) => cdp.evaluate(helpersCall(
        `nativeSessionInfo('devin', ${JSON.stringify(target.thread)}, 'receipt')`,
      ), { timeout }),
      allowRepeatedQueueText: !this.devinTaskSend,
      requireUniqueEvidence: !!this.devinTaskSend,
      matchesText: (native, expected) => matchesDevinNativePrompt(normalizeReceiptText(native), normalizeReceiptText(expected)),
      isNewUser: (item, before, dispatchedAt) => before.confirmedCount === undefined
        || /^acp\d+$/.test(item.i) && Number(item.i.slice(3)) >= before.confirmedCount
          && (!item.sentAt || item.sentAt >= dispatchedAt),
      observeDuringSubmit: !!this.devinTaskSend && when === 'idle' && action === 'submitPrompt',
    });
  },
};
