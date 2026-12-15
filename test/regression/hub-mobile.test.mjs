import { enrollFixture, enrollmentApplicant } from './fixtures/hub-enrollment.mjs';
import assert from 'node:assert/strict';
import { execFileSync, fork, spawn } from 'node:child_process';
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
  const manifestWrites = new Map(), updateManifest = store.updateManifest;
  store.updateManifest = (id, manifest) => {
    manifestWrites.set(id, (manifestWrites.get(id) || 0) + 1);
    return updateManifest(id, manifest);
  };
  const hub = createSelfHostedHub({ issuer, dataDir: dir, store, tls: { cert: ca, key: fs.readFileSync(key) }, heartbeatInterval: 250 });
  const children = new Set();
  t.after(async () => {
    await Promise.all([...children].filter(child => child.exitCode === null).map(async child => {
      const exited = once(child, 'exit');
      if (child.connected) child.disconnect(); else child.kill();
      await exited;
    }));
    await hub.close();
    await store.close();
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
  async function connect(label, inbound = 'control', { observeLocalClose = false } = {}) {
    const home = fs.mkdtempSync(path.join(dir, label + '-'));
    const data = path.join(home, '.agent-remote');
    fs.mkdirSync(data);
    const identity = crypto.randomBytes(32);
    fs.writeFileSync(path.join(data, 'url-key'), identity.toString('base64url'), { mode: 0o600 });
    const id = crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16);
    const keys = hubKeyPair();
    const request=await enrollFixture(store,'node',id,{alias:label.toLowerCase(),inbound},{key:keys.publicKey,label});
    assert.equal(request.state, 'approved');
    const child = fork(new URL('./fixtures/hub-mobile-relay.mjs', import.meta.url), {
      env: { PATH: '/usr/bin:/bin', HOME: home, USERPROFILE: home, TMPDIR: home, RA_MCP_TEST_ROOT: home,
        OPENCODE_URL: 'http://127.0.0.1:1', RA_AGY_BIN: path.join(home, 'missing-agy'),
        RA_CLAUDE_BIN: path.join(home, 'missing-claude'), RA_DEVIN_BIN: path.join(home, 'missing-devin'),
        RA_CURSOR_BIN: path.join(home, 'missing-cursor'), CODEX_BIN: path.join(home, 'missing-codex') },
      execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    children.add(child);
    child.send({ home, binding: { ...keys, hubKey: store.key().public, url: issuer.replace('https:', 'wss:') + '/adapter' },
      tls: ca.toString('base64'), observeLocalClose });
    const [started] = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw Error('relay fixture failed'); })]);
    assert.equal(started.id, id);
    return { id, child, home };
  }
  async function advertise(label, capabilities, details = false) {
    const id = crypto.randomBytes(8).toString('hex'), keys = hubKeyPair();
    const request=await enrollFixture(store,'node',id,{alias:label.toLowerCase().replace(/[^a-z0-9_.-]/g,'-'),inbound:'control'},{key:keys.publicKey,label});
    assert.equal(request.state, 'approved');
    const ws = new WebSocket(issuer.replace('https:', 'wss:') + '/adapter', { ca });
    const receive = () => once(ws, 'message', { signal: AbortSignal.timeout(3000) });
    const { nonce } = JSON.parse((await receive())[0]);
    const registered = receive();
    const payload = { computer_id: id, label, public_key: keys.publicKey, capabilities,
      manifest: { platform: 'linux', root: dir, relay_version: 'fixture' } };
    ws.send(JSON.stringify({ type: 'identify', protocol_version: HUB_VERSION, payload,
      proof: signHubFrame('identify', nonce, payload, keys.privateKey) }));
    assert.equal(JSON.parse((await registered)[0]).type, 'registered');
    return details ? { id, keys, nonce, ws } : id;
  }
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['server/hub/main.mjs', ...args], {
    env: { ...process.env, RA_HUB_DATA_DIR: dir, NODE_NO_WARNINGS: '1' }, encoding: 'utf8',
  }));
  return { call, connect, advertise, store, issuer, ca, cli, manifestWrites, dir };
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
  const admin = (action, data) => request('/api/hub-window/' + action, { data });
  async function authorize(label='Fixture phone',open=true) {
    if(open) await hub.store.enrollment.open(hub.store.cli,'owner',{});
    const {code_verifier,challenge}=enrollmentApplicant();
    const data={public_key:publicKey(key),code_challenge:challenge,label};
    const response=await admin('authorize',data);
    assert.equal(response.code,200,JSON.stringify(response.json()));
    const pending=response.json();
    assert.equal(pending.state,'pending');
    await hub.store.decide(pending.id,true);
    const approval=(await admin('authorize',{...data,request_id:pending.id})).json();
    assert.equal(approval.state,'approved');
    const token=await admin('enrollment-token',{...data,request_id:pending.id,code:approval.code,code_verifier});
    assert.equal(token.code,200,JSON.stringify(token.json()));
    id=token.json().admin_id;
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
  async function eventSocket(cursor = 0, epoch = null, signedCursor = cursor) {
    const url = '/api/hub-window/events';
    const ws = new WebSocket(hub.issuer.replace('https:', 'wss:') + url, { origin, ca: hub.ca });
    ws.on('error', () => {});
    const inbox = [];
    ws.on('message', raw => inbox.push(JSON.parse(raw)));
    const closed = once(ws, 'close');
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'auth', token: id, cursor, epoch,
      proof: signed('WS ' + url + '\n' + JSON.stringify([signedCursor, epoch])) }));
    return { ws, closed, inbox, async next(predicate) {
      for (let i = 0; i < 100; i++) {
        const found = inbox.find(predicate);
        if (found) return found;
        await delay(20);
      }
      throw Error('expected event not received: ' + JSON.stringify(inbox));
    } };
  }
  const command = (ws, session, payload, sequence = 1) => {
    const value = JSON.stringify(payload);
    const signature = signer(key, 'ra-command-v1\n/ws\n' + session + '\n' + sequence + '\n' + value);
    ws.send(sequence + '.' + signature + '\n' + value);
  };
  return { signed, authorize, admin, request, socket, command, eventSocket };
}

