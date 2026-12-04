import { constants } from 'node:fs';
import { access, open, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskAdapterError } from '../contract.mjs';

export async function agyExecutable({ env = process.env, home = os.homedir() } = {}) {
  const override = env.RA_AGY_BIN;
  const protectedPath = override !== undefined;
  const unavailable = code => Object.assign(new TaskAdapterError('temporarily_unavailable', code), { protected: protectedPath });
  if (protectedPath && !path.isAbsolute(override)) throw unavailable('agy_wrapper_path_invalid');
  // This private installation is the target of a protective wrapper, never a fallback.
  const installation = path.join(home, '.local', 'opt', 'agy');
  const installed = name => name === installation || name.startsWith(installation + path.sep);
  const candidates = protectedPath ? [override] : [...new Set([
    ...(env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir)),
    path.join(home, '.local', 'bin'),
  ])].map(dir => path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'));
  for (const file of candidates) {
    if (installed(path.normalize(file))) throw unavailable('agy_wrapper_bypass_refused');
    const resolved = await realpath(file).catch(() => null);
    if (!resolved) continue;
    if (installed(resolved)) throw unavailable('agy_wrapper_bypass_refused');
    const executable = await access(file, constants.X_OK).then(() => stat(file)).catch(() => null);
    if (!executable?.isFile()) continue;
    if (protectedPath) {
      let handle;
      try {
        handle = await open(file, 'r');
        const header = Buffer.alloc(2);
        await handle.read(header, 0, header.length, 0);
        if (header.toString() !== '#!') throw unavailable('agy_wrapper_required');
      } catch (error) {
        if (error instanceof TaskAdapterError) throw error;
        throw unavailable('agy_wrapper_unavailable');
      } finally { await handle?.close(); }
    }
    return { file, protected: protectedPath };
  }
  throw unavailable(protectedPath ? 'agy_wrapper_unavailable' : 'agy_cli_unavailable');
}
