import { timing } from '../../task-timing.mjs';
import crypto from 'node:crypto';
import { PAGE_SRC } from '../../page/build.mjs';
import { matchesDevinNativePrompt } from '../../integrations/ra-mcp/devin-receipt.mjs';
import { assertNativeProject, call, contextFor, fail, nativeQuestionAnswers, readDesktopPage, readNativeContext,
  samePath, str } from '../shared/desktop-task-context.mjs';

export const isDevinAcpReceipt = receipt => typeof receipt === 'string' && /^acp\d+$/.test(receipt);

async function readDevinNativePermission(cdp, row, receipt, prompt) {
  const context = await readNativeContext(cdp, 'devin', row.threadId);
  assertNativeProject(context, row.workspace, row.threadId);
  if (context.roots?.length !== 1 || !samePath(context.roots[0].root, row.workspace)) fail('native_window_project_ambiguous');
  const fusion = await readDevinFusion(cdp, row);
  const after = await readNativeContext(cdp, 'devin', row.threadId);
  assertNativeProject(after, row.workspace, row.threadId);
  if (context.app !== 'devin' || after.app !== context.app || after.provider !== context.provider
      || after.roots?.length !== 1 || !samePath(after.roots[0].root, row.workspace)) fail('native_window_project_ambiguous');
  return devinPermissionFromFusion(row, receipt, prompt, fusion);
}

function readDevinFusion(cdp, row) {
  return call(cdp, `nativeSessionInfo('devin', ${JSON.stringify(row.threadId)}, 'nativeInteractionState')`, contextFor(row));
}

function devinPermissionFromFusion(row, receipt, prompt, fusion) {
  const state = fusion?.permissions;
  const question = fusion?.questions?.requests?.filter(request => !request.id.startsWith('devin-permission:'));
  if (question?.length) {
    if (question.length !== 1 || state?.thread !== row.threadId || !isDevinAcpReceipt(receipt) || !state?.human || state.human.i !== receipt || !matchesDevinNativePrompt(state.human.t, prompt)
        || state.turnId == null || !str(state.turnId) || !Array.isArray(question[0].fields) || !question[0].fields.length)
      fail('native_request_turn_mismatch');
    const [request] = question, questionKey = JSON.stringify(request);
    if (!request.id.startsWith('devin-elicitation:') || request.id.length > 4096 || !request.id.isWellFormed()
        || questionKey.length > 64000 || request.fields.length > 20 || request.fields.some(field =>
          typeof field.label !== 'string' || !field.label.trim() || field.label.length > 2000
          || field.options && (!Array.isArray(field.options) || field.options.length > 20
            || field.options.some(option => typeof option.label !== 'string' || option.label.length > 500))))
      fail('invalid_native_question');
    return { turnId: state.turnId, pending: { kind: 'question', id: 'devinq-' + crypto.createHash('sha256').update(request.id).digest('hex'),
      questions: request.fields.map(field => ({ question: str(field.label), options: (field.options || []).filter(option => option.value !== '').map(option => str(option.label)),
        allowMultiple: field.multiple === true, allowCustom: !field.options?.length })),
      native: { rawId: request.id, turnId: state.turnId, messageId: receipt }, questionKey } };
  }
  if (!state || state.thread !== row.threadId || !isDevinAcpReceipt(receipt)
      || typeof prompt !== 'string' || !prompt.trim() || state.human?.i !== receipt || !matchesDevinNativePrompt(state.human.t, prompt)
      || !['string', 'number'].includes(typeof state.turnId) || !str(state.turnId)
      || !Array.isArray(state.entries)) fail('devin_permission_turn_unverifiable');
  if (state.pendingCount === 0 && state.entries.length === 0) return { pending: null, turnId: state.turnId };
  if (!state.active || state.pendingCount !== 1 || state.entries.length !== 1) fail('devin_permission_not_unique_or_active');
  const entry = state.entries[0], requests = fusion.questions?.requests;
  if (!Array.isArray(requests) || requests.length !== 1 || requests[0].id !== entry.id
      || typeof entry.id !== 'string' || !entry.id.startsWith('devin-permission:') || entry.id.length > 4096
      || !entry.id.isWellFormed() || !entry.key || entry.providerId !== state.providerId
      || entry.id !== 'devin-permission:' + JSON.stringify([row.threadId, entry.providerId, entry.key, entry.requestId])
      || entry.requestId === undefined || !Array.isArray(entry.options) || !entry.options.length || entry.options.length > 20
      || entry.options.some(option => typeof option.name !== 'string' || option.name.length > 500
        || typeof option.optionId !== 'string' || !option.optionId || option.optionId.length > 500)
      || new Set(entry.options.map(option => option.optionId)).size !== entry.options.length)
    fail('devin_permission_identity_unverifiable');
  const tool = entry.toolCall, scope = requests[0].text;
  if (!tool || tool.title !== undefined && (typeof tool.title !== 'string' || tool.title.length > 2000)
      || typeof scope !== 'string' || scope.length > 2000) fail('devin_permission_scope_unverifiable');
  const metaCommand = tool._meta?.['cognition.ai/editableCommand'], inputCommand = tool.rawInput?.command;
  if (metaCommand !== undefined && typeof metaCommand !== 'string'
      || inputCommand !== undefined && typeof inputCommand !== 'string'
      || metaCommand !== undefined && inputCommand !== undefined && metaCommand !== inputCommand)
    fail('devin_permission_command_ambiguous');
  const command = metaCommand ?? inputCommand ?? (tool._meta?.['cognition.ai/permissionRule'] === 'Exec(rm)' ? tool.title || '' : '');
  if (command.length > 2000) fail('devin_permission_scope_unverifiable');
  const permissionKey = JSON.stringify(state);
  if (permissionKey.length > 64000) fail('devin_permission_scope_unverifiable');
  return { turnId: state.turnId, pending: { kind: 'permission',
    id: 'devinp-' + crypto.createHash('sha256').update(entry.id).digest('hex'),
    permission: str(tool.kind ?? tool._meta?.['cognition.ai/permissionRule']).slice(0, 60), scope,
    action: tool.title || command || '', command, options: entry.options.map(option => option.name),
    native: { rawId: entry.id, key: entry.key, providerId: entry.providerId, requestId: entry.requestId,
      turnId: state.turnId, messageId: receipt }, permissionKey } };
}

