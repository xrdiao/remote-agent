import crypto from 'node:crypto';
import { codexRouteError, startCodexRouteDiagnostic } from './route-diagnostic.mjs';
const CODEX_BACKEND = 'backend';
const REQUEST_ID = /^[A-Za-z0-9_.:-]{4,160}$/;

export function codexBackendSubmission(row, requestId, receipt, turnId, prompt) {
  const prefix = `${row.threadId}:user-message:`;
  const messageId = receipt?.startsWith(prefix) ? receipt.slice(prefix.length) : '';
  if (!REQUEST_ID.test(requestId || '') || !REQUEST_ID.test(messageId) || !REQUEST_ID.test(turnId || '')
      || typeof prompt !== 'string' || !prompt.trim()) return null;
  return { version: 1, transport: 'codex:app-server', project: row.workspace, requestId, receipt,
    threadId: row.threadId, turnId, messageId, prompt_sha256: crypto.createHash('sha256').update(prompt).digest('hex') };
}

function codexBackendAttempt(row, phase) {
  const attempt = row.codex_submit;
  return row.app === 'codex' && row.window_id === 'backend' && !!row.thread_id
    && attempt?.version === 1 && attempt.phase === phase
    && attempt.threadId === row.thread_id && attempt.requestId === row.task_id;
}

export function codexLegacySubmitBoundary(row) {
  const boundary = row.dispatch_boundary, id = row.task_id;
  const receipt = `${row.thread_id}:user-message:${id}`;
  if (row.app !== 'codex' || row.window_id !== CODEX_BACKEND || !row.thread_id || row.codex_submit || row.native_submission
      || !REQUEST_ID.test(id || '') || row.native_request_id !== id || boundary?.phase !== 'submitting'
      || boundary.request_id !== id || boundary.thread_id !== row.thread_id
      || !['turn/start', 'turn/steer', 'thread/queue/add'].includes(boundary.method)
      || boundary.message_id && boundary.message_id !== receipt || row.native_message_id && row.native_message_id !== receipt
      || boundary.turn_id && row.native_turn_id && boundary.turn_id !== row.native_turn_id) return null;
  const turnId = boundary.turn_id ?? row.native_turn_id;
  if (boundary.method === 'turn/steer' && !REQUEST_ID.test(turnId || '')) return null;
  return { receipt, turnId };
}

function canReconcileCodexSubmission(row) {
  if (row.state === 'UNKNOWN' && codexLegacySubmitBoundary(row)) return true;
  if (row.app !== 'codex' || !row.window_id || !row.thread_id || row.native_queued || row.submitted
      || row.native_request_id !== row.task_id || row.note && row.note !== 'native_codex_submit_unconfirmed') return false;
  const preflight = codexBackendAttempt(row, 'preflight');
  if (preflight && ['STARTING', 'CREATED'].includes(row.state)) return true;
  return ['UNKNOWN', 'SUBMITTING'].includes(row.state) && (row.window_id !== 'backend' || preflight
    || codexBackendAttempt(row, 'committing')
    || row.native_submission?.requestId === row.task_id && !!row.native_message_id);
}

export function canInspectInterruptedRouting(row) {
  return row.state === 'UNKNOWN' && row.app === 'codex' && row.window_id === CODEX_BACKEND && !!row.thread_id
    && row.error === 'workspace routing discovery timed out' && !row.native_creation && !row.native_request_id
    && !row.native_message_id && !row.native_last_user_message_id && !row.native_submission && !row.codex_submit
    && !row.native_queue_id && !row.native_queued && !row.submitted && !row.cancel_operation_id
    && !row.approval_response && !row.pending;
}

