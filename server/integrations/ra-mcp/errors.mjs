import { definitions } from './schemas.mjs';
import { publicErrorCode as sharedErrorCode } from '../../agent/operation-errors.mjs';

const mcpCodes = new Set(['parent_not_found', 'invalid_include_capacity', 'invalid_exclude_glob', 'invalid_old_text', 'invalid_new_text',
  'patch_text_not_found', 'patch_text_ambiguous', 'path_not_directory', 'native_approval_mode_unsupported', 'unsupported_tool_action']);
const parameterCodes = new Set(definitions.flatMap(({ inputSchema }) =>
  Object.keys(inputSchema.properties).map(name => 'invalid_' + name)).concat('invalid_op', 'invalid_session_policy', 'invalid_continue_task_id'));
const filesystemCodes = { ENOTDIR: 'path_not_directory', ENAMETOOLONG: 'invalid_path', EISDIR: 'regular_single_link_file_required',
  ELOOP: 'symlink_or_invalid_path', EROFS: 'permission_denied', ENOSPC: 'disk_space_required' };

export function publicErrorCode(error) {
  for (const code of [error?.code, error?.message]) if (mcpCodes.has(code) || parameterCodes.has(code)) return code;
  if (Object.hasOwn(filesystemCodes, error?.code)) return filesystemCodes[error.code];
  return sharedErrorCode(error);
}

export const fail = (code, status = 400) => Object.assign(new Error(code), { status });
