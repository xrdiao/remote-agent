import { timing } from '../../../task-timing.mjs';
import { answerCodexNative, cancelCodexNative } from '../operations.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { cdpRead } from '../../../cdp.mjs';
import { helpersCall, PAGE_SRC } from '../../../page/build.mjs';
import { codexInputKey } from '../../../../lib/codex-input.mjs';
import { codexApprovalSignal, codexQuestionSignal } from './task-signals.mjs';
import { assertNativeProject, call, contextFor, fail, nativeQuestionAnswers, readNativeContext, samePath, str }
  from '../../shared/desktop-task-context.mjs';

import { codexBackendSubmission } from './task-ledger.mjs';
export { codexBackendSubmission } from './task-ledger.mjs';

const REQUEST_ID = /^[A-Za-z0-9_.:-]{4,160}$/;
const CODEX_OUTPUT_ITEM_TYPES = new Set(['imageGeneration', 'fileChange', 'commandExecution', 'mcpToolCall', 'dynamicToolCall']);

function codexQuestionShape(params) {
  const questions = params?.questions;
  if (!Array.isArray(questions) || !questions.length || questions.length > 20) fail('invalid_native_question');
  const ids = new Set();
  return questions.map(question => {
    if (typeof question.id !== 'string' || !question.id || question.id.length > 300 || ids.has(question.id)
        || typeof question.question !== 'string' || !question.question.trim() || question.question.length > 2000
        || question.header != null && (typeof question.header !== 'string' || question.header.length > 500)
        || question.options != null && !Array.isArray(question.options)) fail('invalid_native_question');
    ids.add(question.id);
    const options = question.options || [];
    if (options.length > 20 || options.some(option => typeof option?.label !== 'string' || !option.label.trim()
        || option.label.length > 500 || option.description != null &&
          (typeof option.description !== 'string' || option.description.length > 2000))) fail('invalid_native_question');
    return { question: question.question, ...(question.header ? { header: question.header } : {}),
      options: options.map(option => option.label),
      ...(options.some(option => option.description != null) ? { optionDescriptions: options.map(option => option.description || '') } : {}),
      allowMultiple: false, allowCustom: question.isOther === true || !options.length,
      ...(question.isSecret === true ? { isSecret: true } : {}) };
  });
}

function codexSubmissionInput(row, receipt, prompt, submission, turn) {
  if (!submission || submission.version !== 1) fail('native_submission_receipt_missing');
  const key = codexInputKey(submission.input);
  if (!key || typeof prompt !== 'string' || submission.prompt_sha256 !== crypto.createHash('sha256').update(prompt).digest('hex')
      || submission.receipt !== receipt || submission.threadId !== row.threadId
      || submission.messageId !== turn?.id || submission.turnId !== turn?.turnId
      || !samePath(submission.project, row.workspace) || codexInputKey(turn?.nativeInput) !== key)
    fail('native_submission_receipt_mismatch');
  return key;
}

// Called only after the native send ACK, while the same window lease is held.
// The ACK already correlates the native serialized draft with this message ID.
// Capture is read-only and may precede complete turn history. Later actions
// still recheck current ownership before mutation. Persist the admitted input;
// later actions must not reinterpret the
// user's original text as the native composer's Markdown serialization.
export async function captureCodexNativeSubmission(source, row, receipt, prompt) {
  const check = context => {
    assertNativeProject(context, row.workspace, row.threadId);
    if (context.roots?.length !== 1 || !samePath(context.roots[0].root, row.workspace)) fail('native_window_project_ambiguous');
  };
  check(await readNativeContext(source.cdp, 'codex', row.threadId));
  // Native send ACK can precede persisted user items. Wait only for this
  // exact receipt's read projection; never submit or reinterpret the prompt.
  const turn = await readCodexReceiptTurn(source.cdp, row, receipt);
  const inputKey = codexInputKey(turn?.nativeInput);
  check(await readNativeContext(source.cdp, 'codex', row.threadId));
  if (typeof prompt !== 'string' || !prompt.trim() || turn?.threadId !== row.threadId
      || !turn.id || !turn.turnId || turn.lastUserId !== turn.id || !inputKey
      || !matchesCodexReceipt(row, receipt, turn))
    fail('native_submission_receipt_unverifiable');
  return { version: 1, project: fs.realpathSync(row.workspace), receipt, threadId: row.threadId,
    turnId: turn.turnId, messageId: turn.id,
    prompt_sha256: crypto.createHash('sha256').update(prompt).digest('hex'), input: JSON.parse(inputKey) };
}

export async function readCodexDispatchReceipt(source, row, requestId) {
  const clientId = await call(source.cdp,
    `nativeSessionInfo('codex', ${JSON.stringify(row.threadId)}, 'dispatchClientId', ${JSON.stringify(requestId)})`,
    contextFor(row));
  return typeof clientId === 'string' && REQUEST_ID.test(clientId) ? `${row.threadId}:user-message:${clientId}` : '';
}

// A direct send ACK means native message admission, not task completion.
export async function readCodexDispatchAcknowledgement(source, row, requestId) {
  if (row.app !== 'codex' || row.windowId === 'backend' || !REQUEST_ID.test(requestId)) return null;
  const check = context => {
    assertNativeProject(context, row.workspace, row.threadId);
    if (context.roots?.length !== 1 || !samePath(context.roots[0].root, row.workspace))
      fail('native_window_project_ambiguous');
  };
  check(await readNativeContext(source.cdp, 'codex', row.threadId));
  const receipt = await readCodexDispatchReceipt(source, row, requestId);
  const prefix = row.threadId + ':user-message:';
  if (!receipt || !receipt.startsWith(prefix)) return null;
  const clientId = receipt.slice(prefix.length);
  const turn = await readNativeTurn(source.cdp, row, receipt, true);
  if (!turn || turn.threadId !== row.threadId || !turn.turnId || turn.id !== clientId
      || !turn.nativeIds?.includes(clientId) || !(turn.active || turn.ended)) return null;
  check(await readNativeContext(source.cdp, 'codex', row.threadId));
  return { native_message_id: receipt, native_turn_id: turn.turnId };
}

