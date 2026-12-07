import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import Ajv2020 from 'ajv/dist/2020.js';
import { kernelSocketPath, listenKernel, readFrames, writeFrame } from './ipc.mjs';
import { createShadowReader } from './event-read.mjs';
import { createOwnedLedger } from './owned-ledger.mjs';
import { createOwnedOutbox } from './owned-outbox.mjs';
import { ledgerInventory } from './ledger-inventory.mjs';
import { requestSeat } from './seat-bridge.mjs';
import { taskAgentIds } from '../agents/definitions.mjs';
import { createDispatchSeats } from './dispatch-seats.mjs';
import { b2Enabled, diskRecord, ownerOf, pathFor, storageRoot } from './ledger-owners.mjs';

const schemaDir = new URL('../../schemas/kernel/', import.meta.url);
const validator = new Ajv2020({ strict: false });
for (const file of fs.readdirSync(schemaDir)) {
  if (file.endsWith('.json')) validator.addSchema(JSON.parse(fs.readFileSync(new URL(file, schemaDir), 'utf8')));
}
const ipcId = 'https://remote-agent.invalid/schemas/kernel/ipc.json#/$defs/';
const validate = name => validator.getSchema(ipcId + name);
const validRequest = validate('request');
const b2Methods = ['ledger_write', 'ledger_read', 'ledger_cutover', 'seat_check', 'ledger_inventory', 'driver_report'];
const b3Methods = ['capacity_report', 'capacity_snapshot', 'dispatch_claim'];
const replies = new Map(['hello', 'event_read', ...b2Methods, ...b3Methods].map(method => [method, validate(method + '_result')]));
const boot_generation = randomUUID();
const read = createShadowReader(boot_generation);
const owned = createOwnedLedger(boot_generation, {
  assertDispatchStart: row => seats.assertStart(row), releaseDispatchSeat: id => seats.releaseTask(id),
});
const seats = createDispatchSeats({
  capacityRows: app => owned.capacity(app), readTask: id => diskRecord(pathFor('task', id))?.row,
});
const outbox = createOwnedOutbox(boot_generation);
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
    } else if (!replies.has(method) || b3Methods.includes(method) && !storageRoot()) response = fail('method_not_supported');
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
    else if (b3Methods.includes(method)) {
      try {
        if (method === 'capacity_report') response = { result: seats.report(params) };
        else if (method === 'dispatch_claim') response = { result: seats.claim(params) };
        else response = { result: seats.describe(params.app ? [params.app] : taskAgentIds, params.authority) };
      } catch (error) { response = fail(error.message); }
    } else if (b2Methods.includes(method)) {
      if (!b2Enabled() && method !== 'ledger_cutover') response = fail('method_not_supported');
      else {
        try {
          let value;
          if (method === 'ledger_write') {
            value = owned.write(params);
            if (params.kind === 'task') outbox.note(params.row);
          }
          else if (method === 'ledger_read') value = owned.read(params);
          else if (method === 'ledger_cutover') value = owned.cutover(params);
          else if (method === 'ledger_inventory') value = await ledgerInventory();
          else if (method === 'driver_report') {
            value = owned.report(params);
            if (!value.duplicate) outbox.note(params.legacy_update.row);
          }
          else {
            const row = diskRecord(pathFor('task', params.task_id))?.row;
            if (!row || ownerOf(row) !== 'kernel' || row.state !== 'QUEUED') throw Error('invalid_kernel_seat_request');
            value = await requestSeat({ ...params, holders: owned.capacity(row.app) });
          }
          response = { result: value };
        } catch (error) { response = fail(error.message); }
      }
    } else {
      try {
        response = { result: params.relay_outbox && b2Enabled() ? outbox.read(params) : await read(params) };
      }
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
  console.log('[ra-kernel] IPC ready', boot_generation);
} catch (error) {
  console.error('[ra-kernel] IPC startup failed:', error.code || error.message);
  process.exitCode = 1;
}
