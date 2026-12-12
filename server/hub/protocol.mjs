import { toolPayload, toolResult } from '../../lib/mcp-tool-result.mjs';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';

export const HUB_VERSION = 3;
export const MAX_HUB_FRAME = 4 * 1024 * 1024;
export const HUB_TRANSFER_BLOCK = 1024 * 1024;
export const HUB_PENDING_LIMIT = 16;

const transferBlockMagic = Buffer.from('RAT1');
const transferBlockHeader = 4 + 16 + 32;

export function encodeHubTransferBlock(requestId, { bytes, sha256 }) {
  if (!validOperationId(requestId) || !Buffer.isBuffer(bytes) || !bytes.length
      || bytes.length > HUB_TRANSFER_BLOCK || !/^[a-f0-9]{64}$/.test(sha256)) throw Error('invalid_transfer_block');
  return Buffer.concat([transferBlockMagic, Buffer.from(requestId.replaceAll('-', ''), 'hex'),
    Buffer.from(sha256, 'hex'), bytes], transferBlockHeader + bytes.length);
}

export function decodeHubTransferBlock(raw) {
  if (!Buffer.isBuffer(raw) || raw.length <= transferBlockHeader || raw.length > transferBlockHeader + HUB_TRANSFER_BLOCK
      || !raw.subarray(0, 4).equals(transferBlockMagic)) return;
  const id = raw.toString('hex', 4, 20);
  const request_id = [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join('-');
  return { request_id, data: { bytes: raw.subarray(transferBlockHeader), sha256: raw.toString('hex', 20, transferBlockHeader) } };
}
export const HUB_REQUEST_TIMEOUT = 60000;
export const HUB_FRAME_LIFETIME = 15000;
export const hubSecret = () => randomBytes(24).toString('base64url');
export const validHubSecret = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32}$/.test(value);
export const hubDigest = value => createHash('sha256').update(value).digest('hex');
export const hubLocalActor = (deviceId, clientId) => hubDigest(JSON.stringify([deviceId, clientId]));
export const validComputerId = value => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);
export const validOperationId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const validHubRequestId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
const transferRange = value => value.offset === undefined && value.length === undefined ||
  Number.isSafeInteger(value.offset) && value.offset >= 0 && Number.isInteger(value.length)
  && value.length > 0 && value.length <= HUB_TRANSFER_BLOCK;
export const validTransferRead = value => {
  if (!hubObject(value)) return false;
  if (value.agent === undefined) return validOperationId(value.ticket) && transferRange(value);
  const fields = { probe: ['agent', 'path'], open: ['agent', 'path', 'etag', 'ticket'],
    data: ['agent', 'ticket', 'offset', 'length'] }[value.agent];
  if (!Array.isArray(fields) || Object.keys(value).some(key => !fields.includes(key))) return false;
  if (value.agent === 'data') return validOperationId(value.ticket) && transferRange(value);
  if (typeof value.path !== 'string' || !value.path || value.path.length > 4096 || value.path.includes('\0')) return false;
  return value.agent === 'probe' || validOperationId(value.ticket) && /^"[a-f0-9]{64}"$/.test(value.etag);
};
export const deviceInvitePin = code => {
  const match = typeof code === 'string' && /^([a-f0-9]{64})\.(.+)$/.exec(code);
  return match && validHubSecret(match[2]) ? match[1] : undefined;
};
export const isDesktopAction = value => typeof value === 'string' && value !== 'list_phones' && !value.startsWith('phone_');
export const validPeerScope = value => value === 'ra:read' || value === 'ra:read ra:control';
export const allowsPeerTool = (scope, tool) => validPeerScope(scope)
  && (tool === 'ra_read' || tool === 'ra_control' && scope === 'ra:read ra:control');
