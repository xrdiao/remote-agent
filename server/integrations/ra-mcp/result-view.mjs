import { publicErrorCode } from './errors.mjs';

export const taskWrites = new Set(['submit_task', 'create_task', 'start_task', 'cancel_task', 'reconcile_task', 'retry_task', 'approve_task']);
const pick = (row, keys) => Object.fromEntries(keys.filter(key => row[key] !== undefined && row[key] !== '' && row[key] !== null)
  .map(key => [key, row[key]]));
const taskKeys = ['task_id', 'app', 'project', 'state', 'updated', 'waiting_reason', 'next_action',
  'recovery', 'setting_feedback', 'archived'];
const statusKeys = [...taskKeys, 'project_scope', 'state_source', 'state_observed_at', 'approval_blocker', 'approval_response',
  'cancel_requested', 'cancel_waiting'];
const receiptKeys = [...taskKeys, 'project_scope', 'sessionRoute', 'reason', 'approval_initialization',
  'approval_response', 'cancel_requested'];

function errorView(row) {
  if (!row.error) return {};
  const error = publicErrorCode({ code: row.error });
  const note = row.note && publicErrorCode({ code: row.note });
  return { error, ...(note && note !== 'operation_failed' && note !== error && { reason: note }) };
}

function taskView(task, keys, { summary = false } = {}) {
  const result = { ...pick(task, keys), ...errorView(task) };
  if (task.pending) result.pending = summary ? pick(task.pending, ['id', 'kind']) : task.pending;
  return result;
}

export function presentReceipt(row, detail) {
  const { id: operation_id, name: operation, hash, device, task_id, result, ...fields } = row;
  const state_source = row.original_receipt ? 'reconciled_operation_receipt' : 'operation_receipt';
  const base = detail ? { operation_id, operation, state_source, ...fields, hash }
    : { operation_id, operation, state_source, ...pick(fields, ['state', 'at', 'completedAt', 'computer_id', 'device_id', 'hint', 'candidates']),
      ...errorView(fields) };
  const id = task_id || result?.task_id;
  let snapshot = result;
  if (result?.task_id) {
    snapshot = detail || !taskWrites.has(operation) ? { ...result } : taskView(result, receiptKeys);
    delete snapshot.task_id;
    delete snapshot.state_source;
    delete snapshot.fresh;
    if (!detail && snapshot.state === row.state) delete snapshot.state;
    if (!detail && snapshot.updated === row.completedAt) delete snapshot.updated;
  }
  if (operation === 'run_command' && result && (Number.isInteger(result.exit_code) || result.timed_out))
    snapshot = { ...result, process_state: result.timed_out ? 'timed_out' : result.exit_code === 0 ? 'succeeded' : 'failed' };
  if (!detail && snapshot?.native_error) {
    const { native_error, ...brief } = snapshot;
    snapshot = brief;
  }
  return { ...base, ...(id && { task_id: id }), ...(snapshot !== undefined && { result: snapshot }),
    ...(row.state === 'UNKNOWN' && !snapshot?.next_action && { waiting_reason: 'operation_outcome_unconfirmed',
      next_action: id ? 'get_task' : 'operation_status' }) };
}

export function presentResult(action, data, detail) {
  if (detail) return data;
  if (action === 'get_task') return taskView(data, statusKeys);
  if (action === 'list_tasks') {
    const { index_loaded_at, invalid_records, fresh, ...page } = data;
    return { ...page, tasks: page.tasks.map(task => taskView(task, taskKeys, { summary: true })) };
  }
  if (action === 'read_session' && Array.isArray(data.messages)
      && data.history_status !== 'unavailable' && !data.preview_only) {
    const { text, last, ...history } = data;
    return history;
  }
  if (action === 'read_task_output') {
    const { native_error, fresh, ...output } = data;
    if (output.state === 'COMPLETED' && typeof output.output === 'string' && output.progress === output.output) {
      delete output.progress;
      delete output.progress_at_limit;
    }
    return output;
  }
  return data;
}
