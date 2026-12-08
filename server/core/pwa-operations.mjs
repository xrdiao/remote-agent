import { createHash, randomUUID } from 'node:crypto';
import { agentDefinitions, hasTaskAddress, isWindowlessTask, taskTransport } from '../agents/definitions.mjs';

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
  if (!rust || !session.deviceId || message.t !== 'send' || message.submit === false || session.app === 'fusion') return;
  const pwaId = message.operationId || message.requestId || randomUUID();
  return rust.reserve({ device: session.deviceId, pwa_id: pwaId, hash: digest(JSON.stringify(message)),
    app: session.app || '', request_id: message.requestId });
}

export function replayPwaSend(device, pwaId) {
  return rust?.replay({ device, pwa_id: pwaId });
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
  if (!id) return;
  if (!rust) throw Error('kernel_unavailable');
  const task = pwaTask(id, session, message, proof, Date.now());
  return rust.fence({ id, device: session.deviceId, computer_id: taskPipeline.computerId(), task, proof });
}

export function commitPwaSendReceipt(id, frame, message, device) {
  if (!id) return;
  if (!rust) throw Error('kernel_unavailable');
  return rust.finish({ id, frame, message, device });
}
