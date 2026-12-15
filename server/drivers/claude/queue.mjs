import { coordinateDispatchSeat } from '../../core/driver.mjs';
import { withSessionMutation } from '../../core/driver.mjs';
import { timing } from '../../task-timing.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR, listDevices, needsTotp } from '../../../lib/auth.mjs';
import { safeHomePath } from '../../agent/project-paths.mjs';
import { workspaceAllowsSession } from '../../agent/task-workspace.mjs';
import { TaskAdapterError } from '../../agent/task-adapter.mjs';
import { assertNativeSessionUnclaimedByTask } from '../../core/driver.mjs';
import { fusionSessionReserved } from '../../fusion/state.mjs';
import { dispatchQueueChanged, dispatchRecovery, nextDispatchWaiter, onDispatchQueueChanged,
  registerDispatchActivity, registerDispatchWaiters } from '../../core/driver.mjs';
import { claudeCode, claudeDirectory, sameClaudeConversation } from './state.mjs';
import { claudeSettings } from './settings.mjs';
import { UUID } from './protocol.mjs';

const source = 'claude-next-turn', app = 'claude';
const file = path.join(DATA_DIR, 'claude-next-turn.json');
const pending = new Map(), deferred = new Map(), listeners = new Set();
let entries, authorizeMcp, wake;
const unavailable = code => new TaskAdapterError('definitely_not_applied', code);
const same = (a, b) => a.deviceId === b.deviceId && sameClaudeConversation(a, b);
const text = value => {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 16000) throw unavailable('invalid_task_prompt');
  return value;
};
function load() {
  if (entries) return entries;
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; raw = []; }
  if (!Array.isArray(raw)) throw Error('invalid_claude_queue');
  let changed = false;
  const next = new Map(raw.map(row => {
    if (!['SUBMITTING', 'NATIVE_SUBMITTING', 'NATIVE_QUEUED', 'NATIVE_RUNNING'].includes(row.state)
        && !(row.state === 'ACKNOWLEDGED' && row.query_active)) return [row.id, row];
    changed = true;
    // Claude SDK queries and their callbacks are owned by the old process.
    const { query_active, ...saved } = row;
    return [row.id, { ...saved, state: 'UNKNOWN', reason: 'claude_queue_query_detached_after_restart' }];
  }));
  if (changed) writeEntries(next);
  return entries = next;
}
function writeEntries(next) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify([...next.values()]), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}
function store(row) {
  const next = new Map(load()).set(row.id, row);
  writeEntries(next);
  entries = next;
  for (const notify of listeners) queueMicrotask(() => notify(row.binding));
  dispatchQueueChanged(app);
  return row;
}
export function authorizeClaudeQueueMcp(check) { authorizeMcp = check; wake?.(); }

function assertOwner(row) {
  const { binding, client } = row;
  const device = listDevices().find(device => device.id === binding.deviceId);
  if (!device || needsTotp(device)) throw unavailable('device_pairing_revoked');
  if (client) {
    if (!authorizeMcp?.({ device: device.id, client })) throw unavailable('durable_dispatch_not_authorized');
    if (!workspaceAllowsSession({ app, workspace: binding.projectPath, threadId: binding.threadId, host: '' }))
      throw unavailable('workspace_authorization_changed');
  } else if (safeHomePath(binding.projectPath).real !== binding.projectPath) throw unavailable('workspace_authorization_changed');
}
const rowView = row => ({ id: row.id, t: row.text, state: row.state, queue: row.native ? 'native_next' : 'ra_next_turn',
  ...(row.native && { original_native_message_id: row.native, ...row.receipt }),
  ...(row.state === 'ACKNOWLEDGED' && { native_message_id: row.id }),
  ...(row.native_message_id && { native_message_id: row.native_message_id }),
  ...(row.native_result_id && { native_result_id: row.native_result_id }),
  ...(row.terminal_state && { terminal_state: row.terminal_state }),
  ...(row.reason && { reason: row.reason }) });
export const watchClaudeQueue = notify => { listeners.add(notify); return () => listeners.delete(notify); };
const inQueue = row => ['QUEUED', 'SUBMITTING', 'UNKNOWN', 'NATIVE_SUBMITTING', 'NATIVE_QUEUED', 'NATIVE_RUNNING'].includes(row.state);
export const claudeQueueRows = binding => [...load().values()].filter(row => sameClaudeConversation(row.binding, binding)
  && inQueue(row)).map(rowView);

