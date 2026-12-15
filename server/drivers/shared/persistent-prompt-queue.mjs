import { coordinateDispatchSeat } from '../../core/driver.mjs';
import { pruneAcpRecords } from './acp-records.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { listDevices, needsTotp } from '../../../lib/auth.mjs';
import { timing } from '../../task-timing.mjs';
import { safeHomePath } from '../../agent/project-paths.mjs';
import { assertNativeSessionUnclaimedByTask } from '../../core/driver.mjs';
import { withSessionMutation } from '../../core/driver.mjs';
import { fusionSessionReserved } from '../../fusion/state.mjs';
import { dispatchQueueChanged, dispatchRecovery, nextDispatchWaiter,
  onDispatchQueueChanged, registerDispatchActivity, registerDispatchWaiters } from '../../core/driver.mjs';
import { workspaceAllowsSession } from '../../agent/task-workspace.mjs';
const same = (a, b) => a.deviceId === b.deviceId && a.projectPath === b.projectPath && a.threadId === b.threadId;
export const isAcpQueuePredecessor = row => row.state === 'QUEUED' || row.state === 'SUBMITTING';
const inQueue = row => isAcpQueuePredecessor(row) || row.state === 'UNKNOWN';
const activityBinding = ({ deviceId, projectPath, threadId, windowId, transportId }) => ({
  owner: deviceId, project: projectPath, threadId, windowId, transportId,
});
const validText = text => typeof text === 'string' && text.trim() && Buffer.byteLength(text) <= 16000;
const view = row => ({ id: row.id, t: row.text, state: row.state,
  queue: 'ra_next_turn', ...(row.reason && { reason: row.reason }) });

const capabilities = Object.freeze({ read: true, edit: 'inPlace', clear: true, send: 'onIdle', steer: false });

