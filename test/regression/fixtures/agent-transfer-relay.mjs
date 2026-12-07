import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const home = homedir();
assert.equal(home, process.env.RA_TRANSFER_FIXTURE_HOME);
assert(path.basename(home).startsWith('relay-'));
assert.equal(process.env.RA_MCP_TEST_ROOT, path.join(home, 'workspace'));

const { addDevice, computerId, listDevices, DATA_DIR } = await import('../../../lib/auth.mjs');
const { createPairedHubAdapter, localHubBindingPath } = await import('../../../server/hub/adapter.mjs');
const { hubKeyPair } = await import('../../../server/hub/protocol.mjs');
const { agentTransferStatus, cancelAgentTransfer, prepareAgentTransfer, startAgentTransfer }
  = await import('../../../server/http/transfer/agent.mjs');

const device = listDevices()[0] ?? addDevice('isolated transfer test', {
  publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
}).device;
const bindingPath = localHubBindingPath(DATA_DIR);
let adapter, gate, packetGate, control = true;
const keys = fs.existsSync(bindingPath) ? JSON.parse(fs.readFileSync(bindingPath, 'utf8')) : hubKeyPair();
const authorized = () => control;
const send = WebSocket.prototype.send;
WebSocket.prototype.send = function (data, ...args) {
  if (packetGate && typeof data === 'string') {
    const frame = JSON.parse(data);
    if (frame.type === 'result' && frame.data?.bytes && ++packetGate.count === packetGate.block) {
      packetGate.release = () => send.call(this, data, ...args);
      process.send({ event: 'packet-gated', block: packetGate.block });
      return;
    }
  }
  return send.call(this, data, ...args);
};
const pairedHub = {
  async readAgentTransfer(device, source, read, options) {
    if (gate && gate.offset === read.offset && gate.phase === read.agent) {
      let release;
      const opened = new Promise(resolve => { release = resolve; });
      gate.release = release;
      const abort = () => release();
      options?.signal?.addEventListener('abort', abort, { once: true });
      process.send({ event: 'gated', phase: read.agent, offset: read.offset });
      try { await opened; }
      finally { options?.signal?.removeEventListener('abort', abort); }
      options?.signal?.throwIfAborted();
    }
    return adapter.readAgentTransfer(device, source, read, options);
  },
};

const handlers = {
  connect({ issuer, hubKey, certificate }) {
    if (!fs.existsSync(bindingPath)) {
      fs.mkdirSync(path.dirname(bindingPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(bindingPath, JSON.stringify({ ...keys, url: issuer.replace('https:', 'wss:') + '/adapter',
        deviceId: device.id, control: true, hubKey }), { mode: 0o600 });
    }
    adapter = createPairedHubAdapter({ tls: { ca: certificate } });
  },
  directory: () => adapter.describe(device),
  gatePacket(block) { packetGate = { block, count: 0 }; },
  releasePacket() {
    const blocked = packetGate;
    packetGate = undefined;
    blocked?.release?.();
  },
  gate(value) { gate = value; },
  release({ disconnect = false, revoke = false } = {}) {
    if (disconnect) adapter.close();
    if (revoke) control = false;
    const pending = gate;
    gate = undefined;
    pending?.release?.();
  },
  allow() { control = true; },
  async transfer({ id, args }) {
    const prepared = args && await prepareAgentTransfer({ device, pairedHub, args, authorized });
    return startAgentTransfer({ device, pairedHub, id, prepared, authorized });
  },
  status: id => agentTransferStatus({ device, id }),
  cancel: id => cancelAgentTransfer({ device, id }),
  invoke: async envelope => JSON.parse((await adapter.invokePeer(device, envelope)).content[0].text),
};

process.on('message', async ({ seq, method, args }) => {
  try { process.send({ seq, value: await handlers[method](args) }); }
  catch (error) { process.send({ seq, error: error.message }); }
});
process.on('disconnect', () => { adapter?.close(); process.exit(0); });
process.send({ event: 'identity', id: computerId(), publicKey: keys.publicKey });
