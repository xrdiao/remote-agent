import { listenWorkerMail } from './worker-mail-port.mjs';
import { execFile, spawn } from 'node:child_process';
import fs, { constants } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { connectRustCore, connectRustStdio } from './rust-client.mjs';
import { expectedRustBuild } from '../../lib/rust-provenance.mjs';
import { listenRustDriverHost, rustDriverHandler } from './rust-driver-host.mjs';
import { IS_WIN } from '../../lib/platform.mjs';
import { coreDriverCatalogArgs } from '../agents/core-catalog.mjs';
import { timing } from '../task-timing.mjs';

const exec = promisify(execFile);
const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const restartDelay = 200;
const linkTimeout = 750;
const maxIdleClients = 4;
const writerBusyExit = 73;

function unavailable(retry = 'same_request') {
  return Object.assign(Error('kernel_unavailable'), { code: 'kernel_unavailable', retry });
}

function checkCommit(expected, actual) {
  if (actual === expected) return;
  throw Object.assign(Error('rust_core_build_commit_mismatch: source ' + expected + ', binary '
    + (/^[0-9a-f]{40,64}$/.test(actual || '') ? actual : '(missing or invalid)')), { code: 'rust_core_build_commit_mismatch' });
}

export async function startRustExecutionCore(dataDir, {
  binary = path.join(sourceRoot, 'bin', IS_WIN ? 'ra-core.exe' : 'ra-core'),
  capacity = 3, fusionWorkerCapacity = 3, authorizeDispatch, enabledDrivers, transport = IS_WIN ? 'stdio' : 'socket',
} = {}) {
  if (!['stdio', 'socket'].includes(transport) || IS_WIN && transport !== 'stdio') throw Error('rust_core_invalid_transport');
  const stdio = transport === 'stdio';
  if (!path.isAbsolute(binary || '')) throw Error('rust_core_binary_required');
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) throw Error('invalid_dispatch_capacity');
  if (!Number.isInteger(fusionWorkerCapacity) || fusionWorkerCapacity < 1 || fusionWorkerCapacity > 100)
    throw Error('invalid_fusion_worker_concurrency');
  if (typeof authorizeDispatch !== 'function') throw Error('core_dispatch_authorization_required');
  await fs.access(binary, constants.X_OK);
  const { commit: expectedCommit, manifestSha256 } = await expectedRustBuild(sourceRoot, binary);
  let version;
  try { version = (await exec(binary, ['--build-commit'], { timeout: 3000, maxBuffer: 1024 })).stdout.trim(); }
  catch (error) { throw Error('rust_core_build_commit_unavailable: ' + binary, { cause: error }); }
  checkCommit(expectedCommit, version);
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });

  const socketPrefix = path.join(dataDir, '.core-');
  // Preserve private sockets for data directories that exceed sockaddr_un.
  const shortPrefix = Buffer.byteLength(socketPrefix + 'XXXXXX/d.sock') < 104 ? socketPrefix : '/tmp/ra-core-';
  const socketDir = stdio ? null : await fs.mkdtemp(shortPrefix);
  const socket = socketDir && path.join(socketDir, 'r.sock');
  const driverSocket = socketDir && path.join(socketDir, 'd.sock');
  const args = [...coreDriverCatalogArgs(enabledDrivers), '--database', path.join(dataDir, 'core.sqlite'), '--capacity', String(capacity),
    '--fusion-worker-capacity', String(fusionWorkerCapacity), '--expected-build-commit', expectedCommit, '--driver-phase-fences', 'required',
    '--cancel-confirmation-ms', String(timing('cancel_confirmation')), ...(stdio ? ['--transport', 'stdio']
      : ['--socket', socket, '--driver-socket', driverSocket, '--parent-pid', String(process.pid)])];
  const clients = new Set();
  const idle = [];
  let workerMail, driver, child, exited, restartTimer, closed = false, closing, pageReader, pipe, startupError;

  function launch() {
    if (closed) return;
    const current = spawn(binary, args, { stdio: stdio ? ['pipe', 'pipe', 'inherit'] : ['ignore', 'ignore', 'inherit'], windowsHide: true });
    child = current;
    current.on('error', error => console.error('[rust-core] process unavailable', error.code || 'spawn_failed'));
    if (stdio) {
      const handle = rustDriverHandler(async (method, input) => {
        const client = await connection;
        if (closed || child !== current) throw unavailable();
        return client.request(method, input, 3000);
      }, (authority, action, fresh) => !closed && child === current && authorizeDispatch(authority, action, fresh), workerMail);
      const connection = connectRustStdio(current, handle).then(verify);
      void connection.catch(() => {});
      pipe = { child: current, connection };
    }
    exited = new Promise(resolve => current.once('close', (code, signal) => {
      if (child === current) child = null;
      if (pipe?.child === current) pipe = undefined;
      for (const slot of clients) {
        if (slot.child !== current) continue;
        slot.client.close();
        clients.delete(slot);
      }
      for (let index = idle.length - 1; index >= 0; index--) {
        if (idle[index].child === current) idle.splice(index, 1);
      }
      if (pageReader?.child === current) {
        void pageReader.connection.then(client => client.close(), () => {});
        pageReader = undefined;
      }
      if (!closed && code === writerBusyExit) {
        startupError = Object.assign(Error('kernel_data_directory_already_in_use'), { code: 'kernel_data_directory_already_in_use' });
      } else if (!closed) {
        console.error('[rust-core] restarting', signal || code);
        restartTimer = setTimeout(launch, restartDelay);
      }
      resolve();
    }));
  }

  function verify(client) {
    try {
      checkCommit(expectedCommit, client.hello.build_commit);
      if (manifestSha256 && client.hello.release_manifest_sha256 !== manifestSha256) throw Error('rust_core_release_manifest_mismatch');
    }
    catch (error) { client.close(); throw error; }
    return client;
  }

  async function connect(options) {
    return verify(await connectRustCore(socket, options));
  }

  async function pageRequest(current, method, params) {
    if (pageReader?.child !== current) {
      const connection = connect({ connectTimeout: linkTimeout, timeout: 3000 });
      pageReader = { child: current, connection };
    }
    const reader = pageReader;
    let client;
    try {
      client = await reader.connection;
      if (closed || current !== child) throw unavailable();
      return await client.request(method, params);
    } catch (error) {
      if (!client || error.code === 'kernel_unavailable') {
        if (pageReader === reader) pageReader = undefined;
        client?.close();
      }
      throw error.code ? error : unavailable();
    }
  }

  async function request(method, params) {
    if (closed || !child) throw unavailable();
    const current = child;
    if (stdio) {
      const active = pipe;
      if (!active || active.child !== current) throw unavailable();
      const link = await active.connection;
      if (closed || child !== current) throw unavailable();
      return method === 'hello' ? link.hello : link.request(method, params,
        method === 'list_tasks' || method === 'capacity_snapshot' ? 3000 : 34000);
    }
    // A list scan must not sit behind a native submit or approval on the same socket.
    if (method === 'list_tasks' || method === 'list_task_occupancy' || method === 'capacity_snapshot') return pageRequest(current, method, params);
    let slot = idle.pop();
    try {
      if (!slot) {
        const client = await connect({ connectTimeout: linkTimeout, timeout: 34000 });
        slot = { child: current, client };
        clients.add(slot);
      }
    } catch (error) {
      if (error.code === 'rust_core_build_commit_mismatch' || error.message === 'rust_core_release_manifest_mismatch') throw error;
      throw unavailable();
    }
    let reusable = true;
    try {
      if (closed || child !== current || slot.child !== current) throw unavailable();
      return method === 'hello' ? slot.client.hello : await slot.client.request(method, params);
    } catch (error) {
      reusable = error.code !== 'kernel_unavailable';
      throw error;
    } finally {
      if (reusable && !closed && child === current && idle.length < maxIdleClients) {
        idle.push(slot);
      } else {
        clients.delete(slot);
        slot.client.close();
      }
    }
  }

  function close() {
    if (closing) return closing;
    closed = true;
    const workerMailClosed = workerMail?.close();
    clearTimeout(restartTimer);
    for (const slot of clients) slot.client.close();
    clients.clear();
    idle.length = 0;
    if (pageReader) void pageReader.connection.then(client => client.close(), () => {});
    pageReader = undefined;
    const current = child;
    const driverClosed = driver && new Promise((resolve, reject) =>
      driver.close(error => error ? reject(error) : resolve()));
    current?.kill('SIGTERM');
    const force = current && setTimeout(() => current.kill('SIGKILL'), 2000);
    force?.unref();
    closing = Promise.all([exited, driverClosed, workerMailClosed]).then(() => socketDir && fs.rm(socketDir, { recursive: true, force: true }))
      .finally(() => clearTimeout(force));
    return closing;
  }

  try {
    workerMail = await listenWorkerMail(request, (authority, action, fresh) =>
      !closed && authorizeDispatch(authority, action, fresh), dataDir, socketDir && path.join(socketDir, 'm.sock')).catch(error => {
      console.error('[rust-core] worker mailbox unavailable', error.code || 'listen_failed');
    });
    if (!stdio) driver = await listenRustDriverHost(driverSocket, socket, {
      workerMail,
      authorizeDispatch: (authority, action, fresh) => !closed && authorizeDispatch(authority, action, fresh),
    });
    launch();
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      if (startupError) throw startupError;
      const hello = await request('hello').catch(error => {
        if (error.code === 'rust_core_build_commit_mismatch' || error.message === 'rust_core_release_manifest_mismatch') throw error;
        return null;
      });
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
