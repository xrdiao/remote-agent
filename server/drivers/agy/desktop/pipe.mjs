import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { desktopError } from './launcher.mjs';

const run = promisify(execFile);
const maxFrame = 8 * 1024 * 1024;

export async function unmanagedDesktopRunning() {
  const { stdout } = await run('ps', ['-A', '-o', 'comm='], { timeout: 2500, maxBuffer: 1024 * 1024 });
  return stdout.split('\n').some(line => /^antigravity(?:-app)?$/i.test(path.basename(line.trim())));
}

export class DesktopPipe extends EventEmitter {
  constructor(child, timeout = 6500) {
    super();
    this.child = child;
    this.timeout = timeout;
    this.pending = new Map();
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.sequence = 0;
    const input = child.stdio[3], output = child.stdio[4];
    input.on('error', () => this.disconnect());
    output.on('error', () => this.disconnect());
    output.on('end', () => this.disconnect());
    output.on('data', data => this.receive(data));
    child.once('error', () => this.disconnect());
    child.once('exit', () => this.disconnect());
  }

  receive(bytes) {
    this.buffer += this.decoder.write(bytes);
    let end;
    while ((end = this.buffer.indexOf('\0')) >= 0) {
      const chunk = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      if (!chunk) continue;
      if (end > maxFrame) return this.disconnect();
      let frame;
      try { frame = JSON.parse(chunk); } catch { return this.disconnect(); }
      const waiting = this.pending.get(frame.id);
      if (waiting) {
        clearTimeout(waiting.timer);
        this.pending.delete(frame.id);
        if (frame.error) waiting.reject(desktopError('agy_desktop_cdp_request_failed', 'outcome_unknown'));
        else waiting.resolve(frame.result);
      }
    }
    if (this.buffer.length > maxFrame) this.disconnect();
  }

  request(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(desktopError('agy_desktop_connection_closed'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(desktopError('agy_desktop_cdp_timeout', 'outcome_unknown'));
      }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + '\0');
    });
  }

  disconnect() {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(desktopError('agy_desktop_connection_closed', 'outcome_unknown'));
    }
    this.pending.clear();
    this.emit('disconnect');
  }
}

export async function startDesktopPipe(executable, { env = process.env, cwd, spawnProcess = spawn,
  isRunning = unmanagedDesktopRunning, timeout } = {}) {
  if (await isRunning()) throw desktopError('agy_desktop_window_unmanaged');
  const child = spawnProcess(executable.file, ['--remote-debugging-pipe'], {
    cwd, env, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
  });
  const pipe = new DesktopPipe(child, timeout);
  try {
    const version = await pipe.request('Browser.getVersion');
    if (!version?.product || !version.protocolVersion) throw desktopError('agy_desktop_protocol_unsupported');
    return { pipe, version };
  } catch {
    // The instance guard above means only this new child can be stopped here.
    child.kill('SIGTERM');
    throw desktopError('agy_desktop_handshake_failed');
  }
}
