import { conversationMessages } from './session-summary.mjs';
import { callbackDelivery } from './action-guidance.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { nativeSettingValue } from '../../agent/setting-feedback.mjs';
import { publicErrorCode } from './errors.mjs';
import { appDecisionView, hostAgentsView, hostSessionsView, omitObservationDetails } from './capability-query.mjs';
import { settled } from '../../core/protocol.mjs';

import { actionPolicy, taskReceiptActions } from './schemas.mjs';

export { taskReceiptActions as taskWrites };
const pick = (row, keys) => Object.fromEntries(keys.filter(key => row[key] !== undefined && row[key] !== '' && row[key] !== null)
  .map(key => [key, row[key]]));
const taskKeys = ['task_id', 'dispatch_id', 'worker_result', 'worker_native_state', 'worker_task_status', 'worker_abandoned_at', 'result_evidence', 'app', 'project', 'state', 'phase', 'retry_of', 'updated', 'waiting_reason', 'next_action',
  'recovery', 'setting_feedback', 'archived'];
const statusKeys = [...taskKeys, 'worker_health', 'gate_pending', 'approval_policy', 'isolated_workspace', 'integration', 'project_scope', 'state_source', 'state_observed_at', 'approval_blocker', 'approval_response',
  'cancel_requested', 'cancel_waiting', 'next_call', 'fresh', 'freshness_reason', 'suggested_wait_ms', 'timed_out', 'output_preview', 'kernel_available'];
const taskSummaryKeys = statusKeys.filter(key => key !== 'state_source' && key !== 'state_observed_at');
const receiptKeys = [...taskKeys, 'isolated_workspace', 'integration', 'project_scope', 'sessionRoute', 'reason', 'approval_initialization',
  'approval_response', 'cancel_requested'];

function errorView(row) {
  if (!row.error) return {};
  const error = publicErrorCode({ code: row.error });
  const note = row.note && publicErrorCode({ code: row.note });
  return { error, ...(typeof row.hint === 'string' && { hint: row.hint }), ...(note && note !== 'operation_failed' && note !== error && { reason: note }) };
}

function pendingView(pending) {
  if (pending.kind !== 'permission') return pending;
  const view = { ...pending };
  // ACP uses the same tool title for both fields, sometimes a whole JSON document.
  if (typeof view.permission === 'string' && view.action === view.permission) delete view.action;
  // Codex bounds scope independently. Never discard the full request if it
  // contains approval parameters the shorter view did not capture.
  if (typeof view.scope === 'string' && typeof view.permissionKey === 'string') {
    try {
      if (JSON.stringify(JSON.parse(view.permissionKey).params) === view.scope) delete view.permissionKey;
    } catch { /* Keep unrecognised native evidence intact. */ }
  }
  return view;
}

function taskView(task, keys, { summary = false, detail = false } = {}) {
  const result = { ...pick(task, keys), ...errorView(task) };
  if (!detail && result.project_scope === result.project) delete result.project_scope;
  if (!detail && canObserveTask(task)) {
    delete result.suggested_wait_ms;
    if (result.next_action === 'await_task_update') delete result.next_action;
  }
  if (task.pending) result.pending = summary ? pick(task.pending, ['id', 'kind']) : detail ? task.pending : pendingView(task.pending);
  return result;
}

const taskDecisionDetails = [...statusKeys, 'thread_id', 'window_id', 'transport', 'native_turn_id', 'native_message_id',
  'native_request_id', 'native_generation_id', 'native_queue_id', 'native_queued', 'dispatch_operation_id', 'sessionRoute', 'native_route_reason',
  'model', 'effort', 'fast', 'approval_initialization', 'inference', 'model_evidence', 'mode', 'archived', 'cancel_operation_id',
  'cancel_acknowledged', 'cancel_native_turn_id', 'cancel_deadline_at', 'cancelled', 'native_result_id'];

function taskDetails(task) {
  const result = taskView(task, taskDecisionDetails, { detail: true });
  if (task.dispatch_boundary?.phase) result.dispatch_boundary = pick(task.dispatch_boundary,
    ['phase', 'at', 'thread_id', 'message_id']);
  if (Object.hasOwn(task, 'pending') && task.pending === null) result.pending = null;
  if (typeof task.native_error === 'string') {
    result.native_error = task.native_error.slice(0, 400).toWellFormed();
    if (result.native_error.length < task.native_error.length) result.native_error_truncated = true;
  }
  return result;
}

