import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { commitRustJournal } from './rust-journal-commit.mjs';
import { currentCoreDatabase } from './database.mjs';
import { readPeerFile, writePeerFile } from '../peer/access.mjs';

const name = 'peer-native-requests.json';
const source = 'peer-native';
const idFor = key => createHash('sha256').update(source + '\0' + key).digest('hex');

function recordFor(key, job) {
  if (!job || typeof job.grant !== 'string' || typeof job.id !== 'string' ||
      key !== job.grant + ':' + job.id || typeof job.phase !== 'string') throw Error('invalid_peer_native_journal');
  return { id: idFor(key), key, device: job.grant, source, state: job.terminal?.state || job.phase, job };
}

export async function loadRustPeerJobs(runtime) {
  const records = await runtime.request('operation_scan_external', { source });
  return Object.fromEntries(records.map(({ key, job }) => [key, job]));
}

let rust;

export async function installRustPeerJournal(runtime) {
  const rows = await loadRustPeerJobs(runtime);
  const journal = { runtime, rows, tail: Promise.resolve(), error: null };
  rust = journal;
  return () => { if (rust === journal) rust = undefined; };
}

export const hasRustPeerJournal = () => Boolean(rust);

export function readPeerNativeJournal() {
  if (rust) {
    if (rust.error) throw rust.error;
    return { ...rust.rows };
  }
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
      const saved = recordFor(key, job);
      const id = saved.id;
      const previous = db.operation(id);
      if (previous?.source && previous.source !== source) throw Error('operation_id_conflict');
      if (!previous || JSON.stringify(previous.job) !== JSON.stringify(job)) db.putOperation(id, saved, !previous);
    }
  });
}

export function persistPeerNativeJournal(rows) {
  if (rust) {
    const journal = rust;
    if (journal.error) throw journal.error;
    const changes = Object.entries(rows).flatMap(([key, job]) => {
      const previous = journal.rows[key] || null;
      if (JSON.stringify(previous) === JSON.stringify(job)) return [];
      const record = recordFor(key, job);
      const expected = previous && recordFor(key, previous);
      return [{ record, expected, ...(job.threadId && job.threadId !== previous?.threadId && job.phase === 'open'
        && { unoccupied_session: { app: 'opencode', thread_id: job.threadId } }) }];
    });
    if (!changes.length) return journal.tail;
    for (const { record } of changes) journal.rows[record.key] = record.job;
    journal.tail = journal.tail.then(() => commitRustJournal(journal.runtime, 'operation_cas_external', { source, changes })).catch(error => {
      if (error.code === 'external_operation_revision_conflict') {
        error = Object.assign(Error('peer_native_revision_conflict'), { code: 'peer_native_revision_conflict' });
      }
      journal.error = error;
      throw error;
    });
    return journal.tail;
  }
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
