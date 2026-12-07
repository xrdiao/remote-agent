import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test, { after } from 'node:test';
import WebSocket from 'ws';

const [A, B, C] = ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 'cccccccccccccccc'];
const fixtures = globalThis[Symbol.for('ra.final-integrated.fixture')];
const fixtureRoot = fixtures ? process.env.RA_MCP_TEST_ROOT : fs.mkdtempSync(path.join(tmpdir(), 'ra-hub-peer-test-'));
if (!fixtures) {
  process.env.HOME = process.env.USERPROFILE = process.env.RA_MCP_TEST_ROOT = fixtureRoot;
  process.env.RA_MCP_TASKS_DIR = path.join(fixtureRoot, 'tasks');
  after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
}
const { addDevice, computerId } = await import('../../lib/auth.mjs');
const { handleApi } = await import('../../server/http/api.mjs');
const { prepareTransferDownload } = await import('../../server/http/transfer.mjs');
const { createPairedHubAdapter, localHubBindingPath } = await import('../../server/hub/adapter.mjs');
const { createSelfHostedHub } = await import('../../server/hub/hub-server.mjs');
const { hubKeyPair, hubPacket } = await import('../../server/hub/protocol.mjs');
const { createHubRouter } = await import('../../server/hub/router.mjs');
const { openHubStore } = await import('../../server/hub/storage.mjs');
const { dispatchCompact } = await import('../../server/integrations/ra-mcp/compact.mjs');
const { initializeDurableTaskDispatch } = await import('../../server/integrations/ra-mcp/tools.mjs');

const value = packet => JSON.parse(packet.content[0].text);
const read = (computer_id = B) => ({ computer_id, tool: 'ra_read', action: 'list_devices' });
const lookup = params => ({ computer_id: B, tool: 'ra_read', action: 'operation_status', params });
const create = (params = {}) => {
  const { client_request_id = crypto.randomUUID(), ...fields } = params;
  return { computer_id: B, tool: 'ra_control', action: 'create_file', params: {
    path: 'hub-' + client_request_id + '.txt', content: 'isolated file', client_request_id, ...fields,
  } };
};
const submit = params => ({ computer_id: B, tool: 'ra_control', action: 'submit_task', params: {
  app: 'codex', project_path: fixtureRoot, session_policy: 'new', prompt: 'Synthetic task',
  client_request_id: crypto.randomUUID(), ...params,
} });

function enroll(store, id, key) {
  const request = store.request('device', id, { code: store.createInvite('device'), key, label: id });
  store.decide(request.id, true);
}

function temp(name) {
  return fs.mkdtempSync(path.join(fixtureRoot, name + '-'));
}

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function until(read) {
  const end = Date.now() + 4000;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await delay(20);
  }
  assert.fail('timed out waiting for the fixture directory');
}

test('Hub CLI stores directed grants and cascades device revoke and recovery', t => {
  const directory = temp('peer-cli');
  const store = openHubStore(directory, { initialize: true });
  t.after(() => store.close());
  for (const id of [A, B, C]) enroll(store, id, hubKeyPair().publicKey);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['server/hub/main.mjs', ...args], {
    env: { ...process.env, RA_HUB_DATA_DIR: directory, NODE_NO_WARNINGS: '1' }, encoding: 'utf8',
  }));
  assert.throws(() => store.grantPeer(A, A, 'ra:read'), /invalid_peer_pair/);
  assert.throws(() => store.grantPeer(A, B, 'ra:control'), /invalid_peer_scope/);
  assert.throws(() => store.grantPeer(A, '1111111111111111', 'ra:read'), /unknown_computer/);
  assert.equal(cli('peer-grant', A, B, 'ra:read').scope, 'ra:read');
  assert.deepEqual(cli('peer-grants', B), []);
  assert.equal(cli('peer-grants', A)[0].target, B);
  assert.equal(cli('peer-revoke', A, B).revoked, true);
  assert.equal(store.peerGrant(A, B), undefined);
  store.grantPeer(A, B, 'ra:read ra:control');
  store.grantPeer(B, C, 'ra:read');
  store.grantPeer(C, A, 'ra:read');
  assert.equal(store.revoke('device', B), true);
  assert.deepEqual(store.listPeerGrants().map(({ source, target }) => [source, target]), [[C, A]]);
  store.recover(store.initialRecovery);
  assert.deepEqual(store.listPeerGrants(), []);
  assert.deepEqual(store.computers(), []);
});

