import { randomUUID } from 'node:crypto';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { computerId, listDevices, needsTotp } from '../../lib/auth.mjs';
import { peerWorkspaceRoot, withPeerWorkspace } from '../agent/task-workspace.mjs';
import { dispatchHubFrame } from '../integrations/ra-mcp/hub-adapter.mjs';
import { MAX_HUB_FRAME, hubDigest, hubPacket, hubUnknown, matchRoutedSubmitReceipt, routedSubmitLookup, validOperationId, validPeerInvocation, validTransferRead } from '../hub/protocol.mjs';
import { json, readBody } from '../http/static.mjs';
import { PeerError, PEER_REQUEST_TTL, peerId, peerOrigin, readPeerFile, readSignedPeer, sendSignedPeer, signPeer,
  workspaceFingerprint, workspaceFingerprints } from './access.mjs';

const route = '/api/peer-agent';
const requestDomain = 'ra-peer-agent-v3';
const replyDomain = 'ra-peer-agent-reply-v3';
const verifiedFingerprints = () => workspaceFingerprints();
const seen = new Map();
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
const fullScope = 'ra:read ra:control';
const readScope = 'ra:read';
const receiptRouteErrors = new Set(['hub_offline', 'peer_target_unavailable', 'device_offline', 'device_disconnected', 'device_busy']);

function owner() {
  const { agentControlDevice, agentWorkspaceRoot } = readPeerFile('peer.json', {});
  if (!agentControlDevice) return;
  const device = listDevices().find(device => device.id === agentControlDevice && !needsTotp(device));
  if (!device) return;
  return { device, root: peerWorkspaceRoot(agentWorkspaceRoot) };
}

function configuredAddress(id) {
  if (!peerId(id) || id === computerId() || !verifiedFingerprints()[id]) return;
  const value = readPeerFile('peer.json', {}).targets?.[id];
  if (value) return peerOrigin(value);
}

export function directPeerDirectory() {
  const { targets, targetAliases } = readPeerFile('peer.json', {});
  return Object.keys(targets || {}).flatMap(id => {
    if (!configuredAddress(id)) return [];
    const alias = targetAliases?.[id];
    const name = typeof alias === 'string' && alias.trim() ? alias.trim().slice(0, 80) : id;
    return [{ computer_id: id, name, online: true, route: 'paired_direct', peer_scope: fullScope, peer_access: 'control' }];
  });
}

async function request(target, kind, input, signal) {
  const address = configuredAddress(target);
  if (!address) throw new PeerError(404, 'peer_direct_target_unavailable');
  const nonce = randomUUID();
  const response = await sendSignedPeer({ target, address, route, domain: requestDomain, args: [nonce, kind, input],
    includeKey: true, maxReplyBytes: MAX_HUB_FRAME, timeoutMs: 65_000, missingReply: 'peer_direct_result_unconfirmed' }, signal);
  if (!response.ok) {
    if (response.status === 403) throw new PeerError(403, 'peer_direct_authorization_required');
    throw new PeerError(response.status, 'peer_direct_unavailable');
  }
  const value = response.value;
  const unconfirmed = reason => Object.assign(new PeerError(502, 'peer_direct_result_unconfirmed'), { peerDiagnostic: reason });
  let reply;
  try { reply = readSignedPeer(value || {}, replyDomain, 7, 'Agent 回执'); }
  catch { throw unconfirmed('reply_envelope_invalid'); }
  const { source, args: [replyNonce, result, error], valid } = reply;
  if (source !== target) throw unconfirmed('reply_source_mismatch');
  if (replyNonce !== nonce) throw unconfirmed('reply_nonce_mismatch');
  let verified;
  try { verified = valid(value?.publicKey, { checkFingerprint: true }); }
  catch { throw unconfirmed('reply_signature_or_fingerprint_invalid'); }
  if (!verified) throw unconfirmed('reply_signature_or_fingerprint_invalid');
  if (error) throw new PeerError(409, error);
  return result;
}

