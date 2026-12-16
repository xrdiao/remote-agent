import { resourceDirectory } from './node-directory.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { subscribeTaskEvents, taskEventId } from '../core/driver.mjs';
import { workspaceAllowsSession, workspaceRoot } from '../integrations/ra-mcp/workspace.mjs';
import { DATA_DIR, addDevice, computerId, computerName, findDevice as findPairedDevice, listDevices,
  needsTotp, removeDevice, updateDevice } from '../../lib/auth.mjs';
import { dispatchHubFrame, hubAdapterCapabilities } from '../integrations/ra-mcp/hub-adapter.mjs';
import { HUB_FRAME_LIFETIME, HUB_PENDING_LIMIT, HUB_REQUEST_TIMEOUT, HUB_VERSION, MAX_HUB_FRAME,
  allowsPeerTool, decodeHubTransferBlock, encodeHubTransferBlock, hubDigest, hubKeyPair, hubObject, hubPacket, hubUnknown, parseHubUrl, signHubFrame,
  validComputerId, validHubSecret, validOperationId, validPeerInvocation, validPeerScope, validTransferRead, verifyHubFrame } from './protocol.mjs';
import { hubPrivateDirectory } from './storage.mjs';
import { hubPkceChallenge } from './enrollment.mjs';
import { createMobileRelay } from './mobile-relay.mjs';
import { observeMcpServerBuild } from '../integrations/ra-mcp/protocol.mjs';
import { agentTransferSupported } from '../http/transfer/agent-path.mjs';

export const localHubBindingPath = dir => path.join(dir, 'hub-adapter', 'binding.json');
export const hubIdentityCapabilities = ({ mobile, platform = process.platform, tools = hubAdapterCapabilities, feedbackMaintainer }) => ({
  ...tools, peer_invocation: true,
  ...(feedbackMaintainer && { feedback_maintainer: true }),
  ...(mobile && { mobile_proxy: 'enabled' }),
  file_transfer: true, ...(agentTransferSupported(platform) && { agent_transfer: true, agent_transfer_binary: true }),
});
const paired = id => listDevices().find(device => device.id === id && !needsTotp(device));
const allowedScopes = new Set(['ra:read', 'ra:control', 'ra:read ra:control', 'ra:control ra:read']);

