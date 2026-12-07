import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { createMcpAuthorization } from '../integrations/ra-mcp/authorization.mjs';
import { createRemoteMcpServer } from '../integrations/ra-mcp/server.mjs';
import { createHubRouter, hubToolDefinitions } from './router.mjs';
import { createMobileGateway } from './mobile-gateway.mjs';
import { hubPrivateDirectory } from './storage.mjs';
import { HUB_FRAME_LIFETIME, HUB_PENDING_LIMIT, HUB_REQUEST_TIMEOUT, HUB_VERSION, MAX_HUB_FRAME,
  hubDigest, hubPacket, hubSecret, hubUnknown, isDesktopAction, signHubFrame, validComputerId,
  validOperationId, validTransferRead, verifyHubFrame } from './protocol.mjs';

const validLabel = value => typeof value === 'string' && value.length >= 1 && value.length <= 80 && !/[\x00-\x1f\x7f]/.test(value);
function discoveredCapabilities(capabilities) {
  const listed = tool => {
    const allowed = new Set(hubToolDefinitions.find(t => t.name === tool).inputSchema.properties.action.enum);
    const value = capabilities?.[tool];
    return Array.isArray(value) && value.length <= 128 ? [...new Set(value.filter(action => isDesktopAction(action) && allowed.has(action)))] : [];
  };
  return { ra_read: listed('ra_read'), ra_control: listed('ra_control'), receipt_lookup: true,
    ...(capabilities?.agent_transfer === true && { agent_transfer: true }),
    canonical_write: capabilities?.canonical_write === true,
    file_transfer: capabilities?.file_transfer === true,
    phone_routing: { key: ['computer_id', 'phone_id'], available: false } };
}
function mobileCapability(advertised, capabilities) {
  if (advertised === 'enabled' || advertised === 'disabled') return advertised;
  // v587 adapters advertised support as a boolean, even when local control was off.
  if (advertised === true) return capabilities.ra_control.length ? 'enabled' : 'disabled';
  return 'unsupported';
}
const json = (res, status, body, headers) => res.writeHead(status, {
  'content-type': 'application/json', 'cache-control': 'no-store', ...headers,
}).end(JSON.stringify(body));

