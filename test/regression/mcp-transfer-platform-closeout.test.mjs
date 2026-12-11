import { createHubAuthorityPolicy } from '../../server/hub/authority.mjs';
import { enrollFixture } from './fixtures/hub-enrollment.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import WebSocket from 'ws';
import { hubIdentityCapabilities } from '../../server/hub/adapter.mjs';
import { createSelfHostedHub } from '../../server/hub/hub-server.mjs';
import { HUB_FRAME_LIFETIME, HUB_VERSION, hubDigest, hubKeyPair, signHubFrame, verifyHubFrame }
  from '../../server/hub/protocol.mjs';
import { openHubStore } from '../../server/hub/storage.mjs';
import { agentPath, agentTransferSupported } from '../../server/http/transfer/agent-path.mjs';

// Platform values are simulated here. This does not stand in for a Windows or macOS machine.
const platforms = ['linux', 'win32', 'darwin'];

test('identity advertises agent_transfer only where agentPath can run, and keeps PWA file_transfer', () => {
  for (const platform of platforms) {
    const supported = platform === 'linux';
    assert.equal(agentTransferSupported(platform), supported, platform);
    for (const mobile of [false, true]) {
      const on = hubIdentityCapabilities({ control: true, mobile, platform });
      assert.equal(on.file_transfer, true, platform);
      assert.equal(on.agent_transfer, supported ? true : undefined, platform);
      assert.equal(Object.hasOwn(on, 'agent_transfer'), supported, platform);
      assert(on.ra_control.length > 0);
      assert.equal(on.peer_invocation, true);
      assert.equal(on.mobile_proxy, mobile ? 'enabled' : undefined);

      const off = hubIdentityCapabilities({ control: false, mobile, platform });
      assert.deepEqual(off, on, 'authorization is centrally governed, not a local capability switch');
    }
  }
  assert.equal(hubIdentityCapabilities({ control: true }).agent_transfer === true, agentTransferSupported());
});

test('agentPath rejects every platform the shared predicate excludes', t => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', original));
  for (const platform of ['win32', 'darwin']) {
    Object.defineProperty(process, 'platform', { ...original, value: platform });
    assert.equal(agentTransferSupported(), false);
    assert.throws(() => agentPath('file.bin'), /^Error: transfer_platform_unsupported$/);
  }
});

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function collect(ws) {
  const peer = { ws, frames: [], waiters: new Set() };
  ws.on('message', raw => {
    const frame = JSON.parse(raw.toString());
    peer.frames.push(frame);
    for (const waiter of [...peer.waiters]) {
      if (!waiter.pred(frame)) continue;
      peer.waiters.delete(waiter);
      waiter.resolve(frame);
    }
  });
  return peer;
}

function waitForFrame(peer, pred, label, timeout = 2000) {
  const existing = peer.frames.find(pred);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const waiter = { pred, resolve(frame) { clearTimeout(timer); resolve(frame); } };
    const timer = setTimeout(() => {
      peer.waiters.delete(waiter);
      reject(new Error('Timed out waiting for ' + label + '; saw ' + JSON.stringify(peer.frames)));
    }, timeout);
    peer.waiters.add(waiter);
  });
}

async function hubFixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'ra-hub-transfer-platform-'));
  const cert = path.join(dir, 'cert.pem'), key = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-out', cert, '-keyout', key], { stdio: 'ignore' });
  const reservation = net.createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const issuer = 'https://127.0.0.1:' + port;
  const ca = fs.readFileSync(cert);
  const store = openHubStore(dir, { initialize: true });
  const hub = createSelfHostedHub({ issuer, dataDir: dir, store,
    tls: { cert: ca, key: fs.readFileSync(key) }, heartbeatInterval: 100, requestTimeout: 500 });
  const sockets = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await hub.close();
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await listen(hub.server, port);
  const enroll = async (id, publicKey, label = id) => {
    const request = await enrollFixture(store,'node',id,{alias:'node-'+id,inbound:'control',can_control_peers:true},{key:publicKey,label});
    assert.equal(request.state, 'approved');
  };
  const advertise = async (label, capabilities) => {
    const id = randomBytes(8).toString('hex');
    const keys = hubKeyPair();
    await enroll(id, keys.publicKey, label);
    const ws = new WebSocket(issuer.replace('https:', 'wss:') + '/adapter', { ca });
    sockets.push(ws);
    const peer = collect(ws);
    const challenge = await waitForFrame(peer, frame => frame.type === 'challenge', label + ' challenge');
    const identity = { computer_id: id, label, public_key: keys.publicKey, capabilities, manifest: { platform: 'linux', root: dir, relay_version: 'fixture' } };
    ws.send(JSON.stringify({ type: 'identify', protocol_version: HUB_VERSION, payload: identity,
      proof: signHubFrame('identify', challenge.nonce, identity, keys.privateKey) }));
    await waitForFrame(peer, frame => frame.type === 'registered', label + ' registered');
    return { ...peer, id, keys, nonce: challenge.nonce };
  };
  return { store, enroll, advertise };
}

