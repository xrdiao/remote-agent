import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { data, device, home, id, seed } from './fixtures/kernel-daemon.mjs';
import { gatePath, pathFor, storageRoot, taskDirectory, writeTaskRecord } from '../../server/kernel/ledger.mjs';
import { createTaskStore } from '../../server/integrations/ra-mcp/task-store.mjs';
import { readOperationRecord, readClientRequestBinding } from '../../server/integrations/ra-mcp/operation-archive.mjs';
import { unknownArchivePath } from '../../lib/task-retention.mjs';

test('the previous generation pointer, archive and request key survive the move into one process', () => {
  const root = path.join(data, 'kernel-ledger-v1', id(99));
  const gate = seed(gatePath, { mode: 'kernel', storage_generation: id(99), cutover_at: 10 });
  assert.equal(storageRoot(), root);
  const row = { device, app: 'opencode', project: home, prompt: 'fixture', task_id: id(1), state: 'RUNNING',
    operation_id: id(3), native_message_id: 'msg_legacy', created: 1, updated: 2 };
  const live = pathFor('task', row.task_id, root);
  seed(live, row);
  const archived = unknownArchivePath(taskDirectory(), id(2));
  const archivedBytes = seed(archived, { ...row, task_id: id(2), state: 'UNKNOWN' });
  const legacy = pathFor('operation', id(3), null);
  const receipt = { id: id(3), device, name: 'submit_task', state: 'UNKNOWN', hash: 'b'.repeat(64), task_id: row.task_id };
  const prior = seed(legacy, receipt);
  const binding = pathFor('binding', 'a'.repeat(64), null);
  seed(binding, { id: id(3), fingerprint: 'd'.repeat(64) });
  const store = createTaskStore(taskDirectory(), { resolveScope: value => value, attentionFor: () => null });
  assert.equal(store.lookup(id(2)).archived, true);
  assert.equal(readOperationRecord(id(3)).task_id, row.task_id);
  assert.equal(readClientRequestBinding(binding).id, id(3));
  writeTaskRecord(row.task_id, { ...row, state: 'COMPLETED' });
  assert.equal(store.read(row.task_id).native_message_id, 'msg_legacy');
  assert.equal(store.read(row.task_id).state, 'COMPLETED');
  assert.equal(fs.readFileSync(legacy, 'utf8'), prior);
  assert.equal(fs.readFileSync(archived, 'utf8'), archivedBytes);
  assert.equal(fs.readFileSync(gatePath, 'utf8'), gate);
});
