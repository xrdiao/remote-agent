import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { workerReportView } from '../../lib/mcp-tool-result.mjs';
import { textFromBytes } from '../../lib/versioned-text.mjs';
import { IS_WIN, insidePath as inside } from '../../lib/platform.mjs';
import { matchesStoredWindowsProject, windowsProjectPath } from '../../lib/platform/windows.mjs';
import { agentDefinitions, taskAddressCapability, taskAgentIds, taskTransport, waitsForIdleQueue } from '../agents/definitions.mjs';
import { NEW_TASK_APPROVAL_MODES } from '../agent/new-task-approval.mjs';
import { workspaceRoot } from '../integrations/ra-mcp/workspace.mjs';
import { nativeTaskLedger, validateNativeTask } from './native-apps.mjs';
import { ledgerTaskPhase, settled } from './task-state.mjs';
import { describeUnknown } from './task-unknown.mjs';

export const TASK_APPS = new Set(taskAgentIds);
const cancelTimeoutNote = 'native_cancel_confirmation_timeout';
const pendingCancel = row => row?.state === 'RUNNING' && row.cancel_requested === true;
const idleQueueWait = 'session_busy_or_waiting';
const limit = (x, n) => String(x || '').slice(0, n);
export const taskOutputLimit = 16000;
const missingWorkerReport = row => row.worker_native_state === 'COMPLETED' && row.worker_result?.source === 'fallback';

export function taskModel(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > 180 || /[\0\r\n]/.test(value)) throw Error('invalid_task_model');
  return value;
}
function taskProjectPath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024) throw Error('invalid_task_project');
  const requested = IS_WIN ? windowsProjectPath(value) : path.isAbsolute(value) ? value : '';
  if (!requested) throw Error('invalid_task_project');
  return requested;
}

export function projectRoot(value) {
  const requested = taskProjectPath(value);
  if (IS_WIN) {
    const real = fs.realpathSync.native(requested);
    const root = fs.realpathSync.native(workspaceRoot('task_root_unavailable'));
    const prefix = root.endsWith('\\') ? root : root + '\\';
    if ((real !== root && !real.startsWith(prefix)) || !fs.statSync(real).isDirectory()) throw Error('task_project_outside_paired_root');
    return real;
  }
  const real = fs.realpathSync(requested);
  if (!inside(workspaceRoot('task_root_unavailable'),real) || !fs.statSync(real).isDirectory()) throw Error('task_project_outside_paired_root');
  return real;
}

export function projectScope(value) {
  const directory = projectRoot(value);
  const boundary = workspaceRoot('task_root_unavailable');
  // Linked worktrees have a .git file at their own root. The common Git
  // directory identifies the repository, not the checked-out project.
  for (let root = directory; inside(boundary, root); root = path.dirname(root)) {
    const git = fs.statSync(path.join(root, '.git'), { throwIfNoEntry: false });
    if (git?.isDirectory() || git?.isFile()) return root;
    if (root === boundary || root === path.dirname(root)) break;
  }
  return directory;
}

export function taskDirectoryChanged(row) {
  const real = projectRoot(row.project);
  return IS_WIN ? !matchesStoredWindowsProject(row.project, real) : real !== row.project;
}

export function taskProjectChanged(row) {
  return taskDirectoryChanged(row) || row.project_scope && projectScope(row.project) !== row.project_scope;
}

export function storedTaskProjectChanged(row) {
  if (!row.project_scope || settled.has(row.state)) return false;
  try {
    // The Git root is a routing scope. Once bound, the exact native task still
    // belongs to its original directory even if an ancestor Git marker changes.
    return row.thread_id ? taskDirectoryChanged(row) : taskProjectChanged(row);
  } catch { return true; }
}

export const canReconcileAdapterSubmission = row => nativeTaskLedger(row.app)?.canReconcile?.(row) === true;

export function canReconcileFencedSubmission(row) {
  const boundary = row.dispatch_boundary;
  return taskAddressCapability(row.app, row.window_id, 'fencedSubmission')
    && ['UNKNOWN', 'SUBMITTING'].includes(row.state) && !row.submitted
    && !!row.thread_id && row.native_request_id === row.task_id && boundary?.phase === 'submitting'
    && boundary.request_id === row.task_id && boundary.thread_id === row.thread_id && !!boundary.message_id;
}
export const canReconcileSubmissionManually = row => nativeTaskLedger(row.app)?.canReconcileManually?.(row) === true;

export function canReconcileNativeSubmission(row) {
  return canReconcileAdapterSubmission(row) || canReconcileFencedSubmission(row);
}

export function canVerifyUnknownTerminal(row) {
  return row.state === 'UNKNOWN' && !!row.thread_id && row.native_request_id === row.task_id
    && (Boolean(row.native_message_id) || row.rust_native_checkpoint === true || canReconcileNativeSubmission(row));
}