function matchesCodexReceipt(row, receipt, turn) {
  return !!receipt && !!turn?.id && !!turn.turnId && turn.threadId === row.threadId
    && !!turn.nativeIds?.length && [turn.id, `${row.threadId}:user-message:${turn.id}`, ...turn.nativeIds].includes(receipt);
}

async function readCodexReceiptTurn(cdp, row, receipt, active = false) {
  const deadline = performance.now() + timing('codex_read_receipt');
  const delays = timing('read_poll');
  let turn;
  for (let i = 0; ; i++) {
    turn = await readNativeTurn(cdp, row, receipt, true);
    if (matchesCodexReceipt(row, receipt, turn) && codexInputKey(turn.nativeInput)
        && turn.lastUserId === turn.id && (!active || turn.current && turn.active)
        || active && turn?.ended || turn?.threadId && turn.threadId !== row.threadId
        || performance.now() >= deadline) return turn;
    await new Promise(resolve => setTimeout(resolve, delays[Math.min(i, delays.length - 1)]));
  }
}

const codexApprovalReasons = new Set([
  'native_approval_writer_unavailable', 'native_turn_inactive',
  'native_request_absent', 'native_request_ambiguous', 'native_request_turn_mismatch',
  'native_permission_method_unsupported', 'native_permission_scope_unverifiable',
  'native_question_adapter_unavailable', 'native_permission_adapter_unavailable', 'invalid_native_question',
  'native_submission_receipt_missing', 'native_submission_receipt_mismatch',
]);
const codexApprovalMethods = new Set([
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval',
  'item/tool/requestUserInput', 'mcpServer/elicitation/request',
]);

function codexApprovalBlocker(row, turnId, reason, method) {
  return {
    reason: codexApprovalReasons.has(reason) ? reason : 'native_request_unverifiable',
    thread_id: row.threadId,
    turn_id: turnId,
    ...(codexApprovalMethods.has(method) ? { method } : {}),
  };
}

export async function readCodexNativeRequest(cdp, row, receipt, prompt, submission) {
  if (!receipt || typeof prompt !== 'string' || !prompt.trim()) fail('native_question_receipt_missing');
  const snapshot = await cdp.evaluate(`(async () => {
    const codexInputKey = ${codexInputKey.toString()};
    const h = ${PAGE_SRC.slice(0, -2)}(${JSON.stringify(contextFor(row))});
    const context = await h.nativeSessionInfo('codex', ${JSON.stringify(row.threadId)}, 'context');
    const turn = await h.codexFusionTurn(${JSON.stringify(receipt)});
    const pending = await h.nativeSessionInfo('codex', ${JSON.stringify(row.threadId)}, 'pendingRequests');
    const after = await h.nativeSessionInfo('codex', ${JSON.stringify(row.threadId)}, 'context');
    return { context, after, pending, turn: turn && { id: turn.id, threadId: turn.threadId, turnId: turn.turnId,
      current: turn.current, ended: turn.ended, nativeInput: codexInputKey(turn.nativeInput) === null ? null : turn.nativeInput,
      nativeIds: Array.isArray(turn.nativeIds) && turn.nativeIds.length <= 100 ? turn.nativeIds : null, lastUserId: turn.lastUserId } };
  })()`, { timeout: timing('codex_window_request') });
  for (const context of [snapshot?.context, snapshot?.after]) {
    assertNativeProject(context, row.workspace, row.threadId);
    if (context.roots?.length !== 1 || !samePath(context.roots[0].root, row.workspace)) fail('native_window_project_ambiguous');
  }
  const { turn, pending } = snapshot;
  if (!turn?.id || !turn.turnId || turn.threadId !== row.threadId || turn.current !== true
      || turn.lastUserId !== turn.id || !Array.isArray(turn.nativeIds) || !turn.nativeIds.length
      || turn.nativeIds.some(id => typeof id !== 'string' || !id || id.length > 300)
      || ![turn.id, `${row.threadId}:user-message:${turn.id}`, ...turn.nativeIds].includes(receipt))
    fail('cannot_prove_active_native_turn_for_question');
  let method, blockerReason;
  try {
    codexSubmissionInput(row, receipt, prompt, submission, turn);
    if (pending?.thread !== row.threadId || !Array.isArray(pending.requests) || !Array.isArray(pending.methods)) fail('native_request_unverifiable');
    const threadRequests = pending.requests.filter(request => request.params?.threadId === row.threadId);
    const requests = threadRequests.filter(request => request.params.turnId === turn.turnId);
    if (!requests.length) {
      if (threadRequests.length) blockerReason = 'native_request_turn_mismatch';
      fail('native_request_absent');
    }
    if (requests.length !== 1) fail('native_request_ambiguous');
    const request = requests[0];
    method = request.method;
    if (method === 'item/tool/requestUserInput') {
      if (!pending.methods.includes('replyWithUserInputResponse')) fail('native_question_adapter_unavailable');
      const { id, native, key } = codexRequestIdentity(row, turn, request);
      return { kind: 'question', id, questions: codexQuestionShape(request.params), native, questionKey: key };
    }
    if (method !== 'item/commandExecution/requestApproval') blockerReason = 'native_permission_method_unsupported';
    if (turn.ended || !pending.methods.includes('replyWithCommandExecutionApprovalDecision')) fail('native_permission_adapter_unavailable');
    return codexCommandApproval(row, turn, request);
  } catch (error) {
    error.approvalBlocker = codexApprovalBlocker(row, turn.turnId, blockerReason || error.code, method);
    throw error;
  }
}

function codexRequestIdentity(row, turn, request) {
  const rawId = request.id;
  if (!(typeof rawId === 'string' && rawId && rawId.length <= 4096 && rawId.isWellFormed()
      || Number.isSafeInteger(rawId))) fail('native_request_unverifiable');
  const key = JSON.stringify(request);
  if (key.length > 64000) fail('native_request_unverifiable');
  const id = 'codexr-' + crypto.createHash('sha256').update(JSON.stringify([row.threadId, turn.turnId, rawId])).digest('hex');
  const native = { messageId: turn.id, turnId: turn.turnId, requestId: rawId, method: request.method };
  return { id, native, key };
}

