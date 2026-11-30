import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { createMcpAuthorization } from '../integrations/ra-mcp/authorization.mjs';
import { createRemoteMcpServer } from '../integrations/ra-mcp/server.mjs';
import { createHubRouter, hubToolDefinitions } from './router.mjs';
import { hubPrivateDirectory } from './storage.mjs';
import { HUB_VERSION, MAX_HUB_FRAME, hubSecret, isDesktopAction, signHubFrame, validComputerId,
  validOperationId, validTransferRead, verifyHubFrame } from './protocol.mjs';

const validLabel = value => typeof value === 'string' && value.length >= 1 && value.length <= 80 && !/[\x00-\x1f\x7f]/.test(value);
function discoveredCapabilities(capabilities) {
  const listed = tool => {
    const allowed = new Set(hubToolDefinitions.find(t => t.name === tool).inputSchema.properties.action.enum);
    const value = capabilities?.[tool];
    return Array.isArray(value) && value.length <= 128 ? [...new Set(value.filter(action => isDesktopAction(action) && allowed.has(action)))] : [];
  };
  return { ra_read: listed('ra_read'), ra_control: listed('ra_control'), receipt_lookup: true,
    file_transfer: capabilities?.file_transfer === true,
    phone_routing: { key: ['computer_id', 'phone_id'], available: false } };
}
const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));

export function createSelfHostedHub({ issuer, dataDir, store, tls, requestTimeout = 60000 }) {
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
  const mcp = createRemoteMcpServer(issuer, { auth, definitions: hubToolDefinitions, dispatch: router.dispatch, diagnostics: false });
  const handle = async (req, res) => {
    try {
      const url = new URL(req.url, issuer);
      if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { ok: true, protocol_version: HUB_VERSION });
      if (url.pathname === '/mcp' || url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/.well-known/'))
        return await mcp.handle(req, res, url);
      return json(res, 404, { error: 'not_found' });
    } catch { if (!res.headersSent) json(res, 503, { error: 'hub_unavailable' }); else res.destroy(); }
  };
  const server = tls ? https.createServer(tls, handle) : http.createServer(handle);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_HUB_FRAME });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/adapter' || req.headers.host !== new URL(issuer).host
        || req.headers.origin || wss.clients.size >= 128) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });
  const send = (ws, data) => ws.send(JSON.stringify(data));
  let lastDirectory;
  const broadcast = (onlyChanged = false) => {
    const devices = router.deviceList().map(({ computer_id, name, online }) => ({ computer_id, name, online,
      file_transfer: connection(computer_id)?.capabilities.file_transfer === true }));
    const payload = { devices };
    const snapshot = JSON.stringify(payload);
    if (onlyChanged && snapshot === lastDirectory) return;
    const key = store.key().private;
    for (const peer of open.values()) {
      if (peer.ws.readyState === WebSocket.OPEN && connection(peer.id) === peer)
        send(peer.ws, { type: 'directory', payload, proof: signHubFrame('directory', peer.nonce, payload, key) });
    }
    lastDirectory = snapshot;
  };
  wss.on('connection', ws => {
    const nonce = hubSecret();
    const expires = setTimeout(() => ws.terminate(), 8000);
    let peer;
    const close = (code, reason) => ws.close(code, reason);
    ws.on('error', () => {});
    ws.once('close', () => {
      clearTimeout(expires);
      if (!peer) return;
      if (open.get(peer.id) === peer) open.delete(peer.id);
      for (const settle of peer.pending.values()) settle(null);
      try { broadcast(); } catch {}
    });
    send(ws, { type: 'challenge', protocol_version: HUB_VERSION, nonce });
    ws.on('message', async (raw, binary) => {
      if (binary) return close(4400, 'invalid_frame');
      try {
        const frame = JSON.parse(raw.toString());
        if (peer) {
          if (connection(peer.id) !== peer) return ws.terminate();
          if (frame.type === 'transfer_read') {
            const { request_id, computer_id, read } = frame;
            if (!validOperationId(request_id) || !peer.capabilities.file_transfer || !validComputerId(computer_id)
                || computer_id === peer.id || !validTransferRead(read)) return;
            const reply = data => {
              if (connection(peer.id) === peer) send(ws, { type: 'transfer_result', request_id, ...data });
            };
            const source = connection(computer_id);
            if (!source?.capabilities.file_transfer || peer.transferReads >= 4)
              return reply({ error: '源电脑离线、未授权传输或正忙' });
            peer.transferReads++;
            try {
              const result = await source.request({ destination: peer.id, read }, undefined, 'transfer_read');
              if (!result || connection(computer_id) !== source) return reply({ error: '未收到源电脑传输回执' });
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
        peer = {
          id, ws, pending, nonce, key: identity.public_key, capabilities: discoveredCapabilities(identity.capabilities), transferReads: 0,
          busy: () => pending.size >= 16,
          request(frame, actor, purpose = 'invoke') {
            if (ws.readyState !== WebSocket.OPEN || connection(id) !== peer || peer.busy()) return null;
            const request_id = randomUUID();
            const payload = { ...frame, request_id, computer_id: id, ...(actor ? { actor } : {}), expires: Date.now() + 15000 };
            return new Promise(resolve => {
              const timer = setTimeout(() => pending.get(request_id)?.(null), purpose === 'transfer_read' ? 15000 : requestTimeout);
              pending.set(request_id, response => {
                clearTimeout(timer);
                pending.delete(request_id);
                resolve(response);
              });
              try { send(ws, { type: purpose, payload, proof: signHubFrame(purpose, nonce, payload, store.key().private) }); }
              catch { pending.get(request_id)?.(null); }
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
  }, 10000);
  heartbeat.unref();
  return {
    server,
    close() {
      clearInterval(heartbeat);
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      return new Promise(resolve => server.close(resolve));
    },
  };
}
