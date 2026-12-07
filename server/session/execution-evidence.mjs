import { hasExactEvidence, sameBinding } from '../agent/task-adapter.mjs';

export function hasSubmissionEvidence(binding, result, expectedRequestId) {
  const ids = result?.proof?.exactIds;
  return hasExactEvidence(binding, result) && !!result.nativeRequestId
    && ids.nativeRequestId === result.nativeRequestId
    && (!expectedRequestId || result.nativeRequestId === expectedRequestId)
    && (!result.queued || !!result.nativeQueueId && ids.nativeQueueId === result.nativeQueueId)
    && (result.nativeMessageId ? ids.nativeMessageId === result.nativeMessageId : result.queued === true)
    && (result.nativeTurnId == null || ids.nativeTurnId === result.nativeTurnId)
    && (!result.generationId || ids.generationId === result.generationId);
}

export function terminalEvidence(binding, result, task) {
  const ids = result?.proof?.exactIds;
  return hasExactEvidence(binding, result) && !!result.nativeMessageId
    && ids.nativeMessageId === result.nativeMessageId
    && (!(task?.native_message_id || task?.dispatch_boundary?.message_id)
      || result.nativeMessageId === (task.native_message_id || task.dispatch_boundary.message_id))
    && (task?.native_turn_id == null || result.nativeTurnId === task.native_turn_id)
    && (result.nativeTurnId == null || ids.nativeTurnId === result.nativeTurnId)
    && (!result.generationId || ids.generationId === result.generationId)
    && (!binding.generationId || result.generationId === binding.generationId);
}

export function nativeObservationReason(binding, result, progress, task) {
  if (!result) return 'native_receipt_missing';
  if (!sameBinding(binding, result.binding)) return 'session_binding_mismatch';
  if (!hasExactEvidence(binding, result)) return result.reason || 'native_submission_receipt_unavailable';
  const expected = task?.native_message_id || task?.dispatch_boundary?.message_id;
  if (expected && !progress.promotedReceipt && result.nativeMessageId && result.nativeMessageId !== expected)
    return 'native_message_receipt_mismatch';
  if (task?.native_turn_id != null && result.nativeTurnId != null && task.native_turn_id !== result.nativeTurnId)
    return 'native_turn_receipt_mismatch';
  if (task?.native_generation_id && result.generationId !== task.native_generation_id)
    return 'native_generation_receipt_mismatch';
  if (progress.confirmedFailure || progress.adapterSubmissionFailed) return progress.errorCode || result.reason || 'native_turn_failed';
  if (progress.confirmedCompletion || progress.confirmedCancellation || progress.exactActive || progress.pending || progress.adapterSubmissionAccepted)
    return 'readback_matched';
  return result.reason || (progress.nativeIdle ? 'native_idle_without_terminal_result' : 'readback_unconfirmed');
}

