import { mcpOperationUuid } from './schemas.mjs';

// Retired names are advisory only. Never translate a legacy write into an execution.
const replacements = new Map([
  ['list_agents', 'list_app_capabilities'],
  ['list_dispatch_capacity', 'list_app_capabilities'],
  ['read_task_diagnostics', 'get_task'],
  ['list_task_unknown_sources', 'list_tasks'],
  ['read_session_summary', 'read_session'],
  ['read_session_setting', 'read_session'],
  ['read_session_queue', 'read_session'],
  ['list_session_actions', 'read_session'],
  ['create_task', 'submit_task'],
  ['start_task', 'get_task'],
  ['reconcile_task', 'get_task'],
  ['reconcile_operation', 'operation_status'],
]);

export function retiredAction(action, params = {}) {
  const replacement = replacements.get(action);
  if (!replacement) return;
  const original = params?.operation_id ?? params?.target_operation_id;
  // Never replay caller-controlled arguments, secrets, or a former mutation.
  const task = params?.task_id;
  const valid = value => typeof value === 'string' && mcpOperationUuid.test(value);
  const next = valid(original) ? { action: 'operation_status', params: { operation_id: original } }
    : valid(task) && replacement === 'get_task' ? { action: 'get_task', params: { task_id: task } }
    : { action: 'describe', params: { action: replacement } };
  return { status: 'retired', action, replacement,
    hint: 'No action was executed. Read the replacement guide. For an earlier write, recover the original operation or task before deciding whether to submit any new work.',
    next_call: { name: 'ra_read', arguments: next } };
}

export const pendingCallback = Object.freeze({
  callback_available: 'unknown', callback_reason: 'host_subscription_unconfirmed',
});

export function callbackDelivery(pull, id) {
  return pull ? {
    callback_available: false, callback_reason: 'pull_only',
    next_call: { name: 'ra_read', arguments: { action: 'pull_events', params: { id, wait_ms: 25000 } } },
  } : { callback_available: true, callback_reason: 'webhook_verified' };
}

export function orchestrationHint(action) {
  if (typeof action === 'string' && action.startsWith('gate_'))
    return 'Create with task_id or work_id. Use gate_id alone to check or answer an indexed gate. The first answer stands. Human escalations need a paired operator reply.';
  if (typeof action === 'string' && action.startsWith('mail_'))
    return 'The authenticated principal already has an inbox. Keep the same node for waiting and receipt recovery.';
  if (action === 'worker_result') return 'Use the original task and dispatch IDs. Report completion even when the result contains findings.';
  if (action === 'task_abandon') return 'Use the IDs of an owned UNKNOWN dispatch. This releases occupancy without proving process exit.';
  if (action === 'release_file') return 'Use lease_id with a new client_request_id. Include the original node if the Hub has no route.';
  if (action === 'lease_file')
    return 'Use the original project and relative path. Save and patch still require expected_sha256.';
}
