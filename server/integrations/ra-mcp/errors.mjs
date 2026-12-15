import { computerHints } from '../../visual/computer-contract.mjs';
import { definitions } from './schemas.mjs';
import { publicErrorCode as sharedErrorCode } from '../../agent/operation-errors.mjs';

const mcpCodes = new Set([...Object.keys(computerHints), 'stop_unknown', 'dispatch_not_found', 'dispatch_not_active', 'dispatch_abandoned',
  'task_not_unknown', 'worker_result_already_recorded', 'worker_failure_circuit_open', 'worker_dispatch_already_retried','gate_not_found', 'gate_subject_not_found', 'gate_subject_closed', 'gate_pending',
  'human_answer_required', 'answer_conflict', 'invalid_gate_answer', 'invalid_gate', 'invalid_gate_selector', 'parent_not_found', 'invalid_include_capacity', 'invalid_exclude_glob', 'invalid_old_text', 'invalid_new_text',
   'file_lease_held', 'file_lease_not_found', 'invalid_lease_file_path', 'invalid_file_lease_ttl',
  'invalid_task_isolation', 'invalid_task_isolation_scope', 'invalid_isolation_target_branch',
  'invalid_isolation_base', 'isolation_target_branch_required', 'isolation_repository_required',
  'isolation_workspace_unavailable', 'isolation_workspace_creation_failed', 'isolated_task_requires_new_submission',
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
