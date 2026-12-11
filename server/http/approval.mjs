import { pairingSession, pairingDetails, consumePairing, decidePairing } from '../../lib/auth.mjs';
import { entryRequests, decideEntries, closePairingRequests } from './entries.mjs';
import { json, readJson } from './static.mjs';

export async function approvalApi(req, res, route) {
  const approval = /^Approval (.+)$/.exec(req.headers.authorization || '')?.[1];
  const local = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(req.socket.remoteAddress || '');
  const host = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?$/.test(req.headers.host || '');
  const batch = local && host && approval && pairingSession(approval);
  if (!batch) return json(req, res, 401, { error: '电脑授权窗口已失效，请重新运行 npm run pair' });
  if (route === '/api/approval/info' && req.method === 'GET') {
    const { default: QRCode } = await import('qrcode-terminal/vendor/QRCode/index.js');
    const details = pairingDetails(approval), qr = new QRCode(-1, 1);
    qr.addData(details.link); qr.make();
    return json(req, res, 200, { ...details, qr: qr.modules });
  }
  if (route === '/api/approval/requests' && req.method === 'GET') return json(req, res, 200, { requests: entryRequests(batch.id), expires: batch.expires, groupName: batch.groupName });
  if (req.method !== 'POST') return json(req, res, 405, { error: 'method not allowed' });
  const body = await readJson(req);
  if (!pairingSession(approval)) return json(req, res, 401, { error: '电脑授权窗口已失效' });
  if (route === '/api/approval/close') {
    if (consumePairing(approval)) closePairingRequests(batch.id);
    return json(req, res, 200, { ok: true });
  }
  if (route === '/api/approval/next') return json(req, res, 200, pairingDetails(approval, true));
  if (route === '/api/approval/decide' && typeof body.approve === 'boolean') {
    try {
      decidePairing(approval, current => decideEntries(current.id, body.selections, body.approve, current.once));
      return json(req, res, 200, { ok: true });
    }
    catch (error) { return json(req, res, 409, { error: error.message }); }
  }
  return json(req, res, 400, { error: '授权操作无效' });
}
