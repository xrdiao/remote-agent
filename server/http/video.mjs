import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { insidePath, samePath } from '../../lib/platform.mjs';
import { previewImageTypes } from '../../lib/shared-rules.mjs';
import { withPeerWorkspace } from '../agent/task-workspace.mjs';
import { openAgentParent, openRegular } from './transfer/agent-path.mjs';
import { listDevices, needsTotp } from '../../lib/auth.mjs';
import { SECURITY_HEADERS, corsHeaders } from './static.mjs';

const key = crypto.randomBytes(32);
const sign = value => crypto.createHmac('sha256', key).update(value).digest('base64url');

// A scoped, short-lived URL lets native video controls seek without exposing the device token.
function mediaUrl(kind, file, deviceId, scope = {}) {
  const data = Buffer.from(JSON.stringify({ file, deviceId, kind, ...scope, expires: Date.now() + 30 * 60 * 1000 })).toString('base64url');
  return `/api/${kind}/${data}.${sign(data)}`;
}
export const videoUrl = (file, deviceId) => mediaUrl('video', file, deviceId);
export const pdfUrl = (file, deviceId) => mediaUrl('pdf', file, deviceId);

export function videoGrant(ticket, kind) {
  const [data, signature, extra] = ticket.split('.');
  if (!data || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(data)), supplied = Buffer.from(signature);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const grant = JSON.parse(Buffer.from(data, 'base64url').toString());
    const device = listDevices().find(d => d.id === grant.deviceId);
    return grant.expires > Date.now() && device && !needsTotp(device) && (!kind || grant.kind === kind) ? grant : null;
  } catch { return null; }
}

function serveRange(req, res, grant, type, inline = false) {
  let stat;
  try { stat = fs.statSync(grant.file); } catch { res.writeHead(404).end(); return; }
  if (!stat.isFile()) { res.writeHead(404).end(); return; }
  const size = stat.size;
  const headers = { ...SECURITY_HEADERS, ...corsHeaders(req), 'content-type': type, 'accept-ranges': 'bytes' };
  if (inline) { headers['content-disposition'] = 'inline'; headers['x-frame-options'] = 'SAMEORIGIN'; }
  let start = 0, end = size - 1;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) { res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` }).end(); return; }
    if (!match[1]) start = Math.max(0, size - Number(match[2]));
    else { start = Number(match[1]); if (match[2]) end = Math.min(end, Number(match[2])); }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` }).end(); return;
    }
    headers['content-range'] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(range ? 206 : 200, { ...headers, 'content-length': end - start + 1 });
  if (req.method === 'HEAD' || size === 0) { res.end(); return; }
  const stream = fs.createReadStream(grant.file, { start, end });
  res.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

export function serveVideo(req, res, grant) { return serveRange(req, res, grant, 'video/mp4'); }
export function servePdf(req, res, grant) { return serveRange(req, res, grant, 'application/pdf', true); }


// The grant is issued only when the user opens a local Markdown document.
// It can authorize image reads beneath that document's canonical directory,
// never arbitrary file downloads or another media endpoint.
export function documentImageUrl(file, deviceId) {
  if (!deviceId || !/\.(md|markdown)$/i.test(file)) return null;
  try {
    const root = fs.realpathSync(path.dirname(file));
    const doc = path.join(root, path.basename(file));
    if (!fs.lstatSync(doc).isFile()) return null;
    const identity = fs.statSync(root, { bigint: true });
    return mediaUrl('doc-image', root, deviceId, { rootIdentity: identity.dev + ':' + identity.ino });
  } catch { return null; }
}
export function documentImagePath(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.length > 4096
      || /[\\\x00-\x1f:]/.test(relative) || relative.startsWith('/')
      || relative.split('/').includes('..')) return null;
  const type = previewImageTypes[path.extname(relative).toLowerCase()];
  if (!type) return null;
  const file = path.resolve(root, relative);
  if (!insidePath(root, file) || samePath(root, file)) return null;
  try {
    if (!samePath(fs.realpathSync(root), root) || !samePath(fs.realpathSync(file), file)) return null;
    return { file, relative: path.relative(root, file).split(path.sep).join('/'), type };
  } catch { return null; }
}
export async function serveDocumentImage(req, res, grant, relative) {
  const entry = documentImagePath(grant.file, relative);
  if (!entry) return res.writeHead(404, SECURITY_HEADERS).end();
  let handle, directory;
  try {
    const rootStat = fs.statSync(grant.file, { bigint: true });
    if (grant.rootIdentity !== rootStat.dev + ':' + rootStat.ino) throw Error('image_root_changed');
    // Linux uses the existing descriptor-relative no-follow path walk.
    if (process.platform === 'linux') {
      directory = withPeerWorkspace(grant.file, () => openAgentParent({ root: grant.file, relative: entry.relative }));
      ({ handle } = await openRegular(directory.file()));
      if (!samePath(fs.realpathSync('/proc/self/fd/' + handle.fd), entry.file)) throw Error('image_path_changed');
    } else {
      handle = await fs.promises.open(entry.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const opened = await handle.stat({ bigint: true }), current = fs.lstatSync(entry.file, { bigint: true });
      if (!documentImagePath(grant.file, relative) || opened.dev !== current.dev || opened.ino !== current.ino) throw Error('image_path_changed');
    }
    const stat = await handle.stat();
    const currentRoot = fs.statSync(grant.file, { bigint: true });
    if (grant.rootIdentity !== currentRoot.dev + ':' + currentRoot.ino || !stat.isFile() || stat.nlink !== 1 || stat.size > 20 * 1024 * 1024) throw Error('image_unavailable');
    res.writeHead(200, { ...SECURITY_HEADERS, ...corsHeaders(req), 'content-type': entry.type,
      'content-length': stat.size, 'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      'content-disposition': 'inline' });
    if (req.method === 'HEAD' || !stat.size) { await handle.close(); handle = null; return res.end(); }
    const stream = handle.createReadStream();
    handle = null;
    res.on('close', () => stream.destroy());
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } catch {
    if (res.headersSent) res.destroy();
    else res.writeHead(404, SECURITY_HEADERS).end();
  } finally {
    directory?.close();
    await handle?.close().catch(() => {});
  }
}
