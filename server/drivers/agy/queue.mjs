import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR, listDevices, needsTotp } from '../../../lib/auth.mjs';
import { timing } from '../../task-timing.mjs';
import { safeHomePath } from '../../agent/project-paths.mjs';
import { assertNativeSessionUnclaimedByTask } from '../../session/task-ownership.mjs';
import { withSessionMutation } from '../../session/mutation.mjs';
import { fusionSessionReserved } from '../../fusion/state.mjs';
import { dispatchCapacity, dispatchQueueChanged, dispatchRecovery, nextDispatchWaiter,
  onDispatchQueueChanged, registerDispatchActivity, registerDispatchWaiters } from '../../agent/dispatch-capacity.mjs';
import { workspaceAllowsSession } from '../../integrations/ra-mcp/workspace.mjs';
import { AGY, agy, agyDirectory, idValue, unsupported } from './state.mjs';
import { agyError } from './client.mjs';

const source = 'agy-acp-queue';
const same = (a, b) => a.deviceId === b.deviceId && a.projectPath === b.projectPath && a.threadId === b.threadId;
const reject = code => { throw agyError('definitely_not_applied', code); };
const validText = text => typeof text === 'string' && text.trim() && Buffer.byteLength(text) <= 16000;
const view = row => ({ id: row.id, t: row.text, state: row.state,
  queue: 'ra_next_turn', ...(row.reason && { reason: row.reason }) });

export function createAgyQueue({
  runtime = agy, file = path.join(DATA_DIR, 'agy-next-turn.json'),
  paired = id => listDevices().some(device => device.id === id && !needsTotp(device)),
} = {}) {
  const promoting = new Set(), delays = new Map();
  let entries, authorized, wake;
  function load() {
    if (entries) return entries;
    let rows;
    try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; rows = []; }
    entries = new Map(rows.map(row => [row.id, row.state === 'SUBMITTING'
      ? { ...row, state: 'UNKNOWN', reason: 'agy_queue_interrupted' } : row]));
    return entries;
  }
  function store(row) {
    const next = new Map(load()).set(row.id, row);
    for (const entry of next.values()) {
      if (next.size <= 400) break;
      if (['COMPLETED', 'CANCELLED', 'FAILED'].includes(entry.state)) next.delete(entry.id);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify([...next.values()]), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    entries = next;
    runtime.emit('change', row.binding);
    dispatchQueueChanged(AGY);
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
      if (await agyDirectory(binding.projectPath) !== binding.projectPath) reject('workspace_authorization_changed');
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
      if (row.state === 'SUBMITTING') store({ ...row, state: 'UNKNOWN', reason: error.code || 'agy_queue_interrupted' });
      else if (['device_pairing_revoked','workspace_authorization_changed','durable_dispatch_not_authorized','native_session_missing'].includes(error.code))
        store({ ...row, state: 'FAILED', reason: error.code });
      else delays.set(id, Date.now() + timing('idle_queue_poll'));
    } finally {
      promoting.delete(id);
      if (load().get(id)?.state !== 'QUEUED') delays.delete(id);
      dispatchQueueChanged(AGY);
    }
  }
  return {
    authorize(check) { authorized = check; wake?.(); },
    enqueue(binding, { requestId, text, client }) {
      if (!idValue(requestId) || !validText(text)) reject('invalid_task_prompt');
      const previous = load().get(requestId);
      if (previous) {
        if (!same(previous.binding, binding) || previous.input !== text || previous.client !== client) reject('operation_id_conflict');
        return view(previous);
      }
      const row = { id: requestId, binding, text, input: text, client, state: 'QUEUED', order: Date.now() };
      authorize(row);
      return store(row);
    },
    list: binding => [...load().values()].filter(row => same(row.binding, binding) &&
      ['QUEUED','SUBMITTING','UNKNOWN'].includes(row.state)).map(view),
    action(binding, id, action, text) {
      const row = load().get(id);
      if (!row || !same(row.binding, binding)) reject('native_project_context_mismatch');
      if (action === 'read') return view(row);
      authorize(row);
      if (row.state !== 'QUEUED' || promoting.has(id)) reject('session_busy_or_waiting');
      if (action === 'remove') return store({ ...row, state: 'CANCELLED' });
      if (action === 'edit' && validText(text)) return store({ ...row, text });
      if (action === 'send') { delays.delete(id); dispatchQueueChanged(AGY); return view(row); }
      throw unsupported();
    },
    start() {
      let scheduled;
      const drain = () => {
        scheduled = undefined;
        if (dispatchRecovery(AGY)) return;
        const next = nextDispatchWaiter(AGY);
        if (next?.source !== source || !dispatchCapacity(AGY).available) return;
        promoting.add(next.id);
        void promote(load().get(next.id)).catch(() => {});
        dispatchQueueChanged(AGY);
      };
      wake = () => { scheduled ??= setImmediate(() => { try { drain(); } catch { /* Data read failed. Preserve the stored intent. */ } }); };
      const stopWaiting = registerDispatchWaiters(source, app => app !== AGY ? [] : [...load().values()].filter(row =>
        row.state === 'QUEUED' && !promoting.has(row.id) && !(delays.get(row.id) > Date.now())
        && (!row.client || authorized) && !runtime.active.has(row.binding.threadId)));
      registerDispatchActivity(source, app => app !== AGY ? [] : [...runtime.active.values()].filter(turn =>
        ['pwa', source].includes(turn.binding.origin)).map(turn => ({ app, id: turn.requestId, threadId: turn.binding.threadId,
        project: turn.binding.projectPath, status: turn.pending.size ? 'WAITING' : turn.accepted ? 'RUNNING' : 'SUBMITTING',
        owner: turn.binding.deviceId, boundAt: turn.startedAt, nativeObservedAt: turn.nativeObservedAt })));
      const changed = (_binding, _turn, terminal) => { if (terminal) dispatchQueueChanged(AGY); };
      runtime.on('change', changed);
      const stopChanged = onDispatchQueueChanged(app => { if (!app || app === AGY) wake?.(); });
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
export const agyQueue = createAgyQueue();