export async function invokeDirectPeer(_device, invocation, { signal, scope } = {}) {
  if (!validPeerInvocation(invocation)) return hubPacket({ error: 'invalid_peer_invocation' });
  const permitted = scope === readScope || scope?.split(' ').includes('ra:control') === false ? readScope : fullScope;
  if (permitted === readScope && invocation.tool === 'ra_control') return hubPacket({ error: 'scope_required' });
  try { return await request(invocation.computer_id, 'invoke', { invocation, scope: permitted }, signal); }
  catch (error) {
    const name = error instanceof PeerError ? error.message : 'peer_direct_result_unconfirmed';
    const diagnostic = error.peerDiagnostic || (!(error instanceof PeerError) ? 'internal_exception' : undefined);
    if (diagnostic) console.warn('[peer-agent] result unconfirmed', { target: invocation.computer_id,
      action: invocation.action, reason: diagnostic });
    if ((invocation.tool === 'ra_control' || invocation.action === 'operation_status') && error.status !== 403)
      return hubUnknown(invocation.params?.operation_id, invocation, diagnostic);
    return hubPacket({ error: name, ...(diagnostic && { diagnostic }) });
  }
}

async function readDirectAgentTransfer(_device, source, read, { signal } = {}) {
  try { return await request(source, 'transfer', read, signal); }
  catch (error) {
    // Only transport loss is recoverable. Invalid signatures, nonce/source
    // mismatches and authorization failures must remain terminal.
    if (error instanceof PeerError && ['network_timeout', 'network_or_disconnect'].includes(error.peerDiagnostic))
      throw Object.assign(new Error('transfer_source_unavailable', { cause: error }), { peerDiagnostic: error.peerDiagnostic });
    throw error;
  }
}

export function agentPeerTransport(hub) {
  const describe = device => {
    const info = hub?.describe(device) || {};
    const targets = new Map(directPeerDirectory().map(row => [row.computer_id, row]));
    for (const row of info.devices || []) targets.set(row.computer_id, row);
    return { ...info, devices: [...targets.values()] };
  };
  return {
    describe,
    invokePeer(device, invocation, options) {
      const target = describe(device).devices.find(row => row.computer_id === invocation.computer_id);
      const direct = target?.route === 'paired_direct';
      const directRoute = value => invokeDirectPeer(device, value, options);
      const lookup = routedSubmitLookup(invocation);
      if (lookup) {
        let unsent = false;
        const first = direct ? directRoute(invocation) : hub?.invokePeer(device, invocation,
          { ...options, onUnsent: () => { unsent = true; } }) ?? hubPacket({ error: 'peer_target_unavailable' });
        return Promise.resolve(first).then(async result => {
          const directConfigured = configuredAddress(invocation.computer_id);
          const choseFallback = !options?.signal?.aborted && unsent && Boolean(directConfigured);
          if (choseFallback) result = await directRoute(invocation);
          const payload = toolPayload(result);
          if (options?.signal?.aborted || payload?.state !== 'UNKNOWN' || payload.state_source) return result;
          const recovered = !direct && !choseFallback && directConfigured ? await directRoute(lookup)
            : await hub?.invokePeer(device, lookup, options);
          return matchRoutedSubmitReceipt(invocation, recovered) ?? result;
        });
      }
      if (direct) return directRoute(invocation);
      const fromHub = hub?.invokePeer(device, invocation, options) ?? hubPacket({ error: 'peer_target_unavailable' });
      if (invocation.tool !== 'ra_read' || invocation.action !== 'operation_status' ||
          !invocation.params?.receipt_ticket || !configuredAddress(invocation.computer_id)) return fromHub;
      return Promise.resolve(fromHub).then(result => {
        const receipt = toolPayload(result);
        const unconfirmedRoute = receipt?.error === 'operation_receipt_unconfirmed' &&
          !receipt.operation_id && !receipt.state_source;
        if (!options?.signal?.aborted && (receiptRouteErrors.has(receipt?.error) || unconfirmedRoute))
          return invokeDirectPeer(device, invocation, options);
        return result;
      });
    },
    readAgentTransfer(device, source, read, options) {
      const target = describe(device).devices.find(row => row.computer_id === source);
      if (target?.route === 'paired_direct') return readDirectAgentTransfer(device, source, read, options);
      if (!hub?.readAgentTransfer) throw Error('transfer_source_unavailable');
      return hub.readAgentTransfer(device, source, read, options);
    },
  };
}

