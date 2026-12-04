import { constants } from 'node:fs';
import { access, lstat, open, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskAdapterError } from '../contract.mjs';

const unavailable = code => new TaskAdapterError('temporarily_unavailable', code);

export async function agyExecutable({ env = process.env, home = os.homedir() } = {}) {
  const override = env.RA_AGY_BIN;
  if (override !== undefined && !path.isAbsolute(override)) throw unavailable('agy_wrapper_path_invalid');
  // Reject both an explicit installation target and a PATH alias resolving
  // into the installation directory, before considering executable permissions.
  const installation = path.join(home, '.local', 'opt', 'agy');
  const installed = name => name === installation || name.startsWith(installation + path.sep);
  const candidates = override !== undefined ? [override] : [...new Set([
    ...(env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir)),
    path.join(home, '.local', 'bin'),
  ])].map(dir => path.join(dir, 'agy'));
  for (const file of candidates) {
    if (installed(path.normalize(file))) throw unavailable('agy_wrapper_bypass_refused');
    try { await lstat(file); }
    catch (error) {
      if (override === undefined && ['ENOENT', 'ENOTDIR'].includes(error.code)) continue;
      throw unavailable('agy_wrapper_unavailable');
    }
    let resolved;
    try { resolved = await realpath(file); }
    catch { throw unavailable('agy_wrapper_unavailable'); }
    if (installed(resolved)) throw unavailable('agy_wrapper_bypass_refused');
    let handle;
    try {
      await access(file, constants.X_OK);
      handle = await open(file, 'r');
      if (!(await handle.stat()).isFile()) throw unavailable('agy_wrapper_unavailable');
      const header = Buffer.alloc(2);
      await handle.read(header, 0, header.length, 0);
      if (header.toString() !== '#!') throw unavailable('agy_wrapper_required');
    } catch (error) {
      if (error instanceof TaskAdapterError) throw error;
      throw unavailable('agy_wrapper_unavailable');
    } finally { await handle?.close(); }
    return { file, protected: true };
  }
  throw unavailable('agy_wrapper_unavailable');
}
