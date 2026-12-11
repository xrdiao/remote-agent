// Each grant belongs to one entry key; grouping never shares credentials.
import crypto from 'node:crypto';
import { addDevice, listDevices, needsTotp, entryPublicKey, pairingSessionActive, computerId } from '../../lib/auth.mjs';

import { hubPkceChallenge, validPkceVerifier } from '../hub/enrollment.mjs';

const requests = new Map();
const TTL = 10 * 60 * 1000;
const secret = () => crypto.randomBytes(32).toString('base64url');
function prune() {
  for (const [id, request] of requests) if (request.expires <= Date.now()
      || request.state === 'pending' && request.batch && !pairingSessionActive(request.batch)) requests.delete(id);
}
function ownerValid(request) {
  if (request.batch) return pairingSessionActive(request.batch);
  const owner = listDevices().find(d => d.id === request.owner);
  return owner && !needsTotp(owner);
}
function pendingRequest(request, name, publicKey, origin, challenge) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge ?? '')) throw Error('invalid_enrollment_request');
  request.challenge = challenge;
  if (!request.oauthClient) request.publicKey = entryPublicKey(publicKey);
  request.origin = String(origin || '').slice(0, 300);
  request.state = 'pending';
  request.name = String(name || '浏览器').slice(0, 60);
  request.secret = secret();
  request.code = String(crypto.randomInt(100000, 1000000));
  return { id: request.id, secret: request.secret, code: request.code, expires: request.expires };
}
export function requestPairing(batch, name, publicKey, origin, challenge, oauthClient) {
  if (!batch || batch.publicKey && (oauthClient || entryPublicKey(publicKey) !== batch.publicKey))
    throw Error('enrollment_not_open');
  prune();
  if (requests.size >= 20) throw new Error('待授权入口过多，请稍后再试');
  const request = { id: crypto.randomBytes(8).toString('hex'), batch: batch.id, expires: batch.expires,
    groupId: batch.groupId, groupName: batch.groupName, oauthClient };
  const result = pendingRequest(request, name, publicKey, origin, challenge);
  requests.set(request.id, request);
  return result;
}
export function inviteEntry(owner, groupId) {
  prune();
  for (const [id, request] of requests) if (request.owner === owner.id && request.groupId === groupId && request.state === 'invited') requests.delete(id);
  if (requests.size >= 20) throw new Error('待授权入口过多，请稍后再试');
  const group = listDevices().find(d => (d.groupId || d.id) === groupId);
  if (!group) throw new Error('设备分组不存在，请刷新列表');
  const request = { id: crypto.randomBytes(8).toString('hex'), invitation: secret(), owner: owner.id,
    groupId, groupName: group.groupName || group.name, state: 'invited', expires: Date.now() + TTL };
  requests.set(request.id, request);
  return { invitation: request.invitation, expires: request.expires };
}
export function joinEntry(invitation, name, publicKey, origin, challenge) {
  prune();
  const request = [...requests.values()].find(r => r.state === 'invited' && r.invitation === invitation);
  if (!request || !ownerValid(request)) throw new Error('授权链接已失效，请由已配对入口重新生成');
  const result = pendingRequest(request, name, publicKey, origin, challenge);
  request.invitation = '';
  return result;
}
export function entryRequests(batch, owner) {
  prune();
  return [...requests.values()].filter(r => r.state === 'pending' && (batch ? r.batch === batch : r.owner === owner) && ownerValid(r))
    .map(({ id, code, name, origin, groupName, expires }) => ({ id, code, name, origin, groupName, expires }));
}
function grant(request, groupId, groupName) {
  request.authorizationCode = secret();
  request.groupId = groupId;
  request.groupName = groupName;
  request.state = 'approved';
  request.expires = Date.now() + TTL;
}
export function decideEntries(batch, selections, approve, once) {
  prune();
  if (!Array.isArray(selections) || !selections.length || selections.length > 20 || new Set(selections.map(s => s.id)).size !== selections.length) throw new Error('请选择要核对的入口');
  const selected = selections.map(s => {
    const r = requests.get(s.id);
    if (!r || r.batch !== batch || r.state !== 'pending' || r.code !== s.code || !ownerValid(r)) throw new Error('请求已失效，请刷新列表');
    return r;
  });
  if (approve && once && selected.length !== 1) throw new Error('一次性配对只能批准一个入口');
  for (const r of selected) {
    if (approve) grant(r, r.groupId, r.groupName);
    else r.state = 'denied';
  }
  if (approve && once) closePairingRequests(batch);
  return approve;
}
export function closePairingRequests(batch) {
  for (const [id, request] of requests) if (request.batch === batch && request.state === 'pending') requests.delete(id);
}
export function decideEntry(id, code, approve, actor) {
  prune();
  const request = requests.get(id);
  if (!request || request.batch || request.owner !== actor || request.state !== 'pending' || request.code !== code || !ownerValid(request)) throw new Error('请求已失效，请刷新列表');
  if (approve) {
    const group = listDevices().find(d => (d.groupId || d.id) === request.groupId);
    if (!group) throw new Error('设备分组已移除，请重新申请');
    grant(request, request.groupId, group.groupName || group.name);
  } else request.state = 'denied';
}
function enrollmentRequest(id, proof) {
  prune();
  const request = requests.get(id);
  if (!request || !proof || request.secret !== proof) throw Error('invalid_grant');
  if (request.owner && !ownerValid(request) || request.state === 'pending' && !ownerValid(request))
    throw Error('invalid_grant');
  return request;
}

