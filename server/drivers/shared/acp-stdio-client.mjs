import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { TaskAdapterError } from '../contract.mjs';

export const acpError = (kind, code, cause) => new TaskAdapterError(kind, code, cause && { cause });

export class AcpStdioClient extends EventEmitter {
  constructor(child, { requestMs, prefix, classifyError }) {
    super();
    this.child = child;
    this.requestMs = requestMs;
    this.prefix = prefix;
    this.classifyError = classifyError;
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
    if (this.bufferLength() > this.maxFrame) this.fail();
  }

  bufferLength() { return Buffer.byteLength(this.buffer); }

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
      const error = this.classifyError(row.error);
      this.authenticationRequired ||= error.code === this.prefix + '_authentication_required';
      pending.reject(error);
    }
    else if (Object.hasOwn(row, 'result')) pending.resolve(row.result);
    else pending.reject(acpError('outcome_unknown', this.invalidReceiptCode));
  }

  get invalidReceiptCode() { return this.prefix + '_receipt_invalid'; }
  get receiptTimeoutCode() { return this.prefix + '_receipt_timeout'; }
  get writeFailureKind() { return 'outcome_unknown'; }
  get disconnectCode() { return this.prefix + '_connection_closed'; }

  call(method, params, { id = randomUUID(), timeout = this.requestMs } = {}) {
    if (this.closed) return Promise.reject(acpError('temporarily_unavailable', this.prefix + '_connection_closed'));
    if (this.pending.has(id)) return Promise.reject(acpError('definitely_not_applied', 'operation_id_conflict'));
    return new Promise((resolve, reject) => {
      const timer = timeout > 0 && setTimeout(() => {
        this.pending.delete(id);
        reject(acpError('outcome_unknown', this.receiptTimeoutCode));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); } catch (error) { this.fail(error); }
    });
  }

  notify(method, params) { this.write({ method, params }); }
  respond(id, result) { this.write({ id, result }); }
  reject(id) { this.write({ id, error: { code: -32601, message: 'Client method unavailable' } }); }

  write(packet) {
    if (this.closed || !this.child.stdin.writable) throw acpError(this.writeFailureKind, this.prefix + '_connection_closed');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
  }

  fail(cause) {
    if (this.closed) return;
    this.closed = true;
    this.buffer = '';
    const error = acpError('outcome_unknown', this.disconnectCode, cause);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.emit('disconnect');
    this.terminate();
  }

  terminate() { this.child.kill('SIGTERM'); }

  close() { this.fail(); }
}
