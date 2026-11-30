// RA MCP durable task lifecycle, independent of the OAuth transport.
// Native app adapters are injected by the MCP tool dispatcher.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { registerCodexTaskApprovalOwnership, registerNativeTaskOwnership } from '../../session/task-ownership.mjs';
import { fusionProject, fusionSessionReserved } from '../../fusion/state.mjs';
import { assertSendMode } from '../../agent/control.mjs';
import { reconcileDispatchClaims, otherDispatchHolder, registerDispatchActivity } from '../../agent/dispatch-capacity.mjs';
import { createTaskDispatch, dispatchInProgress, dispatchIsolation, limitedDispatch } from './task-dispatch.mjs';
import { canInspectInterruptedRouting, readTaskNativeProgress } from './native-apps.mjs';
import { codexBackendSubmission } from './native-task-adapter.mjs';
import { isDesktopTaskApp, observeNativeTaskChanges, publishTaskEvent, signalNativeTaskChange, wantsTaskEvent } from '../../agent/task-events.mjs';
import { NEW_TASK_APPROVAL_MODES, newTaskApprovalMode } from '../../agent/new-task-approval.mjs';
import { awaitCdpRead, cdpRead } from '../../cdp.mjs';
import { withOperation } from '../../operations.mjs';
import { DATA_DIR } from '../../../lib/auth.mjs';
import { IS_WIN } from '../../../lib/platform.mjs';
import { matchesStoredWindowsProject, windowsProjectPath } from '../../../lib/platform/windows.mjs';
import { OPENCODE_URL } from '../../config.mjs';
import { isAbortedOpenCodeRequest } from '../../opencode/requests.mjs';
import { isOpenCodeTaskCancellation } from '../../opencode/task-cancellation.mjs';
import { normalizeOpenCodeQuestions, validateOpenCodeAnswers, openCodeQuestionRejection, openCodePermissionRejection } from './questions.mjs';
import { inside } from '../chatgpt/auth.mjs';
import { createTaskStore, TASK_APPS as APPS } from './task-store.mjs';
import { workspaceRoot } from './workspace.mjs';
import { codexRouteError, startCodexRouteDiagnostic } from './codex-route-diagnostic.mjs';
import { assertTaskTransition, codexBackendAttempt, settled, taskStartFailure } from './task-state.mjs';
import { eventScope, migrateDesktopEvent, taskEventId, taskOutbox } from './task-outbox.mjs';
import { desktopTerminalType, hasConfirmedCodexBackendInterruption, hasConfirmedCodexReject,
  reconcileCodexCommandApproval } from './task-app-adapters.mjs';