export function nativeAppendReceipt(binding, id, prompt) {
  const row = load().get(id);
  if (!row) return;
  if (!row.native || !same(row.binding, binding) || row.original !== prompt)
    throw unavailable('operation_id_conflict');
  return rowView(row);
}

export function readMcpNativeAppend(binding, id) {
  const row = load().get(id);
  return row?.mcp && same(row.binding, binding) ? rowView(row) : null;
}

export function beginNativeAppend(binding, id, original, prompt, { mcp = false } = {}) {
  if (load().has(id)) throw unavailable('operation_id_conflict');
  const row = { id, binding, native: original, text: text(prompt), original: prompt, state: 'NATIVE_SUBMITTING',
    order: Date.now(), ...(mcp && { mcp }) };
  store(row);
}

export function updateNativeAppend(binding, id, { state, ...receipt }) {
  const row = load().get(id);
  if (!row?.native || !same(row.binding, binding)) throw unavailable('native_project_context_mismatch');
  return rowView(store({ ...row, state, receipt: { ...row.receipt, ...receipt } }));
}

export const claudeAppendNotices = binding => [...load().values()].filter(row => row.native && sameClaudeConversation(row.binding, binding)
  && (row.receipt?.native_result_id || row.state === 'CANCELLED')).slice(-8).map(rowView);

export function enqueueClaude(binding, id, prompt, client) {
  if (!UUID.test(id || '') || !UUID.test(binding.threadId || '')) throw unavailable('native_submit_identity_mismatch');
  const existing = load().get(id);
  if (existing) {
    if (!same(existing.binding, binding) || existing.original !== prompt || existing.client !== client)
      throw unavailable('operation_id_conflict');
    return rowView(existing);
  }
  let order = Date.now();
  for (const row of load().values()) order = Math.max(order, row.order + 1);
  const row = { id, binding, text: text(prompt), original: prompt, client, state: 'QUEUED', order };
  assertOwner(row);
  return rowView(store(row));
}

export function readQueueCancellation(binding, task) {
  const id = task.native_queue_id;
  if (!id || id !== task.native_request_id || task.transport !== binding.transportId || pending.has(id)) return null;
  const row = load().get(id);
  if (row?.state !== 'CANCELLED' || row.native || !row.binding || !same(row.binding, binding)) return null;
  return { exact: true, native_queue_id: id, state: 'CANCELLED', occupancy: 'queue_cancelled' };
}

export function claudeQueueAction(binding, id, action, value) {
  const row = load().get(id);
  if (!row || !sameClaudeConversation(row.binding, binding)) throw unavailable('queue_item_not_found');
  if (action === 'read') return rowView(row);
  if (row.native && row.state === 'NATIVE_QUEUED' && action === 'remove') {
    assertOwner(row);
    return claudeCode.cancelNativeAppend(binding, id).then(() => rowView(load().get(id)));
  }
  if (!inQueue(row)) throw unavailable('queue_item_not_found');
  if (row.state !== 'QUEUED' || pending.has(row.id)) throw unavailable('session_busy_or_waiting');
  assertOwner(row);
  if (action === 'edit') return rowView(store({ ...row, text: text(value) }));
  if (action === 'remove') return rowView(store({ ...row, state: 'CANCELLED' }));
  if (action === 'send') {
    deferred.delete(row.id);
    dispatchQueueChanged(app);
    return rowView(row);
  }
  throw unavailable('native_operation_unsupported');
}
function readyRows() {
  const at = Date.now();
  return [...load().values()].filter(({ id, binding, state, client }) => state === 'QUEUED' && !pending.has(id)
    && (!client || authorizeMcp) && !claudeCode.busy(binding.threadId) && !(deferred.get(id) > at));
}
function promotedOutcome(turn) {
  if (!turn.released) return { query_active: true };
  const result = turn.snapshot();
  if (result.state === 'unknown') return { state: 'UNKNOWN', reason: result.reason || 'claude_queue_result_unconfirmed' };
  return { terminal_state: result.state.toUpperCase(), native_result_id: result.resultId };
}