export function createPersistentPromptQueue({
  app, source, runtime, file, resolveProject, idValue, reject, unsupported, interruptedReason,
  trackActivity = true,
  paired = id => listDevices().some(device => device.id === id && !needsTotp(device)),
} = {}) {
  const promoting = new Map(), delays = new Map();
  let entries, authorized, wake;
  function load() {
    if (entries) return entries;
    let rows;
    try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; rows = []; }
    // Legacy records used the clock alone. The array preserves insertion order.
    let order = 0;
    entries = new Map(rows.map(row => {
      order = Math.max(order + 1, row.order || 0);
      return [row.id, { ...row, order, ...(row.state === 'SUBMITTING'
        ? { state: 'UNKNOWN', reason: interruptedReason } : {}) }];
    }));
    return entries;
  }
  function storeRows(rows) {
    const next = new Map(load());
    for (const row of rows) next.set(row.id, row);
    pruneAcpRecords(next, 400, entry => ['COMPLETED', 'CANCELLED', 'FAILED'].includes(entry.state));
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify([...next.values()]), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    entries = next;
    runtime.emit('change', rows[0].binding);
    dispatchQueueChanged(app);
  }
  function store(row) {
    storeRows([row]);
    return view(row);
  }
  function authorize(row) {
    const { binding, client } = row;
    if (!paired(binding.deviceId)) reject('device_pairing_revoked');
    if (safeHomePath(binding.projectPath).real !== binding.projectPath) reject('workspace_authorization_changed');
    if (client && (!authorized?.({ device: binding.deviceId, client })
        || !workspaceAllowsSession({ workspace: binding.projectPath }))) reject('durable_dispatch_not_authorized');
  }
  async function promote(initial) {
    const { binding, id } = initial;
    try {
      authorize(initial);
      if (await resolveProject(binding.projectPath) !== binding.projectPath) reject('workspace_authorization_changed');
      const turn = await withSessionMutation(binding, 'queue', () => runtime.start({ ...binding, origin: source }, {
        requestId: id, content: [{ type: 'text', text: initial.text }],
        beforeSubmit() {
          authorize(initial);
          if (fusionSessionReserved(binding)) reject('native_session_claimed');
          assertNativeSessionUnclaimedByTask(binding);
          store({ ...initial, state: 'SUBMITTING' });
        },
      }));
      await turn.completion.promise;
      store({ ...initial, state: turn.state.toUpperCase(), reason: turn.reason });
    } catch (error) {
      const row = load().get(id);
      if (row.state === 'SUBMITTING') store({ ...row, state: 'UNKNOWN', reason: error.code || interruptedReason });
      else if (['device_pairing_revoked','workspace_authorization_changed','durable_dispatch_not_authorized','native_session_missing'].includes(error.code))
        store({ ...row, state: 'FAILED', reason: error.code });
      else delays.set(id, Date.now() + timing('idle_queue_poll'));
    } finally {
      promoting.delete(id);
      if (load().get(id)?.state !== 'QUEUED') delays.delete(id);
      dispatchQueueChanged(app);
    }
  }
  return {
    capabilities,
    authorize(check) { authorized = check; wake?.(); },
    enqueue(binding, { requestId, text, client }) {
      if (!idValue(requestId) || !validText(text)) reject('invalid_task_prompt');
      const previous = load().get(requestId);
      if (previous) {
        if (!same(previous.binding, binding) || previous.input !== text || previous.client !== client) reject('operation_id_conflict');
        return view(previous);
      }
      let order = Date.now();
      for (const row of load().values()) order = Math.max(order, row.order + 1);
      const row = { id: requestId, binding, text, input: text, client, state: 'QUEUED', order };
      authorize(row);
      return store(row);
    },
    readQueueCancellation(binding, task) {
      const id = task.native_queue_id;
      if (!id || id !== task.native_request_id || binding.app !== app || task.transport !== binding.transportId
          || promoting.has(id) || runtime.active.has(binding.threadId)) return null;
      const row = load().get(id);
      if (row?.state !== 'CANCELLED' || !row.binding || !same(row.binding, binding) || row.binding.app !== app
          || row.binding.transportId !== binding.transportId || row.binding.windowId !== binding.windowId) return null;
      return { exact: true, native_queue_id: id, state: 'CANCELLED', occupancy: 'queue_cancelled' };
    },
    list: binding => [...load().values()].filter(row => same(row.binding, binding) && inQueue(row)).map(view),
    action(binding, id, action, text) {
      if (action === 'clear') {
        const pending = [...load().values()].filter(row =>
          same(row.binding, binding) && row.state === 'QUEUED' && !promoting.has(row.id));
        for (const row of pending) authorize(row);
        if (pending.length) storeRows(pending.map(row => ({ ...row, state: 'CANCELLED' })));
        return { removedIds: pending.map(row => row.id), state: 'CONFIRMED' };
      }
      const row = load().get(id);
      if (!row || !same(row.binding, binding)) reject('queue_item_not_found');
      if (action === 'read') return view(row);
      authorize(row);
      if (!inQueue(row)) reject('queue_item_not_found');
      if (row.state !== 'QUEUED' || promoting.has(id)) reject('session_busy_or_waiting');
      if (action === 'remove') return store({ ...row, state: 'CANCELLED' });
      if (action === 'edit' && validText(text)) return store({ ...row, text });
      if (action === 'send') {
        delays.delete(id);
        dispatchQueueChanged(app);
        return { ...view(row), disposition: 'onIdle' };
      }
      throw unsupported();
    },
    start() {
      let scheduled;
      const drain = () => {
        scheduled = undefined;
        if (dispatchRecovery(app)) return;
        const next = nextDispatchWaiter(app);
        if (next?.source !== source) return;
        const row = load().get(next.id);
        const occupy = () => promoting.set(row.id, { app, id: row.id, ...activityBinding(row.binding),
          status: 'STARTING', boundAt: Date.now(), reserved: true });
        const admission = coordinateDispatchSeat({ app, source, id: row.id, device: row.binding.deviceId, binding: row.binding }, occupy);
        if (!admission.admitted) return;
        void promote(row).catch(() => {});
        dispatchQueueChanged(app);
      };
      wake = () => { scheduled ??= setImmediate(() => { try { drain(); } catch { /* Data read failed. Preserve the stored intent. */ } }); };
      const stopWaiting = registerDispatchWaiters(source, requested => {
        if (requested !== app) return [];
        const heads = new Map();
        for (const row of load().values()) {
          if (isAcpQueuePredecessor(row) && !heads.has(row.binding.threadId)) heads.set(row.binding.threadId, row);
        }
        return [...heads.values()].filter(row => row.state === 'QUEUED' && !promoting.has(row.id)
          && !(delays.get(row.id) > Date.now()) && (!row.client || authorized)
          && !runtime.active.has(row.binding.threadId));
      });
      registerDispatchActivity(source, requested => {
        if (requested !== app) return [];
        const reservations = [...promoting.values()].filter(row => runtime.active.get(row.threadId)?.requestId !== row.id);
        if (!trackActivity) return reservations;
        const active = [...runtime.active.values()].filter(turn => ['pwa', source].includes(turn.binding.origin))
          .map(turn => ({ app, id: turn.requestId, ...activityBinding(turn.binding),
            status: turn.pending.size ? 'WAITING' : turn.accepted ? 'RUNNING' : 'SUBMITTING',
            boundAt: turn.startedAt, nativeObservedAt: turn.nativeObservedAt }));
        return [...reservations, ...active];
      });
      const changed = (_binding, _turn, terminal) => { if (terminal) dispatchQueueChanged(app); };
      runtime.on('change', changed);
      const stopChanged = onDispatchQueueChanged(changedApp => { if (!changedApp || changedApp === app) wake?.(); });
      const timer = setInterval(wake, timing('idle_queue_poll'));
      timer.unref();
      wake();
      return () => {
        clearInterval(timer); clearImmediate(scheduled); stopWaiting(); stopChanged();
        runtime.off('change', changed);
        registerDispatchActivity(source, () => []);
        wake = undefined;
      };
    },
  };
}