function settingsView(data) {
  if (data?.kind !== 'fast' || !Array.isArray(data.items) || !Array.isArray(data.fast?.items)) return data;
  const { items, ...fast } = data.fast;
  const nativeItems = items.map(item => ({ ...item, value: item.value ?? nativeSettingValue(item) }));
  return isDeepStrictEqual(data.items, nativeItems) ? { ...data, fast } : data;
}

export function retryGuidance(subject) {
  const { task_id, state, missing_report } = subject ?? {};
  const [reason, hint] = state === 'CANCELLED'
    ? ['native_cancelled', 'The native turn was interrupted after dispatch. Cancellation does not undo side effects. Check the original output and files before submitting any remaining work as a new task.']
    : missing_report ? ['worker_report_missing', 'Native execution completed without a worker report. Verify the original output and artifacts before deciding whether more work is needed.']
    : state === 'COMPLETED' ? ['already_completed', 'The original task completed. Check its output before submitting a new goal.']
    : state === 'UNKNOWN' ? ['outcome_unconfirmed', 'The original execution is unconfirmed. Verify its identity and output before any new submission.']
    : ['retry_not_eligible', 'Inspect the original task. Only failed work or a cancellation before native dispatch is eligible for retry.'];
  return { reason, hint, ...(state && { original_state: state }),
    ...(task_id && { original_task_id: task_id, next_call: { name: 'ra_read', arguments: { action: 'get_task', params: { task_id } } } }) };
}

// Core also uses COMPLETED for synchronous writes. On MCP, keep that word
// for tasks, and leave acknowledgements and transfer progress untouched.
const synchronousWrites = new Set(['gate_create','gate_resolve','lease_file','release_file','mail_send','mail_read','mail_ack']);
function operationState(receipt) {
  return receipt.state === 'COMPLETED' && synchronousWrites.has(receipt.operation ?? receipt.name)
    ? { ...receipt, state: 'SUCCEEDED' } : receipt;
}

