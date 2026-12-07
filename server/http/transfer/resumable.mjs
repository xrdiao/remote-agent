import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { collisionPath } from '../../../lib/file-actions.mjs';
import { isTransferPartial } from './agent-path.mjs';
import { discardAgentPartial, receiveAgentChunk } from './agent-upload.mjs';
import { readCheckpoints, removeCheckpoint, transferDirectory, writeCheckpoint } from './checkpoints.mjs';

const records = transferDirectory('uploads');
const uploads = new Map(readCheckpoints(records, upload =>
  typeof upload.deviceId === 'string' && typeof upload.destination === 'string'
  && Number.isFinite(upload.expires) && Number.isSafeInteger(upload.total) && upload.total >= 0
  && Number.isSafeInteger(upload.offset) && upload.offset >= 0 && upload.offset <= upload.total
  && ['rename', 'replace', 'skip'].includes(upload.mode)
  && (upload.temporary === undefined || typeof upload.temporary === 'string')
  && (upload.file === undefined || typeof upload.file === 'string' && typeof upload.temporary === 'string'
    && (upload.agent || typeof upload.expectedParent === 'string'))
  && (!upload.agent || typeof upload.agent.ticket === 'string' && typeof upload.agent.parent === 'string'
    && typeof upload.agent.location?.root === 'string' && typeof upload.agent.location?.relative === 'string'
    && (upload.temporary === undefined || isTransferPartial(upload.temporary)))
  && (!upload.result || typeof upload.result.path === 'string' && upload.result.size === upload.total)));
const terminal = upload => upload.result || ['FAILED', 'CANCELLED'].includes(upload.agent?.state);
const activeUploads = new Set([...uploads.values()].filter(upload => !terminal(upload)));
const chunkSize = 8 * 1024 * 1024;
const retention = 30 * 60 * 1000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fingerprint = stat => `${stat.dev}:${stat.ino}`;

function uploadKey(deviceId, id) {
  if (!uuid.test(id || '')) throw Error('上传编号无效');
  return `${deviceId}-${id}`;
}

export function uploadChunkStatus(deviceId, id, { agent = false } = {}) {
  const upload = uploads.get(uploadKey(deviceId, id));
  if (upload && Boolean(upload.agent) !== agent) return { resumable: true, chunkSize, offset: 0, result: null };
  return { resumable: true, chunkSize, offset: upload?.offset ?? 0, result: upload?.result || null };
}

export function uploadBinding(deviceId, id) {
  return uploads.get(uploadKey(deviceId, id));
}

function checkpoint(key, upload, changes) {
  const { timer, busy, ...record } = { ...upload, ...changes };
  writeCheckpoint(records, key, record, { durable: Boolean(upload.agent) });
  Object.assign(upload, changes);
}

