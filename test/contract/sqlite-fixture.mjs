import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { taskEventId, taskOutbox } from '../../server/core/task-outbox.mjs';

const sql = file => fs.readFileSync(new URL('../../server/core/' + file, import.meta.url), 'utf8');
const json = value => JSON.stringify(value);
const digest = value => createHash('sha256').update(json(value)).digest('hex');

export function seedExistingLedger(directory, seed) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(directory, 'core.sqlite'));
  const insert = (table, values) => {
    const parameters = values.map(() => '?').join(', ');
    db.prepare('INSERT INTO ' + table + ' VALUES (' + parameters + ') ON CONFLICT DO NOTHING').run(...values);
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('PRAGMA application_id').get().application_id === 0) {
      db.exec('PRAGMA application_id = 0x52414332; PRAGMA user_version = 1;');
      db.exec(sql('schema.sql'));
      db.exec(sql('workspace-schema.sql'));
    }
    seed({
      task(row, archived = false) {
        insert('tasks', [row.task_id, row.device, row.app, row.state, Number(archived), json(row)]);
        if (row.thread_id) {
          const identity = [row.app, row.transport || '', row.project, row.window_id || '', row.thread_id];
          insert('sessions', [digest(identity), json({ app: identity[0], transport: identity[1], project: identity[2],
            window_id: identity[3], thread_id: identity[4] })]);
        }
        for (const interaction of [row.pending, row.interactions].flat().filter(Boolean)) {
          const key = interaction.native_request_id || interaction.request_id || interaction.requestId || interaction.id;
          if (key) insert('interactions', [row.task_id, key, json(interaction)]);
        }
        for (const event of taskOutbox(row)) db.prepare('INSERT INTO outbox(id,task_id,payload) VALUES(?,?,?) ON CONFLICT DO NOTHING').run(taskEventId(event), row.task_id, json(event));
      },
      operation(row) { insert('operations', [row.id, row.device, row.source || 'mcp', row.state, json(row)]); },
      binding(key, row) { insert('request_keys', [key, json(row)]); },
      fusion(run) {
        insert('fusion_runs', [digest([run.deviceId, run.id]), json(run)]);
        insert('core_metadata', ['fusion_owner:' + run.deviceId, run.id]);
      },
      peer(job) {
        const source = 'peer-native', key = job.grant + ':' + job.id;
        const id = createHash('sha256').update(source + '\0' + key).digest('hex');
        const row = { id, key, device: job.grant, source, state: job.terminal?.state || job.phase, job };
        insert('operations', [id, row.device, source, row.state, json(row)]);
      },
      activation(values) { insert('workspace_activations', values); },
      workspaceOperation(values) { insert('workspace_operations', values); },
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally { db.close(); }
}
