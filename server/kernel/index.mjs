import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import Ajv2020 from 'ajv/dist/2020.js';
import { kernelSocketPath, listenKernel, readFrames, writeFrame } from './ipc.mjs';
import { createShadowReader } from './event-read.mjs';

const schemaDir = new URL('../../schemas/kernel/', import.meta.url);
const validator = new Ajv2020({ strict: false });
for (const file of fs.readdirSync(schemaDir)) {
  if (file.endsWith('.json')) validator.addSchema(JSON.parse(fs.readFileSync(new URL(file, schemaDir), 'utf8')));
}
const ipcId = 'https://remote-agent.invalid/schemas/kernel/ipc.json#/$defs/';
const validate = name => validator.getSchema(ipcId + name);
const validRequest = validate('request');
const replies = new Map(['hello', 'event_read'].map(method => [method, validate(method + '_result')]));
const boot_generation = randomUUID();
const read = createShadowReader(boot_generation);
const capabilities = [{ schema_version: 1, id: 'kernel.event_read', resource: 'task', provider: 'ra-kernel',
  availability: 'ready', async: 'no', cancel: 'none', queue: 'none', idempotency: 'read_only',
  recovery: ['cursor_reset'] }];
const fail = (code, retry = 'none') => ({ error: { code, retry } });
const sockets = new Set();

async function handle(socket) {
  let negotiated = false;
  for await (const request of readFrames(socket)) {
    const { id, schema_version, method, params } = request ?? {};
    if (typeof id !== 'string' || id.length === 0 || id.length > 160) break;
    let response;
    let disconnect = false;
    if (schema_version !== 1) {
      response = fail('unsupported_schema_version');
      disconnect = true;
    } else if (!replies.has(method)) response = fail('method_not_supported');
    else if (!validRequest(request)) response = fail('invalid_request');
    else if (method === 'hello') {
      if (!params.supported_versions.includes(1)) {
        response = fail('unsupported_schema_version');
        disconnect = true;
      } else if (params.role !== 'relay') response = fail('invalid_peer_role');
      else {
        negotiated = true;
        response = { result: { selected_version: 1, boot_generation, capabilities } };
      }
    } else if (!negotiated) response = fail('handshake_required');
    else {
      try { response = { result: await read(params) }; }
      catch (error) {
        if (['scope_denied', 'snapshot_token_expired'].includes(error.message)) response = fail(error.message);
        else {
          console.error('[ra-kernel] shadow ledger unavailable:', error.code || error.name);
          response = fail('shadow_ledger_unavailable', 'same_request');
        }
      }
    }
    if (Object.hasOwn(response, 'result') && !replies.get(method)(response.result)) {
      console.error('[ra-kernel] invalid response:', method);
      response = fail('invalid_kernel_result');
    }
    try { await writeFrame(socket, { id, schema_version: 1, ...response }); }
    catch (error) {
      if (error.message !== 'frame_too_large') throw error;
      await writeFrame(socket, { id, schema_version: 1, ...fail('frame_too_large') });
    }
    if (disconnect) break;
  }
  socket.end();
}

const server = net.createServer(socket => {
  sockets.add(socket);
  socket.setTimeout(30000, () => socket.destroy());
  socket.on('error', () => {});
  socket.once('close', () => sockets.delete(socket));
  void handle(socket).catch(() => socket.destroy());
});
server.maxConnections = 16;

function stop() {
  for (const socket of sockets) socket.destroy();
  server.close();
}

try {
  await listenKernel(server, kernelSocketPath());
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  console.log('[ra-kernel] read-only IPC ready', boot_generation);
} catch (error) {
  console.error('[ra-kernel] IPC startup failed:', error.code || error.message);
  process.exitCode = 1;
}
