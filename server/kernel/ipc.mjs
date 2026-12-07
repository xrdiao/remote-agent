import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const frameLimit = 4 * 1024 * 1024;

export function kernelSocketPath() {
  return process.env.RA_KERNEL_SOCKET || path.join(homedir(), '.agent-remote', 'ra-kernel.sock');
}

export async function* readFrames(socket) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts = [], size = 0;
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(10, start);
      const end = lf < 0 ? chunk.length : lf;
      size += end - start;
      if (size > frameLimit) throw Error('frame_too_large');
      parts.push(chunk.subarray(start, end));
      if (lf < 0) break;
      const frame = decoder.decode(Buffer.concat(parts, size));
      parts = [];
      size = 0;
      start = end + 1;
      yield JSON.parse(frame);
    }
  }
}

export async function writeFrame(socket, frame) {
  const encoded = JSON.stringify(frame) + '\n';
  if (Buffer.byteLength(encoded) > frameLimit) throw Error('frame_too_large');
  await new Promise((resolve, reject) => {
    socket.write(encoded, error => { if (error) reject(error); else resolve(); });
  });
}

async function connect(socketPath, timeoutMs) {
  const socket = net.createConnection({ path: socketPath });
  socket.on('error', () => {});
  socket.setTimeout(timeoutMs, () => socket.destroy(Object.assign(Error('kernel_ipc_timeout'), { code: 'ETIMEDOUT' })));
  try {
    await once(socket, 'connect');
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function connectKernel({ socketPath = kernelSocketPath(), timeoutMs = 5000 } = {}) {
  const socket = await connect(socketPath, timeoutMs);
  const frames = readFrames(socket);
  const request = async (method, params) => {
    const id = randomUUID();
    await writeFrame(socket, { id, schema_version: 1, method, params });
    const { value, done } = await frames.next();
    if (done || value?.id !== id || value.schema_version !== 1
        || Object.hasOwn(value, 'result') === Object.hasOwn(value, 'error')) throw Error('invalid_kernel_reply');
    if (value.error) throw Object.assign(Error(value.error.code), { code: value.error.code });
    return value.result;
  };
  try {
    const hello = await request('hello', { role: 'relay', supported_versions: [1] });
    if (hello?.selected_version !== 1 || typeof hello.boot_generation !== 'string') throw Error('invalid_kernel_hello');
    return { hello, request, get open() { return !socket.destroyed && !socket.readableEnded; }, close: () => socket.destroy() };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function bind(server, socketPath) {
  // Unix socket permissions are applied at bind, before anyone can connect.
  const previous = process.umask(0o177);
  try { server.listen(socketPath); }
  finally { process.umask(previous); }
  await once(server, 'listening');
}

export async function listenKernel(server, socketPath) {
  if (process.platform === 'win32' || !path.isAbsolute(socketPath)) throw Error('unix_kernel_socket_required');
  const directory = path.dirname(socketPath);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const parent = await fs.lstat(directory);
  if (!parent.isDirectory() || parent.uid !== process.getuid() || parent.mode & 0o022)
    throw Error('unsafe_kernel_socket_directory');
  try { await bind(server, socketPath); }
  catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const stale = await fs.lstat(socketPath);
    if (!stale.isSocket() || stale.uid !== process.getuid()) throw error;
    try {
      const live = await connect(socketPath, 500);
      live.destroy();
      throw error;
    } catch (probe) {
      if (probe.code !== 'ECONNREFUSED') throw probe;
    }
    const current = await fs.lstat(socketPath);
    if (stale.ino !== current.ino || stale.dev !== current.dev) throw error;
    await fs.unlink(socketPath);
    await bind(server, socketPath);
  }
  const owned = await fs.lstat(socketPath);
  if ((owned.mode & 0o777) !== 0o600) {
    server.close();
    throw Error('unsafe_kernel_socket_mode');
  }
}