function readPrivateJson(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  hubPrivateDirectory(path.dirname(file));
  if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
    throw Error('hub_private_binding_required');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function createPairedHubAdapter({ dir = DATA_DIR, id = computerId, name = computerName, findDevice = paired,
  defaultUrl = '', tls, onPaired, mobileUrl, dispatch = dispatchHubFrame, tools = hubAdapterCapabilities, getReceiptTickets, taskPort, feedbackMaintainer = false } = {}) {
  const bindingPath = localHubBindingPath(dir);
  const delegatePath = path.join(path.dirname(bindingPath), 'mobile-delegates.json');
  let binding = readPrivateJson(bindingPath), delegates;
  if (binding) parseHubUrl(binding.url);
  let socket, reconnect, transferReader, peerInvoker, status = 'disabled', devices = [], peerTargets = new Map(), attempt = 0;
  let inbound = 'off', canControlPeers = false, peerTargetSelectors = ['*'];
  let disposed = false, authorityRequest, policyEpoch;
  const leases=new Map();
  const clearAuthority=()=>{leases.clear();authorityRequest=undefined;policyEpoch=undefined;};
  const currentAuthority=(token,required='control')=>{
    const lease=leases.get(token);
    return Boolean(binding&&findDevice(binding.deviceId)&&status==='online'&&socket?.readyState===WebSocket.OPEN&&lease&&lease.epoch===policyEpoch
      && lease.until>performance.now()&&(required==='read'||lease.control));
  };
  const rememberAuthority=(token,epoch,scope)=>{
    if(typeof token!=='string'||token.length>8192||!Number.isSafeInteger(epoch)||!validPeerScope(scope))return false;
    if(policyEpoch!==undefined&&epoch!==policyEpoch)return false;
    policyEpoch=epoch;
    if(leases.size>=512&&!leases.has(token))leases.delete(leases.keys().next().value);
    leases.set(token,{epoch,until:performance.now()+30000,control:scope==='ra:read ra:control'});
    return true;
  };
  const authorizeGrant=(token,{fresh=false,required='control',onUnavailable}={})=>{
    if (!fresh) return currentAuthority(token,required);
    return Promise.resolve(authorityRequest?.(token,required)).then(result => {
      if (!result?.allowed && !['hub_rejected_or_scope_changed','binding_unavailable'].includes(result?.reason))
        onUnavailable?.(result?.reason || 'hub_disconnected');
      return result?.allowed === true;
    });
  };
  const persist = (value, file = bindingPath) => {
    hubPrivateDirectory(path.dirname(file));
    const temporary = file + '.' + randomUUID();
    try {
      fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
  };
  const loadDelegates = () => delegates ??= readPrivateJson(delegatePath) || {};
  const delegateKey = (current, admin) => hubDigest(JSON.stringify([current.publicKey, current.hubKey, admin.id]));
  function mobileDelegate(current, admin) {
    const owner = findDevice(current.deviceId);
    if (!owner) throw Error('hub_target_control_disabled');
    const key = delegateKey(current, admin), saved = loadDelegates()[key];
    if (saved) {
      const existing = findPairedDevice(saved.token);
      if (!existing || existing.id !== saved.deviceId || existing.publicKey !== admin.public) throw Error('hub_local_device_revoked');
      if (needsTotp(existing)) updateDevice(existing.id, { verifiedAt: owner.verifiedAt });
      return saved.token;
    }
    const { device, token } = addDevice('Hub 管理 · ' + admin.label, { publicKey: admin.public });
    const row = { token, deviceId: device.id, adminId: admin.id, bindingKey: current.publicKey };
    try { persist({ ...delegates, [key]: row }, delegatePath); }
    catch (error) { removeDevice(device.id); throw error; }
    delegates[key] = row;
    return token;
  }
  function pruneDelegates(current, active, mobile) {
    const rows = loadDelegates();
    const removed = Object.entries(rows).filter(([, row]) => row.bindingKey === current.publicKey && !active.includes(row.adminId));
    if (!removed.length) return;
    const next = { ...rows };
    for (const [key, row] of removed) {
      if (findPairedDevice(row.token)?.id === row.deviceId) removeDevice(row.deviceId);
      mobile?.closeAdmin(row.adminId);
      delete next[key];
    }
    persist(next, delegatePath);
    delegates = next;
  }
  const stop = () => {
    clearTimeout(reconnect);
    const current = socket;
    socket = undefined;
    transferReader = undefined;
    peerInvoker = undefined;
    clearAuthority();
    current?.terminate();
    devices = [];
    peerTargets.clear();
    inbound = 'off'; canControlPeers = false; peerTargetSelectors = ['*'];
  };
  const connect = () => {
    if (!binding || disposed) return;
    if (!findDevice(binding.deviceId)) { status = 'local_authorization_revoked'; return; }
    const current = binding;
    status = status === 'approval_pending' ? status : 'connecting';
    const ws = socket = new WebSocket(current.url, { ca: tls?.ca, followRedirects: false, handshakeTimeout: 6000, maxPayload: MAX_HUB_FRAME });
    const abort = new AbortController();
    const send = frame => {
      if (socket === ws && ws.readyState === WebSocket.OPEN)
        ws.send(Buffer.isBuffer(frame) ? frame : JSON.stringify(frame), () => {});
    };
    let nonce, registered = false, collecting = false, lastSnapshot, lastSnapshotAt = 0;
    let eventCursor=0,eventReading=false,eventBatch,eventSent=0;
    const eventNames=new Set(['task.completed','task.failed','task.cancelled','task.question_required','task.approval_required','task.blocked']);
    const projectEvent=event=>({event_id:taskEventId(event),task_id:event.taskId,name:event.name,state:event.state,
      ...(event.hub_event_owner && { project_path: event.project, app: event.app, at: event.at }),
      ...(event.hub_event_owner && typeof event.channel_result === 'string' && { channel_result: event.channel_result }),
      ...(event.name === 'feedback.resolved' && { summary: event.summary }),
      ...(typeof event.previous_state==='string'&&{previous_state:event.previous_state}),
      ...(typeof event.runId==='string'&&{run_id:event.runId}),
      ...(typeof event.attemptId==='string'&&{attempt_id:event.attemptId}),
      ...(typeof event.hub_event_owner==='string'&&{hub_event_owner:event.hub_event_owner})});
    const sendBatch=()=>{
      eventSent=performance.now();
      send({type:'event_batch',payload:eventBatch,proof:signHubFrame('event_batch',nonce,eventBatch,current.privateKey)});
    };
    async function drainEvents(){
      if(!registered||socket!==ws||!taskPort?.hubEvents||!findDevice(current.deviceId)||eventReading)return;
      if(eventBatch){if(performance.now()-eventSent>3000)sendBatch();return;}
      eventReading=true;
      try{
        const page=await taskPort.hubEvents(eventCursor);
        if(socket!==ws||!registered||!Number.isSafeInteger(page?.cursor)||page.cursor<=eventCursor)return;
        eventBatch={from:eventCursor,cursor:page.cursor,events:page.events
          .filter(event => event.taskId && workspaceAllowsSession({ workspace: event.project })
            && (event.source !== 'feedback' || event.hub_event_owner))
          .map(projectEvent)};
        sendBatch();
      }finally{eventReading=false;}
    }
    const flushEvents=()=>void drainEvents().catch(()=>{});
    const eventTimer=setInterval(flushEvents,1000);
    eventTimer.unref();
    async function snapshot() {
      if (!registered || collecting || abort.signal.aborted) return;
      const device = findDevice(current.deviceId);
      if (!device) return;
      collecting = true;
      const read = async (action, params) => {
        const result = await dispatch({ type: 'call', tool: 'ra_read', arguments: { action, params } }, {
          access: { device, scope: 'ra:read ra:control', client: 'hub-node-snapshot' },
          authorized: () => socket === ws && !abort.signal.aborted && Boolean(findDevice(current.deviceId)),
          signal: abort.signal, taskPort,
        });
        return toolPayload(result?.result);
      };
      try {
        const [resources, page] = await Promise.all([read('get_host_resources', {}),
          tools.ra_read.includes('list_tasks') ? read('list_tasks', { limit: 50 }) : null]);
        if (!resources || abort.signal.aborted) return;
        const tasks = (page?.tasks ?? []).map(({ task_id, state }) => ({ task_id, state }));
        const payload = { ...resourceDirectory(resources), tasks, active_tasks: page?.active ?? resources.sessions?.active ?? 0,
          waiting_approvals: page?.counts?.WAITING ?? resources.sessions?.waiting ?? 0 };
        const encoded = JSON.stringify(payload);
        if (encoded !== lastSnapshot || Date.now() - lastSnapshotAt >= 60000) {
          lastSnapshot = encoded;
          lastSnapshotAt = Date.now();
          send({ type: 'node_snapshot', payload, proof: signHubFrame('node_snapshot', nonce, payload, current.privateKey) });
        }
      } finally { collecting = false; }
    }
    const publishSnapshot = () => { void snapshot().catch(() => {}); };
    let submitted = 0;
    let lastHeard = performance.now();
    const seen = new Map(), transferPending = new Map(), peerPending = new Map(), mobileSeen = new Map(), authorityPending=new Map();
    const mobile = mobileUrl && createMobileRelay({ localUrl: mobileUrl,
      authorize: admin => Boolean(socket === ws && registered && findDevice(current.deviceId)
        && validHubSecret(admin?.id) && typeof admin.public === 'string' && typeof admin.label === 'string'),
      delegate: admin => mobileDelegate(current, admin), emit: event => send({ type: 'pwa_event', ...event }),
    });
    const detachEvents = subscribeTaskEvents({
      wants: () => false,
      observes: () => false,
      publish(event) {
        if (!registered || socket !== ws || !event.taskId || !workspaceAllowsSession({ workspace: event.project })) return;
        if(taskPort?.hubEvents)flushEvents();
        else if (eventNames.has(event.name)) {
          const payload = projectEvent(event);
          send({ type: 'task_event', payload, proof: signHubFrame('task_event', nonce, payload, current.privateKey) });
        }
        publishSnapshot();
      },
    });
    const initial = setTimeout(() => ws.terminate(), 10000);
    const heartbeat = setInterval(() => {
      if (performance.now() - lastHeard > 30000) ws.terminate();
      else {
        publishSnapshot();
        for(const [token,lease] of leases) if(lease.until<=performance.now())leases.delete(token);
      }
    }, 10000);
    heartbeat.unref();
    ws.on('error', () => {});
    ws.on('ping', () => {
      lastHeard = performance.now();
      if (!findDevice(current.deviceId)) {
        status = 'local_authorization_revoked';
        ws.terminate();
      }
    });
    ws.on('close', reason => {
      abort.abort();
      detachEvents();
      mobile?.close();
      for (const settle of transferPending.values()) settle({ disconnected: true });
      for (const settle of peerPending.values()) settle();
      for (const settle of authorityPending.values()) settle();
      clearTimeout(initial);
      clearInterval(heartbeat);clearInterval(eventTimer);
      if (socket !== ws) return;
      socket = undefined;
      clearAuthority();
      transferReader = undefined;
      peerInvoker = undefined;
      devices = [];
      peerTargets.clear();
      if (reason === 4409) {
        status = 'connection_replaced';
        return;
      }
      if ([4400, 4403, 4406].includes(reason) || status === 'hub_identity_changed' || status === 'local_authorization_revoked') {
        status = ['hub_identity_changed', 'local_authorization_revoked'].includes(status)
          ? status : reason === 4406 ? 'unsupported_protocol_version' : 'device_not_paired';
        return;
      }
      status = reason === 4401 ? 'approval_pending' : 'offline';
      reconnect = setTimeout(connect, reason === 4401 ? 3000 : Math.min(30000, 1000 * 2 ** Math.min(attempt++, 5)));
      reconnect.unref();
    });
    ws.on('message', async (raw, binary) => {
      if (socket !== ws) return;
      lastHeard = performance.now();
      if (binary) {
        const block = registered && decodeHubTransferBlock(raw);
        const settle = block && transferPending.get(block.request_id);
        if (settle && settle.lengthBytes === block.data.bytes.length) settle(block);
        return;
      }
      let frame, payload;
      try {
        frame = JSON.parse(raw.toString());
        payload = frame.payload;
        if (frame.type === 'challenge' && nonce === undefined) {
          if (frame.protocol_version !== HUB_VERSION || typeof frame.nonce !== 'string') return ws.close(4406);
          nonce = frame.nonce;
          const capabilities = hubIdentityCapabilities({ mobile: Boolean(mobile), tools, feedbackMaintainer });
          const build = await observeMcpServerBuild();
          if (socket !== ws || abort.signal.aborted) return;
          const identity = {
            computer_id: id(), label: name(), public_key: current.publicKey, capabilities, server_build: build,
            manifest: { platform: process.platform, root: workspaceRoot(), relay_version: build?.package_version ?? 'unknown' },
            ...(current.enrollment && { enrollment: {
              challenge: hubPkceChallenge(current.enrollment.verifier),
              ...(current.enrollment.id && { request_id: current.enrollment.id }),
              ...(current.enrollment.code && { code: current.enrollment.code, code_verifier: current.enrollment.verifier }),
            } }),
          };
          return send({ type: 'identify', protocol_version: HUB_VERSION, payload: identity,
            proof: signHubFrame('identify', nonce, identity, current.privateKey) });
        }
        if (!nonce) return ws.terminate();
        if (frame.type === 'authorization_pending' && !registered && current.enrollment) {
          const pub = current.hubKey || payload?.hub_key;
          if (!validHubSecret(payload?.id) || payload.hub_key !== pub || !verifyHubFrame('authorization_pending', nonce, payload, frame.proof, pub))
            return ws.terminate();
          current.hubKey = pub;
          current.enrollment.id = payload.id;
          if (payload.state === 'approved' && typeof payload.code === 'string') current.enrollment.code = payload.code;
          persist(current);
          status = 'approval_pending';
          return;
        }
        if (frame.type === 'registered' && !registered) {
          const pub = current.hubKey || payload.hub_key;
          if (payload.computer_id !== id() || payload.hub_key !== pub
              || !verifyHubFrame('registered', nonce, payload, frame.proof, pub)) {
            status = 'hub_identity_changed';
            return ws.terminate();
          }
          if (!current.hubKey) {
            const saved = { ...current, hubKey: pub };
            persist(saved);
            binding = saved;
            current.hubKey = pub;
          }
          clearTimeout(initial);
          if (current.enrollment) { delete current.enrollment; persist(current); }
          registered = true;
          status = 'online';
          eventCursor=Number.isSafeInteger(payload.event_cursor)?payload.event_cursor:0;
          flushEvents();publishSnapshot();
          attempt = 0;
          transferReader = (computer_id, read, { authorization, delegation, signal } = {}) => new Promise((resolve, reject) => {
            const request_id = randomUUID();
            const timeout = setTimeout(() => transferPending.get(request_id)?.({
              error: read.agent ? 'transfer_source_unavailable' : '读取源电脑传输数据超时',
              ...(read.agent && { cause: 'hub_reply_timeout' }),
            }), read.agent === 'open' ? HUB_REQUEST_TIMEOUT + 1000 : 16000);
            const cancel = () => transferPending.get(request_id)?.({ error: 'transfer_cancelled' });
            const settle = ({ error, data, disconnected, cause }) => {
              clearTimeout(timeout);
              signal?.removeEventListener('abort', cancel);
              transferPending.delete(request_id);
              if (disconnected) reject(Object.assign(Error(read.agent ? 'transfer_source_unavailable' : 'Hub 已断开，请继续原传输'),
                read.agent && { transferCause: 'receiver_hub_disconnected' }));
              else if (error) reject(Object.assign(Error(error), read.agent && typeof cause === 'string' && { transferCause: cause }));
              else resolve(data);
            };
            if (read.agent === 'data' && Number.isInteger(read.offset)) settle.lengthBytes = read.length;
            transferPending.set(request_id, settle);
            signal?.addEventListener('abort', cancel, { once: true });
            if (signal?.aborted) return cancel();
            send({ type: 'transfer_read', request_id, computer_id, read, ...(authorization && { authorization }), ...(delegation && {delegation}) });
          });
          authorityRequest=(token,required)=>new Promise(resolve=>{
            const deny = reason => {
              console.warn('[ra-hub] fresh execution authorization', reason);
              resolve({ allowed: false, reason });
            };
            if (socket !== ws || !registered) return deny('connection_changed');
            if (!findDevice(current.deviceId) || typeof token !== 'string') return deny('binding_unavailable');
            if (authorityPending.size >= 64) return deny('verification_capacity');
            const request_id=randomUUID(),payload={request_id,authority:token,required};
            const timeout=setTimeout(()=>authorityPending.get(request_id)?.(),3000);
            authorityPending.set(request_id,value=>{
              clearTimeout(timeout);authorityPending.delete(request_id);
              if (!value?.allowed || socket !== ws || value.required !== required) {
                leases.delete(token);
                return deny(socket !== ws ? 'connection_changed' : !value ? 'verification_no_reply' : 'hub_rejected_or_scope_changed');
              }
              if (!rememberAuthority(token, value.policy_epoch, required === 'control' ? 'ra:read ra:control' : 'ra:read'))
                return deny('policy_epoch_changed');
              resolve({ allowed: true });
            });
            send({type:'authority_check',payload,proof:signHubFrame('authority_check',nonce,payload,current.privateKey)});
          });
          peerInvoker = (invocation, signal) => {
            if (signal?.aborted) return hubUnknown(invocation.params?.operation_id);
            if (peerPending.size >= HUB_PENDING_LIMIT) return hubPacket({ error: 'device_busy' });
            const request_id = randomUUID();
            const payload = { ...invocation, request_id, expires: Date.now() + HUB_FRAME_LIFETIME };
            const type = 'peer_invoke';
            const raw = JSON.stringify({ type, ...payload, proof: signHubFrame(type, nonce, payload, current.privateKey) });
            if (Buffer.byteLength(raw) > MAX_HUB_FRAME) return hubPacket({ error: 'hub_frame_too_large' });
            return new Promise(resolve => {
              const timeout = setTimeout(() => peerPending.get(request_id)?.(), HUB_REQUEST_TIMEOUT + 5000);
              const abort = () => peerPending.get(request_id)?.();
              peerPending.set(request_id, result => {
                clearTimeout(timeout);
                signal?.removeEventListener('abort', abort);
                peerPending.delete(request_id);
                resolve(result ?? (invocation.tool === 'ra_control' || invocation.action === 'operation_status'
                  ? hubUnknown(invocation.params?.operation_id, invocation) : hubPacket({ error: 'device_disconnected' })));
              });
              signal?.addEventListener('abort', abort, { once: true });
              if (socket !== ws || ws.readyState !== WebSocket.OPEN) return peerPending.get(request_id)();
              ws.send(raw, error => { if (error) peerPending.get(request_id)?.(); });
            });
          };
          return;
        }
        if (!registered) return ws.terminate();
        if(frame.type==='event_ack'){
          if(verifyHubFrame('event_ack',nonce,payload,frame.proof,current.hubKey)&&eventBatch
            && payload.from===eventBatch.from&&Number.isSafeInteger(payload.cursor)&&payload.cursor>=0){
            eventCursor=payload.cursor;eventBatch=undefined;flushEvents();
          }
          return;
        }
        if (frame.type === 'directory') {
          if (verifyHubFrame('directory', nonce, payload, frame.proof, current.hubKey) && Array.isArray(payload.devices)) {
            if(policyEpoch!==payload.policy_epoch){leases.clear();policyEpoch=payload.policy_epoch;}
            inbound = payload.inbound;
            canControlPeers = payload.can_control_peers === true;
            peerTargetSelectors = Array.isArray(payload.peer_target_selectors) ? payload.peer_target_selectors : [];
            devices = payload.devices.filter(row => validComputerId(row?.computer_id) && typeof row.name === 'string'
              && typeof row.online === 'boolean').map(({ computer_id, name, online, file_transfer }) => ({ computer_id, name, online,
                ...(file_transfer === true ? { file_transfer } : {}) }));
            peerTargets = new Map((Array.isArray(payload.peer_targets) ? payload.peer_targets : [])
              .filter(row => validComputerId(row?.computer_id) && validPeerScope(row.scope))
              .map(row => [row.computer_id, row]));
            if (mobile && Array.isArray(payload.mobile_admins) && payload.mobile_admins.length <= 16
                && payload.mobile_admins.every(validHubSecret)) pruneDelegates(current, payload.mobile_admins, mobile);
          }
          return;
        }
        if (frame.type === 'authority_result') {
          if(verifyHubFrame('authority_result',nonce,payload,frame.proof,current.hubKey))
            authorityPending.get(payload.request_id)?.(payload);
          return;
        }
        if (frame.type === 'peer_result') {
          const { request_id, result } = frame;
          if (peerPending.has(request_id) && hubObject(result)
              && verifyHubFrame('peer_result', nonce, { request_id, result }, frame.proof, current.hubKey))
            peerPending.get(request_id)(result);
          return;
        }
        if (frame.type === 'pwa_proxy') {
          if (!mobile || payload?.computer_id !== id() || !validOperationId(payload.request_id)
              || !verifyHubFrame('pwa_proxy', nonce, payload, frame.proof, current.hubKey)) return;
          const now = Date.now(), { request_id } = payload;
          for (const [request, expires] of mobileSeen) if (expires <= now) mobileSeen.delete(request);
          if (!Number.isSafeInteger(payload.expires) || payload.expires <= now || payload.expires > now + 30000
              || mobileSeen.has(request_id)) return;
          const reply = data => send({ type: 'pwa_result', request_id, ...data });
          if (mobileSeen.size >= 4096 && payload.op !== 'close') return reply({ error: 'hub_proxy_busy' });
          mobileSeen.set(request_id, payload.expires);
          try { reply({ value: await mobile.invoke(payload) }); }
          catch (error) { reply({ error: /^hub_[a-z_]+$/.test(error.message) ? error.message : 'hub_proxy_unconfirmed' }); }
          return;
        }
        if (frame.type === 'transfer_result') {
          transferPending.get(frame.request_id)?.(frame);
          return;
        }
        if (frame.type === 'transfer_read') {
          if (!findDevice(current.deviceId) || payload?.computer_id !== id()
              || !validOperationId(payload.request_id) || !validComputerId(payload.destination) || payload.destination === id()
              || !Number.isSafeInteger(payload.expires) || payload.expires <= Date.now()
              || !validTransferRead(payload.read) || !verifyHubFrame('transfer_read', nonce, payload, frame.proof, current.hubKey)) return;
          const { ticket, offset, length } = payload.read;
          try {
            const { transferDownloadInfo, readTransferRange, readAgentTransferSource } = await import('../http/transfer.mjs');
            const binaryBlock = payload.binary === true && payload.read.agent === 'data' && Number.isInteger(offset);
            let data;
            if (payload.read.agent) {
              if (!/^[a-f0-9]{64}$/.test(payload.actorRef || '')) return;
              const authorized = () => socket === ws && Boolean(findDevice(current.deviceId));
              const deadline = AbortSignal.timeout(Math.max(1, payload.expires - Date.now()));
              data = await readAgentTransferSource(current.deviceId, payload.destination, payload.actorRef, payload.read,
                authorized, AbortSignal.any([abort.signal, deadline]), { binary: binaryBlock });
            } else if (offset === undefined) data = await transferDownloadInfo(ticket, payload.destination);
            else {
              const bytes = await readTransferRange(ticket, payload.destination, offset, length);
              data = { bytes: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') };
            }
            send(binaryBlock ? encodeHubTransferBlock(payload.request_id, data)
              : { type: 'result', request_id: payload.request_id, data });
          } catch (error) {
            const message = !payload.read.agent || /^[a-z][a-z0-9_]+$/.test(error.message) ? error.message
              : error.name === 'TimeoutError' ? 'transfer_source_unavailable' : 'transfer_source_changed';
            send({ type: 'result', request_id: payload.request_id, error: message,
              ...(payload.read.agent && error.name === 'TimeoutError' && { cause: 'source_read_timeout' }) });
          }
          return;
        }
        if (frame.type !== 'invoke' || !verifyHubFrame('invoke', nonce, payload, frame.proof, current.hubKey)
            || payload.computer_id !== id() || !validOperationId(payload.request_id)) return;
        const now = Date.now();
        for (const [request, expiry] of seen) if (expiry <= now) seen.delete(request);
        const rejected = error => send({ type: 'result', request_id: payload.request_id, error });
        if (!Number.isSafeInteger(payload.expires)) return rejected('invalid_invocation');
        if (payload.expires <= now) return rejected('invocation_expired');
        if (payload.expires > now + 2 * HUB_FRAME_LIFETIME) return rejected('invocation_clock_skew');
        if (seen.has(payload.request_id)) return rejected('duplicate_invocation');
        if (submitted >= HUB_PENDING_LIMIT || seen.size >= 1024) return rejected('device_busy');
        const actor = payload.actor;
        if (!validHubSecret(actor?.client) || !allowedScopes.has(actor.scope) || !rememberAuthority(actor.authority,actor.policy_epoch,actor.scope))
          return rejected('authentication_required');
        const device = findDevice(current.deviceId);
        if (!device) {
          status = 'local_authorization_revoked';
          return ws.terminate();
        }
        const scope = actor.scope;
        const nodeActor = actor.subject_kind === 'node';
        if (!['principal','node'].includes(actor.subject_kind) ||
            actor.event_owner !== (nodeActor ? 'peer:' + actor.client : actor.client)) return rejected('authentication_required');
        const client = 'hub-' + hubDigest(JSON.stringify(nodeActor
          ? [current.hubKey, 'peer', actor.client] : [current.hubKey, actor.client]));
        const operationOwner = nodeActor ? client : undefined;
        const authorized = () => socket === ws && !abort.signal.aborted && Boolean(findDevice(current.deviceId))
          && currentAuthority(actor.authority,scope.includes('ra:control')?'control':'read');
        seen.set(payload.request_id, payload.expires);
        submitted++;
        try {
          const pairedHub = {
            ...adapter,
            async refreshTransferAuthority() {
              const disconnected = () => Object.assign(Error('transfer_source_unavailable'),
                { transferCause: 'receiver_hub_disconnected' });
              if (socket !== ws || abort.signal.aborted) throw disconnected();
              if (!findDevice(current.deviceId) || currentAuthority(actor.authority)) return;
              const result = await authorityRequest?.(actor.authority, 'control');
              if (socket !== ws || abort.signal.aborted) throw disconnected();
              if (result?.allowed) return;
              if (['hub_rejected_or_scope_changed', 'binding_unavailable'].includes(result?.reason))
                throw Object.assign(Error('transfer_authorization_lost'), { transferCause: result.reason });
              throw Object.assign(Error('transfer_source_unavailable'),
                { transferCause: 'receiver_authority_unconfirmed' });
            },
            readAgentTransfer(requestDevice, source, read, options) {
              if (socket !== ws || abort.signal.aborted) throw Error('transfer_source_unavailable');
              return readAgentTransfer(requestDevice, source, read, { ...options, authorization: { payload, proof: frame.proof } });
            },
          };
          const authorizeBackground = () => binding?.publicKey === current.publicKey
            && binding.hubKey === current.hubKey && Boolean(findDevice(current.deviceId))
            && currentAuthority(actor.authority);
          const proof = payload.arguments?.params;
          const receiptTickets = proof?.receipt_ticket || proof?.cancel_ticket || proof?.write_ticket ? await getReceiptTickets?.() : undefined;
          send(await dispatch(payload, { receiptTickets, access: { scope, client, device, hub_grant:actor.authority, hub_event_owner:actor.event_owner, feedback_context: actor.feedback_context }, authorized,
            signal: abort.signal, operationOwner, pairedHub, authorizeBackground, taskPort, pairedAuthority: true }));
        } finally { submitted--; }
      } catch {
        if (!registered) ws.terminate();
        else if (validOperationId(payload?.request_id)) send({ type: 'result', request_id: payload.request_id, state: 'UNKNOWN' });
      }
    });
  };
  const canManage = device => !binding || binding.deviceId === device.id || !findDevice(binding.deviceId);
  const canInvoke = device => Boolean(binding && findDevice(binding.deviceId) && findDevice(device.id));
  const canTransfer = (device, target) => binding?.deviceId === device.id && Boolean(findDevice(device.id))
    && status === 'online' && devices.some(row => row.computer_id === target && row.online && row.file_transfer);
  const describe = device => !canManage(device) && !canInvoke(device) ? { state: 'managed_elsewhere', bound: Boolean(binding) } : {
    state: status, bound: Boolean(binding), inbound, can_control_peers: canControlPeers,
    peer_target_selectors: peerTargetSelectors,
    ...(canManage(device) && { url: binding?.url || defaultUrl }),
    devices: devices.map(row => {
      const grant = peerTargets.get(row.computer_id);
      return { ...row, ...(row.computer_id === id() && { local: true }), ...(grant && { peer_scope: grant.scope }),
        peer_access: !grant?.supported ? 'none' : allowsPeerTool(grant.scope, 'ra_control') && grant.control ? 'control' : 'read' };
    }),
    ...(binding?.enrollment?.id && canManage(device) && { authorization_request_id: binding.enrollment.id }),
    ...(binding && canManage(device) ? { binding_fingerprint: hubDigest(binding.publicKey).slice(0, 16) } : {}),
  };
  function readAgentTransfer(device, source, read, options) {
    if (!canInvoke(device)) throw Error('transfer_authorization_lost');
    if (status !== 'online' || !transferReader)
      throw Object.assign(Error('transfer_source_unavailable'), { transferCause: 'receiver_hub_disconnected' });
    return transferReader(source, read, options);
  }
  const adapter = {
    describe,
    authorizeGrant,
    canTransfer,
    readAgentTransfer,
    async invokePeer(device, invocation, { signal, onUnsent, scope } = {}) {
      if (!canInvoke(device)) return hubPacket({ error: 'hub_local_authorization_required' });
      if (!validPeerInvocation(invocation) || invocation.computer_id === id())
        return hubPacket({ error: 'invalid_peer_invocation' });
      if (status !== 'online' || !peerInvoker) {
        onUnsent?.();
        return hubPacket({ error: 'hub_offline' });
      }
      if (invocation.action === 'list_nodes' && invocation.tool === 'ra_read') {
        const result = await peerInvoker({ ...invocation, task_scope: scope === 'ra:read' ? scope : invocation.task_scope }, signal);
        return canInvoke(device) ? result : hubPacket({ error: 'hub_local_authorization_required' });
      }
      const grant = peerTargets.get(invocation.computer_id);
      if (!grant) return hubPacket({ error: 'peer_grant_required' });
      if (scope && !scope.split(' ').includes('ra:control') && (invocation.tool === 'ra_control' || invocation.action === 'describe' && invocation.params?.action && hubAdapterCapabilities.ra_control.includes(invocation.params.action))) return hubPacket({ error: 'scope_required' });
      if (!allowsPeerTool(grant.scope, invocation.tool)) return hubPacket({ error: 'scope_required' });
      const result = await peerInvoker(invocation, signal);
      const current = peerTargets.get(invocation.computer_id);
      return canInvoke(device) && current?.scope === grant.scope ? result : hubUnknown(invocation.params?.operation_id);
    },
    readTransfer(device, source, read) {
      if (!canTransfer(device, source) || !transferReader) throw Error('两台已配对的电脑须连接同一 Hub 并启用操控');
      return transferReader(source, read);
    },
    configure(device, input) {
      if (!canManage(device) || !findDevice(device.id)) throw Error('hub_local_authorization_required');
      if (input?.action === 'disconnect') {
        if (binding && mobileUrl) pruneDelegates(binding, []);
        fs.rmSync(bindingPath, { force: true });
        stop();
        binding = undefined;
        status = 'disabled';
      } else if (input?.action === 'authorize') {
        if (binding) throw Error('hub_disconnect_before_pairing');
        if (input.code !== undefined) throw Error('invalid_hub_action');
        const fresh = { ...hubKeyPair(), url: parseHubUrl(input.url || defaultUrl), deviceId: device.id,
          enrollment: { verifier: randomBytes(32).toString('base64url') } };
        persist(fresh);
        binding = fresh;
        attempt = 0;
        onPaired?.();
        connect();
      } else throw Error('invalid_hub_action');
      return describe(device);
    },
    close() { disposed = true; stop(); },
  };
  connect();
  return adapter;
}
