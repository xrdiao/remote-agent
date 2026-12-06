import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const fail = (code, status) => Object.assign(new Error(code), { code, status });
const unknownWrite = () => Object.assign(fail('write_outcome_unknown', 502), { outcomeUnknown: true });
export const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function readTextBytes(file, max, { singleLink = true } = {}) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || singleLink && st.nlink !== 1) throw fail('regular_single_link_file_required', 403);
    if (st.size > max) throw fail('file_too_large', 413);
    const data = Buffer.allocUnsafe(st.size + 1);
    let size = 0;
    while (size < data.length) {
      const count = fs.readSync(fd, data, size, data.length - size, null);
      if (!count) break;
      size += count;
    }
    const end = fs.fstatSync(fd);
    if (size > max) throw fail('file_too_large', 413);
    if (size !== end.size || st.size !== end.size || st.mtimeMs !== end.mtimeMs || st.ctimeMs !== end.ctimeMs)
      throw fail('file_changed_during_read', 409);
    const bytes = data.subarray(0, size);
    let text;
    try { text = decoder.decode(bytes); } catch { throw fail('utf8_text_only', 415); }
    if (text.includes('\0')) throw fail('utf8_text_only', 415);
    return { bytes, text, sha256: digest(bytes), st };
  } finally {
    fs.closeSync(fd);
  }
}

function textBuffer(text, max) {
  const data = Buffer.from(text, 'utf8');
  if (data.length > max || text.includes('\0') || decoder.decode(data) !== text)
    throw fail('invalid_or_oversized_utf8', 413);
  return data;
}

// Resolve again immediately before publishing. The caller owns its path and
// authorization checks. An external writer can still race the final rename.
export function writeVersionedText(resolve, text, { expected, max, creating = false, singleLink = true, publishFile } = {}) {
  const data = textBuffer(text, max), file = resolve();
  const previous = creating ? null : readTextBytes(file, max, { singleLink });
  if (expected !== undefined && previous && previous.sha256 !== expected) throw fail('expected_sha256_mismatch', 409);
  const tmp = path.join(path.dirname(file), '.ra-write-' + crypto.randomUUID() + '.tmp');
  const mode = previous ? previous.st.mode & (singleLink ? 0o777 : 0o7777) : 0o600;
  let fd, published = false;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data);
    if (!singleLink && previous) fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (resolve() !== file) throw fail('workspace_path_changed', 409);
    if (previous) {
      const current = readTextBytes(file, max, { singleLink });
      if (current.sha256 !== previous.sha256 || current.st.ino !== previous.st.ino || current.st.dev !== previous.st.dev)
        throw fail('file_changed_before_write', 409);
    }
    if (publishFile) publishFile(tmp, file, creating);
    else if (creating) fs.linkSync(tmp, file); // EEXIST never overwrites the existing path.
    else fs.renameSync(tmp, file);
    published = true;
    if (!publishFile && process.platform !== 'win32') {
      const parent = fs.openSync(path.dirname(file), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    }
    return { size: data.length, sha256: digest(data) };
  } catch (error) {
    if (published) throw unknownWrite();
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); }
    catch (error) {
      if (error.code !== 'ENOENT') throw published ? unknownWrite() : error;
    }
  }
}