function codexCommandApproval(row, turn, request) {
  // The native command response accepts a single request, unlike a permissions
  // grant with scope:'turn'. Do not translate broader grants into "once".
  if (request.method !== 'item/commandExecution/requestApproval') fail('native_permission_method_unsupported');
  const { id, native, key } = codexRequestIdentity(row, turn, request);
  const { params } = request;
  const decisions = params.availableDecisions ?? ['accept', 'acceptForSession', 'decline', 'cancel'];
  const scope = JSON.stringify(params);
  if (typeof params.command !== 'string' || !params.command.trim() || typeof params.cwd !== 'string' || !path.isAbsolute(params.cwd)
      || typeof params.itemId !== 'string' || !params.itemId || scope.length > 2000
      || params.additionalPermissions != null || params.networkApprovalContext != null
      || !Array.isArray(decisions))
    fail('native_permission_scope_unverifiable');
  let relative;
  try { relative = path.relative(fs.realpathSync(row.workspace), fs.realpathSync(params.cwd)); }
  catch { fail('native_permission_scope_unverifiable'); }
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    fail('native_permission_scope_unverifiable');
  const options = [];
  if (decisions.includes('accept')) options.push('once');
  if (decisions.includes('decline') || decisions.includes('cancel')) options.push('reject');
  if (!options.length) fail('native_permission_scope_unverifiable');
  return { kind: 'permission', id, permission: 'commandExecution', scope, action: 'command', command: params.command,
    options, native, permissionKey: key };
}

function matchesCodexBackendSubmission(expected, row, receipt, turnId, clientId, prompt) {
  return expected.version === 1 && expected.transport === 'codex:app-server' && expected.receipt === receipt
    && expected.threadId === row.threadId && expected.turnId === turnId && expected.messageId === clientId
    && samePath(expected.project, row.workspace)
    && expected.prompt_sha256 === crypto.createHash('sha256').update(prompt).digest('hex');
}

function codexBackendTaskState(backend, row, receipt, prompt, thread = backend.threads.get(row.threadId), expected) {
  if (thread?.id !== row.threadId || !samePath(thread.cwd, row.workspace) || thread.disconnected
      || !backend.client.ready || typeof prompt !== 'string' || !prompt.trim()) return null;
  const messages = thread.turns.flatMap(turn => turn.items.filter(item => item.type === 'userMessage').map(item => ({ turn, item })));
  const match = messages.filter(({ item }) => item.clientId && receipt === row.threadId + ':user-message:' + item.clientId);
  if (match.length !== 1) return null;
  const [{ turn, item }] = match;
  if (!turn.id || !item.id || item.content?.length !== 1 || item.content[0].type !== 'text' || item.content[0].text !== prompt) return null;
  if (expected && !matchesCodexBackendSubmission(expected, row, receipt, turn.id, item.clientId, prompt)) return null;
  const requests = [...backend.requests.values()].filter(request => request.params?.threadId === row.threadId);
  const latest = thread.turns.at(-1)?.id === turn.id;
  return { turn, item, requests, current: messages.at(-1)?.item === item && latest, latest,
    busy: thread.turns.some(value => value.status === 'inProgress') };
}

function codexBackendInterrupted(turn) {
  // A cold read can label an unfinished turn interrupted without a native end time.
  return turn?.status === 'interrupted' && Number.isFinite(turn.completedAt) && turn.completedAt > 0;
}

export async function cancelExactCodexBackendTurn(backend, row, receipt, { prompt, submission, attempt, expectedTurnId, binding, beforeStop } = {}) {
  const keyOf = turnId => JSON.stringify({ threadId: row.threadId, turnId, receipt });
  const matchesTurn = turnId => (expectedTurnId == null || turnId === expectedTurnId)
    && (attempt?.method !== 'turn/steer' || attempt.turnId === turnId)
    && (binding === undefined || binding === keyOf(turnId));
  if (submission && !matchesTurn(submission.turnId)) fail('native_cancel_turn_changed');
  const read = async () => {
    if (!backend.hasWriter(row.threadId)) {
      if (!submission) fail('codex_runtime_owner_unverified');
      await backend.load(row.threadId, { resumeProject: row.workspace, deferGoalContinuation: true,
        recoverWriter: thread => {
          const state = codexBackendTaskState(backend, row, receipt, prompt, thread, submission);
          return state?.latest && state.turn.status === 'inProgress' && thread.status?.type === 'active' && matchesTurn(state.turn.id);
        } });
    }
    await backend.refresh(row.threadId, { reconcile: true });
    const thread = backend.threads.get(row.threadId);
    let state = codexBackendTaskState(backend, row, receipt, prompt, thread, submission);
    if (!state) {
      const accepted = backend.submissions.get(row.threadId), turn = thread?.turns.at(-1);
      const prefix = `${row.threadId}:user-message:`;
      const clientId = receipt.startsWith(prefix) ? receipt.slice(prefix.length) : '';
      // The live ACK covers the brief interval before the original user item is materialized.
      if (backend.client.ready && thread?.id === row.threadId && samePath(thread.cwd, row.workspace) && !thread.disconnected
          && turn?.status === 'inProgress' && clientId && accepted?.thread === row.threadId
          && accepted.messageId === receipt && accepted.turnId === turn.id
          && accepted.input.length === 1 && accepted.input[0].type === 'text' && accepted.input[0].text === prompt
          && (!submission || matchesCodexBackendSubmission(submission, row, receipt, turn.id, clientId, prompt))
          && !thread.turns.some(value => value.items.some(item => item.type === 'userMessage' && item.clientId === clientId)))
        state = { latest: true, turn };
    }
    // Steer adds a user item to the same native turn. Only turn identity governs stop ownership.
    if (!state?.latest || state.turn.status !== 'inProgress' || !matchesTurn(state.turn.id) || !backend.hasWriter(row.threadId)
        || backend.releasing.has(row.threadId)) fail('cannot_prove_active_native_turn_for_cancel');
    return state;
  };
  const initial = await read();
  const key = keyOf(initial.turn.id);
  if (binding !== undefined && binding !== key) fail('native_cancel_turn_changed');
  return { binding: key, turn: { turnId: initial.turn.id }, stop: async () => {
    await beforeStop?.();
    const current = await read();
    if (current.turn.id !== initial.turn.id) fail('native_cancel_turn_changed');
    // The exact same executor as the phone, with the frozen native turn guard.
    await cancelCodexNative({ backend, id: row.threadId, turnId: initial.turn.id, continueQueue: true });
    await backend.refresh(row.threadId, { reconcile: true });
    const final = codexBackendTaskState(backend, row, receipt, prompt, undefined, submission);
    const stopped = final?.turn || backend.threads.get(row.threadId)?.turns.find(turn => turn.id === initial.turn.id);
    return stopped?.id === initial.turn.id && codexBackendInterrupted(stopped)
      && ![...backend.requests.values()].some(request => request.params.threadId === row.threadId && request.params.turnId === initial.turn.id);
  } };
}

