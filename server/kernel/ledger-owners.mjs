import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { publishLedgerRecord, writeLedgerFile } from '../integrations/ra-mcp/ledger-file.mjs';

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
const diagnosed = new Set();

export function ownerOf(row) {
  const owner = row?.owner ?? 'relay';
  if (owner !== 'relay' && owner !== 'kernel') throw Error('invalid_ledger_owner');
  return owner;
}

export function ownerViolation(kind, id, actor) {
  const key = JSON.stringify([kind, id, actor]);
  if (!diagnosed.has(key)) {
    if (diagnosed.size >= 1024) diagnosed.delete(diagnosed.values().next().value);
    diagnosed.add(key);
    console.warn(JSON.stringify({ event: 'kernel_owner_write_rejected', kind, id, actor }));
  }
  throw Error('ledger_owner_mismatch');
}

export function storageRoot(gate = currentGate()) {
  const generation = gate.storage_generation;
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

export function currentGate() {
  const tracker = diskRecord(gatePath)?.row;
  if (!tracker) return { mode: 'relay' };
  if (!['relay', 'paused', 'kernel', 'rollback'].includes(tracker.mode)) throw Error('invalid_cutover_state');
  return tracker;
}

export function b2Enabled() {
  return process.env.RA_KERNEL_B2 === '1' || fs.existsSync(gatePath);
}

export function commitGate(gate) {
  fs.mkdirSync(ledgerDirectory, { recursive: true, mode: 0o700 });
  publishLedgerRecord(gatePath, gate);
}

export function assertRecordOwner(kind, id, actor, row, previous, create) {
  if (ownerOf(row) !== actor || previous && ownerOf(previous.row) !== actor) ownerViolation(kind, id, actor);
  if (create && previous) throw Object.assign(Error('ledger_already_exists'), { code: 'EEXIST' });
  if (!create && !previous) throw Error('ledger_record_missing');
}

export function writeLocalRecord(file, kind, id, row, create) {
  const gate = currentGate();
  const taskScoped = kind !== 'operation' || taskOperations.has(row.name);
  if (taskScoped && gate.storage_frozen) throw Error('kernel_unavailable');
  if (taskScoped && gate.storage_generation) ownerViolation(kind, id, 'relay');
  const previous = diskRecord(file);
  if (ownerOf(row) !== 'relay' || previous && ownerOf(previous.row) !== 'relay') ownerViolation(kind, id, 'relay');
  if (previous?.row.kernel_rollback && gate.mode === 'rollback') throw Error('kernel_unavailable');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeLedgerFile(file, row, create);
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
