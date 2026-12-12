import { once } from 'node:events';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { timing } from '../../task-timing.mjs';
import { agyError } from './client.mjs';
import { agy, idValue, turnId } from './state.mjs';

const serverName = 'ra-fusion';
const info = { name: 'Remote Agent Fusion', version: '1' };
const protocol = '2026-07-28';
const serverMeta = { 'io.modelcontextprotocol/serverInfo': info };
const entry = fileURLToPath(new URL('./mcp-stdio.mjs', import.meta.url));
export const agyMcpAvailable = native => native.available && native.protocolVersion === 1 && process.platform !== 'win32';
export const toolNotReady = () => agyError('temporarily_unavailable', 'agy_fusion_mcp_not_ready');

export async function requireAgyFusionTools({ ref, fusionMcp: tools }) {
  if (!tools || agy.sessions.get(ref.threadId)?.tools !== tools) throw toolNotReady();
  await tools.requireReady();
  return tools;
}

function ownTurn(ref) {
  const turn = agy.active.get(ref.threadId);
  return turn?.binding.deviceId === ref.deviceId && turn.binding.projectPath === ref.projectPath ? turn : null;
}

export function agyFusionToolArgs(tool) {
  if (!tool?.args || typeof tool.args !== 'object' || Array.isArray(tool.args)) return;
  const { toolSummary: _annotation, ...args } = tool.args;
  return args;
}
export const agyFusionToolName = tool => 'mcp_' + serverName + '_' + tool;

async function identify(ref, tool, args, signal, claims) {
  const turn = ownTurn(ref);
  if (!turn) throw Error('未核对到 Antigravity 主控的原生轮次');
  if (!claims.has(turn)) claims.set(turn, new Set());
  const claimed = claims.get(turn);
  return new Promise((resolve, reject) => {
    function finish(error, value) {
      clearTimeout(timer);
      agy.off('change', read);
      signal.removeEventListener('abort', cancelled);
      if (error) reject(error); else resolve(value);
    }
    const cancelled = () => finish(Error('原生 MCP 请求已结束'));
    const read = () => {
      if (signal.aborted || ownTurn(ref) !== turn) return cancelled();
      const matches = [...turn.nativeTools.values()].filter(row =>
        row.name === agyFusionToolName(tool) && isDeepStrictEqual(agyFusionToolArgs(row), args)
        && row.status === 'in_progress' && !claimed.has(row.toolCallId));
      if (matches.length > 1) return finish(Error('Antigravity 主控有多个同参数原生工具调用'));
      const id = matches[0]?.toolCallId;
      if (turn.accepted && idValue(id)) {
        claimed.add(id);
        finish(null, { id, params: { threadId: ref.threadId, turnId: turnId(turn), callId: id, tool, arguments: args } });
      }
    };
    const timer = setTimeout(() => finish(Error('Antigravity 原生工具调用未确认')), timing('fusion_tool_receipt'));
    agy.on('change', read);
    signal.addEventListener('abort', cancelled, { once: true });
    read();
  });
}

