import { timing } from '../../task-timing.mjs';
import crypto from 'node:crypto';
import { pollUntil } from '../../cdp.mjs';
import { assertNativeProject, call, contextFor, fail, nativeQuestionAnswers, readDesktopPage, readNativeContext,
  samePath, str } from '../shared/desktop-task-context.mjs';

const messageIdOf = (threadId, receipt) => {
  const prefix = threadId + ':user-message:';
  return receipt.startsWith(prefix) ? receipt.slice(prefix.length) : receipt;
};

async function assertScope(cdp, row) {
  const context = await readNativeContext(cdp, 'cursor', row.threadId);
  assertNativeProject(context, row.workspace, row.threadId);
  if (context.app !== 'cursor' || (row.workspace
    ? context.roots?.length !== 1 || !samePath(context.roots[0].root, row.workspace)
    : context.projectless !== true || context.roots?.length !== 0))
    fail('native_task_scope_unverifiable');
}

export async function setCursorTaskSetting(cdp, row, kind, value, authorize) {
  await assertScope(cdp, row);
  await authorize();
  const payload = JSON.stringify({ kind, value, project: row.workspace });
  const result = await call(cdp, `nativeSessionAction('cursor', ${JSON.stringify(row.threadId)}, 'taskSetting', ${payload})`, contextFor(row));
  if (result?.rejected) fail(result.rejected);
  try {
    await assertScope(cdp, row);
    await authorize();
    if (!result?.menu) throw new Error('native_settings_receipt_unconfirmed');
  } catch (error) {
    throw Object.assign(error, { outcomeUnknown: true });
  }
  return { ...result.menu, items: result.menu.items.map(item => ({ ...item, value: item.id })),
    kind, state: 'CONFIRMED', applies_to: 'next_submission' };
}

function cursorQuestionRequestId(rawId) {
  // Native tool-call IDs are opaque and can contain actual newlines. Keep
  // their exact value in the binding, never in a control-plane request ID.
  if (typeof rawId !== 'string' || !rawId.trim() || rawId.length > 4096 || !rawId.isWellFormed())
    fail('invalid_native_question_id');
  // Reserve the hash namespace, so a safe native ID cannot alias another ID's hash.
  // A negated character class also rejects trailing line terminators, which
  // JavaScript's $ anchor otherwise permits before the end of a string.
  const safe = rawId.length >= 4 && rawId.length <= 160 && !/[^A-Za-z0-9_.:-]/.test(rawId);
  return safe && !rawId.startsWith('cursorq-') ? rawId
    : 'cursorq-' + crypto.createHash('sha256').update(rawId).digest('hex');
}

function cursorQuestionShape(question) {
  if (!question || !Array.isArray(question.list)
      || !question.list.length || question.list.length > 20
      || new Set(question.list.map(item => item.id)).size !== question.list.length) fail('invalid_native_question');
  return question.list.map(item => {
    if (typeof item.id !== 'string' || !item.id || item.id.length > 300
        || typeof item.text !== 'string' || !item.text.trim() || item.text.length > 2000
        || !Array.isArray(item.options) || item.options.length > 21
        || item.options.some(option => typeof option.label !== 'string' || !option.label.trim() || option.label.length > 500))
      fail('invalid_native_question');
    const nativeOptions = item.options.filter(option => !option.free);
    if (nativeOptions.some(option => typeof option.id !== 'string' || !option.id || option.id === '__freeform_other__')
        || new Set(nativeOptions.map(option => option.id)).size !== nativeOptions.length) fail('invalid_native_question');
    return { question: item.text, options: item.options.filter(option => !option.free).map(option => option.label),
      allowMultiple: item.multi === true, allowCustom: item.options.some(option => option.free === true) };
  });
}

