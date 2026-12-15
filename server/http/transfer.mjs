import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { zipFiles } from '../../lib/archive.mjs';
import { listDevices, needsTotp } from '../../lib/auth.mjs';
import { json, readBody, SECURITY_HEADERS, corsHeaders } from './static.mjs';
import { collisionPath } from '../../lib/file-actions.mjs';
import { IS_WIN, pathKey } from '../../lib/platform.mjs';
import { transferDigestBlockSize } from '../../lib/shared-rules.mjs';
import { verifyBodyDigest } from '../../lib/device-proof.mjs';
import { receiveUploadChunk, uploadBinding, uploadChunkStatus } from './transfer/resumable.mjs';
import { readCheckpoints, removeCheckpoint, transferDirectory, writeCheckpoint } from './transfer/checkpoints.mjs';
import { agentPath, fileStamp, hashTransferFile, openAgentParent, openRegular, statOptional, transferError } from './transfer/agent-path.mjs';

const downloadRecords = transferDirectory('downloads');
const downloads = new Map(readCheckpoints(downloadRecords, grant =>
  typeof grant.deviceId === 'string' && Number.isFinite(grant.expires) && typeof grant.name === 'string'
  && typeof grant.archive === 'boolean' && (grant.peer === undefined || typeof grant.peer === 'string')
  && Array.isArray(grant.files) && grant.files.length > 0 && grant.files.every(file => typeof file === 'string')
  && (grant.archive && grant.identity === undefined || Number.isSafeInteger(grant.identity?.size)
    && grant.identity.size >= 0 && typeof grant.identity.stamp === 'string')));
const downloadRetention = 30 * 60 * 1000;
const archivePath = ticket => path.join(downloadRecords, ticket + '.zip');
export const filePlatform = await import(IS_WIN ? './transfer/windows.mjs' : './transfer/posix.mjs');
const localPath = filePlatform.localPath;

async function existingDirectory(directory) {
  for (;;) {
    try {
      if ((await fsp.stat(directory)).isDirectory()) return directory;
      throw new Error('上传目标的上级路径不是目录');
    } catch (error) {
      if (error.code !== 'ENOENT' || path.dirname(directory) === directory) throw error;
      directory = path.dirname(directory);
    }
  }
}

async function* verifiedTransfer(req, source) {
  // SHA-256 over the concatenated SHA-256 hashes of fixed-size blocks.
  const digest = crypto.createHash('sha256');
  let block = crypto.createHash('sha256'), size = 0;
  for await (const chunk of source) {
    for (let offset = 0; offset < chunk.length;) {
      const count = Math.min(transferDigestBlockSize - size, chunk.length - offset);
      block.update(chunk.subarray(offset, offset + count));
      offset += count;
      size += count;
      if (size === transferDigestBlockSize) {
        digest.update(block.digest());
        block = crypto.createHash('sha256');
        size = 0;
      }
    }
    yield chunk;
  }
  if (size) digest.update(block.digest());
  verifyBodyDigest(req, digest.digest('base64url'));
}

function uploadDestination(directory, name, mode) {
  if (!['rename', 'replace', 'skip'].includes(mode)) throw Error('请选择同名文件的处理方式');
  return filePlatform.uploadPath(localPath(directory), name);
}

export function receiveTransferChunk({ deviceId, uploadId, directory, name, mode, total, offset, source, sourceKey }) {
  if (typeof sourceKey !== 'string' || !sourceKey) throw Error('缺少传输源记录');
  const destination = uploadDestination(directory, name, mode);
  return receiveUploadChunk({ deviceId, id: uploadId, destination, mode, total, offset, source, sourceKey, existingDirectory });
}

export function checkPeerUploadBinding(deviceId, { id, source, ticket, directory, name, mode }) {
  const destination = uploadDestination(directory, name, mode);
  const binding = uploadBinding(deviceId, id);
  if (!binding) return;
  if (binding.agent) throw Error('传输编号已绑定到其他文件');
  const [boundSource, boundTicket] = binding.sourceKey ? JSON.parse(binding.sourceKey) : [];
  if (boundSource !== source || boundTicket !== ticket || binding.destination !== destination || binding.mode !== mode)
    throw Error('传输编号已绑定到其他文件');
}

