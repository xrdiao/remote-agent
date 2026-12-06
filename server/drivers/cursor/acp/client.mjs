import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { configuredExecutable } from '../../../../lib/native-executable.mjs';
import { AcpStdioClient, acpSpawnFailure, resolveAcpExecutable, acpError } from '../../shared/acp-stdio-client.mjs';
import { timing } from '../../../task-timing.mjs';

export const GROK_TRANSPORT = 'cursor:acp';
export const GROK_WINDOW = 'backend';
export const requestIdValue = value => typeof value === 'string' && /^[\w.#:-]{1,256}$/.test(value);
export const nativeGrokId = value => typeof value === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value);
const run = promisify(execFile);
const authentication = /not (?:logged|signed) in|log in|login required|authentication required|unauthenticated/i;

async function readVersion(file, env, cwd) {
  const { stdout } = await run(file, ['--version'], {
    cwd, env, timeout: timing('cursor_acp_probe'), maxBuffer: 64 * 1024, windowsHide: true,
  }).catch(() => ({ stdout: '' }));
  return /(?:^|\n)grok\s+(\d+\.\d+\.\d+(?:[-+.][\w.-]+)?)(?=\s|$)/i.exec(stdout)?.[1];
}

export async function grokExecutable({ env = process.env, home = os.homedir(), cwd = home } = {}) {
  const configured = env.RA_CURSOR_BIN;
  const protectedPath = configured !== undefined;
  const unavailable = code => Object.assign(acpError('temporarily_unavailable', code), { protected: protectedPath });
  if (protectedPath) {
    let file;
    try { file = configuredExecutable('RA_CURSOR_BIN', configured); }
    catch (error) {
      throw unavailable(error.code === 'EINVAL' ? 'grok_acp_executable_path_invalid' : 'grok_acp_executable_unavailable');
    }
    return { file, protected: true, version: await readVersion(file, env, cwd) };
  }
  const directories = [...new Set([...(env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir)),
    path.join(home, '.local', 'bin')])];
  const candidates = ['grok', 'agent'].flatMap(name =>
    directories.map(dir => ({ file: path.join(dir, name + (process.platform === 'win32' ? '.exe' : '')), name })));
  for (const { file, name } of candidates) {
    const executable = await access(file, constants.X_OK).then(() => stat(file)).catch(() => null);
    if (!executable?.isFile()) continue;
    const version = await readVersion(file, env, cwd);
    // Older Cursor distributions also install an unrelated executable named agent.
    if (name === 'agent' && !version) continue;
    return { file, protected: protectedPath, version };
  }
  throw unavailable('grok_acp_executable_unavailable');
}

function classifyError(value) {
  const code = value?.code === -32015 ? 'native_session_claimed'
    : authentication.test(String(value?.message)) ? 'grok_acp_authentication_required' : 'grok_acp_request_failed';
  return Object.assign(acpError('definitely_not_applied', code), { rpcCode: value?.code });
}

export class GrokAcpClient extends AcpStdioClient {
  static async connect({ env = process.env, cwd, executable = grokExecutable, spawnProcess = spawn,
    requestMs = timing('cursor_acp_rpc') } = {}) {
    const target = await resolveAcpExecutable(executable, { env, cwd });
    let client;
    try {
      client = new GrokAcpClient(spawnProcess(target.file, ['agent', 'stdio'], {
        cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      }), { requestMs, prefix: 'grok_acp', classifyError });
      client.protected = target.protected;
      client.version = target.version;
      client.identifyLaunch(target);
      const info = await client.call('initialize', {
        protocolVersion: 1, clientInfo: { name: 'Remote Agent', version: '1' }, clientCapabilities: {},
      });
      client.observeInitialize(info);
      const caps = info?.agentCapabilities;
      if (info?.protocolVersion !== 1 || !caps?.loadSession || !caps.sessionCapabilities?.list
          || !caps.sessionCapabilities?.close || !info.authMethods?.some(method => method.id === 'grok.com'))
        throw acpError('unsupported', 'grok_acp_protocol_unsupported');
      client.info = info;
      return client;
    } catch (cause) {
      const error = ['grok_acp_authentication_required', 'grok_acp_protocol_unsupported'].includes(cause.code)
        ? cause : acpError('temporarily_unavailable', 'grok_acp_handshake_failed', cause);
      const acpDiagnostic = client ? client.initializeFailure(cause) : acpSpawnFailure(error, target);
      throw Object.assign(error, { protected: target.protected, acpDiagnostic });
    }
  }
}
