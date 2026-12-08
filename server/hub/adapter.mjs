import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { DATA_DIR, addDevice, computerId, computerName, findDevice as findPairedDevice, listDevices,
  needsTotp, removeDevice, updateDevice } from '../../lib/auth.mjs';
import { dispatchHubFrame, hubAdapterCapabilities } from '../integrations/ra-mcp/hub-adapter.mjs';
import { HUB_FRAME_LIFETIME, HUB_PENDING_LIMIT, HUB_REQUEST_TIMEOUT, HUB_VERSION, MAX_HUB_FRAME,
  allowsPeerTool, deviceInvitePin, hubDigest, hubKeyPair, hubObject, hubPacket, hubUnknown, parseHubUrl, signHubFrame,
  validComputerId, validHubSecret, validOperationId, validPeerInvocation, validPeerScope, validTransferRead, verifyHubFrame } from './protocol.mjs';
import { hubPrivateDirectory } from './storage.mjs';
import { createMobileRelay } from './mobile-relay.mjs';
import { agentTransferSupported } from '../http/transfer/agent-path.mjs';

export const localHubBindingPath = dir => path.join(dir, 'hub-adapter', 'binding.json');
export const hubIdentityCapabilities = ({ control, mobile, platform = process.platform, tools = hubAdapterCapabilities }) => ({
  ...tools, peer_invocation: true,
  ...(mobile && { mobile_proxy: control ? 'enabled' : 'disabled' }),
  ...(control ? { file_transfer: true, ...(agentTransferSupported(platform) && { agent_transfer: true }) } : { ra_control: [] }),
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
  defaultUrl = '', tls, onPaired, mobileUrl, dispatch = dispatchHubFrame, tools, getReceiptTickets, taskPort } = {}) {
  const bindingPath = localHubBindingPath(dir);
  const delegatePath = path.join(path.dirname(bindingPath), 'mobile-delegates.json');
  let binding = readPrivateJson(bindingPath), delegates;
  if (binding) parseHubUrl(binding.url);
  let socket, reconnect, code, transferReader, peerInvoker, status = 'disabled', devices = [], peerTargets = new Map(), attempt = 0;
  let disposed = false;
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
    current?.terminate();
    devices = [];
    peerTargets.clear();
  };
  const connect = () => {
    if (!binding || disposed) return;
    if (!findDevice(binding.deviceId)) { status = 'local_authorization_revoked'; return; }
    const current = binding;
    status = status === 'approval_pending' ? status : 'connecting';
    const ws = socket = new WebSocket(current.url, { ca: tls?.ca, followRedirects: false, handshakeTimeout: 6000, maxPayload: MAX_HUB_FRAME });
    const abort = new AbortController();
    const send = frame => {
      if (socket === ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame), () => {});
    };
    let nonce, registered = false;
    let submitted = 0;
    let lastHeard = Date.now();
    const seen = new Map(), transferPending = new Map(), peerPending = new Map(), mobileSeen = new Map();
    const mobile = mobileUrl && createMobileRelay({ localUrl: mobileUrl,
      authorize: admin => Boolean(current.control && socket === ws && registered && findDevice(current.deviceId)
        && validHubSecret(admin?.id) && typeof admin.public === 'string' && typeof admin.label === 'string'),
      delegate: admin => mobileDelegate(current, admin), emit: event => send({ type: 'pwa_event', ...event }),
    });
    const initial = setTimeout(() => ws.terminate(), 10000);
    const heartbeat = setInterval(() => {
      if (Date.now() - lastHeard > 30000) ws.terminate();
    }, 10000);
    heartbeat.unref();
    ws.on('error', () => {});
    ws.on('ping', () => {
      lastHeard = Date.now();
      if (!findDevice(current.deviceId)) {
        status = 'local_authorization_revoked';
        ws.terminate();
      }
    });
    ws.on('close', reason => {
      abort.abort();
      mobile?.close();
      for (const settle of transferPending.values()) settle({ disconnected: true });
      for (const settle of peerPending.values()) settle();
      clearTimeout(initial);
      clearInterval(heartbeat);
      if (socket !== ws) return;
      socket = undefined;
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
        code = undefined;
        return;
      }
      status = reason === 4401 ? 'approval_pending' : 'offline';
      reconnect = setTimeout(connect, reason === 4401 ? 3000 : Math.min(30000, 1000 * 2 ** Math.min(attempt++, 5)));
      reconnect.unref();
    });
    ws.on('message', async (raw, binary) => {
      if (binary || socket !== ws) return;
      lastHeard = Date.now();
      let frame, payload;
      try {
        frame = JSON.parse(raw.toString());
        payload = frame.payload;
        if (frame.type === 'challenge' && nonce === undefined) {
          if (frame.protocol_version !== HUB_VERSION || typeof frame.nonce !== 'string') return ws.close(4406);
          nonce = frame.nonce;
          const capabilities = hubIdentityCapabilities({ control: current.control, mobile: Boolean(mobile), tools });
          const identity = {
            computer_id: id(), label: name(), public_key: current.publicKey, capabilities,
            ...(code && !current.hubKey ? { code } : {}),
          };
          return send({ type: 'identify', protocol_version: HUB_VERSION, payload: identity,
            proof: signHubFrame('identify', nonce, identity, current.privateKey) });
        }
        if (!nonce) return ws.terminate();
        if (frame.type === 'registered' && !registered) {
          const pub = current.hubKey || payload.hub_key;
          if (payload.computer_id !== id() || payload.hub_key !== pub
              || (!current.hubKey && (typeof pub !== 'string' || hubDigest(pub) !== current.hubPin))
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
          code = undefined;
          registered = true;
          status = 'online';
          attempt = 0;
          transferReader = (computer_id, read, { authorization, signal } = {}) => new Promise((resolve, reject) => {
            const request_id = randomUUID();
            const timeout = setTimeout(() => transferPending.get(request_id)?.({
              error: read.agent ? 'transfer_source_unavailable' : '读取源电脑传输数据超时',
            }), read.agent === 'open' ? HUB_REQUEST_TIMEOUT + 1000 : 16000);
            const cancel = () => transferPending.get(request_id)?.({ error: 'transfer_cancelled' });
            transferPending.set(request_id, ({ error, data, disconnected }) => {
              clearTimeout(timeout);
              signal?.removeEventListener('abort', cancel);
              transferPending.delete(request_id);
              if (disconnected) reject(Error(read.agent ? 'transfer_source_unavailable' : 'Hub 已断开，请继续原传输'));
              else if (error) reject(Error(error)); else resolve(data);
            });
            signal?.addEventListener('abort', cancel, { once: true });
            if (signal?.aborted) return cancel();
            send({ type: 'transfer_read', request_id, computer_id, read, ...(authorization && { authorization }) });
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
                resolve(result ?? hubUnknown(invocation.params?.operation_id));
              });
              signal?.addEventListener('abort', abort, { once: true });
              if (socket !== ws || ws.readyState !== WebSocket.OPEN) return peerPending.get(request_id)();
              ws.send(raw, error => { if (error) peerPending.get(request_id)?.(); });
            });
          };
          return;
        }
        if (!registered) return ws.terminate();
        if (frame.type === 'directory') {
          if (verifyHubFrame('directory', nonce, payload, frame.proof, current.hubKey) && Array.isArray(payload.devices)) {
            devices = payload.devices.filter(row => validComputerId(row?.computer_id) && typeof row.name === 'string'
              && typeof row.online === 'boolean').map(({ computer_id, name, online, file_transfer }) => ({ computer_id, name, online,
                ...(file_transfer === true ? { file_transfer } : {}) }));
            peerTargets = new Map((Array.isArray(payload.peer_targets) ? payload.peer_targets : [])
              .filter(row => validComputerId(row?.computer_id) && validPeerScope(row.scope))
              .map(row => [row.computer_id, row]));
            if (mobile && current.control && Array.isArray(payload.mobile_admins) && payload.mobile_admins.length <= 16
                && payload.mobile_admins.every(validHubSecret)) pruneDelegates(current, payload.mobile_admins, mobile);
          }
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
          if (!current.control || !findDevice(current.deviceId) || payload?.computer_id !== id()
              || !validOperationId(payload.request_id) || !validComputerId(payload.destination) || payload.destination === id()
              || !Number.isSafeInteger(payload.expires) || payload.expires <= Date.now()
              || !validTransferRead(payload.read) || !verifyHubFrame('transfer_read', nonce, payload, frame.proof, current.hubKey)) return;
          const { ticket, offset, length } = payload.read;
          try {
            const { transferDownloadInfo, readTransferRange, readAgentTransferSource } = await import('../http/transfer.mjs');
            let data;
            if (payload.read.agent) {
              if (!/^[a-f0-9]{64}$/.test(payload.actorRef || '')) return;
              const authorized = () => socket === ws && binding?.control === true && Boolean(findDevice(current.deviceId));
              const deadline = AbortSignal.timeout(Math.max(1, payload.expires - Date.now()));
              data = await readAgentTransferSource(current.deviceId, payload.destination, payload.actorRef, payload.read,
                authorized, AbortSignal.any([abort.signal, deadline]));
            } else if (offset === undefined) data = await transferDownloadInfo(ticket, payload.destination);
            else {
              const bytes = await readTransferRange(ticket, payload.destination, offset, length);
              data = { bytes: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') };
            }
            send({ type: 'result', request_id: payload.request_id, data });
          } catch (error) {
            const message = !payload.read.agent || /^[a-z][a-z0-9_]+$/.test(error.message) ? error.message
              : error.name === 'TimeoutError' ? 'transfer_source_unavailable' : 'transfer_source_changed';
            send({ type: 'result', request_id: payload.request_id, error: message });
          }
          return;
        }
        if (frame.type !== 'invoke' || !verifyHubFrame('invoke', nonce, payload, frame.proof, current.hubKey)
            || payload.computer_id !== id() || !validOperationId(payload.request_id)) return;
        const now = Date.now();
        for (const [request, expiry] of seen) if (expiry <= now) seen.delete(request);
        const rejected = error => send({ type: 'result', request_id: payload.request_id, error });
        if (!Number.isSafeInteger(payload.expires) || payload.expires <= now || payload.expires > now + 30000
            || seen.has(payload.request_id)) return rejected('invalid_invocation');
        if (submitted >= HUB_PENDING_LIMIT || seen.size >= 1024) return rejected('device_busy');
        const actor = payload.actor;
        if (!validHubSecret(actor?.client) || !allowedScopes.has(actor.scope))
          return rejected('authentication_required');
        const device = findDevice(current.deviceId);
        if (!device) {
          status = 'local_authorization_revoked';
          return ws.terminate();
        }
        const scope = current.control ? actor.scope : 'ra:read';
        const client = 'hub-' + hubDigest(JSON.stringify(actor.kind === 'peer'
          ? [current.hubKey, 'peer', actor.client] : [current.hubKey, actor.client]));
        const operationOwner = actor.kind === 'peer' ? client : undefined;
        const authorized = () => socket === ws && !abort.signal.aborted && Boolean(findDevice(current.deviceId));
        seen.set(payload.request_id, payload.expires);
        submitted++;
        try {
          const pairedHub = {
            ...adapter,
            readAgentTransfer(requestDevice, source, read, options) {
              if (socket !== ws || abort.signal.aborted) throw Error('transfer_source_unavailable');
              return readAgentTransfer(requestDevice, source, read, { ...options, authorization: { payload, proof: frame.proof } });
            },
          };
          const authorizeBackground = () => binding?.control === true && binding.publicKey === current.publicKey
            && binding.hubKey === current.hubKey && Boolean(findDevice(current.deviceId));
          const proof = payload.arguments?.params;
          const receiptTickets = proof?.receipt_ticket || proof?.cancel_ticket || proof?.write_ticket ? await getReceiptTickets?.() : undefined;
          send(await dispatch(payload, { receiptTickets, access: { scope, client, device }, authorized,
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
  const canTransfer = (device, target) => binding?.deviceId === device.id && binding.control && Boolean(findDevice(device.id))
    && status === 'online' && devices.some(row => row.computer_id === target && row.online && row.file_transfer);
  const describe = device => !canManage(device) && !canInvoke(device) ? { state: 'managed_elsewhere' } : {
    state: status, ...(canManage(device) && { url: binding?.url || defaultUrl }), control: Boolean(binding?.control),
    devices: devices.map(row => {
      const grant = peerTargets.get(row.computer_id);
      return { ...row, ...(row.computer_id === id() && { local: true }), ...(grant && { peer_scope: grant.scope }),
        peer_access: !grant?.supported ? 'none' : allowsPeerTool(grant.scope, 'ra_control') && grant.control ? 'control' : 'read' };
    }),
    ...(binding && canManage(device) ? { binding_fingerprint: hubDigest(binding.publicKey).slice(0, 16) } : {}),
  };
  function readAgentTransfer(device, source, read, options) {
    if (!binding?.control || !canInvoke(device)) throw Error('transfer_authorization_lost');
    if (status !== 'online' || !transferReader) throw Error('transfer_source_unavailable');
    return transferReader(source, read, options);
  }
  const adapter = {
    describe,
    canTransfer,
    readAgentTransfer,
    async invokePeer(device, invocation, { signal, onUnsent } = {}) {
      if (!canInvoke(device)) return hubPacket({ error: 'hub_local_authorization_required' });
      if (!validPeerInvocation(invocation) || invocation.computer_id === id())
        return hubPacket({ error: 'invalid_peer_invocation' });
      if (status !== 'online' || !peerInvoker) {
        onUnsent?.();
        return hubPacket({ error: 'hub_offline' });
      }
      const grant = peerTargets.get(invocation.computer_id);
      if (!grant) return hubPacket({ error: 'peer_grant_required' });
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
        binding = code = undefined;
        status = 'disabled';
      } else if (input?.action === 'pair') {
        if (binding) throw Error('hub_disconnect_before_pairing');
        const hubPin = deviceInvitePin(input.code);
        if (!hubPin || typeof input.control !== 'boolean')
          throw Error('invalid_hub_pairing');
        const fresh = { ...hubKeyPair(), url: parseHubUrl(input.url || defaultUrl), deviceId: device.id, control: input.control, hubPin };
        persist(fresh);
        binding = fresh;
        attempt = 0;
        code = input.code;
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
