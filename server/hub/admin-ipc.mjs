import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const socketPath = dir => path.join(dir, 'hub-admin.sock');
const MAX_REQUEST = 16384;

// Never remove an active listener, or an unrelated file at the IPC path.
async function clearStaleSocket(file) {
  let before;
  try { before = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!before.isSocket()) throw Error('hub_admin_path_not_socket');
  await new Promise((resolve, reject) => {
    const probe = net.createConnection(file);
    probe.setTimeout(1000, () => probe.destroy(Error('hub_admin_probe_timeout')));
    probe.once('connect', () => { probe.destroy(); reject(Error('hub_admin_already_running')); });
    probe.once('error', error => ['ECONNREFUSED', 'ENOENT'].includes(error.code) ? resolve() : reject(error));
  });
  try {
    const current = fs.lstatSync(file);
    if (!current.isSocket() || current.ino !== before.ino || current.dev !== before.dev)
      throw Error('hub_admin_socket_changed');
    fs.unlinkSync(file);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function listenHubAdmin(dir, dispatch) {
  const file = socketPath(dir);
  await clearStaleSocket(file);
  const clients = new Set();
  const server = net.createServer(socket => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      raw += chunk;
      if (Buffer.byteLength(raw) > MAX_REQUEST) return socket.destroy();
      const end = raw.indexOf('\n');
      if (end < 0) return;
      socket.pause();
      Promise.resolve().then(() => dispatch(JSON.parse(raw.slice(0, end))))
        .catch(error => ({ error: /^[a-z_]+$/.test(error.message) ? error.message : 'invalid_admin_request' }))
        .then(result => socket.end(JSON.stringify(result) + '\n'));
    });
  });
  // The parent directory is already verified private by openHubStore.
  await new Promise((resolve, reject) => {
    const failed = error => reject(error.code === 'EADDRINUSE' ? Error('hub_admin_already_running') : error);
    server.once('error', failed);
    server.listen(file, () => { server.removeListener('error', failed); resolve(); });
  });
  try { fs.chmodSync(file, 0o600); }
  catch (error) { server.close(); throw error; }
  return async () => {
    for (const socket of clients) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  };
}

export function hubAdminRequest(dir, request) {
  return new Promise((resolve, reject) => {
    let raw = '';
    const socket = net.createConnection(socketPath(dir), () => socket.write(JSON.stringify(request) + '\n'));
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => socket.destroy(Error('hub_admin_timeout')));
    socket.on('error', reject);
    socket.on('data', chunk => { raw += chunk; });
    socket.on('end', () => {
      try { resolve(JSON.parse(raw)); }
      catch { reject(Error('invalid_admin_response')); }
    });
  });
}
