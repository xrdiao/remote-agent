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