export async function prepareDevinNativeQuestion(source, row, receipt, pending, { decision, answers, prompt, beforeAction }) {
  const fresh = (await readDevinNativePermission(source.cdp, row, receipt, prompt)).pending;
  if (!fresh || fresh.kind !== 'question' || JSON.stringify(fresh) !== JSON.stringify(pending)) fail('native_request_changed');
  if (!['once', 'reject'].includes(decision)) fail('question_must_be_once_or_reject');
  const request = JSON.parse(fresh.questionKey);
  const chosen = decision === 'once' ? nativeQuestionAnswers(answers, fresh.questions) : [];
  const fields = request.fields.map((field, n) => ({ n, value: field.multiple
    ? chosen[n]?.map(value => field.options?.find(option => option.label === value)?.value ?? value)
    : field.options?.find(option => option.label === chosen[n]?.[0])?.value ?? chosen[n]?.[0] ?? '' }));
  return async () => {
    const current = (await readDevinNativePermission(source.cdp, row, receipt, prompt)).pending;
    if (JSON.stringify(current) !== JSON.stringify(fresh)) fail('native_request_changed');
    await beforeAction();
    const ack = await call(source.cdp, `nativeSessionAction('devin', ${JSON.stringify(row.threadId)}, 'question', ${JSON.stringify({
      id: fresh.native.rawId, n: decision === 'once' ? 0 : 1, fields,
      questionKey: fresh.questionKey, messageId: receipt, turnId: fresh.native.turnId, prompt, project: row.workspace,
    })})`, contextFor(row));
    return ack === true || !!ack && !ack.error && (ack.accepted === true || ack.ok === true || ack.submitted === true);
  };
}