test('Hub owner signs management requests and controls only authorized relay channels', { timeout: 30000 }, async t => {
  const hub = await fixture(t);
  const assistant = await phone(hub);
  const identityNonce = crypto.randomBytes(16).toString('base64url');
  const identity = await hub.call('/api/hub-window/identity?nonce=' + identityNonce);
  const { issuer, hub_key, proof } = identity.json();
  assert(verifyHubFrame('admin_identity', identityNonce, { issuer, hub_key }, proof, hub.store.key().public));
  const adminId=await assistant.authorize();
  assert.equal(hub.store.admin(adminId).origin, origin);
  assert.equal(hub.store.principals()[0].id, adminId);
  assert.equal((await hub.call('/api/hub-window/status')).code, 401);
  assert.equal((await hub.call('/api/hub-window/status', { headers: { origin: 'null' } })).code, 403);
  const replayHeaders = { authorization: 'Bearer ' + adminId, 'x-ra-hub-proof': assistant.signed('GET /api/hub-window/status') };
  assert.equal((await hub.call('/api/hub-window/status', { headers: replayHeaders })).code, 200);
  assert.equal((await hub.call('/api/hub-window/status', { headers: replayHeaders })).code, 401);
  const otherPhone = await phone(hub);
  await assert.rejects(otherPhone.authorize('Other phone',false), /enrollment_not_open/);
  assert.equal((await assistant.admin('open-enrollment', { kind: 'admin' })).code, 400);

  const [a, b, readonly] = await Promise.all([hub.connect('A'), hub.connect('B'), hub.connect('Readonly', 'read')]);
  let directory;
  for (let i = 0; i < 40; i++) {
    directory = (await assistant.admin('status')).json();
    if (directory.devices.filter(row => row.online).length === 3) break;
    await delay(50);
  }
  assert.equal(directory.devices.filter(row => row.online).length, 3, JSON.stringify(directory));
  assert.equal(directory.devices.find(row => row.computer_id === a.id).pwa, 'enabled');
  assert.equal(directory.devices.find(row => row.computer_id === readonly.id).pwa, 'enabled');
  let rtt;
  for (let attempt = 0; attempt < 30; attempt++) {
    const current = (await assistant.admin('status')).json();
    rtt = current.devices.find(row => row.computer_id === a.id)?.latency_ms;
    if (Number.isInteger(rtt)) break;
    await delay(25);
  }
  assert(Number.isInteger(rtt) && rtt >= 0, 'registered nodes receive an initial measured RTT');

  const c = id => '/c/' + id;
  assert.equal((await hub.call(c(a.id) + '/api/overview')).code, 401);
  for (const target of [a, b]) {
    const reply = await assistant.request(c(target.id) + '/api/overview');
    assert.equal(reply.code, 200, reply.bytes.toString());
    assert.equal(reply.json().id, target.id);
    assert(Array.isArray(reply.json().sessions));
  }
  const readOverview = await assistant.request(c(readonly.id) + '/api/overview');
  assert.equal(readOverview.code, 200);
  assert.equal(readOverview.json().id, readonly.id);
  assert.equal((await assistant.request(c(readonly.id) + '/api/transfer/upload', { data: {} })).json().error, 'node_inbound_read_only');
  const readSocket = await assistant.socket(readonly.id);
  const readAuth = JSON.parse((await readSocket.first)[0]);
  assert.equal(readAuth.ok, true);
  assistant.command(readSocket.ws, readAuth.commandSession, { t:'ping' });
  assert.equal(JSON.parse((await once(readSocket.ws,'message'))[0]).t, 'pong');
  const forbidden = path.join(readonly.home,'must-not-write.txt');
  assistant.command(readSocket.ws, readAuth.commandSession, { t:'saveComputerFile', path:forbidden, text:'denied', requestId:'denied' }, 2);
  assert.equal((await readSocket.closed)[0],4403);
  assert(!fs.existsSync(forbidden));
  await delay(550);
  assert.equal(hub.manifestWrites.get(readonly.id),1,'heartbeat does not persist on every pong');
  const lastSeen=(await assistant.admin('status')).json().devices.find(row=>row.computer_id===readonly.id).last_seen_at;
  assert(lastSeen>hub.store.computer(readonly.id).last_seen_at,'last seen is live in memory');
  await hub.store.setNode(readonly.id,{inbound:'off'});
  assert.equal((await assistant.request(c(readonly.id)+'/api/overview')).json().error,'node_inbound_disabled');
  assert.equal((await assistant.request(c(a.id) + '/api/devices/remove', { data: {} })).json().error, 'hub_proxy_path_forbidden');

  const agentRequest=await enrollFixture(hub.store,'agent','pairing-agent',{scope:'control',can_initiate_pairing:true},{label:'Pairing Agent',scope:'ra:read ra:control'});
  const pairingAgent=hub.store.principal(agentRequest.id);
  const applicant=enrollmentApplicant({key:hubKeyPair().publicKey,label:'Pending'});
  assert.equal((await hub.store.enrollment.request('node','abababababababab',applicant)).state,'denied');
  await hub.store.enrollment.open(pairingAgent,'node',{alias:'pending-node',inbound:'control'},'abababababababab');
  const needsDecision=await hub.store.enrollment.request('node','abababababababab',applicant);
  const pendingRow=(await assistant.admin('status')).json().pending.find(row=>row.id===needsDecision.id);
  assert(pendingRow?.key_fingerprint);
  assert.equal((await assistant.admin('decide',{id:needsDecision.id,approve:true})).json().state,undefined);
  assert.equal((await hub.store.enrollment.status(needsDecision.id,'node','abababababababab',applicant)).state,'approved');
  await assistant.admin('open-enrollment',{kind:'agent',preset:{scope:'read',targets:['*']}});
  const oauthIdentity=enrollmentApplicant({label:'OAuth fixture',scope:'ra:read'});
  const req=await hub.store.enrollment.request('agent','fixture-oauth',oauthIdentity);
  assert.equal(req.state,'pending');
  await assistant.admin('decide',{id:req.id,approve:true});
  const oauth=await hub.store.enrollment.status(req.id,'agent','fixture-oauth',oauthIdentity);
  assert.equal(oauth.state,'approved');
  assert((await assistant.admin('status')).json().clients.some(row=>row.id===oauth.device));
  assert.equal((await assistant.admin('revoke',{id:oauth.device,kind:'agent'})).json().revoked,true);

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
  assert.equal((await assistant.admin('revoke', { id: b.id, kind: 'node' })).json().revoked, true);
  assert.equal((await closedB)[0], 4403);
  assert.equal((await assistant.request(c(b.id) + '/api/overview')).json().error, 'unknown_target');
  assert.equal((await assistant.request(c(a.id) + '/api/overview')).code, 200);
  const closedA = once(socketA, 'close');
  assert.equal(await hub.store.revoke('owner', adminId), true);
  assert.equal((await closedA)[0], 4403);
  assert.equal((await assistant.admin('status')).code, 401);
  assert.equal((await hub.call(url)).code, 401);
});