// The provisioned MCP server serves only the tools of a single native session.
export async function createAgyFusionChannel(tools, instructions) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agym-'));
  const socketPath = path.join(directory, 's');
  const exposed = tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations }));
  const sockets = new Set(), catalogs = new Set(), pending = new Map(), claims = new WeakMap();
  let attached, owner, closed = false, readyEvent = Promise.withResolvers();
  const server = createServer(socket => {
    sockets.add(socket);
    const requests = new Map();
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      sockets.delete(socket);
      if (catalogs.delete(socket) && !catalogs.size) readyEvent = Promise.withResolvers();
      for (const request of requests.values()) request.abort();
      lines.close();
    });
    lines.on('line', line => {
      let frame;
      try { frame = JSON.parse(line); } catch { socket.destroy(); return; }
      void handle(frame).catch(() => socket.destroy());
    });
    const send = (id, result, error) => new Promise((resolve, reject) => {
      if (socket.destroyed || !socket.writable) return reject(Error('Antigravity MCP 已断开'));
      socket.write(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }) + '\n',
        error => error ? reject(error) : resolve());
    });
    async function handle({ id, method, params }) {
      if (method === 'notifications/cancelled') { requests.get(params?.requestId)?.abort(); return; }
      if (id === undefined) return;
      const result = value => send(id, { resultType: 'complete', _meta: serverMeta, ...value });
      if (method === 'server/discover') return result({ supportedVersions: [protocol], capabilities: { tools: {} }, instructions });
      if (method === 'tools/list') {
        await result({ tools: exposed });
        if (socket.destroyed || closed) return;
        catalogs.add(socket);
        readyEvent.resolve(true);
        return;
      }
      if (method === 'ping') return result({});
      if (method !== 'tools/call') return send(id, null, { code: -32601, message: 'Unknown MCP method' });
      const controller = new AbortController();
      try {
        const context = attached;
        if (!context || !catalogs.has(socket) || !exposed.some(tool => tool.name === params?.name)
            || requests.has(id)) throw Error('Antigravity Fusion 工具通道不可用');
        requests.set(id, controller);
        const native = await identify(context.ref, params.name, params.arguments || {}, controller.signal, claims);
        if (context !== attached || controller.signal.aborted) throw Error('原生 MCP 请求已结束');
        if (context.workerToolInvoke) return await result(await context.workerToolInvoke(native.params, controller.signal));
        const reply = Promise.withResolvers();
        const abort = () => reply.reject(Error('原生 MCP 请求已结束'));
        controller.signal.addEventListener('abort', abort, { once: true });
        try {
          pending.set(native.id, { native, reply, controller });
          context.fusionChanged?.();
          await result(await reply.promise);
        } finally {
          pending.delete(native.id);
          controller.signal.removeEventListener('abort', abort);
        }
      } catch {
        if (!socket.destroyed && !controller.signal.aborted)
          await send(id, null, { code: -32603, message: 'Unconfirmed Antigravity Fusion tool request' });
      } finally {
        if (requests.get(id) === controller) requests.delete(id);
      }
    }
  });
  async function close() {
    if (closed) return;
    closed = true;
    readyEvent.resolve(false);
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
  try {
    const bound = once(server, 'listening');
    server.listen(socketPath);
    await bound;
    server.on('error', () => void close().catch(() => {}));
    await chmod(socketPath, 0o600);
    server.unref();
  } catch (error) {
    await close();
    throw error;
  }
  return {
    config: { name: serverName, command: process.execPath, args: [entry],
      env: [{ name: 'RA_AGY_FUSION_SOCKET', value: socketPath }] },
    assertReady() {
      if (!catalogs.size || closed) throw toolNotReady();
    },
    async requireReady() {
      const timeout = AbortSignal.timeout(timing('agy_rpc'));
      let abort;
      try {
        const available = catalogs.size || await Promise.race([readyEvent.promise, new Promise(resolve => {
          abort = () => resolve(false);
          timeout.addEventListener('abort', abort, { once: true });
        })]);
        if (!available) throw toolNotReady();
        this.assertReady();
      } finally { if (abort) timeout.removeEventListener('abort', abort); }
    },
    attach(context) {
      if (closed || attached && attached !== context || owner && owner !== context.ref.deviceId) throw toolNotReady();
      owner = context.ref.deviceId;
      attached = context;
    },
    detach(context) {
      if (attached !== context) return;
      attached = undefined;
      for (const { controller } of pending.values()) controller.abort();
    },
    requests: () => [...pending.values()].map(row => row.native),
    reply(id, result) {
      const request = pending.get(id);
      if (!request) throw Error('原生 MCP 请求已结束，未回复其他请求');
      pending.delete(id);
      request.reply.resolve({ content: result.contentItems.map(item => ({ type: 'text', text: item.text })), isError: !result.success });
    },
    close,
  };
}