function reconcileCodexCommandApproval(row, evidence) {
  const expected = row.approval_native_command, response = row.approval_response;
  if (row.app !== 'codex' || response?.state !== 'UNCONFIRMED' || !evidence || !expected
      || evidence.itemId !== expected.itemId || evidence.turnId !== expected.turnId
      || evidence.outcome !== (response.decision === 'once' ? 'executed' : 'declined')) return false;
  row.approval_response = { request_id: response.request_id, decision: response.decision,
    state: 'CONFIRMED', evidence };
  return true;
}
function hasConfirmedCodexReject(row, status) {
  return row.app==='codex' && row.approval_response?.decision==='reject' && status?.confirmedCancellation===true
    && status.lastUserMessageId===row.native_message_id
    && status.nativeTurnId===(row.native_submission?.turnId ?? row.approval_native_command?.turnId ?? row.approval_native_turn_id);
}
function hasConfirmedCodexBackendInterruption(row, status) {
  const proof = status?.nativeSubmission;
  return row.app === 'codex' && row.window_id === 'backend' && status?.confirmedCancellation === true
    && proof?.transport === 'codex:app-server' && proof.requestId === row.native_request_id
    && proof.threadId === row.thread_id && proof.receipt === row.native_message_id
    && status.lastUserMessageId === proof.receipt && status.nativeTurnId === proof.turnId;
}

const interruptedNote = 'native_codex_turn_interrupted';
const submitNote = 'native_codex_submit_unconfirmed';

function preflight(row) {
  if (row.window_id !== 'backend' || !row.thread_id || row.codex_submit) return;
  return { note: submitNote, native_request_id: row.task_id,
    codex_submit: { version: 1, threadId: row.thread_id, requestId: row.task_id, phase: 'preflight' } };
}
function commit(row, { threadId, requestId, method, turnId }) {
  if (!codexBackendAttempt(row, 'preflight') || threadId !== row.thread_id || requestId !== row.task_id
      || !['turn/start', 'turn/steer', 'thread/queue/add'].includes(method) || (method === 'turn/steer') !== !!turnId)
    throw Error('native_codex_submit_identity_mismatch');
  return { codex_submit: { ...row.codex_submit, phase: 'committing', method, ...(turnId ? { turnId } : {}) } };
}
function lateCreation(row, receipt) {
  return row.state === 'UNKNOWN' && !row.thread_id && row.dispatch_boundary?.phase === 'creating'
    && receipt.window_id === 'backend' && receipt.transport === 'codex:app-server' && !!receipt.thread_id;
}

function lateReceipt(row, receipt, source) {
  if (source === 'window') {
    if (row.window_id === 'backend' || row.state !== 'UNKNOWN' || row.note !== submitNote
        || receipt.requestId !== row.task_id || receipt.threadId !== row.thread_id || !receipt.messageId || row.native_message_id) return;
    return { messageId: receipt.messageId };
  }
  if (source !== 'backend') return;
  const attempt = row.codex_submit, id = row.task_id, expected = `${row.thread_id}:user-message:${id}`;
  if (!canReconcileCodexSubmission(row) || row.window_id !== 'backend' || attempt?.phase !== 'committing'
      || attempt.threadId !== row.thread_id || receipt.thread !== row.thread_id || receipt.messageId !== expected) return;
  let patch;
  if (receipt.queued) {
    if (attempt.method !== 'thread/queue/add' || !receipt.queueId) return;
    patch = { queueId: receipt.queueId };
  } else {
    if (attempt.turnId && attempt.turnId !== receipt.turnId) return;
    const proof = codexBackendSubmission({ threadId: row.thread_id, workspace: row.project }, id, expected, receipt.turnId, row.prompt);
    if (!proof) return;
    patch = { submission: proof };
  }
  return { ...patch, accepted: true, messageId: expected,
    note: receipt.queued ? 'native_queue_acknowledged' : 'native_codex_submit_late_receipt' };
}

