import { runAdapterMethod, runNativeAction } from '../apps/index.mjs';

export const methods = {
  mentionQuery(q, category, sequence, trigger, query) {
    return runAdapterMethod(this, 'mentionQuery', q, category, sequence, trigger, query);
  },
  sendMessage(text, submit, when, mentions, receipt) {
    return runNativeAction(this, 'sendMessage', text, submit, when, mentions, receipt);
  },
};
