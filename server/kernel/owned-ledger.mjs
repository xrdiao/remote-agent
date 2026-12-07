import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { publishLedgerRecord as publish, writeLedgerFile } from '../integrations/ra-mcp/ledger-file.mjs';
import { needsDispatchSeat } from '../agent/dispatch-policy.mjs';
import { assertTaskTransition } from '../integrations/ra-mcp/task-state.mjs';
import { assertRecordOwner, commitGate, currentGate, diskRecord, ledgerDirectory, listLedger,
  ownerOf, ownerViolation, pathFor, taskOperations } from './ledger-owners.mjs';
import { importTaskLedger, legacyCollision, mergeSeparateRollback, prepareSeparateRollback,
  taskEnded as ended } from './ledger-migration.mjs';

const kinds = ['task', 'operation', 'binding'];
const capacityFields = ['task_id', 'owner', 'app', 'device', 'window_id', 'thread_id', 'project', 'project_scope',
  'state', 'note', 'error', 'reason', 'native_message_id', 'native_turn_id', 'native_queue_id',
  'dispatch_native_observed_at', 'submitted', 'created', 'updated'];
const holder = row => ({ ...Object.fromEntries(capacityFields.filter(key => row[key] !== undefined)
  .map(key => [key, row[key]])), ...(row.native_turn_id == null && row.native_submission?.turnId != null
  && { native_turn_id: row.native_submission.turnId }) });
const hash = content => createHash('sha256').update(JSON.stringify(content)).digest('hex');

function immutable(old, row, names) {
  if (old && names.some(name => old[name] !== row[name])) throw Error('ledger_identity_changed');
}

function snapshot() {
  return kinds.flatMap(kind => listLedger(kind)).filter(entry => ownerOf(entry.row) === 'kernel');
}

function bundleReady(records) {
  const tasks = new Map(records.filter(entry => entry.kind === 'task').map(entry => [entry.id, entry.row]));
  const operations = new Map(records.filter(entry => entry.kind === 'operation').map(entry => [entry.id, entry.row]));
  for (const row of tasks.values()) {
    if (!ended(row)) throw Error('kernel_tasks_still_active');
    if (!operations.has(row.operation_id)) throw Error('kernel_export_incomplete');
  }
  for (const row of operations.values()) {
    if (['STARTED', 'RUNNING'].includes(row.state) && !tasks.has(row.task_id))
      throw Error('kernel_operations_still_active');
  }
  for (const { kind, row } of records) {
    if (kind === 'binding' && !operations.has(row.id)) throw Error('kernel_export_incomplete');
  }
}

