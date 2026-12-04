import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { agyExecutable } from './launcher.mjs';
import { agyError } from './client.mjs';

const execute = promisify(execFile);
export async function agyModels(directory) {
  const { file } = await agyExecutable();
  const { stdout } = await execute(file, ['models'], { cwd: directory, env: process.env, timeout: 10000, maxBuffer: 128 * 1024 })
    .catch(cause => { throw agyError('temporarily_unavailable', 'agy_model_catalog_unavailable', cause); });
  const groups = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    const [, id, effort, label] = /^([\w.-]+?)(?:-(low|medium|high|xhigh|max))?(?:\s{2,}|\t)(.+)$/.exec(line.trim()) || [];
    if (!id) continue;
    const row = groups.get(id) || { id, label: label.replace(/ \((?:Low|Medium|High|XHigh|Max)\)$/i, ''), efforts: [] };
    if (effort) row.efforts.push(effort);
    groups.set(id, row);
  }
  return [...groups.values()];
}
