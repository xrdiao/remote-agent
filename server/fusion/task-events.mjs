import { publishTaskEvent } from '../agent/task-events.mjs';

export function fusionStatusEvent(state, native) {
  if (!native?.turnId) return null;
  if (state?.approval?.id && state.approval.turnId === native.turnId)
    return ['approval_required', 'waiting_approval', [native.turnId, state.approval.id]];
  if (state?.question?.id && state.question.turnId === native.turnId)
    return ['question_required', 'waiting_question', [native.turnId, state.question.id]];
  if (state?.waiting) return ['question_required', 'waiting_question', [native.turnId, String(state.waiting)]];
  return null;
}

export function fusionTaskEvent(run, attempt, type, state, occurrence) {
  if (attempt?.kind !== 'task' || !attempt.taskId) return;
  const work = run.works.find(row => row.id === attempt.workId);
  const binding = run.bindings.find(row => row.id === attempt.bindingId);
  if (!work || work.project.host || binding?.remote) return;
  if (binding && (binding.app !== attempt.app || binding.project.id !== work.project.id)
      || attempt.native?.threadId && attempt.native.threadId !== binding?.threadId) return;
  const saved = attempt.outboundEvent;
  const original = saved?.type === type && JSON.stringify(saved.occurrence) === JSON.stringify(occurrence) ? saved : null;
  return { owner: run.deviceId, source: 'fusion', app: attempt.app, project: work.project.root,
    taskId: attempt.taskId, threadId: binding?.threadId, runId: run.id, attemptId: attempt.id,
    nativeMessageId: attempt.native?.messageId, nativeTurnId: attempt.native?.turnId,
    name: 'task.' + type, state, occurrence, at: original?.at, continuation: original?.continuation };
}

export function publishFusionTaskEvent(run, attempt, type, state, occurrence) {
  const event = fusionTaskEvent(run, attempt, type, state, occurrence);
  if (event) publishTaskEvent(event);
}
