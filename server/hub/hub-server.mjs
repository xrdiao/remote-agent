import { createHubFeedbackEvents } from './feedback-events.mjs';
import { commandPath, commandHttp } from '../command.mjs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { createMcpAuthorization } from '../integrations/ra-mcp/authorization.mjs';
import { createRemoteMcpServer } from '../integrations/ra-mcp/server.mjs';
import { createHubRouter, hubToolDefinitions } from './router.mjs';
import { evaluateAccess } from './access.mjs';
import { nativeDirectory } from './native.mjs';
import { createMobileGateway } from './mobile-gateway.mjs';
import { hubPrivateDirectory } from './storage.mjs';
import { HUB_FRAME_LIFETIME, HUB_PENDING_LIMIT, HUB_REQUEST_TIMEOUT, HUB_VERSION, MAX_HUB_FRAME,
  decodeHubTransferBlock, encodeHubTransferBlock, hubDigest, hubPacket, hubSecret, hubUnknown, isDesktopAction, signHubFrame, validComputerId,
  validOperationId, validTransferRead, verifyHubFrame } from './protocol.mjs';

const buildView = value => value && typeof value.package_version === 'string'
  && value.package_version.length <= 80 && value.source === 'server_source_snapshot'
  && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)
  ? { package_version: value.package_version, source: value.source, sha256: value.sha256,
    ...(typeof value.release_commit === 'string' && /^[a-f0-9]{40,64}$/.test(value.release_commit)
      && { release_commit: value.release_commit }),
  } : undefined;
const validLabel = value => typeof value === 'string' && value.length >= 1 && value.length <= 80 && !/[\x00-\x1f\x7f]/.test(value);
const readyApps = (agents = []) => agents.filter(agent => agent.ready === true).map(agent => agent.app).sort();
const snapshotEvent = ({ agents, active_tasks, waiting_approvals } = {}) => ({
  ready_apps: readyApps(agents),
  active_tasks, waiting_approvals,
});
function discoveredCapabilities(capabilities) {
  const listed = tool => {
    const allowed = new Set(hubToolDefinitions.find(t => t.name === tool).inputSchema.properties.action.enum);
    const value = capabilities?.[tool];
    return Array.isArray(value) && value.length <= 128 ? [...new Set(value.filter(action => isDesktopAction(action) && allowed.has(action)))] : [];
  };
  return { ...(capabilities?.profile === 'lite' && { profile:'lite' }), ra_read: listed('ra_read'), ra_control: listed('ra_control'), receipt_lookup: true,
    ...(capabilities?.agent_transfer === true && { agent_transfer: true,
      ...(capabilities.agent_transfer_binary === true && { agent_transfer_binary: true }) }),
    canonical_write: capabilities?.canonical_write === true,
    ...(capabilities?.feedback_maintainer === true && { feedback_maintainer: true }),
    file_transfer: capabilities?.file_transfer === true,
    phone_routing: { key: ['computer_id', 'phone_id'], available: false } };
}
const json = (res, status, body, headers) => res.writeHead(status, {
  'content-type': 'application/json', 'cache-control': 'no-store', ...headers,
}).end(JSON.stringify(body));