export function presentReceipt(row, detail) {
  row = operationState(row);
  const { id: operation_id, name: operation, hash, device, owner, kernel_rollback, task_id, result, current_task,
    observed_receipt, current_transfer, retry_subject, ...fields } = row;
  const state_source = row.original_receipt ? 'reconciled_operation_receipt' : 'operation_receipt';
  const displayed = row.state === 'STARTED' ? { ...fields, state: 'UNKNOWN', error: 'unconfirmed_outcome' } : fields;
  const base = detail ? { operation_id, operation, state_source, ...displayed }
    : { operation_id, operation, state_source, ...pick(displayed, ['state', 'computer_id', 'hint', 'candidates', 'original_receipt', 'setting_feedback', 'kernel_available', 'timed_out']),
      ...errorView(displayed) };
  const id = task_id || result?.task_id;
  let snapshot = result;
  const { receipt } = actionPolicy(operation);
  if (receipt === 'settings') snapshot = settingsView(result);
  if (result?.task_id) {
    snapshot = receipt !== 'task' ? { ...result }
      : detail ? taskDetails(result) : taskView(result, receiptKeys);
    delete snapshot.task_id;
    delete snapshot.state_source;
    delete snapshot.fresh;
    if (!detail && snapshot.state === row.state) delete snapshot.state;
    if (!detail && receipt === 'task' && result.pending && isDeepStrictEqual(result.pending, current_task?.pending))
      delete snapshot.pending;
    if (!detail && snapshot.updated === row.completedAt) delete snapshot.updated;
  }
  if (operation?.startsWith('mail_')) {
    const count = row.unread_count ?? result?.unread_count;
    if (count !== undefined) base.unread_count = count;
    if (result?.unread_count !== undefined) {
      const { unread_count, ...batch } = result;
      snapshot = batch;
    }
  }
  if (receipt === 'process' && result) {
    const { exit_code, exit_signal, timed_out } = result;
    snapshot = { tracking_scope: 'shell', ...result };
    if (Number.isInteger(exit_code) || exit_signal || timed_out)
      snapshot.process_state = timed_out ? 'timed_out' : exit_code === 0 ? 'succeeded' : 'failed';
    if (timed_out) snapshot.hint = (result.shell_exited_before_timeout === true
      ? 'The shell exited before the deadline, but its output pipes stayed open and RD attempted to stop the process tree. '
      : 'The command timed out and RD attempted to stop its process tree. ')
      + 'Check application-owned status for the original run. Use open_terminal for future long commands.';
  }
  if (!detail && snapshot?.native_error) {
    const { native_error, ...brief } = snapshot;
    snapshot = brief;
  }
  if (!detail && operation === 'transfer_file' && current_transfer) snapshot = undefined;
  const transfer = !detail && current_transfer
    ? pick(current_transfer, ['state', 'offset', 'total', 'sha256', 'error', 'diagnostic']) : current_transfer;
  if (!detail && transfer && current_transfer.transfer_id !== operation_id)
    transfer.transfer_id = current_transfer.transfer_id;
  if (!detail && transfer && transfer.error === base.error) delete transfer.error;
  const canResume = operation === 'transfer_file' && current_transfer &&
    (current_transfer.state === 'PAUSED' || current_transfer.state === 'UNKNOWN' && Number.isSafeInteger(current_transfer.offset));
  const resume = canResume && current_transfer.state === 'PAUSED' && Number.isSafeInteger(current_transfer.diagnostic?.at)
    ? { name: 'ra_control', arguments: { action: 'manage_transfer', params: {
      op: 'resume', transfer_id: current_transfer.transfer_id,
      client_request_id: 'resume-transfer-' + current_transfer.transfer_id + '-' + current_transfer.diagnostic.at,
    } } } : undefined;
  return { ...base,
    ...(operation === 'retry_task' && displayed.error === 'task_retry_not_safe' && retryGuidance(retry_subject)),
    ...(!detail && operation === 'transfer_file' && displayed.diagnostic && { diagnostic: displayed.diagnostic }),
    ...(operation === 'update_event_subscription' && result?.id && result.refresh_before && callbackDelivery(true, result.id)),
    ...(id && { task_id: id }), ...(snapshot !== undefined && { result: snapshot }),
    ...(resume && { next_call: resume }),
    ...(displayed.state === 'FAILED' && ['fusion_submit', 'fusion_update'].includes(operation)
      && snapshot?.next_call && { next_call: snapshot.next_call }),
    ...(operation === 'submit_task' && displayed.error === 'native_task_scope_unsupported' && (result?.app || current_task?.app)
      && { next_call: { name: 'ra_read', arguments: { action: 'list_app_capabilities',
        params: { app: result?.app || current_task?.app, detail: true } } } }),
    ...(current_task && { current_task: detail ? taskDetails(current_task) : taskView(current_task, taskSummaryKeys) }),
    ...(transfer && { current_transfer: transfer }),
    ...(observed_receipt && { observed_receipt }),
    ...(canResume ? { next_action: 'resume_transfer',
      hint: 'Call manage_transfer with op=resume, the original transfer_id and a new client_request_id.' }
      : displayed.state === 'UNKNOWN' && !snapshot?.next_action && { waiting_reason: 'operation_outcome_unconfirmed',
        next_action: id ? 'get_task' : operation === 'send_message' && snapshot?.request_id === operation_id
          ? 'operation_status' : 'review_unconfirmed_operation' }) };
}

export function presentResult(action, data, detail, selection = {}) {
  const { projection } = actionPolicy(action);
  if (projection === 'session' && data.kind === 'fast') data = settingsView(data);
  if (projection === 'task') return taskObservationView(data, detail);
  if (projection === 'taskPage' && detail) return { ...data, tasks: data.tasks.map(taskDetails) };
  if (projection === 'hostResources') {
    const {computer_id, name, hardware, observed_at:at, dispatch_activity} = data;
    if (selection.view === 'resources') return {computer_id, name, observed_at:at, hardware};
    if (selection.view === 'occupancy') return {computer_id, name,
      ...(dispatch_activity ? {dispatch_activity} : {partial:true, reason:'dispatch_activity_unavailable'})};
    if (detail) return { ...data, ...hostAgentsView(data, true, selection) };
    const { agents, observed_at, sessions, ...host } = data;
    return { ...host, ...hostAgentsView(data, false, selection), sessions: hostSessionsView(sessions, false) };
  }
  if (detail) return data;
  if (projection === 'appCapabilities') {
    const { apps, pending_windows, sessions, ...catalog } = data;
    const entries = Object.entries(apps);
    const visible = selection.app || selection.include_sessions ? entries : entries.filter(([, row]) =>
      row.available !== false || row.session_count > 0 || row.service_available === true);
    const omitted = entries.length - visible.length;
    return { ...catalog, ...(omitted && { unavailable_agent_count: omitted }), apps: Object.fromEntries(visible.map(([app, row]) => [app, appDecisionView(row)])),
      ...(sessions && { sessions: sessions.map(omitObservationDetails) }) };
  }
  if (projection === 'sessionPage') return { ...data, sessions: data.sessions.map(omitObservationDetails) };
  if (projection === 'taskPage') {
    const { index_loaded_at, invalid_records, fresh, state_source, observed_at, capacity, ...page } = data;
    return { ...page, ...(capacity && { capacity: capacity.map(omitObservationDetails) }),
      tasks: page.tasks.map(task => taskView(task, taskKeys, { summary: true })) };
  }
  if (projection === 'session') {
    const session = omitObservationDetails(data);
    if (!Array.isArray(data.messages) || data.history_status === 'unavailable' || data.preview_only) return session;
    const { text, last, ...history } = session;
    return { ...history, messages: conversationMessages(history.messages) };
  }
  if (projection === 'taskOutput') {
    const { native_error, fresh, state_source, ...output } = data;
    if (output.state === 'COMPLETED' && typeof output.output === 'string' && output.progress === output.output) {
      delete output.progress;
      delete output.progress_at_limit;
    }
    return output;
  }
  return data;
}

