import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../lib/auth.mjs';
import { settled } from './task-state.mjs';
import { publishLedgerRecord, writeLedgerFile, fileReadReason } from '../integrations/ra-mcp/ledger-file.mjs';
import { rustHostJournal } from './rust-host-journal.mjs';
import { diskRecord, pathFor, storageRoot, taskOperations } from './ledger.mjs';

const activeOperations = path.join(DATA_DIR, 'ra-mcp-operations');
const operationArchive = path.join(DATA_DIR, 'ra-mcp-operations-archive-v1');
export const REQUEST_BINDING_DIR = path.join(DATA_DIR, 'ra-mcp-request-ids-v2');
const bindingArchive = path.join(DATA_DIR, 'ra-mcp-request-ids-archive-v2');
const operationId = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hex = /^[a-f0-9]{64}$/;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const invalid = () => { throw Error('operation_receipt_unconfirmed'); };
const byShard = (directory, name) => path.join(directory, name.slice(0, 2), name);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const mkdir = file => fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
const opPath = id => {
  if (!operationId.test(id)) throw Error('invalid_operation_id');
  return path.join(activeOperations, id + '.json');
};
const opArchivePath = id => byShard(operationArchive, id + '.json');

function validReceipt(row, id) {
  if (!object(row) || row.id !== id || !hex.test(row.hash) || typeof row.device !== 'string'
    || typeof row.name !== 'string' || typeof row.state !== 'string') invalid();
  return row;
}

function idempotency(row) {
  const { id, name, device, client, hash, state, at, completedAt, task_id, source } = row;
  const result = row.result || {};
  return { id, name, device, client, hash, state, at, completedAt, source, task_id: task_id || result.task_id,
    app: result.app, project: result.project, project_scope: result.project_scope, window_id: result.window_id,
    thread_id: result.thread_id, error: row.error || result.error };
}

export function readLegacyOperationRecord(id) {
  try { return validReceipt(read(opPath(id)), id); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return readLegacyArchivedOperationRecord(id);
}

export function readLegacyArchivedOperationRecord(id) {
  opPath(id); // Validate before constructing an archive path.
  const archive = opArchivePath(id);
  let marker;
  try { marker = read(archive); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    try { return validReceipt(read(archive + '.receipt'), id); }
    catch (orphanError) { if (orphanError.code === 'ENOENT') return null; throw orphanError; }
  }
  const key = validReceipt(marker, id);
  let receipt;
  try { receipt = validReceipt(read(archive + '.receipt'), id); }
  catch { invalid(); }
  if (key.hash !== receipt.hash || key.device !== receipt.device || key.name !== receipt.name
      || key.state !== receipt.state || key.task_id !== (receipt.task_id || receipt.result?.task_id)) invalid();
  return receipt;
}

// The exported legacy copy adds owner and rollback provenance. An archival
// receipt that already has the same execution evidence can remain in place.
export function matchesLegacyArchivedOperation(row, archived) {
  if (!row.kernel_rollback || !archived) return false;
  const { owner, kernel_rollback, ...restored } = row;
  const { owner: priorOwner, kernel_rollback: priorRollback, ...original } = archived;
  return JSON.stringify(restored) === JSON.stringify(original);
}

export function readOperationRecord(id, root) {
  if (!operationId.test(id)) throw Error('invalid_operation_id');
  if (root === undefined) root = storageRoot();
  const migrated = root && diskRecord(pathFor('operation', id, root));
  return migrated ? validReceipt(migrated.row, id) : readLegacyOperationRecord(id);
}

export function writeOperationRecord(id, row, create = false) {
  if (rustHostJournal()) throw Error('kernel_unavailable');
  if (taskOperations.has(row.name)) throw Error('kernel_unavailable');
  const target = opPath(id);
  validReceipt(row, id);
  if (create && (fs.existsSync(opArchivePath(id)) || fs.existsSync(opArchivePath(id) + '.receipt'))) throw Error('operation_id_conflict');
  if (create) publishLedgerRecord(target, row, true);
  else {
    const previous = diskRecord(target)?.row;
    if (!previous || ['id', 'device', 'name', 'hash', 'task_id', 'controller_client', 'operation_owner']
      .some(key => previous[key] !== row[key])) throw Error('ledger_identity_changed');
    writeLedgerFile(target, previous.owner !== undefined ? { ...row, owner: previous.owner } : row);
  }
}

export function canArchiveOperation(row, taskSettled = () => false) {
  if (row?.name === 'transfer_file' && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(row.current_transfer?.state))
    return true;
  if (!row || taskOperations.has(row.name) || ['STARTED', 'UNKNOWN'].includes(row.state)) return false;
  if (settled.has(row.state) || ['SUCCEEDED', 'BLOCKED'].includes(row.state)) return true;
  return false;
}

export function archiveOperationReceipt(id, row, taskSettled) {
  if (rustHostJournal()) return false;
  const root = storageRoot();
  if (root && fs.existsSync(pathFor('operation', id, root)) || !canArchiveOperation(row, taskSettled)) return false;
  const active = opPath(id);
  const archive = opArchivePath(id);
  validReceipt(row, id);
  mkdir(archive);
  // Preserve the complete historical return value and publish the compact ID fence before deleting active data.
  try { fs.linkSync(active, archive + '.receipt'); }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    if (error.code !== 'EEXIST') throw error;
    const old = validReceipt(read(archive + '.receipt'), id);
    if (JSON.stringify(old) !== JSON.stringify(row) && !matchesLegacyArchivedOperation(row, old)) invalid();
  }
  writeLedgerFile(archive, idempotency(row));
  fs.unlinkSync(active);
  return true;
}

