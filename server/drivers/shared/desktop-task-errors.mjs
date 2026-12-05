import { TaskAdapterError } from '../../integrations/ra-mcp/task-adapter.mjs';

const bindingMismatch = new Set([
  'binding_mismatch', 'native_window_context_changed', 'native_project_context_mismatch',
  'native_creation_identity_mismatch', 'native_session_directory_mismatch', 'task_project_mismatch',
  'native_cancel_project_mismatch', 'native_cancel_turn_changed', 'native_turn_changed',
  'native_receipt_task_mismatch', 'native_submission_receipt_mismatch',
]);
const unsupported = new Set(['native_operation_unsupported', 'native_permission_method_unsupported']);
const unavailable = new Set([
  'native_cdp_unavailable', 'codex_exact_native_window_unavailable', 'codex_backend_unavailable',
  'native_window_not_ready', 'native_catalog_not_ready', 'native_creation_adapter_unavailable',
  'native_selection_adapter_unavailable', 'native_submission_receipt_unavailable',
  'native_approval_adapter_unavailable', 'native_cancel_adapter_unavailable', 'native_permission_adapter_unavailable',
  'native_question_adapter_unavailable', 'native_queue_unavailable', 'native_permission_decision_unavailable',
]);

export function failDesktopTask(code, message) {
  const kind = bindingMismatch.has(code) ? 'binding_mismatch' : unsupported.has(code) ? 'unsupported'
    : unavailable.has(code) ? 'temporarily_unavailable' : 'definitely_not_applied';
  const error = new TaskAdapterError(kind, code);
  if (message) error.message = message;
  throw error;
}