function saveDownload(ticket, grant, changes = {}) {
  const { timer, preparation, preparationError, ...record } = { ...grant, ...changes };
  writeCheckpoint(downloadRecords, ticket, record);
  Object.assign(grant, changes);
}

function scheduleDownloadExpiry(ticket, grant, delay = Math.max(0, grant.expires - Date.now())) {
  clearTimeout(grant.timer);
  grant.timer = setTimeout(async () => {
    await grant.preparation?.catch(() => {});
    if (grant.expires > Date.now()) return;
    downloads.delete(ticket);
    try {
      await fsp.rm(archivePath(ticket), { force: true });
      await fsp.rm(archivePath(ticket) + '.part', { force: true });
      removeCheckpoint(downloadRecords, ticket);
    } catch (error) { console.error('[transfer] 下载记录清理失败', error.code || error.message); }
  }, delay);
  grant.timer.unref();
}

for (const [ticket, grant] of downloads) scheduleDownloadExpiry(ticket, grant);

export function downloadGrant(ticket, peer, agentActor) {
  const grant = downloads.get(ticket);
  if (!grant || grant.peer !== peer || grant.agent?.actor !== agentActor || grant.expires <= Date.now()) return;
  const device = listDevices().find(device => device.id === grant.deviceId);
  if (!device || needsTotp(device)) return;
  if (peer && grant.expires - Date.now() < downloadRetention - 60 * 1000) {
    saveDownload(ticket, grant, { expires: Date.now() + downloadRetention });
    scheduleDownloadExpiry(ticket, grant);
  }
  return grant;
}

async function sealArchive(ticket, grant) {
  const file = archivePath(ticket), temporary = file + '.part';
  let identity;
  try { identity = await fileIdentity(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!identity) {
    try {
      const excludedDirectory = await fsp.realpath(downloadRecords);
      await pipeline(zipFiles(grant.files, false, excludedDirectory), fs.createWriteStream(temporary, { mode: 0o600 }));
      await fsp.rename(temporary, file);
      identity = await fileIdentity(file);
    } finally { await fsp.rm(temporary, { force: true }); }
  }
  saveDownload(ticket, grant, { identity });
}

function prepareArchive(ticket, grant) {
  if (!grant.preparation) {
    grant.preparation = sealArchive(ticket, grant);
    void grant.preparation.catch(error => { grant.preparationError = error; });
  }
  return grant.preparation;
}

export async function prepareTransferDownload(deviceId, paths, peer) {
  if (!Array.isArray(paths) || !paths.length) throw Error('请选择文件或文件夹');
  const files = [...new Map(paths.map(value => { const file = localPath(value); return [pathKey(file), file]; })).values()];
  const stats = await Promise.all(files.map(file => fsp.stat(file)));
  if (stats.some(s => !s.isFile() && !s.isDirectory())) throw Error('只能下载普通文件或文件夹');
  const archive = files.length > 1 || stats[0].isDirectory();
  const name = archive ? `RallyDeck-${new Date().toISOString().replace(/[:.]/g, '-')}.zip` : path.basename(files[0]);
  const ticket = crypto.randomUUID(), identity = archive ? undefined : await fileIdentity(files[0]);
  const grant = { files, archive, identity, name, deviceId, peer, expires: Date.now() + downloadRetention };
  saveDownload(ticket, grant);
  downloads.set(ticket, grant);
  scheduleDownloadExpiry(ticket, grant);
  if (archive) prepareArchive(ticket, grant);
  return { ticket, url: '/api/transfer/get/' + ticket, name, preparing: archive };
}

async function describeDownload(ticket, grant) {
  if (!grant.identity) {
    if (grant.preparationError) throw grant.preparationError;
    prepareArchive(ticket, grant);
    return { preparing: true };
  }
  const file = await openDownloadFile(ticket, grant);
  await file.close();
  return { name: grant.name, size: grant.identity.size, etag: identityEtag(grant.identity), archive: grant.archive };
}

export async function transferDownloadInfo(ticket, peer) {
  const grant = downloadGrant(ticket, peer);
  if (!grant) throw invalidDownload();
  return describeDownload(ticket, grant);
}

export async function readTransferRange(ticket, peer, offset, length) {
  const grant = downloadGrant(ticket, peer);
  if (!grant) throw invalidDownload();
  if (!grant.identity) throw Error('压缩包尚未准备完成');
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset > grant.identity.size - length)
    throw Error('下载范围无效');
  const file = await openDownloadFile(ticket, grant);
  try {
    const bytes = Buffer.allocUnsafe(length);
    for (let received = 0; received < length;) {
      const { bytesRead } = await file.read(bytes, received, length - received, offset + received);
      if (!bytesRead) throw changedDownload();
      received += bytesRead;
    }
    if (!await sameDownloadFile(file, grant.identity)) throw changedDownload();
    return bytes;
  } finally { await file.close(); }
}


