import { spawn } from 'node:child_process';
import { AcpStdioClient, acpSpawnFailure, resolveAcpExecutable, acpError as agyError } from '../shared/acp-stdio-client.mjs';
import { timing } from '../../task-timing.mjs';
import { agyExecutable } from './launcher.mjs';

export { agyError };
const authentication = /(?:not (?:logged|signed) in|login required|authentication required|unauthenticated|requires authentication)/i;

export class AgyClient extends AcpStdioClient {
  constructor(child, { requestMs = timing('agy_rpc') } = {}) {
    super(child, { requestMs, prefix: 'agy', classifyError: row => {
      const auth = row.code === -32000 || authentication.test(String(row.message));
      this.authRequired ||= auth;
      const code = auth
        ? 'agy_authentication_failed' : 'agy_native_request_failed';
      return Object.assign(agyError('definitely_not_applied', code), { rpcCode: row.code });
    } });
    this.authRequired = false;
    child.stderr.on('data', data => { this.authRequired ||= authentication.test(String(data)); });
  }

  static async connect({ executable = agyExecutable, spawnProcess = spawn, env = process.env, cwd, requestMs } = {}) {
    const target = await resolveAcpExecutable(executable, { env });
    const { file, protected: protectedPath } = target;
    let client;
    try {
      const child = spawnProcess(file, ['acp'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      client = new AgyClient(child, { requestMs });
      client.protected = protectedPath;
      client.identifyLaunch(target);
      const init = await client.request('initialize', {
        protocolVersion: 1, clientInfo: { name: 'Remote Agent', version: '1' }, clientCapabilities: {},
      });
      client.observeInitialize(init);
      if (init?.protocolVersion !== 1) throw agyError('unsupported', 'agy_protocol_unsupported');
      client.info = init;
      return client;
    } catch (cause) {
      const error = ['agy_authentication_failed', 'agy_protocol_unsupported'].includes(cause.code)
        ? cause : agyError('temporarily_unavailable', 'agy_handshake_failed', cause);
      const acpDiagnostic = client ? client.initializeFailure(cause) : acpSpawnFailure(error, target);
      throw Object.assign(error, { protected: protectedPath, acpDiagnostic });
    }
  }

  request(method, params, options) { return this.call(method, params, options); }

  bufferLength() { return this.buffer.length; }
  get invalidReceiptCode() { return 'agy_native_response_invalid'; }
  get receiptTimeoutCode() { return 'agy_native_receipt_timeout'; }
  get writeFailureKind() { return 'temporarily_unavailable'; }
  get disconnectCode() { return this.authRequired ? 'agy_authentication_failed' : super.disconnectCode; }

  terminate() {
    super.terminate();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 1500);
    timer.unref();
    this.child.once('exit', () => clearTimeout(timer));
  }
}
