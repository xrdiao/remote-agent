import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { TaskAdapterError } from '../contract.mjs';
import { acpMutationMethod, acpStage, appendAcpStderr, boundedAcpDiagnostic, executableObservation } from '../../agent/native-process-diagnostics.mjs';
import { currentTaskDiagnostic, diagnosticEvent } from '../../agent/task-diagnostics.mjs';

export const acpWireId = value => Number.isSafeInteger(value) || typeof value === 'string' && value.length > 0;
export const acpWireKey = value => Number.isSafeInteger(value) ? 'n:' + value : 's:' + value;

export const acpError = (kind, code, cause) => new TaskAdapterError(kind, code, cause && { cause });

export function acpPreflightError(error) {
  if (!error.outcomeUnknown) return error;
  return Object.assign(acpError('definitely_not_applied', error.code, error), {
    rpcCode: error.rpcCode, acpDiagnostic: error.acpDiagnostic,
  });
}

function acpLaunchFailure(error, target, stage) {
  if (error.acpDiagnostic) return error;
  const acp = boundedAcpDiagnostic({ ...executableObservation(target?.file, target?.protected ?? error.protected),
    stage, outcome: 'failed', system_code: error.cause?.code || error.code });
  diagnosticEvent('native_acp', { reason: error, acp });
  return Object.assign(error, { acpDiagnostic: acp });
}

export async function resolveAcpExecutable(executable, options) {
  try { return await executable(options); }
  catch (error) { throw acpLaunchFailure(error, undefined, 'resolve_executable'); }
}

export function acpSpawnFailure(error, target) { return acpLaunchFailure(error, target, 'spawn').acpDiagnostic; }

