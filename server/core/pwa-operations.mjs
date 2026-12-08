import { createHash, randomUUID } from 'node:crypto';
import { currentCoreDatabase } from './database.mjs';
import { agentDefinitions, hasTaskAddress, isWindowlessTask, taskTransport } from '../agents/definitions.mjs';
import { settled } from './task-state.mjs';

let taskPipeline, rust;

export function installPwaTaskPipeline(pipeline, runtime) {
  taskPipeline = pipeline;
  rust = runtime && rustPwaSendJournal(runtime);
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = value => createHash('sha256').update(value).digest('hex');
function key(device, id) {
  const value = digest(JSON.stringify(['pwa.send.v1', device, id]));
  return [value.slice(0, 8), value.slice(8, 12), '4' + value.slice(13, 16),
    '8' + value.slice(17, 20), value.slice(20, 32)].join('-');
}

export function rustPwaSendJournal(runtime) {
  const request = (action, input) => runtime.request('external_send_' + action, { ...input, source: 'pwa' });
  return {
    reserve({ device, pwa_id, hash, app, request_id }) {
      return request('reserve', { id: key(device, pwa_id), device,
        record: { name: 'send_message', pwa_id, hash, app, request_id } });
    },
    replay({ device, pwa_id }) {
      return request('replay', { device, id: key(device, pwa_id) });
    },
    fence({ id, device, computer_id, task, proof }) {
      const authority = { action: 'submit_task', authorization_ref: 'paired-pwa', device_id: device,
        computer_id, principal_id: 'pwa:' + device };
      return request('fence', { id, device, authority, task, proof });
    },
    finish({ id, frame, message, device }) {
      const acknowledged = message?.t === 'sent' && message.pending !== true &&
        [message.messageId, message.queueId].some(value => typeof value === 'string' && value.length > 0);
      const state = acknowledged ? 'ACKNOWLEDGED' : message?.cancelled === true ? 'CANCELLED'
        : !message || message.unknown === true || message.t === 'sent' ? 'UNKNOWN' : 'FAILED';
      const receipt = message && { request_id: message.requestId, native_message_id: message.messageId,
        native_turn_id: message.turnId, native_queue_id: message.queueId, native_queued: message.queued };
      return request('finish', { id, device, state, receipt, projection: frame });
    },
  };
}

export function reservePwaSend(session, message) {
  const db = currentCoreDatabase();
  if ((!db && !rust) || !session.deviceId || message.t !== 'send' || message.submit === false || session.app === 'fusion') return;
  const pwaId = message.operationId || message.requestId || randomUUID();
  const id = key(session.deviceId, pwaId);
  const hash = digest(JSON.stringify(message));
  if (rust) return rust.reserve({ device: session.deviceId, pwa_id: pwaId, hash,
    app: session.app || '', request_id: message.requestId });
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
  if (rust) return rust.replay({ device, pwa_id: pwaId });
  const db = currentCoreDatabase();
  const row = db?.operation(key(device, pwaId));
  return row?.source === 'pwa' ? row.frame : undefined;
}

function pwaTask(id, session, message, proof, at) {
  const app = session.app;
  const thread = proof.threadId || session.threadId || '';
  const viewWindow = session.windowId || '';
  const window = hasTaskAddress(app, viewWindow, thread) ? viewWindow
    : isWindowlessTask(app, '') && !proof.windowId ? '' : proof.windowId || viewWindow;
  const request = proof.requestId || message.requestId;
  if (!hasTaskAddress(app, window, thread)) return;
  let project, scope;
  try {
    project = taskPipeline.projectRoot(proof.project || session.nativeProject || session.currentProject);
    scope = taskPipeline.projectScope(project);
  } catch { return; } // PWA sessions can exist outside the MCP task root.
  const prompt = String(message.text ?? '');
  return { task_id: uuid.test(request || '') ? request : randomUUID(), device: session.deviceId, app, project, project_scope: scope,
    window_id: window, thread_id: thread, transport: taskTransport(agentDefinitions[app]?.task, window, thread)?.transportId,
    prompt, prompt_sha256: digest(prompt), model: '', effort: '', fast: '', when: message.when || 'idle',
    operation_id: id, execution_source: 'pwa', attempt: 1, updated: at, state: 'SUBMITTING', pending: null, output: '', error: '', note: '',
    mode: 'existing_session', ...(request && { native_request_id: request }),
    dispatch_boundary: { phase: 'submitting', at, thread_id: thread, request_id: request, message_id: proof.messageId, method: proof.method } };
}

export function commitPwaNativeFence(id, session, message, proof = {}) {
  const db = currentCoreDatabase();
  if ((!db && !rust) || !id) return;
  const at = Date.now();
  const task = pwaTask(id, session, message, proof, at);
  if (rust) return rust.fence({ id, device: session.deviceId, computer_id: taskPipeline.computerId(), task, proof });
  db.transaction(() => {
    const row = db.operation(id);
    if (!row || row.device !== session.deviceId || row.source !== 'pwa' || row.state !== 'RECEIVED')
      throw Object.assign(Error('operation_already_started'), { outcomeUnknown: true });
    db.putOperation(id, { ...row, state: 'STARTED', app: session.app, task_id: task?.task_id, boundary: { at, ...proof } }, false);
    if (task) taskPipeline.storePwaTask({ ...task, created: row.at, operation_input_sha256: row.hash }, true);
  });
}

export function commitPwaSendReceipt(id, frame, message, device) {
  if (rust && id) return rust.finish({ id, frame, message, device });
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
  if (!rust && id && currentCoreDatabase()?.operation(id)?.state !== 'RECEIVED')
    throw Object.assign(Error('operation_already_started'), { outcomeUnknown: true });
  return dispatch();
}
