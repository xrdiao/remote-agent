import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DATA_DIR } from '../../../lib/auth.mjs';
import { insidePath } from '../../../lib/platform.mjs';
import { workspaceRoot } from '../../agent/task-workspace.mjs';
import { validName } from './posix.mjs';

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
export const transferError = code => new Error(code);
export const validTransferPath = value => typeof value === 'string' && value.length > 0 && value.length <= 4096
  && !/[\\\0]/.test(value) && !value.split('/').includes('..') && !/^(?:file:|[a-z][a-z\d+.-]*:\/\/)/i.test(value);
export const fileKey = stat => `${stat.dev}:${stat.ino}`;
export const fileStamp = stat => [fileKey(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
export const isTransferPartial = value => /^\.remote-agent-[a-f0-9-]{36}\.upload$/.test(value);
// Only Linux has the descriptor-relative path operations used below.
export const agentTransferSupported = (platform = process.platform) => platform === 'linux';

export function agentPath(input) {
  if (!agentTransferSupported()) throw transferError('transfer_platform_unsupported');
  if (!validTransferPath(input)) throw transferError('relative_path_required');
  const root = workspaceRoot();
  if (path.isAbsolute(input) && !insidePath(root, input)) throw transferError('workspace_escape');
  const relative = path.relative(root, path.resolve(root, input));
  if (!relative || !relative.split('/').every(validName)) throw transferError('relative_path_required');
  if (insidePath(DATA_DIR, path.join(root, relative)) || isTransferPartial(path.basename(relative)))
    throw transferError('ra_internal_data_cannot_be_shared');
  return { root, relative };
}

export function openAgentParent({ root, relative }, expectedParent, create = false) {
  if (workspaceRoot() !== root) throw transferError('workspace_root_changed');
  let fd, next;
  try {
    fd = fs.openSync(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    const parts = relative.split('/');
    if (!parts.every(validName)) throw transferError('relative_path_required');
    const name = parts.pop();
    let current = root;
    for (const segment of parts) {
      const anchor = '/proc/self/fd/' + fd;
      const child = anchor + '/' + segment;
      try { next = fs.openSync(child, O_RDONLY | O_DIRECTORY | O_NOFOLLOW); }
      catch (error) {
        if (error.code !== 'ENOENT' || !create || expectedParent) throw error;
        if (fs.realpathSync(anchor) !== current) throw transferError('workspace_path_changed');
        try { fs.mkdirSync(child, { mode: 0o700 }); }
        catch (mkdirError) { if (mkdirError.code !== 'EEXIST') throw mkdirError; }
        next = fs.openSync(child, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      }
      current = path.join(current, segment);
      fs.closeSync(fd);
      fd = next;
    }
    const identity = fileKey(fs.fstatSync(fd, { bigint: true }));
    if (expectedParent && identity !== expectedParent) throw transferError('workspace_path_changed');
    const dir = fd;
    return { fd: dir, identity, file: suffix => `/proc/self/fd/${dir}/${suffix ?? name}`, close: () => fs.closeSync(dir) };
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (['ENOTDIR', 'ELOOP'].includes(error.code)) throw transferError('symlink_or_invalid_path');
    if (error.code === 'ENOENT') throw transferError('path_not_found');
    throw error;
  }
}

export function statOptional(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function openRegular(file, { linked = false, write = false } = {}) {
  const handle = await fsp.open(file, (write ? fs.constants.O_RDWR : O_RDONLY) | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || !linked && stat.nlink !== 1n || stat.size > BigInt(Number.MAX_SAFE_INTEGER))
      throw transferError('regular_single_link_file_required');
    return { handle, stat };
  } catch (error) { await handle.close(); throw error; }
}

export async function hashTransferFile(handle, stat, { signal, check = () => {} } = {}) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  while (position < Number(stat.size)) {
    signal?.throwIfAborted();
    await check();
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, Number(stat.size) - position), position);
    if (!bytesRead) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  if (position !== Number(stat.size) || fileStamp(await handle.stat({ bigint: true })) !== fileStamp(stat))
    throw transferError('transfer_file_changed');
  return hash.digest('hex');
}