function codexBackendRequestBlocker(backend, row, state) {
  if (!state?.current || state.turn.status !== 'inProgress') return 'native_turn_inactive';
  if (!state.requests.length) return 'native_request_absent';
  if (state.requests.length !== 1) return 'native_request_ambiguous';
  if (state.requests[0].params.turnId !== state.turn.id) return 'native_request_turn_mismatch';
  if (!backend.hasWriter(row.threadId) || backend.releasing.has(row.threadId)) return 'native_approval_writer_unavailable';
}

function codexBackendRequest(row, state) {
  const [request] = state.requests;
  const turn = { id: state.item.id, turnId: state.turn.id };
  if (request.method === 'item/commandExecution/requestApproval') return codexCommandApproval(row, turn, request);
  const { id, native, key } = codexRequestIdentity(row, turn, request);
  if (request.method === 'item/tool/requestUserInput')
    return { kind: 'question', id, questions: codexQuestionShape(request.params), native, questionKey: key };
  const permissions = request.method === 'item/permissions/requestApproval';
  if (!permissions && request.method !== 'item/fileChange/requestApproval') fail('native_permission_method_unsupported');
  const options = permissions ? ['once', 'reject'] : [];
  if (!permissions) {
    const decisions = request.params.availableDecisions ?? ['accept', 'acceptForSession', 'decline', 'cancel'];
    if (!Array.isArray(decisions)) fail('native_permission_scope_unverifiable');
    if (decisions.includes('accept')) options.push('once');
    if (decisions.includes('decline') || decisions.includes('cancel')) options.push('reject');
  }
  return { kind: 'permission', id, permission: permissions ? 'permissions' : 'fileChange',
    scope: JSON.stringify(request.params), action: permissions ? 'grant' : 'fileChange',
    options, native, permissionKey: key, ...(permissions ? { grantScope: 'turn' } : {}) };
}

export function readCodexBackendProgress(backend, row, args, thread, { freshNative = false } = {}) {
  const receipt = args.after_message_id;
  const expected = args.expected_native_submission;
  if (expected && expected.requestId !== args.expected_native_request_id) return {};
  const state = codexBackendTaskState(backend, row, receipt, args.expected_prompt, thread, expected);
  if (!state) return {};
  const { turn, current, latest, busy, requests } = state, approval = args.expected_command_approval;
  if (args.expected_turn_id != null && args.expected_turn_id !== turn.id) return {};
  const attempt = args.expected_codex_submit;
  const legacy = args.expected_legacy_boundary;
  if (attempt?.method === 'turn/steer' && attempt.turnId !== turn.id || legacy?.turnId && legacy.turnId !== turn.id)
    return { reason: 'native_turn_changed' };
  const committed = attempt?.version === 1 && attempt.phase === 'committing'
    && ['turn/start', 'turn/steer', 'thread/queue/add'].includes(attempt.method) && REQUEST_ID.test(attempt.requestId || '')
    && attempt.threadId === row.threadId && attempt.requestId === args.expected_native_request_id
    && receipt === row.threadId + ':user-message:' + attempt.requestId;
  if (!backend.hasWriter(row.threadId) && !backend.hasObservedTurn?.(row.threadId, turn.id)
      && !(freshNative && (expected || committed || legacy?.receipt === receipt)))
    return { reason: 'codex_runtime_owner_unverified' };
  const reply = turn.items.findLast(item => ['agentMessage', 'plan'].includes(item.type) && item.text?.trim());
  const hasTurnRequest = requests.some(request => request.params.turnId === turn.id);
  const exactCompletion = turn.status === 'completed' && (!!reply || !hasTurnRequest && turn.items.some(item =>
    item.status === 'completed' && CODEX_OUTPUT_ITEM_TYPES.has(item.type) || item.type === 'imageView' && !!item.path));
  const exactFailure = turn.status === 'failed';
  const exactActive = latest && turn.status === 'inProgress';
  const exactCancellation = codexBackendInterrupted(turn);
  const unconfirmedInterruption = turn.status === 'interrupted' && !exactCancellation;
  const terminal = exactCompletion || exactFailure || exactCancellation;
  if (legacy && !terminal) return { reason: 'native_submission_receipt_unverifiable' };
  const nativeSubmission = expected || codexBackendSubmission(row, args.expected_native_request_id, receipt, turn.id, args.expected_prompt);
  const command = approval?.turnId === turn.id && !requests.some(request => request.id === approval.requestId
    && request.params.turnId === turn.id) && turn.items.find(item => item.type === 'commandExecution' && item.id === approval.itemId);
  const commandApproval = command && (command.status === 'declined'
      || ['completed', 'failed'].includes(command.status) && Number.isInteger(command.exitCode))
    ? { itemId: command.id, turnId: turn.id, outcome: command.status === 'declined' ? 'declined' : 'executed', status: command.status } : null;
  let waitingRequest, waitingBinding, approvalBlocker;
  if (current && requests.length && !exactCompletion && !exactFailure) {
    const method = requests.length === 1 && requests[0].params.turnId === turn.id ? requests[0].method : undefined;
    const blockerReason = args.expected_turn_id != null && args.expected_turn_id !== turn.id
      ? 'native_request_turn_mismatch' : codexBackendRequestBlocker(backend, row, state);
    if (blockerReason) approvalBlocker = codexApprovalBlocker(row, turn.id, blockerReason, method);
    else {
      try {
        waitingRequest = codexBackendRequest(row, state);
        // App Server gives a user item its own ID, in addition to the client
        // ID in the send receipt. Retain both sides of the verified binding.
        waitingBinding = { requestMessageId: receipt, requestTurnId: turn.id,
          requestNativeMessageId: state.item.id, requestNativeId: waitingRequest.native.requestId };
      }
      catch (error) { approvalBlocker = codexApprovalBlocker(row, turn.id, error.code, method); }
    }
  }
  const status = exactActive ? 'running' : unconfirmedInterruption ? 'unknown'
    : ({ interrupted: 'stopped', failed: 'error' }[turn.status] || turn.status);
  const waiting = (args.terminal_only || !exactCompletion && !exactFailure) && hasTurnRequest;
  const approvalEvidence = current && turn.status === 'inProgress' && requests.length === 1
    && requests[0].params.turnId === turn.id
    ? waitingRequest?.kind === 'question' ? codexQuestionSignal(requests[0]) : codexApprovalSignal(requests[0])
    : undefined;
  return { currentTurn: current, exactActive, exactCompletion, exactFailure, exactCancellation, busy: terminal ? false : busy,
    waiting: waiting ? 'approval' : '', statusKnown: !unconfirmedInterruption, nativeTurnId: turn.id,
    ...(nativeSubmission ? { nativeSubmission } : {}),
    ...(current || exactActive || terminal ? { run: { id: turn.id, status } } : {}),
    resultId: exactCompletion ? reply?.id : undefined,
    lastUserMessageId: current || exactActive || terminal ? receipt : '', error: turn.error?.message || '', assistantAfter: !!reply, last: reply?.text || '',
    completed: exactCompletion,
    cancelled: exactCancellation,
    waitingRequest, waitingBinding, approvalBlocker, commandApproval, approvalEvidence };
}