async function readCursorOutput(thread, receipt, generationId) {
  const service = cursorSessionServices().data;
  const data = service.getComposerDataIfLoaded(thread);
  const lastUser = current => current?.fullConversationHeadersOnly?.findLastIndex(header => header.type === 1) ?? -1;
  const matches = current => current?.composerId === thread && current.status === 'completed'
    && current.latestChatGenerationUUID === generationId && !cursorSessionRunning(thread, current)
    && current.fullConversationHeadersOnly[lastUser(current)]?.bubbleId === receipt;
  if (!matches(data)) return false;
  const headers = data.fullConversationHeadersOnly.slice(lastUser(data) + 1).filter(header => header.type === 2);
  const messages = await cursorMessages(thread, data, headers);
  for (const message of messages) {
    if (message.type !== 2 || message.isPlaceholder || message.isOptimistic || message.isSimulatedMsg || message.isDisplayOnly
        || message.requestId && message.requestId !== generationId) continue;
    const tool = message.toolFormerData;
    if (tool && (tool.status !== 'completed' || tool.error || !tool.toolCallId || tool.name === 'ask_question')) continue;
    const item = await cursorNativeBubble(message);
    if (item?.images?.length || tool && (item?.diff?.some(([kind]) => kind === '+' || kind === '-') || item?.output?.trim()))
      return matches(service.getComposerDataIfLoaded(thread)) && !nativeWaiting('cursor', thread)?.waiting;
  }
  return false;
}

function readCursorRequestSnapshot(cdp, row, receipt, generationId, progress = false) {
  const thread = JSON.stringify(row.threadId);
  const message = JSON.stringify(receipt);
  return readDesktopPage(cdp, row, `(async () => {
    const terminal = ${progress} && ${JSON.stringify(generationId)}
      && cursorSteeredTurnTerminal(${thread}, ${message}, ${JSON.stringify(generationId)});
    if (terminal) return { terminal };
    const turn = await desktopTurnReceipt(${message}, '', [], ${JSON.stringify(generationId)});
    const fusion = await nativeSessionInfo('cursor', ${thread}, 'nativeInteractionState');
    const ownsOutput = ${progress} && !!turn?.ended && !!turn.current && !turn.text?.trim() && !turn.error
      && !turn.failed && !turn.interrupted && fusion?.state?.waitingToolIds?.length === 0
      && await (${readCursorOutput.toString()})(${thread}, ${message}, turn.generationId);
    return { turn: turn && { id: turn.id, threadId: turn.threadId, turnId: turn.turnId,
      generationId: turn.generationId, current: turn.current, ended: turn.ended, completed: turn.completed, failed: turn.failed
      ${progress ? ", active: turn.active, interrupted: turn.interrupted, user: turn.user, text: String(turn.text || '').slice(0, 16000), error: turn.error" : ''} },
      fusion, ownsOutput };
  })()`);
}

export async function readCursorNativeRequest(cdp, row, receipt, options = {}) {
  assertNativeProject(await readNativeContext(cdp, 'cursor', row.threadId), row.workspace, row.threadId);
  const snapshot = await readCursorRequestSnapshot(cdp, row, receipt, options.generationId);
  const context = await readNativeContext(cdp, 'cursor', row.threadId);
  assertNativeProject(context, row.workspace, row.threadId);
  if (context.roots?.length !== 1 || !samePath(context.roots[0].root, row.workspace)) fail('native_window_project_ambiguous');
  return cursorRequestFromSnapshot(row, receipt, snapshot, options);
}