export async function prepareDevinNativePermission(source, row, receipt, pending, { decision, prompt, answers = [], beforeAction }) {
  if (!['once', 'reject'].includes(decision)) fail('permission_must_be_once_or_reject');
  if (!Array.isArray(answers) || answers.length) fail('permission_answers_unsupported');
  const fresh = (await readDevinNativePermission(source.cdp, row, receipt, prompt)).pending;
  if (fresh?.kind !== 'permission' || JSON.stringify(fresh) !== JSON.stringify(pending)) fail('native_request_changed');
  const options = JSON.parse(fresh.permissionKey).entries[0].options;
  const kind = decision === 'once' ? 'allow_once' : 'reject_once';
  const n = options.findIndex(option => option.kind === kind);
  if (n < 0 || n !== options.findLastIndex(option => option.kind === kind)) fail('devin_permission_option_not_once');
  const { optionId, name: label } = options[n];
  return async () => {
    const current = (await readDevinNativePermission(source.cdp, row, receipt, prompt)).pending;
    if (JSON.stringify(current) !== JSON.stringify(fresh)) fail('native_request_changed');
    await beforeAction();
    const ack = await call(source.cdp, `nativeSessionAction('devin', ${JSON.stringify(row.threadId)}, 'permission', ${JSON.stringify({
      id: fresh.native.rawId, n, key: fresh.native.key, optionId, label, kind,
      turnId: fresh.native.turnId, messageId: receipt, prompt, project: row.workspace, permissionKey: fresh.permissionKey,
    })})`, contextFor(row));
    return ack === true || !!ack && !ack.error && (ack.accepted === true || ack.ok === true || ack.submitted === true);
  };
}

function readDevinObservation(thread, receipt, occupancy, cancelTurnId) {
  const native = nativeSessionInfo('devin', thread, 'taskObservation', { receipt, occupancy, cancelTurnId });
  if (native?.terminal?.status !== 'completed' || native.terminal.error || native.reply?.trim()) return native;
  const messages = devinMessages(thread);
  const lastUser = messages.findLastIndex(message => message.kind === 'user_message');
  if (lastUser < 0 || 'acp' + lastUser !== receipt) return native;
  const ownsOutput = messages.slice(lastUser + 1).some(message => {
    if (message.kind === 'agent_message')
      return !message.content?.some(block => block._meta?.['cognition.ai/isOptimistic'])
        && devinMessageImages(message).length > 0;
    if (message.kind !== 'tool_call') return false;
    const tool = message.content;
    return tool.status === 'completed' && !!tool.toolCallId && tool.content?.some(block =>
      block.type === 'diff' && !!block.path && typeof block.newText === 'string' && block.newText !== block.oldText
      || block.type === 'content' && (block.content?.type === 'image' && !!block.content.data
        || block.content?.type === 'text' && !!block.content.text?.trim()));
  });
  return { ...native, ownsOutput };
}

