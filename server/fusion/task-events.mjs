import { publishTaskEvent, taskEventId } from '../core/driver.mjs';
import { commitFusion } from './state.mjs';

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
    ...(run.externalAuthority?.hub_event_owner&&{hub_event_owner:run.externalAuthority.hub_event_owner}),
    taskId: attempt.taskId, threadId: binding?.threadId, runId: run.id, attemptId: attempt.id,
    nativeMessageId: attempt.native?.messageId, nativeTurnId: attempt.native?.turnId,
    name: 'task.' + type, state, occurrence, at: original?.at, continuation: original?.continuation,
    ...(original?.deliveries && { deliveries: original.deliveries }) };
}

export function publishFusionTaskEvent(run, attempt, type, state, occurrence) {
  const event = fusionTaskEvent(run, attempt, type, state, occurrence);
  if (event) publishTaskEvent(event);
}

function terminalEventRecord(attempt) {
  const terminal = attempt.nativeTerminal;
  const turnId = terminal?.native?.turnId;
  if (!attempt.endedAt || !turnId || terminal.native.threadId !== attempt.native?.threadId
      || turnId !== attempt.native?.turnId || terminal.native.messageId !== attempt.native?.messageId
      || !terminal.native.messageId || terminal.supersededBy) return;
  // A legacy stopped bit is ambiguous because it also recorded stop intent.
  const type = terminal.confirmedCancellation === true ? 'cancelled'
    : terminal.completed && !terminal.error ? 'completed'
      : terminal.error && !terminal.stopped ? 'failed' : undefined;
  if (type) return { type, state: type, occurrence: turnId, at: attempt.endedAt, deliveries: {} };
}

export function saveFusionTerminalEvent(run, attempt, record = terminalEventRecord(attempt)) {
  if (!record) return;
  const event = fusionTaskEvent(run, attempt, record.type, record.state, record.occurrence);
  if (event) attempt.outboundEvent = { ...record, eventId: taskEventId(event) };
}

function outboxRecord(attempt) {
  const saved = attempt.outboundEvent;
  return saved?.eventId ? saved : terminalEventRecord(attempt) || (saved?.type !== 'cancelled' ? saved : undefined);
}

export function fusionOutboxEvent(run, attempt) {
  const saved = outboxRecord(attempt);
  if (!saved) return;
  const event = fusionTaskEvent(run, attempt, saved.type, saved.state, saved.occurrence);
  return event && { ...event, at: saved.at, ...(saved.deliveries && { deliveries: saved.deliveries }) };
}

export function recordFusionOutboundDelivery(run, delivered, subscriptionId, outcome) {
  const attempt = run?.attempts.find(row => row.id === delivered.data.attempt_id);
  const event = attempt && fusionOutboxEvent(run, attempt);
  if (!event || event.taskId !== delivered.data.task_id || event.app !== delivered.data.app
      || (event.threadId || '') !== (delivered.data.thread_id || '') || event.name !== delivered.name
      || taskEventId(event) !== delivered.eventId || event.at !== Date.parse(delivered.timestamp))
    throw Error('outbound_event_identity_changed');
  commitFusion(run, next => {
    const row = next.attempts.find(value => value.id === attempt.id);
    const saved = outboxRecord(row);
    row.outboundEvent = { ...saved, eventId: delivered.eventId,
      deliveries: { ...saved.deliveries, [subscriptionId]: outcome } };
  });
}
