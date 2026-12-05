import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { configuredExecutable } from '../../../../lib/native-executable.mjs';
import { TaskAdapterError } from '../../contract.mjs';
import { agyExecutable } from '../launcher.mjs';

export const desktopError = (code, kind = 'temporarily_unavailable', detail) =>
  Object.assign(new TaskAdapterError(kind, code), detail);

async function resolveExecutable(file) {
  try {
    configuredExecutable('RA_AGY_DESKTOP_BIN', file);
    return await fs.realpath(file);
  } catch {
    return null;
  }
}

export async function agyDesktopExecutable({ env = process.env, home = os.homedir() } = {}) {
  const cliConfigured = env.RA_AGY_BIN !== undefined;
  const override = env.RA_AGY_DESKTOP_BIN;
  const protectedPath = cliConfigured || override !== undefined;
  const fail = code => desktopError(code, 'temporarily_unavailable', { protected: protectedPath });
  const name = 'antigravity';
  if (process.platform === 'win32') throw fail('agy_desktop_pipe_platform_unverified');
  if (!protectedPath) {
    const dirs = new Set([...(env.PATH || '').split(path.delimiter).filter(value => path.isAbsolute(value)),
      path.join(home, '.local', 'bin')]);
    for (const dir of dirs) {
      const file = path.join(dir, name);
      if (await resolveExecutable(file)) return { file, protected: false };
    }
    throw fail('agy_desktop_executable_unavailable');
  }

  const cli = cliConfigured ? await agyExecutable({ env, home }) : null;
  let file = override;
  let pairedTarget;
  if (file === undefined) {
    const resolvedCli = await fs.realpath(cli.file);
    const family = /^agy(-[a-z0-9][a-z0-9-]*)$/i.exec(path.basename(resolvedCli));
    if (!family) throw fail('agy_desktop_wrapper_unavailable');
    file = path.join(path.dirname(cli.file), name);
    pairedTarget = path.join(path.dirname(resolvedCli), name + family[1]);
  }

  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0'))
    throw fail('agy_desktop_wrapper_path_invalid');
  const resolved = await resolveExecutable(file);
  if (!resolved) throw fail('agy_desktop_wrapper_unavailable');
  const privateInstall = path.join(home, '.local', 'opt', name);
  if (resolved === privateInstall || resolved.startsWith(privateInstall + path.sep)
      || pairedTarget && resolved !== pairedTarget || cli && resolved === await fs.realpath(cli.file))
    throw fail('agy_desktop_wrapper_bypass_refused');
  const wrapper = await fs.open(resolved, 'r').catch(() => null);
  if (!wrapper) throw fail('agy_desktop_wrapper_unavailable');
  try {
    const prefix = Buffer.alloc(2);
    await wrapper.read(prefix, 0, prefix.length, 0);
    if (prefix.toString() !== '#!') throw fail('agy_desktop_wrapper_required');
  } finally {
    await wrapper.close();
  }
  return { file, protected: true };
}