const DIR = process.env.RA_MCP_TASKS_DIR || path.join(DATA_DIR, 'ra-mcp-tasks-v1');
const LOCKS = new Map();
const store = createTaskStore(DIR, { attentionFor: indexedAttention, resolveScope: projectScope });
const MODEL = /^[A-Za-z0-9._:-]+\/[A-Za-z0-9._:+-]+$/;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{4,160}$/;
const uid = () => crypto.randomUUID();
const limit = (x,n) => String(x || '').slice(0,n);
function taskModel(value, app) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > 180 || /[\0\r\n]/.test(value) || app === 'opencode' && !MODEL.test(value)) throw Error('invalid_task_model');
  return value;
}
function ownsRequest(request, row) {
  return !!request && (request.sessionID === row.thread_id || request.sessionId === row.thread_id);
}
function validatePermission(row, request, pending) {
  if (!ownsRequest(request, row) || request.id !== pending.id || !REQUEST_ID.test(String(request.id)))
    throw Error('native_request_identity_mismatch');
  const patterns = request.patterns;
  if (!Array.isArray(patterns) || !patterns.length || patterns.length > 20) throw Error('invalid_permission_patterns');
  if (patterns.some(pattern => typeof pattern !== 'string' || !pattern || pattern.length > 1024)) throw Error('invalid_permission_patterns');
  if (request.permission !== pending.permission) throw Error('native_request_changed');
  const stored = Array.isArray(pending.patterns) ? pending.patterns : [];
  if (JSON.stringify(stored) !== JSON.stringify(patterns)) throw Error('native_request_changed');
}
function validateQuestion(row, request, pending) {
  if (!ownsRequest(request, row) || request.id !== pending.id || !REQUEST_ID.test(String(request.id)))
    throw Error('native_request_identity_mismatch');
  const shape = normalizeOpenCodeQuestions(request.questions);
  if (JSON.stringify(pending.questions) !== JSON.stringify(shape)) throw Error('native_request_changed');
  return shape;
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

function taskProjectChanged(row) {
  const real = projectRoot(row.project);
  return (IS_WIN ? !matchesStoredWindowsProject(row.project, real) : real !== row.project)
    || row.project_scope && projectScope(real) !== row.project_scope;
}

function storedTaskProjectChanged(row) {
  if (!row.project_scope || settled.has(row.state)) return false;
  try { return taskProjectChanged(row); } catch { return true; }
}

function load(device, id) {
  const row = store.read(id);
  if (row.device !== device.id) throw Error('task_not_found');
  return row;
}
export function taskEventScope(device, taskId) {
  try { return eventScope(load({ id: device }, taskId)); } catch { return null; }
}
function taskEvent(row, type, state, occurrence) {
  const name = 'task.' + type;
  const saved = (row.outbound_events || []).find(item => item.name === name && item.occurrence === occurrence);
  publishTaskEvent({ ...(saved || eventScope(row)), name, state, occurrence, at: saved?.at || row.updated,
    ...(saved ? { deliveries: saved.deliveries || {}, continuation: saved.continuation } : {}) });
}

function waitingEventEvidence(row, { pending, nativeTurnId, approvalEvidence }) {
  if (row.app === 'codex' && (pending?.kind === 'permission' || row.window_id !== 'backend' && pending?.kind === 'question')) return {
    turnId: pending.native?.turnId || nativeTurnId, id: pending.native?.requestId ?? pending.id,
  };
  return approvalEvidence;
}

function matchesWaitingRequest(status, receipt, threadId) {
  const { pending, nativeTurnId, nativeGenerationId, approvalEvidence } = status;
  if (!['permission', 'question'].includes(pending?.kind) || typeof pending.id !== 'string' || !REQUEST_ID.test(pending.id))
    return false;
  const binding = pending.native;
  if (nativeTurnId == null && !nativeGenerationId) {
    return !binding && !!approvalEvidence && approvalEvidence.id === pending.id && approvalEvidence.kind === pending.kind
      && approvalEvidence.messageId === receipt;
  }
  return !!binding && nativeTurnId != null && binding.turnId === nativeTurnId
    && (!binding.generationId || binding.generationId === nativeGenerationId)
    && !!binding.messageId && (binding.messageId === receipt || receipt === `${threadId}:user-message:${binding.messageId}`);
}

function approvalAttempted(row, requestId) {
  return !!requestId && (row.approval_response?.request_id === requestId || row.answered_request_ids?.includes(requestId));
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
  if (!preserveUpdated) row.updated=Date.now();
  migrateDesktopEvent(row);
  const newEvents = applyDurableAttention(previous, row);
  try { store.write(row, create); }
  catch (error) {
    // A Windows receipt write can be ambiguous after the native action.
    if (IS_WIN && !create) throw Object.assign(Error('write_outcome_unknown', {cause:error}), {outcomeUnknown:true});
    throw error;
  }
  taskDispatch.taskSaved(previous, row);
  for (const event of newEvents) publishTaskEvent(event);
  return row;
}
function taskNextAction(row, waitingReason, nativeObservedAt) {
  if (row.state === 'UNKNOWN') return { waiting_reason: row.dispatch_isolation
    ? 'native_session_isolated' : 'native_outcome_unconfirmed', next_action: 'get_task' };
  if (row.state === 'QUEUED') {
    if (row.dispatch_intent) return { waiting_reason: waitingReason || 'automatic_dispatch_pending', next_action: 'await_automatic_dispatch' };
    if (waitingReason) return { waiting_reason: waitingReason, next_action: 'review_dispatch_capacity' };
    return { waiting_reason: 'start_required', next_action: 'start_task' };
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
  return {...rest,...(dispatch_intent ? {dispatch_operation_id:dispatch_intent.operation_id} : {}),
    ...(exclusive_approval_client ? {exclusive_approval:true} : {}),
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
async function api(route,{method='GET',body,timeout=11000}={}) {
  let response;
  try {response=await fetch(OPENCODE_URL+route,{method,headers:body?{'content-type':'application/json'}:{},
    ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(timeout)});}
  catch(e){throw Object.assign(Error('native_api_unavailable'),{outcomeUnknown:method!=='GET'});}
  const str=await response.text();
  let value=null;try{value=JSON.parse(str);}catch{}
  if (!response.ok) throw Object.assign(Error('native_http_'+response.status),{outcomeUnknown:method!=='GET'&&response.status>=500});
  // OpenCode prompt_async and abort acknowledge successful asynchronous operations via HTTP 204.
  // A 204 has no JSON body; a generic HTTP 200 with an empty body remains unconfirmed.
  if (response.status===204 && method!=='GET') return { accepted: true, httpStatus: 204 };
  return value;
}
const qs = root => '?directory='+encodeURIComponent(root);
const sessionUrl = row => '/session/'+encodeURIComponent(row.thread_id)+qs(row.project);
const sessionApi = (row,suffix='',opts={}) => api('/session/'+encodeURIComponent(row.thread_id)+suffix+qs(row.project),opts);

function currentOpenCodeTurn(row, messages) {
  if (!Array.isArray(messages)) return false;
  const users=messages.filter(item=>item.info?.role==='user');
  // A dedicated session's HTTP ACK is not itself a message ID. Bind only the
  // sole native user message with the exact immutable submitted prompt.
  if(row.mode==='new_opencode_session' && row.native_message_id==='native_session:'+row.thread_id && users.length===1){
    const first=users[0], text=(first.parts||[]).filter(part=>part.type==='text').map(part=>part.text||'').join('\n');
    if(first.info.id && text===row.prompt){row.native_message_id=first.info.id;save(row);}
  }
  return !!row.native_message_id && users.at(-1)?.info?.id===row.native_message_id;
}

const unconfirmedCancel = row => row.state === 'UNKNOWN' && row.note === 'native_cancel_requested_unconfirmed' && !!row.native_message_id;
const unconfirmedApproval = row => row.state === 'UNKNOWN' && row.note === 'native_approval_submit_unconfirmed' && !!row.native_message_id;
const codexInterruption = 'native_codex_turn_interrupted';
const isolatedCodexInterruption = row => row.state === 'UNKNOWN' && row.note === codexInterruption;
const openCodeSubmitUnconfirmed = row => row.app === 'opencode' && !row.submitted
  && row.dispatch_boundary?.phase === 'submitting' && !!row.dispatch_boundary.message_id;
const openCodeCreationWithoutSubmit = row => row.app === 'opencode' && !!row.native_creation && !row.native_message_id
  && !row.submitted && ['created','submit_preflight'].includes(row.dispatch_boundary?.phase);
const desktopSubmitUnconfirmed = row => isDesktopTaskApp(row.app) && !row.submitted && !!row.native_message_id
  && row.dispatch_boundary?.phase === 'submitting';
function observedDesktopTask(row) {
  return isDesktopTaskApp(row.app) && !!row.window_id && !!row.thread_id && !!row.native_message_id
    && row.native_request_id === row.task_id && !row.native_queued
    && (['ACKNOWLEDGED', 'RUNNING', 'WAITING'].includes(row.state)
      || row.state === 'UNKNOWN' && (row.note === 'native_cancel_requested_unconfirmed' && row.cancel_native_turn_id !== undefined
        || row.note === 'native_approval_submit_unconfirmed' && row.approval_native_turn_id !== undefined
          && row.answered_request_ids?.includes(row.pending?.id)));
}

function canCheckDispatchTerminal(row) {
  if (isDesktopTaskApp(row.app)) return observedDesktopTask(row) || desktopSubmitUnconfirmed(row);
  return canInspectInterruptedRouting(row) || canReconcileCodexSubmission(row) || openCodeSubmitUnconfirmed(row)
    || openCodeCreationWithoutSubmit(row) || unconfirmedCancel(row) || unconfirmedApproval(row) || isolatedCodexInterruption(row)
    || ['ACKNOWLEDGED', 'RUNNING', 'WAITING'].includes(row.state) && !!row.native_message_id
      && (!row.native_queued || row.app === 'codex' && row.window_id === 'backend');
}

const taskDispatch = createTaskDispatch({
  apps: APPS, activeRows: heldTasks, settled,
  locked: row => LOCKS.has(row.device+':'+row.task_id),
  canReconcile: canCheckDispatchTerminal,
  reconcileTask: row => {
    const owner = { id: row.device };
    return refreshTask(owner, row.task_id, current => cdpRead.run(AbortSignal.timeout(10000), () =>
      withOperation(null, () => awaitCdpRead(readTaskNativeProgress(owner, current, {
        terminalOnly: true, reconcileSubmission: canReconcileCodexSubmission(current),
      })))), { terminalOnly: true });
  },
  recoverTask: row => {
    if (!storedTaskProjectChanged(row)) recoverDispatch(load({ id: row.device }, row.task_id));
  },
});
registerDispatchActivity('mcp', (app, options) => {
  const rows = taskDispatch.activity(app, options);
  if (!options?.details) return rows;
  return rows.concat(store.diagnostics(app).invalid.map(row => ({ id: 'invalid:' + row.record, app,
    owner: row.device, record: row.record, status: 'UNKNOWN', reason: row.reason, invalid: true, occupies: false })));
}, taskDispatch.reconcile);
const { scheduleReconciliation: scheduleTaskReconciliation } = taskDispatch;

observeNativeTaskChanges((app, threadId, windowId, { captureLocal, codexDesktop }) => Promise.allSettled(heldTasks(app).filter(row => {
  if (threadId && row.thread_id !== threadId || windowId && row.window_id !== windowId) return false;
  if (codexDesktop) return row.window_id && row.window_id !== 'backend' && canCheckDispatchTerminal(row)
    && !LOCKS.has(row.device+':'+row.task_id);
  if (isDesktopTaskApp(app)) return (observedDesktopTask(row) || desktopSubmitUnconfirmed(row))
    && !LOCKS.has(row.device+':'+row.task_id);
  return captureLocal && app === 'codex' && row.window_id === 'backend' && canCheckDispatchTerminal(row)
    || unconfirmedCancel(row) || unconfirmedApproval(row) || openCodeSubmitUnconfirmed(row)
    || ['STARTING', 'CREATED', 'SUBMITTING', 'ACKNOWLEDGED', 'RUNNING', 'WAITING'].includes(row.state)
      && wantsTaskEvent(eventScope(row));
}).map(row => {
  const owner = { id: row.device };
  return refreshTask(owner, row.task_id, current => cdpRead.run(AbortSignal.timeout(10000), () =>
    withOperation(null, () => awaitCdpRead(readTaskNativeProgress(owner, current, {
      terminalOnly: true, reconcileSubmission: canReconcileCodexSubmission(current),
    })))), { eventRead: true });
})));

function heldTasks(app) {
  return store.activeRows(app);
}

export function watchQueuedTaskDispatch(start) {
  return taskDispatch.watch((device, id) => cdpRead.run(null, () => withOperation(null, () => start(device, id))));
}

function recoverDispatch(row) {
  const beforeCreation = row.state === 'STARTING' && !row.thread_id && row.dispatch_boundary?.phase === 'preflight';
  if (beforeCreation) {
    row.state = row.dispatch_intent ? 'QUEUED' : 'CANCELLED';
    if (row.state === 'CANCELLED') row.cancelled = Date.now();
    row.note = 'native_create_never_dispatched';
  } else {
    row.state = 'UNKNOWN';
    if (!row.note) row.note = 'native_' + (row.dispatch_boundary?.phase === 'creating' || !row.thread_id ? 'creation' : 'submit') + '_unconfirmed';
  }
  save(row);
}
function taskOwnsSession({ app, threadId }, { ignore, queueDevice, tasks = heldTasks() } = {}) {
  return !!threadId && tasks.some(row => row.task_id !== ignore && row.app === app && row.thread_id === threadId
    && !(queueDevice && row.device === queueDevice
      && ['ACKNOWLEDGED', 'RUNNING', 'WAITING'].includes(row.state) && (row.native_message_id || row.native_queue_id)));
}

registerNativeTaskOwnership(taskOwnsSession);
registerCodexTaskApprovalOwnership(threadId => heldTasks('codex').find(row =>
  row.window_id === 'backend' && row.thread_id === threadId && row.exclusive_approval_client
  && row.dispatch_isolation?.status !== 'released')?.task_id);

export function assertTaskQueue(app) {
  assertSendMode(app, 'queue');
  // The task action needs the native queue-to-turn receipt, not just the queue button.
  if (app !== 'codex') throw Object.assign(Error('native_task_control_receipt_unavailable'), { outcomeUnknown: false });
}

const queueDeviceOf = row => row.automatic_route && row.when === 'queue' ? row.device : undefined;

function sessionHolder(binding, ownership) {
  if (fusionSessionReserved(binding)) return 'fusion';
  if (otherDispatchHolder(binding)) return 'other';
  if (taskOwnsSession(binding, ownership)) return 'mcp';
}

export function reusableSessionFilter(row) {
  const tasks = heldTasks(), queueDevice = queueDeviceOf(row);
  return (binding, onHeld) => {
    const holder = sessionHolder(binding, { tasks, queueDevice });
    if (holder) onHeld?.(holder);
    return !holder;
  };
}

export async function reconcileTaskSession({ app, thread_id: threadId }) {
  if (taskOwnsSession({ app, threadId })) await reconcileDispatchClaims({ app, threadId });
}

function taskSessionAvailable(row, queueDevice, onHeld) {
  if (!row.thread_id) return true;
  const binding = { app: row.app, threadId: row.thread_id, project: fusionProject(row.project) };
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
  const model=taskModel(args.model,args.app);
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
  if ((!!windowId)!=(!!threadId)) throw Error('task_native_session_must_be_complete');
  const task_id=operation?.taskId ?? uid();
  const row={task_id,device:device.id,app:args.app,project,project_scope:projectScope(project),prompt:args.prompt,
    prompt_sha256:crypto.createHash('sha256').update(args.prompt).digest('hex'),window_id:windowId,
    thread_id:threadId,model,when,effort:args.effort||'',fast:args.fast||'',state:'QUEUED',attempt:0,created:Date.now(),
    updated:Date.now(),native_message_id:'',pending:null,output:'',error:'',note:'',
    mode:windowId?'existing_session':args.app==='opencode'?'new_opencode_session':'new_native_session'};
  if (operation) {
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
  if (threadId && (policy || reason)) assertTaskSessionAvailable(row);
  save(row,true);
  return publicTask(row);
}
export function listTasks(device, options) {
  const { rows, ...page } = store.list(device.id, options);
  return { ...page, tasks: rows.map(row => publicTask(row)) };
}
export function getStoredTask(device,id) {return publicTask(load(device,id));}

export function canReconcileCodexSubmission(row) {
  if (row.app !== 'codex' || !row.window_id || !row.thread_id || row.native_queued || row.submitted
      || row.native_request_id !== row.task_id || row.note && row.note !== 'native_codex_submit_unconfirmed') return false;
  const preflight = codexBackendAttempt(row, 'preflight');
  if (preflight && ['STARTING', 'CREATED'].includes(row.state)) return true;
  return ['UNKNOWN', 'SUBMITTING'].includes(row.state) && (row.window_id !== 'backend' || preflight
    || codexBackendAttempt(row, 'committing')
    || row.native_submission?.requestId === row.task_id && !!row.native_message_id);
}

function markCodexBackendPreflight(row) {
  if (row.app !== 'codex' || row.window_id !== 'backend' || !row.thread_id || row.codex_submit) return;
  row.note='native_codex_submit_unconfirmed';
  row.native_request_id=row.task_id;
  row.codex_submit={version:1,threadId:row.thread_id,requestId:row.task_id,phase:'preflight'};
}

function setNativeCreation(row, created) {
  row.window_id=created.window_id;row.thread_id=created.thread_id;
  row.native_creation={task_id:row.task_id,app:row.app,project:row.project,
    window_id:created.window_id,thread_id:created.thread_id,transport:created.transport,at:Date.now()};
  row.sessionRoute='created';
  markCodexBackendPreflight(row);
}

export function recordLateCodexCreation(device, id, receipt) {
  return exclusive(device.id+':'+id, async () => {
    const row=load(device,id);
    if (row.app !== 'codex' || row.state !== 'UNKNOWN' || row.thread_id || row.dispatch_boundary?.phase !== 'creating'
        || receipt.window_id !== 'backend' || receipt.transport !== 'codex:app-server' || !receipt.thread_id) return;
    setNativeCreation(row, receipt);
    row.note='native_codex_submit_unconfirmed';
    row.dispatch_boundary={phase:'created', at:Date.now()};
    save(row);
    scheduleTaskReconciliation(row);
  });
}

export function recordCodexBackendReceipt(device, id, receipt) {
  return exclusive(device.id+':'+id, async () => {
    const row = load(device,id);
    const attempt = row.codex_submit;
    const expected = `${row.thread_id}:user-message:${id}`;
    if (!canReconcileCodexSubmission(row) || row.window_id !== 'backend'
        || attempt?.phase !== 'committing' || attempt.threadId !== row.thread_id
        || receipt.thread !== row.thread_id || receipt.messageId !== expected) return;
    if (receipt.queued) {
      if (attempt.method !== 'thread/queue/add' || !receipt.queueId) return;
      row.native_queued = true; row.native_queue_id = receipt.queueId;
    } else {
      if (attempt.turnId && attempt.turnId !== receipt.turnId) return;
      const proof = codexBackendSubmission({threadId:row.thread_id,workspace:row.project}, id, expected, receipt.turnId, row.prompt);
      if (!proof) return;
      row.native_submission = proof;
    }
    row.state='ACKNOWLEDGED'; row.native_message_id=expected; row.submitted=Date.now(); row.error='';
    row.note=receipt.queued ? 'native_queue_acknowledged' : 'native_codex_submit_late_receipt';
    save(row);
    if (!row.native_queued) scheduleTaskReconciliation(row);
  });
}

export function recordCodexSendReceipt(device, id, receipt) {
  return exclusive(device.id+':'+id, async () => {
    const row = load(device,id);
    if (row.app !== 'codex' || row.window_id === 'backend' || row.state !== 'UNKNOWN'
        || row.note !== 'native_codex_submit_unconfirmed' || receipt.requestId !== id
        || receipt.threadId !== row.thread_id || !receipt.messageId || row.native_message_id) return;
    row.native_request_id=id;
    row.native_message_id=receipt.messageId;
    save(row);
    scheduleTaskReconciliation(row);
  });
}

export async function startTask(device,id,sendExisting,createNative, { compact, routeNative, dispatchIntent, durableOnly, authorizeDispatch, startOperationId } = {}) {
  return exclusive(device.id+':'+id,async()=>{
    let row=load(device,id);
    if(row.state!=='QUEUED'||durableOnly&&!row.dispatch_intent)return publicTask(row);
    const firstStart = startOperationId && !row.start_operation_id;
    const enroll = dispatchIntent && limitedDispatch(row) && row.when === 'idle' && !row.dispatch_intent;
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
    if (limitedDispatch(row)) {
      let admission = taskDispatch.admission(row);
      if (admission.reason === 'dispatch_capacity_full') {
        await taskDispatch.reconcileCapacity({ app: row.app });
        row=load(device,id);
        if (row.state !== 'QUEUED') return publicTask(row);
        admission = taskDispatch.admission(row);
      }
      const { capacity, reason } = admission;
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
    if (compact || row.session_policy || row.reason) assertTaskSessionAvailable(row);
    row.state='STARTING';
    row.dispatch_boundary={phase:'preflight', at:Date.now()};
    markCodexBackendPreflight(row);save(row);
    let diagnostic;
    const boundary = (phase, details = {}) => {
      row.dispatch_boundary={phase, at:Date.now(), ...details};
      save(row);
    };
    const bindCreated = created => {
      setNativeCreation(row, created);
      diagnostic?.step('creation', 'native_creation_ack', row.thread_id);
      row.state='CREATED';
      boundary('created');
    };
    try{
      if (row.dispatch_intent) authorizeDispatch(row.dispatch_intent);
      taskModel(row.model,row.app);
      if (queueDeviceOf(row)) assertTaskQueue(row.app);
      else assertSendMode(row.app,row.when||'idle');
      if(['cursor','devin'].includes(row.app)&&row.when&&row.when!=='idle')throw Error('native_task_control_receipt_unavailable');
      if(taskProjectChanged(row))throw Error('task_project_changed');
      if (row.automatic_route) {
        await reconcileDispatchClaims({ app: row.app, project: row.project });
        diagnostic = startCodexRouteDiagnostic(row);
        const route = await routeNative(row, diagnostic);
        diagnostic?.step('selection', route.reason, route.thread_id, { reused: route.sessionRoute === 'reused' });
        row.reason = route.reason;
        row.routing_settings = route.settings;
        if (route.sessionRoute === 'reused') {
          row.window_id = route.window_id;
          row.thread_id = route.thread_id;
          try { assertTaskSessionAvailable(row, diagnostic, 'claim'); }
          catch (error) {
            if (error.message !== 'native_session_claimed') throw error;
            row.window_id = row.thread_id = '';
            row.reason = 'target_busy';
          }
          if (row.thread_id) {
            diagnostic?.step('claim', 'accepted', row.thread_id);
            row.mode = 'existing_session';
            row.sessionRoute = 'reused';
            markCodexBackendPreflight(row);
            save(row);
          }
        }
        if (row.when === 'queue' && !row.thread_id) throw Error('no_reusable_session');
        if (!row.thread_id) diagnostic?.step('fallback', row.reason, route.thread_id,
          { from: route.sessionRoute === 'reused' ? 'claim' : 'selection' });
      }
      const create = async () => {
        if(typeof createNative!=='function')throw Error('native_creation_adapter_unavailable');
        row.requested_approval_mode = newTaskApprovalMode(row.requested_approval_mode);
        const created=await createNative(row, () => boundary('creating'), bindCreated);
        if(!created?.window_id||!created?.thread_id)throw Error('native_independent_session_unconfirmed');
        if (!row.native_creation) bindCreated(created);
        if (compact || row.session_policy || row.automatic_route || row.reason)
          assertTaskSessionAvailable(row, diagnostic, 'creation_claim');
      };
      const submit = async () => {
        row.state='SUBMITTING';
        const backend = row.app === 'codex' && row.window_id === 'backend';
        if (row.app === 'codex') {
          row.note='native_codex_submit_unconfirmed';
          row.native_request_id=row.task_id;
          if (backend) markCodexBackendPreflight(row);
        } else {
          row.native_request_id=row.task_id;
        }
        boundary('submit_preflight');
        if(typeof sendExisting!=='function')throw Error('native_adapter_not_connected');
        const beforeSubmit = ({ threadId, requestId, method, messageId }) => {
          if (threadId !== row.thread_id || requestId !== row.task_id) throw Error('native_submit_identity_mismatch');
          diagnostic?.step('native_commit', method, row.thread_id);
          boundary('submitting', { request_id:requestId, thread_id:threadId, method,
            ...(messageId ? { message_id:messageId } : {}) });
        };
        const beforeBackendSubmit = backend ? ({threadId, requestId, method, turnId}) => {
          if (!codexBackendAttempt(row, 'preflight') || threadId !== row.thread_id || requestId !== row.task_id
              || !['turn/start','turn/steer','thread/queue/add'].includes(method) || (method === 'turn/steer') !== !!turnId)
            throw Error('native_codex_submit_identity_mismatch');
          if (compact || row.session_policy || row.reason) assertTaskSessionAvailable(row, diagnostic, 'commit_claim');
          row.codex_submit={...row.codex_submit, phase:'committing', method, ...(turnId ? {turnId} : {})};
          beforeSubmit({ threadId, requestId, method });
        } : undefined;
        return sendExisting(row, approval => {
          row.approval_initialization = approval;
          save(row);
        }, beforeBackendSubmit, beforeSubmit, diagnostic);
      };
      if (row.mode !== 'existing_session') await create();
      let outcome;
      try { outcome = await submit(); }
      catch (error) {
        diagnostic?.step('submit_rejected', codexRouteError(error), row.thread_id, { before_write: error.outcomeUnknown === false });
        const reason = error.routingReason || (['native_session_claimed', 'session_busy_or_waiting',
          'native_window_busy_waiting_or_draft'].includes(error.code || error.message) ? 'target_busy' : '');
        if (!row.automatic_route || row.sessionRoute !== 'reused' || error.outcomeUnknown !== false || !reason) throw error;
        if (row.when === 'queue') { row.reason = reason; throw error; }
        diagnostic?.step('fallback', codexRouteError(error), row.thread_id, { from: 'submit' });
        row.window_id = row.thread_id = row.native_request_id = row.note = '';
        delete row.codex_submit;
        row.mode = row.app === 'opencode' ? 'new_opencode_session' : 'new_native_session';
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
      if(outcome?.native_message_id)row.native_message_id=outcome.native_message_id;
      row.native_request_id=String(outcome?.request_id||row.native_request_id||'').slice(0,160);
      row.native_queued=outcome?.queued===true;
      row.native_queue_id=outcome?.native_queue_id||'';
      if(outcome?.state!=='ACKNOWLEDGED'||!(outcome.native_message_id || row.native_queued && row.native_queue_id))
        throw Error(outcome?.reason||'native_submit_not_confirmed');
      if(row.app==='codex' && !row.native_queued){
        if(!outcome.native_submission)throw Error('native_submission_receipt_missing');
        row.native_submission=outcome.native_submission;
      }
      diagnostic?.step('result', 'acknowledged', row.thread_id);
      row.state='ACKNOWLEDGED';row.submitted=Date.now();row.note=row.native_queued?'native_queue_acknowledged':'';save(row);
      if (observedDesktopTask(row)) setImmediate(() => signalNativeTaskChange(row.app, row.thread_id, row.window_id));
      else if (!row.native_queued) scheduleTaskReconciliation(row);
      return publicTask(row);
    } catch(error){
      if(error?.created_session?.window_id && error.created_session.thread_id && !row.native_creation)
        bindCreated(error.created_session);
      Object.assign(row, taskStartFailure(row, error, IS_WIN));
      diagnostic?.step('result', codexRouteError(error), row.thread_id, { state: row.state });
      row.error=limit(error.message,400);
      save(row);
      if (canCheckDispatchTerminal(row)) scheduleTaskReconciliation(row);
      return publicTask(row);
    }
  });
}
function saveCodexInterruption(row, proof) {
  const isolation = dispatchIsolation(row, proof.dispatchOccupancy, codexInterruption);
  if (isolatedCodexInterruption(row) && isolation === row.dispatch_isolation) return;
  row.state='UNKNOWN';row.note=codexInterruption;row.error=codexInterruption;row.pending=null;
  row.dispatch_isolation=isolation;
  save(row);
}
export async function refreshTask(device,id,readExisting, { terminalOnly = false, eventRead = false } = {}) {
  return exclusive(device.id+':'+id, () => refreshTaskRow(load(device,id), readExisting, { terminalOnly, eventRead }));
}

function recordUnknownSettlement(row, operationId, basis, proof) {
  row.cancel_operation_id = operationId;
  row.unknown_settlement = { basis, observed_at: Date.now(), previous_note: row.note, previous_error: row.error,
    ...(proof.nativeTurnId ? { turn_id: proof.nativeTurnId } : {}),
    ...(proof.lastUserMessageId ? { native_message_id: proof.lastUserMessageId } : {}) };
}

function settleUnsubmittedUnknown(row, operationId, basis, proof) {
  recordUnknownSettlement(row, operationId, basis, proof);
  row.state='CANCELLED';row.cancelled=Date.now();row.note='native_submit_never_dispatched';save(row);
  return publicTask(row);
}

async function refreshTaskRow(row, readExisting, { terminalOnly, eventRead, cancelOperationId } = {}) {
    if (terminalOnly && !canCheckDispatchTerminal(row)) return;
    if (storedTaskProjectChanged(row)) return publicTask({ ...row, note: 'task_project_changed' });
    if (dispatchInProgress.has(row.state) && !canReconcileCodexSubmission(row)) recoverDispatch(row);
    const desktop = isDesktopTaskApp(row.app);
    if (eventRead && !canCheckDispatchTerminal(row)) return;
    // Older confirmed cancellations may retain an already-aborted request.
    // Reconcile only its exact native request/tool/user; do not answer it.
    if(row.app==='opencode' && row.state==='CANCELLED' && row.note==='native_cancel_acknowledged'
        && row.native_message_id && ['question','permission'].includes(row.pending?.kind) && REQUEST_ID.test(row.pending.id)) {
      try {
        const [messages, requests]=await Promise.all([sessionApi(row,'/message'),api('/'+row.pending.kind+qs(row.project))]);
        const request=Array.isArray(requests)?requests.find(item=>item?.id===row.pending.id && ownsRequest(item,row)):null;
        if(isAbortedOpenCodeRequest(request,messages,row.thread_id,row.native_message_id)) {
          row.pending=null;row.note='native_cancel_aborted_request_confirmed';save(row);
        }
      } catch { /* Preserve the original terminal receipt when native proof is unavailable. */ }
    }
    if(['QUEUED','FAILED','CANCELLED','COMPLETED'].includes(row.state)){
      if (row.app==='codex' && row.approval_response?.state==='UNCONFIRMED' && row.approval_native_command
          && typeof readExisting==='function') {
        let status;
        try { status=await readExisting(row); } catch { /* Preserve the terminal task and pending receipt. */ }
        if (reconcileCodexCommandApproval(row,status?.commandApproval)) save(row);
      }
      return publicTask(row);
    }
    if (['cursor','devin'].includes(row.app) && row.native_queued) {
      return publicTask({...row,state:'ACKNOWLEDGED',note:'native_queue_promotion_receipt_unavailable'});
    }
    if (canReconcileCodexSubmission(row) && typeof readExisting==='function') {
      let proof;
      try { proof = await readExisting(row); } catch { return publicTask(row); }
      const attempt = row.codex_submit;
      const backend = row.window_id === 'backend';
      const bound = backend && attempt?.version === 1 && attempt.requestId === row.task_id
        && attempt.threadId === row.thread_id;
      if (bound && attempt.phase === 'preflight' && proof?.available === true && proof.notSubmitted === true
          && !proof.nativeSubmission && !proof.reconciledRequestId && !proof.queueId && !proof.exactActive && !proof.busy && !proof.waiting && !proof.pending
          && !row.native_message_id && !row.native_queue_id && !row.native_submission && !row.pending
          && taskSessionAvailable(row)) {
        if (cancelOperationId) recordUnknownSettlement(row, cancelOperationId, 'native_submit_never_dispatched', proof);
        row.state='CANCELLED'; row.cancelled=Date.now();
        row.note='native_codex_submit_never_dispatched'; save(row);
        return publicTask(row);
      }
      if (bound && attempt.phase === 'committing' && attempt.method === 'thread/queue/add'
          && !cancelOperationId
          && proof?.available === true && proof.reconciledRequestId === row.task_id && REQUEST_ID.test(proof.queueId || '')) {
        row.state='ACKNOWLEDGED'; row.native_queued=true; row.native_queue_id=proof.queueId;
        row.native_message_id=`${row.thread_id}:user-message:${row.task_id}`;
        row.submitted=Date.now(); row.error=''; row.note='native_queue_acknowledged'; save(row);
        return publicTask(row);
      }
      const receipt = row.native_message_id || (proof?.reconciledRequestId === row.native_request_id
        ? proof.nativeSubmission?.receipt : '');
      if (receipt && proof?.available === true && proof.lastUserMessageId === receipt
          && proof.nativeSubmission?.receipt === receipt && proof.nativeSubmission.threadId === row.thread_id
          && proof.nativeTurnId && proof.nativeSubmission.turnId === proof.nativeTurnId
          && (!backend || proof.nativeSubmission.transport === 'codex:app-server'
            && proof.nativeSubmission.requestId === row.native_request_id && (!attempt?.turnId || attempt.turnId === proof.nativeTurnId))) {
        const stopped = proof.confirmedCancellation === true && proof.busy === false && !proof.waiting && !proof.pending;
        const completed = proof.confirmedCompletion === true && proof.exactCompletion === true && proof.busy === false
          && !proof.waiting && !proof.pending && !proof.error;
        const failed = backend && proof.confirmedFailure === true && proof.busy === false && !proof.waiting && !proof.pending;
        const active = (!bound || attempt.phase !== 'preflight') && proof.exactActive === true
          && proof.currentTurn === true && proof.busy === true;
        if (stopped && backend) {
          if (cancelOperationId) {
            recordUnknownSettlement(row, cancelOperationId, 'native_turn_interruption_confirmed', proof);
            row.native_message_id=receipt;row.native_submission=proof.nativeSubmission;
            row.state='CANCELLED';row.cancelled=Date.now();row.pending=null;
            row.note='native_turn_interruption_confirmed';save(row);
            return publicTask(row);
          }
          row.native_message_id=receipt;row.native_submission=proof.nativeSubmission;row.submitted=Date.now();
          saveCodexInterruption(row, proof);
          return publicTask(row);
        }
        if (stopped || completed || failed || active && !cancelOperationId) {
          if (cancelOperationId) recordUnknownSettlement(row, cancelOperationId, 'native_turn_terminal', proof);
          row.state=stopped?'CANCELLED':completed?'COMPLETED':failed?'FAILED':proof.waiting?'WAITING':'RUNNING';
          if (stopped) row.cancelled=Date.now();
          if (completed) {row.completed=Date.now();row.output=limit(proof.text,16000);}
          if (row.state === 'WAITING' && ['permission','question'].includes(proof.pending?.kind)
              && REQUEST_ID.test(proof.pending.id || '')) row.pending=proof.pending;
          row.native_message_id=receipt;row.native_submission=proof.nativeSubmission;row.submitted=Date.now();
          row.error=failed?limit(proof.error||'native_turn_failed',2000):'';
          row.note=stopped?'native_turn_interruption_confirmed':'native_codex_submit_exact_turn_reconciled';
          const attention = row.state === 'WAITING' && waitingEventEvidence(row, proof);
          rememberWaitingEvent(row, attention && [attention.turnId, attention.id]);
          save(row);
        }
      }
      return publicTask(row);
    }
    if (canInspectInterruptedRouting(row) && typeof readExisting === 'function') {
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
    if (row.state === 'UNKNOWN' && openCodeCreationWithoutSubmit(row) && typeof readExisting === 'function') {
      let proof;
      try { proof = await readExisting(row); } catch { return publicTask(row); }
      if (proof?.available && proof.notSubmitted && !proof.busy && !proof.waiting && !proof.pending
          && !proof.lastUserMessageId && !proof.queueId && !proof.exactActive && taskSessionAvailable(row)) {
        if (cancelOperationId) recordUnknownSettlement(row, cancelOperationId, 'native_submit_never_dispatched', proof);
        row.state='CANCELLED';row.cancelled=Date.now();row.note='native_opencode_submit_never_dispatched';save(row);
      }
      return publicTask(row);
    }
    const cancelling = unconfirmedCancel(row);
    const approving = unconfirmedApproval(row);
    const submitting = row.state === 'UNKNOWN' && (openCodeSubmitUnconfirmed(row) || desktopSubmitUnconfirmed(row));
    if (row.state === 'UNKNOWN' && !cancelOperationId && !cancelling && !approving && !submitting && !isolatedCodexInterruption(row))
      return publicTask(row);
    if(!row.thread_id)return publicTask({...row,state:'UNKNOWN',note:'native_session_not_confirmed'});
    {
      if(typeof readExisting!=='function')return publicTask({...row,note:'native_status_adapter_unavailable'});
      let status;
      try { status=await readExisting(row); }
      catch (error) { if (row.state === 'UNKNOWN') return publicTask(row); throw error; }
      const observedAt = Date.now();
      const confirmedCompletion = status?.confirmedCompletion === true && !status.error
        && (status.exactCompletion === true || status.currentTurn === true && !!String(status.text || '').trim());
      const expectedMessage = row.native_message_id || (submitting ? row.dispatch_boundary.message_id : '');
      const exact = status?.available === true && !!expectedMessage && status.lastUserMessageId === expectedMessage;
      const expectedTurn = row.native_turn_id ?? row.native_submission?.turnId ?? (row.note === 'native_cancel_requested_unconfirmed' ? row.cancel_native_turn_id
        : row.note === 'native_approval_submit_unconfirmed' ? row.approval_native_turn_id : undefined);
      const expectedGeneration = row.cancel_native_generation_id || row.native_generation_id;
      const turnMatches = exact && (expectedTurn === undefined || expectedTurn === status.nativeTurnId)
        && (!expectedGeneration || expectedGeneration === status.nativeGenerationId);
      const desktopExact = desktop && turnMatches && row.native_request_id === row.task_id
        && (typeof status.nativeTurnId === 'string' && !!status.nativeTurnId || Number.isSafeInteger(status.nativeTurnId))
        && (row.app !== 'cursor' || !!status.nativeGenerationId);
      const desktopTerminal = desktopExact && status.busy === false && !status.waiting && !status.pending
        && (confirmedCompletion || status.confirmedFailure || status.confirmedCancellation);
      const confirmedCancellation = desktop
        ? desktopTerminal && status.confirmedCancellation
        : exact && status.confirmedCancellation === true && (
          row.app === 'opencode' && cancelling
          || row.app === 'codex' && cancelling && status.nativeTurnId === row.cancel_native_turn_id
          || cancelOperationId && hasConfirmedCodexBackendInterruption(row, status)
          || hasConfirmedCodexReject(row, status));
      if (!confirmedCancellation && exact && status.busy === false && !status.waiting && !status.pending
          && hasConfirmedCodexBackendInterruption(row, status)) {
        saveCodexInterruption(row, status);
        return publicTask(row);
      }
      const candidate=status?.pending;
      const promotedMessage = row.native_queued && status?.nativeSubmission?.threadId === row.thread_id
        && status.nativeSubmission.turnId === status.nativeTurnId
        ? `${row.thread_id}:user-message:${status.nativeSubmission.messageId}` : '';
      const terminal = (turnMatches || promotedMessage && status.lastUserMessageId === promotedMessage
        && (expectedTurn === undefined || status.nativeTurnId === expectedTurn))
        && status.busy === false && !status.waiting && !candidate
        && (desktop ? desktopTerminal : confirmedCompletion || status.confirmedFailure || confirmedCancellation);
      if (cancelOperationId) {
        if (!terminal) return publicTask(row);
        recordUnknownSettlement(row, cancelOperationId, 'native_turn_terminal', status);
      }
      const currentExact = (desktop ? desktopExact : turnMatches) && status.currentTurn === true;
      const answered = approvalAttempted(row, candidate?.id);
      const newPending = currentExact && !!status.waiting && !answered && matchesWaitingRequest(status, expectedMessage, row.thread_id);
      const waitingSignal = !desktop && currentExact && status.waiting && !answered && waitingEventEvidence(row, status);
      const binding = candidate?.native;
      const approval = waitingSignal?.turnId != null && waitingSignal.turnId === status.nativeTurnId
        && (newPending || !binding || !binding.messageId && binding.turnId === status.nativeTurnId
          && (!binding.generationId || binding.generationId === status.nativeGenerationId)) ? waitingSignal : null;
      const exactActive = currentExact && status.exactActive === true && status.busy === true && !status.waiting && !candidate;
      const recoveredApproval = approving && (exactActive || newPending);
      const activeSubmission = submitting && exact && (desktop ? desktopExact : true)
        && status.currentTurn === true && status.busy === true;
      const unboundWaiting = status?.waiting && (candidate || row.pending || status.approvalEvidence) && !newPending && !approval;
      if (exact && !turnMatches || unboundWaiting || answered && status?.waiting) return publicTask(row);
      if (row.state === 'UNKNOWN') {
        if (!terminal && !recoveredApproval && !activeSubmission && !(approving && row.app === 'opencode' && exact
            && (status.rejectedQuestion || status.rejectedPermission))) {
          if (isOpenCodeTaskCancellation(row) && status?.dispatchOccupancy) {
            const isolation = dispatchIsolation(row, status.dispatchOccupancy, 'native_opencode_cancel_state');
            if (isolation !== row.dispatch_isolation) {
              row.dispatch_isolation = isolation;
              save(row);
            }
          }
          return publicTask(row);
        }
        if (submitting) {
          row.native_message_id=expectedMessage;
          row.submitted=Date.now();
        }
      }
      const desktopWaiting = desktop && newPending;
      const desktopActive = desktop && exactActive;
      const resumed = row.state === 'WAITING' && exactActive;
      const captureWaiting = newPending || approval && (eventRead || row.app === 'codex' && row.window_id === 'backend' && candidate);
      if (desktop ? !desktopTerminal && !desktopWaiting && !desktopActive
        : (terminalOnly || eventRead) && !terminal && !activeSubmission && !recoveredApproval && !resumed && !captureWaiting)
        return desktop && !terminalOnly && !eventRead
          ? publicTask({ ...row, fresh:false, note:status?.note || row.note }) : undefined;
      if (status?.available !== true && status?.note !== 'native_session_missing')
        return publicTask({ ...row, state:row.native_queued?'ACKNOWLEDGED':row.state, fresh:false, note:status?.note || 'native_status_unavailable' });
      if(status?.nativeSubmission){
        if (row.native_queued && status.nativeSubmission.threadId === row.thread_id)
          row.native_message_id=`${row.thread_id}:user-message:${status.nativeSubmission.messageId}`;
        // Later progress checks use the same receipt that was verified against this native turn.
        if (row.native_queued && row.native_message_id) status.nativeSubmission.receipt = row.native_message_id;
        row.native_submission=status.nativeSubmission;row.native_queued=false;
      }
      if(status?.nativeQueued===false)row.native_queued=false;
      reconcileCodexCommandApproval(row,status?.commandApproval);
      const pending=candidate&&typeof candidate==='object'&&!Array.isArray(candidate)
        &&['permission','question'].includes(candidate.kind)&&REQUEST_ID.test(String(candidate.id||''))?candidate:null;
      const unchangedDesktopState = desktop && row.native_turn_id !== undefined && (desktopActive && row.state === 'RUNNING'
        || desktopWaiting && row.state === 'WAITING' && JSON.stringify(row.pending) === JSON.stringify(candidate));
      const ownsTurn = !!row.native_message_id && (status?.lastUserMessageId === row.native_message_id
        || row.native_submission?.turnId && status?.nativeTurnId === row.native_submission.turnId);
      const approvalBlocker = row.app === 'codex' && status?.currentTurn === true
        && row.native_message_id && status.lastUserMessageId === row.native_message_id
        && !pending ? status.approvalBlocker : undefined;
      if (desktopExact) {
        row.native_turn_id = status.nativeTurnId;
        if (status.nativeGenerationId) row.native_generation_id = status.nativeGenerationId;
      }
      row.note=limit(status?.note,300);
      if (recoveredApproval) row.error='';
      row.pending=!ownsTurn || answered ? null : pending;
      row.native_last_user_message_id=limit(status?.lastUserMessageId,200);
      // Only the adapter's exact current turn may publish ordinary assistant text.
      // Final output remains reserved for confirmed completion.
      if(status?.currentTurn===true && row.native_message_id && status.lastUserMessageId===row.native_message_id
          && typeof status.text==='string' && status.text.trim()) row.progress=limit(status.text,16000);
      if(row.app==='opencode' && status?.note==='native_session_missing'){
        row.state='UNKNOWN';row.note='native_session_no_longer_exists';row.error='native_session_missing';row.pending=null;
      }
      else if(terminal && status.confirmedFailure && !confirmedCancellation){
        row.state='FAILED';row.error=limit(status.error||'native_turn_failed',2000);row.pending=null;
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
        row.state='COMPLETED';row.output=limit(status.text,16000);
        row.error='';row.completed=Date.now();
      } else if(status?.currentTurn===true && reconcileOpenCodeQuestionRejection(row,status.rejectedQuestion)) {
        // The native question was dismissed; absence of a final answer is not completion.
      } else if(status?.currentTurn===true && status.busy===false && !status.pending
          && reconcileOpenCodePermissionRejection(row,status.rejectedPermission)) {
        // Exact native rejection plus our persisted ACK proves this turn stopped.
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
  const queued=load(device,id);
  if (queued.state === 'QUEUED') {
    queued.state='CANCELLED';queued.cancelled=Date.now();queued.cancel_operation_id=operationId;
    save(queued);
    return publicTask(queued);
  }
  return exclusive(device.id+':'+id,async()=>{
    const row=load(device,id);
    if(['CANCELLED','COMPLETED','FAILED'].includes(row.state))return publicTask(row);
    if (row.state==='UNKNOWN') {
      const isolation = row.dispatch_isolation;
      if (isolation?.status === 'released' && isolation.basis && Number.isFinite(isolation.observed_at)
          && !row.native_message_id && !row.native_last_user_message_id
          && (row.native_turn_id == null || row.native_turn_id === '') && !row.native_submission
          && !row.native_queue_id && !row.native_queued && !row.pending && !row.submitted
          && row.codex_submit?.phase !== 'committing' && !storedTaskProjectChanged(row))
        return settleUnsubmittedUnknown(row, operationId, isolation.basis, {});
      return refreshTaskRow(row, current => readTaskNativeProgress(device, current, {
        reconcileSubmission: canReconcileCodexSubmission(current), terminalOnly: true,
      }), { cancelOperationId: operationId });
    }
    if(!row.thread_id||!row.window_id)throw Error('native_session_not_confirmed');
    const acpCancel=row.app==='devin' && /^acp\d+$/.test(row.native_message_id);
    const exactCancel=acpCancel || row.app==='codex' || row.app==='cursor';
    if(exactCancel && taskProjectChanged(row))throw Error('task_project_changed');
    const cancelRecord=()=>({...publicTask(row),prompt:row.prompt,native_submission:row.native_submission});
    let binding;
    if(row.app==='opencode'){
      // A reused native session may have advanced to a different person's turn
      // after this task was submitted. Never abort another turn.
      let messages;
      try { messages=await sessionApi(row,'/message'); } catch { messages=null; }
      if(!currentOpenCodeTurn(row,messages)){
        scheduleTaskReconciliation(row);
        throw Error('cannot_prove_active_native_turn_for_cancel');
      }
    }
    {
      // Refuse unsupported/unimplemented adapters before touching task state.
      if(typeof cancelExisting!=='function')throw Error('native_cancel_adapter_unavailable');
      let preflight;
      try { preflight=await cancelExisting(cancelRecord(),{checkOnly:true}); }
      catch (error) { scheduleTaskReconciliation(row); throw error; }
      if(!preflight?.supported)throw Error(limit(preflight?.reason,200)||'native_cancel_adapter_unavailable');
      if(!row.native_message_id)throw Error('native_receipt_missing');
      binding=preflight.binding;
      if(exactCancel && (typeof binding?.native!=='string' || !binding.native || !binding.transport
          || !(typeof binding.turnId==='string' && binding.turnId.length>0 || Number.isSafeInteger(binding.turnId))))
        throw Error('native_cancel_binding_missing');
    }
    if(isDesktopTaskApp(row.app) && row.native_turn_id !== undefined && binding?.turnId !== row.native_turn_id)
      throw Error('native_cancel_turn_changed');
    if(row.app==='cursor') {
      if (!binding.generationId) throw Error('native_cancel_binding_missing');
      if (row.native_generation_id && row.native_generation_id !== binding.generationId) throw Error('native_cancel_turn_changed');
      row.cancel_native_generation_id=binding.generationId;
    }
    if(exactCancel)row.cancel_native_turn_id=binding.turnId;
    row.cancel_operation_id=operationId;
    row.state='UNKNOWN';row.note='native_cancel_requested_unconfirmed';save(row);
    try{
      let ack;
      ack=await cancelExisting(cancelRecord(),{...(binding?{binding}:{})});
      const confirmed=ack?.supported===true&&ack?.state==='ACKNOWLEDGED';
      if(!confirmed)throw Error(row.app==='opencode'?'native_cancel_receipt_unconfirmed'
        :(limit(ack?.reason,200)||'native_cancel_receipt_unconfirmed'));
      row.cancel_acknowledged = true;
      save(row);
    }catch(e){row.error=limit(e.message,300);save(row);}
    scheduleTaskReconciliation(row);
    return publicTask(row);
  });
}
function reconcileOpenCodeQuestionRejection(row, evidence) {
  if (row.app !== 'opencode' || !evidence || evidence.sessionID !== row.thread_id
      || evidence.receipt !== row.native_message_id || !evidence.messageID || !evidence.callID
      || evidence.error !== 'The user dismissed this question' || !Number.isFinite(evidence.completed)) return false;
  const rejected = row.native_question_rejection;
  const confirmed = rejected?.acknowledged === true && rejected.requestId
    && rejected.sessionID === evidence.sessionID && rejected.receipt === evidence.receipt
    && rejected.messageID === evidence.messageID && rejected.callID === evidence.callID;
  row.state = confirmed ? 'CANCELLED' : 'UNKNOWN';
  row.note = confirmed ? 'native_question_rejection_confirmed' : 'native_question_rejected_without_terminal_reply';
  row.error = 'native_question_rejected'; row.pending = null;
  if (confirmed) row.completed = evidence.completed;
  return true;
}

function reconcileOpenCodePermissionRejection(row, evidence) {
  if (row.app !== 'opencode' || !evidence || evidence.sessionID !== row.thread_id
      || evidence.receipt !== row.native_message_id || !evidence.messageID || !evidence.callID
      || evidence.error !== 'The user rejected permission to use this specific tool call.'
      || !Number.isFinite(evidence.completed) || evidence.completed <= 0) return false;
  const rejected = row.native_permission_rejection;
  const confirmed = rejected?.acknowledged === true && rejected.requestId
    && rejected.sessionID === evidence.sessionID && rejected.receipt === evidence.receipt
    && rejected.messageID === evidence.messageID && rejected.callID === evidence.callID;
  row.state = confirmed ? 'CANCELLED' : 'UNKNOWN';
  row.note = confirmed ? 'native_permission_rejection_confirmed' : 'native_permission_rejected_without_terminal_reply';
  row.error = 'native_permission_rejected'; row.pending = null;
  if (confirmed) row.completed = evidence.completed;
  return true;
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
    const codexCommand = row.app === 'codex' && kind === 'permission' && row.pending.permission === 'commandExecution';
    const codexPermission = row.app === 'codex' && kind === 'permission';
    const nativeMethod = row.pending.native?.method;
    if((row.app==='codex' || row.app==='cursor' || row.app==='devin' && ['permission','question'].includes(kind)) && typeof prepareExisting==='function'){
      if(!['once','reject'].includes(decision))throw Error(kind+'_must_be_once_or_reject');
      if(taskProjectChanged(row))throw Error('task_project_changed');
      const prepared=await prepareExisting({...row},{kind,request_id,decision,answers});
      try{
        if(typeof prepared?.submit!=='function')throw Error('native_approval_adapter_unavailable');
        // Persist before the first native mutation, including option selection.
        recordApprovalAttempt(row, request_id, decision, operationId);
        if (codexCommand) {
          const { id: nativeRequestId, params } = JSON.parse(row.pending.permissionKey);
          row.approval_native_command = { requestId: nativeRequestId, turnId: params.turnId, itemId: params.itemId };
        } else {
          delete row.approval_native_command;
          row.state = 'UNKNOWN';
        }
        row.note='native_approval_submit_unconfirmed';
        if(isDesktopTaskApp(row.app) || row.app==='codex')row.approval_native_turn_id=row.pending.native.turnId;
        save(row);
        try{
          const submitted = await prepared.submit();
          const backendCommandOnce = codexCommand && row.window_id === 'backend' && decision === 'once';
          if (submitted !== (codexCommand && !backendCommandOnce ? 'UNCONFIRMED' : true))
            throw Error('native_approval_receipt_unconfirmed');
          if (submitted === true) {
            row.pending = null;
            row.state = 'ACKNOWLEDGED'; row.error = ''; row.note = 'native_approval_acknowledged';
            row.approval_response = { request_id, decision, state: 'CONFIRMED',
              evidence: { method: nativeMethod, turnId: row.approval_native_turn_id, outcome: 'answered',
                ...(backendCommandOnce ? { requestId: row.approval_native_command.requestId,
                  itemId: row.approval_native_command.itemId } : {}) } };
          }
        } catch (error) {
          if (codexPermission) row.approval_response.error = limit(error.message, 300);
          else row.error = limit(error.message, 300);
        }
        save(row);
        scheduleTaskReconciliation(row);
        return publicTask(row);
      }finally{prepared?.release?.();}
    }
    if(row.app!=='opencode')throw Error('native_approval_adapter_unavailable');
    let messages;
    {
      // A reused session may have advanced past this task's user turn. Never
      // answer a request that belongs to somebody else's turn.
      try{messages=await sessionApi(row,'/message');}catch{throw Error('native_turn_unavailable');}
      if(!currentOpenCodeTurn(row,messages))
        throw Error('native_turn_changed');
    }
    if(kind==='permission'&&!['once','reject'].includes(decision))throw Error('permission_must_be_once_or_reject');
    if(kind==='question'&&!['once','reject'].includes(decision))throw Error('question_must_be_once_or_reject');
    const all=await api('/'+kind+qs(row.project));
    const request=Array.isArray(all)?all.find(item=>item && item.id===request_id && ownsRequest(item,row)):null;
    if(!request || isAbortedOpenCodeRequest(request,messages,row.thread_id))throw Error('native_request_expired');
    let reply;
    if(kind==='permission'){
      validatePermission(row,request,row.pending);
      reply={reply:decision};
    }
    else {
      const shape=validateQuestion(row,request,row.pending);
      if(decision==='once')reply={answers:validateOpenCodeAnswers(answers,shape)};
    }
    if(kind==='question' && decision==='reject') {
      const tool=request.tool;
      row.native_question_rejection={requestId:request_id,sessionID:row.thread_id,receipt:row.native_message_id,
        messageID:typeof tool?.messageID==='string'?limit(tool.messageID,300):'',
        callID:typeof tool?.callID==='string'?limit(tool.callID,300):'',acknowledged:false};
    }
    if(kind==='permission' && decision==='reject') {
      const tool=request.tool;
      row.native_permission_rejection={requestId:request_id,sessionID:row.thread_id,receipt:row.native_message_id,
        messageID:typeof tool?.messageID==='string'?limit(tool.messageID,300):'',
        callID:typeof tool?.callID==='string'?limit(tool.callID,300):'',acknowledged:false};
    }
    if(typeof prepareExisting!=='function')throw Error('native_approval_adapter_unavailable');
    const prepared=await prepareExisting({...row},{kind,request_id,decision,answers:reply?.answers,native_request:request});
    recordApprovalAttempt(row, request_id, decision, operationId);
    row.state='UNKNOWN';row.note='native_approval_submit_unconfirmed';save(row);
    try{
      const ack=await prepared.submit();
      if(ack!==true)throw Error('native_approval_receipt_unconfirmed');
      if(kind==='question' && decision==='reject') row.native_question_rejection.acknowledged=true;
      if(kind==='permission' && decision==='reject') row.native_permission_rejection.acknowledged=true;
      row.approval_response={ request_id, decision, state:'CONFIRMED', evidence:{ outcome:'answered' } };
      row.state='ACKNOWLEDGED';row.pending=null;row.note='native_approval_acknowledged';row.error='';save(row);
    }catch(e){row.error=limit(e.message,300);save(row);}
    finally{prepared.release?.();}
    scheduleTaskReconciliation(row);
    return publicTask(row);
  });
}
export function retryTask(device,id, { compact, operation } = {}) {
  const row=load(device,id);
  if(!['FAILED','CANCELLED'].includes(row.state))throw Error('task_retry_not_safe');

  return createTask(device,{app:row.app,project_path:row.project,prompt:row.prompt,
    window_id:!row.automatic_route && row.mode==='existing_session'?row.window_id:'',
    thread_id:!row.automatic_route && row.mode==='existing_session'?row.thread_id:'',model:row.model,when:row.when,effort:row.effort,fast:row.fast,
    approval_mode:row.requested_approval_mode},
  { automatic:row.automatic_route, reason:row.automatic_route ? undefined : row.reason,
    policy:compact || row.session_policy ? row.session_policy : undefined, operation, retryOf:id });
}
