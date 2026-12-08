import { createHash, randomUUID } from 'node:crypto';
import { currentCoreDatabase } from './database.mjs';
import { agentDefinitions, hasTaskAddress, isWindowlessTask, taskTransport } from '../agents/definitions.mjs';
import { settled } from './task-state.mjs';

let taskPipeline;

export function installPwaTaskPipeline(pipeline) { taskPipeline = pipeline; }

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = value => createHash('sha256').update(value).digest('hex');
function key(device, id) {
  const value = digest(JSON.stringify(['pwa.send.v1', device, id]));
  return [value.slice(0, 8), value.slice(8, 12), '4' + value.slice(13, 16),
    '8' + value.slice(17, 20), value.slice(20, 32)].join('-');
}

export function reservePwaSend(session, message) {
  const db = currentCoreDatabase();
  if (!db || !session.deviceId || message.t !== 'send' || message.submit === false || session.app === 'fusion') return;
  const pwaId = message.operationId || message.requestId || randomUUID();
  const id = key(session.deviceId, pwaId);
  const hash = digest(JSON.stringify(message));
  return db.transaction(() => {
    const previous = db.operation(id);
    if (previous) return previous.hash === hash && previous.source === 'pwa'
      ? { replay: true, id, frame: previous.frame } : { conflict: true };
    db.putOperation(id, { id, hash, device: session.deviceId, source: 'pwa', name: 'send_message',
      state: 'RECEIVED', at: Date.now(), app: session.app || '', pwa_id: pwaId, request_id: message.requestId }, true);
    return { id };
  });
}

export function replayPwaSend(device, pwaId) {
  const db = currentCoreDatabase();
  const row = db?.operation(key(device, pwaId));
  return row?.source === 'pwa' ? row.frame : undefined;
}

export function commitPwaNativeFence(id, session, message, proof = {}) {
  const db = currentCoreDatabase();
  if (!db || !id) return;
  db.transaction(() => {
    const row = db.operation(id);
    if (!row || row.device !== session.deviceId || row.source !== 'pwa' || row.state !== 'RECEIVED')
      throw Object.assign(Error('operation_already_started'), { outcomeUnknown: true });
    const at = Date.now();
    const app = session.app;
    const thread = proof.threadId || session.threadId || '';
    const viewWindow = session.windowId || '';
    const window = hasTaskAddress(app, viewWindow, thread) ? viewWindow
      : isWindowlessTask(app, '') && !proof.windowId ? '' : proof.windowId || viewWindow;
    const request = proof.requestId || message.requestId;
    let project, scope;
    if (hasTaskAddress(app, window, thread)) try {
      project = taskPipeline.projectRoot(proof.project || session.nativeProject || session.currentProject);
      scope = taskPipeline.projectScope(project);
    } catch { /* The PWA can operate sessions outside the MCP task root. */ }
    // Preserve the adapter's exact stable native request as the Task identity
    // when it already uses UUIDs. UI-only request aliases are never sent again.
    const taskId = project && scope ? (uuid.test(request || '') ? request : randomUUID()) : undefined;
    db.putOperation(id, { ...row, state: 'STARTED', app, task_id: taskId, boundary: { at, ...proof } }, false);
    if (!taskId) return;
    const prompt = String(message.text ?? '');
    taskPipeline.storePwaTask({ task_id: taskId, device: row.device, app, project, project_scope: scope,
      window_id: window, thread_id: thread, transport: taskTransport(agentDefinitions[app]?.task, window, thread)?.transportId,
      prompt, prompt_sha256: digest(prompt), model: '', effort: '', fast: '', when: message.when || 'idle',
      operation_id: id, operation_input_sha256: row.hash, execution_source: 'pwa',
      attempt: 1, created: row.at, updated: at, state: 'SUBMITTING', pending: null, output: '', error: '', note: '',
      mode: 'existing_session', ...(request && { native_request_id: request }),
      dispatch_boundary: { phase: 'submitting', at, thread_id: thread, request_id: request, message_id: proof.messageId, method: proof.method } }, true);
  });
}

export function commitPwaSendReceipt(id, frame, message) {
  const db = currentCoreDatabase();
  if (!db || !id) return;
  db.transaction(() => {
    const row = db.operation(id);
    if (row?.source !== 'pwa') return;
    const acknowledged = message?.t === 'sent' && !message.pending && (message.messageId || message.queueId);
    const state = acknowledged ? 'ACKNOWLEDGED' : message?.cancelled ? 'CANCELLED'
      : !message || message.unknown || message.t === 'sent' ? 'UNKNOWN' : 'FAILED';
    if (['ACKNOWLEDGED', 'FAILED', 'CANCELLED'].includes(row.state)) return;
    db.putOperation(id, { ...row, state, ...(frame && { frame }), completedAt: Date.now() }, false);
    if (!row.task_id) return;
    const saved = db.task(row.task_id);
    if (!saved || settled.has(saved.row.state)) return;
    const task = { ...saved.row, state, ...(acknowledged && { submitted: Date.now() }),
      ...(message?.messageId && { native_message_id: message.messageId }),
      ...(message?.turnId && { native_turn_id: message.turnId }),
      ...(message?.queueId && { native_queue_id: message.queueId, native_queued: message.queued === true }),
      ...(state === 'UNKNOWN' && { note: 'native_submit_unconfirmed' }) };
    taskPipeline.storePwaTask(task, false);
  });
}

export function executePwaSend(id, dispatch) {
  if (id && currentCoreDatabase()?.operation(id)?.state !== 'RECEIVED')
    throw Object.assign(Error('operation_already_started'), { outcomeUnknown: true });
  return dispatch();
}