export function createSelfHostedHub({ issuer, dataDir, store, tls,
  requestTimeout = HUB_REQUEST_TIMEOUT, heartbeatInterval = 10000, eventDelivery }) {
  const open = new Map();
  let auth, announcedPolicyEpoch = store.policyEpoch(), closing=false;
  const connection = id => {
    const peer = open.get(id);
    return peer?.ws.readyState === WebSocket.OPEN && peer.key === store.computer(id)?.public ? peer : undefined;
  };
  const changed = () => {
    const epoch = store.policyEpoch();
    const authorizationChanged = epoch !== announcedPolicyEpoch;
    announcedPolicyEpoch = epoch;
    for (const peer of open.values()) if (connection(peer.id) !== peer) peer.ws.terminate();
    mobile.sweep();
    mobile.changed();
    router.events.wake({ authorizationChanged });
    broadcast();
  };
  const router = createHubRouter(store, connection, changed, {
    mailboxChanged: () => mobile.changed(),
    oauthAllowed:(subject,required)=> {
      if (subject.client?.startsWith('hub-owner:')) {
        const owner = store.admin(subject.id);
        return Boolean(owner && subject.client === 'hub-owner:' + hubDigest(owner.public));
      }
      return required==='control' ? auth?.canDispatch({device:subject.id,client:subject.client})
        : auth?.canSubscribe({device:subject.id,client:subject.client});
    },
  });
  const touchPeer = async (peer, force = false) => {
    const now = performance.now();
    peer.lastSeenAt = Date.now();
    if (force || now - (peer.persistedSeenAt ?? -Infinity) >= 60000) {
      peer.persistedSeenAt = now;
      try { await store.updateManifest(peer.id, peer.manifest); }
      catch (error) { peer.persistedSeenAt = undefined; throw error; }
    }
  };
  const pairingAttempts = new Map();
  const allowPair = address => {
    const now = Date.now();
    for (const [key, row] of pairingAttempts) if (row.expires <= now) pairingAttempts.delete(key);
    const client = pairingAttempts.get(address) ?? { count: 0, expires: now + 60000 };
    const total = pairingAttempts.get('global') ?? { count: 0, expires: now + 60000 };
    if (client.count >= 8 || total.count >= 120) return false;
    client.count++;
    total.count++;
    pairingAttempts.set(address, client);
    pairingAttempts.set('global', total);
    return true;
  };
  const pairing = {
    subject: id => store.grant(id),
    begin: async (tx, req) => {
      if (!allowPair(req.socket.remoteAddress)) return null;
      const request = await store.enrollment.request('agent', tx.client, {
        label: (new URL(tx.redirect).host + ' · ' + tx.clientName).slice(0,100),
        origin: new URL(tx.redirect).origin, scope: tx.scope, challenge: tx.challenge, transaction: tx.id,
      });
      if (request.state === 'pending') changed();
      return request.state === 'pending' || request.state === 'approved' ? request : null;
    },
    status: (id, tx) => store.enrollment.status(id, 'agent', tx.client, {
      origin: new URL(tx.redirect).origin, challenge: tx.challenge, transaction: tx.id,
    }),
  };
  const oauthDir = path.join(dataDir, 'oauth');
  hubPrivateDirectory(oauthDir);
  auth = createMcpAuthorization(issuer, { storeDir: oauthDir, pairing });
  const feedbackEvents = createHubFeedbackEvents({ auth, store, router, dataDir, delivery: eventDelivery });
  const mcp = createRemoteMcpServer(issuer, {
    auth, events: feedbackEvents, definitions: hubToolDefinitions, dispatch: router.dispatch, diagnostics: false,
  });
  const command = mcp.command;
  const mobile = createMobileGateway({ issuer: new URL(issuer).origin, store, connection,
    deviceList: () => router.nodeViews(store.cli, true).map(({applications, ...node}) => ({
      ...node, ready_apps: readyApps(applications),
    })),
    changed, authorizeNode: router.nodeAccess, allowPair,
    events: router.events, command });
  const handle = async (req, res) => {
    try {
      const url = new URL(req.url, issuer);
      if (req.method === 'GET' && url.pathname === '/healthz')
        return json(res, 200, { ok: true, protocol_version: HUB_VERSION }, { 'access-control-allow-origin': '*' });
      if (url.pathname === commandPath && req.headers.host === new URL(issuer).host)
        return await commandHttp(req, res, { auth, dispatch: command, signedDevice: false });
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
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });
  const send = (ws, data) => ws.send(JSON.stringify(data));
  const broadcast = (onlyChanged = false) => {
    // Snapshot authorization once per synchronous broadcast. All write routes
    // still re-check live store state; the snapshot is never used for execution.
    const policyEpoch = store.policyEpoch();
    const nodes = new Map(store.computers().map(node => [node.id, node]));
    const connected = new Map([...open].filter(([id, peer]) =>
      peer.ws.readyState === WebSocket.OPEN && peer.key === nodes.get(id)?.public));
    const directory = [...nodes.values()].map(({ id, label }) => ({ computer_id: id, name: label,
      online: connected.has(id), file_transfer: connected.get(id)?.capabilities.file_transfer === true }));
    const key = store.key().private, admins = [...connected.values()].some(peer=>peer.mobile==='enabled') ? store.adminIds() : undefined;
    const nodeRows = [...nodes.values()], sources = [...connected.keys()];
    const grants = nativeDirectory(nodeRows, sources);
    for (const [row, id] of sources.entries()) {
      const peer = connected.get(id);
      const peer_targets = [];
      for (const [column, node] of nodeRows.entries()) {
        const grant = grants[row * nodeRows.length + column];
        if (!grant) continue;
        const computer_id = node.id, scope = grant === 2 ? 'ra:read ra:control' : 'ra:read';
        const target = connected.get(computer_id);
        peer_targets.push({ computer_id, scope, supported: target?.peerInvocation === true,
          control: Boolean(target?.peerInvocation && target.capabilities.ra_control.length) });
      }
      const visible = new Set(peer_targets.map(row => row.computer_id));
      const devices = directory.filter(node => node.computer_id === peer.id || visible.has(node.computer_id));
      const sourcePolicy = nodes.get(peer.id);
      const payload = { devices, peer_targets, policy_epoch:policyEpoch, inbound: sourcePolicy.inbound,
        can_control_peers: sourcePolicy.can_control_peers, peer_target_selectors: sourcePolicy.peer_targets,
        ...(peer.mobile === 'enabled' && { mobile_admins: admins }) };
      const snapshot = JSON.stringify(payload);
      if (onlyChanged && snapshot === peer.lastDirectory) continue;
      send(peer.ws, { type: 'directory', payload, proof: signHubFrame('directory', peer.nonce, payload, key) });
      peer.lastDirectory = snapshot;
      peer.policyEpoch = policyEpoch;
    }
  };
  wss.on('connection', (ws, req) => {
    const nonce = hubSecret();
    const expires = setTimeout(() => ws.terminate(), 8000);
    let peer, identifying = false;
    const close = (code, reason) => ws.close(code, reason);
    ws.on('error', () => {});
    const peerRequests = new Map();
    const peerConnection = new AbortController();
    let peerInvocations = 0;
    ws.once('close', () => {
      peerConnection.abort();
      clearTimeout(expires);
      if (!peer) return;
      if (open.get(peer.id) === peer) {
        open.delete(peer.id);
        if (!closing) void router.events.push(peer.id, 'node_snapshot', { online: false }, undefined, hubDigest(peer.key)).catch(() => {});
      }
      for (const settle of peer.pending.values()) settle(null);
      for (const settle of peer.mobilePending.values()) settle(null);
      if(!closing){mobile.sweep();try{broadcast();}catch{}}
    });
    send(ws, { type: 'challenge', protocol_version: HUB_VERSION, nonce });
    ws.on('message', async (raw, binary) => {
      if(closing)return;
      if (binary) {
        if (!peer?.capabilities.agent_transfer_binary || connection(peer.id) !== peer)
          return close(4400, 'invalid_frame');
        const block = decodeHubTransferBlock(raw);
        if (!block) return close(4400, 'invalid_frame');
        const settle = peer.pending.get(block.request_id);
        if (settle?.transferLength === block.data.bytes.length) settle(block);
        return;
      }
      try {
        const frame = JSON.parse(raw.toString());
        if (peer) {
          if (connection(peer.id) !== peer) return ws.terminate();
          if(frame.type==='event_batch'){
            const {payload,proof}=frame;
            if(!verifyHubFrame('event_batch',nonce,payload,proof,peer.key)||!payload||
              !Number.isSafeInteger(payload.from)||payload.from<0||!Number.isSafeInteger(payload.cursor)||payload.cursor<=payload.from||
              !Array.isArray(payload.events)||payload.events.length>100)return;
            const rows=[];
            for(const item of payload.events){
              if(!item||typeof item.task_id!=='string'||!item.task_id||item.task_id.length>256||
                !/^evt_[a-f0-9]{64}$/.test(item.event_id)||typeof item.name!=='string'||item.name.length>80||
                (item.hub_event_owner!==undefined&&(typeof item.hub_event_owner!=='string'||item.hub_event_owner.length>100)))return;
              const scopedEvent = item.hub_event_owner && typeof item.project_path === 'string' && item.project_path.length <= 2048
                && typeof item.app === 'string' && item.app.length <= 40 && Number.isSafeInteger(item.at) && item.at > 0;
              const feedback = scopedEvent && ['feedback.received','feedback.resolved','feedback.batch_ready'].includes(item.name);
              const fusionMain = item.name === 'fusion.main_terminal';
              if (fusionMain && (!scopedEvent || !['completed', 'failed', 'cancelled'].includes(item.state)
                  || ![item.run_id, item.attempt_id].every(id => typeof id === 'string' && id.length > 0 && id.length <= 100))) continue;
              rows.push({source_id:item.event_id,type:['task.approval_required','task.question_required'].includes(item.name)?'approval_needed':'task_event',
                data:{task_id:item.task_id,name:item.name,state:item.state,
                  ...(scopedEvent && {project_path:item.project_path, app:item.app, at:item.at}),
                  ...(scopedEvent && typeof item.channel_result === 'string' &&
                    (fusionMain || ['task.completed','task.failed','task.cancelled','gate.requires_human'].includes(item.name))
                    && {channel_result:item.channel_result.slice(0, 3200)}),
                  ...(feedback && item.name === 'feedback.batch_ready' && {batch_id:item.task_id}),
                  ...(item.name === 'feedback.resolved' && typeof item.summary === 'string' && item.hub_event_owner
                    && { feedback_id: item.task_id, summary: item.summary.slice(0, 1200) }),
                  ...Object.fromEntries(['previous_state','run_id','attempt_id','hub_event_owner'].flatMap(key =>
                    typeof item[key] === 'string' && item[key].length <= 100 ? [[key,item[key]]] : [])) }});
            }
            const cursor=await router.events.ingest(peer.id,hubDigest(peer.key),payload.from,payload.cursor,rows);
            if (connection(peer.id) !== peer) return;
            const ack={from:payload.from,cursor};
            return send(ws,{type:'event_ack',payload:ack,proof:signHubFrame('event_ack',nonce,ack,store.key().private)});
          }
          if (frame.type === 'task_event') {
            const { payload, proof } = frame;
            if (!verifyHubFrame('task_event', nonce, payload, proof, peer.key) || !payload ||
                typeof payload.task_id !== 'string' || payload.task_id.length > 256 ||
                !/^evt_[a-f0-9]{64}$/.test(payload.event_id) || peer.eventIds.has(payload.event_id) ||
                typeof payload.name !== 'string' || payload.name.length > 80) return;
            if (peer.eventIds.size >= 4096) peer.eventIds.delete(peer.eventIds.values().next().value);
            peer.eventIds.add(payload.event_id);
            const type = /approval|question/.test(payload.name) ? 'approval_needed' : 'task_event';
            await router.events.push(peer.id,type,{task_id:payload.task_id,name:payload.name,state:payload.state,
              ...(typeof payload.hub_event_owner==='string'&&payload.hub_event_owner.length<=100&&{hub_event_owner:payload.hub_event_owner})},
              payload.event_id,hubDigest(peer.key));
            await router.indexTasks([payload.task_id], peer.id);
            return;
          }
          if (frame.type === 'node_snapshot') {
            const { payload, proof } = frame;
            if (!verifyHubFrame('node_snapshot', nonce, payload, proof, peer.key) || !payload ||
                !Array.isArray(payload.tasks) || payload.tasks.length > 100 ||
                !Array.isArray(payload.agents) || payload.agents.length > 32 ||
                !payload.agents.every(row => typeof row?.app === 'string')) return;
            const { tasks, hardware } = payload;
            // Only a caller-authorized live query can supply model evidence.
            const agents = payload.agents.map(({recent_inference, inference, ...agent}) => agent);
            const taskKeys=JSON.stringify(tasks.map(task=>task?.task_id));
            const now=performance.now();
            if(peer.indexedTaskKeys!==taskKeys || now-(peer.indexedTaskAt??-Infinity)>=60000){
              peer.indexedTaskKeys=taskKeys;peer.indexedTaskAt=now;
              await router.indexTasks(tasks.filter(task => typeof task?.state === 'string').map(task => task.task_id), peer.id);
            }
            const snapshot = { agents, hardware, active_tasks: payload.active_tasks, waiting_approvals: payload.waiting_approvals };
            const event = snapshotEvent(snapshot);
            const changedEvent = JSON.stringify(event) !== JSON.stringify(snapshotEvent(peer.snapshot));
            peer.snapshot = { ...snapshot, observed_at: Date.now() };
            await touchPeer(peer);
            if (changedEvent) await router.events.push(peer.id, 'node_snapshot', event, undefined, hubDigest(peer.key));
            return;
          }
          if (frame.type === 'pwa_event') return mobile.receive(peer, frame);
          if (frame.type === 'pwa_result') return peer.mobilePending.get(frame.request_id)?.(frame);
          if (frame.type === 'authority_check') {
            const {payload,proof}=frame;
            if(!validOperationId(payload?.request_id)||!verifyHubFrame('authority_check',nonce,payload,proof,peer.key))return;
            const required=payload.required==='read'?'read':'control';
            const allowed=!router.authority.execution(payload.authority,peer.id,required);
            const result={request_id:payload.request_id,allowed,policy_epoch:store.policyEpoch(),required};
            return send(ws,{type:'authority_result',payload:result,proof:signHubFrame('authority_result',nonce,result,store.key().private)});
          }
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
              ws.send(Buffer.byteLength(raw) <= MAX_HUB_FRAME ? raw : signed(invocation.tool === 'ra_control' || invocation.action === 'operation_status' ? hubUnknown(invocation.params?.operation_id, invocation) : hubPacket({ error: 'hub_frame_too_large' })));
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
              reply(await router.dispatchPeer(peer, invocation, connected, peerConnection.signal));
            } catch {
              reply(invocation.tool === 'ra_control' || invocation.action === 'operation_status' ? hubUnknown(invocation.params?.operation_id, invocation) : hubPacket({ error: 'hub_dispatch_unavailable' }));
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
            const agentDenial = () => {
              if (connection(peer.id) !== peer) return 'receiver_connection_changed';
              if (authorization) return actor?.authority ? router.authority.transfer(actor.authority, peer.id, computer_id)
                : 'authentication_required';
              if (frame.delegation)
                return router.authority.transfer(frame.delegation, peer.id, computer_id, { localReceive: true });
              // Only a locally authenticated pull uses the receiver's peer policy.
              if (!router.peerScope(peer.id, computer_id)) return 'receiver_peer_scope_required';
            };
            const deniedTransfer = cause => reply({ error: 'transfer_authorization_lost', cause });
            if (!read.agent) return reply({ error: 'transfer_authorization_lost' });
            if (read.agent) {
              if (authorization) {
                const { action, params } = invoke?.arguments ?? {};
                if (invoke?.computer_id !== peer.id || invoke.tool !== 'ra_control'
                    || typeof actor?.scope !== 'string' || !actor.scope.split(/\s+/).includes('ra:control')
                    || !verifyHubFrame('invoke', peer.nonce, invoke, authorization.proof, store.key().public))
                  return deniedTransfer('hub_transfer_request_invalid');
                const initial = (invoke.type === 'call' || invoke.type === 'canonical_write' && read.agent === 'probe')
                  && action === 'transfer_file' && params?.source_computer_id === computer_id
                  && (read.path === undefined || params.source_path === read.path);
                const resume = invoke.type === 'call' && action === 'manage_transfer' && params?.action === 'resume'
                  && validOperationId(params.transfer_id) && (await store.findOperation(peer.id,
                    actor.event_owner??(actor.kind === 'peer' ? 'peer:' + actor.client : actor.client), 'transfer_file', params.transfer_id))?.action === 'transfer_file';
                if (!initial && !resume) return deniedTransfer('hub_transfer_request_invalid');
              }
              const denied = agentDenial();
              if (denied) return deniedTransfer(denied);
              actorRef = actor ? hubDigest(JSON.stringify([peer.key,actor.event_owner??actor.client]))
                : frame.delegation ? hubDigest(JSON.stringify([peer.key,router.authority.decode(frame.delegation)?.subject.id])) : hubDigest(peer.key);
            }
            const unavailable = cause => reply(read.agent ? { error: 'transfer_source_unavailable', cause }
              : { error: '源电脑离线、未授权传输或正忙' });
            if (!source) return unavailable('source_offline');
            if (!source.capabilities.file_transfer || read.agent && !source.capabilities.agent_transfer)
              return unavailable('source_transfer_unsupported');
            if (peer.transferReads >= 8) return unavailable('receiver_transfer_busy');
            const binary = peer.capabilities.agent_transfer_binary && source.capabilities.agent_transfer_binary
              && read.agent === 'data' && Number.isInteger(read.offset);
            peer.transferReads++;
            try {
              const result = await source.request({ destination: peer.id, read, ...(actorRef && { actorRef }),
                ...(binary && { binary: true }) }, undefined, 'transfer_read');
              if (connection(computer_id) !== source) return unavailable('source_connection_changed');
              if (!result) return unavailable('source_reply_missing');
              const denied = read.agent && agentDenial();
              if (denied) return deniedTransfer(denied);
              const { data, error } = result;
              if (error === 'transfer_authorization_lost') return deniedTransfer('source_authorization_unconfirmed');
              if (error) return reply({ error, ...(result.cause === 'source_read_timeout' && { cause: result.cause }) });
              if (!binary) return reply({ data });
              if (!Buffer.isBuffer(data?.bytes)) return unavailable('source_invalid_binary_reply');
              return ws.send(encodeHubTransferBlock(request_id, data));
            } finally { peer.transferReads--; }
          }
          if (frame.type !== 'result' || !peer.pending.has(frame.request_id)) return;
          peer.pending.get(frame.request_id)(frame);
          return;
        }
        if (frame.type !== 'identify' || frame.protocol_version !== HUB_VERSION)
          return close(4406, 'unsupported_protocol_version');
        if (identifying) return;
        identifying = true;
        const identity = frame.payload;
        if (!validComputerId(identity?.computer_id) || !validLabel(identity.label)
            || !verifyHubFrame('identify', nonce, identity, frame.proof, identity.public_key))
          return close(4403, 'invalid_device_proof');
        const manifest = identity.manifest ?? {};
        const { platform, root, relay_version } = manifest;
        if (!['linux', 'win32', 'darwin'].includes(platform) || typeof root !== 'string' || root.length > 4096 ||
            typeof relay_version !== 'string' || relay_version.length > 80) return close(4400, 'invalid_manifest');
        const id = identity.computer_id;
        const enrolled = store.computer(id);
        if (enrolled) {
          if (enrolled.public !== identity.public_key) return close(4403, 'device_not_paired');
        } else {
          if (!allowPair(req.socket.remoteAddress)) return close(4401, 'pairing_rate_limited');
          const e = identity.enrollment;
          if (!e || typeof e !== 'object') return close(4403, 'device_not_paired');
          const applicant = { label: identity.label, key: identity.public_key, challenge: e.challenge,
            ...(e.request_id && { request_id: e.request_id }) };
          let decision;
          if (e.code !== undefined) {
            try { decision = await store.enrollment.redeem('node', id, { ...applicant, code: e.code, code_verifier: e.code_verifier }); }
            catch { return close(4403, 'invalid_grant'); }
            if (decision.device !== id || store.computer(id)?.public !== identity.public_key)
              return close(4403, 'device_not_paired');
            changed();
          } else {
            decision = await store.enrollment.request('node', id, applicant);
            if (decision.state === 'denied') return close(4403, 'enrollment_not_open');
            const response = { ...decision, hub_key: store.key().public };
            send(ws, { type: 'authorization_pending', payload: response,
              proof: signHubFrame('authorization_pending', nonce, response, store.key().private) });
            changed();
            return close(4401, 'approval_pending');
          }
        }
        const event_cursor = await router.events.offset(id,hubDigest(identity.public_key));
        if (closing || ws.readyState !== WebSocket.OPEN || store.computer(id)?.public !== identity.public_key) return ws.terminate();
        clearTimeout(expires);
        open.get(id)?.ws.close(4409, 'new_connection');
        const pending = new Map();
        const mobilePending = new Map();
        const capabilities = discoveredCapabilities(identity.capabilities);
        peer = {
          manifest: { platform, root, relay_version }, eventIds: new Set(),
          id, ws, pending, mobilePending, nonce, key: identity.public_key, capabilities, build: buildView(identity.server_build), transferReads: 0,
          peerInvocation: identity.capabilities?.peer_invocation === true,
          mobile: ['enabled', 'disabled'].includes(identity.capabilities?.mobile_proxy)
            ? identity.capabilities.mobile_proxy : 'unsupported',
          alive: true, latency: undefined, pingSentAt: undefined,
          busy: () => pending.size >= HUB_PENDING_LIMIT,
          // Observe an already dispatched generation through the existing
          // connection queue; this is not a second write or a result ledger.
          joinWrite(row, signal) {
            if (signal?.aborted || connection(id) !== peer || row?.id == null || row.generation == null) return;
            const flight = JSON.stringify([row.id, row.generation]);
            const entry = [...pending.values()].find(value => value.writeFlight === flight);
            if (!entry) return;
            if (!signal) return { response: entry.response, detail: entry.detail };
            const response = new Promise(resolve => {
              const finish = response => {
                signal.removeEventListener('abort', abort);
                resolve(response);
              };
              const abort = () => finish(null);
              signal.addEventListener('abort', abort, { once: true });
              entry.response.then(finish);
              if (signal.aborted) abort();
            });
            return { response, detail: entry.detail };
          },
          request(frame, actor, purpose = 'invoke', signal, writeRow) {
            const queue = purpose === 'pwa_proxy' ? mobilePending : pending;
            if (signal?.aborted || ws.readyState !== WebSocket.OPEN || connection(id) !== peer
                || (queue === pending ? peer.busy() : queue.size >= 32 && frame.op !== 'close')) return null;
            const request_id = randomUUID();
            if (frame.arguments?.action === 'get_task' && Number.isInteger(frame.arguments.params?.wait_ms)) {
              const { arguments: args } = frame;
              frame = { ...frame, arguments: { ...args, params: { ...args.params,
                wait_ms: Math.min(args.params.wait_ms, Math.max(0, requestTimeout - 500)) } } };
            }
            const agentOpen = purpose === 'transfer_read' && frame.read?.agent === 'open';
            const frameLifetime = agentOpen ? HUB_REQUEST_TIMEOUT : HUB_FRAME_LIFETIME;
            const policyEpoch = store.policyEpoch();
            if (actor && peer.policyEpoch !== policyEpoch) broadcast(true);
            const payload = { ...frame, request_id, computer_id: id,
              ...(actor && { actor: { ...actor, policy_epoch: policyEpoch } }), expires: Date.now() + frameLifetime };
            const wire = JSON.stringify({ type: purpose, payload, proof: signHubFrame(purpose, nonce, payload, store.key().private) });
            if (purpose === 'pwa_proxy' && Buffer.byteLength(wire) > MAX_HUB_FRAME) return null;
            let resolve;
            const response = new Promise(settle => { resolve = settle; });
            const timer = setTimeout(() => queue.get(request_id)?.(null), purpose === 'transfer_read' ? frameLifetime : requestTimeout);
            const abort = () => queue.get(request_id)?.(null);
            const settle = result => {
              clearTimeout(timer);
              signal?.removeEventListener('abort', abort);
              queue.delete(request_id);
              resolve(result);
            };
            if (writeRow?.id != null && writeRow.generation != null) {
              settle.writeFlight = JSON.stringify([writeRow.id, writeRow.generation]);
              settle.detail = frame.arguments?.params?.detail === true;
              settle.response = response;
            }
            if (purpose === 'transfer_read' && frame.binary) settle.transferLength = frame.read.length;
            queue.set(request_id, settle);
            signal?.addEventListener('abort', abort, { once: true });
            try { ws.send(wire); }
            catch { queue.get(request_id)?.(null); }
            return response;
          },
        };
        open.set(id, peer);
        peer.ws.on('pong', payload => {
          if (!Number.isFinite(peer.pingSentAt) || payload.toString() !== peer.pingId) return;
          peer.latency = Math.max(0, Math.round(performance.now() - peer.pingSentAt));
          peer.pingSentAt = undefined;
          peer.pingId = undefined;
          peer.alive = true;
          if (connection(peer.id) === peer) {
            void touchPeer(peer).catch(() => {});
            broadcast(true);
          }
        });
        const pingPeer = () => {
          if (peer.ws.readyState !== WebSocket.OPEN || Number.isFinite(peer.pingSentAt)) return;
          peer.alive = false;
          peer.pingSentAt = performance.now();
          peer.pingId = randomUUID();
          try {
            peer.ws.ping(peer.pingId, false, error => {
              if (error && connection(peer.id) === peer) peer.alive = false;
            });
          } catch { peer.alive = false; }
        };
        peer.ping = pingPeer;
        void touchPeer(peer, true).catch(() => {});
        void router.events.push(id, 'node_snapshot', { online: true }, undefined, hubDigest(peer.key)).catch(() => {});
        const key = store.key();
        const payload = { computer_id:id,hub_key:key.public,event_cursor };
        send(ws, { type: 'registered', payload, proof: signHubFrame('registered', nonce, payload, key.private) });
        pingPeer();
        broadcast();
      } catch (error) {
        if (['hub_storage_busy','hub_storage_error'].includes(error.message)) {
          if (!peer) close(1013, 'hub_storage_unavailable');
          return;
        }
        close(4400, 'invalid_frame');
      }
    });
  });
  const heartbeatTimeout = Math.max(heartbeatInterval * 3, 15000);
  const heartbeat = setInterval(() => {
    void store.pruneTaskIndex().catch(() => {});
    mobile.sweep();
    for (const peer of open.values()) {
      if (connection(peer.id) !== peer) peer.ws.terminate();
      else if (Number.isFinite(peer.pingSentAt) && performance.now() - peer.pingSentAt > heartbeatTimeout) peer.ws.terminate();
      else if (!Number.isFinite(peer.pingSentAt)) peer.ping?.();
    }
    if (open.size) {
      try { broadcast(true); } catch {}
    }
  }, heartbeatInterval);
  heartbeat.unref();
  return {
    server,
    async admin({ command, args = [] }) {
      const [kind, id, extra] = args;
      let result;
      switch (command) {
        case 'status': return { nodes: open.size, principals: store.principals().length, pending: await store.pending() };
        case 'nodes': return router.nodeViews(store.cli, true);
        case 'principals': return store.principals();
        case 'allow': return store.administer({ kind: 'local-cli' }, 'open-enrollment',
          { kind, preset: id ? JSON.parse(id) : {}, subject: extra ?? '' });
        case 'pending': return store.pending();
        case 'enrollment-windows': return store.enrollment.windows();
        case 'approve':
        case 'deny': await store.decide(kind, command === 'approve'); result = { ok: true }; break;
        case 'set-node': {
          const node = await store.setNode(kind, JSON.parse(id));
          result = { computer_id: node.id, alias: node.alias }; break;
        }
        case 'set-principal': result = await store.setPrincipal(kind, JSON.parse(id)); break;
        case 'channel-routes': return store.channelRoutes();
        case 'set-channel-route': return store.administer({ kind: 'local-cli' }, 'set-channel-route', JSON.parse(kind));
        case 'revoke': result = { revoked: await store.revoke(kind, id) }; break;
        case 'recover': result = { recovery: await store.recover(kind) }; break;
        default: throw Error('unknown_hub_command');
      }
      changed();
      return result;
    },
    async close() {
      if(closing)return;closing=true;
      clearInterval(heartbeat);
      feedbackEvents.close();
      await router.scheduler.close();
      mobile.close();
      for (const socket of wss.clients) socket.terminate();
      await Promise.all([new Promise(resolve=>wss.close(resolve)),new Promise(resolve=>server.close(resolve))]);
    },
  };
}
