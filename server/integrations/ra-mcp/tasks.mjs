import { textFromBytes } from '../../../lib/versioned-text.mjs';
import { timing } from '../../task-timing.mjs';
import { describeUnknown } from './task-unknown.mjs';
import { agentDefinitions, hasTaskAddress, isTaskCreationAddress, taskAddressCapability,
  taskSendModes, taskSessionKey, taskTransport, validTaskAddress, waitsForIdleQueue } from '../../agents/definitions.mjs';
// RA MCP durable task lifecycle, independent of the OAuth transport.
// Native app adapters are injected by the MCP tool dispatcher.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withSessionMutation } from '../../session/mutation.mjs';
import { registerCodexTaskApprovalOwnership, registerNativeTaskOwnership } from '../../session/task-ownership.mjs';
import { fusionProject, fusionSessionReserved } from '../../fusion/state.mjs';
import { dispatchObservationInterval, dispatchRecovery, reconcileDispatchClaims, otherDispatchHolder, registerDispatchActivity } from '../../agent/dispatch-capacity.mjs';
import { diagnosticEvent, taskDiagnostic, withTaskDiagnostic } from '../../agent/task-diagnostics.mjs';
import { createTaskDispatch, dispatchInProgress, dispatchIsolation, idleQueueWait, limitedDispatch } from './task-dispatch.mjs';
import { nativeTaskLedger, readTaskNativeProgress, validateNativeTask } from './native-apps.mjs';
import { checkLateReceipt } from './late-receipts.mjs';
import { isDesktopTaskApp, observeNativeTaskChanges, publishTaskEvent, signalNativeTaskChange, wantsTaskEvent } from '../../agent/task-events.mjs';
import { NEW_TASK_APPROVAL_MODES } from '../../agent/new-task-approval.mjs';
import { awaitCdpRead, cdpRead } from '../../cdp.mjs';
import { withOperation } from '../../operations.mjs';
import { DATA_DIR } from '../../../lib/auth.mjs';
import { IS_WIN } from '../../../lib/platform.mjs';
import { matchesStoredWindowsProject, windowsProjectPath } from '../../../lib/platform/windows.mjs';
import { insidePath as inside } from '../../../lib/platform.mjs';
import { createTaskStore, TASK_APPS as APPS } from './task-store.mjs';
import { workspaceRoot } from './workspace.mjs';
import { assertTaskTransition, ledgerTaskPhase, recoverableFencedPreflight, settled, taskStartFailure } from './task-state.mjs';
import { eventScope, migrateDesktopEvent, taskEventId, taskOutbox } from './task-outbox.mjs';
import { desktopTerminalType } from './task-app-adapters.mjs';
import { publicErrorCode } from './errors.mjs';
import { ownerOf, storageRoot, taskDirectory } from '../../kernel/ledger-owners.mjs';
import { kernelRead } from '../../kernel/relay-ledger.mjs';
import { askKernelToCheckSeat } from '../../kernel/seat-bridge.mjs';
import { claimKernelSeat, releaseKernelSeat } from '../../kernel/seat-report.mjs';

