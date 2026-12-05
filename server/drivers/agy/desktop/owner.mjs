import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { agyDesktopExecutable, desktopError } from './launcher.mjs';
import { startDesktopPipe } from './pipe.mjs';

const ownerFile = fileURLToPath(import.meta.url);
const methods = new Set(['Target.getTargets', 'Target.attachToTarget', 'Target.detachFromTarget',
  'Runtime.evaluate', 'Input.insertText']);

export function desktopSocket(env = process.env, home = os.homedir()) {
  if (env.RA_AGY_DESKTOP_SOCKET !== undefined) {
    if (!path.isAbsolute(env.RA_AGY_DESKTOP_SOCKET)) throw desktopError('agy_desktop_socket_path_invalid');
    return env.RA_AGY_DESKTOP_SOCKET;
  }
  return path.join(env.XDG_RUNTIME_DIR || path.join(home, '.agent-remote'), 'agy-desktop', 'control.sock');
}

function sameOwner(info, executable) {
  return info?.protected === executable.protected && info.file === executable.file && typeof info.generation === 'string';
}

async function privateDirectory(socketPath) {
  const dir = path.dirname(socketPath);
  await fs.mkdir(dir, { mode: 0o700, recursive: true });
  await verifyPrivateDirectory(dir);
}

async function verifyPrivateDirectory(dir) {
  const facts = await fs.lstat(dir);
  if (!facts.isDirectory() || facts.uid !== process.getuid() || facts.mode & 0o077)
    throw desktopError('agy_desktop_socket_permissions');
}

export async function startDesktopOwner(socketPath, executable, options = {}) {
  await privateDirectory(socketPath);
  const generation = randomUUID();
  const sessions = new Set();
  let controller, pipe, info, closing;
  const owner = net.createServer(socket => {
    if (controller || closing || !pipe || pipe.closed) {
      socket.end(JSON.stringify({ error: 'agy_desktop_writer_claimed' }) + '\n');
      return;
    }
    controller = socket;
    socket.on('error', () => socket.destroy());
    const lines = createInterface({ input: socket });
    // Queue commands so detaching the lease also drains any final native observations.
    let requests = Promise.resolve();
    lines.on('line', line => {
      if (line.length > 512 * 1024) return socket.destroy();
      requests = requests.then(async () => {
        const row = JSON.parse(line);
        const { id, method, params, sessionId } = row;
        try {
          if (method === 'owner/status') {
            socket.write(JSON.stringify({ id, result: info }) + '\n');
            return;
          }
          if (!methods.has(method) || sessionId && !sessions.has(sessionId)
              || ['Runtime.evaluate','Input.insertText','Input.dispatchKeyEvent','Input.dispatchMouseEvent'].includes(method) && !sessionId)
            throw desktopError('agy_desktop_cdp_request_denied');
          if (method === 'Target.detachFromTarget' && !sessions.has(params?.sessionId))
            throw desktopError('agy_desktop_cdp_request_denied');
          const result = await pipe.request(method, params, sessionId);
          if (method === 'Target.attachToTarget') sessions.add(result.sessionId);
          else if (method === 'Target.detachFromTarget') sessions.delete(params.sessionId);
          if (!socket.destroyed) socket.write(JSON.stringify({ id, result }) + '\n');
        } catch (error) {
          if (!socket.destroyed) socket.write(JSON.stringify({ id, error: error.code || 'agy_desktop_cdp_request_failed' }) + '\n');
        }
      }).catch(() => socket.destroy());
    });
    socket.once('close', () => {
      void requests.finally(async () => {
        for (const sessionId of sessions) await pipe.request('Target.detachFromTarget', { sessionId }).catch(() => {});
        sessions.clear();
        controller = null;
      });
    });
  });
  await new Promise((resolve, reject) => {
    owner.once('error', reject);
    owner.listen(socketPath, resolve);
  });
  const stop = () => {
    closing = true;
    controller?.destroy();
    owner.close();
  };
  try {
    await fs.chmod(socketPath, 0o600);
    const started = await startDesktopPipe(executable, options);
    pipe = started.pipe;
    info = { generation, protected: executable.protected, file: executable.file, version: started.version };
    pipe.once('disconnect', stop);
    if (pipe.closed) throw desktopError('agy_desktop_handshake_failed');
    return { info, owner, pipe };
  } catch (error) {
    stop();
    throw error;
  }
}

class OwnerConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.pending = new Map();
    this.sequence = 0;
    this.timeout = 12000;
    const lines = createInterface({ input: socket });
    lines.on('line', line => {
      let frame;
      try { frame = JSON.parse(line); } catch { this.close(); return; }
      if (frame.id === undefined && frame.error) {
        this.error = desktopError(frame.error);
        this.close();
        return;
      }
      const item = this.pending.get(frame.id);
      if (!item) return;
      this.pending.delete(frame.id);
      clearTimeout(item.timer);
      if (frame.error) item.reject(desktopError(frame.error, 'outcome_unknown'));
      else item.resolve(frame.result);
    });
    socket.on('error', () => this.close());
    socket.once('close', () => {
      for (const item of this.pending.values()) {
        clearTimeout(item.timer);
        item.reject(this.error || desktopError('agy_desktop_connection_closed', 'outcome_unknown'));
      }
      this.pending.clear();
      this.emit('disconnect');
    });
  }

  request(method, params = {}, sessionId) {
    if (this.socket.destroyed) return Promise.reject(this.error || desktopError('agy_desktop_connection_closed'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(desktopError('agy_desktop_cdp_timeout', 'outcome_unknown'));
      }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(JSON.stringify({ id, method, params, sessionId }) + '\n');
    });
  }

  close() { this.socket.destroy(); }
}

export async function connectDesktopOwner(socketPath, executable) {
  const file = await fs.lstat(socketPath).catch(error => {
    if (error.code === 'ENOENT') throw desktopError('agy_desktop_window_not_open');
    throw error;
  });
  if (!file.isSocket() || file.uid !== process.getuid() || file.mode & 0o077)
    throw desktopError('agy_desktop_socket_permissions');
  await verifyPrivateDirectory(path.dirname(socketPath));
  const socket = net.connect(socketPath);
  try {
    await once(socket, 'connect');
  } catch (error) {
    if (error.code === 'ECONNREFUSED') throw desktopError('agy_desktop_window_not_open');
    throw error;
  }
  const client = new OwnerConnection(socket);
  try {
    client.info = await client.request('owner/status');
    if (!sameOwner(client.info, executable)) throw desktopError('agy_desktop_launch_policy_changed');
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function launchDesktopOwner(socketPath, executable, { env = process.env, spawnProcess = spawn } = {}) {
  await privateDirectory(socketPath);
  const child = spawnProcess(process.execPath, [ownerFile, socketPath], {
    env, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  try {
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(desktopError('agy_desktop_handshake_failed')), 12000);
      const finish = (callback, value) => { clearTimeout(timeout); callback(value); };
      lines.once('line', line => {
        try { finish(resolve, JSON.parse(line)); } catch (error) { finish(reject, error); }
      });
      child.once('error', error => finish(reject, error));
      child.once('exit', () => finish(reject, desktopError('agy_desktop_handshake_failed')));
    });
    if (!sameOwner(result.info, executable)) throw desktopError(result.error || 'agy_desktop_handshake_failed');
  } finally {
    lines.close();
    child.stdout.destroy();
    child.unref();
  }
}

if (process.argv[1] === ownerFile) {
  try {
    const executable = await agyDesktopExecutable();
    const { info } = await startDesktopOwner(process.argv[2], executable);
    process.stdout.write(JSON.stringify({ info }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.code || 'agy_desktop_handshake_failed' }) + '\n');
    process.exitCode = 1;
  }
}