function validBinding(row) {
  if (!object(row) || !operationId.test(row.id) || !hex.test(row.fingerprint)) invalid();
  if (row.window_id !== undefined && (typeof row.window_id !== 'string' || !row.window_id.length
      || row.window_id.length > 2048 || row.window_id.includes('\0'))) invalid();
  return row;
}

export function readLegacyClientRequestBinding(file) {
  const name = path.basename(file);
  if (!hex.test(name)) invalid();
  try { return validBinding(read(file)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return validBinding(read(byShard(bindingArchive, name)));
}

export function readClientRequestBinding(file, root) {
  const name = path.basename(file);
  if (!hex.test(name)) invalid();
  if (root === undefined) root = storageRoot();
  const migrated = root && diskRecord(pathFor('binding', name, root));
  return migrated ? validBinding(migrated.row) : readLegacyClientRequestBinding(file);
}

export function archiveClientRequestBinding(file, operation, taskSettled) {
  if (rustHostJournal()) return false;
  if (!canArchiveOperation(operation, taskSettled)) return false;
  const name = path.basename(file);
  if (!hex.test(name)) invalid();
  let row;
  try { row = validBinding(read(file)); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (row.id !== operation.id) invalid();
  const archive = byShard(bindingArchive, name);
  mkdir(archive);
  writeLedgerFile(archive, row);
  fs.unlinkSync(file);
  return true;
}

export async function archiveOperationHistory(taskSettled, report) {
  const result = { operations: 0, bindings: 0, invalid: 0 };
  if (rustHostJournal()) return result;
  async function sweep(directory, valid, action, key) {
    let entries;
    try { entries = await fs.promises.opendir(directory); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for await (const entry of entries) {
      if (!entry.isFile() || !valid(entry.name)) continue;
      try { if (action(entry.name)) result[key]++; }
      catch (error) { if (error.code !== 'ENOENT') { result.invalid++; report?.(entry.name, fileReadReason(error)); } }
    }
  }
  await sweep(activeOperations, name => name.endsWith('.json') && operationId.test(name.slice(0,-5)), name => {
    const id = name.slice(0,-5);
    const row = validReceipt(read(opPath(id)), id);
    return archiveOperationReceipt(id, row, taskSettled);
  }, 'operations');
  await sweep(REQUEST_BINDING_DIR, name => hex.test(name), name => {
    const file = path.join(REQUEST_BINDING_DIR, name);
    const row = validBinding(read(file));
    return archiveClientRequestBinding(file, readOperationRecord(row.id), taskSettled);
  }, 'bindings');
  return result;
}

// Bindings are opaque stable digests, never paths supplied by an entrypoint.
function requestBindingFile(id) {
  if (!hex.test(id)) invalid();
  return path.join(REQUEST_BINDING_DIR, id);
}

export function getRequestKey(id) {
  return readClientRequestBinding(requestBindingFile(id));
}

export function createRequestKey(id, record) {
  if (rustHostJournal()) throw Error('kernel_unavailable');
  validBinding(record);
  publishLedgerRecord(requestBindingFile(id), record, true);
}

export function archiveRequestKey(id, operation) {
  return archiveClientRequestBinding(requestBindingFile(id), operation);
}
