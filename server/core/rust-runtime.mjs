import { execFile, spawn } from 'node:child_process';
import fs, { constants } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareRustCoreDatabase } from './import-legacy.mjs';
import { connectRustCore } from './rust-client.mjs';
import { listenRustDriverHost } from './rust-driver-host.mjs';

const exec = promisify(execFile);
const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const restartDelay = 200;
const linkTimeout = 750;

function unavailable(retry = 'same_request') {
  return Object.assign(Error('kernel_unavailable'), { code: 'kernel_unavailable', retry });
}

function checkCommit(expected, actual) {
  if (actual === expected) return;
  throw Object.assign(Error('rust_core_build_commit_mismatch: source ' + expected + ', binary '
    + (/^[0-9a-f]{40,64}$/.test(actual || '') ? actual : '(missing or invalid)')), { code: 'rust_core_build_commit_mismatch' });
}

async function sourceCommit() {
  let stdout;
  try {
    ({ stdout } = await exec('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: sourceRoot, timeout: 3000 }));
  } catch (error) {
    throw Error('rust_core_source_commit_unavailable: cannot resolve Git HEAD in ' + sourceRoot, { cause: error });
  }
  const commit = stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw Error('rust_core_source_commit_unavailable: invalid Git HEAD');
  return commit;
}

export async function startRustExecutionCore(dataDir, { binary, capacity = 3, authorizeDispatch } = {}) {
  if (process.platform === 'win32') throw Error('rust_core_windows_driver_host_unverified');
  if (!path.isAbsolute(binary || '')) throw Error('rust_core_binary_required');
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) throw Error('invalid_dispatch_capacity');
  if (typeof authorizeDispatch !== 'function') throw Error('core_dispatch_authorization_required');
  await fs.access(binary, constants.X_OK);
  const expectedCommit = await sourceCommit();
  let version;
  try { version = (await exec(binary, ['--build-commit'], { timeout: 3000, maxBuffer: 1024 })).stdout.trim(); }
  catch (error) { throw Error('rust_core_build_commit_unavailable: ' + binary, { cause: error }); }
  checkCommit(expectedCommit, version);
  prepareRustCoreDatabase(dataDir);

  const socketDir = await fs.mkdtemp(path.join(dataDir, '.core-'));
  const socket = path.join(socketDir, 'r.sock');
  const driverSocket = path.join(socketDir, 'd.sock');
  const args = ['--database', path.join(dataDir, 'core.sqlite'), '--socket', socket,
    '--driver-socket', driverSocket, '--capacity', String(capacity), '--expected-build-commit', expectedCommit];
  const clients = new Set();
  let driver, child, exited, restartTimer, closed = false, closing, pageReader;

  function launch() {
    if (closed) return;
    const current = spawn(binary, args, { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
    child = current;
    current.on('error', error => console.error('[rust-core] process unavailable', error.code || 'spawn_failed'));
    exited = new Promise(resolve => current.once('close', (code, signal) => {
      if (child === current) child = null;
      if (pageReader?.child === current) {
        void pageReader.connection.then(client => client.close(), () => {});
        pageReader = undefined;
      }
      if (!closed) {
        console.error('[rust-core] restarting', signal || code);
        restartTimer = setTimeout(launch, restartDelay);
      }
      resolve();
    }));
  }

  async function connect(options) {
    const client = await connectRustCore(socket, options);
    try { checkCommit(expectedCommit, client.hello.build_commit); }
    catch (error) { client.close(); throw error; }
    return client;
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
    // A list scan must not sit behind a native submit or approval on the same socket.
    if (method === 'list_tasks' || method === 'capacity_snapshot') return pageRequest(current, method, params);
    let client;
    try {
      client = await connect({ connectTimeout: linkTimeout, timeout: 34000 });
    } catch (error) {
      if (error.code === 'rust_core_build_commit_mismatch') throw error;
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
    if (pageReader) void pageReader.connection.then(client => client.close(), () => {});
    pageReader = undefined;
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
      const hello = await request('hello').catch(error => {
        if (error.code === 'rust_core_build_commit_mismatch') throw error;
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