async function readDevinTaskProgress(cdp, row, args, receipt) {
  const matchesTurn = id => (typeof id === 'string' && !!id || Number.isSafeInteger(id))
    && (args.expected_turn_id === undefined || args.expected_turn_id === id)
    && (args.expected_cancel_turn_id === undefined || args.expected_cancel_turn_id === id);
  const bound = (turnId, extra) => ({ available: true, currentTurn: true,
    lastUserMessageId: receipt, nativeTurnId: turnId, ...extra });
  let native = await readDesktopPage(cdp, row,
    `(${readDevinObservation.toString()})(${JSON.stringify(row.threadId)}, ${JSON.stringify(receipt)}, ${args.occupancy === true}, ${JSON.stringify(args.expected_cancel_turn_id)})`);
  // The current-turn projection stops reporting the holder as soon as ACP
  // advances an enqueued message. Read the original receipt's transcript
  // span and require its own native completion evidence.
  if (!native && isDevinAcpReceipt(receipt) && args.expected_turn_id != null && args.expected_cancel_turn_id == null) {
    const historical = await readDesktopPage(cdp, row,
      `(${readDevinHistoricalReply.toString()})(${JSON.stringify(row.threadId)}, ${JSON.stringify({
        prompt: args.expected_prompt, receipt, expectedTurn: args.expected_turn_id,
      })})`);
    if (historical?.thread === row.threadId && historical.providerId === 'devin-cli'
        && historical.messageId === receipt && historical.turnId === args.expected_turn_id
        && isDevinAcpReceipt(historical.replyId) && Number(historical.replyId.slice(3)) > Number(receipt.slice(3))) {
      native = { ...historical, active: false, request: null, pending: [], terminal: { status: 'completed' },
        human: { i: historical.messageId, t: historical.userText } };
    }
  }
  if (native?.thread !== row.threadId || native.providerId !== 'devin-cli' || !isDevinAcpReceipt(receipt)
      || native.human?.i !== receipt || !matchesDevinNativePrompt(native.human.t, args.expected_prompt)
      || !matchesTurn(native.turnId) || !Array.isArray(native.pending)) fail('devin_native_turn_unverifiable');
  if (native.pending.length) {
    if (native.pending.length !== 1) fail('native_request_ambiguous');
    const permission = devinPermissionFromFusion(row, receipt, args.expected_prompt, await readDevinFusion(cdp, row));
    if (permission.turnId !== native.turnId || !permission.pending) fail('native_request_turn_mismatch');
    return bound(native.turnId, { busy: true, waiting: permission.pending.id, waitingRequest: permission.pending });
  }
  if (native.active === true) return bound(native.turnId, { busy: true, exactActive: true });
  if (native.active !== false || native.request !== null) fail('devin_native_terminal_unverifiable');
  if (!native.terminal && args.occupancy) return bound(native.turnId, { busy: false, dispatchIdle: true });
  if (!native.terminal) fail('devin_native_terminal_unverifiable');
  return desktopTerminal(native.turnId, native.terminal.status, native.terminal.error, native.reply, native.ownsOutput);

  function desktopTerminal(turnId, status, error, text, ownsOutput) {
    const hasText = !!str(text).trim();
    if (status === 'completed' && !error && (hasText || ownsOutput === true))
      return bound(turnId, { busy: false, statusKnown: true, exactCompletion: true, completed: true, assistantAfter: hasText, last: str(text), resultId: native.replyId });
    if (status === 'cancelled' || status === 'failed')
      return bound(turnId, { busy: false, statusKnown: true, cancelled: status === 'cancelled', exactFailure: status === 'failed',
        error, run: { id: turnId, status: status === 'cancelled' ? 'stopped' : 'error' } });
    if (args.occupancy) return bound(turnId, { busy: false, dispatchIdle: true });
    fail('native_task_terminal_unverifiable');
  }
}

// Older ledgers have a send fence but no native message ID. Only an
// explicit read can recover these, using the original dispatch interval.
export function devinRecoveryWindow(task) {
  const boundary = task?.dispatch_boundary;
  if (task?.state !== 'UNKNOWN' || task.mode !== 'existing_session' || task.native_creation || task.submitted
      || task.native_message_id || task.native_queued || task.cancel_operation_id
      || !task.task_id || task.native_request_id !== task.task_id || !task.thread_id || !task.window_id
      || boundary?.phase !== 'submitting' || boundary.method !== 'send' || boundary.message_id
      || boundary.request_id !== task.task_id || boundary.thread_id !== task.thread_id
      || !Number.isSafeInteger(boundary.at) || !Number.isSafeInteger(task.updated) || task.updated < boundary.at) return null;
  return { dispatchedAt: boundary.at, deadline: Math.min(task.updated, boundary.at + timing('devin_history_match')) };
}

