const taskWrites = new Set(['submit_task', 'create_task', 'start_task', 'cancel_task', 'reconcile_task', 'retry_task', 'approve_task']);
const views = new Set(['get_task', 'list_tasks', 'operation_status', 'read_session', 'read_task_output',
  'list_dispatch_capacity', ...taskWrites]);

export const resultViewSchema = { type: 'string', enum: ['agent', 'full'],
  description: 'Agent result for normal use. Omit or use full for the legacy detail.' };
export const hasResultView = action => views.has(action);

export function agentQueryDefaults(action, params) {
  return action === 'list_tasks' ? { view: 'summary', include_capacity: true, order: 'attention', ...params } : params;
}

const pick = (row, keys) => Object.fromEntries(keys.filter(key => row[key] !== undefined && row[key] !== '')
  .map(key => [key, row[key]]));
const taskKeys = [
  'task_id', 'app', 'project', 'window_id', 'thread_id', 'transport', 'state', 'updated',
  'fresh', 'state_source', 'state_observed_at', 'archived', 'timed_out',
  'native_message_id', 'native_turn_id', 'native_queue_id',
  'pending', 'approval_blocker', 'approval_response', 'approval_initialization', 'setting_feedback',
  'cancel_requested', 'cancel_operation_id', 'waiting_reason', 'next_action', 'next_action_kind',
  'operation_id', 'dispatch_operation_id', 'start_operation_id', 'sessionRoute', 'reason',
  'error', 'native_error', 'hint', 'candidates',
];

function taskView(task) {
  const result = pick(task, taskKeys);
  if (result.next_action && !result.next_action_kind)
    result.next_action_kind = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(task.state) || task.archived ? 'advisory' : 'guidance';
  return result;
}

function capacityView(rows) {
  return rows.map(({ available, ...row }) => ({
    ...pick(row, ['app', 'limit', 'in_use', 'complete', 'unknown_in_use', 'observed_at']),
    remaining_slots: available,
  }));
}

function receiptView(row) {
  // Diagnostics and follow-up of other operation types already have their own contract.
  if (!taskWrites.has(row.name) || !row.state || !(row.operation_id || row.id)) return row;
  const { result, original_receipt } = row;
  const operation_id = row.operation_id || row.id;
  const summary = {
    operation_id, operation: row.name, state: row.state,
    state_source: original_receipt ? 'reconciled_operation_receipt' : 'operation_receipt',
    ...pick(row, ['error', 'hint', 'candidates', 'setting_feedback', 'command_summary', 'waiting_reason']),
    ...(original_receipt && { original_receipt }),
  };
  const task = result?.task_id ? taskView(result) : undefined;
  if (task) {
    // An operation snapshot does not stand in for the current task ledger.
    delete task.state_source;
    delete task.fresh;
    if (task.operation_id === operation_id) delete task.operation_id;
    if (task.dispatch_operation_id === operation_id) delete task.dispatch_operation_id;
    summary.task = task;
  } else if (row.task_id) summary.task = { task_id: row.task_id };
  if (summary.task) summary.follow_up = 'get_task';
  else if (row.next_action) summary.follow_up = row.next_action;
  return summary;
}

export function agentResult(action, data) {
  if (!data || typeof data !== 'object') return data;
  if (action === 'get_task' && data.task_id && data.state) return taskView(data);
  if (action === 'operation_status') return receiptView(data.id && !data.operation_id
    ? { ...data, operation_id: data.id } : data);
  if (taskWrites.has(action)) return receiptView(data);
  if (action === 'read_session' && Array.isArray(data.messages)
      && data.history_status !== 'unavailable' && !data.preview_only) {
    const { text, last, ...history } = data;
    // Some providers also return the latest excerpt beyond the selected history page.
    // The full view retains those excerpts independently; this view represents the page.
    return history;
  }
  if (action === 'read_task_output' && data.state === 'COMPLETED' && typeof data.output === 'string' && data.progress === data.output) {
    const { progress, progress_at_limit, ...output } = data;
    return output;
  }
  if (action === 'list_tasks' || action === 'list_dispatch_capacity') {
    return {
      ...data,
      ...(Array.isArray(data.tasks) && { tasks: data.tasks.map(task => taskView({ state_source: 'task_ledger', fresh: false, ...task })) }),
      ...(Array.isArray(data.capacity) && { capacity: capacityView(data.capacity), capacity_kind: 'dispatch_slots' }),
    };
  }
  return data;
}

export function agentResultPacket(action, packet) {
  const decoded = packet?.structuredContent ?? (packet?.content?.length === 1 && packet.content[0].type === 'text'
    ? parseObject(packet.content[0].text) : undefined);
  const projected = agentResult(action, decoded);
  if (!projected || projected === decoded) return packet;
  return { ...packet, structuredContent: projected, content: [{ type: 'text', text: JSON.stringify(projected) }] };
}

function parseObject(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}
