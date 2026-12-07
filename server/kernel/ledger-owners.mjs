import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { writeLedgerFile } from '../integrations/ra-mcp/ledger-file.mjs';

export const ledgerDirectory = path.join(homedir(), '.agent-remote');
const taskDirectory = process.env.RA_MCP_TASKS_DIR || path.join(ledgerDirectory, 'ra-mcp-tasks-v1');
const operationDirectory = path.join(ledgerDirectory, 'ra-mcp-operations');
const bindingDirectory = path.join(ledgerDirectory, 'ra-mcp-request-ids-v2');
export const gatePath = path.join(ledgerDirectory, 'kernel-cutover-v1.json');
export const taskIdPattern = /^[0-9a-f-]{36}$/;
export const operationIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const bindingIdPattern = /^[a-f0-9]{64}$/;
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

export function pathFor(kind, id) {
  if (typeof id !== 'string') throw Error('invalid_ledger_identity');
  if (kind === 'task' && taskIdPattern.test(id)) return path.join(taskDirectory, id + '.json');
  if (kind === 'operation' && operationIdPattern.test(id)) return path.join(operationDirectory, id + '.json');
  if (kind === 'binding' && bindingIdPattern.test(id)) return path.join(bindingDirectory, id);
  throw Error('invalid_ledger_identity');
}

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
  writeLedgerFile(gatePath, gate);
}

export function assertRecordOwner(kind, id, actor, row, previous, create) {
  if (ownerOf(row) !== actor || previous && ownerOf(previous.row) !== actor) ownerViolation(kind, id, actor);
  if (create && previous) throw Object.assign(Error('ledger_already_exists'), { code: 'EEXIST' });
  if (!create && !previous) throw Error('ledger_record_missing');
}

export function writeLocalRecord(file, kind, id, row, create) {
  const previous = diskRecord(file);
  if (ownerOf(row) !== 'relay' || previous && ownerOf(previous.row) !== 'relay') ownerViolation(kind, id, 'relay');
  if (previous?.row.kernel_rollback && currentGate().mode === 'rollback') throw Error('kernel_unavailable');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeLedgerFile(file, row, create);
}

export function listLedger(kind) {
  const shape = { task: [taskDirectory, taskIdPattern, '.json'], operation: [operationDirectory, operationIdPattern, '.json'],
    binding: [bindingDirectory, bindingIdPattern, ''] }[kind];
  if (!shape) throw Error('invalid_ledger_identity');
  const [directory, names, ext] = shape;
  let files;
  try { files = fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return files.filter(entry => entry.isFile() && entry.name.endsWith(ext)
    && names.test(ext ? entry.name.slice(0, -ext.length) : entry.name))
    .map(entry => ({ kind, id: ext ? entry.name.slice(0, -ext.length) : entry.name,
      ...diskRecord(path.join(directory, entry.name)) })).filter(entry => entry.row);
}
