export const taskWrites = new Set(['submit_task', 'create_task', 'start_task', 'cancel_task', 'reconcile_task', 'retry_task', 'approve_task']);
const pick = (row, keys) => Object.fromEntries(keys.filter(key => row[key] !== undefined && (row[key] !== '' || key === 'window_id'))
  .map(key => [key, row[key]]));
const taskKeys = [
  'task_id', 'app', 'project', 'project_scope', 'window_id', 'thread_id', 'transport', 'state', 'updated',
  'fresh', 'state_source', 'state_observed_at', 'archived', 'timed_out',
  'native_message_id', 'native_turn_id', 'native_queue_id', 'native_queued', 'native_result_id', 'native_generation_id',
  'pending', 'approval_blocker', 'approval_response', 'approval_initialization', 'setting_feedback',
  'cancel_requested', 'cancel_operation_id', 'cancel_waiting', 'cancel_acknowledged', 'waiting_reason', 'next_action', 'next_action_kind',
  'operation_id', 'dispatch_operation_id', 'start_operation_id', 'sessionRoute', 'reason',
  'error', 'native_error', 'note', 'hint', 'candidates',
];

function taskView(task) {
  const result = pick(task, taskKeys);
  if (result.next_action && !result.next_action_kind)
    result.next_action_kind = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(task.state) || task.archived ? 'advisory' : 'guidance';
  return result;
}

export function presentReceipt(row, detail) {
  const { id: operation_id, name: operation, hash, device, task_id, result, ...fields } = row;
  const state_source = row.original_receipt ? 'reconciled_operation_receipt' : 'operation_receipt';
  const base = { operation_id, operation, state_source, fresh: false, ...fields };
  const id = task_id || result?.task_id;
  let snapshot = result;
  if (result?.task_id) {
    snapshot = detail || !taskWrites.has(operation) ? { ...result } : taskView(result);
    // An operation snapshot is historical and has the same task identity as its receipt.
    delete snapshot.task_id;
    delete snapshot.state_source;
    delete snapshot.fresh;
    if (!detail && snapshot.operation_id === operation_id) delete snapshot.operation_id;
    if (!detail && snapshot.dispatch_operation_id === operation_id) delete snapshot.dispatch_operation_id;
  }
  return { ...base, ...(id && { task_id: id }), result: snapshot,
    ...(detail && { hash }),
    ...(row.state === 'UNKNOWN' && { waiting_reason: 'operation_outcome_unconfirmed',
      next_action: id ? 'get_task' : 'operation_status' }) };
}

export function presentResult(action, data, detail) {
  if (detail) return data;
  if (action === 'get_task') return taskView(data);
  if (action === 'list_tasks') {
    return { ...data, tasks: data.tasks.map(task => {
      const { state_source, fresh, ...summary } = taskView(task);
      return summary;
    }) };
  }
  if (action === 'read_session' && Array.isArray(data.messages)
      && data.history_status !== 'unavailable' && !data.preview_only) {
    const { text, last, ...history } = data;
    return history;
  }
  if (action === 'read_task_output' && data.state === 'COMPLETED' && typeof data.output === 'string' && data.progress === data.output) {
    const { progress, progress_at_limit, ...output } = data;
    return output;
  }
  return data;
}