function cursorRequestFromSnapshot(row, receipt, snapshot, { allowAbsent, generationId, confirmFailure }) {
  const { turn, fusion } = snapshot || {}, ids = fusion?.state?.waitingToolIds;
  if (!receipt || !turn?.id || !turn.turnId || !turn.generationId || turn.threadId !== row.threadId
      || !turn.current || ![turn.id, `${row.threadId}:user-message:${turn.id}`].includes(receipt))
    fail('cannot_prove_active_native_turn_for_question');
  if (fusion?.state?.thread !== row.threadId || !Array.isArray(ids)) fail('native_request_scope_unverifiable');
  if (generationId && (!turn.current || turn.generationId !== generationId)) fail('native_request_turn_mismatch');
  if (!ids.length) {
    if (confirmFailure && turn.failed !== true) fail('native_request_turn_mismatch');
    if (allowAbsent) return null;
    fail('native_request_absent');
  }
  if (fusion.state.nativeOwner !== true) fail('native_turn_inactive');
  if (ids.length !== 1 || typeof ids[0] !== 'string') fail('native_request_ambiguous');
  const binding = fusion.requestBinding;
  if (!binding?.bubbleId || binding.messageId !== turn.id || binding.generationId !== turn.generationId)
    fail('native_request_turn_mismatch');
  const native = { messageId: turn.id, turnId: turn.turnId, generationId: turn.generationId, bubbleId: binding.bubbleId };
  if (fusion.questions) {
    const question = fusion.questions;
    if (question.id !== ids[0]) fail('native_request_ambiguous');
    // Cursor may mark a turn ended while ask_question is still pending. Only
    // this proven live question can override ended; completed turns cannot.
    // Cursor's tool turn may be marked completed while a verified native ask_question decision remains live.
    const id = cursorQuestionRequestId(question.id);
    const questions = cursorQuestionShape(question), questionKey = JSON.stringify(question);
    if (questionKey.length > 32000) fail('invalid_native_question');
    return { kind: 'question', id, questions, native: { ...native, requestId: question.id }, questionKey };
  }
  if (turn.ended) fail('cannot_prove_active_native_turn_for_question');
  const items = fusion.items;
  if (!Array.isArray(items) || items.length !== 1 || items[0].approvalId !== ids[0]
      || !items[0].permission || items[0].permission === 'ask_question') fail('native_request_unverifiable');
  const permissionKey = items[0].permissionKey, scope = items[0].scope;
  if (typeof scope !== 'string' || !scope || scope.length > 2000 || typeof permissionKey !== 'string'
      || !permissionKey || permissionKey.length > 64000 || items[0].permission.length > 60) fail('native_permission_scope_unverifiable');
  const raw = JSON.parse(permissionKey);
  if (raw.name !== items[0].permission || JSON.stringify(raw.params) !== scope) fail('native_permission_scope_changed');
  return { kind: 'permission', id: 'cursorp-' + crypto.createHash('sha256').update(ids[0]).digest('hex'),
    permission: items[0].permission, scope, native: { ...native, requestId: ids[0] }, permissionKey };
}

export async function prepareCursorNativeQuestion(source, row, receipt, pending, { decision, answers, beforeAction }) {
  const fresh = await readCursorNativeRequest(source.cdp, row, receipt);
  if (fresh.kind !== 'question' || JSON.stringify(fresh) !== JSON.stringify(pending)) fail('native_request_changed');
  if (!['once', 'reject'].includes(decision)) fail('question_must_be_once_or_reject');
  const response = decision === 'once' ? nativeQuestionAnswers(answers, fresh.questions) : null;
  return async () => {
    const current = await readCursorNativeRequest(source.cdp, row, receipt);
    if (JSON.stringify(current) !== JSON.stringify(fresh)) fail('native_request_changed');
    await beforeAction?.();
    return await call(source.cdp, `nativeSessionAction('cursor', ${JSON.stringify(row.threadId)}, 'question', ${JSON.stringify({
      ...fresh.native, id: fresh.native.requestId, questionKey: fresh.questionKey, project: row.workspace,
      part: decision === 'reject' ? 'skip' : 'answer', answers: response,
    })})`, contextFor(row)) === true;
  };
}

export async function prepareCursorNativePermission(source, row, receipt, pending, { decision, beforeAction }) {
  const fresh = await readCursorNativeRequest(source.cdp, row, receipt);
  if (fresh.kind !== 'permission' || JSON.stringify(fresh) !== JSON.stringify(pending)) fail('native_request_changed');
  if (!['once', 'reject'].includes(decision)) fail('permission_must_be_once_or_reject');
  return async () => {
    const current = await readCursorNativeRequest(source.cdp, row, receipt);
    if (JSON.stringify(current) !== JSON.stringify(fresh)) fail('native_request_changed');
    await beforeAction?.();
    return await call(source.cdp, `nativeSessionAction('cursor', ${JSON.stringify(row.threadId)}, 'permission', ${JSON.stringify({
      ...fresh.native, id: fresh.native.requestId, permissionKey: fresh.permissionKey, project: row.workspace, decision,
    })})`, contextFor(row)) === true;
  };
}

