import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { readdir, access, mkdir, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';

const REQUEST_TIMEOUT_MS = 30000;

function appServerEnvironment() {
  const proxy = process.env.CODEX_APP_SERVER_PROXY;
  if (!proxy) return process.env;
  const local = 'localhost,127.0.0.1,::1';
  return { ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
    http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, NO_PROXY: local, no_proxy: local };
}

export async function codexBinary() {
  const executable = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const available = async file => {
    try { await access(file, constants.X_OK); return (await stat(file)).isFile(); }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
      return false;
    }
  };
  if (process.env.CODEX_BIN) { await access(process.env.CODEX_BIN, constants.X_OK); return process.env.CODEX_BIN; }
  for (const directory of (process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute)) {
    const file = path.join(directory, executable);
    if (await available(file)) return file;
  }
  const platform = { linux: 'linux', darwin: 'darwin', win32: 'windows' }[process.platform];
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  const directories = [process.env.VSCODE_EXTENSIONS, ...['.vscode', '.vscode-insiders', '.vscode-oss', '.cursor']
    .map(name => path.join(os.homedir(), name, 'extensions'))].filter(Boolean);
  for (const directory of new Set(directories)) {
    const names = await readdir(directory).catch(error => {
      if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return [];
      throw error;
    });
    const versions = names.filter(name => name.startsWith('openai.chatgpt-'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const name of versions) {
      const file = path.join(directory, name, 'bin', `${platform}-${arch}`, executable);
      if (await available(file)) return file;
    }
  }
  throw new Error('未找到 Codex 后台程序，请安装 Codex 扩展或配置 CODEX_BIN');
}

function connectSocket(url, headers) {
  return new Promise((resolve, reject) => {
    const connection = new WebSocket(url, { handshakeTimeout: 2000, headers });
    connection.once('error', reject);
    connection.once('open', () => {
      connection.off('error', reject);
      resolve(connection);
    });
  });
}

async function existingSocket(socket) {
  try { return await connectSocket('ws+unix://' + socket + ':/'); }
  catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
  }
}

async function connectExternal(endpoint, tokenFile) {
  const url = new URL(endpoint);
  if (url.protocol === 'unix:') {
    if (url.host || url.search || url.hash || !path.isAbsolute(decodeURIComponent(url.pathname)))
      throw new Error('Codex App Server Unix socket 地址无效');
    return connectSocket('ws+unix://' + decodeURIComponent(url.pathname) + ':/');
  }
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash
      || (url.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw new Error('Codex App Server 需要 Unix socket、本机 WebSocket 或加密 WebSocket');
  const token = tokenFile && (await readFile(tokenFile, 'utf8')).trim();
  if (tokenFile && (!token || /[\r\n]/.test(token))) throw new Error('Codex App Server token 文件无效');
  return connectSocket(url, token ? { Authorization: 'Bearer ' + token } : undefined);
}

// Linux relay processes reconnect to the same private Codex app-server.
// Other transports still use a relay-owned stdio instance.
export class CodexClient extends EventEmitter {
  constructor({ binary = codexBinary, spawnProcess = spawn, socket, endpoint, tokenFile } = {}) {
    super();
    this.binary = binary;
    this.spawnProcess = spawnProcess;
    this.socket = socket;
    this.endpoint = endpoint;
    this.tokenFile = tokenFile;
    this.readOnly = !!endpoint;
    this.pending = new Map();
    this.nextId = 0;
    this.generation = 0;
  }

  async openSocket() {
    const existing = await existingSocket(this.socket);
    if (existing) return existing;
    await mkdir(path.dirname(this.socket), { recursive: true, mode: 0o700 });
    const binary = await this.binary();
    const child = this.spawnProcess(binary, ['-c', 'thread_unload_delay_secs=0', 'app-server', '--listen', 'unix://' + this.socket], {
      detached: true, stdio: 'ignore', env: appServerEnvironment(),
    });
    let failure;
    child.once('error', error => { failure = error; });
    child.once('exit', (code, signal) => { failure = Error(`Codex 后台启动退出（${signal || code}）`); });
    child.unref();
    const deadline = Date.now() + 8000;
    do {
      const connected = await existingSocket(this.socket);
      if (connected) return connected;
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
      const websocket = this.endpoint ? this.websocket = await connectExternal(this.endpoint, this.tokenFile)
        : this.socket ? this.websocket = await this.openSocket() : null;
      const child = websocket ? null : this.child = this.spawnProcess(await this.binary(), ['-c', 'thread_unload_delay_secs=0', 'app-server', '--stdio'], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: appServerEnvironment(),
      });
      this.generation++;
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
    if (packet.method) this.emit(packet.id == null ? 'notification' : 'request', packet);
    else {
      const pending = this.pending.get(packet.id);
      if (!pending) return;
      this.pending.delete(packet.id);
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
    if (this.readOnly && !['initialize', 'fuzzyFileSearch', 'thread/goal/get'].includes(method) && !/\/(read|list)$/.test(method))
      return Promise.reject(Object.assign(new Error('外部 Codex 连接只支持读取'), { code: 'codex_runtime_owner_unverified', outcomeUnknown: false }));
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
          this.pending.set(id, { resolve: finishLate(onLateResult), reject: finishLate(onLateError) });
        } else this.pending.delete(id);
        reject(Object.assign(new Error(`Codex 后台尚未确认 ${method} 的结果，请先核对原生状态`), { code: 'CODEX_RPC_TIMEOUT' }));
      }, timeout);
      timer.unref();
      const finish = callback => value => { clearTimeout(timer); callback(value); };
      this.pending.set(id, { resolve: finish(resolve), reject: finish(reject) });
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
    const timer = setTimeout(() => failed(new Error('Codex 尚未确认收到回答，请核对卡片后重试')), 15000);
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