export async function readAgentTransferSource(deviceId, peer, actor, read, authorized, signal, { binary = false } = {}) {
  const check = () => {
    signal?.throwIfAborted();
    if (!authorized() || !listDevices().some(device => device.id === deviceId && !needsTotp(device)))
      throw transferError('transfer_authorization_lost');
  };
  check();
  const { agent: phase, ticket, offset, length } = read;
  const previous = ticket && downloads.get(ticket);
  const grant = previous && downloadGrant(ticket, peer, actor);
  if (previous && (!grant || grant.deviceId !== deviceId)) throw transferError('transfer_ticket_unavailable');
  if (phase === 'data' && !grant) throw transferError('transfer_ticket_unavailable');
  const input = phase === 'data' ? grant.agent.location : agentPath(read.path);
  if (grant && (input.root !== grant.agent.location.root || input.relative !== grant.agent.location.relative))
    throw transferError('transfer_source_changed');
  let parent;
  try {
    parent = openAgentParent(input, grant?.agent.parent);
    const { handle, stat } = await openRegular(parent.file());
    try {
      const size = Number(stat.size), stamp = fileStamp(stat), etag = identityEtag({ stamp });
      if (grant && stamp !== grant.identity.stamp || read.etag && read.etag !== etag)
        throw transferError('transfer_source_changed');
      const verify = async () => {
        check();
        const current = openAgentParent(input, parent.identity);
        try {
          const target = statOptional(current.file());
          if (!target || fileStamp(target) !== stamp || fileStamp(await handle.stat({ bigint: true })) !== stamp)
            throw transferError('transfer_source_changed');
        } finally { current.close(); }
        check();
      };
      if (phase === 'probe') {
        await verify();
        return { size, etag, path: path.join(input.root, input.relative) };
      }
      if (offset !== undefined) {
        if (offset > size - length) throw transferError('transfer_invalid_range');
        const bytes = Buffer.allocUnsafe(length);
        for (let received = 0; received < length;) {
          const { bytesRead } = await handle.read(bytes, received, length - received, offset + received);
          if (!bytesRead) throw transferError('transfer_source_changed');
          received += bytesRead;
        }
        await verify();
        return { bytes: binary ? bytes : bytes.toString('base64'), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
      }
      const sha256 = grant?.agent.sha256 ?? await hashTransferFile(handle, stat, { signal, check });
      await verify();
      if (!grant) {
        if (downloads.has(ticket)) throw transferError('transfer_ticket_unavailable');
        const record = { deviceId, peer, archive: false, name: path.basename(input.relative), files: [path.join(input.root, input.relative)],
          identity: { size, stamp }, expires: Date.now() + downloadRetention,
          agent: { actor, location: input, parent: parent.identity, sha256 } };
        saveDownload(ticket, record);
        downloads.set(ticket, record);
        scheduleDownloadExpiry(ticket, record);
      }
      return { size, etag, sha256 };
    } finally { await handle.close(); }
  } catch (error) {
    if (error.code === 'ENOENT' || error.message === 'path_not_found')
      throw transferError(phase === 'probe' ? 'transfer_source_not_found' : 'transfer_source_changed');
    if (error.code === 'ELOOP') throw transferError(phase === 'probe' ? 'symlink_or_invalid_path' : 'transfer_source_changed');
    if (['EACCES', 'EPERM'].includes(error.code)) throw transferError('permission_denied');
    throw error;
  } finally { parent?.close(); }
}

export async function transferApi(req, res, route, device) {
  const query = new URL(req.url, 'http://localhost').searchParams;
  let temporary = '';
  try {
    if (route === '/api/transfer/list' && req.method === 'GET') {
      const browsing = query.get('browse') === '1', location = filePlatform.directoryLocation(query), directory = location.path;
      if (location.atRoots) return json(req, res, 200, { ...location, entries: location.roots.map(root => ({ name: root, path: root, directory: true, selectable: true })) });
      if (browsing && (await fsp.stat(directory)).isFile()) return json(req, res, 200, { file: directory });
      const entries = await fsp.readdir(directory, { withFileTypes: true });
      const entryRow = async entry => {
        const file = filePlatform.joinPath(directory, entry.name);
        try {
          const stat = await fsp.stat(file);
          return { name: entry.name, path: file, directory: stat.isDirectory(), size: stat.size, link: entry.isSymbolicLink(), selectable: stat.isDirectory() || stat.isFile() };
        } catch { return { name: entry.name, path: file, selectable: false }; }
      };
      const rows = [];
      for (let offset = 0; offset < entries.length; offset += 32)
        rows.push(...await Promise.all(entries.slice(offset, offset + 32).map(entryRow)));
      rows.sort((a, b) => Number(!!b.directory) - Number(!!a.directory) || a.name.localeCompare(b.name));
      return json(req, res, 200, { ...location, entries: rows });
    }
    if (route === '/api/transfer/preview' && req.method === 'GET') {
      const file = localPath(query.get('path')), stat = await fsp.stat(file);
      const info = { name: path.basename(file), path: file, root: path.parse(file).root, size: stat.size };
      const { buildFilePreview } = await import('../file-preview.mjs');
      const body = await buildFilePreview({ path: file, size: stat.size }, device.id, () => query.get('theme') === 'light' ? 'light-plus' : 'dark-plus');
      return json(req, res, 200, { ...info, ...body });
    }
    if (route === '/api/transfer/download' && req.method === 'POST') {
      const { paths } = JSON.parse(await readBody(req, 1024 * 1024));
      return json(req, res, 200, await prepareTransferDownload(device.id, paths));
    }
    if (route === '/api/transfer/download' && req.method === 'GET') {
      const ticket = query.get('ticket'), grant = downloadGrant(ticket);
      if (!grant || grant.deviceId !== device.id) throw invalidDownload();
      return json(req, res, 200, await describeDownload(ticket, grant));
    }
    if (route === '/api/transfer/upload' && req.method === 'GET' && query.has('uploadId'))
      return json(req, res, 200, uploadChunkStatus(device.id, query.get('uploadId')));
    if (route === '/api/transfer/upload' && req.method === 'POST') {
      const mode = query.get('mode');
      const destination = uploadDestination(query.get('directory'), query.get('name') || '', mode);
      if (query.has('uploadId')) {
        if (query.has('kind')) throw Error('上传分块参数无效');
        const result = await receiveUploadChunk({ source: req, contentLength: req.headers['content-length'], deviceId: device.id,
          id: query.get('uploadId'), total: query.get('total'), offset: query.get('offset'), destination, mode,
          existingDirectory, verify: source => verifiedTransfer(req, source) });
        return json(req, res, 200, result);
      }
      if (query.get('kind') === 'directory') {
        for await (const chunk of verifiedTransfer(req, req)) if (chunk.length) throw Error('目录上传不接受文件内容');
        await fsp.mkdir(destination, { recursive: true });
        return json(req, res, 200, { path: destination, size: 0 });
      }
      temporary = path.join(await existingDirectory(path.dirname(destination)), '.remote-agent-' + crypto.randomUUID() + '.upload');
      await pipeline(req, source => verifiedTransfer(req, source), fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
      let target = destination;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const original = target;
      let suffix = 1;
      while (mode !== 'replace') {
        try {
          const handle = await fsp.open(target, 'wx');
          await handle.close();
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          if (mode === 'skip') {
            await fsp.unlink(temporary);
            return json(req, res, 200, { skipped: true, path: target });
          }
          target = collisionPath(original, suffix++);
        }
      }
      try {
        await fsp.rename(temporary, target);
        temporary = '';
      } catch (error) {
        if (mode !== 'replace') await fsp.unlink(target).catch(() => {});
        throw error;
      }
      return json(req, res, 200, { path: target, size: (await fsp.stat(target)).size });
    }
    return json(req, res, 404, { error: 'not found' });
  } catch (error) {
    if (temporary) await fsp.unlink(temporary).catch(() => {});
    if (!res.destroyed) return json(req, res, error.status || 400, { error: error.message });
  }
}

const identityEtag = identity => '"' + crypto.createHash('sha256').update(identity.stamp).digest('hex') + '"';
const invalidDownload = () => Object.assign(Error('下载链接已过期或设备授权失效，请重新选择下载'), { status: 401 });
const changedDownload = () => Object.assign(Error('源文件已变化，请重新选择下载'), { status: 409 });
const sameDownloadFile = async (file, identity) => fileStamp(await file.stat({ bigint: true })) === identity.stamp;

async function fileIdentity(file) {
  const stat = await fsp.stat(file, { bigint: true });
  if (!stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('下载文件不可用');
  return { size: Number(stat.size), stamp: fileStamp(stat) };
}

async function openDownloadFile(ticket, grant) {
  const file = await fsp.open(grant.archive ? archivePath(ticket) : grant.files[0], 'r');
  try {
    if (!await sameDownloadFile(file, grant.identity)) throw changedDownload();
    return file;
  } catch (error) { await file.close(); throw error; }
}

function byteRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || !size || !match[1] && !match[2]) return null;
  if (match.slice(1).some(value => value && !Number.isSafeInteger(Number(value)))) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end ? { start, end } : null;
}

async function serveFileDownload(req, res, ticket, grant, headers) {
  const file = await openDownloadFile(ticket, grant);
  let stream;
  try {
    const { size } = grant.identity, etag = identityEtag(grant.identity);
    const partial = req.headers.range && (!req.headers['if-range'] || req.headers['if-range'] === etag);
    const range = partial ? byteRange(req.headers.range, size) : { start: 0, end: size - 1 };
    if (!range) { res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` }).end(); return; }
    const { start, end } = range;
    res.writeHead(partial ? 206 : 200, { ...headers, 'accept-ranges': 'bytes', etag, 'content-length': end - start + 1,
      ...(partial ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) });
    if (!size) { res.end(); return; }
    stream = file.createReadStream({ start, end, autoClose: false });
    await pipeline(stream, async function* (source) {
      let last;
      for await (const chunk of source) { if (last) yield last; last = chunk; }
      if (!await sameDownloadFile(file, grant.identity)) throw changedDownload();
      if (last) yield last;
    }, res);
  } finally { stream?.destroy(); await file.close(); }
}

export async function serveTransfer(req, res, ticket) {
  try {
    const grant = downloadGrant(ticket);
    if (!grant) throw invalidDownload();
    if (grant.archive && !grant.identity) await prepareArchive(ticket, grant);
    const headers = { ...SECURITY_HEADERS, ...corsHeaders(req), 'content-type': grant.archive ? 'application/zip' : 'application/octet-stream', 'content-disposition': `attachment; filename="download${grant.archive ? '.zip' : ''}"; filename*=UTF-8''${encodeURIComponent(grant.name).replace(/'/g, '%27')}` };
    return await serveFileDownload(req, res, ticket, grant, headers);
  } catch (error) {
    if (res.headersSent) res.destroy(error);
    else json(req, res, error.status || 400, { error: error.message });
  }
}
