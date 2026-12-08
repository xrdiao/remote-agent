import { evidence } from '../../agent/task-adapter.mjs';
import { acpPermissionOptions } from './acp-elicitation.mjs';
import { acpTaskQuestionObservation } from './acp-task-questions.mjs';

export function acpTaskPermission(request, requestId, native, optionValue = option => option.optionId) {
  const options = acpPermissionOptions(request).map(optionValue);
  return { kind: 'permission', requestId, native: {
    id: requestId, command: request.command, action: request.title, permission: request.title,
    options, ...(!options.length && { reason: 'native_permission_option_not_once' }), native,
  } };
}

export function acpTaskObservation({ binding, task, turn, ids, pending, requestId, projection }) {
  const failed = turn.state === 'failed';
  const submissionFailed = failed && !turn.accepted;
  return { binding, ...ids, accepted: turn.accepted, state: pending ? 'waiting' : turn.state,
    output: turn.output, reason: turn.reason, errorCode: failed ? turn.reason : undefined,
    error: failed ? turn.reason : undefined, submissionFailed, ...projection,
    proof: evidence('observation', binding, { ...ids, requestId: pending?.requestId, resultId: turn.resultId,
      ...(submissionFailed && { submissionMessageId: requestId }) }),
    ...acpTaskQuestionObservation(turn, task, binding, ids, pending),
  };
}
