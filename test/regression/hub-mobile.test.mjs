import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import WebSocket from 'ws';
import { createSelfHostedHub } from '../../server/hub/hub-server.mjs';
import { mobileDigest, mobileProofMessage } from '../../server/hub/mobile-admin.mjs';
import { HUB_VERSION, hubKeyPair, hubSecret, signHubFrame, validHubSecret, verifyHubFrame } from '../../server/hub/protocol.mjs';
import { openHubStore } from '../../server/hub/storage.mjs';

const origin = 'https://pwa.fixture.invalid';
const keyPair = () => new Promise((resolve, reject) => {
  crypto.generateKeyPair('ec', { namedCurve: 'prime256v1' }, (error, publicKey, privateKey) => {
    if (error) reject(error); else resolve({ publicKey, privateKey });
  });
});
const signer = (key, input) => crypto.sign('sha256', Buffer.from(input), {
  key: key.privateKey, dsaEncoding: 'ieee-p1363',
}).toString('base64url');
const publicKey = key => key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'ra-mobile-hub-'));
  const cert = path.join(dir, 'cert.pem'), key = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-out', cert, '-keyout', key], { stdio: 'ignore' });
  const reserve = net.createServer();
  const bind = async (server, port = 0) => { server.listen(port, '127.0.0.1'); await once(server, 'listening'); };
  await bind(reserve);
  const { port } = reserve.address();
  await new Promise(resolve => reserve.close(resolve));
  const issuer = 'https://127.0.0.1:' + port, ca = fs.readFileSync(cert);
  const store = openHubStore(dir, { initialize: true });
  const hub = createSelfHostedHub({ issuer, dataDir: dir, store, tls: { cert: ca, key: fs.readFileSync(key) }, heartbeatInterval: 250 });
  const children = new Set();
  t.after(async () => {
    await hub.close();
    await Promise.all([...children].filter(child => child.exitCode === null).map(async child => {
      const exited = once(child, 'exit');
      if (child.connected) child.disconnect(); else child.kill();
      await exited;
    }));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await bind(hub.server, port);
  const call = (url, { method = 'GET', headers = {}, body = undefined } = {}) => new Promise((resolve, reject) => {
    const req = https.request(issuer + url, { method, headers: { origin, ...headers }, ca }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({ code: res.statusCode, headers: res.headers, bytes, json: () => JSON.parse(bytes) });
      });
    });
    req.setTimeout(8000, () => req.destroy(Error('fixture HTTP timeout')));
    req.on('error', reject);
    req.end(body);
  });
  async function connect(label, control = true, { observeLocalClose = false } = {}) {
    const home = fs.mkdtempSync(path.join(dir, label + '-'));
    const data = path.join(home, '.agent-remote');
    fs.mkdirSync(data);
    const identity = crypto.randomBytes(32);
    fs.writeFileSync(path.join(data, 'url-key'), identity.toString('base64url'), { mode: 0o600 });
    const id = crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16);
    const keys = hubKeyPair();
    const request = store.request('device', id, { code: store.createInvite('device'), key: keys.publicKey, label });
    store.decide(request.id, true);
    const child = fork(new URL('./fixtures/hub-mobile-relay.mjs', import.meta.url), {
      env: { PATH: '/usr/bin:/bin', HOME: home, USERPROFILE: home, TMPDIR: home, RA_MCP_TEST_ROOT: home,
        OPENCODE_URL: 'http://127.0.0.1:1', RA_AGY_BIN: path.join(home, 'missing-agy'),
        RA_CLAUDE_BIN: path.join(home, 'missing-claude'), RA_DEVIN_BIN: path.join(home, 'missing-devin'),
        RA_CURSOR_BIN: path.join(home, 'missing-cursor'), CODEX_BIN: path.join(home, 'missing-codex') },
      execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    children.add(child);
    child.send({ home, binding: { ...keys, hubKey: store.key().public, url: issuer.replace('https:', 'wss:') + '/adapter', control },
      tls: ca.toString('base64'), observeLocalClose });
    const [started] = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw Error('relay fixture failed'); })]);
    assert.equal(started.id, id);
    return { id, child, home };
  }
  async function advertise(label, capabilities) {
    const id = crypto.randomBytes(8).toString('hex'), keys = hubKeyPair();
    const request = store.request('device', id, { code: store.createInvite('device'), key: keys.publicKey, label });
    store.decide(request.id, true);
    const ws = new WebSocket(issuer.replace('https:', 'wss:') + '/adapter', { ca });
    const { nonce } = JSON.parse((await once(ws, 'message'))[0]);
    const registered = once(ws, 'message');
    const payload = { computer_id: id, label, public_key: keys.publicKey, capabilities };
    ws.send(JSON.stringify({ type: 'identify', protocol_version: HUB_VERSION, payload,
      proof: signHubFrame('identify', nonce, payload, keys.privateKey) }));
    assert.equal(JSON.parse((await registered)[0]).type, 'registered');
    return id;
  }
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['server/hub/main.mjs', ...args], {
    env: { ...process.env, RA_HUB_DATA_DIR: dir, NODE_NO_WARNINGS: '1' }, encoding: 'utf8',
  }));
  return { call, connect, advertise, store, issuer, ca, cli };
}