test('an older target remains available to OAuth, and cannot handle peer-owned receipts', async t => {
  const store = openHubStore(temp('older-peer-adapter'), { initialize: true });
  t.after(() => store.close());
  const source = { id: A, key: hubKeyPair().publicKey };
  enroll(store, A, source.key);
  enroll(store, B, hubKeyPair().publicKey);
  store.grantPeer(A, B, 'ra:read ra:control');
  const request = t.mock.fn(async () => ({ result: hubPacket({ devices: [B] }) }));
  const router = createHubRouter(store, id => id === B ? {
    peerInvocation: false, capabilities: { ra_read: ['list_devices'], ra_control: ['create_file'] },
    request, busy: () => false,
  } : undefined);
  assert.equal(value(await router.dispatchPeer(source, read(), () => true)).error, 'peer_target_protocol_unsupported');
  assert.equal(value(await router.dispatchPeer(source, create(), () => true)).error,
    'peer_target_protocol_unsupported');
  assert.equal(request.mock.callCount(), 0);
  assert.deepEqual(value(await router.dispatch({ device: { id: 'oauth-client' }, scope: 'ra:read' }, 'ra_read',
    { action: 'list_devices', computer_id: B }, { authorized: () => true })).devices, [B]);
  assert.equal(request.mock.callCount(), 1);
});

