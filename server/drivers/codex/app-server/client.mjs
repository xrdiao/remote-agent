import { timing } from '../../../task-timing.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { readdir, access, mkdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { configuredExecutable } from '../../../../lib/native-executable.mjs';
import { codexProtocolCompatibility } from './compatibility.mjs';

const REQUEST_TIMEOUT_MS = timing('codex_rpc');

function appServerEnvironment() {
  const proxy = process.env.CODEX_APP_SERVER_PROXY;
  if (!proxy) return process.env;
  const local = 'localhost,127.0.0.1,::1';
  return { ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
    http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, NO_PROXY: local, no_proxy: local };
}

async function canExecute(file) {
  await access(file, constants.X_OK);
  return (await stat(file)).isFile();
}

export async function codexBinary({ env = process.env, home = os.homedir() } = {}) {
  if (env.CODEX_BIN !== undefined) return configuredExecutable('CODEX_BIN', env.CODEX_BIN);
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const directories = new Set([...(env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir)),
    path.join(home, '.local', 'bin')]);
  for (const folder of directories) {
    const file = path.join(folder, name);
    if (await canExecute(file).catch(() => false)) return file;
  }

  const directory = env.VSCODE_EXTENSIONS || path.join(home, '.vscode', 'extensions');
  const platform = { linux: 'linux', darwin: 'darwin', win32: 'windows' }[process.platform];
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  const installed = await readdir(directory).catch(error => {
    if (error.code !== 'ENOENT' || env.VSCODE_EXTENSIONS) throw error;
    return [];
  });
  const versions = installed.filter(item => item.startsWith('openai.chatgpt-'))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const version of versions) {
    const file = path.join(directory, version, 'bin', `${platform}-${arch}`, name);
    try { if (await canExecute(file)) return file; }
    catch (error) { if (!['ENOENT', 'EACCES'].includes(error.code)) throw error; }
  }
  throw new Error('未找到 Codex 后台程序，请安装 Codex 扩展或配置 CODEX_BIN');
}

function connectSocket(socket) {
  return new Promise((resolve, reject) => {
    const connection = new WebSocket('ws+unix://' + socket + ':/', { handshakeTimeout: 2000 });
    connection.once('error', reject);
    connection.once('open', () => {
      connection.off('error', reject);
      resolve(connection);
    });
  });
}

async function existingSocket(socket) {
  try { return await connectSocket(socket); }
  catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
  }
}

// Linux relay processes reconnect to the same private Codex app-server.
// Other transports still use a relay-owned stdio instance.
export class CodexClient extends EventEmitter {
  constructor({ binary = codexBinary, spawnProcess = spawn, socket } = {}) {
    super();
    this.binary = binary;
    this.spawnProcess = spawnProcess;
    this.socket = socket;
    this.pending = new Map();
    this.nextId = 0;
    this.generation = 0;
    this.compatibilityProbe = codexProtocolCompatibility();
  }

  async openSocket(override) {
    const existing = await existingSocket(this.socket);
    if (existing) return existing;
    await mkdir(path.dirname(this.socket), { recursive: true, mode: 0o700 });
    const binary = override ?? await this.binary();
    const child = this.spawnProcess(binary, ['-c', 'thread_unload_delay_secs=0', 'app-server', '--listen', 'unix://' + this.socket], {
      detached: true, stdio: 'ignore', env: appServerEnvironment(),
    });
    let failure;
    child.once('error', error => { failure = error; });
    child.once('exit', (code, signal) => { failure = Error(`Codex 后台启动退出（${signal || code}）`); });
    child.unref();
    const deadline = Date.now() + timing('codex_start');
    do {
      const connected = await existingSocket(this.socket);
      if (connected) {
        this.protected = this.binary === codexBinary ? override !== undefined : undefined;
        return connected;
      }
      if (failure) throw failure;
      await delay(40);
    } while (Date.now() < deadline);
    child.kill();
    throw Error('Codex 后台 socket 启动超时');
  }