export async function connectAcpStdio({ executable, env, cwd, executableOptions = { env },
  spawnProcess = spawn, args, createClient, validate, protocolCode, authenticationCode, handshakeCode,
  identify, afterInitialize, clientCapabilities = {}, initializeTimeoutMs }) {
  const target = await resolveAcpExecutable(executable, executableOptions);
  let client;
  try {
    client = createClient(spawnProcess(target.file, [...(target.args || []), ...args], {
      cwd, env: target.env ? { ...env, ...target.env } : env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }));
    if (identify) identify(client, target);
    else if (!afterInitialize) client.protected = target.protected;
    client.identifyLaunch(target);
    const info = await client.call('initialize', {
      protocolVersion: 1, clientInfo: { name: 'RallyDeck', version: '1' }, clientCapabilities,
    }, initializeTimeoutMs === undefined ? undefined : { timeout: initializeTimeoutMs });
    client.observeInitialize(info);
    if (info?.protocolVersion !== 1 || validate && !validate(info)) throw acpError('unsupported', protocolCode);
    client.info = info;
    afterInitialize?.(client, target);
    return client;
  } catch (cause) {
    const error = cause.code === authenticationCode || cause.code === protocolCode
      ? cause : acpError('temporarily_unavailable', handshakeCode, cause);
    const acpDiagnostic = client ? client.initializeFailure(cause) : acpSpawnFailure(error, target);
    throw Object.assign(error, { protected: target.protected, acpDiagnostic });
  }
}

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
    this.stderrTail = [];
    this.launch = {};
    child.stderr.on('data', data => { this.stderrTail = appendAcpStderr(this.stderrTail, data); });
    child.stdin.on('error', error => this.fail(error, child.pid ? {} : { stage: 'spawn' }));
    child.on('error', error => this.fail(error, { stage: child.pid ? 'disconnect' : 'spawn' }));
    child.once('close', (exit_code, signal) => {
      const processResult = { exit_code, signal };
      if (!this.closed) this.fail(undefined, processResult);
      else for (const { trace, stage, outcome } of this.closingTraces || [])
        this.note(null, stage, outcome, trace, processResult);
      this.closingTraces = null;
    });
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    child.stdout.on('data', bytes => this.receiveBytes(bytes));
  }

  identifyLaunch(target) {
    this.launch = { ...executableObservation(target.file, target.protected),
      ...(target.version && { cli_version: target.version, version_source: 'version_command' }) };
  }

  observeInitialize(info) {
    const observedVersion = info?.agentInfo?.version;
    this.launch.acp_agent_version = observedVersion;
    if (!this.launch.cli_version && observedVersion) {
      this.launch.cli_version = observedVersion;
      this.launch.version_source = 'acp_initialize';
    }
  }

  identity() { return boundedAcpDiagnostic(this.launch); }

  note(error, stage, outcome, trace, processResult) {
    const acp = boundedAcpDiagnostic({ ...this.launch, ...processResult, stage, outcome,
      rpc_code: error?.rpcCode, system_code: error?.cause?.code || error?.code, stderr_tail: this.stderrTail });
    diagnosticEvent('native_acp', { ...(error && { reason: error }), acp }, trace || null);
    if (error) error.acpDiagnostic = acp;
    return acp;
  }

  initializeFailure(error) {
    if (!error.acpDiagnostic) this.note(error, 'initialize', 'failed', currentTaskDiagnostic());
    this.close();
    return error.acpDiagnostic;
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
      this.note(error, pending.stage, 'failed', pending.trace, { native_method: pending.method });
      pending.reject(error);
    } else if (Object.hasOwn(row, 'result')) {
      if (pending.method === 'session/list' && Array.isArray(row.result?.sessions)) this.authenticationRequired = false;
      if (pending.trace && acpMutationMethod(pending.method))
        this.note(null, pending.stage, 'acknowledged', pending.trace, { native_method: pending.method });
      pending.resolve(row.result);
    } else {
      const error = acpError('outcome_unknown', this.invalidReceiptCode);
      this.note(error, pending.stage, 'failed', pending.trace, { native_method: pending.method });
      pending.reject(error);
    }
  }

  get invalidReceiptCode() { return this.prefix + '_receipt_invalid'; }
  get receiptTimeoutCode() { return this.prefix + '_receipt_timeout'; }
  get writeFailureKind() { return 'outcome_unknown'; }
  get disconnectCode() { return this.prefix + '_connection_closed'; }

  call(method, params, { id = randomUUID(), timeout = this.requestMs } = {}) {
    if (this.closed) return Promise.reject(acpError('temporarily_unavailable', this.prefix + '_connection_closed'));
    if (this.pending.has(id)) return Promise.reject(acpError('definitely_not_applied', 'operation_id_conflict'));
    return new Promise((resolve, reject) => {
      const trace = currentTaskDiagnostic(), stage = acpStage(method);
      const timer = timeout > 0 && setTimeout(() => {
        this.pending.delete(id);
        const error = acpError('outcome_unknown', this.receiptTimeoutCode);
        this.note(error, stage, 'timeout', trace, { native_method: method });
        reject(error);
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, method, stage, trace });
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

  fail(cause, processResult = {}, closedLocally = false) {
    if (this.closed) return;
    this.closed = true;
    this.buffer = '';
    const outcome = closedLocally ? 'interrupted' : 'failed';
    const closing = this.closingTraces = [];
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      const error = acpError('outcome_unknown', this.disconnectCode, cause);
      const stage = processResult.stage || pending.stage;
      this.note(error, stage, outcome, pending.trace, { ...processResult, native_method: pending.method });
      if (pending.trace) closing.push({ trace: pending.trace, stage, outcome });
      pending.reject(error);
    }
    this.pending.clear();
    if (closedLocally) {
      const trace = currentTaskDiagnostic();
      if (trace) closing.push({ trace, stage: 'close', outcome: 'closed' });
    }
    this.emit('disconnect');
    this.terminate();
  }

  terminate() { this.child.kill('SIGTERM'); }

  close() { this.fail(undefined, {}, true); }
}