export async function readCursorTaskProgress(source, row, args) {
  if (!source?.cdp) fail('native_cdp_unavailable');
  const receipt = str(args.after_message_id), { cdp } = source;
  if (!receipt) fail('native_task_scope_unverifiable');
  await assertScope(cdp, row);
  const matchesTurn = id => id && (args.expected_turn_id === undefined || args.expected_turn_id === id)
    && (args.expected_cancel_turn_id === undefined || args.expected_cancel_turn_id === id);
  const bound = (turnId, extra) => ({ available: true, currentTurn: true,
    lastUserMessageId: receipt, nativeTurnId: turnId, ...extra });

  const messageId = messageIdOf(row.threadId, receipt);
  const expectedGeneration = args.expected_native_generation_id;
  const snapshot = await readCursorRequestSnapshot(cdp, row, messageId, expectedGeneration, true);
  await assertScope(cdp, row);
  const { turn, ownsOutput, terminal } = snapshot || {};
  if (terminal?.threadId === row.threadId && terminal.messageId === messageId && matchesTurn(messageId)
      && expectedGeneration && terminal.generationId === expectedGeneration && terminal.user === args.expected_prompt) {
    const nativeGenerationId = terminal.generationId;
    if (terminal.status === 'completed') return bound(messageId, { nativeGenerationId, busy: false, statusKnown: true,
      exactCompletion: true, completed: true, assistantAfter: !!terminal.text, last: terminal.text });
    if (terminal.status === 'aborted' && ['user', 'error'].includes(terminal.abortReason))
      return bound(messageId, { nativeGenerationId, busy: false, statusKnown: true, cancelled: terminal.abortReason === 'user',
        exactFailure: terminal.abortReason === 'error', error: `Cursor 原生执行已中断：${terminal.abortReason}` });
  }
  if (turn?.threadId !== row.threadId || turn.id !== messageId || turn.turnId !== messageId || !turn.current
      || !turn.generationId || expectedGeneration && expectedGeneration !== turn.generationId
      || !matchesTurn(turn.turnId) || turn.user !== args.expected_prompt) fail('cursor_native_turn_unverifiable');
  const waiting = cursorRequestFromSnapshot(row, messageId, snapshot, {
    allowAbsent: true, generationId: turn.generationId, confirmFailure: turn.failed === true,
  });
  if (waiting && (waiting.native.turnId !== turn.turnId || waiting.native.generationId !== turn.generationId))
    fail('native_request_turn_mismatch');
  const nativeGenerationId = turn.generationId;
  if (waiting) return bound(turn.turnId, { nativeGenerationId, busy: true, waiting: waiting.id, waitingRequest: waiting });
  if (turn.active && !turn.ended) return bound(turn.turnId, { nativeGenerationId, busy: true, exactActive: true });
  if (!turn.ended) fail('cursor_native_terminal_unverifiable');
  if (turn.interrupted || turn.failed)
    return bound(turn.turnId, { nativeGenerationId, busy: false, statusKnown: true,
      cancelled: turn.interrupted, exactFailure: turn.failed, error: turn.error,
      run: { id: turn.turnId, status: turn.interrupted ? 'stopped' : 'error' } });
  if ((turn.completed || ownsOutput) && !turn.error)
    return bound(turn.turnId, { nativeGenerationId, busy: false, statusKnown: true, exactCompletion: true,
      completed: true, assistantAfter: !!str(turn.text).trim(), last: str(turn.text) });
  if (args.occupancy) return bound(turn.turnId, { nativeGenerationId, busy: false, dispatchIdle: true });
  fail('native_task_terminal_unverifiable');
}

export async function readCursorSubmission(source, row, receipt, prompt) {
  const { cdp } = source;
  if (!row.workspace) return null;
  await assertScope(cdp, row);
  const messageId = messageIdOf(row.threadId, receipt);
  const turn = await readDesktopPage(cdp, row, `(async () => {
    const turn = await desktopTurnReceipt(${JSON.stringify(messageId)});
    return turn && { id: turn.id, threadId: turn.threadId, turnId: turn.turnId,
      generationId: turn.generationId, accepted: turn.accepted, user: turn.user };
  })()`);
  await assertScope(cdp, row);
  if (turn?.id !== messageId || turn.threadId !== row.threadId || turn.turnId !== messageId
      || !turn.accepted || !turn.generationId || turn.user !== prompt) return null;
  return turn;
}

export async function readCursorSteerTarget(cdp, row) {
  await assertScope(cdp, row);
  return readDesktopPage(cdp, row, `(async () => {
    const thread = ${JSON.stringify(row.threadId)};
    const service = cursorSessionServices()?.data;
    const data = service?.getComposerDataIfLoaded(thread);
    const generationId = data?.chatGenerationUUID;
    if (activeThread() !== thread || data?.composerId !== thread || data.status !== 'generating' || !generationId) return null;
    let turnId;
    for (const header of (data.fullConversationHeadersOnly || []).filter(header => header.type === 1).reverse()) {
      const [bubble] = await cursorMessages(thread, data, [header]);
      if (bubble?.isSteer === true) continue;
      if (bubble?.bubbleId === header.bubbleId && bubble.type === 1 && bubble.requestId === generationId
          && !bubble.isOptimistic && !bubble.isPlaceholder && !bubble.isSimulatedMsg && !bubble.isDisplayOnly)
        turnId = header.bubbleId;
      break;
    }
    if (activeThread() !== thread || service.getComposerDataIfLoaded(thread)?.chatGenerationUUID !== generationId) return null;
    return { generationId, turnId };
  })()`);
}