export function progressResult(result, binding, task, ledger) {
  if (!hasExactEvidence(binding, result)) return { available: false, note: result?.reason || 'binding_mismatch' };
  const promotion = result.queuePromotion, proofIds = result.proof?.exactIds;
  const promotedQueue = task?.native_queued && !!task.native_queue_id && result.nativeTurnId != null
    && promotion?.queueId === task.native_queue_id && promotion.requestId === task.native_request_id
    && promotion.nativeMessageId === result.nativeMessageId && promotion.nativeTurnId === result.nativeTurnId
    && proofIds?.queueId === promotion.queueId && proofIds.nativeRequestId === promotion.requestId
    && hasExactEvidence(binding, result);
  const promoted = promotedQueue ? result.nativeMessageId
    : ledger?.promotedReceipt?.(task, { nativeSubmission: result.nativeSubmission, nativeTurnId: result.nativeTurnId });
  const exact = terminalEvidence(binding, result, promoted === result.nativeMessageId && promoted
    ? { ...task, native_message_id: promoted } : task);
  const request = result.pendingRequest;
  const pending = exact && request?.requestId && result.proof.exactIds.requestId === request.requestId ? {
    ...request.native, kind: request.kind, id: request.requestId,
    ...(result.nativeTurnId != null || request.native?.native ? {
      native: request.native?.native ?? { requestId: request.requestId, messageId: result.nativeMessageId,
        turnId: result.nativeTurnId, generationId: result.generationId, toolUseId: request.nativeToolUseId },
    } : {}),
  } : undefined;
  const ids = result.proof?.exactIds;
  const recovered = result.recoveredSubmission;
  const manualSubmission = exact && task && result.state === 'completed' && recovered
    && ids.nativeRequestId === task.task_id && ids.nativeRequestId === task.native_request_id
    && ids.dispatchedAt === task.dispatch_boundary?.at && ids.dispatchedAt === recovered.dispatchedAt
    && Number.isSafeInteger(recovered.messageAt) && ids.messageAt === recovered.messageAt
    && result.nativeTurnId != null && typeof recovered.userText === 'string' && !!ids.resultId;
  const separateRequestIdentity = ids?.requestMessageId !== undefined;
  const boundRequest = separateRequestIdentity && !!pending?.native && !!ids.requestMessageId
    && ids.requestMessageId === result.nativeMessageId && ids.requestTurnId === result.nativeTurnId
    && ids.requestTurnId === pending.native.turnId && !!ids.requestNativeMessageId
    && ids.requestNativeMessageId === pending.native.messageId && ids.requestNativeId !== undefined
    && ids.requestNativeId === pending.native.requestId;
  const approval = result.approvalReceipt;
  const response = task?.approval_response;
  const approvalToolId = response?.evidence?.toolUseId || task?.pending?.native?.toolUseId;
  const pendingNative = task?.pending?.native;
  const acpDecision = exact && !!approval?.observed && task.pending?.kind === 'question'
    && ids.acpPromptObservation === approval.observed && approval.rpcRequestId === ids.acpRpcRequestId
    && pendingNative?.rpcRequestId === approval.rpcRequestId && ids.acpSessionId === approval.sessionId
    && pendingNative?.nativeSessionId === approval.sessionId;
  const exactDecision = exact && (approval?.nativeResultId && ids.approvalResultId === approval.nativeResultId
      || approval?.nativeProgressId && ids.approvalProgressId === approval.nativeProgressId
      || approval?.nativeAssistantId && ids.approvalAssistantId === approval.nativeAssistantId)
    && approval.requestId === response?.request_id && ids.approvalRequestId === approval.requestId
    && !!approvalToolId && approval.toolUseId === approvalToolId && approval.decision === response.decision;
  const confirmedAcp = acpDecision && approval.requestId === response?.request_id
    && ids.approvalRequestId === approval.requestId && approval.decision === response.decision;
  return {
    ...(exactDecision || confirmedAcp ? { adapterApprovalReceipt: approval } : {}),
    ...(manualSubmission ? { recoveredSubmission: recovered } : {}),
    ...(exact && result.accepted && result.proof.exactIds.nativeRequestId === task?.native_request_id
      ? { adapterSubmissionAccepted: true } : {}),
    ...(result.state === 'failed' && result.submissionFailed && task?.dispatch_boundary?.message_id
      && ids.nativeRequestId === task.native_request_id && ids.submissionMessageId === task.dispatch_boundary.message_id
      ? { adapterSubmissionFailed: true } : {}),
    ...(exact && result.detached ? { adapterDetached: true } : {}),
    ...(result.dispatchLiveness === 'idle' ? { nativeIdle: true } : {}),
    ...(result.dispatchLiveness === 'gone' ? { nativeGone: true } : {}),
    ...(result.dispatchLiveness === 'unavailable' ? { nativeLivenessUnavailable: true } : {}),
    ...(exact && result.proof.exactIds.resultId ? { adapterResultId: result.proof.exactIds.resultId,
      ...(result.modelEvidence && { modelEvidence: result.modelEvidence }) } : {}),
    ...(exact && result.rejection ? { adapterRejection: result.rejection } : {}),
    ...(exact && promotedQueue ? { promotedReceipt: promoted } : {}),
    ...(hasExactEvidence(binding, result) && result.notSubmitted === true ? { notSubmitted: true } : {}),
    ...(hasExactEvidence(binding, result) && result.dispatchOccupancy ? { dispatchOccupancy: result.dispatchOccupancy } : {}),
    ...(hasExactEvidence(binding, result) && result.retiredRequestId === task?.pending?.id && result.retiredRequestId
      ? { retiredRequestId: result.retiredRequestId } : {}),
    available: result.state !== 'unknown',
    busy: result.state === 'running' || result.state === 'waiting',
    waiting: request?.requestId || result.waiting || '', text: result.output, pending, note: result.reason, error: result.error,
    errorCode: exact ? result.errorCode : undefined,
    approvalEvidence: exact && (result.approvalEvidence || pending && {
      id: pending.id, kind: pending.kind, messageId: result.nativeMessageId, turnId: result.nativeTurnId,
    }),
    approvalBlocker: exact ? result.approvalBlocker : undefined,
    ...(separateRequestIdentity ? { adapterRequestReceipt: boundRequest ? ids.requestMessageId : null } : {}),
    nativeSubmission: exact ? result.nativeSubmission : undefined,
    commandApproval: exact ? result.commandApproval : undefined,
    reconciledRequestId: hasExactEvidence(binding, result) && result.proof.exactIds.reconciledRequestId === result.reconciledRequestId
      ? result.reconciledRequestId : undefined,
    queueId: hasExactEvidence(binding, result) && result.proof.exactIds.queueId === result.queueId ? result.queueId : undefined,
    currentTurn: exact && !!result.activeTurn,
    exactActive: exact && (result.nativeActive ?? !!result.activeTurn) && result.state === 'running',
    exactCompletion: result.state === 'completed' && exact,
    lastUserMessageId: result.nativeMessageId, nativeTurnId: result.nativeTurnId,
    nativeGenerationId: result.generationId, nativeQueued: result.nativeQueue,
    confirmedCompletion: result.state === 'completed' && exact,
    confirmedFailure: result.state === 'failed' && exact,
    confirmedCancellation: result.state === 'cancelled' && exact,
    adapterCancellationConfirmed: result.state === 'cancelled' && exact,
    cancelToolReturned: exact && result.cancelToolReturned === true,
    cancelAcknowledged: exact && result.cancelAcknowledged === true,
  };
}
