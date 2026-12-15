import { rpcQuestionActions } from '../app-server/questions.mjs';
import { timing } from '../../../task-timing.mjs';
import { answerCodexNative, cancelCodexNative } from '../operations.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { readScope } from '../../../read-scope.mjs';
import { codexApprovalSignal, codexQuestionSignal } from './task-signals.mjs';
import { fail, nativeQuestionAnswers, samePath }
  from '../../shared/native-task-context.mjs';

import { codexBackendSubmission, codexNativeApprovalChoice } from './task-ledger.mjs';
import { codexTaskReply } from './task-progress-wire.mjs';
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

export function codexBackendInterrupted(turn) {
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

function readCodexBackendProgress(backend, row, args, thread, { freshNative = false } = {}) {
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
  const reply = codexTaskReply(turn, state.item, true);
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
  const signal = readScope.getStore() || AbortSignal.timeout(timing('codex_progress_read'));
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

async function readCodexBackendSubmitQueue(backend, row, args, thread, generation, signal) {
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
    const choice = codexNativeApprovalChoice(decisions, decision);
    const index = question ? rpcQuestionActions(params.questions).find(row => row.role === (decision === 'once' ? 'submit' : 'skip')).n
      : grant ? (decision === 'once' ? 0 : 1) : decisions.indexOf(choice);
    const fields = question && response ? response.map((value, n) => ({ n, value: value[0] })) : [];
    const { threadId } = row, { turnId, requestId } = current.native;
    await answerCodexNative({ backend, threadId, expectedTurnId: turnId, approvalTaskId,
      action: { id: (question ? 'async:' : 'approval:') + JSON.stringify([threadId, turnId, requestId]), n: index, fields },
    });
    // answer waits for the exact serverRequest/resolved notification. A cancel
    // answer can resolve that request without producing a declined command item.
    return current.permission === 'commandExecution' && choice === 'decline' ? 'UNCONFIRMED' : true;
  };
}
