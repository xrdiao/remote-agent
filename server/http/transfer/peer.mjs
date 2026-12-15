import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { computerId } from '../../../lib/auth.mjs';
import { HUB_TRANSFER_BLOCK, validComputerId, validOperationId } from '../../hub/protocol.mjs';
import { json, readJson } from '../static.mjs';
import { checkPeerUploadBinding, prepareTransferDownload, receiveTransferChunk } from '../transfer.mjs';
import { uploadBinding, uploadChunkStatus } from './resumable.mjs';

const active = new Map(), paused = new Map();

function transferKey(device, id) { return `${device.id}:${id}`; }

export function runningPeerTransfer(device, id) {
  return active.get(transferKey(device, id));
}

export function runPeerTransfer(device, job, copy) {
  const key = transferKey(device, job.id);
  if (active.has(key) || active.size >= 4) return false;
  active.set(key, job);
  job.done = Promise.resolve().then(copy).finally(() => active.delete(key));
  return true;
}

function transferStatus(device, id) {
  const key = transferKey(device, id), running = active.get(key), failure = paused.get(key);
  const binding = uploadBinding(device.id, id);
  if (running?.agent || binding?.agent) return null;
  const { offset, result } = uploadChunkStatus(device.id, id);
  if (!running && !failure && !binding?.sourceKey) return null;
  return { id, status: result ? 'done' : running ? 'running' : 'paused', offset,
    total: result?.size ?? running?.total ?? failure?.total, result, error: failure?.error };
}

export async function* readPeerBlocks(read, offset, end, invalid = '源电脑分块校验失败，请继续原传输', window) {
  const pending = [];
  let next = offset;
  const parallel = window?.parallel ?? 1;
  while (offset < end) {
    while (pending.length < parallel && next < end) {
      const start = next, length = Math.min(window?.limit || HUB_TRANSFER_BLOCK, end - start);
      const outcome = Promise.resolve().then(() => read(start, length)).then(data => ({ data }), error => ({ error }));
      pending.push({ length, outcome });
      next += length;
    }
    const { length, outcome } = pending.shift();
    const { data, error } = await outcome;
    if (error) {
      const unavailable = ['source_offline', 'source_transfer_unsupported', 'source_connection_changed',
        'receiver_hub_disconnected', 'receiver_connection_changed', 'receiver_authority_unconfirmed']
        .includes(error.diagnostic?.cause ?? error.transferCause);
      if (!window || unavailable || error.message !== 'transfer_source_unavailable' || length <= 32 * 1024) throw error;
      await Promise.all(pending.map(block => block.outcome));
      pending.length = 0;
      next = offset;
      window.limit = Math.max(32 * 1024, Math.floor(length / 2));
      continue;
    }
    const bytes = Buffer.isBuffer(data?.bytes) ? data.bytes : typeof data?.bytes === 'string' && Buffer.from(data.bytes, 'base64');
    if (!bytes || bytes.length !== length || createHash('sha256').update(bytes).digest('hex') !== data.sha256)
      throw Error(invalid);
    yield bytes;
    offset += length;
  }
}

async function copyPeerFile(hub, device, job) {
  const { id: uploadId, source, ticket, directory, name, mode } = job;
  const state = uploadChunkStatus(device.id, uploadId);
  if (state.result) return;
  let info;
  do {
    info = await hub.readTransfer(device, source, { ticket });
    if (info?.preparing) await delay(1000, undefined, { ref: false });
  } while (info?.preparing);
  if (!info || info.name !== name || !Number.isSafeInteger(info.size) || info.size < 0
      || typeof info.etag !== 'string' || state.offset > info.size) throw Error('源电脑传输信息不匹配');
  const total = job.total = info.size;
  const sourceKey = JSON.stringify([source, ticket, info.etag]);
  let { offset, chunkSize } = state;
  do {
    const end = Math.min(total, offset + chunkSize);
    const next = await receiveTransferChunk({ deviceId: device.id, uploadId, directory, name, mode,
      total, offset, source: readPeerBlocks((offset, length) => hub.readTransfer(device, source, { ticket, offset, length }), offset, end), sourceKey });
    if (next.result) return;
    if (next.offset !== end || end === offset) throw Error('目标电脑未确认当前传输偏移');
    offset = next.offset;
  } while (offset <= total);
}

export async function peerTransferApi(req, res, route, device, getPairedHub) {
  try {
    if (route === '/api/transfer/peer' && req.method === 'GET') {
      const id = new URL(req.url, 'http://localhost').searchParams.get('id');
      if (!validOperationId(id)) throw Error('传输编号无效');
      const result = transferStatus(device, id);
      return json(req, res, result ? 200 : 404, result || { error: '尚未保存此传输的进度' });
    }
    if (req.method !== 'POST') return json(req, res, 405, { error: '不支持该传输请求' });
    const hub = await getPairedHub();
    const input = await readJson(req);
    const peer = route.endsWith('/peer-source') ? input?.target : input?.source;
    if (!validComputerId(peer) || peer === computerId() || !hub.canTransfer(device, peer))
      return json(req, res, 403, { error: '两台已配对的电脑须连接同一 Hub 并启用操控' });
    if (route.endsWith('/peer-source')) return json(req, res, 200, await prepareTransferDownload(device.id, input.paths, peer));
    const { id, source, ticket, directory, name, mode } = input;
    if (!validOperationId(id) || !validOperationId(ticket) || typeof directory !== 'string' || !directory
        || typeof name !== 'string' || !name || /[/\\]/.test(name) || !['rename', 'replace', 'skip'].includes(mode))
      throw Error('传输编号、文件名或目标目录无效');
    const job = { id, source, ticket, directory, name, mode };
    checkPeerUploadBinding(device.id, job);
    const key = transferKey(device, id), bound = active.get(key) || paused.get(key)?.job;
    if (bound && ['source', 'ticket', 'directory', 'name', 'mode'].some(field => bound[field] !== job[field]))
      return json(req, res, 409, { error: '传输编号已绑定到其他文件或目录' });
    const previous = transferStatus(device, id);
    if (previous?.status === 'done') return json(req, res, 200, previous);
    const running = active.get(key);
    if (!running) {
      if (!runPeerTransfer(device, job, () => copyPeerFile(hub, device, job).catch(error => {
        if (paused.size >= 128) paused.delete(paused.keys().next().value);
        paused.set(key, { job, total: job.total, error: error.message });
      }))) return json(req, res, 409, { error: '正在传输的文件过多，请稍后继续' });
      paused.delete(key);
    }
    return json(req, res, 202, transferStatus(device, id));
  } catch (error) { return json(req, res, 400, { error: error.message }); }
}