export const hubObject = value => value && typeof value === 'object' && !Array.isArray(value);
export const validPeerInvocation = value => hubObject(value)
  && Object.keys(value).every(key => ['computer_id', 'tool', 'action', 'params', 'delegation', 'local_actor', 'task_scope'].includes(key))
  && (validComputerId(value.computer_id)
    || value.computer_id === undefined && value.action === 'list_nodes' && value.tool === 'ra_read')
  && (value.tool === 'ra_read' || value.tool === 'ra_control')
  && isDesktopAction(value.action) && value.action.length <= 160
  && (!Object.hasOwn(value, 'params') || hubObject(value.params))
  && (value.delegation === undefined || typeof value.delegation === 'string' && value.delegation.length <= 8192)
  && (value.local_actor === undefined || /^[a-f0-9]{64}$/.test(value.local_actor))
  && !(value.delegation && value.local_actor)
  && (value.task_scope === undefined || validPeerScope(value.task_scope));
export const hubPacket = value => toolResult(value, Boolean(value.error));
export function routedSubmitLookup(invocation) {
  const params = invocation?.params;
  if (invocation?.tool !== 'ra_control' || invocation.action !== 'submit_task'
      || typeof params?.write_ticket !== 'string' || !params.write_ticket
      || typeof params.recovery_ticket !== 'string' || !params.recovery_ticket) return;
  const { write_ticket, recovery_ticket, ...receipt_request } = params;
  return { computer_id: invocation.computer_id, tool: 'ra_read', action: 'operation_status',
    params: { receipt_ticket: recovery_ticket, receipt_request },
    ...(invocation.delegation && { delegation: invocation.delegation }),
    ...(invocation.local_actor && { local_actor: invocation.local_actor }),
    task_scope: 'ra:read' };
}

export function matchRoutedSubmitReceipt(invocation, packet) {
  if (!packet) return;
  const result = toolPayload(packet);
  if (result?.operation !== 'submit_task' || !validOperationId(result.operation_id)
      || result.write_ref !== hubDigest(invocation.params.write_ticket)) return;
  const { write_ref, ...receipt } = result;
  return toolResult(receipt, packet.isError);
}

function originalReceiptCall(action, params, computer_id) {
  const { operation_id, client_request_id, recovery_ticket, write_ticket } = params ?? {};
  let reference;
  if (typeof recovery_ticket === 'string' && recovery_ticket && typeof write_ticket === 'string' && write_ticket)
    reference = { receipt_ticket: recovery_ticket };
  else if (validOperationId(operation_id)) reference = { operation_id };
  else if (typeof action === 'string' && validHubRequestId(client_request_id))
    reference = { action, client_request_id };
  if (!reference) return;
  return { name: 'ra_read', arguments: { action: 'operation_status', params: reference,
    ...(computer_id && { computer_id }) } };
}

export const hubUnknown = (operation_id, invocation, diagnostic) => {
  const next_call = invocation?.tool === 'ra_control'
    && originalReceiptCall(invocation.action, invocation.params, invocation.computer_id);
  return hubPacket({ state: 'UNKNOWN', error: 'operation_receipt_unconfirmed',
    ...(diagnostic && { diagnostic }),
    ...(validOperationId(operation_id) && { operation_id }),
    ...(next_call && { next_call }) });
};

export function hubKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  };
}

export function hubPublicKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{59}$/.test(value)) throw Error('invalid_hub_key');
  const key = createPublicKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw Error('invalid_hub_key');
  return key;
}

export const signHubFrame = (purpose, nonce, payload, privateKey) =>
  sign(null, Buffer.from(JSON.stringify([HUB_VERSION, purpose, nonce, payload])), privateKey).toString('base64url');

export function verifyHubFrame(purpose, nonce, payload, proof, publicKey) {
  if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(proof)) return false;
  try {
    return verify(null, Buffer.from(JSON.stringify([HUB_VERSION, purpose, nonce, payload])),
      hubPublicKey(publicKey), Buffer.from(proof, 'base64url'));
  } catch { return false; }
}

export function parseHubUrl(value) {
  const url = new URL(value);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash
      || !['/', '/adapter'].includes(url.pathname)) throw Error('hub_wss_required');
  url.pathname = '/adapter';
  return url.href;
}