function readDevinHistoricalReply(thread, { prompt, dispatchedAt, deadline, receipt, expectedTurn }) {
  const data = devinSessionData(thread), session = devinSessionRecord(thread), legacy = devinLegacy();
  const messages = devinConfirmedTranscript(thread, data, session);
  if (session?.providerId !== 'devin-cli' || !messages || data.optimisticMessages?.length
      || legacy && !devinLegacyBinding(legacy, thread, session.providerId)) return null;

  const candidates = [];
  for (const [index, row] of messages.entries()) {
    if (row.kind !== 'user_message') continue;
    const human = devinMessageItems([row], 'acp', index)[0];
    if (human && (receipt ? human.i === receipt : human.sentAt >= dispatchedAt && human.sentAt <= deadline)
        && devinNativePromptMatches(human.t, prompt))
      candidates.push({ index, row, human });
  }
  if (candidates.length !== 1) return null;

  const [{ index, row, human }] = candidates;
  const turnIds = new Set(row.content.map(block => block._meta?.['cognition.ai/clientMessageId']).filter(Boolean));
  if (!turnIds.size) for (const block of row.content) if (block.messageId != null) turnIds.add(block.messageId);
  const [turnId] = turnIds;
  if (turnIds.size !== 1 || !(typeof turnId === 'string' && turnId || Number.isSafeInteger(turnId))
      || receipt && expectedTurn !== turnId) return null;
  const sameTurn = Object.values(devinAgentRequests(thread)).filter(request => request.method === 'session/prompt'
    && (request.turnId === turnId || request.id === turnId || request.params?._meta?.['cognition.ai/clientMessageId'] === turnId));
  if (sameTurn.some(request => ['started', 'failed'].includes(request.status) || request.result?.stopReason === 'cancelled')) return null;
  if (data.turnStats?.[turnId]?.cause !== 'complete' && !sameTurn.some(request => request.status === 'completed')) return null;

  const next = messages.findIndex((message, n) => n > index && message.kind === 'user_message');
  if (receipt) {
    // A mid-turn addition can put a second user row in the same turn. Only
    // a successor with an independently identified turn closes this span.
    if (next < 0) return null;
    const successor = new Set(messages[next].content.flatMap(block =>
      block._meta?.['cognition.ai/clientMessageId'] ?? block.messageId ?? []));
    if (successor.size !== 1 || successor.has(turnId)) return null;
  }
  if (next < 0 && (session.status !== 'idle' || data.promptInFlight || data.pendingPrompts > 0
      || data.optimisticMessages?.length || data.lastPromptStopReason === 'cancelled'
      || Object.keys(devinClientRequests(thread)).length)) return null;
  const replies = messages.slice(index + 1, next < 0 ? undefined : next).flatMap((message, offset) => {
    if (message.kind !== 'agent_message' || message.content?.some(block => block._meta?.['cognition.ai/isOptimistic'])) return [];
    const text = devinMessageText(message.content);
    return text.trim() ? [{ id: 'acp' + (index + 1 + offset), text: text.slice(0, 16000) }] : [];
  });
  if (receipt ? !replies.length : replies.length !== 1) return null;
  const reply = replies.at(-1);
  return { thread, providerId: session.providerId, messageId: human.i, messageAt: human.sentAt, userText: human.t,
    turnId, replyId: reply.id, reply: reply.text };
}

async function checkedDevinTaskRead(source, row, project, read) {
  const { cdp } = source;
  const check = async () => {
    const context = await readNativeContext(cdp, row.app, row.threadId);
    assertNativeProject(context, project, row.threadId);
    if (context.app !== row.app || context.provider !== 'devin-cli'
        || context.roots?.length !== 1 || !samePath(context.roots[0].root, project)) fail('native_task_scope_unverifiable');
  };
  await check();
  const observed = await read(cdp);
  await check();
  return observed;
}

