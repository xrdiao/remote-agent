import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { timing } from '../../../task-timing.mjs';
import { randomUUID } from 'node:crypto';
import { TaskAdapterError } from '../../contract.mjs';

export const DEVIN_ACP = 'devin:acp';
export const DEVIN_ACP_WINDOW = 'backend';
export const nativeId = value => typeof value === 'string' && /^[\w.#:-]{1,256}$/.test(value);
export const acpError = (kind, code, cause) => new TaskAdapterError(kind, code, cause && { cause });

export async function devinExecutable({ env = process.env, home = os.homedir() } = {}) {
  const configured = env.RA_DEVIN_BIN;
  const protectedPath = configured != null;
  if (protectedPath && !path.isAbsolute(configured))
    throw acpError('temporarily_unavailable', 'devin_acp_executable_path_invalid');
  const candidates = protectedPath ? [configured]
    : [...new Set([...(env.PATH || '').split(path.delimiter).filter(entry => path.isAbsolute(entry)),
      path.join(home, '.local', 'bin')])].map(entry => path.join(entry, process.platform === 'win32' ? 'devin.exe' : 'devin'));
  for (const file of candidates) {
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return { file, protected: protectedPath };
    } catch {}
  }
  throw acpError('temporarily_unavailable', 'devin_acp_executable_unavailable');
}

const errorFor = value => {
  const code = value?.code === -32015 ? 'native_session_claimed'
    : /(?:log in|not logged in|authentication required)/i.test(String(value?.message)) ? 'devin_acp_authentication_required'
    : 'devin_acp_request_failed';
  return Object.assign(acpError('definitely_not_applied', code), { rpcCode: value?.code });
};

export class DevinAcpClient extends EventEmitter {
  constructor(child, requestMs = timing('devin_acp_rpc')) {
    super();
    this.child = child;
    this.requestMs = requestMs;
    this.generation = randomUUID();
    this.pending = new Map();
    this.maxFrame = 32 * 1024 * 1024;
    child.stderr.resume();
    child.stdin.on('error', error => this.fail(error));
    child.on('error', error => this.fail(error));
    child.once('close', () => this.fail());
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    child.stdout.on('data', bytes => this.receiveBytes(bytes));
  }

  static async connect({ env = process.env, cwd, executable = devinExecutable, spawnProcess = spawn, requestMs } = {}) {
    const target = await executable({ env });
    let client;
    try {
      client = new DevinAcpClient(spawnProcess(target.file, ['acp', '--process-model', 'daemon'], {
        cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      }), requestMs);
      const info = await client.call('initialize', {
        protocolVersion: 1, clientInfo: { name: 'Remote Agent', version: '1' }, clientCapabilities: {},
      });
      if (info?.protocolVersion !== 1 || info?.agentInfo?.name !== 'affogato' || !info.agentCapabilities?.loadSession
          || !info.agentCapabilities.sessionCapabilities?.list || !info.agentCapabilities.sessionCapabilities?.close)
        throw acpError('unsupported', 'devin_acp_protocol_unsupported');
      client.info = info;
      client.protected = target.protected;
      return client;
    } catch (cause) {
      client?.close();
      if (['devin_acp_authentication_required', 'devin_acp_protocol_unsupported'].includes(cause.code)) throw cause;
      throw acpError('temporarily_unavailable', 'devin_acp_handshake_failed', cause);
    }
  }

  receiveBytes(bytes) {
    if (this.closed) return;
    this.buffer += this.decoder.write(bytes);
    let end;
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      if (end > this.maxFrame) return this.fail();
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      this.receive(line);
    }
    if (Buffer.byteLength(this.buffer) > this.maxFrame) this.fail();
  }

  receive(line) {
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (row?.jsonrpc !== '2.0') return;
    if (typeof row.method === 'string') {
      if (row.id === undefined) this.emit('notification', row);
      else if (!this.emit('request', row)) this.reject(row.id);
      return;
    }
    const pending = this.pending.get(row.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(row.id);
    if (row.error) {
      const error = errorFor(row.error);
      this.authenticationRequired ||= error.code === 'devin_acp_authentication_required';
      pending.reject(error);
    }
    else if (Object.hasOwn(row, 'result')) pending.resolve(row.result);
    else pending.reject(acpError('outcome_unknown', 'devin_acp_receipt_invalid'));
  }

  call(method, params, { id = randomUUID(), timeout = this.requestMs } = {}) {
    if (this.closed) return Promise.reject(acpError('temporarily_unavailable', 'devin_acp_connection_closed'));
    if (this.pending.has(id)) return Promise.reject(acpError('definitely_not_applied', 'operation_id_conflict'));
    return new Promise((resolve, reject) => {
      const timer = timeout > 0 && setTimeout(() => {
        this.pending.delete(id);
        reject(acpError('outcome_unknown', 'devin_acp_receipt_timeout'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); } catch (error) { this.fail(error); }
    });
  }

  notify(method, params) { this.write({ method, params }); }
  respond(id, result) { this.write({ id, result }); }
  reject(id) { this.write({ id, error: { code: -32601, message: 'Client method unavailable' } }); }

  write(packet) {
    if (this.closed || !this.child.stdin.writable) throw acpError('outcome_unknown', 'devin_acp_connection_closed');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
  }

  fail(cause) {
    if (this.closed) return;
    this.closed = true;
    this.buffer = '';
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(acpError('outcome_unknown', 'devin_acp_connection_closed', cause));
    }
    this.pending.clear();
    this.emit('disconnect');
    this.child.kill('SIGTERM');
  }

  close() { this.fail(); }
}