export async function promoteCursorTaskQueue(cdp, row, request, authorize) {
  await assertScope(cdp, row);
  await authorize();
  const steer = fields => call(cdp, `nativeSessionAction('cursor', ${JSON.stringify(row.threadId)}, 'queueSteer', ${JSON.stringify(fields)})`, contextFor(row));
  const target = await steer({ ...request, phase: 'hover' });
  if (!Number.isFinite(target?.hover?.x) || !Number.isFinite(target?.hover?.y)) return target;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...target.hover });
  const ready = await pollUntil(async () => {
    const result = await steer({ ...request, phase: 'ready' });
    return result?.reason === 'native_steer_control_unavailable' ? null : result;
  }, { timeout: timing('cursor_steer_ready') });
  if (!ready?.ready) return ready || { reason: 'native_steer_control_unavailable', stillQueued: true };
  await authorize();
  return steer(request);
}

export async function readCursorSteerSubmission(source, row, receipt, prompt, queueId) {
  const { cdp } = source;
  await assertScope(cdp, row);
  const messageId = messageIdOf(row.threadId, receipt);
  const result = await readDesktopPage(cdp, row, `(async () => {
    const thread = ${JSON.stringify(row.threadId)}, id = ${JSON.stringify(messageId)};
    const data = cursorSessionServices()?.data.getComposerDataIfLoaded(thread);
    if (data?.composerId !== thread) return null;
    const headers = data.fullConversationHeadersOnly?.filter(header => header.bubbleId === id);
    if (headers?.length !== 1 || headers[0].type !== 1) return null;
    const [bubble] = await cursorMessages(thread, data, headers);
    if (bubble?.bubbleId !== id || bubble.type !== 1 || bubble.isPlaceholder || bubble.isOptimistic
        || bubble.isSimulatedMsg || bubble.isDisplayOnly) return null;
    const queueId = ${JSON.stringify(queueId)}, queue = queueId && cursorQueue(data)?.getQueueItems();
    return { threadId: thread, messageId: id, user: bubble.text, requestId: bubble.requestId,
      queueConsumed: Array.isArray(queue) && !queue.some(item => item.id === queueId || item.delivery?.messageId === id),
      isSteer: bubble.isSteer === true && bubble.isOptimistic === false };
  })()`);
  await assertScope(cdp, row);
  return result?.threadId === row.threadId && result.messageId === messageId && result.user === prompt ? result : null;
}

export async function prepareCursorCancel(source, row, receipt, { prompt, generationId, turnId } = {}) {
  const { cdp } = source;
  await assertScope(cdp, row);
  const messageId = messageIdOf(row.threadId, receipt);
  const turn = await readDesktopPage(cdp, row, `(async () => {
    const turn = await desktopTurnReceipt(${JSON.stringify(messageId)}, '', [], ${JSON.stringify(generationId)});
    return turn && { id: turn.id, threadId: turn.threadId, turnId: turn.turnId, generationId: turn.generationId,
      current: turn.current, active: turn.active, ended: turn.ended, user: turn.user };
  })()`);
  await assertScope(cdp, row);
  if (turn?.id !== messageId || turn.threadId !== row.threadId || !turn.current || !turn.active || turn.ended
      || turn.turnId !== messageId || !turn.generationId) fail('cannot_prove_active_native_turn_for_cancel');
  if (turn.user !== prompt || turnId && turn.turnId !== turnId || generationId && turn.generationId !== generationId)
    fail('native_cancel_turn_changed');
  const payload = { messageId, turnId: turn.turnId, generationId: turn.generationId, expectedPrompt: prompt };
  return { turn, token: JSON.stringify(payload),
    stop: () => call(cdp, `nativeSessionAction('cursor', ${JSON.stringify(row.threadId)}, 'stop', ${JSON.stringify(payload)})`, contextFor(row)) };
}
