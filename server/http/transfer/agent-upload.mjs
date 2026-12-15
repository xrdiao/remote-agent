import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileKey, fileStamp, hashTransferFile, openAgentParent, openRegular, statOptional, transferError } from './agent-path.mjs';

export function openAgentDestination(location, expectedParent) {
  try { return openAgentParent(location, expectedParent); }
  catch (error) {
    if (error.message === 'path_not_found') throw transferError('transfer_destination_parent_not_found');
    throw error;
  }
}

export async function inspectAgentDestination(location, expected, check, signal) {
  const parent = openAgentDestination(location);
  try {
    const stat = statOptional(parent.file());
    if (expected === undefined) {
      if (stat) throw transferError('file_already_exists');
      return parent.identity;
    }
    if (!stat) throw transferError('expected_sha256_mismatch');
    if (!stat.isFile() || stat.nlink !== 1n) throw transferError('regular_single_link_file_required');
    const { handle, stat: opened } = await openRegular(parent.file());
    try {
      if (await hashTransferFile(handle, opened, { signal, check }) !== expected
          || fileStamp(opened) !== fileStamp(stat)) throw transferError('expected_sha256_mismatch');
      return parent.identity;
    } finally { await handle.close(); }
  } finally { parent.close(); }
}

const openParent = upload => openAgentDestination(upload.agent.location, upload.agent.parent);
const sameNode = (stat, key) => stat?.isFile() && fileKey(stat) === key;

export async function discardAgentPartial(upload) {
  if (!upload.file || !upload.temporary) return;
  const parent = openParent(upload);
  try {
    const file = parent.file(upload.temporary);
    if (sameNode(statOptional(file), upload.file)) fs.unlinkSync(file);
  } finally { parent.close(); }
}

export async function receiveAgentChunk(upload, bytes, update, { check, signal, checkSource, sha256 }) {
  const parent = openParent(upload);
  try {
    await check();
    if (upload.agent.phase === 'publishing') {
      // The prior rename/link might have succeeded. Confirm only our inode.
      if (!sameNode(statOptional(parent.file()), upload.file)) throw transferError('write_outcome_unknown');
      const { handle, stat } = await openRegular(parent.file(), { linked: true });
      try {
        if (!sameNode(stat, upload.file) || Number(stat.size) !== upload.total
            || await hashTransferFile(handle, stat, { check, signal }) !== sha256)
          throw transferError('write_outcome_unknown');
      } finally { await handle.close(); }
      update({ result: { path: upload.destination, size: upload.total, sha256 } });
      return;
    }
    if (!upload.temporary) update({ temporary: `.remote-agent-${randomUUID()}.upload` });
    const temporary = parent.file(upload.temporary);
    if (!upload.file) {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {
        const identity = fileKey(fs.fstatSync(fd, { bigint: true }));
        try { update({ file: identity }); }
        catch (error) {
          if (sameNode(statOptional(temporary), identity)) fs.unlinkSync(temporary);
          throw error;
        }
      } finally { fs.closeSync(fd); }
    }
    const { handle, stat } = await openRegular(temporary, { write: true });
    try {
      if (!sameNode(stat, upload.file) || stat.size < BigInt(upload.offset))
        throw transferError('transfer_file_changed');
      const start = upload.offset;
      let offset = start;
      try {
        if (stat.size > BigInt(offset)) await handle.truncate(offset);
        for await (const block of bytes) {
          await check();
          for (let index = 0; index < block.length;) {
            const { bytesWritten } = await handle.write(block, index, block.length - index, offset);
            if (!bytesWritten) throw transferError('transfer_io_failed');
            index += bytesWritten;
            offset += bytesWritten;
          }
        }
        await check();
        await handle.sync();
        update({ offset });
      } catch (error) {
        await handle.truncate(start);
        throw error;
      }
      if (upload.offset !== upload.total) return;
      const partial = await handle.stat({ bigint: true });
      if (partial.size !== BigInt(upload.total) || await hashTransferFile(handle, partial, { check, signal }) !== sha256)
        throw transferError('transfer_digest_mismatch');

      let previous, mode;
      if (upload.agent.expected !== undefined) {
        let target;
        try { target = await openRegular(parent.file()); }
        catch (error) {
          if (error.code === 'ENOENT') throw transferError('expected_sha256_mismatch');
          throw error;
        }
        try {
          if (await hashTransferFile(target.handle, target.stat, { check, signal }) !== upload.agent.expected)
            throw transferError('expected_sha256_mismatch');
          previous = fileStamp(target.stat);
          mode = Number(target.stat.mode & 0o777n);
        } finally { await target.handle.close(); }
      }
      await checkSource();
      await check();
      const destination = openParent(upload);
      try {
        const owned = statOptional(destination.file(upload.temporary));
        if (!sameNode(owned, upload.file) || owned.nlink !== 1n || fileStamp(owned) !== fileStamp(partial))
          throw transferError('transfer_file_changed');
        if (mode !== undefined) {
          fs.fchmodSync(handle.fd, mode);
          fs.fsyncSync(handle.fd);
        }
        update({ agent: { ...upload.agent, phase: 'publishing', sha256 } });
        const target = statOptional(destination.file());
        if (previous ? !target || fileStamp(target) !== previous : target) {
          update({ agent: { ...upload.agent, phase: undefined } });
          throw transferError(previous ? 'expected_sha256_mismatch' : 'file_already_exists');
        }
        if (previous) fs.renameSync(destination.file(upload.temporary), destination.file());
        else fs.linkSync(destination.file(upload.temporary), destination.file());
        const published = statOptional(destination.file());
        if (!sameNode(published, upload.file) || published.size !== BigInt(upload.total))
          throw transferError('write_outcome_unknown');
        fs.fsyncSync(destination.fd);
        update({ result: { path: upload.destination, size: upload.total, sha256 } });
      } catch (error) {
        // link is atomic no-overwrite. EEXIST proves it did not publish.
        if (error.code === 'EEXIST') {
          update({ agent: { ...upload.agent, phase: undefined } });
          throw transferError('file_already_exists');
        }
        throw error;
      } finally { destination.close(); }
    } finally { await handle.close(); }
  } finally { parent.close(); }
}
