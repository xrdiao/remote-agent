import { createHash, createPublicKey, verify } from 'node:crypto';
import { signHubFrame } from './protocol.mjs';

const authWindow = 60000;
const noncePattern = /^[A-Za-z0-9_-]{22}$/;
const digestPattern = /^[A-Za-z0-9_-]{43}$/;
const adminPattern = /^[A-Za-z0-9_-]{32}$/;
const signaturePattern = /^[A-Za-z0-9_-]{86}$/;
export const mobileDigest = bytes => createHash('sha256').update(bytes).digest('base64url');
export const mobileProofMessage = (issuer, origin, id, scope, { ts, nonce, body }) =>
  JSON.stringify(['ra-hub-admin-v1', issuer, origin, id, scope, ts, nonce, body ?? null]);

export function createHubAdmin({ issuer, store, status, changed, revokeAdmin, createMedia }) {
  const seen = new Map();
  const origin = req => {
    const value = req.headers.origin ?? issuer;
    try {
      const url = new URL(value);
      return url.origin === value && (url.protocol === 'https:' || value === issuer) ? value : null;
    } catch { return null; }
  };
  const cors = req => ({
    'access-control-allow-origin': origin(req),
    'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization, x-ra-hub-proof, range, if-range',
    'access-control-expose-headers': 'content-length, content-range, accept-ranges, etag, content-disposition',
    vary: 'Origin', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  });
  const json = (req, res, code, data) => res.writeHead(code, {
    ...(origin(req) && cors(req)), 'content-type': 'application/json',
  }).end(JSON.stringify(data));
  function proof(req, raw, id, scope, { key, body, write = false } = {}) {
    if (typeof raw !== 'string' || raw.length > 512 || !origin(req)) return;
    try {
      const value = JSON.parse(Buffer.from(raw, 'base64url'));
      const now = Date.now();
      if (!Number.isSafeInteger(value.ts) || Math.abs(now - value.ts) > authWindow || !noncePattern.test(value.nonce)
          || !signaturePattern.test(value.signature) || (write ? !digestPattern.test(value.body) : value.body !== undefined)
          || (body !== undefined && value.body !== body)) return;
      const entry = key ? { id: '', origin: origin(req), public: key } : adminPattern.test(id) && store.admin(id);
      if (!entry || entry.origin !== origin(req) || typeof entry.public !== 'string' || entry.public.length > 200) return;
      const publicKey = createPublicKey({ key: Buffer.from(entry.public, 'base64url'), format: 'der', type: 'spki' });
      if (publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return;
      for (const [key, expires] of seen) if (expires <= now) seen.delete(key);
      const nonce = entry.public + ':' + value.nonce;
      if (seen.size >= 8192 || seen.has(nonce) || !verify('sha256',
        Buffer.from(mobileProofMessage(issuer, entry.origin, entry.id, scope, value)),
        { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(value.signature, 'base64url'))) return;
      seen.set(nonce, value.ts + authWindow + 1);
      return { admin: entry, digest: value.body };
    } catch { return; }
  }
  const verifyHttp = (req, write, body) => proof(req, req.headers['x-ra-hub-proof'],
    /^Bearer ([A-Za-z0-9_-]{32})$/.exec(req.headers.authorization || '')?.[1], req.method + ' ' + req.url, { write, body });
  const active = admin => {
    const row = store.admin(admin.id);
    return row?.public === admin.public && row.origin === admin.origin;
  };
  async function jsonBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 16384) throw Error('invalid_admin_request');
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('invalid_admin_request');
    return { data, digest: mobileDigest(raw) };
  }
  async function handle(req, res, url) {
    if (!origin(req)) return json(req, res, 403, { error: 'hub_origin_forbidden' });
    if (req.method === 'OPTIONS') return res.writeHead(204, cors(req)).end();
    const action = url.pathname.slice('/api/hub-admin/'.length);
    if (req.method === 'GET' && action === 'identity') {
      const nonce = url.searchParams.get('nonce');
      if (!noncePattern.test(nonce)) return json(req, res, 400, { error: 'invalid_admin_request' });
      const { public: hub_key, private: key } = store.key();
      const payload = { issuer, hub_key };
      return json(req, res, 200, { ...payload, proof: signHubFrame('admin_identity', nonce, payload, key) });
    }
    if (req.method === 'GET' && action === 'status') {
      const verified = verifyHttp(req, false);
      return verified ? json(req, res, 200, status()) : json(req, res, 401, { error: 'hub_admin_authentication_required' });
    }
    if (req.method !== 'POST') return json(req, res, 405, { error: 'method_not_allowed' });
    try {
      const { data, digest } = await jsonBody(req);
      if (action === 'pair' && !store.adminInviteValid(data.code)) throw Error('invalid_admin_invitation');
      const verified = action === 'pair' ? proof(req, req.headers['x-ra-hub-proof'], '', 'POST ' + req.url,
        { key: data.public_key, write: true, body: digest }) : verifyHttp(req, true, digest);
      if (!verified || action === 'pair' && !verified.admin.public)
        return json(req, res, 401, { error: 'hub_admin_authentication_required' });
      let result;
      switch (action) {
        case 'pair':
          result = { admin_id: store.registerAdmin(data.code, verified.admin.public, verified.admin.origin, data.label) };
          changed();
          break;
        case 'code':
          if (!['device', 'oauth'].includes(data.kind)) throw Error('invalid_invite_kind');
          result = { code: store.createInvite(data.kind), expires_in_seconds: 180 };
          break;
        case 'decide':
          if (typeof data.approve !== 'boolean' || !adminPattern.test(data.id)) throw Error('invalid_admin_request');
          store.decide(data.id, data.approve);
          changed();
          result = { ok: true };
          break;
        case 'peer-grant':
          result = store.grantPeer(data.source, data.target, data.scope);
          changed();
          break;
        case 'peer-revoke':
          result = { revoked: store.revokePeer(data.source, data.target) };
          changed();
          break;
        case 'revoke':
          if (!['device', 'oauth'].includes(data.kind)) throw Error('invalid_revoke_target');
          if (typeof data.id !== 'string') throw Error('invalid_admin_request');
          result = { revoked: store.revoke(data.kind, data.id) };
          changed();
          break;
        case 'disconnect':
          result = { revoked: store.revoke('admin', verified.admin.id) };
          revokeAdmin(verified.admin.id);
          changed();
          break;
        case 'media':
          result = createMedia(verified.admin, data);
          break;
        default: return json(req, res, 404, { error: 'not_found' });
      }
      return json(req, res, 200, result);
    } catch (error) {
      return json(req, res, 400, { error: /^[a-z_]+$/.test(error.message) ? error.message : 'invalid_admin_request' });
    }
  }
  return { handle, verifyHttp, proof, active, origin, cors, json };
}
