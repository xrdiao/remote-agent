import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { b2Enabled, currentGate, diskRecord, legacyPathFor, ownerOf, ownerViolation, pathFor, writeLocalRecord } from './ledger-owners.mjs';

let worker, memory;
const decoded = new TextDecoder();

export function warmKernelRelay() {
  if (worker || !b2Enabled()) return;
  memory = new SharedArrayBuffer(4 * 1024 * 1024 + 8);
  const running = new Worker(new URL('./relay-worker.mjs', import.meta.url));
  worker = running;
  running.on('error', () => { if (worker === running) worker = undefined; });
  running.on('exit', () => { if (worker === running) worker = undefined; });
  running.unref();
}

export function unavailable(delivered = false) {
  const error = Error('kernel_unavailable');
  error.retry = delivered ? 'query_original' : 'same_request';
  error.outcomeUnknown = delivered;
  return error;
}

export function kernelLedgerCall(method, params) {
  warmKernelRelay();
  if (!worker) throw unavailable();
  const state = new Int32Array(memory, 0, 2);
  Atomics.store(state, 0, 0);
  worker.postMessage({ method, params, memory });
  const write = method === 'ledger_write' || method === 'driver_report';
  if (Atomics.wait(state, 0, 0, 1600) === 'timed-out') {
    void worker.terminate();
    worker = undefined;
    throw unavailable(write);
  }
  const response = JSON.parse(decoded.decode(new Uint8Array(memory, 8, Atomics.load(state, 1))));
  if (!response.error) return response.value;
  if (['ENOENT', 'ECONNREFUSED', 'EPIPE', 'ECONNRESET', 'ETIMEDOUT', 'invalid_kernel_reply'].includes(response.error))
    throw unavailable(response.delivered && write);
  if (response.error === 'kernel_unavailable') throw unavailable();
  throw Object.assign(Error(response.error), { code: response.error === 'ledger_already_exists' ? 'EEXIST' : response.error });
}

export function newTaskOwner() {
  if (!b2Enabled()) return undefined;
  const { mode } = currentGate();
  if (mode === 'paused' || mode === 'rollback') throw unavailable();
  return mode;
}

export function writeOwned(kind, file, id, row, create, { createsTask = false, expectedRevision } = {}) {
  const actor = ownerOf(row);
  if (actor === 'relay') return writeLocalRecord(file, kind, id, row, create);
  const selected = pathFor(kind, id);
  if (!b2Enabled() || path.resolve(file) !== path.resolve(selected)
      && path.resolve(file) !== path.resolve(legacyPathFor(kind, id))) ownerViolation(kind, id, 'relay');
  const previous = create ? undefined : diskRecord(selected);
  const expected_revision = expectedRevision ?? previous?.revision;
  const update = { kind, id, row, create, expected_revision, creates_task: createsTask };
  const nativeKind = { ACKNOWLEDGED: 'accepted', RUNNING: 'running', WAITING: 'waiting', COMPLETED: 'succeeded',
    FAILED: 'failed', CANCELLED: 'cancelled', UNKNOWN: 'unconfirmed' }[row.state];
  if (kind === 'task' && !create && row.operation_id && nativeKind && row.native_request_id === id
      && (row.native_message_id || row.native_turn_id)
      && (previous?.row.state !== row.state || previous.row.native_message_id !== row.native_message_id)) {
    const observation_id = createHash('sha256').update(JSON.stringify([id, expected_revision, row])).digest('hex');
    return kernelLedgerCall('driver_report', { operation_id: row.operation_id, task_id: id, observation_id,
      kind: nativeKind, evidence: { source: 'driver', observed_at: row.updated }, legacy_update: update });
  }
  return kernelLedgerCall('ledger_write', update);
}

export function kernelRead(kind, ids) {
  if (!ids.length) return [];
  try { return kernelLedgerCall('ledger_read', { kind, ids }); }
  catch (error) {
    if (ids.length < 2 || !['frame_too_large', 'kernel_reply_too_large'].includes(error.message)) throw error;
    const half = Math.floor(ids.length / 2);
    return [...kernelRead(kind, ids.slice(0, half)), ...kernelRead(kind, ids.slice(half))];
  }
}
