import { readBody } from '../http/static.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { createHubAdmin, mobileDigest } from './mobile-admin.mjs';
import { publicHubEvent } from './events.mjs';
import { isPrivateMailboxEvent } from './agent-mailbox.mjs';
import { channelNoticeEvent } from './channel-notices.mjs';
import { MOBILE_BLOCK, MOBILE_CHANNELS, MOBILE_SOCKET_SIZE, mobilePath, mobileSocketData, mobileDisplayCommand, mobileRequestHeaders,
  mobileResponseHeaders } from './mobile-protocol.mjs';
import { hubDigest, hubSecret, validComputerId, validHubSecret, validOperationId } from './protocol.mjs';

const computerRoute = /^\/c\/([a-f0-9]{16})(\/api\/[^#]*|\/ws)$/;
const unconfirmed = () => Object.assign(Error('hub_proxy_unconfirmed'), { status: 502 });
const denied = (code, status) => Object.assign(Error(code), { status });

export function createMobileGateway({ issuer, store, connection, deviceList, changed, authorizeNode, allowPair, events, command }) {
  const channels = new Map();
  const media = new Map();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MOBILE_SOCKET_SIZE });
  const eventWss = new WebSocketServer({ noServer: true, maxPayload: 16384 });
  const eventClients = new Set();
  const available = (computer, required = 'read') => {
    const error = authorizeNode(store.cli, store.computer(computer), required);
    if (error) throw denied(error, error === 'target_offline' ? 503 : 403);
    const peer = connection(computer);
    if (!peer) throw denied('hub_target_offline', 503);
    if (peer.mobile !== 'enabled') throw denied(peer.mobile === 'disabled'
      ? 'hub_target_control_disabled' : 'hub_target_proxy_unsupported', 403);
    return peer;
  };
  const open = (computer, admin, close, required = 'read') => {
    const peer = available(computer, required);
    if ([...channels.values()].filter(row => row.peer === peer).length >= MOBILE_CHANNELS
        || [...channels.values()].filter(row => row.admin.id === admin.id).length >= 32
        || channels.size >= 128) throw denied('hub_proxy_busy', 429);
    const id = randomUUID();
    const identity = { id: admin.id, public: admin.public, label: admin.label };
    const row = { id, computer, admin, peer, close, required };
    channels.set(id, row);
    row.call = async (op, args) => {
      const access = op === 'socket_send' && !mobileDisplayCommand(args?.data) ? 'control' : required;
      if (!channels.has(id) || !authorization.active(admin) || available(computer, access) !== peer)
        throw denied('hub_proxy_authorization_revoked', 403);
      const frame = await peer.request({ channel: id, op, admin: identity, ...args }, undefined, 'pwa_proxy');
      if (!authorization.active(admin) || connection(computer) !== peer || !channels.has(id)
          || authorizeNode(store.cli, store.computer(computer), access)) throw unconfirmed();
      if (!frame) throw unconfirmed();
      if (frame.error) throw frame.error === 'hub_proxy_busy' ? denied(frame.error, 429)
        : frame.error === 'hub_target_control_disabled' ? denied(frame.error, 403) : unconfirmed();
      return frame.value;
    };
    row.release = () => {
      if (!channels.delete(id)) return;
      void peer.request({ channel: id, op: 'close' }, undefined, 'pwa_proxy');
    };
    return row;
  };
  const purgeMedia = () => {
    for (const [ticket, grant] of media)
      if (grant.expires <= Date.now() || !authorization.active(grant.admin)) media.delete(ticket);
  };
  async function authorizationStatus() {
    const [pending, enrollment_windows, agent_graph] = await Promise.all([
      store.pending(), store.enrollment.windows(), store.agentGraph(),
    ]);
    return {
      name: 'RD Hub',
      devices: deviceList().map(device => ({ ...device, pwa: connection(device.computer_id)?.mobile ?? 'unavailable',
        file_transfer: connection(device.computer_id)?.capabilities.file_transfer === true })),
      pending, enrollment_windows, agent_graph,
      principals: store.principals(),
      clients: store.grants(),
    };
  }
  const authorization = createHubAdmin({ issuer, store, changed, allowPair, status: authorizationStatus,
    revokeAdmin(id) {
      for (const row of [...channels.values()]) if (row.admin.id === id) { row.close(); row.release(); }
      purgeMedia();
    },
    createMedia(admin, { computer_id, path }) {
      if (!validComputerId(computer_id) || !mobilePath('GET', path, true)) throw Error('hub_proxy_path_forbidden');
      available(computer_id);
      purgeMedia();
      if (media.size >= 256) throw Error('hub_proxy_busy');
      const ticket = hubSecret();
      media.set(ticket, { admin, computer: computer_id, path, expires: Date.now() + 10 * 60000 });
      return { url: '/c/' + computer_id + '/api/hub-media/' + ticket };
    },
  });
  let publishing = false, publishPending = false;
  const publishStatus = async () => {
    if (!eventClients.size) return;
    publishPending = true;
    if (publishing) return;
    publishing = true;
    try {
      while (publishPending && eventClients.size) {
        publishPending = false;
        const status = await authorizationStatus();
        const epoch = events.epoch;
        for (const client of eventClients) {
          if (!authorization.active(client.admin)) {
            client.ws.close(4403, 'hub_admin_authorization_revoked');
            continue;
          }
          if (client.ws.readyState !== WebSocket.OPEN) continue;
          if (client.ws.bufferedAmount > 256 * 1024) {
            client.ws.close(4408, 'hub_event_backpressure');
            continue;
          }
          try { client.ws.send(JSON.stringify({ type: 'snapshot', status, cursor: client.cursor, epoch })); }
          catch { client.ws.terminate(); }
        }
      }
    } catch {
      for (const { ws } of eventClients) ws.close(1011, 'hub_status_unavailable');
    } finally { publishing = false; }
  };
  eventWss.on('connection', (ws, req) => {
    let client, unsubscribe, authenticating = false;
    const timer = setTimeout(() => ws.close(4401, 'hub_admin_authentication_required'), 5000);
    ws.on('error', () => {});
    ws.once('close', () => {
      clearTimeout(timer);
      unsubscribe?.();
      if (client) eventClients.delete(client);
    });
    ws.on('message', async raw => {
      if (authenticating || raw.length > 16384) return ws.close(4400, 'invalid_hub_event_request');
      authenticating = true;
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return ws.close(4400, 'invalid_hub_event_request'); }
      const cursor = message?.cursor ?? 0;
      const epoch = message?.epoch ?? null;
      if (message?.type !== 'auth' || !Number.isSafeInteger(cursor) || cursor < 0 ||
          epoch !== null && (typeof epoch !== 'string' || epoch.length > 64))
        return ws.close(4401, 'hub_admin_authentication_required');
      const scope = 'WS ' + req.url + '\n' + JSON.stringify([cursor, epoch]);
      const verified = authorization.proof(req, message.proof, message.token, scope);
      if (!verified || !authorization.active(verified.admin)) return ws.close(4401, 'hub_admin_authentication_required');
      clearTimeout(timer);
      const visible = event => {
        const actor = store.principal(verified.admin.id);
        return !isPrivateMailboxEvent(event) && event.type !== channelNoticeEvent && actor && !authorizeNode(actor, store.computer(event.computer_id), 'read',
          { historical: true, sourceKey: event.source_key });
      };
      const push = event => {
        if (!authorization.active(client.admin)) return ws.close(4403, 'hub_admin_authorization_revoked');
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > 256 * 1024) return ws.close(4408, 'hub_event_backpressure');
        if (event.event_seq <= client.cursor) return;
        client.cursor = event.event_seq;
        try {
          if (visible(event)) ws.send(JSON.stringify({ type: 'event', event: publicHubEvent(event), epoch: events.epoch }));
          void publishStatus();
        } catch { ws.terminate(); }
      };
      const live = [];
      unsubscribe = events.subscribe(event => {
        if (client) return push(event);
        if (live.length >= 256) return ws.close(4408, 'hub_event_backpressure');
        live.push(event);
      });
      try {
        const currentEpoch = events.epoch;
        const resumed = await events.replay(epoch === currentEpoch ? cursor : 0, visible, 4096);
        const status = await authorizationStatus();
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!authorization.active(verified.admin) || currentEpoch !== events.epoch)
          return ws.close(4403, 'hub_admin_authorization_revoked');
        client = { ws, admin: verified.admin, cursor: resumed.cursor };
        eventClients.add(client);
        ws.send(JSON.stringify({ type: 'snapshot', status, cursor: resumed.cursor,
          epoch: currentEpoch, reset: epoch !== currentEpoch || Boolean(resumed.truncated),
          events: resumed.events.filter(visible).slice(-80).map(publicHubEvent) }));
        for (const event of live) push(event);
      } catch { ws.terminate(); }
    });
  });
  async function handle(req, res, url) {
    if (url.pathname.startsWith('/api/hub-window/')) {
      await authorization.handle(req, res, url);
      return true;
    }
    const route = computerRoute.exec(req.url);
    if (!route) return false;
    if (!authorization.origin(req)) {
      authorization.json(req, res, 403, { error: 'hub_origin_forbidden' });
      return true;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, authorization.cors(req)).end();
      return true;
    }
    const [, computer, subpath] = route;
    const candidate = /^\/api\/hub-media\/(.+)$/.exec(subpath)?.[1];
    const mediaToken = validHubSecret(candidate) ? candidate : undefined;
    if (mediaToken) purgeMedia();
    const grant = mediaToken && media.get(mediaToken);
    const path = grant?.path ?? subpath;
    const verified = mediaToken ? (grant?.computer === computer ? { admin: grant.admin } : null)
      : authorization.verifyHttp(req, req.method === 'POST');
    if (!verified) {
      authorization.json(req, res, 401, { error: 'hub_admin_authentication_required' });
      return true;
    }
    if (req.method === 'POST' && path === '/api/command' && !mediaToken && command) {
      const stop = new AbortController();
      res.once('close', () => stop.abort());
      const authorized = () => !stop.signal.aborted && authorization.active(verified.admin);
      try {
        const raw = await readBody(req, 224 * 1024);
        if (!authorized() || mobileDigest(raw) !== verified.digest)
          throw Error('hub_admin_authentication_required');
        const input = JSON.parse(raw);
        if (input?.target !== undefined && input.target !== computer) {
          authorization.json(req, res, 400, { error: 'target_mismatch' });
          return true;
        }
        const access = { device: { id: verified.admin.id }, client: 'hub-owner:' + hubDigest(verified.admin.public),
          scope: 'ra:read ra:control' };
        const result = await command(access, { ...input, target: computer }, { authorized, signal: stop.signal });
        if (!res.destroyed) authorization.json(req, res, 200, toolPayload(result));
      } catch (error) {
        if (!res.destroyed) authorization.json(req, res, 400, { error: error instanceof SyntaxError ? 'invalid_command' : error.message });
      }
      return true;
    }
    if (!mobilePath(req.method, path, Boolean(mediaToken))) {
      authorization.json(req, res, 403, { error: 'hub_proxy_path_forbidden' });
      return true;
    }
    const stop = new AbortController();
    let row;
    res.once('close', () => { stop.abort(); row?.release(); });
    try {
      row = open(computer, verified.admin, () => res.destroy(), req.method === 'POST' ? 'control' : 'read');
      await row.call('http_open', { method: req.method, path, digest: verified.digest, headers: mobileRequestHeaders(req.headers) });
      if (req.method === 'POST') for await (const chunk of req) {
        for (let offset = 0; offset < chunk.length; offset += MOBILE_BLOCK) {
          const data = chunk.subarray(offset, offset + MOBILE_BLOCK).toString('base64');
          await row.call('http_write', { data });
        }
      }
      const { status, headers } = await row.call('http_end');
      if (!Number.isInteger(status) || status < 200 || status > 599) throw unconfirmed();
      res.writeHead(status, { ...mobileResponseHeaders(headers), ...authorization.cors(req),
        'content-security-policy': "sandbox; default-src 'none'", 'x-content-type-options': 'nosniff' });
      for (;;) {
        const part = await row.call('http_read');
        if (part.done) break;
        if (typeof part.data !== 'string' || part.data.length > Math.ceil(MOBILE_BLOCK / 3) * 4) throw unconfirmed();
        if (!res.write(Buffer.from(part.data, 'base64'))) await once(res, 'drain', { signal: stop.signal });
      }
      res.end();
    } catch (error) {
      if (res.headersSent || res.destroyed) res.destroy();
      else authorization.json(req, res, error.status || 502, { error: error.status ? error.message : 'hub_proxy_unconfirmed' });
    } finally { row?.release(); }
    return true;
  }
  const upgrade = (req, socket, head) => {
    if (req.url === '/api/hub-window/events') {
      if (req.headers.host !== new URL(issuer).host || !authorization.origin(req) || eventWss.clients.size >= 32) {
        socket.destroy();
        return true;
      }
      eventWss.handleUpgrade(req, socket, head, ws => eventWss.emit('connection', ws, req));
      return true;
    }
    const route = computerRoute.exec(req.url);
    if (route?.[2] !== '/ws') return false;
    if (req.headers.host !== new URL(issuer).host || !authorization.origin(req) || wss.clients.size >= 128) {
      socket.destroy();
      return true;
    }
    const computer = route[1];
    wss.handleUpgrade(req, socket, head, ws => {
      let row, submitted = 0, queue = Promise.resolve();
      const timer = setTimeout(() => ws.close(4401, 'hub_admin_authentication_required'), 5000);
      ws.on('error', () => {});
      ws.once('close', () => { clearTimeout(timer); row?.release(); });
      ws.on('message', (raw, binary) => {
        if (binary || raw.length > MOBILE_SOCKET_SIZE || submitted >= MOBILE_CHANNELS) return ws.close(4408, 'hub_proxy_busy');
        submitted++;
        queue = queue.then(async () => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (!row) {
            const message = JSON.parse(raw.toString());
            const resume = message.resume ?? null;
            if (message.t !== 'auth' || !(resume === null || validOperationId(resume)))
              return ws.close(4401, 'hub_admin_authentication_required');
            const selectiveOperations = message.selectiveOperations === true;
            const proof = authorization.proof(req, message.hub_proof, message.token,
              'WS ' + req.url + '\n' + JSON.stringify([resume, selectiveOperations]));
            if (!proof) return ws.close(4401, 'hub_admin_authentication_required');
            clearTimeout(timer);
            row = open(computer, proof.admin, () => ws.close(4403, 'hub_proxy_authorization_revoked'));
            row.socket = ws;
            await row.call('socket_open', { resume, selectiveOperations });
          } else await row.call('socket_send', { data: raw.toString() });
        }).catch(error => {
          const reason = error.status ? error.message : 'hub_proxy_unconfirmed';
          ws.close(error.status === 403 ? 4403 : error.status === 429 ? 4408 : 4410, reason);
        }).finally(() => submitted--);
      });
    });
    return true;
  };
  return {
    handle, upgrade,
    changed: publishStatus,
    receive(peer, frame) {
      const row = channels.get(frame.channel);
      if (!row?.socket || row.peer !== peer) return;
      if (!authorization.active(row.admin) || authorizeNode(store.cli, store.computer(row.computer), row.required) || connection(row.computer) !== peer) {
        row.close();
        row.release();
      } else if (frame.event === 'message' && mobileSocketData(frame.data)
          && row.socket.readyState === WebSocket.OPEN && row.socket.bufferedAmount < 2 * MOBILE_SOCKET_SIZE) {
        row.socket.send(frame.data);
      } else if (frame.event === 'close') {
        const code = frame.code === 1000 || Number.isInteger(frame.code) && frame.code >= 3000 && frame.code <= 4999 ? frame.code : 1011;
        row.socket.close(code);
        row.release();
      } else row.socket.close(4408, 'hub_proxy_busy');
    },
    sweep() {
      purgeMedia();
      for (const client of eventClients) if (!authorization.active(client.admin))
        client.ws.close(4403, 'hub_admin_authorization_revoked');
      for (const row of [...channels.values()]) if (!authorization.active(row.admin) || authorizeNode(store.cli, store.computer(row.computer), row.required) || connection(row.computer) !== row.peer) {
        row.close();
        row.release();
      }
    },
    close() {
      for (const row of [...channels.values()]) { row.close(); row.release(); }
      for (const socket of wss.clients) socket.terminate();
      for (const socket of eventWss.clients) socket.terminate();
      wss.close();
      eventWss.close();
      eventClients.clear();
    },
  };
}