export async function recoverDevinSubmission(source, row, task) {
  const window = devinRecoveryWindow(task);
  if (!window) return null;
  const native = await checkedDevinTaskRead(source, row, row.workspace, cdp => readDesktopPage(cdp, row,
    `(${readDevinHistoricalReply.toString()})(${JSON.stringify(row.threadId)}, ${JSON.stringify({ ...window, prompt: task.prompt })})`));
  if (native?.thread !== row.threadId || native.providerId !== 'devin-cli'
      || !isDevinAcpReceipt(native.messageId) || !isDevinAcpReceipt(native.replyId)
      || Number(native.replyId.slice(3)) <= Number(native.messageId.slice(3))
      || !Number.isSafeInteger(native.messageAt) || native.messageAt < window.dispatchedAt || native.messageAt > window.deadline
      || !matchesDevinNativePrompt(native.userText, task.prompt) || !str(native.reply).trim()
      || !(typeof native.turnId === 'string' && native.turnId || Number.isSafeInteger(native.turnId))) return null;
  return { ...native, dispatchedAt: window.dispatchedAt };
}

export async function readDevinProgress(source, row, args) {
  const receipt = str(args.after_message_id);
  if (!receipt) fail('native_task_scope_unverifiable');
  return checkedDevinTaskRead(source, row, args.project_path || row.workspace, cdp => readDevinTaskProgress(cdp, row, args, receipt));
}

const queuedTextHash = (operationId, text) => crypto.createHash('sha256').update(operationId + '\0' + text).digest('hex');