test('paired adapters route reads, writes and original receipts by current Hub grant', async t => {
  const directory = temp('peer-hub');
  const cert = path.join(directory, 'cert.pem'), key = path.join(directory, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-out', cert, '-keyout', key], { stdio: 'ignore' });
  const reservation = net.createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const issuer = 'https://127.0.0.1:' + port;
  const store = openHubStore(directory, { initialize: true });
  const certificate = fs.readFileSync(cert);
  const hub = createSelfHostedHub({
    issuer, dataDir: directory, store, tls: { cert: certificate, key: fs.readFileSync(key) },
    heartbeatInterval: 150, requestTimeout: 1000,
  });
  const adapters = new Set();
  t.after(async () => {
    for (const adapter of adapters) adapter.close();
    await hub.close();
    store.close();
  });
  await listen(hub.server, port);

  const phoneKey = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = crypto.KeyObject.from(phoneKey.publicKey).export({ type: 'spki', format: 'der' }).toString('base64url');
  const paired = fixtures ? { token: 'isolated-phone-token', device: {
    id: 'peer-fixture-owner', verifiedAt: Date.now(), publicKey,
    tokenHash: crypto.createHash('sha256').update('isolated-phone-token').digest('hex'),
  } } : addDevice('Hub fixture owner', { publicKey });
  const { device: phone, token } = paired;
  fixtures?.devices.push(phone);
  const owners = new Map([[A, phone], [B, phone], [C, phone]]);
  const connect = (id, control) => {
    const dir = temp('computer');
    const keys = hubKeyPair();
    if (!store.computer(id)) enroll(store, id, keys.publicKey);
    const binding = localHubBindingPath(dir);
    fs.mkdirSync(path.dirname(binding), { mode: 0o700 });
    fs.writeFileSync(binding, JSON.stringify({
      ...keys, url: issuer.replace('https:', 'wss:') + '/adapter', deviceId: phone.id, control, hubKey: store.key().public,
    }), { mode: 0o600 });
    const adapter = createPairedHubAdapter({
      dir, id: () => id, name: () => id, findDevice: idToFind => owners.get(id)?.id === idToFind ? owners.get(id) : undefined,
      tls: { ca: certificate },
    });
    adapters.add(adapter);
    return { adapter, binding, keys };
  };
  const directoryAccess = (adapter, target) => adapter.describe(phone).devices.find(row => row.computer_id === target)?.peer_access;
  const a = connect(A, false).adapter;
  const b = connect(B, false);
  const c = connect(C, true).adapter;
  const invoke = async (request, adapter = a) => value(await adapter.invokePeer(phone, request));
  await until(() => a.describe(phone).devices.filter(row => row.online).length === 3);
  const send = WebSocket.prototype.send;
  const invocations = [], calls = [];
  let dropReplyFor, suppressReplyFor, dropSourceReply;
  t.mock.method(WebSocket.prototype, 'send', function (data, ...args) {
    const frame = JSON.parse(data);
    if (frame.type === 'peer_invoke') invocations.push({ socket: this, frame });
    if (frame.type === 'invoke' && frame.payload.computer_id === B) calls.push(frame.payload);
    // Drop only the original write response. Receipt lookups carry the same operation ID.
    const originalWrite = frame.type === 'result' && frame.result
      && calls.find(call => call.request_id === frame.request_id && call.type === 'call' && call.tool === 'ra_control');
    const originalRequest = originalWrite?.arguments?.params.client_request_id;
    if (dropReplyFor && originalRequest === dropReplyFor) {
      this.terminate();
      return;
    }
    if (suppressReplyFor && originalRequest === suppressReplyFor) return;
    if (frame.type === 'peer_result' && dropSourceReply) {
      dropSourceReply = false;
      this.terminate();
      return;
    }
    return send.call(this, data, ...args);
  });

  await t.test('default deny, unsigned frame rejected, read-only grant is directional', async () => {
    assert.equal((await invoke(read())).error, 'peer_grant_required');
    assert.equal((await invoke(create())).error, 'peer_grant_required');
    assert.equal(calls.length, 0);
    store.grantPeer(A, B, 'ra:read');
    await until(() => directoryAccess(a, B) === 'read');
    assert.equal(directoryAccess(c, B), 'none');
    assert.equal((await invoke(read(A), b.adapter)).error, 'peer_grant_required');
    assert.equal((await invoke(read())).devices[0].device_id, phone.id);
    assert.equal((await invoke(create())).error, 'scope_required');
    const [{ socket, frame }] = invocations;
    const before = calls.length;
    send.call(socket, JSON.stringify(frame));
    send.call(socket, JSON.stringify({ ...frame, request_id: crypto.randomUUID() }));
    await invoke(read());
    assert.equal(calls.length, before + 1);
  });

  await t.test('control grant cannot turn on control on B', async () => {
    store.grantPeer(A, B, 'ra:read ra:control');
    await until(() => a.describe(phone).devices.some(row => row.computer_id === B && row.peer_scope === 'ra:read ra:control'));
    assert.equal((await invoke(read())).devices[0].device_id, phone.id);
    assert.equal((await invoke(create())).error, 'peer_target_control_unavailable');
    assert.equal(directoryAccess(a, B), 'read');
    assert(calls.every(frame => frame.tool === 'ra_read'));
  });

  await t.test('signed phone route, both ID forms, conflicts and receipt isolation', async () => {
    b.adapter.close();
    const saved = JSON.parse(fs.readFileSync(b.binding, 'utf8'));
    fs.writeFileSync(b.binding, JSON.stringify({ ...saved, control: true }));
    const writable = createPairedHubAdapter({
      dir: path.dirname(path.dirname(b.binding)), id: () => B, name: () => B,
      findDevice: id => id === phone.id ? phone : undefined, tls: { ca: certificate },
    });
    adapters.add(writable);
    await until(() => directoryAccess(a, B) === 'control');

    const file = path.join(fixtureRoot, 'isolated-transfer.txt');
    fs.writeFileSync(file, 'peer transfer');
    const { ticket } = await prepareTransferDownload(phone.id, [file], C);
    await until(() => directoryAccess(c, B) === 'control');
    assert.equal((await invoke(read(), c)).devices[0].device_id, phone.id);
    assert.equal(store.revokePeer(C, B), true);
    await until(() => directoryAccess(c, B) === 'none');
    assert.equal((await c.readTransfer(phone, B, { ticket })).name, 'isolated-transfer.txt');
    const transfer = await c.readTransfer(phone, B, { ticket, offset: 5, length: 8 });
    assert.equal(Buffer.from(transfer.bytes, 'base64').toString(), 'transfer');

    const url = '/api/hub/invoke';
    const phoneRequest = async (input, { signed = true, changed = false } = {}) => {
      const body = JSON.stringify(input);
      const ts = Date.now(), nonce = crypto.randomBytes(16).toString('base64url');
      const digest = crypto.createHash('sha256').update(changed ? '{}' : body).digest('base64url');
      const scope = ['ra-entry-v2', computerId(), token, 'POST ' + url, ts, nonce, digest].join('\n');
      const signature = crypto.sign('sha256', Buffer.from(scope), {
        key: crypto.KeyObject.from(phoneKey.privateKey), dsaEncoding: 'ieee-p1363',
      }).toString('base64url');
      const proof = Buffer.from(JSON.stringify({ ts, nonce, signature, body: digest })).toString('base64url');
      const request = Object.assign(Readable.from([Buffer.from(body)]), {
        method: 'POST', url, socket: { remoteAddress: '127.0.0.1' },
        headers: { authorization: 'Bearer ' + token, ...(signed && { 'x-ra-proof': proof }) },
      });
      const response = { writeHead(status) { this.status = status; return this; }, end(body) { this.body = JSON.parse(body); } };
      await handleApi(request, response, url, null, async () => a);
      return response;
    };
    assert.equal((await phoneRequest(read(), { signed: false })).status, 401);
    assert.equal((await phoneRequest(read(), { changed: true })).status, 400);
    assert.equal((await phoneRequest(read())).status, 200);
    assert.equal(value(await a.invokePeer({ id: 'different-paired-phone' }, read())).error, 'hub_local_authorization_required');

    const request = create({ client_request_id: 'hub-peer-signed-phone' });
    const response = await phoneRequest(request);
    assert.equal(response.status, 200);
    const written = value(response.body);
    assert.equal(written.state, 'SUCCEEDED', JSON.stringify(written));
    const { operation_id } = written;
    assert(operation_id);
    assert.equal((await invoke(lookup({ operation_id }))).operation_id, operation_id);
    assert.equal((await invoke(request)).operation_id, operation_id);
    const targetCall = calls.find(frame => frame.type === 'call' && frame.arguments?.params.client_request_id === request.params.client_request_id);
    assert.equal(calls.filter(frame => frame.type === 'call' && frame.arguments?.params.client_request_id === request.params.client_request_id).length, 1);
    assert.equal((await invoke(create({ ...request.params, content: 'Different input' }))).error, 'operation_id_conflict');
    assert.equal((await invoke(request, c)).error, 'peer_grant_required');

    const stopDispatch = initializeDurableTaskDispatch(() => false);
    const previousAgy = process.env.RA_AGY_BIN;
    process.env.RA_AGY_BIN = path.join(fixtureRoot, 'missing-agy-wrapper');
    try {
      const native = await invoke(submit({ app: 'agy' }));
      assert.equal(native.result?.error, 'agy_wrapper_unavailable', JSON.stringify(native));
      const deferred = await invoke(submit({ session_policy: 'reuse', when: 'queue' }));
      assert.equal(deferred.error, 'durable_dispatch_not_authorized');
    } finally {
      stopDispatch();
      if (previousAgy === undefined) delete process.env.RA_AGY_BIN;
      else process.env.RA_AGY_BIN = previousAgy;
    }

    const direct = { device: phone, scope: 'ra:read ra:control', client: 'direct-mcp-fixture' };
    const dispatch = (access, { tool, ...input }) => dispatchCompact(access, tool, input, { pairedHub: a }).then(value);
    const directWrite = create({ client_request_id: 'originating-client' });
    const directReceipt = await dispatch(direct, directWrite);
    assert.equal(directReceipt.state, 'SUCCEEDED');
    const directRef = lookup({ action: directWrite.action, client_request_id: 'originating-client' });
    assert.equal((await dispatch(direct, directRef)).operation_id, directReceipt.operation_id);
    assert.equal((await dispatch({ ...direct, client: 'different-client' }, directRef)).state, 'UNKNOWN');
    assert.equal((await dispatch({ ...direct, scope: 'ra:read' }, directWrite)).error, 'scope_required');
    assert.equal((await dispatch({ ...direct, device: { id: 'unrelated-owner' } }, read())).error, 'hub_local_authorization_required');

    const implicit = await invoke(create({ client_request_id: 'hub-peer-generated' }));
    assert.equal(implicit.state, 'SUCCEEDED');
    const implicitReceipt = await invoke(lookup({ action: 'create_file', client_request_id: 'hub-peer-generated' }));
    assert.equal(implicitReceipt.operation_id, implicit.operation_id);
    assert.equal(implicitReceipt.result.path, implicit.result.path);
    store.grantPeer(C, B, 'ra:read ra:control');
    await until(() => directoryAccess(c, B) === 'control');
    assert.equal((await invoke(lookup({ operation_id }), c)).state, 'UNKNOWN');
    assert.equal((await invoke(lookup({ action: request.action, client_request_id: request.params.client_request_id }), c)).state, 'UNKNOWN');
    const otherAccess = { device: phone, scope: 'ra:read ra:control', client: 'synthetic-local-client' };
    assert.equal(value(await dispatchCompact(otherAccess, 'ra_read', {
      action: 'operation_status', params: { operation_id },
    })).error, 'operation_not_found');
    assert.equal(value(await dispatchCompact(otherAccess, 'ra_control', {
      action: 'create_file', params: { ...request.params, operation_id },
    })).error, 'invalid_args');
    const oauthRequest = t.mock.fn();
    const oldRouter = createHubRouter(store, () => ({ busy: () => false, request: oauthRequest }));
    const actor = targetCall.actor;
    const oauthResult = await oldRouter.dispatch({ device: { id: actor.client }, scope: 'ra:read' }, 'ra_read',
      { computer_id: B, action: 'operation_status', params: { operation_id } }, { authorized: () => true });
    assert.equal(value(oauthResult).state, 'UNKNOWN');
    assert.equal(oauthRequest.mock.callCount(), 0);

    assert.equal(store.revokePeer(A, B), true);
    assert.equal((await invoke(lookup({ operation_id }))).error, 'peer_grant_required');
    await until(() => directoryAccess(a, B) === 'none');
    assert.equal(directoryAccess(c, B), 'control');
    store.grantPeer(A, B, 'ra:read ra:control');
    await until(() => directoryAccess(a, B) === 'control');

    dropReplyFor = 'hub-peer-disconnect';
    const pending = create({ client_request_id: dropReplyFor });
    const original = lookup({ action: pending.action, client_request_id: dropReplyFor });
    const unconfirmed = await invoke(pending);
    assert.equal(unconfirmed.state, 'UNKNOWN');
    await until(() => a.describe(phone).devices.some(row => row.computer_id === B && !row.online));
    assert.equal((await invoke(original)).state, 'UNKNOWN');
    await until(() => directoryAccess(a, B) === 'control');
    const recovered = await invoke(original);
    assert.equal(recovered.state, 'SUCCEEDED');
    assert.equal((await invoke(lookup({ operation_id: recovered.operation_id }))).operation_id, recovered.operation_id);
    assert.equal(calls.filter(frame => frame.type === 'call' && frame.arguments?.params.client_request_id === dropReplyFor).length, 1);

    suppressReplyFor = 'hub-peer-timeout';
    const timedOut = await invoke(create({ client_request_id: suppressReplyFor }));
    assert.equal(timedOut.state, 'UNKNOWN');
    const recoveredTimeout = await invoke(lookup({ action: 'create_file', client_request_id: suppressReplyFor }));
    assert.equal(recoveredTimeout.state, 'SUCCEEDED');
    assert.equal((await invoke(lookup({ operation_id: recoveredTimeout.operation_id }))).operation_id, recoveredTimeout.operation_id);
    assert.equal(calls.filter(frame => frame.type === 'call' && frame.arguments?.params.client_request_id === suppressReplyFor).length, 1);

    dropSourceReply = true;
    assert.equal((await invoke(read())).state, 'UNKNOWN');
    await until(() => directoryAccess(a, B) === 'control');

    assert.equal(store.revoke('device', B), true);
    assert.equal((await invoke(lookup({ operation_id }))).error, 'peer_grant_required');
    assert.equal((await invoke(read(), c)).error, 'peer_grant_required');
    assert.deepEqual(store.listPeerGrants(), []);
  });
});
