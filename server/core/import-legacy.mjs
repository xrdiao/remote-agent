import fs from 'node:fs';
import path from 'node:path';
import { coreDatabaseImported, LegacyCoreImportDatabase } from './legacy-import-database.mjs';
import { bindingIdPattern, diskRecord, legacyTaskDirectory, operationIdPattern, pathFor,
  recordDirectory, storageRoot, taskIdPattern } from './ledger.mjs';
import { readLegacyArchivedOperationRecord, readLegacyClientRequestBinding } from './operation-archive.mjs';
import { UNKNOWN_ARCHIVE } from './legacy-task-retention.mjs';
import { taskAgentIds } from '../agents/definitions.mjs';
import { importFusionStore } from './fusion-store.mjs';
import { importPeerNativeJournal } from './peer-ledger.mjs';
import { importWorkspaceJournal } from './workspace-journal.mjs';
import { taskStates } from './task-state.mjs';

function children(directory) {
  try { return fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function files(directory) {
  return children(directory).filter(entry => entry.isFile()).map(({ name }) => name);
}

function shards(directory) {
  return children(directory).filter(entry => entry.isDirectory() && /^[a-f0-9]{2}$/.test(entry.name))
    .flatMap(({ name }) => files(path.join(directory, name)));
}

function idOf(name, pattern, suffix) {
  if (suffix && !name.endsWith(suffix)) return;
  const id = suffix ? name.slice(0, -suffix.length) : name;
  if (pattern.test(id)) return id;
}

const digestPattern = /^[a-f0-9]{64}$/;
function importRecords(db, kind, candidates, parse, insert) {
  const seen = new Set();
  for (const [id, source] of candidates) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    let row;
    try { row = parse(id, source); }
    catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== 'ENOENT' &&
          !['invalid_legacy_record', 'operation_receipt_unconfirmed'].includes(error.message)) throw error;
      db.issue(kind, id, 'invalid_' + kind + '_record');
      continue;
    }
    if (row) insert(id, row, source);
  }
}

export function importLegacyLedger(db, directory) {
  if (db.metadata('legacy_ledger_v1') !== undefined) return;
  const root = storageRoot();
  const hot = root ? recordDirectory('task', root) : legacyTaskDirectory;
  const archived = path.join(hot, UNKNOWN_ARCHIVE);
  const tasks = [hot, archived].flatMap(source => files(source)
    .map(name => [idOf(name, taskIdPattern, '.json'), source]));
  importRecords(db, 'task', tasks, (id, source) => {
    const row = diskRecord(path.join(source, id + '.json'))?.row;
    if (!row || row.task_id !== id || typeof row.device !== 'string' || typeof row.prompt !== 'string' ||
        typeof row.project !== 'string' || !taskAgentIds.includes(row.app) || !taskStates.has(row.state) ||
        source === archived && row.state !== 'UNKNOWN') throw Error('invalid_legacy_record');
    return row;
  }, (id, row, source) => db.putTask(id, row, { archived: source === archived }));

  for (const [kind, pattern, ext, archive] of [
    ['operation', operationIdPattern, '.json', 'ra-mcp-operations-archive-v1'],
    ['binding', bindingIdPattern, '', 'ra-mcp-request-ids-archive-v2'],
  ]) {
    const candidates = [root, null].filter((value, index) => value || index === 1)
      .flatMap(source => files(recordDirectory(kind, source)).map(name => [idOf(name, pattern, ext), source]));
    const cold = path.join(directory, archive);
    const coldIds = shards(cold).map(name => kind === 'operation'
      ? idOf(name.replace(/\.receipt$/, ''), pattern, ext) : idOf(name, pattern, ext));
    importRecords(db, kind, [...candidates, ...coldIds.map(id => [id, cold])], (id, source) => {
      const row = source !== cold ? diskRecord(pathFor(kind, id, source))?.row
        : kind === 'operation' ? readLegacyArchivedOperationRecord(id)
          : readLegacyClientRequestBinding(pathFor('binding', id, null));
      if (kind === 'operation') {
        if (row?.id !== id || typeof row.name !== 'string' || typeof row.device !== 'string' ||
            typeof row.state !== 'string' || !digestPattern.test(row.hash)) throw Error('invalid_legacy_record');
      } else if (!operationIdPattern.test(row?.id) || !digestPattern.test(row.fingerprint)) throw Error('invalid_legacy_record');
      return row;
    }, (id, row) => kind === 'operation' ? db.putOperation(id, row, true) : db.putRequestKey(id, row));
  }
  db.setMetadata('legacy_ledger_v1', JSON.stringify({ imported_at: Date.now(), generation: root ? path.basename(root) : null }));
}

const startCoreDatabase = directory => new LegacyCoreImportDatabase(directory, db => {
  importLegacyLedger(db, directory);
  importFusionStore(db, directory);
  importPeerNativeJournal(db, directory);
  importWorkspaceJournal(db, directory);
});


export function prepareRustCoreDatabase(directory) {
  const markers = ['legacy_ledger_v1', 'legacy_fusion_v2', 'legacy_peer_native_v1', 'legacy_workspace_journal_v1'];
  if (!coreDatabaseImported(directory, markers)) startCoreDatabase(directory).close();
}
