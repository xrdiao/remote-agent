import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { currentCoreDatabase } from './database.mjs';
import { readPeerFile, writePeerFile } from '../peer/access.mjs';

const name = 'peer-native-requests.json';
const source = 'peer-native';
const idFor = key => createHash('sha256').update(source + '\0' + key).digest('hex');

export function readPeerNativeJournal() {
  const db = currentCoreDatabase();
  if (!db) return readPeerFile(name, {});
  const entries = db.statement('SELECT payload FROM operations WHERE source = ?').all(source)
    .map(({ payload }) => {
      const { key, job } = JSON.parse(payload);
      return [key, job];
    });
  return Object.fromEntries(entries);
}

function storePeerJobs(db, rows) {
  db.transaction(() => {
    for (const [key, job] of Object.entries(rows)) {
      if (!job || typeof job.grant !== 'string' || typeof job.id !== 'string' ||
          key !== job.grant + ':' + job.id || typeof job.phase !== 'string') throw Error('invalid_peer_native_journal');
      const id = idFor(key);
      const previous = db.operation(id);
      const saved = { id, key, device: job.grant, source, state: job.terminal?.state || job.phase, job };
      if (previous?.source && previous.source !== source) throw Error('operation_id_conflict');
      if (!previous || JSON.stringify(previous.job) !== JSON.stringify(job)) db.putOperation(id, saved, !previous);
    }
  });
}

export function persistPeerNativeJournal(rows) {
  const db = currentCoreDatabase();
  if (db) storePeerJobs(db, rows);
  else writePeerFile(name, rows);
}

export function importPeerNativeJournal(db, directory) {
  if (db.metadata('legacy_peer_native_v1') !== undefined) return;
  let rows = {};
  try { rows = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) throw Error('invalid_peer_native_journal');
  storePeerJobs(db, rows);
  db.setMetadata('legacy_peer_native_v1', JSON.stringify({ imported: Object.keys(rows).length }));
}