export function createSelfHostedHub({ issuer, dataDir, store, tls,
  requestTimeout = HUB_REQUEST_TIMEOUT, heartbeatInterval = 10000 }) {
  const open = new Map();
  const connection = id => {
    const peer = open.get(id);
    return peer?.ws.readyState === WebSocket.OPEN && peer.key === store.computer(id)?.public ? peer : undefined;
  };
  const router = createHubRouter(store, connection);
  const pairing = {
    subject: id => store.grant(id),
    begin: (code, tx) => {
      const request = store.request('oauth', tx.client, { code, label: new URL(tx.redirect).host + ' · ' + tx.clientName, scope: tx.scope });
      return request.state === 'pending' ? request : null;
    },
    status: id => store.status(id),
  };
  const oauthDir = path.join(dataDir, 'oauth');
  hubPrivateDirectory(oauthDir);
  const auth = createMcpAuthorization(issuer, { storeDir: oauthDir, pairing });
  const mcp = createRemoteMcpServer(issuer, {
    auth, events: null, definitions: hubToolDefinitions, dispatch: router.dispatch, diagnostics: false,
  });
  const mobile = createMobileGateway({ issuer: new URL(issuer).origin, store, connection,
    deviceList: () => router.deviceList('ra:read ra:control'), changed: () => { mobile.sweep(); broadcast(); } });
  const handle = async (req, res) => {
    try {
      const url = new URL(req.url, issuer);
      if (req.method === 'GET' && url.pathname === '/healthz')
        return json(res, 200, { ok: true, protocol_version: HUB_VERSION }, { 'access-control-allow-origin': '*' });
      if (url.pathname === '/mcp' || url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/.well-known/'))
        return await mcp.handle(req, res, url);
      if (await mobile.handle(req, res, url)) return;
      return json(res, 404, { error: 'not_found' });
    } catch { if (!res.headersSent) json(res, 503, { error: 'hub_unavailable' }); else res.destroy(); }
  };
  const server = tls ? https.createServer(tls, handle) : http.createServer(handle);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_HUB_FRAME });
  server.on('upgrade', (req, socket, head) => {
    if (mobile.upgrade(req, socket, head)) return;
    if (req.url !== '/adapter' || req.headers.host !== new URL(issuer).host
        || req.headers.origin || wss.clients.size >= 128) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });
  const send = (ws, data) => ws.send(JSON.stringify(data));
  const broadcast = (onlyChanged = false) => {
    const devices = router.deviceList().map(({ computer_id, name, online }) => ({ computer_id, name, online,
      file_transfer: connection(computer_id)?.capabilities.file_transfer === true }));
    const key = store.key().private;
    for (const peer of open.values()) {
      if (connection(peer.id) !== peer) continue;
      const peer_targets = devices.flatMap(({ computer_id }) => {
        const scope = router.peerScope(peer.id, computer_id);
        if (!scope) return [];
        const target = connection(computer_id);
        return [{ computer_id, scope, supported: target?.peerInvocation === true,
          control: Boolean(target?.peerInvocation && target.capabilities.ra_control.length) }];
      });
      const payload = { devices, peer_targets, ...(peer.mobile === 'enabled' && { mobile_admins: store.adminIds() }) };
      const snapshot = JSON.stringify(payload);
      if (onlyChanged && snapshot === peer.lastDirectory) continue;
      send(peer.ws, { type: 'directory', payload, proof: signHubFrame('directory', peer.nonce, payload, key) });
      peer.lastDirectory = snapshot;
    }
  };
  wss.on('connection', ws => {
    const nonce = hubSecret();
    const expires = setTimeout(() => ws.terminate(), 8000);
    let peer;
    const close = (code, reason) => ws.close(code, reason);
    ws.on('error', () => {});
    const peerRequests = new Map();
    let peerInvocations = 0;
    ws.once('close', () => {
      clearTimeout(expires);
      if (!peer) return;
      if (open.get(peer.id) === peer) open.delete(peer.id);
      for (const settle of peer.pending.values()) settle(null);
      for (const settle of peer.mobilePending.values()) settle(null);
      mobile.sweep();
      try { broadcast(); } catch {}
    });
    send(ws, { type: 'challenge', protocol_version: HUB_VERSION, nonce });
    ws.on('message', async (raw, binary) => {
      if (binary) return close(4400, 'invalid_frame');
      try {
        const frame = JSON.parse(raw.toString());
        if (peer) {
          if (connection(peer.id) !== peer) return ws.terminate();
          if (frame.type === 'pwa_event') return mobile.receive(peer, frame);
          if (frame.type === 'pwa_result') return peer.mobilePending.get(frame.request_id)?.(frame);
          if (frame.type === 'peer_invoke') {
            const { type, proof, ...payload } = frame;
            const { request_id, expires, ...invocation } = payload;
            const connected = () => connection(peer.id) === peer;
            if (!validOperationId(request_id) || !verifyHubFrame(type, nonce, payload, proof, peer.key)) return;
            const reply = result => {
              if (!connected()) return;
              const signed = result => {
                const data = { request_id, result };
                return JSON.stringify({ type: 'peer_result', ...data, proof: signHubFrame('peer_result', nonce, data, store.key().private) });
              };
              const raw = signed(result);
              ws.send(Buffer.byteLength(raw) <= MAX_HUB_FRAME ? raw : signed(hubUnknown(invocation.params?.operation_id)));
            };
            const now = Date.now();
            for (const [id, expiry] of peerRequests) if (expiry <= now) peerRequests.delete(id);
            if (peerRequests.has(request_id)) return;
            if (!Number.isSafeInteger(expires) || expires <= now || expires > now + 2 * HUB_FRAME_LIFETIME)
              return reply(hubPacket({ error: 'invalid_invocation' }));
            if (peerInvocations >= HUB_PENDING_LIMIT || peerRequests.size >= 1024)
              return reply(hubPacket({ error: 'device_busy' }));
            peerRequests.set(request_id, expires);
            peerInvocations++;
            try {
              reply(await router.dispatchPeer(peer, invocation, connected));
            } catch {
              reply(hubUnknown(invocation.params?.operation_id));
            } finally { peerInvocations--; }
            return;
          }
          if (frame.type === 'transfer_read') {
            const { request_id, computer_id, read } = frame;
            if (!validOperationId(request_id) || !peer.capabilities.file_transfer || !validComputerId(computer_id)
                || computer_id === peer.id || !validTransferRead(read)) return;
            const reply = data => {
              if (connection(peer.id) === peer) send(ws, { type: 'transfer_result', request_id, ...data });
            };
            const source = connection(computer_id);
            let actorRef;
            const authorization = frame.authorization;
            const invoke = authorization?.payload;
            const actor = invoke?.actor;
            const agentAuthorized = () => {
              if (!router.peerScope(peer.id, computer_id) || connection(peer.id) !== peer) return false;
              if (!authorization) return true; // Direct Relay checks the calling OAuth grant.
              if (actor?.kind === 'peer') {
                const origin = store.computer(actor.computer_id);
                const client = origin && hubDigest(JSON.stringify(['ra-hub-peer-v1', actor.computer_id, origin.public])).slice(0, 32);
                return client === actor.client && router.peerScope(actor.computer_id, peer.id) === 'ra:read ra:control';
              }
              return typeof actor.oauth_client === 'string' && auth.canDispatch({ device: actor.client, client: actor.oauth_client });
            };
            if (read.agent) {
              if (authorization) {
                const { action, params } = invoke?.arguments ?? {};
                if (invoke?.computer_id !== peer.id || invoke.tool !== 'ra_control'
                    || typeof actor?.scope !== 'string' || !actor.scope.split(/\s+/).includes('ra:control')
                    || !verifyHubFrame('invoke', peer.nonce, invoke, authorization.proof, store.key().public))
                  return reply({ error: 'transfer_authorization_lost' });
                const initial = (invoke.type === 'call' || invoke.type === 'canonical_write' && read.agent === 'probe')
                  && action === 'transfer_file' && params?.source_computer_id === computer_id
                  && (read.path === undefined || params.source_path === read.path);
                const resume = invoke.type === 'call' && action === 'manage_transfer' && params?.action === 'resume'
                  && validOperationId(params.transfer_id) && store.findOperation(peer.id,
                    actor.kind === 'peer' ? 'peer:' + actor.client : actor.client, 'transfer_file', params.transfer_id)?.action === 'transfer_file';
                if (!initial && !resume) return reply({ error: 'transfer_authorization_lost' });
              }
              if (!agentAuthorized()) return reply({ error: 'transfer_authorization_lost' });
              actorRef = actor ? hubDigest(JSON.stringify([peer.key, actor.kind || 'oauth', actor.client, actor.oauth_client]))
                : hubDigest(peer.key);
            }
            if (!source?.capabilities.file_transfer || read.agent && !source.capabilities.agent_transfer || peer.transferReads >= 4)
              return reply({ error: read.agent ? 'transfer_source_unavailable' : '源电脑离线、未授权传输或正忙' });
            peer.transferReads++;
            try {
              const result = await source.request({ destination: peer.id, read, ...(actorRef && { actorRef }) }, undefined, 'transfer_read');
              if (!result || connection(computer_id) !== source)
                return reply({ error: read.agent ? 'transfer_source_unavailable' : '未收到源电脑传输回执' });
              if (read.agent && !agentAuthorized()) return reply({ error: 'transfer_authorization_lost' });
              const { data, error } = result;
              return reply(error ? { error } : { data });
            } finally { peer.transferReads--; }
          }
          if (frame.type !== 'result' || !peer.pending.has(frame.request_id)) return;
          peer.pending.get(frame.request_id)(frame);
          return;
        }
        if (frame.type !== 'identify' || frame.protocol_version !== HUB_VERSION)
          return close(4406, 'unsupported_protocol_version');
        const identity = frame.payload;
        if (!validComputerId(identity?.computer_id) || !validLabel(identity.label)
            || !verifyHubFrame('identify', nonce, identity, frame.proof, identity.public_key))
          return close(4403, 'invalid_device_proof');
        const id = identity.computer_id;
        const decision = store.request('device', id, { key: identity.public_key, code: identity.code, label: identity.label });
        if (decision.state !== 'approved') return decision.state === 'pending'
          ? close(4401, 'approval_pending') : close(4403, 'device_not_paired');
        clearTimeout(expires);
        open.get(id)?.ws.close(4409, 'new_connection');
        const pending = new Map();
        const mobilePending = new Map();
        const capabilities = discoveredCapabilities(identity.capabilities);
        peer = {
          id, ws, pending, mobilePending, nonce, key: identity.public_key, capabilities, transferReads: 0,
          peerInvocation: identity.capabilities?.peer_invocation === true,
          mobile: mobileCapability(identity.capabilities?.mobile_proxy, capabilities),
          busy: () => pending.size >= HUB_PENDING_LIMIT,
          request(frame, actor, purpose = 'invoke', signal) {
            const queue = purpose === 'pwa_proxy' ? mobilePending : pending;
            if (signal?.aborted || ws.readyState !== WebSocket.OPEN || connection(id) !== peer
                || (queue === pending ? peer.busy() : queue.size >= 32 && frame.op !== 'close')) return null;
            const request_id = randomUUID();
            const agentOpen = purpose === 'transfer_read' && frame.read?.agent === 'open';
            const frameLifetime = agentOpen ? HUB_REQUEST_TIMEOUT : HUB_FRAME_LIFETIME;
            const payload = { ...frame, request_id, computer_id: id, ...(actor ? { actor } : {}), expires: Date.now() + frameLifetime };
            const wire = JSON.stringify({ type: purpose, payload, proof: signHubFrame(purpose, nonce, payload, store.key().private) });
            if (purpose === 'pwa_proxy' && Buffer.byteLength(wire) > MAX_HUB_FRAME) return null;
            return new Promise(resolve => {
              const timer = setTimeout(() => queue.get(request_id)?.(null), purpose === 'transfer_read' ? frameLifetime : requestTimeout);
              const abort = () => queue.get(request_id)?.(null);
              queue.set(request_id, response => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', abort);
                queue.delete(request_id);
                resolve(response);
              });
              signal?.addEventListener('abort', abort, { once: true });
              try { ws.send(wire); }
              catch { queue.get(request_id)?.(null); }
            });
          },
        };
        open.set(id, peer);
        const key = store.key();
        const payload = { computer_id: id, hub_key: key.public };
        send(ws, { type: 'registered', payload, proof: signHubFrame('registered', nonce, payload, key.private) });
        broadcast();
      } catch { close(4400, 'invalid_frame'); }
    });
  });
  const heartbeat = setInterval(() => {
    mobile.sweep();
    for (const peer of open.values()) {
      if (connection(peer.id) !== peer) peer.ws.terminate();
      else if (peer.alive === false) peer.ws.terminate();
      else {
        peer.alive = false;
        peer.ws.once('pong', () => { peer.alive = true; });
        if (peer.ws.readyState === WebSocket.OPEN) peer.ws.ping();
      }
    }
    if (open.size) {
      try { broadcast(true); } catch {}
    }
  }, heartbeatInterval);
  heartbeat.unref();
  return {
    server,
    close() {
      clearInterval(heartbeat);
      mobile.close();
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      return new Promise(resolve => server.close(resolve));
    },
  };
}
