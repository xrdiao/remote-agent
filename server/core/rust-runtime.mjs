import { spawn } from 'node:child_process';
import fs, { constants } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startCoreDatabase } from './import-legacy.mjs';
import { connectRustCore } from './rust-client.mjs';
import { listenRustDriverHost } from './rust-driver-host.mjs';

const restartDelay = 200;
const linkTimeout = 750;

function unavailable(retry = 'same_request') {
  return Object.assign(Error('kernel_unavailable'), { code: 'kernel_unavailable', retry });
}

export async function startRustExecutionCore(dataDir, { binary, capacity = 3, authorizeDispatch } = {}) {
  if (process.platform === 'win32') throw Error('rust_core_windows_driver_host_unverified');
  if (!path.isAbsolute(binary || '')) throw Error('rust_core_binary_required');
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) throw Error('invalid_dispatch_capacity');
  if (typeof authorizeDispatch !== 'function') throw Error('core_dispatch_authorization_required');
  await fs.access(binary, constants.X_OK);
  const database = startCoreDatabase(dataDir);
  database.close();

  const socketDir = await fs.mkdtemp(path.join(dataDir, '.core-'));
  const socket = path.join(socketDir, 'r.sock');
  const driverSocket = path.join(socketDir, 'd.sock');
  const args = ['--database', path.join(dataDir, 'core.sqlite'), '--socket', socket,
    '--driver-socket', driverSocket, '--capacity', String(capacity)];
  const clients = new Set();
  let driver, child, exited, restartTimer, closed = false, closing;

  function launch() {
    if (closed) return;
    const current = spawn(binary, args, { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
    child = current;
    current.on('error', error => console.error('[rust-core] process unavailable', error.code || 'spawn_failed'));
    exited = new Promise(resolve => current.once('close', (code, signal) => {
      if (child === current) child = null;
      if (!closed) {
        console.error('[rust-core] restarting', signal || code);
        restartTimer = setTimeout(launch, restartDelay);
      }
      resolve();
    }));
  }

  async function request(method, params) {
    if (closed || !child) throw unavailable();
    const current = child;
    let client;
    try {
      client = await connectRustCore(socket, { connectTimeout: linkTimeout, timeout: 34000 });
    } catch {
      throw unavailable();
    }
    clients.add(client);
    try {
      if (closed || child !== current) throw unavailable();
      return method === 'hello' ? client.hello : await client.request(method, params);
    } finally {
      clients.delete(client);
      client.close();
    }
  }

  function close() {
    if (closing) return closing;
    closed = true;
    clearTimeout(restartTimer);
    for (const client of clients) client.close();
    const current = child;
    const driverClosed = driver && new Promise((resolve, reject) =>
      driver.close(error => error ? reject(error) : resolve()));
    current?.kill('SIGTERM');
    const force = current && setTimeout(() => current.kill('SIGKILL'), 2000);
    force?.unref();
    closing = Promise.all([exited, driverClosed]).then(() => fs.rm(socketDir, { recursive: true, force: true }))
      .finally(() => clearTimeout(force));
    return closing;
  }

  try {
    driver = await listenRustDriverHost(driverSocket, socket, {
      authorizeDispatch: (authority, action) => !closed && authorizeDispatch(authority, action) === true,
    });
    launch();
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const hello = await request('hello').catch(() => null);
      if (hello?.capabilities.includes('driver_checkpoint') && hello.capabilities.includes('submit_task')) {
        return { implementation: 'rust', request, close };
      }
      await delay(30);
    }
    throw unavailable();
  } catch (error) {
    await close();
    throw error;
  }
}
