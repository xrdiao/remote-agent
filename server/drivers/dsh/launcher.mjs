import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskAdapterError } from '../contract.mjs';

const unavailable = (code, protectedFlag = false) =>
  Object.assign(new TaskAdapterError('temporarily_unavailable', code), { protected: protectedFlag });
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');

async function executable(file) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return false;
  if (process.platform === 'win32') return true;
  return access(file, constants.X_OK).then(() => true, () => false);
}

async function readLaunchDescription(home, env) {
  const bridgeHome = env.RA_DSH_BRIDGE_HOME || path.join(home, '.agents-anywhere', 'dsh-agent-bridge');
  const descriptionFile = path.join(bridgeHome, 'bin', 'dsh-agent-bridge.json');
  let text;
  try { text = await readFile(descriptionFile, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw unavailable('dsh_bridge_launcher_invalid');
  }
  let launch;
  try { launch = JSON.parse(text); }
  catch { throw unavailable('dsh_bridge_launcher_invalid'); }
  if (launch?.version !== 1 || typeof launch.command !== 'string' || !path.isAbsolute(launch.command)
      || !strings(launch.args)
      || launch.env !== undefined && (typeof launch.env !== 'object' || launch.env === null
        || Array.isArray(launch.env) || Object.values(launch.env).some(value => typeof value !== 'string')))
    throw unavailable('dsh_bridge_launcher_invalid');
  if (!await executable(launch.command)) throw unavailable('dsh_bridge_unavailable');
  return { file: launch.command, protected: false, args: [...launch.args],
    env: { ...(launch.env || {}) }, bridgeHome };
}

/** Resolve the DSH Agent Bridge launcher written by @agents-anywhere/dsh-agent-bridge. */
export async function dshLaunch({ env = process.env, home = os.homedir() } = {}) {
  const override = env.RA_DSH_BIN;
  if (override !== undefined) {
    if (!path.isAbsolute(override)) throw unavailable('dsh_wrapper_path_invalid', true);
    if (!await executable(override)) throw unavailable('dsh_wrapper_unavailable', true);
    return { file: override, protected: true, args: [], env: {} };
  }
  const description = await readLaunchDescription(home, env);
  if (description) return description;
  const bridgeHome = env.RA_DSH_BRIDGE_HOME || path.join(home, '.agents-anywhere', 'dsh-agent-bridge');
  const script = path.join(bridgeHome, 'bin', process.platform === 'win32' ? 'dsh-agent-bridge.cmd' : 'dsh-agent-bridge');
  if (process.platform !== 'win32' && await executable(script))
    return { file: script, protected: false, args: [], env: {}, bridgeHome };
  throw unavailable('dsh_bridge_unavailable');
}