export async function readCodexBackendTaskProgress(backend, row, args) {
  const cached = args.after_message_id ? readCodexBackendProgress(backend, row, args) : {};
  if (!args.observe_dispatch && (cached.waiting || cached.exactCompletion || cached.exactFailure || !args.terminal_only && cached.exactActive))
    return { available:true, ...cached };
  await backend.client.connect?.();
  const generation = backend.client.generation;
  const signal = cdpRead.getStore() || AbortSignal.timeout(timing('codex_progress_read'));
  const thread = await backend.readNativeThread(row.threadId, signal);
  const current = () => backend.client.generation === generation && backend.client.ready;
  signal.throwIfAborted();
  if (!current()) return {};
  let observed = args.after_message_id ? readCodexBackendProgress(backend, row, args, thread, { freshNative: true }) : {};
  const needsWriter = !backend.hasWriter(row.threadId);
  let queue;
  if (!observed.nativeTurnId && (args.reconcile_codex_send || args.native_queued)) {
    const preflight = args.expected_codex_submit?.phase === 'preflight';
    queue = await readCodexBackendSubmitQueue(backend, row,
      preflight ? { ...args, after_message_id:'' } : args, thread, generation, signal);
  }
  if (needsWriter && args.recover_writer && (observed.exactActive || queue?.reconciledQueueId)) {
    // Recover only with proof of the tracked turn or queue entry.
    // Manual UNKNOWN readback never enters this path.
    const live = await backend.load(row.threadId, { resumeProject: row.workspace, deferGoalContinuation: true,
      recoverWriter: async native => {
        if (observed.exactActive) {
          const state = codexBackendTaskState(backend, row, args.after_message_id, args.expected_prompt,
            native, observed.nativeSubmission);
          return state?.latest && state.turn.id === observed.nativeTurnId && state.turn.status === 'inProgress';
        }
        const verified = await readCodexBackendSubmitQueue(backend, row, args, native, generation, signal);
        return verified.reconciledQueueId === queue.reconciledQueueId;
      } }).catch(() => null);
    signal.throwIfAborted();
    if (!current()) return {};
    if (live && args.after_message_id)
      observed = readCodexBackendProgress(backend, row, args, live, { freshNative: true });
  }
  if (observed.reason === 'codex_runtime_owner_unverified') return observed;
  if (!observed.nativeTurnId && (queue?.reconciledQueueId || queue?.notSubmitted))
    return current() ? { available:true, ...queue } : {};
  const terminal = observed.exactCompletion || observed.exactFailure || observed.exactCancellation;
  const dispatchOccupancy = args.observe_dispatch || observed.exactCancellation && observed.nativeTurnId !== args.expected_cancel_turn_id
    ? await readCodexBackendOccupancy(backend, row, thread, generation, signal, { live: !args.observe_dispatch }).catch(() => undefined)
    : undefined;
  signal.throwIfAborted();
  if (!current()) return {};
  return { available:true, ...observed, dispatchOccupancy,
    busy:!terminal && (args.observe_dispatch ? dispatchOccupancy === 'occupied' || !!observed.exactActive
      : !!(row.busy || observed.busy || cached.exactActive)) };
}

