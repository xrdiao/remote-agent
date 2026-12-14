// The mailbox is canonical. Project only a pointer into the existing Fusion
// next-turn queue, without submitting a new worker dispatch or forwarding text.
import { findFusionRun, flushFusion, fusionAttemptWorkIds, fusionEvent } from './state.mjs';
import { COLLABORATION_MESSAGE } from './collaboration.mjs';
import { fusionRunner } from './runner.mjs';

export async function projectFusionMailWake({ wake_id, fusion, authority }, device, authorize) {
  const unsupported = { wake_id, state: 'UNSUPPORTED' };
  if (!authority?.principal_id || authority.device_id !== fusion.device_id
      || await authorize?.(authority, 'fusion_submit', true) !== true) return unsupported;
  device(fusion.device_id);
  const run = findFusionRun(fusion.run_id);
  const work = run?.works.find(row => row.id === fusion.work_id);
  const attempt = run?.attempts.find(row => row.id === fusion.dispatch_id);
  if (!work || !attempt || run.deviceId !== fusion.device_id || run.removedAt || run.stopRequested
      || run.externalAuthority?.principal_id !== authority.principal_id
      || run.externalAuthority?.hub_event_owner !== authority.hub_event_owner
      || !fusionAttemptWorkIds(run, attempt).includes(work.id)
      || ['completed', 'stopped', 'stopping'].includes(work.status)) return unsupported;
  const to = attempt.kind === 'main' ? 'main' : run.assignments.find(row => row.id === attempt.assignmentId)?.agentId
    ?? run.tasks.find(row => row.id === attempt.taskId)?.workerId;
  if (!to || to !== fusion.member || attempt.stopRequested || authorize(authority, 'fusion_submit') !== true)
    return unsupported;
  const runner = fusionRunner(run);
  const tool = to === 'main' ? 'ra_fusion communicate, message.op=mail_read' : 'ra_fusion_collaborate op=mail_read';
  runner.commit(next => fusionEvent(next, COLLABORATION_MESSAGE, {
    workId: work.id, to, from: 'ra', mailWake: true, kind: 'help',
    text: 'New RD mail. Use ' + tool + ' with dispatch_id=' + attempt.id
      + ' and a stable client_request_id. Reply via mail_send with reply_to_message_id.',
  }, 'mail:' + wake_id));
  await flushFusion(run);
  runner.wake();
  return { wake_id, state: 'ACKNOWLEDGED', queued: true };
}
