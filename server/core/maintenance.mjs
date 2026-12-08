import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export { planRetention, runRetentionCli } from './data-retention.mjs';

const active = new Set(['STARTING', 'CREATED', 'SUBMITTING', 'ACKNOWLEDGED', 'RUNNING', 'WAITING']);

export function readActiveTasks(directory) {
  return fs.readdirSync(directory).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).flatMap(name => {
    const task = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
    if (typeof task.state !== 'string' || task.task_id !== name.slice(0, -5)) throw Error('invalid ledger row');
    return active.has(task.state) ? [{ task_id: task.task_id, state: task.state }] : [];
  });
}

export function activeTasksForProcess(pid, home) {
  const environment = fs.readFileSync('/proc/' + pid + '/environ', 'utf8');
  const override = environment.split('\0').find(entry => entry.startsWith('RA_MCP_TASKS_DIR='));
  const dir = override ? override.slice('RA_MCP_TASKS_DIR='.length) : path.join(home, '.agent-remote/ra-mcp-tasks-v1');
  if (!path.isAbsolute(dir)) throw Error('relay ledger directory must be absolute');
  const file = path.join(home, '.agent-remote', 'core.sqlite');
  if (fs.existsSync(file)) return withReadOnlyDatabase(file, db => db.prepare(
    "SELECT id AS task_id, state FROM tasks WHERE archived = 0 AND state IN ('STARTING','CREATED','SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING')"
  ).all());
  return readActiveTasks(dir);
}


function withReadOnlyDatabase(file, read) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA application_id').get().application_id !== 0x52414332)
      throw Error('invalid_core_database_identity');
    return read(db);
  } finally { db.close(); }
}

export function readFusionAcceptanceRecord(directory, shard) {
  if (!/^[a-f0-9]{64}\.json$/.test(shard)) throw Error('invalid_fusion_shard_id');
  const file = path.join(directory, 'core.sqlite');
  if (fs.existsSync(file)) return withReadOnlyDatabase(file, db => {
    const key = shard.slice(0, -5);
    const hasDocuments = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='documents'").get();
    const row = hasDocuments
      ? db.prepare("SELECT payload FROM documents WHERE collection='workbench-v2' AND key=?").get(key)
      : db.prepare('SELECT payload FROM fusion_runs WHERE id = ?').get(key);
    if (!row) throw Error('fusion_run_not_found');
    return JSON.parse(row.payload);
  });
  return JSON.parse(fs.readFileSync(path.join(directory, 'fusion.json.runs', shard), 'utf8')).run;
}
