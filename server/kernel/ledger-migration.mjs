import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { UNKNOWN_ARCHIVE } from '../../lib/task-retention.mjs';
import { publishLedgerRecord, syncLedgerDirectory } from '../integrations/ra-mcp/ledger-file.mjs';
import { matchesLegacyArchivedOperation, readLegacyArchivedOperationRecord, readLegacyClientRequestBinding,
  readLegacyOperationRecord } from '../integrations/ra-mcp/operation-archive.mjs';
import { settled } from '../integrations/ra-mcp/task-state.mjs';
import { bindingIdPattern, diskRecord, ledgerDirectory, legacyPathFor, listLedger, operationIdPattern, ownerOf,
  pathFor, recordDirectory, storageRoot, taskIdPattern, taskOperations } from './ledger-owners.mjs';

export const recordKinds = ['task', 'operation', 'binding'];
export const taskEnded = row => settled.has(row.state) || row.state === 'UNKNOWN';
export const ledgerDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ordering = (a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id);
const keyOf = ({ kind, id }) => kind + ':' + id;
const format = 'kernel-store-v1';
const scratch = path.join(ledgerDirectory, 'kernel-ledger-v1');

function entries(directory) {
  try { return fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function ids(directory, validate, suffix, sharded = false) {
  const paths = sharded ? entries(directory).filter(entry => entry.isDirectory() && /^[a-f0-9]{2}$/.test(entry.name))
    .map(({ name }) => path.join(directory, name)) : [directory];
  return paths.flatMap(dir => entries(dir).flatMap(entry => {
    const id = suffix ? entry.name.endsWith(suffix) && entry.name.slice(0, -suffix.length) : entry.name;
    if (!id || !validate.test(id)) return [];
    if (!entry.isFile() || sharded && !id.startsWith(path.basename(dir))) throw Error('kernel_import_invalid_record');
    return [id];
  }));
}

const taskFile = (id, root, archived) => archived
  ? path.join(recordDirectory('task', root), UNKNOWN_ARCHIVE, id + '.json') : pathFor('task', id, root);

function targetOf(record, root) {
  if (record.kind === 'task') return taskFile(record.id, root, record.archived);
  return pathFor(record.kind, record.id, root);
}

function snapshotTasks(root) {
  const live = listLedger('task', root);
  const seen = new Set(live.map(entry => entry.id));
  const coldDir = path.join(recordDirectory('task', root), UNKNOWN_ARCHIVE);
  const archived = ids(coldDir, taskIdPattern, '.json').flatMap(id => {
    const item = diskRecord(taskFile(id, root, true));
    if (!item || item.row.state !== 'UNKNOWN' || item.row.task_id !== id) throw Error('kernel_import_invalid_record');
    if (seen.has(id)) {
      if (live.find(entry => entry.id === id).revision !== item.revision) throw Error('kernel_import_conflicting_task');
      return [];
    }
    return [{ kind: 'task', id, ...item, archived: true }];
  });
  return [...live, ...archived];
}

function assertDrained(records) {
  const tasks = new Map(records.filter(entry => entry.kind === 'task').map(entry => [entry.id, entry.row]));
  const operations = new Set(records.filter(entry => entry.kind === 'operation').map(entry => entry.id));
  if ([...tasks.values()].some(row => !taskEnded(row) || row.pending || row.cancel_requested || row.native_queued))
    throw Error('kernel_tasks_still_active');
  for (const { kind, id, row, archived } of records) {
    ownerOf(row);
    if (kind === 'task') {
      if (row.task_id !== id || typeof row.device !== 'string' || !row.device || typeof row.project !== 'string'
          || !row.project || typeof row.prompt !== 'string' || typeof row.app !== 'string' || archived && row.state !== 'UNKNOWN')
        throw Error('kernel_import_invalid_record');
    }
    if (kind === 'operation') {
      if (!taskOperations.has(row.name) || row.id !== id) throw Error('kernel_import_invalid_record');
      // A finalized legacy submit receipt can reflect RUNNING at acknowledgement
      // even when its Task was later archived or predates the hot Task index.
      // Keep the receipt and request binding as evidence, without opening a seat.
      const finalized = Number.isSafeInteger(row.completedAt) && row.completedAt > 0;
      const task = tasks.get(row.task_id || row.result?.task_id);
      // After SIGKILL an interrupted submit can keep its original STARTED
      // receipt even though readback settled the exact durable Task.
      const boundTerminal = task && settled.has(task.state) && task.device === row.device
        && (task.operation_id === id && task.operation_input_sha256 === row.hash
          || row.name === 'start_task' && task.start_operation_id === id
          || row.name === 'cancel_task' && task.cancel_operation_id === id
          || row.name === 'approve_task' && task.approval_operation_id === id
          || row.name === 'reconcile_task' && task.occupancy_release?.operation_id === id);
      if (!finalized && (row.state === 'STARTED' && !boundTerminal
          || row.state === 'RUNNING' && !taskEnded(task ?? {})))
        throw Error('kernel_operations_still_active');
    }
    if (kind === 'binding' && !operations.has(row.id)) throw Error('kernel_export_incomplete');
  }
}

export function legacyCollision(kind, id) {
  if (kind === 'task') return !!diskRecord(legacyPathFor(kind, id)) || !!diskRecord(taskFile(id, null, true));
  if (kind === 'operation') return !!readLegacyOperationRecord(id);
  try { return !!readLegacyClientRequestBinding(legacyPathFor(kind, id)); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function legacySnapshot() {
  const tasks = snapshotTasks(null);
  const archive = path.join(ledgerDirectory, 'ra-mcp-operations-archive-v1');
  const operationIds = new Set([
    ...ids(recordDirectory('operation', null), operationIdPattern, '.json'),
    ...ids(archive, operationIdPattern, '.json', true),
    ...ids(archive, operationIdPattern, '.json.receipt', true),
  ]);
  const operations = new Map();
  for (const id of operationIds) {
    const row = readLegacyOperationRecord(id);
    if (!row) throw Error('kernel_import_invalid_record');
    if (taskOperations.has(row.name)) operations.set(id, { kind: 'operation', id, row });
  }
  const bindingIds = new Set([
    ...ids(recordDirectory('binding', null), bindingIdPattern, ''),
    ...ids(path.join(ledgerDirectory, 'ra-mcp-request-ids-archive-v2'), bindingIdPattern, '', true),
  ]);
  const bindings = [];
  for (const id of bindingIds) {
    const row = readLegacyClientRequestBinding(legacyPathFor('binding', id));
    if (!operationIds.has(row.id)) throw Error('kernel_import_unlinked_request');
    if (operations.has(row.id)) bindings.push({ kind: 'binding', id, row });
  }
  const records = [...tasks, ...operations.values(), ...bindings].sort(ordering);
  assertDrained(records);
  return records;
}

export function importTaskLedger() {
  const records = legacySnapshot();
  const generation = randomUUID();
  const root = storageRoot({ storage_generation: generation });
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  fs.mkdirSync(root, { mode: 0o700 });
  const prior = records.map(record => {
    const revision = diskRecord(targetOf(record, null))?.revision ?? null;
    return { key: keyOf(record), revision,
      ...(!revision && record.kind === 'operation' && { archive_revision: ledgerDigest(record.row) }) };
  });
  for (const record of records)
    publishLedgerRecord(targetOf(record, root), { ...record.row, owner: 'kernel' }, true);
  const current = separateSnapshot(root);
  const want = records.map(({ kind, id, row, archived }) => ({
    kind, id, row: { ...row, owner: 'kernel' }, ...(archived && { archived: true }),
  }));
  if (ledgerDigest(current) !== ledgerDigest(want) || ledgerDigest(legacySnapshot()) !== ledgerDigest(records))
    throw Error('kernel_import_snapshot_changed');
  publishLedgerRecord(path.join(root, 'import.json'), { format, generation, prior, sha256: ledgerDigest(prior) }, true);
  syncLedgerDirectory(scratch);
  syncLedgerDirectory(ledgerDirectory);
  return generation;
}

function separateSnapshot(root) {
  return [...snapshotTasks(root), ...listLedger('operation', root), ...listLedger('binding', root)].sort(ordering)
    .map(({ kind, id, row, archived }) => ({ kind, id, row, ...(archived && { archived: true }) }));
}

export function prepareSeparateRollback(gate) {
  const root = storageRoot(gate);
  const records = separateSnapshot(root);
  assertDrained(records);
  const envelope = { format, storage_generation: gate.storage_generation, records, sha256: ledgerDigest(records), cutover_at: gate.cutover_at };
  const file = path.join(ledgerDirectory, 'kernel-rollback-v1', randomUUID() + '.json');
  publishLedgerRecord(file, envelope, true);
  return { export_file: file, export_sha256: envelope.sha256 };
}

export function mergeSeparateRollback(gate) {
  const root = storageRoot(gate);
  const envelope = diskRecord(gate.export_file)?.row;
  const manifest = diskRecord(path.join(root, 'import.json'))?.row;
  if (envelope?.format !== format || envelope.storage_generation !== gate.storage_generation
      || envelope.sha256 !== gate.export_sha256 || !Array.isArray(envelope.records)
      || ledgerDigest(envelope.records) !== gate.export_sha256
      || ledgerDigest(separateSnapshot(root)) !== gate.export_sha256
      || manifest?.format !== format || manifest.generation !== gate.storage_generation
      || !Array.isArray(manifest.prior) || ledgerDigest(manifest.prior) !== manifest.sha256)
    throw Error('kernel_export_incomplete');
  assertDrained(envelope.records);
  const prior = new Map(manifest.prior.map(entry => [entry.key, entry]));
  const counts = { task: 0, operation: 0, binding: 0 };
  const merged = record => ({ ...record.row, owner: 'relay', kernel_rollback: envelope.sha256 });
  const retainedArchives = new Map();
  for (const record of envelope.records) {
    const key = keyOf(record), entry = prior.get(key);
    const revision = diskRecord(targetOf(record, null))?.revision ?? null;
    if (revision !== (entry?.revision ?? null) && revision !== ledgerDigest(merged(record)))
      throw Error('kernel_export_incomplete');
    if (entry?.archive_revision) {
      const archived = readLegacyArchivedOperationRecord(record.id);
      if (ledgerDigest(archived) !== entry.archive_revision) throw Error('kernel_export_incomplete');
      if (!revision && matchesLegacyArchivedOperation(merged(record), archived)) retainedArchives.set(key, entry.archive_revision);
    }
  }
  for (const record of envelope.records) {
    const target = targetOf(record, null);
    const row = merged(record);
    if (!retainedArchives.has(keyOf(record)) && diskRecord(target)?.revision !== ledgerDigest(row)) publishLedgerRecord(target, row);
    counts[record.kind]++;
  }
  for (const record of envelope.records) {
    const retained = retainedArchives.get(keyOf(record));
    const verified = retained ? !diskRecord(targetOf(record, null))
      && ledgerDigest(readLegacyArchivedOperationRecord(record.id)) === retained
      : diskRecord(targetOf(record, null))?.revision === ledgerDigest(merged(record));
    if (!verified) throw Error('kernel_export_incomplete');
  }
  return counts;
}
