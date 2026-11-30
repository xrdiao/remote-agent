import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from '../../../lib/auth.mjs';

export const transferDirectory = kind => path.join(DATA_DIR, 'transfers', kind);

export function readCheckpoints(directory) {
  let files;
  try { files = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return files.filter(name => name.endsWith('.json')).map(name => [name.slice(0, -5),
    JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))]);
}

export function writeCheckpoint(directory, id, record) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${id}.json`), temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

export function removeCheckpoint(directory, id) {
  fs.rmSync(path.join(directory, `${id}.json`), { force: true });
}