async function phone(hub) {
  const key = await keyPair();
  let id = '';
  const signed = (scope, body) => {
    const proof = { ts: Date.now(), nonce: crypto.randomBytes(16).toString('base64url'), body };
    proof.signature = signer(key, mobileProofMessage(hub.issuer, origin, id, scope, proof));
    return Buffer.from(JSON.stringify(proof)).toString('base64url');
  };
  const request = (url, { data, bytes, digest, extra = {} } = {}) => {
    const body = bytes ?? (data === undefined ? undefined : Buffer.from(JSON.stringify(data)));
    const method = body === undefined ? 'GET' : 'POST';
    const headers = { 'x-ra-hub-proof': signed(method + ' ' + url, digest ?? (body && mobileDigest(body))),
      ...(id && { authorization: 'Bearer ' + id }),
      ...(body && { 'content-length': String(body.length), 'content-type': 'application/json' }), ...extra };
    return hub.call(url, { method, headers, body });
  };
  const admin = (action, data) => request('/api/hub-admin/' + action, { data });
  async function pair(code, label = 'Fixture phone') {
    const response = await admin('pair', { code, label, public_key: publicKey(key) });
    assert.equal(response.code, 200, JSON.stringify(response.json()));
    id = response.json().admin_id;
    return id;
  }
  async function socket(target, proofTarget = target) {
    const url = '/c/' + target + '/ws';
    const ws = new WebSocket(hub.issuer.replace('https:', 'wss:') + url, { origin, ca: hub.ca });
    ws.on('error', () => {});
    const first = once(ws, 'message');
    first.catch(() => {});
    const closed = once(ws, 'close');
    await once(ws, 'open');
    ws.send(JSON.stringify({ t: 'auth', token: id, selectiveOperations: true,
      hub_proof: signed('WS /c/' + proofTarget + '/ws\n[null,true]') }));
    return { ws, first, closed };
  }
  const command = (ws, session, payload) => {
    const value = JSON.stringify(payload);
    const signature = signer(key, 'ra-command-v1\n/ws\n' + session + '\n1\n' + value);
    ws.send('1.' + signature + '\n' + value);
  };
  return { signed, pair, admin, request, socket, command };
}

