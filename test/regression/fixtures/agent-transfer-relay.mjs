import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

const home = homedir();
assert.equal(home, process.env.RA_TRANSFER_FIXTURE_HOME);
assert(path.basename(home).startsWith('relay-'));
assert.equal(process.env.RA_MCP_TEST_ROOT, path.join(home, 'workspace'));

const { addDevice, computerId, listDevices, removeDevice, DATA_DIR } = await import('../../../lib/auth.mjs');
const { createPairedHubAdapter, localHubBindingPath } = await import('../../../server/hub/adapter.mjs');
const { hubKeyPair, hubPacket } = await import('../../../server/hub/protocol.mjs');
const { agentTransferStatus, cancelAgentTransfer, prepareAgentTransfer, startAgentTransfer }
  = await import('../../../server/http/transfer/agent.mjs');

const { agentPeerTransport, receivePeerAgent } = await import('../../../server/peer/agent.mjs');
const { dispatchCompact } = await import('../../../server/integrations/ra-mcp/compact.mjs');
const lite = process.env.RA_TEST_LINUX_LITE === '1'
  ? await import('../../../server/integrations/ra-mcp/linux-lite.mjs') : null;
const profile = lite?.createLinuxLiteDispatch(new AbortController().signal);
const handleApi = lite ? null : (await import('../../../server/http/api.mjs')).handleApi;
const { peerFingerprint, revokeWorkspacePeer, trustWorkspacePeer, writePeerFile } = await import('../../../server/peer/access.mjs');

