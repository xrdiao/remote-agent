import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { EventEmitter } from 'node:events';
import { TaskAdapterError } from '../contract.mjs';
import { timing } from '../../task-timing.mjs';
import { agyExecutable } from './launcher.mjs';

const maxFrame = 32 * 1024 * 1024;
export const agyError = (kind, code, cause) => new TaskAdapterError(kind, code, cause && { cause });
const authentication = /(?:not (?:logged|signed) in|login required|authentication required|unauthenticated|requires authentication)/i;

export class AgyClient extends EventEmitter {
  constructor(child, { requestMs = timing('agy_rpc') } = {}) {
    super();
    this.child = child;
    this.requestMs = requestMs;
    this.pending = new Map();
    this.generation = randomUUID();
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.authRequired = false;
    child.stdout.on('data', bytes => this.receive(bytes));
    child.stderr.on('data', data => { this.authRequired ||= authentication.test(String(data)); });
    child.stdin.on('error', cause => this.fail(cause));
    child.once('error', cause => this.fail(cause));
    child.once('close', () => this.fail());
  }

  static async connect({ executable = agyExecutable, spawnProcess = spawn, env = process.env, cwd, requestMs } = {}) {
    const { file, protected: protectedPath } = await executable({ env });
    let client;
    try {
      const child = spawnProcess(file, ['acp'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      client = new AgyClient(child, { requestMs });
      client.protected = protectedPath;
      const init = await client.request('initialize', {
        protocolVersion: 1, clientInfo: { name: 'Remote Agent', version: '1' }, clientCapabilities: {},
      });
      if (init?.protocolVersion !== 1) throw agyError('unsupported', 'agy_protocol_unsupported');
      client.info = init;
      return client;
    } catch (cause) {
      client?.close();
      const error = ['agy_authentication_failed', 'agy_protocol_unsupported'].includes(cause.code)
        ? cause : agyError('temporarily_unavailable', 'agy_handshake_failed', cause);
      throw Object.assign(error, { protected: protectedPath });
    }
  }

  receive(bytes) {
    if (this.closed) return;
    this.buffer += this.decoder.write(bytes);
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      if (index > maxFrame) return this.fail();
      const frame = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      let row;
      try { row = JSON.parse(frame); } catch { continue; } // The wrapper may print a startup notice.
      if (row?.jsonrpc !== '2.0') continue;
      if (typeof row.method === 'string') {
        if (row.id === undefined) this.emit('notification', row);
        else if (!this.emit('request', row)) this.reject(row.id, -32601);
        continue;
      }
      const pending = this.pending.get(row.id);
      if (!pending) continue;
      this.pending.delete(row.id);
      clearTimeout(pending.timer);
      if (row.error) {
        const auth = row.error.code === -32000 || authentication.test(String(row.error.message));
        const error = agyError('definitely_not_applied', auth ? 'agy_authentication_failed' : 'agy_native_request_failed');
        error.rpcCode = row.error.code;
        this.authRequired ||= auth;
        pending.reject(error);
      } else if (Object.hasOwn(row, 'result')) pending.resolve(row.result);
      else pending.reject(agyError('outcome_unknown', 'agy_native_response_invalid'));
    }
    if (this.buffer.length > maxFrame) this.fail();
  }

  request(method, params, { id = randomUUID(), timeout = this.requestMs } = {}) {
    if (this.closed) return Promise.reject(agyError('temporarily_unavailable', 'agy_connection_closed'));
    if (this.pending.has(id)) return Promise.reject(agyError('definitely_not_applied', 'operation_id_conflict'));
    return new Promise((resolve, reject) => {
      const timer = timeout > 0 && setTimeout(() => {
        this.pending.delete(id);
        reject(agyError('outcome_unknown', 'agy_native_receipt_timeout'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { this.fail(error); }
    });
  }

  notify(method, params) { this.write({ method, params }); }
  respond(id, result) { this.write({ id, result }); }
  reject(id, code) { this.write({ id, error: { code, message: 'Client method unavailable' } }); }

  write(frame) {
    if (this.closed || !this.child.stdin.writable) throw agyError('temporarily_unavailable', 'agy_connection_closed');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }

  fail(cause) {
    if (this.closed) return;
    this.closed = true;
    const error = agyError('outcome_unknown', this.authRequired ? 'agy_authentication_failed' : 'agy_connection_closed', cause);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.emit('disconnect');
    this.child.kill('SIGTERM');
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 1500);
    timer.unref();
    this.child.once('exit', () => clearTimeout(timer));
  }

  close() { this.fail(); }
}
