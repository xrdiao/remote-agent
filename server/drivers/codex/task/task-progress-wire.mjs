export function codexTaskReply(turn, user, allowPlan = false) {
  const start = turn?.items?.indexOf(user);
  if (start == null || start < 0) return;
  const end = turn.items.findIndex((item, index) => index > start && item.type === 'userMessage');
  const items = turn.items.slice(start + 1, end < 0 ? undefined : end);
  return items.findLast(item => item.type === 'agentMessage' && item.text?.trim())
    ?? (allowPlan ? items.findLast(item => item.type === 'plan' && item.text?.trim()) : undefined);
}

export function codexTaskOutput(text, keepWorkerReport) {
  const limit = 16000;
  if (text.length <= limit) return text;
  const trimmed = text.trimEnd();
  if (trimmed.length <= limit) return trimmed;
  const omission = '\n[…]\n';
  const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1);
  const report = keepWorkerReport && lastLine.startsWith('RA_WORKER_RESULT ') && lastLine.length <= 8192 ? lastLine : '';
  return text.slice(0, limit - omission.length - report.length).toWellFormed() + omission + report;
}

export function normalizeLegacyProgress(state) {
  return {available:state.available,busy:state.busy,waiting:state.waiting,text:state.last_reply,
    confirmedCompletion:state.can_confirm_completion,confirmedFailure:state.can_confirm_failure,error:state.native_error,nativeQueued:state.native_queued,confirmedCancellation:state.can_confirm_cancellation,
    resultId:state.native_result_id,currentTurn:state.current_turn,exactActive:state.exact_active,exactCompletion:state.exact_completion,note:state.reason,nativeSubmission:state.native_submission,
    reconciledRequestId:state.reconciled_request_id, notSubmitted:state.native_not_submitted === true,
    queueId:state.reconciled_queue_id, dispatchOccupancy:state.dispatch_occupancy, dispatchLiveness:state.dispatch_liveness,
    pending:state.waiting_request,waitingBinding:state.waiting_binding,
    approvalBlocker:state.approval_blocker,approvalEvidence:state.approval_evidence,
    lastUserMessageId:state.last_user_message_id,nativeTurnId:state.native_turn_id,nativeGenerationId:state.native_generation_id,
    rejectedQuestion:state.native_question_rejection,rejectedPermission:state.native_permission_rejection,
    commandApproval:state.native_command_approval};
}