const device = listDevices()[0] ?? addDevice('isolated transfer test', {
  publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
}).device;
const bindingPath = localHubBindingPath(DATA_DIR);
let adapter, directServer, receiptMcp, receiptDevice, gate, packetGate, dropSubmitResponse, control = true;
const getReceiptTickets = () => receiptMcp?.auth.receiptTickets;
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
  if (dropSubmitResponse && typeof data === 'string') {
    const frame = JSON.parse(data);
    if (frame.type === 'result' && frame.result?.content?.[0]?.text) {
      const row = JSON.parse(frame.result.content[0].text);
      if (row.operation === 'submit_task' && row.state === 'ACKNOWLEDGED') {
        dropSubmitResponse = false;
        process.send({ event: 'dropped-submit', operation_id: row.operation_id });
        return;
      }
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

let core, taskPort, startingCore;
function ensureCore() {
  if (lite) return;
  return startingCore ??= (async () => {
    const { openRustExecutionCore } = await import('../../../server/core/lifecycle.mjs');
    const { createRustHubAuthority, createRustMcpTaskPort } = await import('../../../server/core/mcp.mjs');
    const hub = createRustHubAuthority();
    core = await openRustExecutionCore(DATA_DIR, { binary: process.env.RA_RUST_CORE_BIN, transport: 'stdio',
      authorizeDispatch: authority => authority.authorization_ref === 'mcp-oauth'
        ? receiptMcp?.auth.canDispatch({ device: authority.device_id, client: authority.principal_id }) === true
        : hub.permits(authority) });
    taskPort = createRustMcpTaskPort(core, computerId, hub);
  })();
}

const handlers = {
  async receiptListen() {
    await ensureCore();
    const server = createServer((req, res) => receiptMcp.handle(req, res, new URL(req.url, origin)));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    receiptDevice = addDevice('isolated direct OAuth controller', {
      publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    }).device;
    const client = randomBytes(24).toString('base64url');
    const token = randomBytes(32).toString('base64url');
    const exp = Date.now() + 300000;
    const row = { client, device: receiptDevice.id, scope: 'ra:read ra:control', aud: origin + '/mcp', version: 2, exp };
    fs.writeFileSync(path.join(DATA_DIR, 'ra-mcp-oauth.json'), JSON.stringify({
      clients: [{ id: client, exp }], codes: [], tokens: [
        { ...row, kind: 'access', hash: createHash('sha256').update(token).digest('hex') },
        { ...row, kind: 'refresh', hash: randomBytes(32).toString('hex') },
      ],
    }), { mode: 0o600 });
    const { createMcpHttpServer } = await import('../../../server/integrations/ra-mcp/http-server.mjs');
    receiptMcp = createMcpHttpServer(origin, { getPairedHub: () => pairedHub, taskPort,
      ...(lite && { definitions: lite.linuxLiteToolSurface, dispatch: profile.mcp }) });
    return { origin, token };
  },
  async stagedCancelFixture() {
    await ensureCore();
    const database = new DatabaseSync(path.join(DATA_DIR, 'core.sqlite'));
    try {
      database.exec('PRAGMA busy_timeout=1000');
      const insert = database.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?)');
      const create = owner => {
        const task_id = randomUUID(), at = Date.now();
        const project = path.join(home, 'workspace');
        insert.run(task_id, owner.id, 'opencode', 'QUEUED', 0, JSON.stringify({
          task_id, device: owner.id, app: 'opencode', state: 'QUEUED', project,
          project_scope: project, prompt: 'Isolated staged cancellation task', created: at, updated: at,
        }));
        return task_id;
      };
      return { task: create(receiptDevice), sibling: create(receiptDevice), foreign: create(device) };
    } finally { database.close(); }
  },
  revokeReceiptOwner() { removeDevice(receiptDevice.id); },
  async directListen() {
    await ensureCore();
    directServer ??= createServer((req, res) => profile
      ? receivePeerAgent(req, res, { dispatch: profile.peer, getReceiptTickets })
      : handleApi(req, res, new URL(req.url, 'http://127.0.0.1').pathname, undefined, undefined, undefined, getReceiptTickets, taskPort));
    await new Promise(resolve => directServer.listen(0, '127.0.0.1', resolve));
    return { id: computerId(), address: 'http://127.0.0.1:' + directServer.address().port, fingerprint: peerFingerprint() };
  },
  directPair({ id, address, fingerprint, root }) {
    trustWorkspacePeer(id, fingerprint);
    writePeerFile('peer.json', { agentControlDevice: device.id, ...(root && { agentWorkspaceRoot: root }), targets: { [id]: address } });
  },
  directInvoke: async ({ tool, ...envelope }) => JSON.parse((await (profile?.mcp ?? dispatchCompact)({
    device, scope: 'ra:read ra:control', client: 'isolated-direct-peer-client',
  }, tool, envelope, { taskPort, pairedHub: agentPeerTransport(), ...(lite && { describedTools: lite.linuxLiteToolSurface }) })).content[0].text),
  async ticketFallback({ computer_id, params, hubError }) {
    let hubCalls = 0;
    const transport = agentPeerTransport({
      describe: () => ({ devices: [{ computer_id, online: true, route: 'paired_hub' }] }),
      invokePeer() { hubCalls++; return hubPacket({ error: hubError }); },
    });
    const result = await transport.invokePeer(device, { computer_id, params, tool: 'ra_read', action: 'operation_status' },
      { scope: 'ra:read' });
    return { hubCalls, result: JSON.parse(result.content[0].text) };
  },
  async submitFallback({ computer_id, params, hubError, unsent }) {
    let hubCalls = 0;
    const transport = agentPeerTransport({
      describe: () => ({ devices: [{ computer_id, online: true, route: 'paired_hub' }] }),
      invokePeer(_device, invocation, options) {
        assert.equal(invocation.action, 'submit_task');
        hubCalls++;
        if (unsent) options.onUnsent();
        return hubPacket(hubError === 'operation_receipt_unconfirmed' ? { state: 'UNKNOWN', error: hubError } : { error: hubError });
      },
    });
    const packet = await transport.invokePeer(device, { computer_id, params, tool: 'ra_control', action: 'submit_task' },
      { scope: 'ra:read ra:control' });
    return { hubCalls, result: JSON.parse(packet.content[0].text) };
  },
  directRevoke: revokeWorkspacePeer,
  async connect({ issuer, hubKey, certificate }) {
    await ensureCore();
    if (!fs.existsSync(bindingPath)) {
      fs.mkdirSync(path.dirname(bindingPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(bindingPath, JSON.stringify({ ...keys, url: issuer.replace('https:', 'wss:') + '/adapter',
        deviceId: device.id, control: true, hubKey }), { mode: 0o600 });
    }
    adapter = createPairedHubAdapter({ tls: { ca: certificate }, getReceiptTickets, taskPort,
      ...(lite && { dispatch: profile.peer, tools: lite.linuxLiteHubCapabilities }) });
  },
  directory: () => adapter.describe(device),
  gatePacket(block) { packetGate = { block, count: 0 }; },
  releasePacket() {
    const blocked = packetGate;
    packetGate = undefined;
    blocked?.release?.();
  },
  gate(value) { gate = value; },
  dropSubmitResponse() { dropSubmitResponse = true; },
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
process.on('disconnect', async () => { adapter?.close(); await core?.close(); process.exit(0); });
process.send({ event: 'identity', id: computerId(), publicKey: keys.publicKey });