export async function readCodexBackendOccupancy(backend, row, thread, generation, signal, { live: includeCache = true } = {}) {
  if (thread?.id !== row.threadId || thread.disconnected || !samePath(thread.cwd, row.workspace)
      || !Array.isArray(thread.turns) || !backend.client.ready || backend.client.generation !== generation) return;
  const live = backend.threads.get(row.threadId), revision = live?.revision;
  const queue = await backend.readNativeQueue(row.threadId, signal);
  signal?.throwIfAborted();
  if (!backend.client.ready || backend.client.generation !== generation || backend.threads.get(row.threadId) !== live
      || live?.revision !== revision) return;
  const requests = [...backend.requests.values()].some(request => request.params?.threadId === row.threadId);
  const active = history => history?.some(turn => turn.status === 'inProgress');
  if (requests || queue.length || active(thread.turns) || thread.status?.type === 'active'
      || includeCache && (active(live?.turns) || live?.status?.type === 'active')) return 'occupied';
  const terminal = turns => turns.every(turn => ['completed','failed'].includes(turn.status) || codexBackendInterrupted(turn));
  if ((!includeCache || backend.hasWriter(row.threadId)) && ['idle','notLoaded'].includes(thread.status?.type)
      && terminal(thread.turns) && (!includeCache || !live || terminal(live.turns)))
    return 'clear';
}

export async function readCodexBackendSubmitQueue(backend, row, args, thread, generation, signal) {
  const attempt = args.expected_codex_submit, requestId = args.expected_native_request_id;
  if (attempt?.version !== 1 || attempt.requestId !== requestId || !REQUEST_ID.test(requestId)
      || attempt.threadId !== row.threadId || thread?.id !== row.threadId || thread.disconnected || !samePath(thread.cwd, row.workspace)
      || !backend.client.ready || backend.client.generation !== generation || !Array.isArray(thread.turns))
    return {};
  const preflight = attempt.phase === 'preflight' && !args.after_message_id && !args.expected_native_submission;
  if (!preflight && (attempt.phase !== 'committing' || attempt.method !== 'thread/queue/add')) return {};
  const live = backend.threads.get(row.threadId), revision = live?.revision;
  const queue = await backend.readNativeQueue(row.threadId, signal);
  signal?.throwIfAborted();
  if (!backend.client.ready || backend.client.generation !== generation
      || backend.threads.get(row.threadId) !== live || live?.revision !== revision) return {};
  if (preflight) {
    // Only the durable pre-write fence proves absence of this submission;
    // native idle/empty reads alone are insufficient after a possible write.
    const hasRequest = history => history?.some(turn => turn.items?.some(item =>
      item.type === 'userMessage' && item.clientId === requestId));
    const clear = !hasRequest(thread.turns) && !hasRequest(live?.turns)
      && ['idle','notLoaded'].includes(thread.status?.type) && live?.status?.type !== 'active'
      && thread.turns.every(turn => turn.status === 'completed' || turn.status === 'failed' || codexBackendInterrupted(turn))
      && !live?.turns?.some(turn => turn.status === 'inProgress')
      && ![...backend.requests.values()].some(request => request.params?.threadId === row.threadId)
      && queue.length === 0;
    return clear ? { notSubmitted: true } : {};
  }
  const matching = queue.filter(entry => entry.clientUserMessageId === requestId);
  const [entry] = matching;
  if (matching.length !== 1 || !REQUEST_ID.test(entry?.id || '') || entry.input?.length !== 1
      || args.expected_native_queue_id && entry.id !== args.expected_native_queue_id
      || entry.input[0].type !== 'text' || entry.input[0].text !== args.expected_prompt) return {};
  return { reconciledQueueId: entry.id };
}

export function prepareCodexBackendInteraction(backend, row, receipt, pending, {
  decision, answers, prompt, submission, expectedTurnId, beforeAction, approvalTaskId,
}) {
  const generation = backend.client.generation;
  const read = () => {
    if (backend.client.generation !== generation) return null;
    if (!backend.hasWriter(row.threadId) || backend.releasing.has(row.threadId)) fail('native_approval_writer_unavailable');
    const state = codexBackendTaskState(backend, row, receipt, prompt, undefined, submission);
    if (expectedTurnId != null && state?.turn.id !== expectedTurnId) return null;
    return codexBackendRequestBlocker(backend, row, state) ? null : codexBackendRequest(row, state);
  };
  const fresh = read();
  if (!fresh || JSON.stringify(fresh) !== JSON.stringify(pending)) fail('native_request_changed');
  if (!['once', 'reject'].includes(decision)) fail('native_approval_must_be_once_or_reject');
  if (fresh.kind === 'permission' && !fresh.options.includes(decision)) fail('native_permission_decision_unavailable');
  const response = fresh.kind === 'question' && decision === 'once' ? nativeQuestionAnswers(answers, fresh.questions) : null;
  return async () => {
    await beforeAction?.();
    const current = read();
    if (!current || JSON.stringify(current) !== JSON.stringify(fresh)) fail('native_request_changed');
    const { params } = JSON.parse(current.permissionKey || current.questionKey);
    const question = current.kind === 'question', grant = current.permission === 'permissions';
    const decisions = params.availableDecisions ?? ['accept', 'acceptForSession', 'decline', 'cancel'];
    const choice = decision === 'once' ? 'accept' : decisions.includes('decline') ? 'decline' : 'cancel';
    const index = question ? (params.questions.length === 1 ? params.questions[0].options?.length || 0 : 0) + (decision === 'once' ? 1 : 0)
      : grant ? (decision === 'once' ? 0 : 1) : decisions.indexOf(choice);
    const fields = question && response ? response.map((value, n) => ({ n, value: value[0] })) : [];
    const { threadId } = row, { turnId, requestId } = current.native;
    await answerCodexNative({ backend, args: [
      threadId, (question ? 'async:' : 'approval:') + JSON.stringify([threadId, turnId, requestId]), index, fields, turnId, approvalTaskId,
    ] });
    return current.permission === 'commandExecution' && decision === 'reject' ? 'UNCONFIRMED' : true;
  };
}