function taskObservationView(task, detail) {
  const view = detail ? taskDetails(task) : taskView(task, taskSummaryKeys);
  if (!settled.has(task.state)) {
    delete view.output_preview;
    if (!detail && canObserveTask(task)) {
      delete view.updated;
      if (view.worker_health?.phase === 'watching') delete view.worker_health;
      if (view.worker_result) view.worker_result = pick(view.worker_result, ['status', 'source']);
    }
    return view;
  }
  const preview = view.output_preview;
  if (!preview) return view;
  if (preview.truncated || preview.stored_at_limit || view.next_action === 'read_task_output' ||
      !preview.available && task.progress) {
    view.next_call ??= { name: 'ra_read', arguments: { action: 'read_task_output', params: { task_id: view.task_id } } };
  }
  if (!detail && preview.truncated) {
    const { preview: text, ...reference } = preview;
    view.output_preview = reference;
  }
  return view;
}

const observations = new Set(['if_version', 'wait_ms', 'observed_at', 'state_observed_at', 'index_loaded_at', 'timed_out']);
const liveTaskStates = new Set(['RUNNING', 'ACKNOWLEDGED', 'STARTING', 'CREATED', 'SUBMITTING', 'QUEUED', 'WAITING']);

export const canObserveTask = task => liveTaskStates.has(task?.state) && !task.pending && !task.gate_pending && !task.archived;
export const canObserveReceipt = receipt => receipt?.current_transfer
  ? receipt.current_transfer.state === 'RUNNING'
  : receipt?.name === 'feedback' && receipt.result?.feedback_id
    ? !['resolved', 'maintainer_unconfigured'].includes(receipt.result.processing_state)
    : canObserveTask(receipt?.current_task);

export function observationCall(action, reference, wait_ms, version, detail) {
  return { name: 'ra_read', arguments: { action, params: { ...reference, wait_ms,
    ...(version && { if_version: version }), ...(detail && { detail: true }) } } };
}

function taskDecision(data) {
  const { updated, fresh, freshness_reason, state_source, worker_health, worker_result, cancel_waiting, suggested_wait_ms,
    next_action, next_call, ...decision } = data;
  return { ...decision,
    ...(!['get_task', 'await_task_update'].includes(next_action) && { next_action }),
    ...(next_call && { next_call }),
    ...(worker_health && worker_health.phase !== 'watching' && {
      worker_health: pick(worker_health, ['phase', 'reason', 'nudges', 'delivery']),
    }),
    ...(worker_result && {
      worker_result: settled.has(data.state) ? worker_result : pick(worker_result, ['status', 'source']),
    }),
    ...(cancel_waiting && { cancel_waiting: pick(cancel_waiting, ['reason', 'state']) }),
  };
}

export function conditionalResult(action, data, params) {
  if (!actionPolicy(action).versioned) return data;
  const receipt = action === 'operation_status';
  const versionedData = action === 'get_task' ? taskDecision(data) : data;
  const version = createHash('sha256').update(JSON.stringify([action, receipt ? null : params, versionedData],
    (key, value) => observations.has(key) ? undefined : value)).digest('hex');
  if (params.if_version !== version || data.partial ||
      (!receipt && action !== 'get_task' && data.timed_out) || data.history_status === 'unavailable')
    return { ...data, version };
  return { version, unchanged: true,
    ...pick(data, receipt || action === 'get_task' ? ['operation_id', 'task_id', 'state', 'timed_out']
      : ['task_id', 'state', 'state_source', 'state_observed_at', 'fresh', 'observed_at', 'timed_out']) };
}
