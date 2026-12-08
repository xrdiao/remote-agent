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
