import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import { connectKernel, kernelSocketPath, listenKernel, readFrames, writeFrame } from './ipc.mjs';
import { unavailable } from './relay-ledger.mjs';

const pending = new Map();
let listening;
const seatSocket = () => kernelSocketPath() + '.seats';

async function accept(socket) {
  const frames = readFrames(socket);
  const { value } = await frames.next();
  const entry = pending.get(value?.nonce);
  if (!entry || value.task_id !== entry.taskId) return socket.end();
  if (!Array.isArray(value.holders)) return socket.end();
  const admitted = entry.check(value.holders);
  await writeFrame(socket, { admitted });
  socket.end();
}

export function startSeatBridge() {
  if (listening) return listening;
  const server = net.createServer(socket => {
    socket.setTimeout(1500, () => socket.destroy());
    socket.on('error', () => {});
    void accept(socket).catch(() => socket.destroy());
  });
  server.maxConnections = 32;
  listening = listenKernel(server, seatSocket()).then(() => {
    server.unref();
    return server;
  }).catch(error => {
    listening = undefined;
    throw error;
  });
  return listening;
}

export async function askKernelToCheckSeat(taskId, check) {
  const nonce = randomUUID();
  let client;
  try {
    await startSeatBridge();
    pending.set(nonce, { taskId, check });
    client = await connectKernel({ timeoutMs: 1200 });
    const answer = await client.request('seat_check', { task_id: taskId, nonce });
    return answer.admitted === true;
  } catch { throw unavailable(); }
  finally {
    client?.close();
    pending.delete(nonce);
  }
}

export async function requestSeat(params) {
  const socket = net.createConnection(seatSocket());
  socket.on('error', () => {});
  socket.setTimeout(1000, () => socket.destroy(Error('seat_callback_timeout')));
  try {
    await once(socket, 'connect');
    const frames = readFrames(socket);
    await writeFrame(socket, params);
    const { value } = await frames.next();
    if (typeof value?.admitted !== 'boolean') throw Error('seat_callback_invalid');
    return value;
  } finally { socket.destroy(); }
}
