import { AcpStdioClient, connectAcpStdio, acpError as agyError } from '../shared/acp-stdio-client.mjs';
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

  static connect({ executable = agyExecutable, spawnProcess, env = process.env, cwd, requestMs } = {}) {
    return connectAcpStdio({ executable, env, cwd, spawnProcess, args: ['acp'],
      createClient: child => new AgyClient(child, { requestMs }),
      protocolCode: 'agy_protocol_unsupported', authenticationCode: 'agy_authentication_failed',
      handshakeCode: 'agy_handshake_failed',
    });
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