export const canTrackTaskQueue = app => agentDefinitions[app]?.task?.capabilities?.taskQueue === true;
export function assertTaskQueue(app) {
  if (waitsForIdleQueue({ app, when: 'queue' })) return;
  if (!agentDefinitions[app]?.task?.capabilities?.nativeQueue)
    throw Object.assign(Error('native_operation_unsupported'), { outcomeUnknown: false });
  // The task action needs the native queue-to-turn receipt, not just the queue button.
  if (!canTrackTaskQueue(app)) throw Object.assign(Error('native_task_control_receipt_unavailable'), { outcomeUnknown: false });
}

export function validateTaskInput(args) {
  if (!TASK_APPS.has(args.app)) throw Error('unsupported_task_app');
  if (typeof args.prompt!=='string' || !args.prompt.trim() || Buffer.byteLength(args.prompt)>16000)
    throw Error('invalid_task_prompt');
  taskProjectPath(args.project_path);
  const { model }=validateNativeTask({ ...args, model: taskModel(args.model) });
  const when=args.when||'idle';
  if(!['idle','now','queue'].includes(when))throw Error('invalid_when');
  for(const kind of ['effort','fast'])if(args[kind]!==undefined&&(typeof args[kind]!=='string'||args[kind].length>80||/[\0\r\n]/.test(args[kind])))throw Error('invalid_'+kind);
  if (args.approval_mode !== undefined && !NEW_TASK_APPROVAL_MODES.includes(args.approval_mode))
    throw Error('invalid_new_task_approval_mode');
  return { model, when };
}

const lostUnknownBindings = new Set(['task_project_changed', 'native_session_no_longer_exists',
  'native_session_missing', 'native_query_detached', 'native_session_binding_missing', 'native_idle_without_terminal_result']);
export function unknownRecovery(row, archived = false, checkProject = false) {
  const age = Date.now() - (row.updated || row.created || 0);
  const stale = age >= 24 * 60 * 60 * 1000;
  if (archived) return { status: 'unavailable', reason: 'task_archived_read_only', stale };
  const reason = lostUnknownBindings.has(row.note) ? row.note
    : lostUnknownBindings.has(row.error) ? row.error
    : checkProject && storedTaskProjectChanged(row) ? 'task_project_changed' : null;
  if (reason) return { status: 'unavailable', reason, stale };
  const eligible = canVerifyUnknownTerminal(row) || canReconcileSubmissionManually(row);
  return eligible ? { status: 'native_check_possible', stale }
    : { status: 'unavailable', reason: 'native_receipt_missing', stale };
}

export function taskNextAction(row, waitingReason, nativeObservedAt) {
  if (pendingCancel(row)) return { waiting_reason: row.cancel_waiting?.reason || 'native_cancel_confirmation_pending', next_action: 'get_task' };
  if (row.state === 'UNKNOWN') {
    if (row.worker_abandoned_at) return { waiting_reason: 'dispatch_abandoned', next_action: 'retry_task' };
    const recovery = unknownRecovery(row);
    return { waiting_reason: row.cancel_waiting?.reason || (row.note === cancelTimeoutNote ? cancelTimeoutNote : row.dispatch_isolation
      ? 'native_session_isolated' : 'native_outcome_unconfirmed'), recovery,
      next_action: recovery.status === 'native_check_possible' ? 'get_task' : 'review_unconfirmed_task' };
  }
  if (missingWorkerReport(row))
    return { result_evidence: 'worker_report_missing', next_action: 'verify_task_output' };
  if (row.worker_task_status === 'retryable') return { next_action: 'retry_task' };
  if (row.gate_pending) return { waiting_reason: 'gate_pending', next_action: 'gate_status' };
  if (row.state === 'QUEUED') {
    if (row.dispatch_intent || row.rust_dispatch || row.rust_awaiting_dispatch) return { waiting_reason: waitingReason || (waitsForIdleQueue(row) && row.note === idleQueueWait
      ? idleQueueWait : 'automatic_dispatch_pending'), next_action: 'await_automatic_dispatch' };
    if (waitingReason) return { waiting_reason: waitingReason, next_action: 'review_dispatch_capacity' };
    return { waiting_reason: 'start_required', next_action: 'review_staged_task' };
  }
  if (row.state === 'WAITING') {
    const kind = row.pending?.id && ['permission', 'question'].includes(row.pending.kind) ? row.pending.kind : null;
    return { waiting_reason: kind ? 'native_' + kind : 'native_wait_unverified',
      next_action: kind && nativeObservedAt ? 'approve_task' : 'get_task' };
  }
  if (row.state === 'ACKNOWLEDGED' && row.native_queued)
    return { waiting_reason: 'native_queue', next_action: 'get_task' };
  if (row.state === 'RUNNING' && row.retry_reason)
    return { waiting_reason: row.retry_reason, next_action: 'await_task_update' };
  if (row.state === 'COMPLETED') return { next_action: 'verify_task_output' };
  if (row.state === 'FAILED') return { next_action: 'review_failure' };
  if (row.state === 'CANCELLED') return { next_action: 'review_cancellation' };
  return { next_action: 'get_task' };
}
export function publicTask(row, { waitingReason, nativeObservedAt } = {}) {
  const {prompt='',native_submission,codex_submit,approval_native_command,automatic_route,routing_settings,event_approval_keys,dispatch_intent,rust_dispatch,rust_native_checkpoint,rust_awaiting_dispatch,desktop_callback,outbound_events,pending_continuation,route_diagnostic,unknown_settlement,exclusive_approval_client, ...rest}=row;
  const route = taskTransport(agentDefinitions[row.app]?.task, row.window_id, row.thread_id);
  const phase = row.state === 'QUEUED' && (rust_dispatch || rust_awaiting_dispatch) ? 'awaiting_dispatch' : ledgerTaskPhase(row);
  if (row.worker_result)
    rest.worker_result = workerReportView(row.worker_result, row.worker_native_state === 'COMPLETED' && !row.isolated_workspace);
  return {...rest, phase, ...(route && { transport: route.transportId }),...(dispatch_intent ? {dispatch_operation_id:dispatch_intent.operation_id} : {}),
    ...(exclusive_approval_client ? {exclusive_approval:true} : {}),
    ...(row.state === 'UNKNOWN' && { unknown_origin: describeUnknown(row) }),
    prompt_preview:limit(prompt,700),prompt_sha256:crypto.createHash('sha256').update(prompt).digest('hex'),
    state_source: nativeObservedAt ? 'native_observation' : 'task_ledger', fresh: !!nativeObservedAt,
    ...(nativeObservedAt ? { state_observed_at: nativeObservedAt } : {}),
    ...taskNextAction(row, waitingReason, nativeObservedAt)};
}