async function promote(initial) {
  const { id, binding } = initial;
  try {
    assertOwner(initial);
    if (await claudeDirectory(binding.projectPath) !== binding.projectPath) throw unavailable('workspace_authorization_changed');
    if (fusionSessionReserved(binding)) throw unavailable('native_session_claimed');
    assertNativeSessionUnclaimedByTask(binding);
    const choice = claudeSettings.get(binding.threadId);
    const turn = await withSessionMutation(binding, 'queue', () => claudeCode.start(binding, { requestId: id, messageId: id, prompt: initial.text, ...choice, beforeSubmit() {
      assertOwner(initial);
      if (fusionSessionReserved(binding)) throw unavailable('native_session_claimed');
      assertNativeSessionUnclaimedByTask(binding);
      store({ ...initial, state: 'SUBMITTING' });
    } }));
    const ack = await claudeCode.accepted(turn, timing('claude_ack')).catch(() => false);
    store(ack ? { ...initial, state: 'ACKNOWLEDGED', native_message_id: id, ...promotedOutcome(turn) }
      : { ...initial, state: 'UNKNOWN', reason: 'claude_queue_submit_unconfirmed' });
  } catch (error) {
    if (load().get(id)?.state === 'SUBMITTING')
      store({ ...initial, state: 'UNKNOWN', reason: 'claude_queue_submit_unconfirmed' });
    else if (['device_pairing_revoked', 'durable_dispatch_not_authorized', 'workspace_authorization_changed', 'native_session_missing'].includes(error.code))
      store({ ...initial, state: 'BLOCKED', reason: error.code });
    else deferred.set(id, Date.now() + timing('claude_queue_poll'));
  } finally {
    pending.delete(id);
    if (load().get(id)?.state !== 'QUEUED') deferred.delete(id);
    dispatchQueueChanged(app);
  }
}

export function startClaudeQueue() {
  let scheduled;
  const unregister = registerDispatchWaiters(source, kind => kind === app ? readyRows() : []);
  registerDispatchActivity(source, kind => kind === app ? [...load().values()].flatMap(row => {
    const startingAt = pending.get(row.id);
    if (!startingAt && row.state !== 'ACKNOWLEDGED') return [];
    const known = claudeCode.find(row.binding, row.id);
    if (known?.finished || !known && !startingAt) return [];
    return [{ app, id: row.id, taskId: row.id, threadId: row.binding.threadId, project: row.binding.projectPath,
      owner: row.binding.deviceId, status: known?.accepted ? 'RUNNING' : 'SUBMITTING', boundAt: startingAt,
      nativeObservedAt: known?.accepted && known.query ? Date.now() : undefined,
      nativeMessageId: known?.messageId, nativeTurnId: known?.messageId }];
  }) : []);
  const drain = () => {
    scheduled = undefined;
    if (dispatchRecovery(app)) return;
    try {
      const next = nextDispatchWaiter(app);
      if (next?.source !== source) return;
      const row = load().get(next.id);
      const occupy = () => pending.set(row.id, Date.now());
      const admission = coordinateDispatchSeat({ app, source, id: row.id, device: row.binding.deviceId, binding: row.binding }, occupy);
      if (!admission.admitted) return;
      void promote(row).catch(error => console.error('[claude-queue]', error.code || 'queue_write_failed'));
      dispatchQueueChanged(app);
    } catch (error) { console.error('[claude-queue]', error.code || 'queue_read_failed'); }
  };
  wake = () => { scheduled ??= setImmediate(drain); };
  const unsubscribe = onDispatchQueueChanged(kind => { if (!kind || kind === app) wake(); });
  const observe = claudeCode.subscribe((binding, message, terminal) => {
    const row = entries?.get(message);
    if (row?.query_active && same(row.binding, binding)) {
      const turn = claudeCode.find(binding, message);
      if (turn?.released) store({ ...row, query_active: undefined, ...promotedOutcome(turn) });
    }
    if (terminal) dispatchQueueChanged(app);
  });
  const timer = setInterval(wake, timing('claude_queue_poll'));
  timer.unref();
  wake();
  return () => {
    clearInterval(timer); clearImmediate(scheduled); unregister(); unsubscribe(); observe();
    registerDispatchActivity(source, () => []);
    wake = undefined;
  };
}
