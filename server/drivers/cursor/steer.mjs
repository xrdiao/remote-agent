import { promoteCursorTaskQueue, readCursorSteerSubmission } from './task-native.mjs';

const idValue = value => typeof value === 'string' && !!value && value.length <= 300 && !/[\0\r\n]/.test(value);

export async function finishCursorSteer({ cdp, row, steerTarget, requestId, text, sent, checkBinding, authorize }) {
  const receipt = (outcome, facts) => ({ outcome, facts });
  const nativeQueueId = idValue(sent?.queueId) ? sent.queueId : undefined;
  let nativeMessageId = idValue(sent?.messageId) ? sent.messageId : undefined;
  let promoted, observed;
  const lateSend = () => {
    const delivery = promoted?.delivery;
    if (nativeQueueId && nativeMessageId && idValue(steerTarget.turnId) && nativeMessageId !== steerTarget.turnId
        && promoted?.threadId === row.threadId && promoted.queueId === nativeQueueId
        && delivery?.kind === 'promoting_to_steer' && delivery.injectionId === nativeQueueId
        && delivery.messageId === nativeMessageId && delivery.expectedRunId === steerTarget.generationId)
      return steerTarget;
  };
  try {
    if (nativeQueueId) {
      promoted = await promoteCursorTaskQueue(cdp, row,
        { id: nativeQueueId, runId: steerTarget.generationId, turnId: steerTarget.turnId,
          requestId, text }, async () => {
          await checkBinding();
          await authorize();
        });
      if (idValue(promoted?.messageId)) nativeMessageId = promoted.messageId;
    }
    await checkBinding();
    if (nativeMessageId) observed = await readCursorSteerSubmission({ cdp }, row, nativeMessageId, text, nativeQueueId);
    await checkBinding();
  } catch {
    return receipt('unknown', { nativeQueueId, nativeMessageId, lateSend: lateSend(), reason: 'native_steer_receipt_unconfirmed' });
  }
  const generationId = idValue(observed?.requestId) ? observed.requestId : undefined;
  const facts = { nativeQueueId, nativeMessageId, generationId };
  if (generationId && generationId !== steerTarget.generationId)
    return receipt('unknown', { ...facts, reason: 'native_steer_generation_changed',
      ...(!observed.isSteer && { nativeTurnId: observed.messageId }) });
  const delivery = promoted?.delivery;
  if (!nativeQueueId || !nativeMessageId || promoted?.threadId !== row.threadId
      || promoted.queueId !== nativeQueueId || promoted.messageId !== nativeMessageId
      || promoted.generationId !== steerTarget.generationId
      || delivery?.kind !== 'promoting_to_steer' || delivery.injectionId !== nativeQueueId
      || delivery.expectedRunId !== steerTarget.generationId || delivery.messageId !== nativeMessageId
      || !observed?.isSteer || !observed.queueConsumed || promoted.messageRequestId !== observed.requestId
      || (observed.requestId !== '' && generationId !== steerTarget.generationId) || nativeMessageId === steerTarget.turnId)
    return receipt('unknown', { ...facts, queued: promoted?.stillQueued === true, lateSend: lateSend(),
      reason: promoted?.reason || 'native_steer_receipt_unconfirmed' });
  return receipt('submitted', { ...facts, generationId: delivery.expectedRunId, nativeTurnId: steerTarget.turnId });
}
