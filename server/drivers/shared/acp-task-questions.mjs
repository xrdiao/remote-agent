import { evidence } from '../../integrations/ra-mcp/task-adapter.mjs';
import { acpTaskQuestionReceipt, submitAcpElicitation } from './acp-elicitation.mjs';

export function answerAcpTaskQuestion(runtime, binding, ready, ids) {
  submitAcpElicitation(ready.turn, ready.prepared);
  runtime.changed(ready.turn);
  return { binding, action: 'answer', outcome: 'acknowledged', requestId: ready.requestId,
    proof: evidence('answer', binding, { ...ids, requestId: ready.requestId }) };
}

export function acpTaskQuestionObservation(turn, task, binding, ids, pending) {
  const approvalReceipt = acpTaskQuestionReceipt(turn, task);
  return approvalReceipt ? { approvalReceipt, proof: evidence('observation', binding, {
    ...ids, resultId: turn.resultId, requestId: pending?.requestId, approvalRequestId: approvalReceipt.requestId,
    acpRpcRequestId: approvalReceipt.rpcRequestId, acpSessionId: approvalReceipt.sessionId,
    acpPromptObservation: approvalReceipt.observed,
  }) } : {};
}