const DIR = process.env.RA_MCP_TASKS_DIR || path.join(DATA_DIR, 'ra-mcp-tasks-v1');
const LOCKS = new Map();
const cancelTimers = new Map();
const cancelTimeoutNote = 'native_cancel_confirmation_timeout';
const cancelRequestedNote = 'native_cancel_requested_unconfirmed';
const pendingCancel = row => row?.state === 'RUNNING' && row.cancel_requested === true;
const cancelConfirmationTimeout = () => timing('cancel_confirmation');
const store = createTaskStore(DIR, { attentionFor: indexedAttention, resolveScope: projectScope, resolveProject: projectRoot, locate: taskDirectory });
const REQUEST_ID = /^[A-Za-z0-9_.:-]{4,160}$/;
const uid = () => crypto.randomUUID();
const limit = (x,n) => String(x || '').slice(0,n);
const taskOutputLimit = 16000;
function taskModel(value) {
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

function taskDirectoryChanged(row) {
  const real = projectRoot(row.project);
  return IS_WIN ? !matchesStoredWindowsProject(row.project, real) : real !== row.project;
}

function taskProjectChanged(row) {
  return taskDirectoryChanged(row) || row.project_scope && projectScope(row.project) !== row.project_scope;
}

function storedTaskProjectChanged(row) {
  if (!row.project_scope || settled.has(row.state)) return false;
  try {
    // The Git root is a routing scope. Once bound, the exact native task still
    // belongs to its original directory even if an ancestor Git marker changes.
    return row.thread_id ? taskDirectoryChanged(row) : taskProjectChanged(row);
  } catch { return true; }
}

function lookup(device, id) {
  const entry = store.lookup(id);
  if (entry.row.device !== device.id) throw Error('task_not_found');
  return entry;
}
function load(device, id) {
  const { row, archived } = lookup(device, id);
  if (archived) throw Error('task_archived_read_only');
  return row;
}
export function taskEventScope(device, taskId) {
  try { return eventScope(load({ id: device }, taskId)); } catch { return null; }
}
function taskEvent(row, type, state, occurrence) {
  if (ownerOf(row) === 'kernel') return;
  const name = 'task.' + type;
  const saved = (row.outbound_events || []).find(item => item.name === name && item.occurrence === occurrence);
  publishTaskEvent({ ...(saved || eventScope(row)), name, state, occurrence, at: saved?.at || row.updated,
    ...(saved ? { deliveries: saved.deliveries || {}, continuation: saved.continuation } : {}) });
}

function waitingEventEvidence(row, status) {
  const ledger = nativeTaskLedger(row.app);
  return ledger?.waitingEvidence ? ledger.waitingEvidence(row, status) : status.approvalEvidence;
}

function matchesWaitingRequest(status, receipt) {
  const { pending, nativeTurnId, nativeGenerationId, approvalEvidence } = status;
  if (!['permission', 'question'].includes(pending?.kind) || typeof pending.id !== 'string' || !REQUEST_ID.test(pending.id))
    return false;
  const binding = pending.native;
  if (nativeTurnId == null && !nativeGenerationId) {
    return !binding && !!approvalEvidence && approvalEvidence.id === pending.id && approvalEvidence.kind === pending.kind
      && approvalEvidence.messageId === receipt;
  }
  if (!binding || nativeTurnId == null || binding.turnId !== nativeTurnId
      || binding.generationId && binding.generationId !== nativeGenerationId || !binding.messageId) return false;
  if (status.adapterRequestReceipt !== undefined) return status.adapterRequestReceipt === receipt;
  return binding.messageId === receipt;
}

function approvalAttempted(row, requestId) {
  return !!requestId && (row.approval_response?.request_id === requestId || row.answered_request_ids?.includes(requestId));
}

function saveApprovalEvidence(row, { requestId, decision, ...evidence }, turnId) {
  row.approval_response = { request_id: requestId, decision, state: 'CONFIRMED',
    evidence: { ...row.approval_response?.evidence, turnId, ...evidence, outcome: 'answered' } };
}

function recordApprovalAttempt(row, requestId, decision, operationId) {
  const previous = row.approval_response?.request_id;
  const ids = row.answered_request_ids || [];
  if (previous && !ids.includes(previous)) ids.push(previous);
  row.answered_request_ids = [...ids, requestId];
  row.approval_operation_id = operationId;
  row.approval_response = { request_id: requestId, decision, state: 'UNCONFIRMED' };
}

function rememberWaitingEvent(row, occurrence) {
  if (row.state !== 'WAITING' || !occurrence) return;
  const key = crypto.createHash('sha256').update(JSON.stringify(occurrence)).digest('hex');
  if (row.event_approval_keys?.includes(key)) return;
  row.event_approval_keys = [...(row.event_approval_keys || []).slice(-255), key];
  return key;
}

export async function restoreDesktopCallback(id, eligible) {
  const owner = store.read(id).device;
  return exclusive(owner + ':' + id, () => {
    const row = load({ id: owner }, id);
    if (row.task_id !== id || desktopTerminalType(row) !== 'completed') throw Error('desktop_callback_unverifiable');
    if (taskOutbox(row).some(event => event.name === 'task.completed' && event.occurrence === 'completed')) return true;
    const event = { ...eventScope(row), name: 'task.completed', state: 'completed', occurrence: 'completed', at: row.updated, deliveries: {} };
    if (!eligible(event)) return false;
    (row.outbound_events ||= []).push(event);
    save(row, false, { preserveUpdated: true });
    return true;
  });
}

function continuationOf(row, source) {
  const next = taskNextAction(row);
  return { source, task_id: row.task_id, project: row.project, thread_id: row.thread_id || '',
    waiting_reason: next.waiting_reason || '', next_action: next.next_action };
}

function upsertOutbound(row, type, state, occurrence) {
  const name = 'task.' + type;
  const existing = Array.isArray(row.outbound_events) ? row.outbound_events : [];
  if (existing.some(item => item.name === name && item.occurrence === occurrence)) return;
  const event = { ...eventScope(row), name, state, occurrence, deliveries: {},
    continuation: continuationOf(row, 'task_ledger') };
  row.outbound_events = [...existing, event].slice(-16);
  return event;
}

export function durableAttentionFor(previous, row) {
  const events = [];
  let continuation = null;
  const changed = previous?.state !== row.state;
  if (changed) {
    if (row.state === 'COMPLETED') events.push(['completed', 'completed', 'completed']);
    else if (row.state === 'FAILED') events.push(['failed', 'failed', 'failed']);
    else if (row.state === 'CANCELLED' && row.note === 'native_turn_interruption_confirmed')
      events.push(['cancelled', 'cancelled', 'cancelled']);
    else if (row.state === 'UNKNOWN') continuation = continuationOf(row, 'unknown_outcome');
  }
  if (previous?.approval_initialization?.state !== 'blocked' && row.approval_initialization?.state === 'blocked')
    events.push(['blocked', 'approval_initialization_blocked', 'approval_initialization_blocked']);
  const previousKeys = previous?.event_approval_keys || [];
  const approvalKey = (row.event_approval_keys || []).find(key => !previousKeys.includes(key));
  if (approvalKey) {
    const question = row.pending?.kind === 'question';
    events.push([question ? 'question_required' : 'approval_required',
      question ? 'waiting_question' : 'waiting_approval', approvalKey]);
  }
  return { events, continuation };
}

function applyDurableAttention(previous, row) {
  const attention = durableAttentionFor(previous, row);
  if (attention.continuation) row.pending_continuation = { ...attention.continuation, at: row.updated };
  const added = attention.events.map(args => upsertOutbound(row, ...args)).filter(Boolean);
  for (const event of row.outbound_events || []) {
    if (!Number.isFinite(event.at)) event.at = row.updated;
    if (event.continuation && !Number.isFinite(event.continuation.at)) event.continuation.at = event.at;
  }
  return added;
}

function indexedAttention(row) {
  const pending = taskOutbox(row).filter(event => event?.name && event.occurrence !== undefined
    && !Object.values(event.deliveries || {}).some(result => result?.state === 'accepted'));
  return pending.length ? pending : undefined;
}

export function pendingOutboundEvents() {
  return store.pendingRows().flat().map(event => ({ ...event, deliveries: event.deliveries || {} }))
    .sort((a, b) => (a.at || 0) - (b.at || 0));
}

export function pendingTaskContinuations() {
  return heldTasks().filter(row => row.state === 'UNKNOWN' && row.pending_continuation?.task_id)
    .map(row => ({ ...eventScope(row), ...row.pending_continuation, ...taskNextAction(row) }));
}

export function recordOutboundDelivery(owner, id, event, subscriptionId, outcome) {
  return exclusive(owner + ':' + id, () => {
    const row = load({ id: owner }, id);
    migrateDesktopEvent(row);
    const events = row.outbound_events || [];
    const thread = event.data.thread_id || '';
    const index = events.findIndex(item => taskEventId(item) === event.eventId && item.name === event.name && item.at === Date.parse(event.timestamp)
      && item.taskId === id && item.app === event.data.app && (item.threadId || '') === thread);
    if (index < 0) throw Error('outbound_event_identity_changed');
    events[index].deliveries = { ...(events[index].deliveries || {}), [subscriptionId]: outcome };
    row.outbound_events = events;
    save(row, false, { preserveUpdated: true });
  });
}

function taskEventDiagnostic(row, phase, details, operationId) {
  diagnosticEvent(phase, {
    native_request_id: row.native_request_id,
    native_message_id: row.native_message_id || row.dispatch_boundary?.message_id,
    native_turn_id: row.native_turn_id ?? row.cancel_native_turn_id,
    native_result_id: row.native_result_id,
    native_queue_id: row.native_queue_id,
    native_generation_id: row.native_generation_id,
    ...details,
  }, taskDiagnostic(row, operationId));
}

function save(row,create=false, { preserveUpdated = false } = {}) {
  let previous;
  if (!create) {
    try { previous=store.read(row.task_id); }
    catch(error) { if(error.message!=='task_not_found') throw error; }
    const digest=crypto.createHash('sha256').update(row.prompt).digest('hex');
    if (previous && (previous.prompt!==row.prompt || previous.task_id!==row.task_id || previous.device!==row.device
      || previous.prompt_sha256 && previous.prompt_sha256!==digest)) throw Error('task_prompt_immutable');
    row.prompt_sha256=digest;
  }
  assertTaskTransition(previous, row);
  if (row.state === 'UNKNOWN' && (previous?.state !== 'UNKNOWN' || !row.unknown_origin))
    row.unknown_origin = describeUnknown(row, true);
  if (!preserveUpdated) row.updated=Date.now();
  migrateDesktopEvent(row);
  const newEvents = applyDurableAttention(previous, row);
  try { store.write(row, create); }
  catch (error) {
    // A Windows receipt write can be ambiguous after the native action.
    if (IS_WIN && !create) throw Object.assign(Error('write_outcome_unknown', {cause:error}), {outcomeUnknown:true});
    throw error;
  }
  if (previous?.state !== row.state) taskEventDiagnostic(row, 'state', {
    from: previous?.state, to: row.state,
    reason: row.error || row.note || ({ WAITING: 'native_turn_waiting', RUNNING: 'native_turn_active',
      COMPLETED: 'native_turn_finished', QUEUED: 'queued_for_dispatch' })[row.state] || 'state_updated',
    request_id: row.pending?.id, kind: row.pending?.kind,
    native_reason: row.occupancy_release?.native_reason,
  });
  manageCancelDeadline(row);
  taskDispatch.taskSaved(previous, row);
  if (ownerOf(row) === 'relay') for (const event of newEvents) publishTaskEvent(event);
  return row;
}
const lostUnknownBindings = new Set(['task_project_changed', 'native_session_no_longer_exists',
  'native_session_missing', 'native_query_detached', 'native_session_binding_missing', 'native_idle_without_terminal_result']);
function unknownRecovery(row, archived = false, checkProject = false) {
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

function taskNextAction(row, waitingReason, nativeObservedAt) {
  if (pendingCancel(row)) return { waiting_reason: row.cancel_waiting?.reason || 'native_cancel_confirmation_pending', next_action: 'get_task' };
  if (row.state === 'UNKNOWN') {
    const recovery = unknownRecovery(row);
    return { waiting_reason: row.cancel_waiting?.reason || (row.note === cancelTimeoutNote ? cancelTimeoutNote : row.dispatch_isolation
      ? 'native_session_isolated' : 'native_outcome_unconfirmed'), recovery,
      next_action: recovery.status === 'native_check_possible' ? 'get_task' : 'review_unconfirmed_task' };
  }
  if (row.state === 'QUEUED') {
    if (row.dispatch_intent) return { waiting_reason: waitingReason || (waitsForIdleQueue(row) && row.note === idleQueueWait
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
  if (row.state === 'COMPLETED') return { next_action: 'verify_task_output' };
  if (row.state === 'FAILED') return { next_action: 'review_failure' };
  if (row.state === 'CANCELLED') return { next_action: 'review_cancellation' };
  return { next_action: 'get_task' };
}
function publicTask(row, { waitingReason, nativeObservedAt } = {}) {
  const {prompt,native_submission,codex_submit,approval_native_command,automatic_route,routing_settings,event_approval_keys,dispatch_intent,desktop_callback,outbound_events,pending_continuation,route_diagnostic,unknown_settlement,exclusive_approval_client, ...rest}=row;
  const route = taskTransport(agentDefinitions[row.app]?.task, row.window_id, row.thread_id);
  return {...rest, phase: ledgerTaskPhase(row), ...(route && { transport: route.transportId }),...(dispatch_intent ? {dispatch_operation_id:dispatch_intent.operation_id} : {}),
    ...(exclusive_approval_client ? {exclusive_approval:true} : {}),
    ...(row.state === 'UNKNOWN' && { unknown_origin: describeUnknown(row) }),
    prompt_preview:limit(prompt,700),prompt_sha256:crypto.createHash('sha256').update(prompt).digest('hex'),
    state_source: nativeObservedAt ? 'native_observation' : 'task_ledger', fresh: !!nativeObservedAt,
    ...(nativeObservedAt ? { state_observed_at: nativeObservedAt } : {}),
    ...taskNextAction(row, waitingReason, nativeObservedAt)};
}
async function exclusive(key,fn) {
  const old=LOCKS.get(key)||Promise.resolve();
  const next=old.catch(()=>{}).then(fn);
  LOCKS.set(key,next);
  next.finally(()=>{if(LOCKS.get(key)===next)LOCKS.delete(key);}).catch(()=>{});
  return next;
}
function manageCancelDeadline(row) {
  const current = cancelTimers.get(row.task_id);
  if (pendingCancel(row) && current) return;
  if (!pendingCancel(row)) {
    if (current) clearTimeout(current);
    cancelTimers.delete(row.task_id);
    return;
  }
  const { task_id: id, device, cancel_operation_id: operationId, cancel_deadline_at: deadline } = row;
  const timer = setTimeout(() => {
    void exclusive(device + ':' + id, () => {
      const task = load({ id: device }, id);
      if (!pendingCancel(task) || task.cancel_operation_id !== operationId) return;
      expireCancel(task);
      checkLateTaskControl(task, operationId, (row, id) => row.cancel_operation_id === id && unconfirmedCancel(row));
    }).catch(error => console.warn('[ra-mcp] cancel deadline', error.code || error.message));
  }, Math.max(0, deadline - Date.now()));
  timer.unref();
  cancelTimers.set(id, timer);
}

function expireCancel(row) {
  taskEventDiagnostic(row, 'cancel', { reason: cancelTimeoutNote, sdk_acknowledged: !!row.cancel_acknowledged,
    cancel_deadline_at: row.cancel_deadline_at }, row.cancel_operation_id);
  row.state = 'UNKNOWN';
  row.note = row.error = cancelTimeoutNote;
  row.pending = null;
  delete row.cancel_requested;
  delete row.cancel_waiting;
  save(row);
}

const unconfirmedCancel = row => !!row.native_message_id && (pendingCancel(row)
  || row.state === 'UNKNOWN' && [cancelRequestedNote, cancelTimeoutNote].includes(row.note));
// The live request can resolve a late control receipt without waiting for the
// separate, terminal-only UNKNOWN sweep.
function checkLateTaskControl(row, operationId, stillPending) {
  if (!operationId || !stillPending(row, operationId)) return;
  const { task_id: id, device } = row;
  const owner = { id: device }, key = device + ':' + id;
  checkLateReceipt(() => {
    if (LOCKS.has(key)) return false;
    return exclusive(key, async () => {
      const current = load(owner, id);
      if (!stillPending(current, operationId) || storedTaskProjectChanged(current)) return true;
      await refreshTaskRow(current, task => awaitCdpRead(readTaskNativeProgress(owner, task, { terminalOnly: true })),
        { terminalOnly: true });
      return !stillPending(current, operationId);
    });
  });
}

const unconfirmedApproval = row => (row.state === 'UNKNOWN'
    || row.state === 'WAITING' && row.approval_response?.state === 'UNCONFIRMED')
  && row.note === 'native_approval_submit_unconfirmed' && !!row.native_message_id;
const isolatedNativeInterruption = row => row.state === 'UNKNOWN' && row.note === nativeTaskLedger(row.app)?.interruptedNote;
const canInspectInterruptedRouting = row => nativeTaskLedger(row.app)?.canInspectInterruptedRouting?.(row);
const emptyCreationNote = row => agentDefinitions[row.app]?.task?.reconcileEmptyCreation
  && !!row.native_creation && !row.native_message_id && !row.submitted
  && ['created','submit_preflight'].includes(row.dispatch_boundary?.phase)
  ? agentDefinitions[row.app].task.reconcileEmptyCreation : '';
function canReconcileFencedSubmission(row) {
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
const desktopSubmitUnconfirmed = row => isDesktopTaskApp(row.app) && !row.submitted && !!row.native_message_id
  && row.dispatch_boundary?.phase === 'submitting';

function awaitingLateSubmission(row) {
  const boundary = row.dispatch_boundary;
  return row.state === 'UNKNOWN' && !row.submitted && row.native_request_id === row.task_id
    && boundary?.phase === 'submitting' && boundary.request_id === row.task_id && boundary.thread_id === row.thread_id
    && (canReconcileNativeSubmission(row) || desktopSubmitUnconfirmed(row));
}

function checkLateTaskSubmission(row) {
  if (!awaitingLateSubmission(row) || nativeTaskLedger(row.app)?.manualLateSubmission) return;
  const { task_id: id, device, dispatch_boundary: boundary } = row;
  const owner = { id: device };
  const key = device + ':' + id;
  checkLateReceipt(() => {
    if (LOCKS.has(key)) return false;
    return exclusive(key, async () => {
      const current = load(owner, id);
      if (!awaitingLateSubmission(current) || current.dispatch_boundary.at !== boundary.at
          || current.thread_id !== boundary.thread_id || storedTaskProjectChanged(current)) return true;
      const result = await refreshTaskRow(current, task => awaitCdpRead(readTaskNativeProgress(owner, task, {
        terminalOnly: true, reconcileSubmission: canReconcileNativeSubmission(task),
      })), { terminalOnly: true, lateSubmission: true });
      return result.state !== 'UNKNOWN' || !!current.submitted;
    });
  });
}

function observedDesktopTask(row) {
  return isDesktopTaskApp(row.app) && !!row.window_id && !!row.thread_id && !!row.native_message_id
    && row.native_request_id === row.task_id && !row.native_queued
    && ['ACKNOWLEDGED', 'RUNNING', 'WAITING'].includes(row.state);
}

function canCheckDispatchTerminal(row) {
  if (isDesktopTaskApp(row.app)) return observedDesktopTask(row) || desktopSubmitUnconfirmed(row)
    || unconfirmedCancel(row) || unconfirmedApproval(row);
  return canInspectInterruptedRouting(row) || canReconcileNativeSubmission(row)
    || emptyCreationNote(row) || unconfirmedCancel(row) || unconfirmedApproval(row) || isolatedNativeInterruption(row)
    || ['ACKNOWLEDGED', 'RUNNING', 'WAITING'].includes(row.state) && (!!row.native_message_id || !!row.native_queue_id)
      && (!row.native_queued || canTrackTaskQueue(row.app));
}

function canVerifyUnknownTerminal(row) {
  return row.state === 'UNKNOWN' && !!row.thread_id && row.native_request_id === row.task_id
    && (Boolean(row.native_message_id) || canReconcileNativeSubmission(row));
}

export function watchUnknownTaskReceipts(ready) {
  let closed = false, pending, cursor = '';
  function sweep() {
    if (closed || pending) return;
    pending = Promise.resolve().then(async () => {
      const candidates = heldTasks().filter(row => canVerifyUnknownTerminal(row)
        && !LOCKS.has(row.device + ':' + row.task_id)).sort((a, b) => a.task_id.localeCompare(b.task_id));
      const offset = Math.max(0, candidates.findIndex(row => row.task_id.localeCompare(cursor) > 0));
      const batch = [...candidates.slice(offset), ...candidates.slice(0, offset)].slice(0, 4);
      if (!batch.length) return;
      cursor = batch.at(-1).task_id;
      await Promise.allSettled(batch.map(row => {
        const owner = { id: row.device };
        return refreshTask(owner, row.task_id, current => cdpRead.run(AbortSignal.timeout(timing('task_progress_read')), () =>
          withOperation(null, () => awaitCdpRead(readTaskNativeProgress(owner, current, {
            terminalOnly: true, reconcileSubmission: canReconcileNativeSubmission(current),
          })))), { automatic: true, unknownTerminalOnly: true });
      }));
    }).catch(() => console.error('[ra-mcp] UNKNOWN receipt sweep failed')).finally(() => { pending = null; });
    return pending;
  }
  let timer;
  void Promise.resolve(ready).catch(() => {}).then(() => {
    if (closed) return;
    sweep();
    timer = setInterval(sweep, dispatchObservationInterval());
    timer.unref();
  });
  return () => { closed = true; clearInterval(timer); };
}

const taskDispatch = createTaskDispatch({
  apps: APPS, activeRows: heldTasks, settled,
  locked: row => LOCKS.has(row.device+':'+row.task_id),
  canReconcile: canCheckDispatchTerminal,
  reconcileTask: row => {
    const owner = { id: row.device };
    return refreshTask(owner, row.task_id, current => cdpRead.run(AbortSignal.timeout(timing('task_progress_read')), () =>
      withOperation(null, () => awaitCdpRead(readTaskNativeProgress(owner, current, {
        terminalOnly: true, reconcileSubmission: canReconcileNativeSubmission(current),
      })))), { terminalOnly: true, automatic: true });
  },
  observeTask: (row, options) => reconcileTaskOccupancy({ id: row.device }, row.task_id, options),
});
registerDispatchActivity('mcp', (app, options) => {
  const rows = taskDispatch.activity(app, options);
  if (!options?.details) return rows;
  return rows.concat(store.diagnostics(app).invalid.map(row => ({ id: 'invalid:' + row.record, app,
    owner: row.device, record: row.record, status: 'UNKNOWN', reason: row.reason, invalid: true, occupies: false })));
}, hint => hint?.occupancy ? taskDispatch.observe(hint) : taskDispatch.reconcile(hint));
const { scheduleReconciliation: scheduleTaskReconciliation } = taskDispatch;

function matchesNativeSignal(row, { binding, nativeRequestId, nativeMessageId, nativeTurnId, generationId, nativeQueueId }) {
  if (binding.projectPath !== row.project || binding.deviceId && binding.deviceId !== row.device
      || taskSessionKey(row.app, binding) !== taskSessionKey(row.app, row)
      || taskTransport(agentDefinitions[row.app].task, row.window_id, row.thread_id)?.transportId !== binding.transportId) return false;
  const pairs = [
    [nativeRequestId, row.native_request_id],
    [nativeMessageId, row.native_message_id || row.dispatch_boundary?.message_id],
    [nativeTurnId, row.cancel_native_turn_id ?? row.native_turn_id ?? row.native_submission?.turnId],
    [generationId, row.cancel_native_generation_id ?? row.native_generation_id],
    [nativeQueueId, row.native_queue_id],
  ].filter(([signal]) => signal != null && signal !== '');
  return pairs.length > 0 && pairs.every(([signal, stored]) => signal === stored);
}

observeNativeTaskChanges((app, threadId, windowId, signal) => Promise.allSettled(heldTasks(app).filter(row => {
  const { binding, captureLocal, poll, transportId, nativeMessageId } = signal;
  if (threadId && row.thread_id !== threadId || windowId && row.window_id !== windowId) return false;
  if (row.state === 'UNKNOWN' || LOCKS.has(row.device+':'+row.task_id) && !pendingCancel(row)) return false;
  if (binding) return matchesNativeSignal(row, signal) && canCheckDispatchTerminal(row);
  if (transportId && taskTransport(agentDefinitions[app].task, row.window_id, row.thread_id)?.transportId !== transportId) return false;
  if (nativeMessageId != null) return row.native_message_id === nativeMessageId && canCheckDispatchTerminal(row)
    && (pendingCancel(row) || captureLocal || wantsTaskEvent(eventScope(row)));
  if (pendingCancel(row) && (threadId || poll || isDesktopTaskApp(app))) return true;
  if (poll) return canCheckDispatchTerminal(row);
  if (isDesktopTaskApp(app)) return observedDesktopTask(row) || desktopSubmitUnconfirmed(row);
  return captureLocal && nativeTaskLedger(app)?.capturePending?.(row) && canCheckDispatchTerminal(row)
    || ['STARTING', 'CREATED', 'SUBMITTING', 'ACKNOWLEDGED', 'RUNNING', 'WAITING'].includes(row.state)
      && wantsTaskEvent(eventScope(row));
}).map(row => {
  const owner = { id: row.device };
  return refreshTask(owner, row.task_id, current => cdpRead.run(AbortSignal.timeout(timing('task_progress_read')), () =>
    withOperation(null, () => awaitCdpRead(readTaskNativeProgress(owner, current, {
      terminalOnly: true, reconcileSubmission: canReconcileNativeSubmission(current),
    })))), { eventRead: true });
})));

function heldTasks(app) {
  return store.activeRows(app);
}

export const recoverKernelTasks = () => taskDispatch.observe({ startup: true, kernelOnly: true });

export function taskCapacityView() {
  return [...APPS].flatMap(app => taskDispatch.activity(app, { details: true }));
}

export function watchQueuedTaskDispatch(start) {
  return taskDispatch.watch((device, id) => cdpRead.run(null, () => withOperation(null, () => start(device, id))));
}

function recoverUnattemptedDispatch(row) {
  if (!dispatchInProgress.has(row.state)) return false;
  if (waitsForIdleQueue(row) && row.dispatch_intent && !row.native_creation
      && ['preflight', 'submit_preflight'].includes(row.dispatch_boundary?.phase)) {
    requeueForIdle(row);
    return true;
  }
  if (recoverableFencedPreflight(row)) {
    requeueForIdle(row, 'native_submit_never_dispatched');
    return true;
  }
  if (row.state !== 'STARTING' || row.thread_id || row.dispatch_boundary?.phase !== 'preflight') return false;
  row.state = row.dispatch_intent ? 'QUEUED' : 'CANCELLED';
  if (row.state === 'CANCELLED') row.cancelled = Date.now();
  row.note = 'native_create_never_dispatched';
  save(row);
  return true;
}

function recoverDispatch(row) {
  if (recoverUnattemptedDispatch(row)) return;
  row.state = 'UNKNOWN';
  if (!row.note) row.note = 'native_' + (row.dispatch_boundary?.phase === 'creating' || !row.thread_id ? 'creation' : 'submit') + '_unconfirmed';
  save(row);
}
function taskOwnsSession(binding, { ignore, queueDevice, tasks = heldTasks() } = {}) {
  const { app } = binding, key = taskSessionKey(app, binding);
  return !!key && tasks.some(row => row.state !== 'UNKNOWN' && row.task_id !== ignore && row.app === app
    && !(row.state === 'QUEUED' && waitsForIdleQueue(row))
    && taskSessionKey(app, row) === key
    && !(queueDevice && row.device === queueDevice
      && ['ACKNOWLEDGED', 'RUNNING', 'WAITING'].includes(row.state) && (row.native_message_id || row.native_queue_id)));
}

// The durable claim reader always matches an exact native session key.
registerNativeTaskOwnership(taskOwnsSession);
registerCodexTaskApprovalOwnership(threadId => heldTasks('codex').find(row =>
  row.window_id === 'backend' && row.thread_id === threadId && row.exclusive_approval_client
  && row.dispatch_isolation?.status !== 'released')?.task_id);

const canTrackTaskQueue = app => agentDefinitions[app]?.task?.capabilities?.taskQueue === true;
export function assertTaskQueue(app) {
  if (waitsForIdleQueue({ app, when: 'queue' })) return;
  if (!agentDefinitions[app]?.task?.capabilities?.nativeQueue)
    throw Object.assign(Error('native_operation_unsupported'), { outcomeUnknown: false });
  // The task action needs the native queue-to-turn receipt, not just the queue button.
  if (!canTrackTaskQueue(app)) throw Object.assign(Error('native_task_control_receipt_unavailable'), { outcomeUnknown: false });
}

const queueDeviceOf = row => row.automatic_route && row.when === 'queue' && !waitsForIdleQueue(row) ? row.device : undefined;

function sessionHolder(binding, ownership) {
  if (fusionSessionReserved(binding)) return 'fusion';
  if (otherDispatchHolder(binding)) return 'other';
  if (taskOwnsSession(binding, ownership)) return 'mcp';
}

export function activeQueueSessions(row) {
  const bindings = new Set(heldTasks(row.app).filter(task => task.project === row.project
    && task.thread_id && task.window_id && task.native_message_id
    && ['ACKNOWLEDGED', 'RUNNING', 'WAITING'].includes(task.state))
    .map(task => JSON.stringify([task.window_id, task.thread_id])));
  return ({ windowId, threadId }) => bindings.has(JSON.stringify([windowId, threadId]));
}

export function reusableSessionFilter(row) {
  if (waitsForIdleQueue(row)) return () => true; // Selection precedes the claim, which is checked at dispatch.
  const tasks = heldTasks(), queueDevice = queueDeviceOf(row);
  return (binding, onHeld) => {
    const holder = sessionHolder(binding, { tasks, queueDevice });
    if (holder) onHeld?.(holder);
    return !holder;
  };
}

export async function reconcileTaskSession({ app, thread_id: threadId, window_id: windowId }) {
  if (taskOwnsSession({ app, threadId, windowId })) await reconcileDispatchClaims({ app, threadId, windowId });
}

function taskSessionAvailable(row, queueDevice, onHeld) {
  if (!row.thread_id) return true;
  const binding = { app: row.app, threadId: row.thread_id, windowId: row.window_id, project: fusionProject(row.project) };
  if (!binding.project) return false;
  const holder = sessionHolder(binding, { ignore: row.task_id, queueDevice });
  if (holder) onHeld?.(holder);
  return !holder;
}

export function assertTaskSessionAvailable(row, diagnostic, stage) {
  const onHeld = diagnostic && (holder => diagnostic.step(stage, 'ra_held', row.thread_id, { holder }));
  if (!taskSessionAvailable(row, queueDeviceOf(row), onHeld))
    throw Object.assign(new Error('native_session_claimed'), { outcomeUnknown: false });
}

export function validateTaskInput(args) {
  if (!APPS.has(args.app)) throw Error('unsupported_task_app');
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

export function createTask(device,args, { automatic, reason, policy, dispatchIntent, operation, retryOf, exclusiveApprovalClient } = {}) {
  const { model, when } = validateTaskInput(args);
  const project=projectRoot(args.project_path);
  const windowId=limit(args.window_id,2048),threadId=limit(args.thread_id,256);
  if (!validTaskAddress(args.app, windowId, threadId) && !isTaskCreationAddress(args.app, windowId, threadId))
    throw Error('task_native_session_must_be_complete');
  const task_id=operation?.taskId ?? uid();
  const row={task_id,device:device.id,app:args.app,project,project_scope:projectScope(project),prompt:args.prompt,
    prompt_sha256:crypto.createHash('sha256').update(args.prompt).digest('hex'),window_id:windowId,
    thread_id:threadId,model,when,effort:args.effort||'',fast:args.fast||'',state:'QUEUED',attempt:0,created:Date.now(),
    updated:Date.now(),native_message_id:'',pending:null,output:'',error:'',note:'',
    mode:threadId?'existing_session':(agentDefinitions[args.app]?.task?.creationMode || 'new_native_session')};
  if (operation) {
    if (operation.owner) row.owner = operation.owner;
    row.operation_id = operation.operationId;
    row.operation_input_sha256 = operation.inputSha256;
  }
  if (retryOf) row.retry_of = retryOf;
  if (policy) row.session_policy = policy;
  if (exclusiveApprovalClient) row.exclusive_approval_client = exclusiveApprovalClient;
  if (!threadId && args.approval_mode !== undefined) row.requested_approval_mode = args.approval_mode;
  if (automatic) row.automatic_route = true;
  if (reason) row.reason = reason;
  if (dispatchIntent) row.dispatch_intent = taskDispatch.intentFor(row.app, dispatchIntent);
  if (threadId && reason) row.sessionRoute = 'reused';
  if (threadId && (policy || reason) && !waitsForIdleQueue(row)) assertTaskSessionAvailable(row);
  save(row,true);
  return publicTask(row);
}
export function listTasks(device, options, readKernel = false) {
  const { rows, ...page } = store.list(device.id, options);
  const ids = readKernel ? rows.filter(row => ownerOf(row) === 'kernel').map(row => row.task_id) : [];
  if (ids.length) {
    try {
      const owned = new Map(kernelRead('task', ids).filter(row => row.device === device.id).map(row => [row.task_id, row]));
      return { ...page, tasks: rows.map(row => publicTask(owned.get(row.task_id) ?? row)) };
    } catch (error) {
      if (error.message !== 'kernel_unavailable') throw error;
      return { ...page, kernel_available: false, tasks: rows.map(row => publicTask(row)) };
    }
  }
  return { ...page, tasks: rows.map(row => publicTask(row)) };
}
const archivedTask = row => ({ ...publicTask(row), archived: true, state_source: 'task_archive',
  fresh: false, recovery: unknownRecovery(row, true), next_action: 'review_archived_task' });
export function getStoredTask(device,id, readKernel = false) {
  const { row, archived } = lookup(device, id);
  if (readKernel && !archived && ownerOf(row) === 'kernel') {
    try {
      const [confirmed] = kernelRead('task', [id]);
      if (confirmed && confirmed.device === device.id) return publicTask(confirmed);
    } catch (error) {
      if (error.message !== 'kernel_unavailable') throw error;
      return { ...publicTask(row), kernel_available: false };
    }
  }
  return archived ? archivedTask(row) : publicTask(row);
}
export function readStoredTaskOutput(device, { task_id, if_version }) {
  const { row, archived } = lookup(device, task_id);
  const { app, state, updated, native_error } = row;
  const progress = row.progress || '', output = row.output || '';
  const version = crypto.createHash('sha256').update(JSON.stringify([task_id, progress, output])).digest('hex');
  return { task_id, app, state, error: row.error || '', ...(native_error && { native_error }),
    ...(archived && { archived: true }), updated, state_source: archived ? 'task_archive' : 'task_ledger', fresh: false,
    ...taskNextAction(row), ...(archived && { recovery: unknownRecovery(row, true), next_action: 'review_archived_task' }),
    version, stored_char_limit: taskOutputLimit,
    ...(progress.length >= taskOutputLimit && { progress_at_limit: true }),
    ...(output.length >= taskOutputLimit && { output_at_limit: true }),
    ...(if_version === version ? { unchanged: true } : { progress, output }) };
}

// Preview the existing ledger output only if it belongs to the same snapshot.
export function taskOutputPreview(device, task) {
  if (!['COMPLETED', 'FAILED', 'CANCELLED'].includes(task.state)) return undefined;
  const output = readStoredTaskOutput(device, task);
  if (task.state !== output.state || task.updated !== output.updated || (task.output || '') !== output.output) return undefined;
  const bytes = Buffer.from(output.output);
  const truncated = bytes.length > 1536;
  return { version: output.version, available: bytes.length > 0,
    ...(bytes.length && { preview: textFromBytes(bytes.subarray(0, 1536), truncated),
      truncated, stored_at_limit: Boolean(output.output_at_limit) }) };
}

export const taskRetentionStats = device => store.retentionStats(device.id);
export const listTaskUnknownSources = (device, options) => store.unknownSources(device.id, options);

const canReconcileAdapterSubmission = row => nativeTaskLedger(row.app)?.canReconcile?.(row) === true;
function markNativePreflight(row) {
  Object.assign(row, nativeTaskLedger(row.app)?.preflight?.(row));
}

function setNativeCreation(row, created) {
  row.window_id=created.window_id || '';row.thread_id=created.thread_id;
  row.native_creation={task_id:row.task_id,app:row.app,project:row.project,
    window_id:row.window_id,thread_id:created.thread_id,transport:created.transport,at:Date.now(),
    ...(created.model_unconfirmed ? { model_unconfirmed: true } : {})};
  row.sessionRoute='created';
  markNativePreflight(row);
}

export function recordLateNativeCreation(device, id, receipt) {
  return exclusive(device.id+':'+id, async () => {
    const row=load(device,id);
    const ledger = nativeTaskLedger(row.app);
    if (!ledger?.lateCreation?.(row, receipt)) return;
    setNativeCreation(row, receipt);
    row.note=ledger.submitNote;
    row.dispatch_boundary={phase:'created', at:Date.now()};
    save(row);
    scheduleTaskReconciliation(row);
  });
}

export function recordNativeReceipt(device, id, receipt, source) {
  return exclusive(device.id+':'+id, async () => {
    const row = load(device,id);
    const patch = nativeTaskLedger(row.app)?.lateReceipt?.(row, receipt, source);
    if (!patch) return;
    row.native_request_id = row.task_id;
    row.native_message_id = patch.messageId;
    if (patch.accepted) {
      row.state = 'ACKNOWLEDGED';
      row.submitted = Date.now();
      row.error = '';
      row.note = patch.note || '';
      if (patch.queueId) {
        row.native_queued = true;
        row.native_queue_id = patch.queueId;
      }
      if (patch.submission) row.native_submission = patch.submission;
    }
    save(row);
    if (!row.native_queued) scheduleTaskReconciliation(row);
  });
}

function requeueForIdle(row, note = idleQueueWait) {
  row.state = 'QUEUED';
  row.note = note;
  row.native_request_id = '';
  delete row.dispatch_boundary;
  save(row);
  return publicTask(row);
}

export async function startTask(device,id,sendExisting,createNative, { compact, routeNative, dispatchIntent, durableOnly, authorizeDispatch, startOperationId, terminalIfUnqueued } = {}) {
  return exclusive(device.id+':'+id,async()=>{
    let row=load(device,id);
    if(row.state!=='QUEUED'||durableOnly&&!row.dispatch_intent)return publicTask(row);
    const firstStart = startOperationId && !row.start_operation_id;
    const idleQueue = waitsForIdleQueue(row);
    if (idleQueue && !(row.dispatch_intent || dispatchIntent)) throw Error('durable_dispatch_not_authorized');
    const enroll = dispatchIntent && (idleQueue || limitedDispatch(row) && row.when === 'idle') && !row.dispatch_intent;
    if (enroll) {
      authorizeDispatch(dispatchIntent);
      row.dispatch_intent = taskDispatch.intentFor(row.app, dispatchIntent);
    }
    if (firstStart) row.start_operation_id = startOperationId;
    if (firstStart || enroll) save(row);
    if (row.dispatch_intent && !authorizeDispatch) throw Error('durable_dispatch_not_authorized');
    if (row.thread_id && (compact || row.session_policy || row.reason)) await reconcileTaskSession(row);
    row=load(device,id);
    if (row.state !== 'QUEUED') return publicTask(row);
    let selectedIdleRoute;
    if (idleQueue && row.automatic_route && !row.thread_id && routeNative) {
      selectedIdleRoute = await withTaskDiagnostic(taskDiagnostic(row), () => routeNative(row));
      if (selectedIdleRoute.sessionRoute === 'reused') {
        row.window_id = selectedIdleRoute.window_id || '';
        row.thread_id = selectedIdleRoute.thread_id;
        row.reason = selectedIdleRoute.reason;
        row.routing_settings = selectedIdleRoute.settings;
        row.mode = 'existing_session';
        row.sessionRoute = 'reused';
        save(row);
      }
    }
    let seatClaim;
    if (limitedDispatch(row) || idleQueue) {
      const kernelDecides = ownerOf(row) === 'kernel' && storageRoot();
      const admit = () => {
        if (!kernelDecides) return taskDispatch.admission(row);
        const answer = claimKernelSeat(row);
        if (answer.admitted) {
          seatClaim = answer.claim_id;
          return {};
        }
        const { app, limit, in_use: inUse, available, complete } = answer.capacity;
        return { capacity: { app, limit, inUse, available, complete },
          reason: answer.reason === 'dispatch_capacity_full' ? answer.reason : 'dispatch_queue_pending' };
      };
      let admission = admit();
      if (admission.reason === 'dispatch_capacity_full') {
        await taskDispatch.reconcileCapacity({ app: row.app });
        row=load(device,id);
        if (row.state !== 'QUEUED') return publicTask(row);
        admission = admit();
      }
      if (!kernelDecides && !admission.reason && ownerOf(row) === 'kernel') {
        const admitted = await askKernelToCheckSeat(row.task_id, holders =>
          !taskDispatch.admission(row, taskDispatch.activity(row.app, { rows: holders })).reason);
        row = load(device, id);
        admission = taskDispatch.admission(row);
        if (!admitted && !admission.reason) admission = { reason: 'dispatch_queue_pending' };
      }
      const { capacity, reason } = admission;
      if (reason && terminalIfUnqueued && !row.dispatch_intent) {
        // No submission has started and this caller cannot authorize a durable
        // wait. Close this attempt so only an explicitly authorized new one runs.
        row.state = 'CANCELLED';
        row.cancelled = Date.now();
        row.note = row.error = reason;
        save(row);
        return publicTask(row);
      }
      if (reason === 'dispatch_capacity_full') {
        const blocked = upsertOutbound(row, 'blocked', 'dispatch_capacity_full', 'dispatch_capacity_full');
        if (blocked) {
          blocked.continuation = { ...blocked.continuation, source: 'dispatch_capacity',
            waiting_reason: 'dispatch_capacity_full', next_action: 'review_dispatch_capacity' };
          save(row);
        }
        taskEvent(row, 'blocked', 'dispatch_capacity_full', 'dispatch_capacity_full');
        return { ...publicTask(row, { waitingReason: reason }), dispatchCapacity: capacity, reason };
      }
      if (reason) return { ...publicTask(row, { waitingReason: reason }), reason };
    }
    try {
      if (!idleQueue && (compact || row.session_policy || row.reason)) assertTaskSessionAvailable(row);
      taskEventDiagnostic(row, 'dispatch', { reason: 'dispatch_started', mode: row.when });
      if (row.thread_id && !row.automatic_route)
        taskEventDiagnostic(row, 'selection', { reason: row.reason || 'explicit_thread' });
      row.state = 'STARTING';
      row.dispatch_boundary = { phase: 'preflight', at: Date.now(), ...(seatClaim && { claim_id: seatClaim }) };
      markNativePreflight(row);
      save(row);
    } catch (error) {
      if (seatClaim) releaseKernelSeat(row, seatClaim);
      throw error;
    }
    let diagnostic;
    const ledger = nativeTaskLedger(row.app);
    const diagnosticError = error => ledger?.diagnosticError?.(error);
    const boundary = (phase, details = {}) => {
      row.dispatch_boundary={phase, at:Date.now(), ...details};
      save(row);
    };
    const bindCreated = (created, duringSubmit = false) => {
      const expected = taskTransport(agentDefinitions[row.app].task, row.window_id, row.thread_id);
      const actual = taskTransport(agentDefinitions[row.app].task, created?.window_id, created?.thread_id);
      if (!hasTaskAddress(row.app, created?.window_id, created?.thread_id) || expected?.transportId !== actual?.transportId
          || row.window_id && row.window_id !== created.window_id
          || !created.window_id && actual?.transportId !== created.transport)
        throw Error('native_creation_identity_mismatch');
      setNativeCreation(row, created);
      diagnostic?.step('creation', 'native_creation_ack', row.thread_id);
      if (duringSubmit) {
        row.dispatch_boundary.thread_id = row.thread_id;
        save(row);
      } else {
        row.state='CREATED';
        boundary('created');
      }
      taskEventDiagnostic(row, 'selection', { reason: 'session_created' });
    };
    try{
      if (row.dispatch_intent) authorizeDispatch(row.dispatch_intent);
      validateNativeTask({ ...row, model: taskModel(row.model) });
      if (row.when === 'queue') assertTaskQueue(row.app);
      else if (!taskSendModes(row.app, row.window_id, true).includes(row.when || 'idle'))
        throw Error('native_task_control_receipt_unavailable');
      if(taskProjectChanged(row))throw Error('task_project_changed');
      if (row.automatic_route && !(idleQueue && row.thread_id)) {
        await reconcileDispatchClaims({ app: row.app, project: row.project });
        diagnostic = ledger?.startDiagnostic?.(row);
        const route = selectedIdleRoute || await withTaskDiagnostic(taskDiagnostic(row), () => routeNative(row, diagnostic));
        diagnostic?.step('selection', route.reason, route.thread_id, { reused: route.sessionRoute === 'reused' });
        taskEventDiagnostic(row, 'selection', {
          reason: route.sessionRoute === 'reused' ? 'session_reused' : route.reason || 'automatic_new',
          native_reason: route.reason, thread_id: route.thread_id, window_id: route.window_id,
        });
        row.reason = route.reason;
        if (route.native_reason) row.native_route_reason = route.native_reason;
        row.routing_settings = route.settings;
        if (route.sessionRoute === 'reused') {
          row.window_id = route.window_id || '';
          row.thread_id = route.thread_id;
          if (!idleQueue) {
            try { assertTaskSessionAvailable(row, diagnostic, 'claim'); }
            catch (error) {
              if (error.message !== 'native_session_claimed') throw error;
              row.window_id = row.thread_id = '';
              row.reason = 'target_busy';
            }
          }
          if (row.thread_id) {
            if (!idleQueue) diagnostic?.step('claim', 'accepted', row.thread_id);
            row.mode = 'existing_session';
            row.sessionRoute = 'reused';
            markNativePreflight(row);
            save(row);
          }
        }
        if (idleQueue && !row.thread_id && route.reason === 'target_busy') return requeueForIdle(row);
        if (row.when === 'queue' && !row.thread_id)
          throw Error(route.reason === 'ambiguous_reusable_session' ? route.reason : 'no_reusable_session');
        if (!row.thread_id) diagnostic?.step('fallback', row.reason, route.thread_id,
          { from: route.sessionRoute === 'reused' ? 'claim' : 'selection' });
      }
      if (idleQueue && (!row.thread_id || row.mode !== 'existing_session')) throw Error('no_reusable_session');
      if (idleQueue && (taskDispatch.idleQueuePredecessor(row) || !taskSessionAvailable(row))) return requeueForIdle(row);
      const create = async () => {
        if(typeof createNative!=='function')throw Error('native_creation_adapter_unavailable');
        // B2 correction: only new Codex sessions default to Approve for me. Reused sessions keep native settings.
        const defaultApproval = agentDefinitions[row.app]?.task?.defaultNewApproval;
    if (defaultApproval && row.requested_approval_mode === undefined) row.requested_approval_mode = defaultApproval;
        const created = await withTaskDiagnostic(taskDiagnostic(row), () =>
          createNative(row, () => boundary('creating'), bindCreated));
        if (!hasTaskAddress(row.app, created?.window_id, created?.thread_id)) throw Error('native_independent_session_unconfirmed');
        if (!row.native_creation) bindCreated(created);
        if (compact || row.session_policy || row.automatic_route || row.reason)
          assertTaskSessionAvailable(row, diagnostic, 'creation_claim');
      };
      // Some native composers assign the session ID only on the first send.
      // Keep the original task and write boundary when the ID is observed.
      const materializeOnSend = () => row.mode !== 'existing_session' && !row.thread_id
        && taskTransport(agentDefinitions[row.app].task, row.window_id)?.materializeOnSend;
      const submit = async () => {
        const materializes = materializeOnSend();
        if (!taskSendModes(row.app, row.window_id, true).includes(row.when || 'idle'))
          throw Object.assign(Error('native_task_control_receipt_unavailable'), { outcomeUnknown: false });
        row.state='SUBMITTING';
        row.native_request_id=row.task_id;
        if (ledger?.submitNote) row.note=ledger.submitNote;
        if (ledger?.requiresCommit?.(row)) markNativePreflight(row);
        boundary('submit_preflight');
        taskEventDiagnostic(row, 'submit', { reason: 'native_submit_preflight', mode: row.when });
        if(typeof sendExisting!=='function')throw Error('native_adapter_not_connected');
        const beforeSubmit = ({ threadId, requestId, method, messageId }) => {
          if (threadId !== row.thread_id || requestId !== row.task_id) throw Error('native_submit_identity_mismatch');
          diagnostic?.step('native_commit', method, row.thread_id);
          boundary('submitting', { request_id:requestId, thread_id:threadId, method,
            ...(messageId ? { message_id:messageId } : {}) });
          taskEventDiagnostic(row, 'submit', { reason: 'native_write_started', method });
        };
        const beforeNativeCommit = ledger?.requiresCommit?.(row) ? proof => {
          const patch = ledger.commit(row, proof);
          if (compact || row.session_policy || row.reason) assertTaskSessionAvailable(row, diagnostic, 'commit_claim');
          Object.assign(row, patch);
          beforeSubmit(proof);
        } : undefined;
        return withTaskDiagnostic(taskDiagnostic(row), () => sendExisting(row, approval => {
          row.approval_initialization = approval;
          save(row);
        }, beforeNativeCommit, beforeSubmit, diagnostic, materializes ? created => {
          if (row.state !== 'SUBMITTING' || row.thread_id || row.dispatch_boundary.phase !== 'submitting')
            throw Error('native_creation_identity_mismatch');
          bindCreated(created, true);
        } : undefined));
      };
      if (row.mode !== 'existing_session' && !materializeOnSend()) await create();
      let outcome;
      try { outcome = await submit(); }
      catch (error) {
        diagnostic?.step('submit_rejected', diagnosticError(error), row.thread_id, { before_write: error.outcomeUnknown === false });
        const reason = error.routingReason || (['native_session_claimed', 'session_busy_or_waiting',
          'native_window_busy_waiting_or_draft'].includes(error.code || error.message) ? 'target_busy' : '');
        if (idleQueue && error.outcomeUnknown === false && reason === 'target_busy') return requeueForIdle(row);
        if (!row.automatic_route || row.sessionRoute !== 'reused' || error.outcomeUnknown !== false || !reason) throw error;
        if (row.when === 'queue') { row.reason = reason; throw error; }
        diagnostic?.step('fallback', diagnosticError(error), row.thread_id, { from: 'submit' });
        row.window_id = row.thread_id = row.native_request_id = row.note = '';
        nativeTaskLedger(row.app)?.reset?.(row);
        row.mode = agentDefinitions[row.app]?.task?.creationMode || 'new_native_session';
        delete row.sessionRoute;
        row.reason = reason;
        row.state = 'STARTING';
        boundary('preflight');
        await create();
        outcome = await submit();
      }
      if ((outcome?.app && outcome.app !== row.app) || (outcome?.window_id && outcome.window_id !== row.window_id)
          || (outcome?.thread_id && outcome.thread_id !== row.thread_id) || (outcome?.request_id && outcome.request_id !== id)
          || (row.dispatch_boundary.message_id && outcome?.native_message_id && outcome.native_message_id !== row.dispatch_boundary.message_id))
        throw Error('native_submit_identity_mismatch');
      if (outcome?.native_submit_observation) row.native_submit_observation = outcome.native_submit_observation;
      taskEventDiagnostic(row, 'receipt', {
        reason: outcome?.error || outcome?.reason || (outcome?.state === 'ACKNOWLEDGED' ? 'readback_matched' : 'readback_unconfirmed'),
        to: outcome?.state, native_message_id: outcome?.native_message_id, native_queue_id: outcome?.native_queue_id,
        native_turn_id: outcome?.native_turn_id, ...row.native_submit_observation,
      });
      if(outcome?.native_message_id)row.native_message_id=outcome.native_message_id;
      row.native_request_id=String(outcome?.request_id||row.native_request_id||'').slice(0,160);
      row.native_queued=outcome?.queued===true;
      row.native_queue_id=outcome?.native_queue_id||'';
      if (outcome?.state === 'FAILED' && outcome.native_error) {
        if (outcome.native_turn_id != null) row.native_turn_id = outcome.native_turn_id;
        row.state = 'FAILED';
        row.error = row.note = limit(outcome.error, 300);
        row.native_error = limit(outcome.native_error, 2000);
        row.pending = null;
        save(row);
        return publicTask(row);
      }
      if (outcome?.state !== 'ACKNOWLEDGED' || idleQueue && row.native_queued
          || !(outcome.native_message_id || row.native_queued && row.native_queue_id))
        throw Error(outcome?.reason||'native_submit_not_confirmed');
      if (!row.native_queued) {
        if (nativeTaskLedger(row.app)?.requiresSubmission && !outcome.native_submission)
          throw Error('native_submission_receipt_missing');
        if (outcome.native_submission) row.native_submission=outcome.native_submission;
      }
      if (outcome.native_turn_id != null) row.native_turn_id = outcome.native_turn_id;
      if (outcome.native_generation_id) row.native_generation_id = outcome.native_generation_id;
      diagnostic?.step('result', 'acknowledged', row.thread_id);
      row.state='ACKNOWLEDGED';row.submitted=Date.now();row.note=row.native_queued?'native_queue_acknowledged':'';
      if (!row.native_queued && row.native_turn_id != null && matchesWaitingRequest({
        pending: outcome.pending, nativeTurnId: row.native_turn_id, nativeGenerationId: row.native_generation_id,
      }, row.native_message_id)) {
        row.state = 'WAITING';
        row.pending = outcome.pending;
        rememberWaitingEvent(row, [row.native_turn_id, row.pending.kind, row.pending.id]);
      }
      save(row);
      if (observedDesktopTask(row)) setImmediate(() => signalNativeTaskChange(row.app, row.thread_id, row.window_id));
      else if (!row.native_queued) scheduleTaskReconciliation(row);
      return publicTask(row);
    } catch(error){
      if (hasTaskAddress(row.app, error?.created_session?.window_id, error?.created_session?.thread_id) && !row.native_creation)
        bindCreated(error.created_session);
      Object.assign(row, taskStartFailure(row, error, IS_WIN, nativeTaskLedger(row.app)?.preflightUncommitted?.(row)));
      diagnostic?.step('result', diagnosticError(error), row.thread_id, { state: row.state });
      row.error=limit(error.message,400);
      if (row.error === 'native_setting_not_available' && error.setting_feedback) row.setting_feedback = error.setting_feedback;
      if (error.nativeSubmitObservation) row.native_submit_observation = error.nativeSubmitObservation;
      taskEventDiagnostic(row, row.dispatch_boundary?.phase === 'preflight' ? 'selection' : 'receipt', {
        reason: error, to: row.state, ...row.native_submit_observation,
      });
      if (row.error === 'native_opencode_submission_failed' && error.nativeError)
        row.native_error=limit(error.nativeError,2000);
      save(row);
      if (error.outcomeUnknown !== false && row.state === 'UNKNOWN') checkLateTaskSubmission(row);
      else if (canCheckDispatchTerminal(row)) scheduleTaskReconciliation(row);
      return publicTask(row);
    }
  });
}
function saveNativeInterruption(row, proof) {
  const interruptedNote = nativeTaskLedger(row.app).interruptedNote;
  const isolation = dispatchIsolation(row, proof.dispatchOccupancy, interruptedNote);
  if (isolatedNativeInterruption(row) && isolation === row.dispatch_isolation) return;
  row.state='UNKNOWN';row.note=interruptedNote;row.error=interruptedNote;row.pending=null;
  row.dispatch_isolation=isolation;
  save(row);
}
export async function refreshTask(device,id,readExisting, { terminalOnly = false, eventRead = false, automatic = eventRead, unknownTerminalOnly = false } = {}) {
  const { row, archived } = lookup(device, id);
  if (archived) return archivedTask(row);
  if (!automatic && row.state === 'UNKNOWN') {
    const recovery = unknownRecovery(row, false, true);
    if (recovery.status === 'unavailable') return { ...publicTask(row), recovery, next_action: 'review_unconfirmed_task' };
  }
  if (!automatic) await dispatchRecovery(row.app);
  return exclusive(device.id+':'+id, () => refreshTaskRow(load(device,id), readExisting, { terminalOnly, eventRead, automatic, unknownTerminalOnly }));
}

function recordUnknownSettlement(row, operationId, basis, proof) {
  row.cancel_operation_id = operationId;
  row.unknown_settlement = { basis, observed_at: Date.now(), previous_note: row.note, previous_error: row.error,
    ...(proof.nativeTurnId != null && proof.nativeTurnId !== '' ? { turn_id: proof.nativeTurnId } : {}),
    ...(proof.lastUserMessageId ? { native_message_id: proof.lastUserMessageId } : {}) };
}

function settleUnsubmittedUnknown(row, operationId, basis, proof) {
  recordUnknownSettlement(row, operationId, basis, proof);
  row.state='CANCELLED';row.cancelled=Date.now();row.note='native_submit_never_dispatched';save(row);
  return publicTask(row);
}

// Occupancy is separate from completion: a fresh idle read can release a seat
// while the original dispatch and its unresolved outcome stay in the ledger.
export async function reconcileTaskOccupancy(device, id, { manual = false, operationId, authorize, startup = false } = {}) {
  return exclusive(device.id + ':' + id, async () => {
    const row = load(device, id);
    authorize?.();
    if (settled.has(row.state) || row.state === 'QUEUED' || row.state === 'UNKNOWN' && !manual)
      return publicTask(row);
    let status, failure;
    const projectChanged = storedTaskProjectChanged(row);
    if (startup && !projectChanged && recoverUnattemptedDispatch(row)) return publicTask(row);
    if (!projectChanged && row.thread_id) {
      const read = task => cdpRead.run(AbortSignal.timeout(timing('task_progress_read')), () => withOperation(null, () =>
        awaitCdpRead(readTaskNativeProgress(device, task, {
          occupancy: true, terminalOnly: false, reconcileSubmission: canReconcileNativeSubmission(task),
          manualSubmission: manual && canReconcileSubmissionManually(task),
        }))));
      try {
        // The regular ledger reducer owns all terminal and approval transitions.
        await refreshTaskRow(row, async task => {
          const observation = await read(task);
          authorize?.();
          status = observation;
          return status;
        }, { occupancy: true, terminalOnly: !manual, automatic: !manual });
        if (!status && !settled.has(row.state)) status = await read(row);
      } catch (error) {
        failure = publicErrorCode(error);
      }
    }
    authorize?.();
    taskEventDiagnostic(row, 'reconcile', {
      reason: startup ? 'relay_startup' : manual ? 'manual_reconcile' : status ? 'reconcile_observed' : 'reconcile_unavailable',
      native_reason: status?.note || failure, available: status?.available, busy: status?.busy,
      waiting: !!status?.waiting, terminal: settled.has(row.state), to: row.state,
      observed_message_id: status?.lastUserMessageId,
    }, operationId);
    if (settled.has(row.state)) return publicTask(row, { nativeObservedAt: status ? Date.now() : undefined });
    const now = Date.now();
    const clear = status?.dispatchOccupancy === 'clear' || status?.nativeIdle;
    const interruptedDispatch = startup && dispatchInProgress.has(row.state);
    const missingBinding = startup && !row.thread_id && !interruptedDispatch;
    const detached = status?.adapterDetached || status?.nativeGone || projectChanged || missingBinding;
    if (pendingCancel(row) && !manual && !(startup && detached)) {
      if (startup && row.cancel_deadline_at <= now) expireCancel(row);
      else manageCancelDeadline(row);
      return publicTask(row);
    }
    const receipt = row.native_message_id || row.dispatch_boundary?.message_id;
    const active = status?.available && !status.nativeLivenessUnavailable && (
      row.native_queued && row.native_queue_id && status.queueId === row.native_queue_id
      || (status.currentTurn || status.exactActive) && receipt && status.lastUserMessageId === receipt
        && (row.native_turn_id == null || row.native_turn_id === status.nativeTurnId)
        && (!row.native_generation_id || row.native_generation_id === status.nativeGenerationId)
        && (status.busy || status.waiting));
    if (active && !detached && !clear && !interruptedDispatch && row.state !== 'UNKNOWN') {
      row.dispatch_native_observed_at = now;
      if (row.state === 'ACKNOWLEDGED' && !row.native_queued && status.exactActive) row.state = 'RUNNING';
      delete row.dispatch_unverified_at;
      save(row, false, { preserveUpdated: true });
      return publicTask(row, { nativeObservedAt: now });
    }
    const basis = projectChanged ? 'task_project_changed' : missingBinding ? 'native_session_binding_missing'
      : status?.note || failure || (interruptedDispatch ? row.dispatch_boundary?.phase : undefined);
    const staleAt = row.dispatch_native_observed_at || row.dispatch_unverified_at || now;
    if (row.state !== 'UNKNOWN' && (clear || detached || manual || interruptedDispatch || now - staleAt >= 2 * dispatchObservationInterval())) {
      const previous = row.state;
      row.state = 'UNKNOWN';
      row.note = detached ? (basis || 'native_query_detached')
        : clear ? 'native_idle_without_terminal_result'
          : interruptedDispatch ? 'native_dispatch_unconfirmed_after_restart' : 'native_occupancy_unverified';
      row.error = row.note;
      row.pending = null;
      delete row.cancel_requested;
      delete row.cancel_waiting;
      row.occupancy_release = { previous_state: previous, reason: row.note, observed_at: now,
        ...(basis ? { native_reason: basis } : {}), ...(startup ? { source: 'relay_startup' } : {}),
        ...(operationId ? { operation_id: operationId } : {}) };
      if (clear || status?.adapterDetached || status?.nativeGone) row.dispatch_native_observed_at = now;
      save(row);
    } else if (row.state !== 'UNKNOWN' && !row.dispatch_unverified_at && !row.dispatch_native_observed_at) {
      row.dispatch_unverified_at = now;
      save(row, false, { preserveUpdated: true });
    }
    return publicTask(row);
  });
}

async function refreshTaskRow(row, readExisting, { terminalOnly, eventRead, automatic, cancelOperationId, occupancy, lateSubmission, unknownTerminalOnly } = {}) {
    if (unknownTerminalOnly ? !canVerifyUnknownTerminal(row) : automatic && row.state === 'UNKNOWN') return publicTask(row);
    if (terminalOnly && !canCheckDispatchTerminal(row)) return;
    if (storedTaskProjectChanged(row)) return publicTask({ ...row, note: 'task_project_changed' });
    if (!occupancy && dispatchInProgress.has(row.state) && !canReconcileAdapterSubmission(row)) {
      if (dispatchRecovery(row.app)) return publicTask(row);
      recoverDispatch(row);
    }
    if (automatic && !unknownTerminalOnly && row.state === 'UNKNOWN') return publicTask(row);
    const desktop = isDesktopTaskApp(row.app);
    const ledger = nativeTaskLedger(row.app);
    if (eventRead && !canCheckDispatchTerminal(row)) return;
    if (agentDefinitions[row.app]?.task?.reconcileRetiredRequests && row.state === 'CANCELLED'
        && row.note === 'native_cancel_acknowledged' && row.pending && typeof readExisting === 'function') {
      const status = await readExisting(row).catch(() => null);
      if (status?.retiredRequestId === row.pending.id) {
        row.pending = null;
        row.note = 'native_cancel_aborted_request_confirmed';
        save(row);
      }
    }
    if(['QUEUED','FAILED','CANCELLED','COMPLETED'].includes(row.state)){
      if (ledger?.reconcileApproval && row.approval_response?.state==='UNCONFIRMED' && row.approval_native_command
          && typeof readExisting==='function') {
        let status;
        try { status=await readExisting(row); } catch { /* Preserve the terminal task and pending receipt. */ }
        if (ledger?.reconcileApproval?.(row,status?.commandApproval)) save(row);
      }
      return publicTask(row);
    }
    if (isDesktopTaskApp(row.app) && row.native_queued) {
      return row.state === 'UNKNOWN' ? publicTask(row)
        : publicTask({...row,state:'ACKNOWLEDGED',note:'native_queue_promotion_receipt_unavailable'});
    }
    if (canReconcileAdapterSubmission(row) && typeof readExisting==='function') {
      let proof;
      try { proof = await readExisting(row); } catch { return publicTask(row); }
      const verified = ledger?.classifySubmission?.(row, proof);
      if (!verified) return publicTask(row);
      const { disposition, note, messageId, queueId, submission } = verified;
      if (unknownTerminalOnly && !['not_submitted', 'cancelled', 'completed', 'failed'].includes(disposition)) return publicTask(row);
      if (disposition === 'not_submitted' && taskSessionAvailable(row)) {
        if (cancelOperationId) recordUnknownSettlement(row, cancelOperationId, 'native_submit_never_dispatched', proof);
        row.state='CANCELLED'; row.cancelled=Date.now(); row.note=note; save(row);
      } else if (disposition === 'queued' && !cancelOperationId) {
        row.state='ACKNOWLEDGED'; row.native_queued=true; row.native_queue_id=queueId;
        row.native_message_id=messageId; row.submitted=Date.now(); row.error=''; row.note='native_queue_acknowledged'; save(row);
      } else if (disposition === 'interrupted' && !cancelOperationId) {
        row.native_message_id=messageId; row.native_submission=submission; row.submitted=Date.now();
        saveNativeInterruption(row, proof);
      } else if (['cancelled', 'interrupted', 'completed', 'failed'].includes(disposition) || disposition === 'active' && !cancelOperationId) {
        const stopped = disposition === 'cancelled' || disposition === 'interrupted';
        const completed = disposition === 'completed', failed = disposition === 'failed';
        if (cancelOperationId) recordUnknownSettlement(row, cancelOperationId,
          disposition === 'interrupted' ? 'native_turn_interruption_confirmed' : 'native_turn_terminal', proof);
        row.state=stopped?'CANCELLED':completed?'COMPLETED':failed?'FAILED':proof.waiting?'WAITING':'RUNNING';
        if (stopped) { row.cancelled=Date.now(); row.pending=null; }
        if (completed) { row.completed=Date.now(); row.output=limit(proof.text,taskOutputLimit); }
        if ((stopped || completed || failed) && proof.adapterResultId) row.native_result_id=proof.adapterResultId;
        if (row.state === 'WAITING' && ['permission','question'].includes(proof.pending?.kind)
            && REQUEST_ID.test(proof.pending.id || '')) row.pending=proof.pending;
        row.native_message_id=messageId; row.native_submission=submission;
        if (proof.nativeTurnId && row.native_turn_id == null) row.native_turn_id=proof.nativeTurnId;
        if (disposition !== 'interrupted') row.submitted=Date.now();
        row.error=failed?limit(proof.error||'native_turn_failed',2000):'';
        row.note=stopped?'native_turn_interruption_confirmed':note;
        const attention = row.state === 'WAITING' && waitingEventEvidence(row, proof);
        rememberWaitingEvent(row, attention && [attention.turnId, attention.id]);
        save(row);
      }
      return publicTask(row);
    }
    if (!unknownTerminalOnly && canInspectInterruptedRouting(row) && typeof readExisting === 'function') {
      let proof;
      try { proof=await readExisting(row); } catch { /* Preserve the original request and existing occupancy assessment. */ }
      if (cancelOperationId) {
        if (proof?.available && proof.dispatchOccupancy === 'clear' && taskSessionAvailable(row))
          return settleUnsubmittedUnknown(row, cancelOperationId, 'native_routing_never_dispatched', proof);
        return publicTask(row);
      }
      const isolation = dispatchIsolation(row, proof?.dispatchOccupancy, 'native_thread_turns_queue_and_requests',
        () => taskSessionAvailable(row));
      if (isolation !== row.dispatch_isolation) {
        row.dispatch_isolation=isolation;
        save(row);
      }
      return publicTask(row);
    }
    const unsubmittedNote = emptyCreationNote(row);
    if (row.state === 'UNKNOWN' && !eventRead && unsubmittedNote && typeof readExisting === 'function') {
      let proof;
      try { proof = await readExisting(row); } catch { return publicTask(row); }
      if (proof?.available && proof.notSubmitted && !proof.busy && !proof.waiting && !proof.pending
          && !proof.lastUserMessageId && !proof.queueId && !proof.exactActive && taskSessionAvailable(row)) {
        if (cancelOperationId) recordUnknownSettlement(row, cancelOperationId, 'native_submit_never_dispatched', proof);
        row.state='CANCELLED';row.cancelled=Date.now();row.note=unsubmittedNote;save(row);
      }
      return publicTask(row);
    }
    const cancelling = unconfirmedCancel(row);
    const approving = unconfirmedApproval(row);
    const fencedSubmission = (!terminalOnly || occupancy || lateSubmission) && !eventRead && canReconcileFencedSubmission(row);
    const submitting = fencedSubmission || (row.state === 'UNKNOWN' || occupancy && row.state === 'SUBMITTING')
      && desktopSubmitUnconfirmed(row);
    const manualSubmission = !automatic && !terminalOnly && !eventRead && !cancelOperationId
      && canReconcileSubmissionManually(row) && !storedTaskProjectChanged(row);
    if (row.state === 'UNKNOWN' && !unknownTerminalOnly && !cancelOperationId && !cancelling && !approving && !submitting
        && !manualSubmission && !isolatedNativeInterruption(row) && !row.occupancy_release)
      return publicTask(row);
    if(!row.thread_id)return publicTask({...row,state:'UNKNOWN',note:'native_session_not_confirmed'});
    {
      if(typeof readExisting!=='function')return publicTask({...row,note:'native_status_adapter_unavailable'});
      let status;
      try { status=await readExisting(row); }
      catch (error) { if (row.state === 'UNKNOWN') return publicTask(row); throw error; }
      const observedAt = Date.now();
      const confirmedCompletion = status?.confirmedCompletion === true && !status.error
        && (status.exactCompletion === true || !unknownTerminalOnly && status.currentTurn === true && !!String(status.text || '').trim());
      if (manualSubmission) {
        if (!confirmedCompletion || !status.recoveredSubmission || store.nativeMessageClaimed(row, status.lastUserMessageId)
            || heldTasks(row.app).some(other => other.task_id !== row.task_id && other.project === row.project
              && taskSessionKey(row.app, other) === taskSessionKey(row.app, row)
              && ledger.competesForRecoveredMessage?.(other, status.recoveredSubmission))) return publicTask(row);
        row.state = 'COMPLETED';
        row.native_message_id = row.native_last_user_message_id = status.lastUserMessageId;
        row.native_turn_id = status.nativeTurnId;
        row.native_result_id = status.adapterResultId;
        row.submitted = status.recoveredSubmission.messageAt;
        row.completed = observedAt;
        row.output = limit(status.text, taskOutputLimit);
        row.error = '';
        row.note = 'native_submission_reconciled';
        save(row);
        return publicTask(row, { nativeObservedAt: observedAt });
      }
      const expectedMessage = row.native_message_id || (submitting ? row.dispatch_boundary.message_id : '');
      if (fencedSubmission && status?.adapterSubmissionFailed) {
        const failure = status.errorCode || 'native_opencode_submission_failed';
        if (cancelOperationId) recordUnknownSettlement(row, cancelOperationId, failure, status);
        row.state='FAILED';row.error=failure;row.note=failure;
        row.native_error=limit(status.error,2000);row.pending=null;
        save(row);
        return publicTask(row, { nativeObservedAt: observedAt });
      }
      if (fencedSubmission && !status?.adapterSubmissionAccepted) return publicTask(row);
      if (!occupancy && row.state !== 'UNKNOWN' && !pendingCancel(row) && status?.adapterDetached && status.lastUserMessageId === expectedMessage) {
        row.state = 'UNKNOWN';
        if (status.note === 'native_session_missing') {
          row.note = 'native_session_no_longer_exists';
          row.error = 'native_session_missing';
          row.pending = null;
        } else row.note = limit(status.note || 'native_status_unavailable', 300);
        save(row);
        return publicTask(row);
      }
      const exact = status?.available === true && !!expectedMessage && status.lastUserMessageId === expectedMessage;
      const expectedTurn = (cancelling ? row.cancel_native_turn_id : undefined) ?? row.native_turn_id ?? row.native_submission?.turnId
        ?? (row.note === 'native_approval_submit_unconfirmed' ? row.approval_native_turn_id : undefined);
      const expectedGeneration = row.cancel_native_generation_id || row.native_generation_id;
      const turnMatches = exact && (expectedTurn === undefined || expectedTurn === status.nativeTurnId)
        && (!expectedGeneration || expectedGeneration === status.nativeGenerationId);
      const desktopExact = desktop && turnMatches && row.native_request_id === row.task_id
        && (typeof status.nativeTurnId === 'string' && !!status.nativeTurnId || Number.isSafeInteger(status.nativeTurnId))
        && (!agentDefinitions[row.app]?.task?.generationBound || !!status.nativeGenerationId);
      const desktopTerminal = desktopExact && status.busy === false && !status.waiting && !status.pending
        && (confirmedCompletion || status.confirmedFailure || status.confirmedCancellation);
      const confirmedCancellation = desktop
        ? desktopTerminal && status.confirmedCancellation
        : exact && status.confirmedCancellation === true && (
          status.adapterCancellationConfirmed === true && (cancelling || unknownTerminalOnly && turnMatches)
          || cancelOperationId && ledger?.confirmInterruption?.(row, status)
          || ledger?.confirmReject?.(row, status));
      if (!unknownTerminalOnly && !confirmedCancellation && exact && status.busy === false && !status.waiting && !status.pending
          && ledger?.confirmInterruption?.(row, status)) {
        saveNativeInterruption(row, status);
        return publicTask(row);
      }
      const candidate=status?.pending;
      const promotedMessage = status?.promotedReceipt || ledger?.promotedReceipt?.(row, status);
      const terminal = (turnMatches || promotedMessage && status.lastUserMessageId === promotedMessage
        && (expectedTurn === undefined || status.nativeTurnId === expectedTurn))
        && status.busy === false && !status.waiting && !candidate
        && (desktop ? desktopTerminal : confirmedCompletion || status.confirmedFailure || confirmedCancellation);
      if (unknownTerminalOnly && !terminal) return publicTask(row);
      if (cancelOperationId) {
        if (!terminal) return publicTask(row);
        recordUnknownSettlement(row, cancelOperationId, 'native_turn_terminal', status);
      }
      const currentExact = (desktop ? desktopExact : turnMatches || !!promotedMessage)
        && status.currentTurn === true;
      const answered = approvalAttempted(row, candidate?.id);
      const newPending = currentExact && !!status.waiting && !answered && matchesWaitingRequest(status, promotedMessage || expectedMessage);
      const waitingSignal = !desktop && currentExact && status.waiting && !answered && waitingEventEvidence(row, status);
      const binding = candidate?.native;
      const approval = waitingSignal?.turnId != null && waitingSignal.turnId === status.nativeTurnId
        && (newPending || !binding || !binding.messageId && binding.turnId === status.nativeTurnId
          && (!binding.generationId || binding.generationId === status.nativeGenerationId)) ? waitingSignal : null;
      const exactActive = currentExact && status.exactActive === true && status.busy === true && !status.waiting && !candidate;
      const adapterDecision = turnMatches && status.adapterApprovalReceipt;
      const newApprovalEvidence = adapterDecision && Object.entries(adapterDecision).some(([key, value]) =>
        key !== 'requestId' && key !== 'decision' && row.approval_response?.evidence?.[key] !== value);
      const toolReturned = cancelling && row.cancel_waiting && turnMatches && status.cancelToolReturned;
      const cancelAcknowledged = cancelling && !row.cancel_acknowledged && turnMatches && status.cancelAcknowledged;
      if (cancelling && (terminal || toolReturned || cancelAcknowledged)) taskEventDiagnostic(row, 'cancel', {
        reason: terminal ? (confirmedCancellation ? 'native_turn_interruption_confirmed' : 'native_turn_finished')
          : toolReturned ? 'native_cancel_tool_returned' : 'native_cancel_interrupt_acknowledged',
        native_result_id: status.adapterResultId, terminal: !!terminal, tool_returned: !!toolReturned,
        sdk_acknowledged: !!(cancelAcknowledged || row.cancel_acknowledged),
      }, row.cancel_operation_id);
      if (cancelling && !terminal && (newApprovalEvidence || toolReturned || cancelAcknowledged)) {
        if (newApprovalEvidence) saveApprovalEvidence(row, adapterDecision, status.nativeTurnId);
        if (toolReturned) delete row.cancel_waiting;
        if (cancelAcknowledged) row.cancel_acknowledged = true;
        save(row);
      }
      if (pendingCancel(row) && !terminal) return publicTask(row);
      // A submitted decision with no acknowledgement must keep its binding.
      if (approving && row.state === 'WAITING' && exactActive && !adapterDecision) return publicTask(row);
      const recoveredApproval = approving && (exactActive || newPending || adapterDecision);
      const activeSubmission = submitting && exact && (desktop ? desktopExact : true)
        && status.currentTurn === true && status.busy === true;
      const unboundWaiting = status?.waiting && (candidate || row.pending || status.approvalEvidence) && !newPending && !approval;
      if (row.native_queued && !promotedMessage || exact && !turnMatches && !promotedMessage
          || unboundWaiting || answered && status?.waiting) return publicTask(row);
      if (row.state === 'UNKNOWN' || submitting) {
        if (!terminal && !recoveredApproval && !activeSubmission && !(approving && exact && status.adapterRejection)) {
          if (cancelling && status?.dispatchOccupancy) {
            const isolation = dispatchIsolation(row, status.dispatchOccupancy,
              agentDefinitions[row.app]?.task?.cancellationIsolationBasis || 'native_cancel_state');
            if (isolation !== row.dispatch_isolation) {
              row.dispatch_isolation = isolation;
              save(row);
            }
          }
          return publicTask(row);
        }
        if (submitting) {
          row.native_message_id=expectedMessage;
          if (fencedSubmission && status.nativeTurnId != null) row.native_turn_id=status.nativeTurnId;
          row.submitted=Date.now();
          row.error='';
        }
      }
      const desktopWaiting = desktop && newPending;
      const desktopActive = desktop && exactActive;
      const resumed = row.state === 'WAITING' && exactActive;
      const captureWaiting = newPending || approval && (eventRead || ledger?.capturePending?.(row) && candidate);
      if (desktop ? !desktopTerminal && !desktopWaiting && !desktopActive
        : (terminalOnly || eventRead) && !terminal && !promotedMessage && !activeSubmission && !recoveredApproval
          && !resumed && !captureWaiting && !newApprovalEvidence)
        return desktop && !terminalOnly && !eventRead
          ? publicTask({ ...row, fresh:false, note:status?.note || row.note }) : undefined;
      if (status?.available !== true && status?.note !== 'native_session_missing')
        return publicTask({ ...row, state:row.native_queued?'ACKNOWLEDGED':row.state, fresh:false, note:status?.note || 'native_status_unavailable' });
      if (promotedMessage) {
        row.native_message_id = promotedMessage;
        if (status.nativeTurnId != null) row.native_turn_id = status.nativeTurnId;
        if (status.nativeGenerationId) row.native_generation_id = status.nativeGenerationId;
        row.native_queued = false;
      }
      if(status?.nativeSubmission){
        if (promotedMessage) row.native_message_id=promotedMessage;
        // Later progress checks use the same receipt that was verified against this native turn.
        if (row.native_queued && row.native_message_id) status.nativeSubmission.receipt = row.native_message_id;
        row.native_submission=status.nativeSubmission;row.native_queued=false;
      }
      if(status?.nativeQueued===false)row.native_queued=false;
      if (terminal) {
        if (status.adapterResultId) row.native_result_id=status.adapterResultId;
        if (status.modelEvidence) row.model_evidence = status.modelEvidence;
        delete row.cancel_waiting;
        delete row.cancel_requested;
        if (cancelAcknowledged) row.cancel_acknowledged = true;
      }
      ledger?.reconcileApproval?.(row,status?.commandApproval);
      const pending=candidate&&typeof candidate==='object'&&!Array.isArray(candidate)
        &&['permission','question'].includes(candidate.kind)&&REQUEST_ID.test(String(candidate.id||''))?candidate:null;
      const unchangedDesktopState = desktop && row.native_turn_id !== undefined && (desktopActive && row.state === 'RUNNING'
        || desktopWaiting && row.state === 'WAITING' && JSON.stringify(row.pending) === JSON.stringify(candidate));
      const ownsTurn = !!row.native_message_id && (status?.lastUserMessageId === row.native_message_id
        || row.native_submission?.turnId && status?.nativeTurnId === row.native_submission.turnId);
      const approvalBlocker = status?.currentTurn === true
        && row.native_message_id && status.lastUserMessageId === row.native_message_id
        && !pending ? status.approvalBlocker : undefined;
      if (desktopExact) {
        row.native_turn_id = status.nativeTurnId;
        if (status.nativeGenerationId) row.native_generation_id = status.nativeGenerationId;
      }
      row.note=limit(status?.note,300);
      if (recoveredApproval) row.error='';
      if (newApprovalEvidence) saveApprovalEvidence(row, adapterDecision, status.nativeTurnId);
      row.pending=!ownsTurn || answered ? null : pending;
      row.native_last_user_message_id=limit(status?.lastUserMessageId,200);
      // Only the adapter's exact current turn may publish ordinary assistant text.
      // Final output remains reserved for confirmed completion.
      if(status?.currentTurn===true && row.native_message_id && status.lastUserMessageId===row.native_message_id
          && typeof status.text==='string' && status.text.trim()) row.progress=limit(status.text,taskOutputLimit);
      if(terminal && status.confirmedFailure && !confirmedCancellation){
        row.state='FAILED';row.error=limit(status.errorCode||status.error||'native_turn_failed',2000);row.pending=null;
        if (status.errorCode && status.error) row.native_error=limit(status.error,2000);
      }
      else if(ownsTurn && status?.currentTurn === true && status.waiting){
        row.state='WAITING';
        if (!row.pending) row.note = pending && row.approval_response?.request_id === pending.id
          ? 'native_approval_submit_unconfirmed' : 'native_approval_request_unverifiable';
      }
      else if(ownsTurn && (status?.currentTurn === true || status?.exactActive === true) && status.busy)row.state='RUNNING';
      else if(terminal && confirmedCancellation) {
        row.state='CANCELLED';row.cancelled=Date.now();row.pending=null;row.error='';
        row.note='native_turn_interruption_confirmed';
      }
      else if(terminal && confirmedCompletion) {
        row.state='COMPLETED';row.output=limit(status.text,taskOutputLimit);
        row.error='';row.completed=Date.now();
      } else if (exact && status.adapterRejection) {
        const proof = status.adapterRejection;
        row.state = proof.confirmed ? 'CANCELLED' : 'UNKNOWN';
        row.note = proof.reason;
        row.error = proof.error;
        row.pending = null;
        if (proof.confirmed) row.completed = proof.completedAt;
      } else if (row.submitted) row.state='ACKNOWLEDGED';
      const firstApproval = rememberWaitingEvent(row, desktopWaiting ? [status.nativeTurnId, candidate.kind, candidate.id]
        : approval ? [approval.turnId, approval.id]
          : newPending && [status.nativeTurnId ?? expectedMessage, candidate.native?.requestId ?? candidate.id]);
      if (eventRead && unchangedDesktopState && !firstApproval) return;
      save(row);
      const currentObservation = status?.available === true && ownsTurn && (
        row.state === 'WAITING' && status.currentTurn === true && status.waiting
        || row.state === 'RUNNING' && (status.currentTurn === true || status.exactActive === true) && status.busy
        || row.state === 'COMPLETED' && confirmedCompletion
        || row.state === 'FAILED' && status.confirmedFailure
        || row.state === 'CANCELLED' && confirmedCancellation);
      return { ...publicTask(row, { nativeObservedAt: currentObservation ? observedAt : undefined }),
        ...(approvalBlocker ? { approval_blocker: approvalBlocker } : {}) };
    }
}

export async function cancelTask(device,id,cancelExisting,operationId) {
  const cancelQueued = row => {
    row.state='CANCELLED';row.cancelled=Date.now();row.cancel_operation_id=operationId;
    save(row);
    return publicTask(row);
  };
  const queued=load(device,id);
  if (queued.state === 'QUEUED') return cancelQueued(queued);
  return exclusive(device.id+':'+id,async()=>{
    const row=load(device,id);
    if (row.state === 'QUEUED' && waitsForIdleQueue(row)) return cancelQueued(row);
    if (settled.has(row.state) || pendingCancel(row)) return publicTask(row);
    if (row.state==='UNKNOWN') {
      const isolation = row.dispatch_isolation;
      if (isolation?.status === 'released' && isolation.basis && Number.isFinite(isolation.observed_at)
          && !row.native_message_id && !row.native_last_user_message_id
          && (row.native_turn_id == null || row.native_turn_id === '') && !row.native_submission
          && !row.native_queue_id && !row.native_queued && !row.pending && !row.submitted
          && !nativeTaskLedger(row.app)?.durableCommit?.(row) && !storedTaskProjectChanged(row))
        return settleUnsubmittedUnknown(row, operationId, isolation.basis, {});
      return refreshTaskRow(row, current => readTaskNativeProgress(device, current, {
        reconcileSubmission: canReconcileNativeSubmission(current), terminalOnly: true,
      }), row.cancel_deadline_at && unconfirmedCancel(row) ? {} : { cancelOperationId: operationId });
    }
    if (!hasTaskAddress(row.app, row.window_id, row.thread_id)) throw Error('native_session_not_confirmed');
    return withSessionMutation(row, 'mcp', async () => {
      const definition = agentDefinitions[row.app]?.task;
      const generationBound = definition?.generationBound;
      const exactCancel=definition?.cancelBinding === 'turn' || generationBound;
      taskEventDiagnostic(row, 'cancel', { reason: 'cancel_preflight' }, operationId);
      if(exactCancel && taskDirectoryChanged(row))throw Error('task_project_changed');
      const cancelRecord=()=>({...publicTask(row),prompt:row.prompt,native_submission:row.native_submission,
        ...(row.codex_submit ? { codex_submit:row.codex_submit } : {})});
      let binding;
      {
        // Refuse unsupported/unimplemented adapters before touching task state.
        if(typeof cancelExisting!=='function')throw Error('native_cancel_adapter_unavailable');
        let preflight;
        try { preflight=await cancelExisting(cancelRecord(),{checkOnly:true}); }
        catch (error) { scheduleTaskReconciliation(row); throw error; }
        if(!preflight?.supported)throw Error(limit(preflight?.reason,200)||'native_cancel_adapter_unavailable');
        if(!row.native_message_id)throw Error('native_receipt_missing');
        binding=preflight.binding;
        adoptReviewedMessage(row, binding);
        if(exactCancel && (typeof binding?.native!=='string' || !binding.native || !binding.transport
            || !(typeof binding.turnId==='string' && binding.turnId.length>0 || Number.isSafeInteger(binding.turnId))))
          throw Error('native_cancel_binding_missing');
      }
      if(isDesktopTaskApp(row.app) && row.native_turn_id !== undefined && binding?.turnId !== row.native_turn_id)
        throw Error('native_cancel_turn_changed');
      if(generationBound) {
        if (!binding.generationId) throw Error('native_cancel_binding_missing');
        if (row.native_generation_id && row.native_generation_id !== binding.generationId) throw Error('native_cancel_turn_changed');
        row.cancel_native_generation_id=binding.generationId;
      }
      if (exactCancel || taskAddressCapability(row.app, row.window_id, 'retainCancelTurn') && binding?.turnId != null)
        row.cancel_native_turn_id=binding.turnId;
      row.cancel_operation_id = operationId;
      const trackCancellation = exactCancel || taskAddressCapability(row.app, row.window_id, 'retainCancelTurn');
      row.note = cancelRequestedNote;
      if (trackCancellation) {
        row.state = 'RUNNING';
        row.cancel_requested = true;
        row.cancel_deadline_at = Date.now() + cancelConfirmationTimeout();
        row.pending = null;
      } else row.state = 'UNKNOWN';
      save(row);
      taskEventDiagnostic(row, 'cancel', { reason: cancelRequestedNote, cancel_deadline_at: row.cancel_deadline_at }, operationId);
      let timer;
      try {
        const cancel = withTaskDiagnostic(taskDiagnostic(row, operationId),
          () => cancelExisting(cancelRecord(), { ...(binding && { binding }) }));
        const ack = trackCancellation ? await Promise.race([cancel, new Promise(resolve => {
          timer = setTimeout(resolve, Math.max(0, row.cancel_deadline_at - Date.now())).unref();
        })]) : await cancel;
        const confirmed = ack?.supported === true && ack.state === 'ACKNOWLEDGED';
        if (ack?.supported && ack.cancel_waiting) row.cancel_waiting = ack.cancel_waiting;
        if (confirmed) row.cancel_acknowledged = true;
        else if (!trackCancellation && !row.cancel_waiting) throw Error(limit(ack?.reason, 200) || 'native_cancel_receipt_unconfirmed');
        taskEventDiagnostic(row, 'cancel', { reason: row.cancel_waiting ? 'cancel_waiting_for_tool'
          : confirmed ? 'native_cancel_interrupt_acknowledged' : 'native_cancel_confirmation_pending',
          sdk_acknowledged: confirmed, cancel_deadline_at: row.cancel_deadline_at }, operationId);
        save(row);
      } catch (error) {
        row.error = limit(error.message, 300);
        taskEventDiagnostic(row, 'cancel', { reason: 'cancel_rejected', native_reason: error }, operationId);
        save(row);
      } finally { clearTimeout(timer); }
      scheduleTaskReconciliation(row);
      return publicTask(row);
    });
  });
}
function adoptReviewedMessage(row, proof) {
  if (!proof?.previousMessageId) return;
  if (proof.previousMessageId !== row.native_message_id || !proof.nativeMessageId)
    throw Error('native_receipt_task_mismatch');
  row.native_message_id = proof.nativeMessageId;
}

export async function approveTask(device,id,{kind,request_id,decision,answers=[],operationId,controllerClient}={},prepareExisting) {
  return exclusive(device.id+':'+id,async()=>{
    const row=load(device,id);
    if(!['permission','question'].includes(kind))throw Error('invalid_approval_kind');
    if(typeof request_id!=='string'||!REQUEST_ID.test(request_id))throw Error('invalid_native_request_id');
    if(row.state!=='WAITING'||!row.pending||typeof row.pending!=='object'||Array.isArray(row.pending)
      ||row.pending.id!==request_id||row.pending.kind!==kind)
      throw Error('native_approval_not_current');
    if (row.exclusive_approval_client && row.exclusive_approval_client !== controllerClient)
      throw Error('native_approval_owned_by_submitter');
    if (approvalAttempted(row, request_id)) throw Error('native_approval_already_answered');
    return withSessionMutation(row, 'mcp', async () => {
      const nativeMethod = row.pending.native?.method;
      if(typeof prepareExisting!=='function')throw Error('native_approval_adapter_unavailable');
      {
        if(!['once','reject'].includes(decision))throw Error(kind+'_must_be_once_or_reject');
        if(taskProjectChanged(row))throw Error('task_project_changed');
        taskEventDiagnostic(row, 'approval', { reason: 'approval_preflight', request_id, kind, decision }, operationId);
        const prepared=await prepareExisting({...row},{kind,request_id,decision,answers});
        try{
          if(typeof prepared?.submit!=='function')throw Error('native_approval_adapter_unavailable');
          adoptReviewedMessage(row, prepared);
          const rejectionField = prepared.rejection?.kind === kind && decision === 'reject'
            ? 'native_' + kind + '_rejection' : '';
          if (rejectionField) {
            const { kind: _kind, ...proof } = prepared.rejection;
            if (proof.requestId !== request_id || proof.sessionID !== row.thread_id || proof.receipt !== row.native_message_id)
              throw Error('native_receipt_task_mismatch');
            row[rejectionField] = { ...proof, acknowledged: false };
          }
          // Persist before the first native mutation, including option selection.
          recordApprovalAttempt(row, request_id, decision, operationId);
          const decisionPlan = prepared.approvalPlan;
          if (decisionPlan?.command) row.approval_native_command = decisionPlan.command;
          else {
            delete row.approval_native_command;
            if (!decisionPlan?.keepWaitingUntilConfirmed) row.state = 'UNKNOWN';
          }
          row.note='native_approval_submit_unconfirmed';
          if (decisionPlan?.turnId != null || isDesktopTaskApp(row.app))
            row.approval_native_turn_id=decisionPlan?.turnId ?? row.pending.native.turnId;
          save(row);
          try{
            const submitted = await withTaskDiagnostic(taskDiagnostic(row, operationId), () => prepared.submit());
            if (submitted !== (decisionPlan?.deferred ? 'UNCONFIRMED' : true))
              throw Error('native_approval_receipt_unconfirmed');
            if (submitted === true) {
              if (rejectionField) row[rejectionField].acknowledged = true;
              row.pending = null;
              const { running, ...receipt } = prepared.receipt?.() || {};
              row.state = running ? 'RUNNING' : 'ACKNOWLEDGED';
              row.error = ''; row.note = 'native_approval_acknowledged';
              row.approval_response = { request_id, decision, state: 'CONFIRMED',
                evidence: { method: nativeMethod, turnId: row.approval_native_turn_id, outcome: 'answered',
                  ...receipt,
                  ...decisionPlan?.receipt } };
            }
          } catch (error) {
            if (decisionPlan?.retainError) row.approval_response.error = limit(error.message, 300);
            else row.error = limit(error.message, 300);
          }
          taskEventDiagnostic(row, 'approval', { request_id, kind, decision,
            reason: row.approval_response?.state === 'CONFIRMED' ? 'approval_answered' : 'native_approval_submit_unconfirmed',
            native_reason: row.approval_response?.error || row.error,
          }, operationId);
          save(row);
          checkLateTaskControl(row, operationId, (current, id) =>
            current.approval_operation_id === id && unconfirmedApproval(current));
          scheduleTaskReconciliation(row);
          return publicTask(row);
        }finally{prepared?.release?.();}
      }
    });
  });
}
export function retryTask(device,id, { compact, operation, dispatchIntent, immediate } = {}) {
  const row=load(device,id);
  if(!['FAILED','CANCELLED'].includes(row.state))throw Error('task_retry_not_safe');
  if (immediate && waitsForIdleQueue(row) && !dispatchIntent) throw Error('durable_dispatch_not_authorized');

  return createTask(device,{app:row.app,project_path:row.project,prompt:row.prompt,
    window_id:!row.automatic_route && row.mode==='existing_session'?row.window_id:'',
    thread_id:!row.automatic_route && row.mode==='existing_session'?row.thread_id:'',model:row.model,when:row.when,effort:row.effort,fast:row.fast,
    approval_mode:row.requested_approval_mode},
  { automatic:row.automatic_route, reason:row.automatic_route ? undefined : row.reason,
    policy:compact || row.session_policy ? row.session_policy : undefined, operation, retryOf:id,
    dispatchIntent: dispatchIntent && (waitsForIdleQueue(row) || limitedDispatch(row) && row.when === 'idle') ? dispatchIntent : undefined });
}
