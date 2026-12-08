import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { digestId, hash, RaCoreError, workspaceActions } from './workspace-contract.mjs';

const load = createRequire(import.meta.url);
const applicationId = 0x52414331;

const schema = `
  CREATE TABLE workspace_metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
  INSERT INTO workspace_metadata VALUES ('admission_floor', 0);
  CREATE TABLE workspace_activations (
    id TEXT PRIMARY KEY, device TEXT NOT NULL, origin TEXT NOT NULL, node TEXT NOT NULL, workspace TEXT NOT NULL,
    binding_key TEXT NOT NULL, actions TEXT NOT NULL, verified_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    max_uses INTEGER NOT NULL CHECK(max_uses BETWEEN 1 AND 100), uses INTEGER NOT NULL CHECK(uses BETWEEN 0 AND max_uses),
    revoked_at INTEGER, UNIQUE(device, origin, node, workspace)
  ) STRICT;
  CREATE TABLE workspace_operations (
    device TEXT NOT NULL, origin TEXT NOT NULL, id TEXT NOT NULL, computer TEXT NOT NULL, app TEXT NOT NULL,
    thread TEXT NOT NULL, project TEXT, node TEXT NOT NULL, workspace TEXT NOT NULL, activation TEXT NOT NULL,
    action TEXT NOT NULL, request_hash TEXT NOT NULL, artifact_path TEXT,
    use_number INTEGER NOT NULL, use_limit INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('RESERVED', 'STARTED', 'SUCCEEDED', 'FAILED', 'UNKNOWN')),
    reserved_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
    error_code TEXT, peer_status INTEGER, result TEXT,
    PRIMARY KEY(device, origin, id)
  ) STRICT;
  CREATE INDEX workspace_operations_by_origin ON workspace_operations(device, origin, reserved_at DESC, id DESC);
`;

const keys = row => [row.device, row.origin, row.id];
const storageError = () => new RaCoreError(503, 'journal_unavailable');

export function activationView(row, now) {
  const actions = JSON.parse(row.actions);
  if (!Array.isArray(actions) || !actions.length || actions.some(action => !workspaceActions.includes(action)) || !digestId(row.binding_key))
    throw storageError();
  const state = row.revoked_at !== null ? 'revoked' : row.expires_at <= now ? 'expired' : row.uses >= row.max_uses ? 'exhausted' : 'active';
  return { id: row.id, originId: row.origin, nodeId: row.node, workspaceId: row.workspace, actions, state,
    grantVerifiedAt: row.verified_at, expiresAt: row.expires_at, maxUses: row.max_uses, uses: row.uses, revokedAt: row.revoked_at };
}

function resultView(json) {
  if (!json) return null;
  const result = JSON.parse(json);
  const summary = {};
  for (const key of ['size', 'entryCount', 'exitCode']) if (Number.isSafeInteger(result[key])) summary[key] = result[key];
  for (const key of ['sent', 'closed', 'exited', 'truncated']) if (typeof result[key] === 'boolean') summary[key] = result[key];
  return summary;
}

export function operationView(row) {
  const origin = { id: row.origin, deviceId: row.device, computerId: row.computer, app: row.app, threadId: row.thread,
    ...(row.project ? { projectId: row.project } : {}) };
  const artifacts = row.artifact_path === null ? [] : [{
    id: hash([...keys(row), row.node, row.workspace]), kind: row.action === 'list-files' ? 'directory' : 'file',
    nodeId: row.node, workspaceId: row.workspace,
  }];
  return { id: row.id, origin, nodeId: row.node, workspaceId: row.workspace, action: row.action, activationId: row.activation,
    state: row.state, reservedAt: row.reserved_at, startedAt: row.started_at, finishedAt: row.finished_at,
    useNumber: row.use_number, useLimit: row.use_limit, artifacts, result: resultView(row.result),
    error: row.error_code, peerStatus: row.peer_status };
}

export function importWorkspaceJournal(database, dataDir) {
  if (database.metadata('legacy_workspace_journal_v1') !== undefined) return;
  database.exec(schema);
  const file = path.join(dataDir, 'ra-core-v1.sqlite');
  const old = fs.lstatSync(file, { throwIfNoEntry: false });
  if (old && !old.isFile()) throw storageError();
  const counts = {};
  if (old) {
    const { DatabaseSync } = load('node:sqlite');
    const legacy = new DatabaseSync(file, { readOnly: true });
    try {
      if (legacy.prepare('PRAGMA application_id').get().application_id !== applicationId ||
          legacy.prepare('PRAGMA user_version').get().user_version !== 1 ||
          legacy.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw storageError();
      const floor = legacy.prepare("SELECT value FROM metadata WHERE key = 'admission_floor'").get()?.value;
      if (!Number.isSafeInteger(floor) || floor < 0) throw storageError();
      database.statement("UPDATE workspace_metadata SET value = ? WHERE key = 'admission_floor'").run(floor);
      for (const table of ['activations', 'operations']) {
        const select = legacy.prepare('SELECT * FROM ' + table);
        const columns = legacy.prepare('PRAGMA table_info(' + table + ')').all().map(column => column.name);
        const insert = database.statement('INSERT INTO workspace_' + table + ' (' + columns.join(',') +
          ') VALUES (' + columns.map(() => '?').join(',') + ')');
        counts[table] = 0;
        for (const row of select.iterate()) {
          insert.run(...columns.map(column => row[column]));
          counts[table]++;
        }
      }
    } finally { legacy.close(); }
  }
  database.setMetadata('legacy_workspace_journal_v1', JSON.stringify(counts));
}