export function createOwnedLedger(bootGeneration, { assertDispatchStart, releaseDispatchSeat } = {}) {
  let holders;
  function capacity(app) {
    holders ??= new Map(listLedger('task').filter(entry => ownerOf(entry.row) === 'kernel'
      && !ended(entry.row) && entry.row.state !== 'QUEUED').map(entry => [entry.id, holder(entry.row)]));
    return [...holders.values()].filter(row => row.app === app);
  }

  function write({ kind, id, row, create, expected_revision, creates_task }) {
    const gate = currentGate();
    const file = pathFor(kind, id);
    const previous = diskRecord(file);
    if (gate.storage_frozen) throw Error('kernel_unavailable');
    if (gate.storage_generation && create && !previous && legacyCollision(kind, id))
      throw Object.assign(Error('ledger_already_exists'), { code: 'EEXIST' });
    assertRecordOwner(kind, id, 'kernel', row, previous, create);
    if (gate.mode === 'relay' || gate.mode === 'rollback') throw Error('kernel_unavailable');
    if (create && creates_task && gate.mode !== 'kernel') throw Error('kernel_unavailable');
    if (previous && expected_revision !== previous.revision) {
      if (hash(row) === previous.revision) return { revision: previous.revision };
      throw Error('kernel_write_conflict');
    }

    if (kind === 'task') {
      if (row.task_id !== id || typeof row.device !== 'string' || typeof row.project !== 'string'
          || typeof row.prompt !== 'string') throw Error('invalid_task_record');
      immutable(previous?.row, row, ['task_id', 'device', 'prompt', 'project', 'app', 'operation_id']);
      if (create) {
        if (row.state !== 'QUEUED') throw Error('invalid_task_state');
        const parent = diskRecord(pathFor('operation', row.operation_id))?.row;
        if (!parent || ownerOf(parent) !== 'kernel' || parent.device !== row.device || parent.task_id !== id
            || parent.hash !== row.operation_input_sha256) throw Error('kernel_task_operation_missing');
      }
      assertTaskTransition(previous?.row, row);
      if (gate.storage_generation && previous?.row.state === 'QUEUED' && row.state === 'STARTING'
          && (needsDispatchSeat(previous.row) || needsDispatchSeat(row))) {
        if (!assertDispatchStart) throw Error('dispatch_claim_required');
        assertDispatchStart(row);
      }
    } else if (kind === 'operation') {
      if (row.id !== id || typeof row.device !== 'string' || !/^[0-9a-f]{64}$/.test(row.hash)
          || !taskOperations.has(row.name) || !row.task_id) throw Error('invalid_task_operation');
      immutable(previous?.row, row, ['id', 'device', 'name', 'hash', 'task_id', 'controller_client', 'operation_owner']);
      if (create && !creates_task) {
        const parent = diskRecord(pathFor('task', row.task_id))?.row;
        if (!parent || ownerOf(parent) !== 'kernel' || parent.device !== row.device)
          ownerViolation(kind, id, 'kernel');
      }
    } else {
      if (!create || !/^[0-9a-f]{64}$/.test(row.fingerprint)) throw Error('invalid_request_binding');
      pathFor('operation', row.id);
    }
    const fence = row.dispatch_boundary;
    const priorFence = previous?.row.dispatch_boundary;
    // Persist the ID reservations and every new side-effect fence before
    // allowing the native transport to continue. Intermediate projections are
    // atomic and can be reconstructed from the last durable fence.
    if (create || kind === 'task' && ['creating', 'submitting'].includes(fence?.phase)
        && (fence.phase !== priorFence?.phase || fence.message_id !== priorFence?.message_id)) publish(file, row, create);
    else writeLedgerFile(file, row, create);
    if (kind === 'task' && row.state !== 'QUEUED') releaseDispatchSeat?.(id);
    if (kind === 'task' && holders) {
      if (ended(row) || row.state === 'QUEUED') holders.delete(id);
      else holders.set(id, holder(row));
    }
    return { revision: hash(row) };
  }

  function status() {
    return { ...currentGate(), boot_generation: bootGeneration };
  }

  function cutover({ step }) {
    const gate = currentGate();
    if (step === 'status') return status();
    if (step === 'pause' && gate.mode === 'relay') {
      commitGate({ mode: 'paused', direction: 'kernel', paused_at: Date.now(), boot_generation: bootGeneration });
    } else if (step === 'activate' && gate.mode === 'paused' && gate.direction === 'kernel') {
      if (gate.boot_generation !== bootGeneration) throw Error('cutover_generation_changed');
      commitGate({ mode: 'kernel', cutover_at: Date.now(), boot_generation: bootGeneration });
    } else if (step === 'resume_relay' && gate.mode === 'paused' && gate.direction === 'kernel') {
      commitGate({ mode: 'relay', boot_generation: bootGeneration });
    } else if (step === 'store_pause' && gate.mode === 'kernel' && !gate.storage_generation) {
      commitGate({ ...gate, mode: 'paused', direction: 'store', paused_at: Date.now() });
    } else if (step === 'store_activate' && gate.mode === 'paused' && gate.direction === 'store') {
      const { direction, storage_frozen, ...base } = gate;
      commitGate({ ...gate, storage_frozen: true });
      try {
        const storage_generation = importTaskLedger();
        holders = undefined;
        commitGate({ ...base, mode: 'kernel', storage_generation, storage_cutover_at: Date.now(), boot_generation: bootGeneration });
      } catch (error) {
        commitGate({ ...base, direction });
        throw error;
      }
    } else if (step === 'store_resume' && gate.mode === 'paused' && gate.direction === 'store') {
      const { direction, storage_frozen, ...base } = gate;
      commitGate({ ...base, mode: 'kernel', boot_generation: bootGeneration });
    } else if (step === 'rollback_pause' && gate.mode === 'kernel') {
      commitGate({ ...gate, mode: 'paused', direction: 'relay', paused_at: Date.now() });
    } else if (step === 'rollback' && (gate.mode === 'rollback' || gate.mode === 'paused' && gate.direction === 'relay')) {
      return rollback(gate);
    } else throw Error('invalid_cutover_transition');
    return status();
  }

  function rollbackSeparate(gate) {
    if (gate.mode !== 'rollback') {
      const exported = prepareSeparateRollback(gate);
      gate = { ...gate, ...exported, mode: 'rollback', storage_frozen: true };
      commitGate(gate);
    }
    const counts = mergeSeparateRollback(gate);
    holders = undefined;
    commitGate({ mode: 'relay', rollback_at: Date.now(), export_file: gate.export_file, export_sha256: gate.export_sha256,
      counts, boot_generation: bootGeneration });
    return status();
  }

  function rollback(gate) {
    if (gate.storage_generation) return rollbackSeparate(gate);
    let file = gate.export_file;
    if (gate.mode !== 'rollback') {
      const records = snapshot().map(({ kind, id, row }) => ({ kind, id, row }))
        .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
      bundleReady(records);
      const envelope = { records, sha256: hash(records), cutover_at: gate.cutover_at };
      file = path.join(ledgerDirectory, 'kernel-rollback-v1', randomUUID() + '.json');
      publish(file, envelope, true);
      commitGate({ ...gate, mode: 'rollback', export_file: file, export_sha256: envelope.sha256 });
    }
    const { export_sha256 } = currentGate();
    const envelope = diskRecord(file)?.row;
    if (!Array.isArray(envelope?.records) || hash(envelope.records) !== export_sha256 || envelope.sha256 !== export_sha256)
      throw Error('kernel_export_incomplete');
    bundleReady(envelope.records);
    const targets = new Set(envelope.records.map(({ kind, id }) => kind + ':' + id));
    if (snapshot().some(({ kind, id }) => !targets.has(kind + ':' + id))) throw Error('kernel_export_incomplete');
    const merged = row => ({ ...row, owner: 'relay', kernel_rollback: export_sha256 });
    for (const { kind, id, row } of envelope.records) {
      const existing = diskRecord(pathFor(kind, id))?.row;
      if (!existing || hash(existing) !== hash(row) && hash(existing) !== hash(merged(row)))
        throw Error('kernel_export_incomplete');
    }
    for (const { kind, id, row } of envelope.records) {
      const pathname = pathFor(kind, id);
      if (ownerOf(diskRecord(pathname).row) === 'kernel') publish(pathname, merged(row));
    }
    if (snapshot().length || envelope.records.some(({ kind, id, row }) =>
      hash(diskRecord(pathFor(kind, id))?.row) !== hash(merged(row)))) throw Error('kernel_export_incomplete');
    const counts = Object.fromEntries(kinds.map(kind => [kind, envelope.records.filter(entry => entry.kind === kind).length]));
    holders = undefined;
    commitGate({ mode: 'relay', rollback_at: Date.now(), export_file: file, export_sha256, counts, boot_generation: bootGeneration });
    return status();
  }

  function read({ kind, ids }) {
    if (!Array.isArray(ids) || ids.length > 1000) throw Error('invalid_ledger_ids');
    return ids.flatMap(id => {
      const record = diskRecord(pathFor(kind, id));
      return record && ownerOf(record.row) === 'kernel' ? [record.row] : [];
    });
  }

  function report({ operation_id, observation_id, task_id, legacy_update, evidence }) {
    const { kind, id, row, create } = legacy_update ?? {};
    if (create !== false || kind !== 'task' || id !== task_id || row?.operation_id !== operation_id
        || evidence?.source !== 'driver') throw Error('invalid_driver_report');
    const stored = diskRecord(pathFor('task', id));
    if (!stored || ownerOf(stored.row) !== 'kernel') ownerViolation('task', id, 'kernel');
    const duplicate = stored.revision === hash(row);
    if (!duplicate) write(legacy_update);
    return { observation_id, recorded: true, duplicate };
  }

  return { write, cutover, read, report, capacity };
}