  connect() {
    if (this.ready) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      this.protected = undefined;
      const override = this.binary === codexBinary && process.env.CODEX_BIN !== undefined ? await this.binary() : undefined;
      const websocket = this.socket ? this.websocket = await this.openSocket(override) : null;
      const child = websocket ? null : this.child = this.spawnProcess(override ?? await this.binary(), ['-c', 'thread_unload_delay_secs=0', 'app-server', '--stdio'], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: appServerEnvironment(),
      });
      if (child && this.binary === codexBinary) this.protected = override !== undefined;
      this.generation++;
      this.compatibilityProbe = codexProtocolCompatibility();
      this.stderr = '';
      const transport = websocket || child;
      this.transport = transport;
      const lines = child && createInterface({ input: child.stdout });
      const closed = error => {
        if (this.transport !== transport) return;
        this.transport = null;
        this.child = null;
        this.websocket = null;
        this.ready = false;
        lines?.close();
        const disconnected = Object.assign(new Error(error.message, { cause: error }), { code: 'CODEX_RPC_DISCONNECTED' });
        for (const pending of this.pending.values()) pending.reject(disconnected);
        this.pending.clear();
        this.emit('disconnected', error);
      };
      if (websocket) {
        websocket.on('message', bytes => this.receive(JSON.parse(bytes)));
        websocket.on('error', closed);
        websocket.once('close', code => closed(Error(`Codex 后台连接已断开（${code}）`)));
      } else {
        child.stderr.on('data', data => { this.stderr = (this.stderr + data).slice(-4000); });
        lines.on('line', line => this.receive(JSON.parse(line)));
        child.once('error', closed);
        child.stdin.once('error', closed);
        child.once('exit', (code, signal) => closed(new Error(`Codex 后台已退出（${signal || code}）${this.stderr ? ': ' + this.stderr : ''}`)));
      }
      try {
        await this.request('initialize', { clientInfo: { name: 'remote-agent', version: '1.0' }, capabilities: { experimentalApi: true } });
        this.notify('initialized');
        this.ready = true;
      } catch (error) {
        websocket?.close();
        child?.kill();
        closed(error);
        throw error;
      }
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  receive(packet) {
    if (packet.method) {
      this.compatibilityProbe.request(packet);
      this.emit(packet.id == null ? 'notification' : 'request', packet);
    } else {
      const pending = this.pending.get(packet.id);
      if (!pending) return;
      this.pending.delete(packet.id);
      this.compatibilityProbe.response(pending.method, packet.result, packet.error);
      if (packet.error) pending.reject(Object.assign(new Error(packet.error.message), { code: packet.error.code }));
      else pending.resolve(packet.result);
    }
  }

  write(packet) {
    const data = JSON.stringify(packet);
    if (this.websocket) this.websocket.send(data);
    else this.child.stdin.write(data + '\n');
  }
  request(method, params = {}, { onLateResult, onLateError = () => {}, lateSignal, timeout = REQUEST_TIMEOUT_MS } = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (onLateResult && !lateSignal?.aborted) {
          const cancel = () => this.pending.delete(id);
          const finishLate = callback => value => {
            lateSignal?.removeEventListener('abort', cancel);
            callback(value);
          };
          lateSignal?.addEventListener('abort', cancel, { once: true });
          this.pending.set(id, { method, resolve: finishLate(onLateResult), reject: finishLate(onLateError) });
        } else this.pending.delete(id);
        reject(Object.assign(new Error(`Codex 后台尚未确认 ${method} 的结果，请先核对原生状态`), { code: 'CODEX_RPC_TIMEOUT' }));
      }, timeout);
      timer.unref();
      const finish = callback => value => { clearTimeout(timer); callback(value); };
      this.pending.set(id, { method, resolve: finish(resolve), reject: finish(reject) });
      try { this.write({ id, method, params }); }
      catch (error) { this.pending.delete(id); finish(reject)(error); }
    });
  }
  notify(method, params) { this.write({ method, ...(params === undefined ? {} : { params }) }); }
  reply(id, result) { this.write({ id, result }); }
  async replyToRequest(request, result) {
    const { threadId, turnId } = request.params;
    let received, failed;
    const confirmation = new Promise((resolve, reject) => { received = resolve; failed = reject; });
    const notify = ({ method, params }) => {
      if (params?.threadId !== threadId) return;
      if (method === 'serverRequest/resolved' && params.requestId === request.id) received();
      if (method === 'thread/closed' || method === 'turn/completed' && params.turn.id === turnId)
        failed(new Error('Codex 会话已结束，未确认收到回答'));
    };
    this.on('notification', notify);
    this.once('disconnected', failed);
    const timer = setTimeout(() => failed(new Error('Codex 尚未确认收到回答，请核对卡片后重试')), timing('codex_decision'));
    try {
      this.reply(request.id, result);
      await confirmation;
    } finally {
      clearTimeout(timer);
      this.off('notification', notify);
      this.off('disconnected', failed);
    }
  }
  reject(id, message) { this.write({ id, error: { code: -32601, message } }); }
  close() {
    this.websocket?.close();
    this.child?.kill();
  }
}
