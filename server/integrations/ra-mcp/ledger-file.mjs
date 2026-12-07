import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeWindowsMcpRecord } from './platform/windows.mjs';

export function writeLedgerFile(target, row, create = false) {
  const tmp = target + '.' + randomUUID() + '.tmp';
  const json = JSON.stringify(row);
  if (process.platform === 'win32') return writeWindowsMcpRecord(tmp, target, json, create);
  try {
    fs.writeFileSync(tmp, json, { flag: 'wx', mode: 0o600 });
    if (create) fs.linkSync(tmp, target);
    else fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function syncLedgerPath(target) {
  const descriptor = fs.openSync(target, 'r');
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

export function syncLedgerDirectory(directory) {
  if (process.platform !== 'win32') syncLedgerPath(directory);
}

export function publishLedgerRecord(target, row, create = false) {
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return writeLedgerFile(target, row, create);
  const tmp = target + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(row), { flag: 'wx', mode: 0o600 });
    syncLedgerPath(tmp);
    if (create) fs.linkSync(tmp, target);
    else fs.renameSync(tmp, target);
    syncLedgerDirectory(directory);
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function fileReadReason(error) {
  return error instanceof SyntaxError ? 'invalid_json' : error.code || 'unreadable_record';
}