async function statFile(file) {
  try { return await fsp.lstat(file, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function removePartial(upload) {
  if (upload.agent) return discardAgentPartial(upload);
  if (!upload.temporary) return;
  const stat = await statFile(upload.temporary);
  if (stat?.isFile() && (upload.file ? fingerprint(stat) === upload.file : stat.size === 0n)) await fsp.unlink(upload.temporary);
}

function scheduleExpiry(key, upload, delay = Math.max(0, upload.expires - Date.now())) {
  clearTimeout(upload.timer);
  upload.timer = setTimeout(async () => {
    if (upload.busy) { scheduleExpiry(key, upload, retention); return; }
    upload.busy = true;
    try {
      await removePartial(upload).catch(error => {
        if (!upload.agent) throw error;
        console.error('[transfer] 上传临时文件清理失败', error.code || error.message);
      });
      removeCheckpoint(records, key);
    }
    catch (error) { console.error('[transfer] 上传记录清理失败', error.code || error.message); }
    finally { uploads.delete(key); activeUploads.delete(upload); }
  }, delay);
  upload.timer.unref();
}

for (const [key, upload] of uploads) {
  scheduleExpiry(key, upload);
  if (terminal(upload)) void removePartial(upload).catch(() => {});
}

function sizeOf(value) {
  const text = String(value ?? ''), size = Number(text);
  if (!/^\d{1,16}$/.test(text) || !Number.isSafeInteger(size)) throw Error('上传文件大小或偏移无效');
  return size;
}

async function* checkedLength(source, expected) {
  let length = 0;
  for await (const chunk of source) {
    length += chunk.length;
    if (length > expected) throw Error('上传分块超出声明大小');
    yield chunk;
  }
  if (length !== expected) throw Error('上传分块未接收完整');
}

async function checkTemporary(upload) {
  const stat = await statFile(upload.temporary);
  if (!stat?.isFile() || fingerprint(stat) !== upload.file || stat.size < BigInt(upload.offset)) throw Error('临时文件已变化，无法续传');
  if (stat.size > BigInt(upload.offset)) await fsp.truncate(upload.temporary, upload.offset);
}

async function preparePartial(key, upload, parent, existingDirectory) {
  if (!upload.temporary) {
    const base = await existingDirectory(parent);
    const directory = await fsp.realpath(base);
    checkpoint(key, upload, {
      expectedParent: path.join(directory, path.relative(base, parent)),
      temporary: path.join(directory, `.remote-agent-${randomUUID()}.upload`),
    });
  }
  if (!upload.file) {
    let stat = await statFile(upload.temporary);
    if (!stat) {
      const handle = await fsp.open(upload.temporary, 'wx', 0o600);
      try { stat = await handle.stat({ bigint: true }); }
      finally { await handle.close(); }
    }
    if (!stat.isFile() || stat.size !== 0n) throw Error('临时文件已变化，无法续传');
    checkpoint(key, upload, { file: fingerprint(stat) });
  }
  const target = await fsp.realpath(await existingDirectory(parent));
  const expected = await existingDirectory(upload.expectedParent);
  if (path.relative(expected, target) !== '') throw Error('目标目录已变化，无法续传');
  await checkTemporary(upload);
}

async function publishUpload(key, upload, parent) {
  await fsp.mkdir(parent, { recursive: true });
  const resolved = await fsp.realpath(parent);
  if (path.relative(upload.expectedParent, resolved) !== '') throw Error('目标目录已变化，未发布文件');
  const destination = path.join(resolved, path.basename(upload.destination));
  let suffix = upload.suffix ?? 0, result;
  for (;;) {
    const target = suffix ? collisionPath(destination, suffix) : destination;
    if (upload.suffix !== suffix) checkpoint(key, upload, { suffix });
    const stat = await statFile(target);
    if (stat && fingerprint(stat) === upload.file) { result = { path: target }; break; }
    if (stat && upload.mode === 'skip') { result = { path: target, skipped: true }; break; }
    if (stat && upload.mode === 'rename') { suffix++; continue; }
    await checkTemporary(upload);
    if (upload.mode === 'replace') await fsp.rename(upload.temporary, target);
    else {
      try { await fsp.link(upload.temporary, target); }
      catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    }
    result = { path: target };
    break;
  }
  checkpoint(key, upload, { result: { ...result, size: upload.total } });
  activeUploads.delete(upload);
  await removePartial(upload).catch(() => {});
}

function createUpload(key, record) {
  if (activeUploads.size >= 128 || [...activeUploads].filter(item => item.deviceId === record.deviceId).length >= 8)
    throw Error(record.agent ? 'transfer_busy' : '待续传文件过多，请完成当前传输后重试');
  uploads.set(key, record);
  activeUploads.add(record);
  return record;
}

export function reserveAgentUpload(deviceId, id, { destination, total, sourceKey, agent }) {
  const key = uploadKey(deviceId, id);
  const prior = uploads.get(key);
  if (prior && (!prior.agent || prior.sourceKey !== sourceKey)) throw Error('operation_id_conflict');
  if (prior) return prior;
  const upload = createUpload(key, { deviceId, destination, total, mode: 'replace', offset: 0, sourceKey, agent });
  try { checkpoint(key, upload, { expires: Date.now() + retention }); }
  catch (error) { uploads.delete(key); activeUploads.delete(upload); throw error; }
  scheduleExpiry(key, upload);
  return upload;
}

export async function updateAgentUpload(deviceId, id, changes) {
  const key = uploadKey(deviceId, id), upload = uploads.get(key);
  if (!upload?.agent || upload.result) return;
  checkpoint(key, upload, { agent: { ...upload.agent, ...changes } });
  if (terminal(upload)) {
    activeUploads.delete(upload);
    await removePartial(upload).catch(error => console.warn('[transfer] temporary cleanup', error.code || error.message));
  }
}

export async function receiveUploadChunk({ source, verify, contentLength, deviceId, id, total, offset, destination, mode, sourceKey, existingDirectory, agent }) {
  const key = uploadKey(deviceId, id);
  total = sizeOf(total); offset = sizeOf(offset);
  if (offset > total) throw Error('上传分块参数无效');
  const length = Math.min(chunkSize, total - offset);
  if (contentLength !== undefined && Number(contentLength) !== length) throw Error('上传分块大小无效');
  const parent = path.dirname(destination);
  let upload = uploads.get(key);
  if (upload && (Boolean(upload.agent) !== Boolean(agent) || upload.destination !== destination || upload.total !== total || upload.mode !== mode || upload.sourceKey !== sourceKey))
    throw Error('上传编号已绑定到其他文件');
  if (!upload) {
    if (offset !== 0) throw Error('续传记录已失效，请重新读取上传进度');
    if (agent) throw Error('transfer_not_found');
    upload = createUpload(key, { destination, total, mode, sourceKey, deviceId, offset: 0 });
  }
  if (upload.busy) throw Error('此文件已有分块正在上传');
  if (offset !== upload.offset || upload.result) {
    source.resume?.();
    return uploadChunkStatus(deviceId, id, { agent: Boolean(agent) });
  }
  upload.busy = true;
  try {
    scheduleExpiry(key, upload, retention);
    checkpoint(key, upload, { expires: Date.now() + retention });
    const bytes = checkedLength(verify ? verify(source) : source, length);
    if (agent) {
      if (terminal(upload)) return uploadChunkStatus(deviceId, id, { agent: true });
      await receiveAgentChunk(upload, bytes, changes => checkpoint(key, upload, changes), agent);
      if (upload.result) {
        activeUploads.delete(upload);
        await removePartial(upload).catch(() => {});
      }
      return uploadChunkStatus(deviceId, id, { agent: true });
    }
    if (length || !upload.file) await preparePartial(key, upload, parent, existingDirectory);
    if (length) {
      try {
        await pipeline(bytes, fs.createWriteStream(upload.temporary, { flags: 'r+', start: offset }));
        checkpoint(key, upload, { offset: offset + length });
      } catch (error) {
        await fsp.truncate(upload.temporary, offset);
        throw error;
      }
    } else {
      for await (const _chunk of bytes) { /* Verify the signed empty checkpoint. */ }
    }
    if (upload.offset === total) await publishUpload(key, upload, parent);
    return uploadChunkStatus(deviceId, id);
  } finally { upload.busy = false; }
}