test('Hub owner signs management requests and controls only authorized relay channels', { timeout: 30000 }, async t => {
  const hub = await fixture(t);
  const assistant = await phone(hub);
  const identityNonce = crypto.randomBytes(16).toString('base64url');
  const identity = await hub.call('/api/hub-admin/identity?nonce=' + identityNonce);
  const { issuer, hub_key, proof } = identity.json();
  assert(verifyHubFrame('admin_identity', identityNonce, { issuer, hub_key }, proof, hub.store.key().public));
  const invite = hub.cli('code', 'admin').code;
  const adminId = await assistant.pair(invite);
  assert.equal(hub.store.admin(adminId).origin, origin);
  assert.equal(hub.cli('admins')[0].id, adminId);
  assert.equal((await hub.call('/api/hub-admin/status')).code, 401);
  assert.equal((await hub.call('/api/hub-admin/status', { headers: { origin: 'null' } })).code, 403);
  const replayHeaders = { authorization: 'Bearer ' + adminId, 'x-ra-hub-proof': assistant.signed('GET /api/hub-admin/status') };
  assert.equal((await hub.call('/api/hub-admin/status', { headers: replayHeaders })).code, 200);
  assert.equal((await hub.call('/api/hub-admin/status', { headers: replayHeaders })).code, 401);
  const otherPhone = await phone(hub);
  await assert.rejects(otherPhone.pair(invite), /invalid_admin_invitation/);
  assert.equal((await assistant.admin('code', { kind: 'admin' })).code, 400);

  const [a, b, readonly] = await Promise.all([hub.connect('A'), hub.connect('B'), hub.connect('Readonly', false)]);
  let directory;
  for (let i = 0; i < 40; i++) {
    directory = (await assistant.admin('status')).json();
    if (directory.devices.filter(row => row.online).length === 3) break;
    await delay(50);
  }
  assert.equal(directory.devices.filter(row => row.online).length, 3, JSON.stringify(directory));
  assert.equal(directory.devices.find(row => row.computer_id === a.id).pwa, 'enabled');
  assert.equal(directory.devices.find(row => row.computer_id === readonly.id).pwa, 'disabled');
  const c = id => '/c/' + id;
  assert.equal((await hub.call(c(a.id) + '/api/overview')).code, 401);
  for (const target of [a, b]) {
    const reply = await assistant.request(c(target.id) + '/api/overview');
    assert.equal(reply.code, 200, reply.bytes.toString());
    assert.equal(reply.json().id, target.id);
    assert(Array.isArray(reply.json().sessions));
  }
  assert.equal((await assistant.request(c(readonly.id) + '/api/overview')).json().error, 'hub_target_control_disabled');
  assert.equal((await assistant.request(c(a.id) + '/api/devices/remove', { data: {} })).json().error, 'hub_proxy_path_forbidden');

  const deviceCode = (await assistant.admin('code', { kind: 'device' })).json().code;
  const needsDecision = hub.store.request('device', 'abababababababab', { code: deviceCode, key: hubKeyPair().publicKey, label: 'Pending' });
  assert((await assistant.admin('status')).json().pending.some(row => row.id === needsDecision.id));
  assert.equal((await assistant.admin('decide', { id: needsDecision.id, approve: false })).json().ok, true);
  assert.equal(hub.store.status(needsDecision.id).state, 'denied');
  const oauth = hub.store.request('oauth', 'fixture-oauth', { code: (await assistant.admin('code', { kind: 'oauth' })).json().code,
    label: 'OAuth fixture', scope: 'ra:read' });
  assert.equal((await assistant.admin('decide', { id: oauth.id, approve: true })).json().ok, true);
  assert((await assistant.admin('status')).json().clients.some(row => row.id === oauth.id));
  assert.equal((await assistant.admin('revoke', { id: oauth.id, kind: 'oauth' })).json().revoked, true);
  assert.equal((await assistant.request('/api/hub-admin/peer-grant', {
    data: { source: a.id, target: b.id, scope: 'ra:read' }, digest: mobileDigest('{}'),
  })).code, 401);
  assert.equal((await assistant.admin('peer-grant', { source: a.id, target: b.id, scope: 'ra:read' })).json().scope, 'ra:read');
  assert.equal((await assistant.admin('status')).json().peer_grants.length, 1);
  assert.equal((await assistant.admin('peer-revoke', { source: a.id, target: b.id })).json().revoked, true);

  const [aSocket, bSocket, wrong] = await Promise.all([assistant.socket(a.id), assistant.socket(b.id), assistant.socket(b.id, a.id)]);
  const socketA = aSocket.ws, socketB = bSocket.ws;
  assert.equal((await wrong.closed)[0], 4401);
  const authA = JSON.parse((await aSocket.first)[0]), authB = JSON.parse((await bSocket.first)[0]);
  assert.equal(authA.id, a.id);
  assert.equal(authB.id, b.id);
  assert.equal(authA.ok && authB.ok, true);
  assert.notEqual(authA.device, authB.device);
  assistant.command(socketB, authB.commandSession, { t: 'ping' });
  assert.equal(JSON.parse((await once(socketB, 'message'))[0]).t, 'pong');

  const payload = crypto.randomBytes(5 * 1024 * 1024 + 7);
  const blocks = [];
  for (let offset = 0; offset < payload.length; offset += 1024 * 1024)
    blocks.push(crypto.createHash('sha256').update(payload.subarray(offset, offset + 1024 * 1024)).digest());
  const location = path.join(b.home, 'mobile-transfer.bin');
  const args = new URLSearchParams({ directory: b.home, name: path.basename(location), mode: 'replace',
    uploadId: crypto.randomUUID(), total: payload.length, offset: 0 });
  const uploaded = await assistant.request(c(b.id) + '/api/transfer/upload?' + args, { bytes: payload, digest: mobileDigest(Buffer.concat(blocks)) });
  assert.equal(uploaded.code, 200, uploaded.bytes.toString());
  assert.deepEqual(fs.readFileSync(location), payload);
  const download = await assistant.request(c(b.id) + '/api/transfer/download', { data: { paths: [location] } });
  const { url } = (await assistant.admin('media', { computer_id: b.id, path: download.json().url })).json();
  const chunk = await hub.call(url, { headers: { range: 'bytes=20-99' } });
  assert.equal(chunk.code, 206, chunk.bytes.toString());
  assert.deepEqual(chunk.bytes, payload.subarray(20, 100));
  assert.equal((await hub.call(url.replace(c(b.id), c(a.id)))).code, 401);

  // Markdown's scoped image grant must traverse the same real Hub media proxy.
  const md = path.join(b.home, 'document.md'), imageDir = path.join(b.home, 'img');
  fs.mkdirSync(imageDir);
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEeUAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(md, '![fixture](./img/a.png)');
  fs.writeFileSync(path.join(imageDir, 'a.png'), imageBytes);
  const preview = await assistant.request(c(b.id) + '/api/transfer/preview?' + new URLSearchParams({ path: md }));
  assert.equal(preview.code, 200, preview.bytes.toString());
  const imageGrant = preview.json().documentImages;
  assert.match(imageGrant, /^\/api\/doc-image\//);
  const imagePath = imageGrant + '?' + new URLSearchParams({ path: './img/a.png' });
  const media = await assistant.admin('media', { computer_id: b.id, path: imagePath });
  assert.equal(media.code, 200, media.bytes.toString());
  const imageURL = media.json().url;
  const image = await hub.call(imageURL);
  assert.equal(image.code, 200);
  assert.equal(image.headers['content-type'], 'image/png');
  assert.deepEqual(image.bytes, imageBytes);
  const traversal = await assistant.admin('media', { computer_id: b.id, path: imageGrant + '?path=..%2Foutside.png' });
  assert.equal(traversal.code, 200);
  assert.equal((await hub.call(traversal.json().url)).code, 404);
  assert.equal((await hub.call(imageURL.replace(c(b.id), c(a.id)))).code, 401);

  const closedB = once(socketB, 'close');
  assert.equal((await assistant.admin('revoke', { id: b.id, kind: 'device' })).json().revoked, true);
  assert.equal((await closedB)[0], 4403);
  assert.equal((await assistant.request(c(b.id) + '/api/overview')).json().error, 'hub_target_offline');
  assert.equal((await assistant.request(c(a.id) + '/api/overview')).code, 200);
  const closedA = once(socketA, 'close');
  assert.equal(hub.cli('revoke', 'admin', adminId).revoked, true);
  assert.equal((await closedA)[0], 4403);
  assert.equal((await assistant.admin('status')).code, 401);
  assert.equal((await hub.call(url)).code, 401);
});

test('Hub advertises mobile capability independently of file transfers and exposes public health across origins', async t => {
  const hub = await fixture(t);
  const health = await hub.call('/healthz?t=123');
  assert.equal(health.code, 200);
  assert.equal(health.headers['access-control-allow-origin'], '*');
  assert.deepEqual(health.json(), { ok: true, protocol_version: HUB_VERSION });
  assert.equal(validHubSecret(hubSecret()), true);
  assert.equal(validHubSecret('a'.repeat(31) + '.'), false);
  assert.equal(validHubSecret(['a'.repeat(32)]), false);

  const assistant = await phone(hub);
  await assistant.pair(hub.store.createInvite('admin'));
  const enabled = await hub.advertise('Enabled without transfers', { mobile_proxy: 'enabled', file_transfer: false });
  const disabled = await hub.advertise('Disabled with transfers', { mobile_proxy: 'disabled', file_transfer: true });
  const unsupported = await hub.advertise('Older relay', { file_transfer: true });
  const legacyDisabled = await hub.advertise('v587 control off', { mobile_proxy: true, ra_control: [] });
  const legacyEnabled = await hub.advertise('v587 control on', { mobile_proxy: true, ra_control: ['submit_task'] });
  const devices = (await assistant.admin('status')).json().devices;
  const states = [enabled, disabled, unsupported, legacyDisabled, legacyEnabled].map(id => devices.find(row => row.computer_id === id).pwa);
  assert.deepEqual(states, ['enabled', 'disabled', 'unsupported', 'disabled', 'enabled']);
  for (const [id, error] of [[disabled, 'hub_target_control_disabled'], [unsupported, 'hub_target_proxy_unsupported']]) {
    const result = await assistant.request('/c/' + id + '/api/overview');
    assert.equal(result.code, 403);
    assert.equal(result.json().error, error);
  }
});

test('signed directory revocation closes native proxy streams even without an explicit channel close', { timeout: 8000 }, async t => {
  const hub = await fixture(t);
  const assistant = await phone(hub);
  const admin = await assistant.pair(hub.store.createInvite('admin'));
  const target = await hub.connect('Target', true, { observeLocalClose: true });
  for (let i = 0; i < 40; i++) {
    if ((await assistant.admin('status')).json().devices.some(row => row.computer_id === target.id && row.online)) break;
    await delay(50);
  }
  const proxy = await assistant.socket(target.id);
  assert.equal(JSON.parse((await proxy.first)[0]).ok, true);

  // Remove the admin from the signed directory alone. The gateway still considers its channel authorized.
  const allAdmins = hub.store.adminIds;
  const nativeClose = once(target.child, 'message', { signal: AbortSignal.timeout(3500) });
  hub.store.adminIds = () => allAdmins().filter(id => id !== admin);
  assert.deepEqual((await nativeClose)[0], { type: 'local_socket_closed' });
  assert.equal(proxy.ws.readyState, WebSocket.OPEN);
  const delegates = JSON.parse(fs.readFileSync(path.join(target.home, 'hub-adapter', 'mobile-delegates.json'), 'utf8'));
  assert.equal(Object.values(delegates).some(row => row.adminId === admin), false);
});