export async function receivePeerAgent(req, res, { dispatch = dispatchHubFrame, getReceiptTickets, taskPort } = {}) {
  if (req.method !== 'POST') return json(req, res, 405, { error: 'method_not_allowed' });
  try {
    const binding = owner();
    if (!binding) return json(req, res, 403, { error: 'peer_direct_disabled' });
    const { device, root } = binding;
    req.setEncoding('utf8');
    const body = JSON.parse(await readBody(req, MAX_HUB_FRAME));
    if (!isRecord(body)) return json(req, res, 400, { error: 'invalid_peer_invocation' });
    const { source, ts, args: [nonce, kind, input], valid } = readSignedPeer(body, requestDomain, 7, 'Agent 请求');
    if (!validOperationId(nonce) || !valid(body.publicKey, { checkFingerprint: true }))
      return json(req, res, 403, { error: 'peer_direct_authorization_required' });
    const fingerprint = workspaceFingerprint(source);
    const authorized = () => {
      try {
        const current = owner();
        return current?.device.id === device.id && current.root === root && workspaceFingerprint(source) === fingerprint;
      }
      catch { return false; }
    };
    const now = Date.now(), key = source + ':' + nonce;
    for (const [record, expires] of seen) if (expires <= now) seen.delete(record);
    if (seen.has(key) || seen.size >= 8192) return json(req, res, 409, { error: 'peer_direct_replay_or_busy' });
    seen.set(key, ts + PEER_REQUEST_TTL);
    const principal = 'peer-direct-' + hubDigest(JSON.stringify([source, fingerprint]));
    const signal = AbortSignal.timeout(60_000);
    let result, error;
    if (kind === 'invoke' && isRecord(input) && [readScope, fullScope].includes(input.scope)
        && validPeerInvocation(input.invocation) && input.invocation.computer_id === computerId()) {
      const { tool, action, params } = input.invocation;
      const receiptTickets = params?.receipt_ticket || params?.cancel_ticket || params?.write_ticket ? await getReceiptTickets?.() : undefined;
      ({ result, error } = await withPeerWorkspace(root, () => dispatch({ request_id: nonce, type: 'call', tool, arguments: { action, ...(params !== undefined && { params }) } },
        { access: { device, client: principal, scope: input.scope }, authorized, signal, operationOwner: principal, receiptTickets,
          pairedHub: { readAgentTransfer: readDirectAgentTransfer }, authorizeBackground: authorized,
          taskPort, pairedAuthority: true })));
    } else if (kind === 'transfer' && validTransferRead(input) && input.agent) {
      const { readAgentTransferSource } = await import('../http/transfer.mjs');
      try { result = await withPeerWorkspace(root, () => readAgentTransferSource(device.id, source, hubDigest(principal), input, authorized, signal)); }
      catch (failure) { error = /^[a-z_]+$/.test(failure.message) ? failure.message : 'transfer_source_unavailable'; }
    } else error = 'invalid_peer_invocation';
    if (!authorized()) return json(req, res, 403, { error: 'peer_direct_authorization_required' });
    return json(req, res, 200, signPeer([replyDomain, computerId(), source, Date.now(), nonce, result, error], { includeKey: true }));
  } catch (error) {
    return json(req, res, error.status || 400, { error: 'invalid_peer_invocation' });
  }
}
