import QRCode from 'qrcode-terminal/vendor/QRCode/index.js';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { hubDigest, signHubFrame, validHubSecret, validOperationId } from './protocol.mjs';

const authWindow = 60000;
const noncePattern = /^[A-Za-z0-9_-]{22}$/;
const digestPattern = /^[A-Za-z0-9_-]{43}$/;
const signaturePattern = /^[A-Za-z0-9_-]{86}$/;
export const mobileDigest = bytes => createHash('sha256').update(bytes).digest('base64url');
export const mobileProofMessage = (issuer, origin, id, scope, { ts, nonce, body }) =>
  JSON.stringify(['ra-hub-admin-v1', issuer, origin, id, scope, ts, nonce, body ?? null]);

export function createHubAdmin({ issuer, store, status, changed, allowPair, revokeAdmin, createMedia }) {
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
      const entry = key ? { id: '', origin: origin(req), public: key } : validHubSecret(id) && store.admin(id);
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
    /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1], req.method + ' ' + req.url, { write, body });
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
    const action = url.pathname.slice('/api/hub-window/'.length);
    if (req.method === 'GET' && action === 'identity') {
      const nonce = url.searchParams.get('nonce');
      if (!noncePattern.test(nonce)) return json(req, res, 400, { error: 'invalid_admin_request' });
      const { public: hub_key, private: key } = store.key();
      const payload = { issuer, hub_key };
      return json(req, res, 200, { ...payload, proof: signHubFrame('admin_identity', nonce, payload, key) });
    }
    if (req.method === 'GET' && action === 'status') {
      const verified = verifyHttp(req, false);
      const snapshot = verified && await status();
      return verified && active(verified.admin) ? json(req, res, 200, snapshot)
        : json(req, res, 401, { error: 'hub_admin_authentication_required' });
    }
    if (req.method === 'GET' && ['agent-graph', 'agent-history'].includes(action)) {
      const verified = verifyHttp(req, false);
      if (!verified || !active(verified.admin))
        return json(req, res, 401, { error: 'hub_admin_authentication_required' });
      const raw = url.searchParams.get('before_cursor');
      const before = raw === null ? undefined : Number(raw);
      const agent = url.searchParams.get('agent_id');
      if (raw !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(before))
          || action === 'agent-history' && !validOperationId(agent))
        return json(req, res, 400, { error: 'invalid_args' });
      let page;
      try {
        page = action === 'agent-history' ? await store.agentGraphHistory(agent, before) : await store.agentGraph(before);
      } catch (error) {
        if (error.message !== 'agent_session_not_found') throw error;
        return json(req, res, 404, { error: error.message });
      }
      return active(verified.admin) ? json(req, res, 200, page)
        : json(req, res, 401, { error: 'hub_admin_authentication_required' });
    }
    if (req.method !== 'POST') return json(req, res, 405, { error: 'method_not_allowed' });
    try {
      const { data, digest } = await jsonBody(req);
      const enrollment = ['authorize','enrollment-token'].includes(action);
      if (enrollment && typeof data.public_key !== 'string') throw Error('invalid_enrollment_request');
      if (action === 'authorize' && !data.request_id && !allowPair(req.socket.remoteAddress)) throw Error('enrollment_rate_limited');
      const verified = enrollment ? proof(req, req.headers['x-ra-hub-proof'], '', 'POST ' + req.url,
        { key: data.public_key, write: true, body: digest }) : verifyHttp(req, true, digest);
      if (!verified || enrollment && !verified.admin.public)
        return json(req, res, 401, { error: 'hub_admin_authentication_required' });
      const { id: ownerId, public: key, origin: ownerOrigin } = verified.admin;
      const write = (command, intent) =>
        store.administer({ kind: 'owner', id: ownerId, public: key, origin: ownerOrigin }, command, intent);
      let result;
      switch (action) {
        case 'authorize': {
          const applicant = { key: verified.admin.public, origin: verified.admin.origin, label: data.label,
            challenge: data.code_challenge, ...(data.request_id && { request_id: data.request_id }) };
          result = await store.enrollment.request('owner', hubDigest(applicant.key), applicant);
          if (result.state === 'denied') throw Error('enrollment_not_open');
          if (result.state === 'pending' && !data.request_id) changed();
          if (result.device && !store.admin(result.device)) throw Error('authorization_revoked');
          break;
        }
        case 'enrollment-token': {
          const applicant = { key: verified.admin.public, origin: verified.admin.origin, challenge: data.code_challenge,
            request_id: data.request_id, code: data.code, code_verifier: data.code_verifier };
          const grant = await store.enrollment.redeem('owner', hubDigest(applicant.key), applicant);
          if (!store.admin(grant.device)) throw Error('authorization_revoked');
          result = { admin_id: grant.device, token_type: 'key-bound' };
          changed();
          break;
        }
        case 'open-enrollment': {
          const page = new URL(data.pairing_page ?? '/', verified.admin.origin);
          if (page.origin !== verified.admin.origin || page.username || page.password || page.hash || page.search)
            throw Error('invalid_pairing_page');
          const window = await write('open-enrollment', { kind: data.kind, preset: data.preset ?? {}, subject: data.subject ?? '' });
          const authorization_uri = page.href + '#hub-authorize=' + encodeURIComponent(issuer) + '&kind=' + encodeURIComponent(data.kind);
          const qr = new QRCode(-1, 1);
          qr.addData(authorization_uri);
          qr.make();
          result = { ...window, authorization_uri, qr: qr.modules };
          changed();
          break;
        }
        case 'decide':
          if (typeof data.approve !== 'boolean' || !validHubSecret(data.id)) throw Error('invalid_admin_request');
          await write('decide', { id: data.id, approve: data.approve });
          changed();
          result = { ok: true };
          break;
        case 'set-node': {
          const { target, ...fields } = data;
          const node = await write('set-node', { target, fields });
          result = { computer_id: node.id, alias: node.alias };
          changed();
          break;
        }
        case 'channel-routes':
          result = await store.channelRoutes();
          break;
        case 'set-channel-route':
          result = await write('set-channel-route', data);
          break;
        case 'set-principal': {
          result = await write('set-principal', { id: data.id, fields: data.fields });
          changed();
          break;
        }
        case 'revoke':
          if (!['node', 'agent', 'owner'].includes(data.kind)) throw Error('invalid_revoke_target');
          if (typeof data.id !== 'string') throw Error('invalid_admin_request');
          result = { revoked: await write('revoke', { kind: data.kind, id: data.id }) };
          changed();
          break;
        case 'disconnect':
          result = { revoked: await write('revoke', { kind: 'owner', id: ownerId }) };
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
      return json(req, res, error.message === 'authorization_revoked' ? 403 : 400,
        { error: /^[a-z_]+$/.test(error.message) ? error.message : 'invalid_admin_request' });
    }
  }
  return { handle, verifyHttp, proof, active, origin, cors, json };
}