export function devinQueueTextProof(operationId, prompt) {
  const expanded = prompt.replace(/\n/g, '\n\n\n');
  return [...new Set([prompt, expanded].flatMap(text => [text, text.replace(/`/g, '\\`')]))]
    .map(text => queuedTextHash(operationId, text));
}

export async function readDevinQueuedSubmission({ cdp }, row, queueId, { baseline, textProof, operationId }) {
  const checkScope = async () => {
    const context = await readNativeContext(cdp, 'devin', row.threadId);
    assertNativeProject(context, row.workspace, row.threadId);
    if (context.app !== 'devin' || context.roots?.length !== 1 || !samePath(context.roots[0].root, row.workspace))
      fail('native_task_scope_unverifiable');
    return context.provider;
  };
  const provider = await checkScope();
  const boundary = baseline ? ', ' + JSON.stringify(baseline) : '';
  const value = await readDesktopPage(cdp, row, `devinQueueDelivery(${JSON.stringify(row.threadId)}, ${JSON.stringify(queueId)}, true${boundary})`);
  if (await checkScope() !== provider || value?.thread !== row.threadId || value.queueId !== queueId || value.queued !== false
      || !isDevinAcpReceipt(value.messageId) || typeof value.prompt !== 'string'
      || !textProof.includes(queuedTextHash(operationId, value.prompt))) return null;
  return value;
}

export async function prepareDevinAcpCancel(source, row, receipt, options = {}) {
  const prompt = options.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) fail('native_cancel_prompt_missing');
  const checkProject = context => {
    assertNativeProject(context, row.workspace, row.threadId);
    if (context.provider !== 'devin-cli' || context.roots?.length !== 1
        || !samePath(context.roots[0].root, row.workspace)) fail('native_cancel_project_or_provider_mismatch');
  };
  checkProject(await readNativeContext(source.cdp, 'devin', row.threadId));
  const state = await call(source.cdp, `nativeSessionInfo('devin', ${JSON.stringify(row.threadId)}, 'cancelState')`, contextFor(row));
  checkProject(await readNativeContext(source.cdp, 'devin', row.threadId));
  if (!state?.active || state.thread !== row.threadId || state.providerId !== 'devin-cli'
      || !['string', 'number'].includes(typeof state.turnId) || !str(state.turnId) || str(state.turnId).length > 300
      || state.human?.i !== receipt || !matchesDevinNativePrompt(state.human.t, prompt)
      || !state.request?.key || !['string', 'number'].includes(typeof state.request.id)
      || !str(state.request.id) || typeof state.turnId === 'number' && !Number.isSafeInteger(state.turnId)
      || typeof state.request.id === 'number' && !Number.isSafeInteger(state.request.id))
    fail('cannot_prove_active_native_acp_turn_for_cancel');
  // Accept the two known LF representations above, then freeze the actual
  // native snapshot byte-exactly for all subsequent revalidation.
  const binding = JSON.stringify(state);
  if (binding.length > 64000 || options.turnId != null && options.turnId !== state.turnId
      || options.binding !== undefined && options.binding !== binding) fail('native_cancel_turn_changed');
  return { binding, turn: { id: receipt, threadId: row.threadId, turnId: state.turnId,
    generationId: state.request.key, current: true, ended: false }, stop: async () => {
    await options.beforeStop?.();
    return call(source.cdp, `nativeSessionAction('devin', ${JSON.stringify(row.threadId)}, 'stop', ${JSON.stringify({
      messageId: receipt, prompt, turnId: state.turnId, providerId: state.providerId, project: row.workspace, cancelKey: binding,
    })})`, contextFor(row));
  } };
}

export function readDevinActionProfile(source, row) {
  return call(source.cdp, `nativeSessionInfo('devin', ${JSON.stringify(row.threadId)}, 'devinActions')`, contextFor(row));
}

export const devinActionProfileKey = (windowId, threadId) => JSON.stringify([windowId, threadId]);

export async function readDevinActionProfiles(selections, sourceFor) {
  const groups = Map.groupBy(selections, item => item.verdict.target);
  const reports = await Promise.allSettled([...groups].map(async ([target, items]) => {
    if (!target?.ws) return [];
    const source = sourceFor(items[0].row);
    if (source.cdp.wsUrl !== target.ws) return [];
    const ids = items.map(({ row }) => row.threadId);
    const rows = await source.cdp.evaluate(`(() => {
      const h = ${PAGE_SRC};
      return ${JSON.stringify(ids)}.map(id => [id, h.nativeSessionInfo('devin', id, 'devinActions')]);
    })()`, { timeout: timing('devin_cancel_transport') });
    if (!Array.isArray(rows)) return [];
    const profiles = new Map(rows);
    return items.map(({ row }) => [devinActionProfileKey(row.windowId, row.threadId), profiles.get(row.threadId)]);
  }));
  return new Map(reports.flatMap(result => result.status === 'fulfilled' && Array.isArray(result.value) ? result.value : []));
}

// Historic non-ACP receipts can only stop through a matching native turn.
export async function prepareDevinLegacyCancel(source, row, receipt, options = {}) {
  const { cdp } = source;
  const checkProject = async () => {
    const context = await readNativeContext(cdp, 'devin', row.threadId);
    assertNativeProject(context, row.workspace, row.threadId);
    if (context.app !== 'devin' || context.roots?.length !== 1 || !samePath(context.roots[0].root, row.workspace))
      fail('native_cancel_project_or_provider_mismatch');
    return context.provider;
  };
  const provider = await checkProject();
  const turn = await readDesktopPage(cdp, row, `(async () => {
    const turn = await desktopTurnReceipt(${JSON.stringify(receipt)});
    return turn && { id: turn.id, threadId: turn.threadId, turnId: turn.turnId, generationId: turn.generationId,
      accepted: turn.accepted, current: turn.current, ended: turn.ended, user: turn.user };
  })()`);
  if (!provider || provider !== await checkProject() || !turn?.accepted || !turn.current || turn.ended
      || turn.threadId !== row.threadId || !turn.turnId || !turn.id || !turn.generationId
      || ![turn.id, row.threadId + ':user-message:' + turn.id].includes(receipt)
      || !matchesDevinNativePrompt(turn.user, options.prompt)) fail('cannot_prove_active_native_turn_for_cancel');
  const payload = { messageId: turn.id, turnId: turn.turnId, generationId: turn.generationId, expectedPrompt: turn.user };
  const binding = JSON.stringify({ ...payload, provider });
  if (options.turnId != null && options.turnId !== turn.turnId
      || options.binding !== undefined && options.binding !== binding) fail('native_cancel_turn_changed');
  return { binding, turn, stop: async () => {
    await options.beforeStop?.();
    return call(cdp, `nativeSessionAction('devin', ${JSON.stringify(row.threadId)}, 'stop', ${JSON.stringify(payload)})`, contextFor(row));
  } };
}