test('queued phone mutations recheck the signed owner after a committed revocation', async t => {
  const hub = await fixture(t);
  const phoneOwner = await phone(hub);
  const owner = await phoneOwner.authorize();
  const other = await phone(hub);
  const otherId = await other.authorize();
  const node = await hub.advertise('queued-revocation', {}, true);
  await hub.store.setNode(node.id, { inbound: 'off' });
  const ownerPolicyEpoch = hub.store.policyEpoch();
  const ready = path.join(hub.dir, 'writer-ready');
  const release = path.join(hub.dir, 'writer-release');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import {DatabaseSync} from 'node:sqlite';
    import {existsSync,writeFileSync} from 'node:fs';
    const db=new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    writeFileSync(process.argv[2], 'owned');
    const timer=setInterval(()=>{if(existsSync(process.argv[3])){
      clearInterval(timer); db.exec('ROLLBACK'); db.close();
    }},10);
  `, path.join(hub.dir, 'hub.sqlite'), ready, release], { stdio: 'ignore' });
  const exited = once(holder, 'exit');
  try {
    for (let n = 0; !fs.existsSync(ready) && n < 100; n++) await delay(10);
    assert(fs.existsSync(ready));
    const real = hub.store.administer;
    const queued = [];
    t.mock.method(hub.store, 'administer', (actor, command, args) => {
      queued.push({ actor, command });
      return real(actor, command, args);
    });
    const revoke = hub.store.revoke('owner', owner);
    const writes = [
      phoneOwner.admin('set-node', { target: node.id, inbound: 'control' }),
      phoneOwner.admin('revoke', { kind: 'owner', id: otherId }),
      phoneOwner.admin('decide', { id: hubSecret(), approve: true }),
      phoneOwner.admin('open-enrollment', { kind: 'node', preset: {} }),
    ];
    for (let n = 0; queued.length < writes.length && n < 100; n++) await delay(10);
    assert.equal(queued.length, writes.length);
    assert(queued.every(row => row.actor.id === owner));
    fs.writeFileSync(release, '');
    assert.equal(await revoke, true);
    assert.equal(hub.store.policyEpoch(), ownerPolicyEpoch + 1, 'committed owner revocation invalidates cached Relay authority');
    for (const response of await Promise.all(writes)) {
      assert.equal(response.code, 403);
      assert.equal(response.json().error, 'authorization_revoked');
    }
    assert.equal(hub.store.computer(node.id).inbound, 'off');
    assert(hub.store.admin(otherId));
  } finally {
    if (holder.exitCode === null) holder.kill();
    await exited;
  }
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
  await assistant.authorize();
  const signed = await hub.advertise('Enabled without transfers', { mobile_proxy: 'enabled', file_transfer: false }, true);
  const enabled = signed.id;
  const payload = { tasks: [], agents:[{app:'opencode',ready:true,recent_inference:[{state:'succeeded',model:'private'}]}] };
  signed.ws.send(JSON.stringify({type:'node_snapshot',payload,proof:signHubFrame('node_snapshot',signed.nonce,payload,signed.keys.privateKey)}));
  const disabled = await hub.advertise('Disabled with transfers', { mobile_proxy: 'disabled', file_transfer: true });
  const unsupported = await hub.advertise('Relay without mobile capability', { file_transfer: true });
  const unrecognized = await hub.advertise('Boolean proxy capability', { mobile_proxy: true, ra_control: ['submit_task'] });
  const devices = (await assistant.admin('status')).json().devices;
  const mobileNode = devices.find(row => row.computer_id === enabled);
  assert.deepEqual(mobileNode.ready_apps, ['opencode']);
  assert.equal(mobileNode.applications, undefined);
  assert.equal(JSON.stringify(mobileNode).includes('private'), false);
  const states = [enabled, disabled, unsupported, unrecognized].map(id => devices.find(row => row.computer_id === id).pwa);
  assert.deepEqual(states, ['enabled', 'disabled', 'unsupported', 'unsupported']);
  for (const [id, error] of [[disabled, 'hub_target_control_disabled'], [unsupported, 'hub_target_proxy_unsupported'],
    [unrecognized, 'hub_target_proxy_unsupported']]) {
    const result = await assistant.request('/c/' + id + '/api/overview');
    assert.equal(result.code, 403);
    assert.equal(result.json().error, error);
  }
});

test('signed directory revocation closes native proxy streams even without an explicit channel close', { timeout: 8000 }, async t => {
  const hub = await fixture(t);
  const assistant = await phone(hub);
  const admin = await assistant.authorize();
  const target = await hub.connect('Target', 'control', { observeLocalClose: true });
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

test('signed Hub event socket resumes missed events and enforces current policy', { timeout: 15000 }, async t => {
  const hub = await fixture(t);
  const owner = await phone(hub);
  const id = await owner.authorize();
  const invitation = (await owner.admin('open-enrollment', { kind: 'node', preset: { alias: 'qr-node', inbound: 'read' } })).json();
  assert(invitation.qr.length > 20 && invitation.qr.every(row => row.length === invitation.qr.length));
  const url = new URL(invitation.authorization_uri), params = new URLSearchParams(url.hash.slice(1));
  assert.equal(url.origin,origin);
  assert.equal(params.get('hub-authorize'),hub.issuer);
  assert.equal(params.has('code'),false);
  assert.equal(params.get('kind'),'node');
  const mobileInvite = (await owner.admin('open-enrollment',{kind:'owner',preset:{},pairing_page:origin+'/app/'})).json();
  assert.equal(new URL(mobileInvite.authorization_uri).pathname,'/app/');
  assert.equal((await owner.admin('open-enrollment',{kind:'owner',preset:{},pairing_page:'https://untrusted.invalid/'})).code,400);
  const node = await hub.advertise('event-node', {}, true);
  const emit = task_id => {
    const payload = { task_id, event_id: 'evt_' + crypto.randomBytes(32).toString('hex'), name: 'task.completed', state: 'completed' };
    node.ws.send(JSON.stringify({ type: 'task_event', payload, proof: signHubFrame('task_event', node.nonce, payload, node.keys.privateKey) }));
  };
  const first = await owner.eventSocket();
  const initial = await first.next(x => x.type === 'snapshot');
  assert(initial.reset && initial.epoch);
  const wrong = await owner.eventSocket(initial.cursor, initial.epoch, initial.cursor + 1);
  assert.equal((await wrong.closed)[0], 4401);
  emit('before-disconnect');
  const seen = await first.next(x => x.event?.data?.task_id === 'before-disconnect');
  first.ws.close();
  await first.closed;
  const witness = await owner.eventSocket(seen.event.event_seq, initial.epoch);
  await witness.next(x => x.type === 'snapshot');
  emit('while-disconnected');
  await witness.next(x => x.event?.data?.task_id === 'while-disconnected');
  const resumed = await owner.eventSocket(seen.event.event_seq, initial.epoch);
  const replay = await resumed.next(x => x.type === 'snapshot');
  assert.equal(replay.reset, false);
  assert(replay.events.some(x => x.data?.task_id === 'while-disconnected'));
  assert(!replay.events.some(x => x.data?.task_id === 'before-disconnect'));
  assert.equal((await owner.admin('set-node', { target: node.id, inbound: 'off' })).code, 200);
  const before = replay.cursor;
  emit('revoked-event');
  await resumed.next(x => x.type === 'snapshot' && x.cursor > before);
  assert(!resumed.inbox.some(x => x.event?.data?.task_id === 'revoked-event'));
  const reset = await owner.eventSocket(replay.cursor, 'old-hub-epoch');
  const fresh = await reset.next(x => x.type === 'snapshot');
  assert.equal(fresh.reset, true);
  assert(!fresh.events.some(x => x.computer_id === node.id));
  assert.equal((await owner.admin('revoke', { kind: 'owner', id })).code, 200);
  assert.equal((await resumed.closed)[0], 4403);
  assert.equal((await witness.closed)[0], 4403);
  assert.equal((await reset.closed)[0], 4403);
});

test('v3 Relay enrolls through signed PKCE handshake without a PIN or preinstalled node credential', {timeout:15000}, async t=>{
  const hub=await fixture(t);
  const {createPairedHubAdapter,localHubBindingPath}=await import('../../server/hub/adapter.mjs');
  const dir=fs.mkdtempSync(path.join(tmpdir(),'ra-hub-enroll-'));
  fs.chmodSync(dir,0o700);
  const id='cccccccccccccccc',device={id:'local-owner'};
  const adapter=createPairedHubAdapter({dir,id:()=>id,name:()=>'new-node',findDevice:value=>value===device.id?device:undefined,
    tls:{ca:hub.ca},dispatch:async()=>({result:{content:[{type:'text',text:'{}'}]}})});
  t.after(()=>{adapter.close();fs.rmSync(dir,{recursive:true,force:true});});
  async function until(check,ms=10000){
    const end=Date.now()+ms;
    while(Date.now()<end){const result=await check();if(result)return result;await delay(25);}
    assert.fail('node authorization did not reach expected state');
  }
  await hub.store.enrollment.open(hub.store.cli,'node',{alias:'new-node',inbound:'control'},id);
  adapter.configure(device,{action:'authorize',url:hub.issuer});
  const pending=await until(async ()=>(await hub.store.pending()).find(row=>row.subject===id));
  assert.equal(hub.store.computer(id),undefined);
  assert.equal(pending.kind,'node');
  await hub.store.decide(pending.id,true);
  await until(()=>adapter.describe(device).state==='online');
  const binding=JSON.parse(fs.readFileSync(localHubBindingPath(dir),'utf8'));
  assert.equal(binding.enrollment,undefined);
  assert.equal(binding.publicKey,hub.store.computer(id).public);
  assert.equal(binding.hubKey,hub.store.key().public);
});

test('signed Hub status projects mailbox metadata for the existing graph', async t => {
  const hub = await fixture(t);
  const admin = await phone(hub);
  await admin.authorize();
  const computer = 'aaaaaaaaaaaaaaaa';
  await enrollFixture(hub.store, 'node', computer, { alias: 'mail-host', inbound: 'read' },
    { key: hubKeyPair().publicKey, label: 'Mail host' });
  const { id } = await enrollFixture(hub.store, 'agent', 'mail-client', { scope: 'control' },
    { label: 'Mailbox client', scope: 'ra:read ra:control' });
  const register = async (name, app) => {
    const session_digest = crypto.randomBytes(32).toString('hex');
    const { result } = await hub.store.agentMailbox(id, 'register_agent',
      { session_digest, computer_id: computer, name, app, client_request_id: 'register' });
    return { agent_id: result.agent_id, session_digest };
  };
  const left = await register('Analysis', 'codex'), right = await register('Review', 'claude');
  const { result: message } = await hub.store.agentMailbox(id, 'send_agent_message', {
    ...left, to_agent_id: right.agent_id, client_request_id: 'message', body: 'private fixture text',
  });
  const status = await admin.admin('status');
  assert.equal(status.code, 200);
  const graph = status.json().agent_graph;
  assert.deepEqual(graph.agents.map(agent => agent.name).sort(), ['Analysis', 'Review']);
  assert.deepEqual(graph.messages, [message]);
  assert(!status.bytes.includes('private fixture text'));
  assert(!status.bytes.includes(left.session_digest));
  const history = await admin.admin('agent-history?agent_id=' + right.agent_id);
  assert.equal(history.code, 200);
  assert.deepEqual(history.json().messages, [{ ...message, from_name: 'Analysis', to_name: 'Review' }]);
  assert(!history.bytes.includes('private fixture text'));
  const empty = await admin.admin('agent-history?agent_id=' + right.agent_id + '&before_cursor=' + message.cursor);
  assert.deepEqual(empty.json().messages, []);
  assert.equal((await admin.admin('agent-graph?before_cursor=' + message.cursor)).json().messages.length, 0);
  const unsigned = await hub.call('/api/hub-window/status');
  assert.equal(unsigned.code, 401);
  assert.equal((await hub.call('/api/hub-window/agent-history?agent_id=' + right.agent_id)).code, 401);
});