export function entryStatus(id, proof, origin) {
  const request = enrollmentRequest(id, proof);
  if (origin !== undefined && (request.oauthClient || request.origin !== origin)) throw Error('invalid_grant');
  return { state: request.state, ...(request.state === 'approved' && { code: request.authorizationCode }) };
}

export function redeemOAuthEntry(id, client, code, verifier) {
  const request = requests.get(id);
  if (!request || request.expires <= Date.now() || request.state !== 'approved' || request.oauthClient !== client
      || request.authorizationCode !== code || hubPkceChallenge(verifier) !== request.challenge)
    throw Error('invalid_grant');
  const { device } = addDevice(request.name, { groupId: request.groupId, groupName: request.groupName,
    origin: request.origin, oauthClient: client });
  request.state = 'redeemed';
  delete request.authorizationCode;
  return device;
}

export function redeemEntry({ id, secret, code, code_verifier, signature, totp }, origin) {
  const request = enrollmentRequest(id, secret);
  if (request.oauthClient || request.origin !== origin || request.state !== 'approved'
      || typeof code !== 'string' || request.authorizationCode !== code || !validPkceVerifier(code_verifier)
      || hubPkceChallenge(code_verifier) !== request.challenge || !/^[A-Za-z0-9_-]{86}$/.test(signature ?? ''))
    throw Error('invalid_grant');
  const key = crypto.createPublicKey({ key: Buffer.from(request.publicKey, 'base64url'), format: 'der', type: 'spki' });
  const message = JSON.stringify(['ra-entry-enrollment-v3', computerId(), origin, id, code, request.challenge]);
  if (!crypto.verify('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')))
    throw Error('invalid_grant');
  const added = addDevice(request.name, { groupId: request.groupId, groupName: request.groupName,
    publicKey: request.publicKey, origin, enrollmentOwner: request.owner, totp, enrollment: true });
  if (added.needTotp) return added;
  request.state = 'redeemed';
  delete request.authorizationCode;
  return { token: added.token, device: added.device.id };
}

export function cancelEntry(id, proof, origin) {
  const request = enrollmentRequest(id, proof);
  if (request.oauthClient || request.origin !== origin || request.state === 'redeemed') throw Error('invalid_grant');
  requests.delete(id);
}
