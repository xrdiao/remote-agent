import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const dayMs = 24 * 60 * 60 * 1000;
export const UNKNOWN_ARCHIVE = 'archive-unknown-v1';
export const unknownPolicy = Object.freeze({ maxAgeDays: 90, excessAgeDays: 30, perDevice: 200 });
export const taskFilename = /^[a-f0-9-]{36}\.json$/;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function eligibleUnknown(row, now, rank = 0) {
  const timestamp = Math.max(row?.created || 0, row?.updated || 0, row?.unknown_origin?.at || 0);
  const minAge = rank >= unknownPolicy.perDevice ? unknownPolicy.excessAgeDays : unknownPolicy.maxAgeDays;
  return row?.owner !== 'kernel' && row?.state === 'UNKNOWN' && Number.isSafeInteger(timestamp) && timestamp > 0
    && now - timestamp >= minAge * dayMs
    && row.pending == null && !row.pending_continuation && row.cancel_requested !== true
    && !row.native_queued
    && (!row.outbound_events || Array.isArray(row.outbound_events) && row.outbound_events.every(event =>
      event && Object.keys(event.deliveries || {}).length > 0
      && Object.values(event.deliveries).every(delivery => delivery?.state === 'accepted')));
}

export function unknownArchivePath(directory, id) {
  return path.join(directory, UNKNOWN_ARCHIVE, id + '.json');
}

export function readTaskRows(directory, onError = () => {}) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(file => {
      if (!file.isFile() || !taskFilename.test(file.name)) return [];
      try {
        const source = path.join(directory, file.name);
        const bytes = fs.readFileSync(source);
        const row = JSON.parse(bytes);
        if (row?.task_id + '.json' !== file.name || typeof row?.device !== 'string'
            || typeof row?.state !== 'string' || typeof row?.prompt !== 'string')
          throw Error('invalid task record');
        return [{ row, bytes, source }];
      } catch { onError(file.name); return []; }
    });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

// This runs only from the reviewed, offline maintenance command. A link is a
// create-only publication and permits resuming an interruption before unlink.
export function archiveUnknownFile(directory, id, expected, now, rank) {
  if (!taskFilename.test(id + '.json')) throw Error('invalid task ID');
  const source = path.join(directory, id + '.json');
  const target = unknownArchivePath(directory, id);
  const archive = path.dirname(target);
  const archiveStat = fs.lstatSync(archive, { throwIfNoEntry: false });
  if (archiveStat && !archiveStat.isDirectory()) throw Error('invalid archive directory');
  const sourceStat = fs.lstatSync(source, { throwIfNoEntry: false });
  const stored = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!sourceStat && stored?.isFile() && sha256(fs.readFileSync(target)) === expected) return false;
  if (!sourceStat?.isFile() || stored && !stored.isFile()) throw Error('not a regular task record');
  const bytes = fs.readFileSync(source);
  const row = JSON.parse(bytes);
  if (sha256(bytes) !== expected || row.task_id !== id || !eligibleUnknown(row, now, rank))
    throw Error('task no longer matches reviewed plan');

  fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(archive).isDirectory()) throw Error('invalid archive directory');
  if (stored) {
    if (stored.ino !== sourceStat.ino || stored.dev !== sourceStat.dev) throw Error('different archive already exists');
  } else fs.linkSync(source, target);
  fs.unlinkSync(source);
  return true;
}
