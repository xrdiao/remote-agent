import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { configuredExecutable } from '../../../../lib/native-executable.mjs';
import { acpError, connectAcpStdio, AcpStdioClient } from '../../shared/acp-stdio-client.mjs';
import { timing } from '../../../task-timing.mjs';

export { acpError };

export const DEVIN_ACP = 'devin:acp';
export const DEVIN_ACP_WINDOW = 'backend';
export const nativeId = value => typeof value === 'string' && /^[\w.#:-]{1,256}$/.test(value);
export const DEVIN_THREAD_PREFIX = 'acp/devin-cli/';
export const devinNativeId = id => typeof id === 'string' && id.startsWith(DEVIN_THREAD_PREFIX) && nativeId(id.slice(DEVIN_THREAD_PREFIX.length))
  ? id.slice(DEVIN_THREAD_PREFIX.length) : undefined;

export async function devinExecutable({ env = process.env, home = os.homedir() } = {}) {
  const configured = env.RA_DEVIN_BIN;
  const protectedPath = configured !== undefined;
  const unavailable = code => Object.assign(acpError('temporarily_unavailable', code), { protected: protectedPath });
  if (protectedPath) {
    try { return { file: configuredExecutable('RA_DEVIN_BIN', configured), protected: true }; }
    catch (error) {
      throw unavailable(error.code === 'EINVAL' ? 'devin_acp_executable_path_invalid' : 'devin_acp_executable_unavailable');
    }
  }
  const candidates = [...new Set([...(env.PATH || '').split(path.delimiter).filter(entry => path.isAbsolute(entry)),
    path.join(home, '.local', 'bin')])].map(entry => path.join(entry, process.platform === 'win32' ? 'devin.exe' : 'devin'));
  for (const file of candidates) {
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return { file, protected: protectedPath };
    } catch {}
  }
  throw unavailable('devin_acp_executable_unavailable');
}

const errorFor = value => {
  const code = value?.code === -32015 ? 'native_session_claimed'
    : /(?:log in|not logged in|authentication required)/i.test(String(value?.message)) ? 'devin_acp_authentication_required'
    : 'devin_acp_request_failed';
  return Object.assign(acpError('definitely_not_applied', code), { rpcCode: value?.code });
};

export class DevinAcpClient extends AcpStdioClient {
  constructor(child, requestMs = timing('devin_acp_rpc')) {
    super(child, { requestMs, prefix: 'devin_acp', classifyError: errorFor });
  }

  static connect({ env = process.env, cwd, executable = devinExecutable, spawnProcess, requestMs } = {}) {
    return connectAcpStdio({ executable, env, cwd, spawnProcess, args: ['acp', '--process-model', 'daemon'],
      createClient: child => new DevinAcpClient(child, requestMs),
      afterInitialize(client, target) { client.protected = target.protected; },
      validate: info => info.agentInfo?.name === 'affogato' && info.agentCapabilities?.loadSession
        && info.agentCapabilities.sessionCapabilities?.list && info.agentCapabilities.sessionCapabilities?.close,
      protocolCode: 'devin_acp_protocol_unsupported', authenticationCode: 'devin_acp_authentication_required',
      handshakeCode: 'devin_acp_handshake_failed',
    });
  }
}
