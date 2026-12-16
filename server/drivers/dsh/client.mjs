import os from 'node:os';
import { AcpStdioClient, connectAcpStdio, acpError as dshError } from '../shared/acp-stdio-client.mjs';
import { timing } from '../../task-timing.mjs';
import { dshLaunch } from './launcher.mjs';

export { dshError };

export class DshClient extends AcpStdioClient {
  constructor(child, { requestMs = timing('dsh_rpc') } = {}) {
    super(child, { requestMs, prefix: 'dsh', classifyError: row =>
      Object.assign(dshError('definitely_not_applied', 'dsh_native_request_failed'), { rpcCode: row.code }) });
  }

  static connect({ env = process.env, cwd, home = os.homedir(), executable = dshLaunch, spawnProcess,
    requestMs = timing('dsh_rpc') } = {}) {
    const autoStart = env.RA_DSH_AUTOSTART === '1';
    return connectAcpStdio({ executable, env, cwd, executableOptions: { env, home }, spawnProcess,
      args: [...(autoStart ? [] : ['--no-start']), '--protocol', 'acp'],
      clientCapabilities: { elicitation: { form: {} } },
      initializeTimeoutMs: autoStart ? 95000 : undefined,
      createClient: child => new DshClient(child, { requestMs }),
      validate: info => info.agentCapabilities?.loadSession === true
        && info.agentCapabilities?.sessionCapabilities?.list !== undefined,
      protocolCode: 'dsh_protocol_unsupported', authenticationCode: 'dsh_authentication_failed',
      handshakeCode: 'dsh_handshake_failed',
    });
  }

  request(method, params, options) { return this.call(method, params, options); }
  get invalidReceiptCode() { return 'dsh_native_response_invalid'; }
  get receiptTimeoutCode() { return 'dsh_native_receipt_timeout'; }
  get writeFailureKind() { return 'temporarily_unavailable'; }

  terminate() {
    super.terminate();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 1500);
    timer.unref();
    this.child.once('exit', () => clearTimeout(timer));
  }
}