export async function prepareCodexNativeInteraction(source, row, receipt, pending, { decision, answers, prompt, submission, beforeAction }) {
  const fresh = await readCodexNativeRequest(source.cdp, row, receipt, prompt, submission);
  if (JSON.stringify(fresh) !== JSON.stringify(pending)) fail('native_request_changed');
  if (!['once', 'reject'].includes(decision)) fail('native_approval_must_be_once_or_reject');
  if (fresh.kind === 'permission' && !fresh.options.includes(decision)) fail('native_permission_decision_unavailable');
  const response = fresh.kind === 'question' && decision === 'once' ? nativeQuestionAnswers(answers, fresh.questions) : null;
  return async () => {
    const current = await readCodexNativeRequest(source.cdp, row, receipt, prompt, submission);
    if (JSON.stringify(current) !== JSON.stringify(fresh)) fail('native_request_changed');
    await beforeAction?.();
    return answerCodexNative({ call: code => call(source.cdp, code, contextFor(row)), id: row.threadId, kind: fresh.kind,
      value: { ...fresh.native, requestKey: fresh.questionKey || fresh.permissionKey, project: row.workspace,
        nativeInputKey: codexInputKey(submission.input), receipt, decision, answers: response },
    });
  };
}

export async function readNativeTurn(cdp, row, receipt, includeUser = false, generationId = '') {
  // Do not transfer the unbounded history/items returned by the native helper.
  return cdp.evaluate(`(async () => {
    const helpers = ${PAGE_SRC.slice(0, -2)};
    const codexInputKey = ${codexInputKey.toString()};
    let turn;
    try { turn = await helpers(${JSON.stringify(contextFor(row))}).codexFusionTurn(${JSON.stringify(receipt)}, '', [], ${JSON.stringify(generationId)}); }
    catch (error) { ${row.app === 'codex' ? '' : 'throw error;'} }
    ${row.app === 'codex' ? `if (!turn?.id || !turn.ended && !turn.current) {
      const visible = helpers();
      if (await visible.codexThread() === ${JSON.stringify(row.threadId)}) {
        const local = await visible.codexFusionTurn(${JSON.stringify(receipt)});
        if (local?.id && local.threadId === ${JSON.stringify(row.threadId)}
            && await visible.codexThread() === local.threadId && (!turn?.id || local.turnId === turn.turnId))
          turn = local;
      }
    }` : ''}
    if (!turn) return null;
    return { id: turn.id, threadId: turn.threadId, turnId: turn.turnId,
      generationId: turn.generationId || '', current: turn.current === true,
      ${includeUser ? `user: typeof turn.user === 'string' && turn.user.length <= 64000 ? turn.user : null,
      nativeInput: codexInputKey(turn.nativeInput) === null ? null : turn.nativeInput,
      nativeIds: Array.isArray(turn.nativeIds) && turn.nativeIds.length <= 100
        && turn.nativeIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 300) ? turn.nativeIds : null,
      lastUserId: typeof turn.lastUserId === 'string' && turn.lastUserId.length <= 300 ? turn.lastUserId : '',` : ''}
      active: turn.active === true, ended: turn.ended === true, completed: turn.completed === true,
      interrupted: turn.interrupted === true, failed: turn.failed === true,
      lastUserMessageId: turn.ids?.at(-1) || '',
      text: String(turn.text || '').slice(0, 16000), error: String(turn.error || '').slice(0, 400) };
  })()`, { timeout: timing('codex_window_request') });
}

