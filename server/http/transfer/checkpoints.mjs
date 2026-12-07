import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from '../../../lib/auth.mjs';

export const transferDirectory = kind => path.join(DATA_DIR, 'transfers', kind);

export function readCheckpoints(directory, valid) {
  let files;
  try { files = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const records = [];
  for (const name of files) {
    if (!name.endsWith('.json')) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
      if (!record || !valid(record)) throw new Error('invalid checkpoint shape');
      records.push([name.slice(0, -5), record]);
    } catch (error) {
      console.error('[transfer] 续传记录读取失败', path.basename(directory), name,
        error.code || (error instanceof SyntaxError ? 'invalid JSON' : 'invalid checkpoint shape'));
    }
  }
  return records;
}

export function writeCheckpoint(directory, id, record, { durable = false } = {}) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${id}.json`), temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: durable });
    fs.renameSync(temporary, file);
    if (durable) {
      const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
  } finally { fs.rmSync(temporary, { force: true }); }
}

export function removeCheckpoint(directory, id) {
  fs.rmSync(path.join(directory, `${id}.json`), { force: true });
}
