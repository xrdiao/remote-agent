import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { publishLedgerRecord, writeLedgerFile } from '../integrations/ra-mcp/ledger-file.mjs';

import { currentCoreDatabase } from './database.mjs';
import { assertTaskTransition } from './task-state.mjs';

export const ledgerDirectory = path.join(homedir(), '.agent-remote');
export const legacyTaskDirectory = process.env.RA_MCP_TASKS_DIR || path.join(ledgerDirectory, 'ra-mcp-tasks-v1');
const operationDirectory = path.join(ledgerDirectory, 'ra-mcp-operations');
const bindingDirectory = path.join(ledgerDirectory, 'ra-mcp-request-ids-v2');
export const gatePath = path.join(ledgerDirectory, 'kernel-cutover-v1.json');
export const taskIdPattern = /^[0-9a-f-]{36}$/;
export const operationIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const bindingIdPattern = /^[a-f0-9]{64}$/;
const storeGeneration = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const taskOperations = new Set(['create_task', 'submit_task', 'retry_task', 'start_task',
  'cancel_task', 'approve_task', 'reconcile_task']);
const segments = { task: 'tasks', operation: 'operations', binding: 'requests' };
const legacy = { task: legacyTaskDirectory, operation: operationDirectory, binding: bindingDirectory };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
let liveRoot;

export function storageRoot() {
  return liveRoot ??= readStorageRoot();
}

function readStorageRoot() {
  // The existing pointer selects the ledger directory. The old writer mode
  // has no bearing on which process is allowed to open it.
  const generation = diskRecord(gatePath)?.row.storage_generation;
  if (generation === undefined) return undefined;
  if (!storeGeneration.test(generation)) throw Error('invalid_ledger_storage_generation');
  return path.join(ledgerDirectory, 'kernel-ledger-v1', generation);
}

export function recordDirectory(kind, root) {
  if (!Object.hasOwn(segments, kind)) throw Error('invalid_ledger_identity');
  return root ? path.join(root, segments[kind]) : legacy[kind];
}

export function pathFor(kind, id, root = storageRoot()) {
  const pattern = { task: taskIdPattern, operation: operationIdPattern, binding: bindingIdPattern }[kind];
  if (!pattern?.test || typeof id !== 'string' || !pattern.test(id)) throw Error('invalid_ledger_identity');
  return path.join(recordDirectory(kind, root), kind === 'binding' ? id : id + '.json');
}

export const legacyPathFor = (kind, id) => pathFor(kind, id, null);
export const taskDirectory = (root = storageRoot()) => recordDirectory('task', root);

export function diskRecord(file) {
  let bytes;
  try { bytes = fs.readFileSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return { row: JSON.parse(bytes), revision: digest(bytes) };
}

export function writeTaskBinding(id, row) {
  const db = currentCoreDatabase();
  if (db) return db.putRequestKey(id, row);
  const root = storageRoot();
  publishLedgerRecord(pathFor('binding', id, root), { ...row, ...(root && { owner: 'kernel' }) }, true);
}

export function writeTaskRecord(id, row, create) {
  const db = currentCoreDatabase();
  const root = db ? undefined : storageRoot();
  const file = db ? undefined : pathFor('task', id, root);
  const previous = create ? undefined : (db ? db.task(id) : diskRecord(file))?.row;
  if (!create && !previous) throw Error('ledger_record_missing');
  if (previous && ['task_id', 'device', 'prompt', 'project', 'app', 'operation_id'].some(key => previous[key] !== row[key]))
    throw Error('ledger_identity_changed');
  assertTaskTransition(previous, row);
  if (create && (db || root) && row.operation_id) {
    const parent = db ? db.operation(row.operation_id) : diskRecord(pathFor('operation', row.operation_id, root))?.row;
    if (!parent || parent.device !== row.device || parent.task_id !== id || parent.hash !== row.operation_input_sha256)
      throw Error('kernel_task_operation_missing');
  }
  if (db) return db.putTask(id, row, { create });
  const fence = row.dispatch_boundary, prior = previous?.dispatch_boundary;
  const durable = create || ['creating', 'submitting'].includes(fence?.phase)
    && (fence.phase !== prior?.phase || fence.message_id !== prior?.message_id);
  // Keep the old record layout so code-only rollback can reopen the same store.
  const value = create && root ? { ...row, owner: 'kernel' } : row;
  if (durable) publishLedgerRecord(file, value, create);
  else writeLedgerFile(file, value);
}

export function listLedger(kind, root = storageRoot()) {
  const directory = recordDirectory(kind, root);
  const [names, ext] = { task: [taskIdPattern, '.json'], operation: [operationIdPattern, '.json'],
    binding: [bindingIdPattern, ''] }[kind];
  let files;
  try { files = fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return files.filter(entry => entry.isFile() && entry.name.endsWith(ext)
    && names.test(ext ? entry.name.slice(0, -ext.length) : entry.name))
    .map(entry => ({ kind, id: ext ? entry.name.slice(0, -ext.length) : entry.name,
      ...diskRecord(path.join(directory, entry.name)) })).filter(entry => entry.row);
}