export async function readNativeConversationProgress(source, row, args) {
  if (!source?.cdp) return { available: false, reason: 'native_cdp_unavailable' };
  const context = await readNativeContext(source.cdp, row.app, row.threadId);
  const project = args.project_path || row.workspace;
  assertNativeProject(context, project, row.threadId);
  const receipt = str(args.after_message_id);
  let commandApproval = null;
  if (row.app === 'codex' && receipt && args.expected_command_approval) {
    try {
      const expected = args.expected_command_approval;
      const turn = await readNativeTurn(source.cdp, row, receipt, true);
      if (turn?.threadId === row.threadId && turn.turnId === expected.turnId) {
        codexSubmissionInput(row, receipt, args.expected_prompt, args.expected_native_submission, turn);
        const evidence = await call(source.cdp, `nativeSessionInfo('codex', ${JSON.stringify(row.threadId)}, 'requestReceipt', ${JSON.stringify(expected)})`, contextFor(row));
        if (evidence?.type === 'commandExecution' && evidence.id === expected.itemId && evidence.turnId === expected.turnId
            && (evidence.status === 'declined' || ['completed', 'failed'].includes(evidence.status) && Number.isInteger(evidence.exitCode))) {
          assertNativeProject(await readNativeContext(source.cdp, row.app, row.threadId), project, row.threadId);
          commandApproval = { itemId: evidence.id, turnId: evidence.turnId,
            outcome: evidence.status === 'declined' ? 'declined' : 'executed', status: evidence.status };
        }
      }
    } catch { /* A missing or partial native record cannot confirm this decision. */ }
  }
  if (row.app === 'codex' && receipt && args.expected_cancel_turn_id !== undefined) {
    const turn = await readNativeTurn(source.cdp, row, receipt, true);
    if (turn?.interrupted && turn.ended && turn.threadId === row.threadId && turn.turnId === args.expected_cancel_turn_id) {
      codexSubmissionInput(row, receipt, args.expected_prompt, args.expected_native_submission, turn);
      assertNativeProject(await readNativeContext(source.cdp, row.app, row.threadId), project, row.threadId);
      return { available: true, busy: false, waiting: '', run: { id: turn.turnId, status: 'stopped' },
        statusKnown: true, cancelled: true, exactCancellation: true, currentTurn: turn.current,
        lastUserMessageId: receipt, nativeTurnId: turn.turnId, commandApproval };
    }
  }
  let conversation;
  try { conversation = await source.readConversation(contextFor(row), true); }
  catch (error) {
    if (row.app !== 'codex') throw error;
    // A native conversation can be readable even when the optional composer
    // enrichment in NativeWindow.readConversation is unavailable.
    conversation = await source.cdp.evaluate(`(async () => {
      const chat = await ${helpersCall('extract(false, [], 120)', contextFor(row))};
      if (!chat) return null;
      return { chat: { thread: chat.thread, items: (chat.items || []).filter(item => item.k === 'human')
        .slice(-120).map(item => ({ k: item.k, i: item.i, nativeIds: item.nativeIds })) }, state: chat._nativeState };
    })()`, { timeout: timing('codex_window_request') });
  }
  const { chat, state } = conversation || {};
  if (chat?.thread !== row.threadId || state?.thread !== row.threadId)
    return { available: false, reason: 'native_conversation_mismatch' };
  const turn = receipt ? await readNativeTurn(source.cdp, row, receipt, row.app === 'codex') : null;
  let waitingRequest = null, requestBlocker;
  if (receipt) {
    try { waitingRequest = await readCodexNativeRequest(source.cdp, row, receipt, args.expected_prompt, args.expected_native_submission); }
    catch (error) { requestBlocker = error.approvalBlocker; }
  }
  const matches = matchesCodexReceipt(row, receipt, turn);
  if (matches && args.expected_turn_id != null && turn.turnId !== args.expected_turn_id)
    return { available: false, reason: 'native_turn_changed' };
  if (matches && args.expected_native_submission)
    codexSubmissionInput(row, receipt, args.expected_prompt, args.expected_native_submission, turn);
  const currentTurn = matches && turn.current === true;
  const runMatches = !state.run?.id || [turn?.turnId, turn?.generationId].includes(state.run.id);
  const waitingBinding = waitingRequest && currentTurn && runMatches && waitingRequest.native.turnId === turn.turnId
    && (args.expected_turn_id == null || args.expected_turn_id === turn.turnId)
    ? { requestMessageId: receipt, requestTurnId: turn.turnId,
      requestNativeMessageId: waitingRequest.native.messageId, requestNativeId: waitingRequest.native.requestId } : undefined;
  if (!waitingBinding) waitingRequest = null;
  if (row.app === 'codex' && args.reconcile_codex_send && matches && turn.interrupted && turn.ended) {
    codexSubmissionInput(row, receipt, args.expected_prompt, args.expected_native_submission, turn);
    return { available: true, busy: false, waiting: '', run: { id: turn.turnId, status: 'stopped' },
      statusKnown: true, cancelled: true, exactCancellation: true, currentTurn,
      lastUserMessageId: receipt, nativeTurnId: turn.turnId };
  }
  const exactCompletion = matches && turn.ended === true && turn.completed === true && !turn.error
    && !waitingRequest && !!str(turn.text).trim() && (!currentTurn || runMatches && !state.busy && !state.waiting
      && !['running', 'in_progress', 'busy', 'inProgress'].includes(state.run?.status));
  const exactFailure = row.app === 'codex' && matches && !!args.expected_native_submission && turn.ended && turn.failed;
  const run = exactCompletion || exactFailure ? { id: turn.turnId, status: exactFailure ? 'error' : 'completed' } : state.run;
  const text = currentTurn || exactCompletion ? str(turn.text).slice(0, 16000) : '';
  let approvalBlocker;
  if (row.app === 'codex' && currentTurn && state.waiting && !waitingRequest) {
    approvalBlocker = runMatches && requestBlocker?.turn_id === turn.turnId
      ? requestBlocker : codexApprovalBlocker(row, turn.turnId, runMatches ? undefined : 'native_request_turn_mismatch');
  }
  return { available: true, busy: exactCompletion || exactFailure ? false : !!state.busy, commandApproval,
    waiting: waitingRequest ? waitingRequest.id : exactCompletion ? '' : str(state.waiting), run, waitingRequest, waitingBinding, approvalBlocker,
    last: text, lastUserMessageId: row.app === 'codex' && (currentTurn || exactCompletion || exactFailure) ? receipt : str(turn?.lastUserMessageId), currentTurn,
    ...(row.app === 'codex' && matches ? { nativeTurnId: turn.turnId, exactActive: currentTurn && runMatches && turn.active } : {}),
    assistantAfter: (currentTurn || exactCompletion) && !!text.trim(),
    statusKnown: (currentTurn && runMatches || exactCompletion || exactFailure) && turn.ended === true,
    completed: exactCompletion, exactCompletion, exactFailure, ...(exactFailure && { error: turn.error }),
    reason: matches && !currentTurn && !exactCompletion ? 'native_turn_changed' : !matches ? 'no_native_send_correlation'
      : approvalBlocker?.reason || '',
  };
}

export async function cancelExactNativeTurn(source, row, receipt, options = {}) {
  assertNativeProject(await readNativeContext(source.cdp, row.app, row.threadId), row.workspace, row.threadId);
  if (row.app === 'codex') {
    if (typeof options.prompt !== 'string' || !options.prompt.trim()) fail('native_cancel_prompt_missing');
    if (await call(source.cdp, `nativeSessionInfo('codex', ${JSON.stringify(row.threadId)}, 'cancelReady')`, contextFor(row)) !== true)
      fail('native_cancel_adapter_unavailable');
    const turn = await readCodexReceiptTurn(source.cdp, row, receipt, true);
    const context = await readNativeContext(source.cdp, row.app, row.threadId);
    assertNativeProject(context, row.workspace, row.threadId);
    if (context.app !== 'codex' || context.roots?.length !== 1 || !samePath(context.roots[0].root, row.workspace))
      fail('native_cancel_project_mismatch');
    if (!matchesCodexReceipt(row, receipt, turn) || !turn.current || !turn.active || turn.ended || turn.lastUserId !== turn.id)
      fail('cannot_prove_active_native_turn_for_cancel');
    const nativeInputKey = codexSubmissionInput(row, receipt, options.prompt, options.submission, turn);
    const binding = JSON.stringify({ threadId: turn.threadId, id: turn.id, turnId: turn.turnId,
      nativeInputKey, nativeIds: turn.nativeIds, lastUserId: turn.lastUserId });
    if (binding.length > 64000 || options.binding !== undefined && options.binding !== binding) fail('native_cancel_turn_changed');
    return { turn, binding, stop: async () => {
      await options.beforeStop?.();
      return cancelCodexNative({ call: code => call(source.cdp, code, contextFor(row)), id: row.threadId,
        value: { messageId: receipt, nativeInputKey, project: row.workspace, turnId: turn.turnId, cancelKey: binding },
      });
    } };
  }
  fail('native_cancel_adapter_unavailable');
}
