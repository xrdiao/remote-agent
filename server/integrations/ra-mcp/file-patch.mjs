import { IS_WIN } from '../../../lib/platform.mjs';
import * as local from '../chatgpt/local-files.mjs';
import { rangeFileLimit } from './file-reads.mjs';
import { windowsFileOperation, windowsFileRoot } from './platform/windows-secure-files.mjs';
import { workspaceRoot } from './workspace.mjs';

export function patchWorkspaceFile({ path, old_text, new_text, expected_sha256 }) {
  if (!old_text.isWellFormed()) throw Error('invalid_old_text');
  if (!new_text.isWellFormed()) throw Error('invalid_new_text');
  if (IS_WIN) return windowsFileOperation('patch', windowsFileRoot(), path, new_text, expected_sha256, { old_text });
  const root = workspaceRoot();
  const { text, sha256 } = local.readFile(root, path, rangeFileLimit);
  if (sha256 !== expected_sha256) throw Error('expected_sha256_mismatch');
  const start = text.indexOf(old_text);
  if (start === -1) throw Error('patch_text_not_found');
  if (text.indexOf(old_text, start + 1) !== -1) throw Error('patch_text_ambiguous');
  const next = text.slice(0, start) + new_text + text.slice(start + old_text.length);
  return local.writeFile(root, path, next, expected_sha256, undefined, rangeFileLimit);
}