// A signed peer-originated transfer_file invoke, as the receiving Relay forwards it.
function agentRead(store, requester, origin, sourceId, sourcePath) {
  const policy=createHubAuthorityPolicy(store,()=>true);
  const subject=policy.nodeSubject({id:origin.id,key:origin.keys.publicKey},'ra:read ra:control');
  const authority=policy.issue(subject,requester.id,'ra:read ra:control',{source:origin.id,sourceKey:hubDigest(origin.keys.publicKey)});
  const invoke = {
    type: 'call', tool: 'ra_control', request_id: randomUUID(), computer_id: requester.id,
    arguments: { action: 'transfer_file', params: { source_computer_id: sourceId, source_path: sourcePath,
      destination_path: 'copied-file.bin', client_request_id: randomUUID() } },
    actor: { authority, client: hubDigest(JSON.stringify(['ra-hub-peer-v3', origin.id, origin.keys.publicKey,origin.id,null])).slice(0, 32),
      scope: 'ra:read ra:control', kind: 'peer', computer_id: origin.id },
    expires: Date.now() + HUB_FRAME_LIFETIME,
  };
  const request_id = randomUUID();
  requester.ws.send(JSON.stringify({ type: 'transfer_read', request_id, computer_id: sourceId,
    read: { agent: 'probe', path: sourcePath },
    authorization: { payload: invoke, proof: signHubFrame('invoke', requester.nonce, invoke, store.key().private) } }));
  return request_id;
}

test('Hub routes agent reads only to sources advertising agent_transfer and rejects legacy unsigned transfer reads',
  { timeout: 15000 }, async t => {
    const { store, enroll, advertise } = await hubFixture(t);
    const requester = await advertise('Receiving Linux relay',
      hubIdentityCapabilities({ control: true, mobile: false, platform: 'linux' }));
    const origin = { id: randomBytes(8).toString('hex'), keys: hubKeyPair() };
    await enroll(origin.id, origin.keys.publicKey, 'Originating peer');
    await store.setNode(origin.id, { peer_targets: ['*'] });

    for (const platform of platforms) {
      const source = await advertise(platform + ' source', hubIdentityCapabilities({ control: true, mobile: false, platform }));
      await store.setNode(requester.id, { peer_targets: ['*'] });
      const sourcePath = './' + platform + '-file.bin';
      const request = agentRead(store, requester, origin, source.id, sourcePath);
      const reply = waitForFrame(requester, frame => frame.type === 'transfer_result' && frame.request_id === request,
        platform + ' agent transfer_result');
      if (agentTransferSupported(platform)) {
        const asked = await waitForFrame(source, frame => frame.type === 'transfer_read' && frame.payload?.read?.agent === 'probe',
          platform + ' forwarded agent read');
        assert.equal(asked.payload.read.path, sourcePath);
        source.ws.send(JSON.stringify({ type: 'result', request_id: asked.payload.request_id, error: 'transfer_source_changed' }));
        assert.equal((await reply).error, 'transfer_source_changed');
      } else {
        assert.equal((await reply).error, 'transfer_source_unavailable');
        await delay(75);
        assert.equal(source.frames.some(frame => frame.type === 'transfer_read'), false,
          platform + ' source must not be asked for an agent read');
      }

      const ticket = randomUUID(), pwaRequest = randomUUID();
      requester.ws.send(JSON.stringify({ type: 'transfer_read', request_id: pwaRequest, computer_id: source.id, read: { ticket } }));
      const pwaReply = await waitForFrame(requester, frame => frame.type === 'transfer_result' && frame.request_id === pwaRequest,
        platform + ' rejected unsigned legacy read');
      assert.equal(pwaReply.error, 'transfer_authorization_lost');
      assert(!source.frames.some(frame => frame.type === 'transfer_read' && frame.payload?.read?.ticket === ticket));
    }
  });
