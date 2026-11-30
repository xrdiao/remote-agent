import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const WORK_WAKEUP = 'work.wakeup';
export const WAKEUP_RECEIPT = 'work.wakeup.receipt';

export function workWakeupSocket(dataDir, pid) {
  return path.join(dataDir, `ra-work-wakeup-${pid}.sock`);
}

export async function listenForWorkWakeups(dataDir, handle) {
  if (process.platform !== 'linux') return null;
  const uid = process.getuid();
  const directory = fs.lstatSync(dataDir);
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077))
    throw Error('work_wakeup_private_directory_required');

  const socketPath = workWakeupSocket(dataDir, process.pid);
  const server = net.createServer(socket => {
    let input = '';
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', function receive(chunk) {
      input += chunk;
      if (Buffer.byteLength(input) > 4096) return socket.destroy();
      const end = input.indexOf('\n');
      if (end < 0) return;
      socket.off('data', receive);
      let request, reply;
      try { request = JSON.parse(input.slice(0, end)); } catch { /* Invalid request. */ }
      try { reply = handle(request, uid); }
      catch { reply = { error: 'work_wakeup_storage_unavailable' }; }
      socket.end(JSON.stringify(reply) + '\n');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  try { fs.chmodSync(socketPath, 0o600); }
  catch (error) { server.close(); throw error; }
  server.unref();
  return server;
}
