import { taskSendModes } from '../agents/definitions.mjs';
import { workspaceAllowsSession } from '../integrations/ra-mcp/workspace.mjs';

// Core has already reserved this effect. Do not turn it into a new submit_task,
// a reply to an approval, or an automatic retry on an ambiguous receipt.
export async function sendHealthNudge(params, adapter, device, workspace, assertDevice, authorizeDispatch) {
  const { task, nudge_id, authority, message } = params;
  const identity = { nudge_id, thread_id: task.thread_id };
  const rejected = { ...identity, delivery: 'REJECTED' };
  const action = authority.action;
  if (!message || !task.native_message_id || !task.thread_id ||
      await authorizeDispatch?.(authority, action, true) !== true) return rejected;
  const assertCurrent = () => {
    assertDevice();
    if (authorizeDispatch(authority, action) !== true) throw Error('durable_dispatch_not_authorized');
  };
  const modes = taskSendModes(task.app, task.window_id);
  const when = modes.includes('now') ? 'now' : modes.includes('queue') ? 'queue' : null;
  if (!when) return rejected;
  const progress = await adapter.readTaskNativeProgress(device, task, { terminalOnly: false });
  if (progress.lastUserMessageId !== task.native_message_id ||
      task.native_turn_id != null && task.native_turn_id !== progress.nativeTurnId ||
      task.native_generation_id && task.native_generation_id !== progress.nativeGenerationId ||
      !progress.exactActive && !progress.pending?.native ||
      progress.confirmedCompletion || progress.confirmedFailure || progress.confirmedCancellation) return rejected;
  assertCurrent();
  const receipt = await adapter.sendNativeMessage(device, {
    app: task.app, project_path: workspace, project_scope: task.project_scope, window_id: task.window_id,
    thread_id: task.thread_id, operation_id: nudge_id, message, when,
    ...(task.native_scope && { native_scope: task.native_scope }),
  }, { scope: 'ra:control', allowSession: workspaceAllowsSession, assertDevice: assertCurrent, beforeSubmit: assertCurrent });
  const confirmed = receipt?.request_id === nudge_id && receipt.thread_id === task.thread_id && receipt.state === 'ACKNOWLEDGED';
  return { ...identity, delivery: confirmed ? receipt.queued ? 'QUEUED' : 'ACKNOWLEDGED' : 'UNKNOWN' };
}