export const archivedTask = row => ({ ...publicTask(row), archived: true, state_source: 'task_archive',
  fresh: false, recovery: unknownRecovery(row, true), next_action: 'review_archived_task' });
export function storedTaskView(row, archived = Boolean(row.archived)) {
  return archived ? archivedTask(row) : publicTask(row);
}

export function taskStatusView(row, task) {
  if (settled.has(task.state)) {
    const { fresh, ...terminal } = task;
    return terminal;
  }
  if (task.fresh !== false) return task;
  const freshness_reason = task.archived ? 'archived_snapshot'
    : !row.native_message_id && !row.rust_native_checkpoint ? 'native_reference_unavailable'
      : 'live_observation_unconfirmed';
  if (task.next_action !== 'get_task') return { ...task, freshness_reason };
  const next_action = task.state === 'UNKNOWN' ? 'review_unconfirmed_task'
    : task.state === 'WAITING' && task.pending?.id && task.pending.native
      ? 'review_pending_approval' : 'await_task_update';
  return { ...task, freshness_reason, next_action,
    ...(next_action === 'await_task_update' && { suggested_wait_ms: 5000 }) };
}

export function storedTaskOutput(row, if_version, archived = Boolean(row.archived)) {
  const { task_id } = row;
  const { app, state, updated, native_error } = row;
  const progress = row.progress || '', output = row.output || '';
  const next = taskNextAction(row);
  const version = crypto.createHash('sha256').update(JSON.stringify(
    [task_id, state, row.error, native_error, next.result_evidence, progress, output],
  )).digest('hex');
  return { task_id, app, state, error: row.error || '', ...(native_error && { native_error }),
    ...(archived && { archived: true }), updated, state_source: archived ? 'task_archive' : 'task_ledger', fresh: false,
    ...next, ...(archived && { recovery: unknownRecovery(row, true), next_action: 'review_archived_task' }),
    version, stored_char_limit: taskOutputLimit,
    ...(progress.length >= taskOutputLimit && { progress_at_limit: true }),
    ...(output.length >= taskOutputLimit && { output_at_limit: true }),
    ...(if_version === version ? { unchanged: true } : { progress, output }) };
}

export function outputPreview(output) {
  const bytes = Buffer.from(output.output);
  const truncated = bytes.length > 1536;
  return { version: output.version, available: bytes.length > 0,
    ...(bytes.length && { preview: textFromBytes(bytes.subarray(0, 1536), truncated),
      truncated, stored_at_limit: Boolean(output.output_at_limit) }) };
}

export function matchingTaskOutputPreview(task, output) {
  if (task.state !== output.state || task.updated !== output.updated || (task.output || '') !== output.output)
    return undefined;
  return outputPreview(output);
}