function classifySubmission(row, proof) {
  const legacy = codexLegacySubmitBoundary(row);
  const attempt = row.codex_submit, backend = row.window_id === 'backend';
  const bound = backend && attempt?.version === 1 && attempt.requestId === row.task_id && attempt.threadId === row.thread_id;
  if (bound && attempt.phase === 'preflight' && proof?.available === true && proof.notSubmitted === true
      && !proof.nativeSubmission && !proof.reconciledRequestId && !proof.queueId && !proof.exactActive && !proof.busy && !proof.waiting && !proof.pending
      && !row.native_message_id && !row.native_queue_id && !row.native_submission && !row.pending)
    return { disposition: 'not_submitted', note: 'native_codex_submit_never_dispatched' };
  if (bound && attempt.phase === 'committing' && attempt.method === 'thread/queue/add'
      && proof?.available === true && proof.reconciledRequestId === row.task_id
      && /^[A-Za-z0-9_.:-]{4,160}$/.test(proof.queueId || ''))
    return { disposition: 'queued', messageId: `${row.thread_id}:user-message:${row.task_id}`, queueId: proof.queueId };
  const messageId = row.native_message_id || (proof?.reconciledRequestId === row.native_request_id ? proof.nativeSubmission?.receipt : '');
  const submission = proof?.nativeSubmission;
  if (!messageId || proof?.available !== true || proof.lastUserMessageId !== messageId
      || submission?.receipt !== messageId || submission.threadId !== row.thread_id || !proof.nativeTurnId
      || submission.turnId !== proof.nativeTurnId || backend && (submission.transport !== 'codex:app-server'
        || submission.requestId !== row.native_request_id || attempt?.turnId && attempt.turnId !== proof.nativeTurnId)) return;
  const idle = proof.busy === false && !proof.waiting && !proof.pending;
  if (legacy?.turnId && legacy.turnId !== proof.nativeTurnId) return;
  const disposition = idle && proof.confirmedCancellation ? (backend && !legacy ? 'interrupted' : 'cancelled')
    : idle && proof.confirmedCompletion && proof.exactCompletion && !proof.error ? 'completed'
    : idle && backend && proof.confirmedFailure ? 'failed'
    : !legacy && (!bound || attempt.phase !== 'preflight') && proof.exactActive && proof.currentTurn && proof.busy ? 'active' : undefined;
  return disposition && { disposition, messageId, submission, note: 'native_codex_submit_exact_turn_reconciled' };
}

function promotedReceipt(row, status) {
  const submission = status?.nativeSubmission;
  return row.native_queued && submission?.threadId === row.thread_id && submission.turnId === status.nativeTurnId
    ? `${row.thread_id}:user-message:${submission.messageId}` : '';
}

export function codexNativeApprovalChoice(decisions, decision) {
  if (decision === 'once') return 'accept';
  return (!decisions || decisions.includes('decline')) ? 'decline' : 'cancel';
}

function approvalPlan(task, options) {
  const native = task.pending?.native;
  const isCommand = task.pending.permission === 'commandExecution' && options.kind === 'permission';
  if (!isCommand) return { retainError: options.kind === 'permission', turnId: native?.turnId };
  const { id, params } = JSON.parse(task.pending.permissionKey);
  const command = { requestId: id, turnId: params.turnId, itemId: params.itemId };
  const choice = codexNativeApprovalChoice(params.availableDecisions, options.decision);
  const deferred = task.window_id !== 'backend' || choice === 'decline';
  return { command, deferred, retainError: true, turnId: native?.turnId,
    ...(deferred ? {} : { receipt: { requestId: id, itemId: params.itemId,
      ...(choice === 'cancel' && { turnId: params.turnId, nativeDecision: choice, confirmation: 'serverRequest/resolved' }),
    } }) };
}

export const codexTaskLedger = Object.freeze({
  interruptedNote, submitNote, preflight, commit, lateCreation, lateReceipt, classifySubmission, promotedReceipt, approvalPlan,
  canReconcile: canReconcileCodexSubmission, canInspectInterruptedRouting,
  preflightUncommitted: row => codexBackendAttempt(row, 'preflight'),
  durableCommit: row => row.codex_submit?.phase === 'committing',
  reset(row) { delete row.codex_submit; },
  requiresSubmission: true,
  startDiagnostic: startCodexRouteDiagnostic, diagnosticError: codexRouteError,
  requiresCommit: row => row.window_id === 'backend',
  reconcileApproval: reconcileCodexCommandApproval,
  confirmReject: hasConfirmedCodexReject, confirmInterruption: hasConfirmedCodexBackendInterruption,
  capturePending: row => row.window_id === 'backend',
  waitingEvidence(row, { pending, nativeTurnId, approvalEvidence }) {
    if (pending?.kind === 'permission' || row.window_id !== 'backend' && pending?.kind === 'question')
      return { turnId: pending?.native?.turnId ?? nativeTurnId, id: pending?.native?.requestId ?? pending?.id };
    return approvalEvidence;
  },
  directAddress: sent => !!sent.window_id && sent.window_id !== 'backend',
  directProof: (sent, proof) => proof.native_message_id.startsWith(sent.thread_id + ':user-message:') && !!proof.native_turn_id,
});
