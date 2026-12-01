// MCP task operations reuse the application's native, thread-addressed adapters.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { cdpRead } from '../../cdp.mjs';
import { helpersCall, PAGE_SRC } from '../../page/build.mjs';
import { ConversationRef, SessionBinding } from '../../session/binding.mjs';
import { nativeWindow, nativeWindowAt } from '../../native-windows.mjs';
import { matchesDevinNativePrompt } from './devin-receipt.mjs';
import { codexInputKey } from '../../../lib/codex-input.mjs';
import { editorRoots } from '../../../lib/files.mjs';
import { IS_WIN, devinEditorApp } from '../../../lib/platform.mjs';
import { codexApprovalSignal, codexQuestionSignal } from '../../agent/task-events.mjs';
import { sameWindowsRealProject } from '../../../lib/platform/windows.mjs';
import { isAbortedOpenCodeRequest } from '../../opencode/requests.mjs';
import { readOpenCodeTaskCancellation } from '../../opencode/task-cancellation.mjs';
import { openCodeQuestionRejection, openCodePermissionRejection } from './questions.mjs';

const str = value => value == null ? '' : String(value);
const fail = code => { throw Object.assign(new Error(code), { code, outcomeUnknown: false }); };
const contextFor = row => ({ app: row.app, host: '', threadId: row.threadId });
const call = (cdp, expression, context) => {
  if (context?.app !== 'codex') return cdp.evaluate(helpersCall(expression, context), { timeout: 10000 });
  const attached = nativeWindow(cdp), source = nativeWindowAt(cdp.wsUrl);
  if (!source || attached && attached !== source || !attached && source.cdp !== cdp
      || source.cdp.wsUrl !== cdp.wsUrl || (source.app || source.win?.app) !== 'codex')
    fail('codex_exact_native_window_unavailable');
  return source.composerCall(expression, context);
};
const samePath = (a, b) => {
  if (IS_WIN) return sameWindowsRealProject(a, b);
  if (!a || !b) return false;
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
};
const REQUEST_ID = /^[A-Za-z0-9_.:-]{4,160}$/;
const CODEX_OUTPUT_ITEM_TYPES = new Set(['imageGeneration', 'fileChange', 'commandExecution', 'mcpToolCall', 'dynamicToolCall']);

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

function nativeQuestionAnswers(answers, questions) {
  if (!Array.isArray(answers) || answers.length !== questions.length) fail('invalid_question_answers');
  return answers.map((entry, i) => {
    const values = typeof entry === 'string' ? [entry] : entry, question = questions[i];
    if (!Array.isArray(values) || !values.length || values.length > 20
        || !question.allowMultiple && values.length !== 1
        || values.some(value => typeof value !== 'string' || !value.trim() || value.length > 4000 || value.includes('\0')
          || !value.isWellFormed()) || new Set(values).size !== values.length) fail('invalid_question_answers');
    let free = 0;
    for (const value of values) {
      const matches = question.options.filter(option => option === value).length;
      if (matches > 1) fail('native_question_option_ambiguous');
      if (!matches && (!question.allowCustom || ++free > 1)) fail('native_question_option_not_exact');
    }
    return values;
  });
}

export async function readDevinNativePermission(cdp, row, receipt, prompt) {
  const context = await readNativeContext(cdp, 'devin', row.threadId);
  assertNativeProject(context, row.workspace, row.threadId);
  if (context.roots?.length !== 1 || !samePath(context.roots[0].root, row.workspace)) fail('native_window_project_ambiguous');
  const fusion = await readDevinFusion(cdp, row);
  const after = await readNativeContext(cdp, 'devin', row.threadId);
  assertNativeProject(after, row.workspace, row.threadId);
  if (after.roots?.length !== 1 || !samePath(after.roots[0].root, row.workspace)) fail('native_window_project_ambiguous');
  return devinPermissionFromFusion(row, receipt, prompt, fusion);
}

function readDevinFusion(cdp, row) {
  return call(cdp, `nativeSessionInfo('devin', ${JSON.stringify(row.threadId)}, 'fusionState')`, contextFor(row));
}

function devinPermissionFromFusion(row, receipt, prompt, fusion) {
  const state = fusion?.permissions;
  const question = fusion?.questions?.requests?.filter(request => !request.id.startsWith('devin-permission:'));
  if (question?.length) {
    if (question.length !== 1 || state?.thread !== row.threadId || !/^acp\d+$/.test(receipt) || !state?.human || state.human.i !== receipt || !matchesDevinNativePrompt(state.human.t, prompt)
        || state.turnId == null || !str(state.turnId) || !Array.isArray(question[0].fields) || !question[0].fields.length)
      fail('native_request_turn_mismatch');
    const [request] = question, questionKey = JSON.stringify(request);
    return { turnId: state.turnId, pending: { kind: 'question', id: 'devinq-' + crypto.createHash('sha256').update(request.id).digest('hex'),
      questions: request.fields.map(field => ({ question: str(field.label), options: (field.options || []).filter(option => option.value !== '').map(option => str(option.label)),
        allowMultiple: field.multiple === true, allowCustom: !field.options?.length })),
      native: { rawId: request.id, turnId: state.turnId, messageId: receipt }, questionKey } };
  }
  if (!state || state.thread !== row.threadId || !/^acp\d+$/.test(receipt)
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
    permission: str(tool.kind ?? tool._meta?.['cognition.ai/permissionRule']), scope,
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
  const deadline = performance.now() + 3000;
  const delays = [25, 40, 60, 100, 150];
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
  })()`, { timeout: 10000 });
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

export function codexBackendSubmission(row, requestId, receipt, turnId, prompt) {
  const prefix = `${row.threadId}:user-message:`;
  const messageId = receipt?.startsWith(prefix) ? receipt.slice(prefix.length) : '';
  if (!REQUEST_ID.test(requestId || '') || !REQUEST_ID.test(messageId) || !REQUEST_ID.test(turnId || '')
      || typeof prompt !== 'string' || !prompt.trim()) return null;
  return { version: 1, transport: 'codex:app-server', project: row.workspace, requestId, receipt,
    threadId: row.threadId, turnId, messageId, prompt_sha256: crypto.createHash('sha256').update(prompt).digest('hex') };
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

export async function cancelExactCodexBackendTurn(backend, row, receipt, { prompt, submission, binding, beforeStop } = {}) {
  const read = async () => {
    await backend.refresh(row.threadId, { reconcile: true });
    let thread = backend.threads.get(row.threadId);
    let state = codexBackendTaskState(backend, row, receipt, prompt, thread, submission);
    if (state?.latest && state.turn.status === 'inProgress' && !backend.hasWriter(row.threadId)) {
      thread = await backend.load(row.threadId, { deferGoalContinuation: true });
      state = codexBackendTaskState(backend, row, receipt, prompt, thread, submission);
    }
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
    if (!state?.latest || state.turn.status !== 'inProgress' || !backend.hasWriter(row.threadId)
        || backend.releasing.has(row.threadId)) fail('cannot_prove_active_native_turn_for_cancel');
    return state;
  };
  const initial = await read();
  const key = JSON.stringify({ threadId: row.threadId, turnId: initial.turn.id, receipt });
  if (binding !== undefined && binding !== key) fail('native_cancel_turn_changed');
  return { binding: key, turn: { turnId: initial.turn.id }, stop: async () => {
    await beforeStop?.();
    const current = await read();
    if (current.turn.id !== initial.turn.id) fail('native_cancel_turn_changed');
    // The exact same executor as the phone, with the frozen native turn guard.
    await backend.cancelTurn(row.threadId, initial.turn.id);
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

export function readCodexBackendProgress(backend, row, args, thread) {
  const receipt = args.after_message_id;
  const expected = args.expected_native_submission;
  if (expected && expected.requestId !== args.expected_native_request_id) return {};
  const state = codexBackendTaskState(backend, row, receipt, args.expected_prompt, thread, expected);
  if (!state) return {};
  const { turn, current, latest, busy, requests } = state, approval = args.expected_command_approval;
  const reply = turn.items.findLast(item => item.type === 'agentMessage' && item.text?.trim());
  const hasTurnRequest = requests.some(request => request.params.turnId === turn.id);
  const exactCompletion = turn.status === 'completed' && (!!reply || !hasTurnRequest && turn.items.some(item =>
    item.status === 'completed' && CODEX_OUTPUT_ITEM_TYPES.has(item.type) || item.type === 'imageView' && !!item.path));
  const exactFailure = turn.status === 'failed';
  const exactActive = latest && turn.status === 'inProgress';
  const exactCancellation = codexBackendInterrupted(turn);
  const unconfirmedInterruption = turn.status === 'interrupted' && !exactCancellation;
  const terminal = exactCompletion || exactFailure || exactCancellation;
  const nativeSubmission = expected || codexBackendSubmission(row, args.expected_native_request_id, receipt, turn.id, args.expected_prompt);
  const command = approval?.turnId === turn.id && !requests.some(request => request.id === approval.requestId
    && request.params.turnId === turn.id) && turn.items.find(item => item.type === 'commandExecution' && item.id === approval.itemId);
  const commandApproval = command && (command.status === 'declined'
      || ['completed', 'failed'].includes(command.status) && Number.isInteger(command.exitCode))
    ? { itemId: command.id, turnId: turn.id, outcome: command.status === 'declined' ? 'declined' : 'executed', status: command.status } : null;
  let waitingRequest, approvalBlocker;
  if (current && requests.length && !exactCompletion && !exactFailure) {
    const method = requests.length === 1 && requests[0].params.turnId === turn.id ? requests[0].method : undefined;
    const blockerReason = codexBackendRequestBlocker(backend, row, state);
    if (blockerReason) approvalBlocker = codexApprovalBlocker(row, turn.id, blockerReason, method);
    else {
      try { waitingRequest = codexBackendRequest(row, state); }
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
    lastUserMessageId: current || exactActive || terminal ? receipt : '', error: turn.error?.message || '', assistantAfter: !!reply, last: reply?.text || '',
    completed: exactCompletion,
    cancelled: exactCancellation,
    waitingRequest, approvalBlocker, commandApproval, approvalEvidence };
}

export async function readOpenCodeTaskProgress(openCode, row, args, readPreview, sameProject) {
  if (args.expected_opencode_cancel) {
    const signal = cdpRead.getStore() || AbortSignal.timeout(8000);
    return readOpenCodeTaskCancellation(openCode.client, row, args, signal, sameProject);
  }
  if (args.expected_opencode_creation) {
    const client = openCode.client, signal = cdpRead.getStore() || AbortSignal.timeout(8000);
    const query = { directory:row.workspace, signal }, sessionPath = '/session/' + encodeURIComponent(row.threadId);
    const [session, messages, statuses, permissions, questions] = await Promise.all([
      client.request(sessionPath, query), client.request(sessionPath + '/message', query),
      client.request('/session/status', query), client.request('/permission', query), client.request('/question', query),
    ]);
    const clear = session.id === row.threadId && await sameProject(session.directory, row.workspace)
      && Array.isArray(messages) && messages.length === 0 && statuses && !Array.isArray(statuses)
      && (!statuses[row.threadId] || statuses[row.threadId].type === 'idle')
      && [permissions, questions].every(requests => Array.isArray(requests)
        && !requests.some(request => request.sessionID === row.threadId));
    return { available:true, ...(clear ? { notSubmitted:true } : {}) };
  }
  const result = await readPreview();
  if (!result.available || !args.after_message_id) return result;
  try {
    const current = openCode.chat(row.threadId, { rows: [], tools: new Set(), children: false });
    result.busy = !!current.busy;
    result.waiting = str(current.waiting);
    const rows = openCode.messageRows(row.threadId) || [];
    const at = rows.findIndex(item => str(item.info?.id) === str(args.after_message_id));
    const user = rows[at], userParts = user?.parts instanceof Map ? [...user.parts.values()] : user?.parts || [];
    if (user?.info?.role !== 'user' || user.info.synthetic || user.info.sessionID !== row.threadId
        || args.expected_opencode_prompt && userParts.filter(part => part.type === 'text' && !part.synthetic)
          .map(part => part.text || '').join('\n') !== args.expected_prompt) return result;
    const replies = rows.slice(at + 1).filter(item => item.info?.role === 'assistant'
      && item.info.sessionID === row.threadId && item.info.parentID === user.info.id && !item.info.synthetic);
    result.assistantAfter = replies.length !== 0;
    result.statusKnown = !!openCode.connected;
    const session = openCode.sessions.get(row.threadId);
    if (session?.id === row.threadId && await sameProject(session.directory, row.workspace)) {
      const lastUser = rows.findLast(item => item.info?.role === 'user' && !item.info.synthetic
        && item.info.sessionID === row.threadId);
      result.lastUserMessageId = str(lastUser?.info?.id);
      result.currentTurn = at >= 0 && lastUser?.info?.id === args.after_message_id;
      const tail = result.currentTurn ? replies : [];
      const reply = replies.at(-1);
      result.exactCompletion = !reply?.info?.error && ['stop', 'end-turn', 'completed'].includes(reply?.info?.finish);
      result.exactFailure = !!reply?.info?.error && Number.isFinite(reply.info.time?.completed);
      result.exactActive = openCode.connected && result.currentTurn && result.busy;
      if (result.exactCompletion || result.exactFailure) result.lastUserMessageId = user.info.id;
      const parts = reply?.parts instanceof Map ? [...reply.parts.values()] : reply?.parts || [];
      result.last = parts.filter(part => part.type === 'text').map(part => part.text || '').join('\n').slice(0, 16000);
      result.completed = ['stop', 'end-turn', 'completed'].includes(reply?.info?.finish) && !reply?.info?.error;
      result.cancelled = reply?.info?.sessionID === row.threadId && reply.info.parentID === args.after_message_id
        && reply.info.error?.name === 'MessageAbortedError' && reply.info.error?.data?.message === 'Aborted'
        && Number.isFinite(reply.info.time?.completed) && reply.info.time.completed > 0;
      result.exactCancellation = result.cancelled;
      if (!result.currentTurn && (result.exactCompletion || result.exactFailure)) {
        result.busy = false;
        result.waiting = '';
        result.statusKnown = openCode.connected;
        return { ...result, completed:result.exactCompletion,
          ...(result.exactFailure ? { error:reply.info.error.data?.message || reply.info.error.name,
            run:{ id:user.info.id, status:'error' } } : {}) };
      }
      if (reply?.info?.error) {
        result.error = str(reply.info.error.data?.message || reply.info.error.name || 'native_turn_failed');
        result.run = { id: args.after_message_id, status: 'error' };
      }
      const requests = [
        ...[...openCode.questions.values()].map(request => ({ kind: 'question', request })),
        ...[...openCode.permissions.values()].map(request => ({ kind: 'permission', request })),
      ].filter(item => str(item.request?.sessionID) === str(row.threadId)
        && !isAbortedOpenCodeRequest(item.request, rows, row.threadId));
      const status = openCode.statuses.get(row.threadId);
      const rejectionState = { messages: rows, sessionID: row.threadId, receipt: args.after_message_id,
        idle: openCode.connected && !result.busy && !result.waiting && requests.length === 0 && (!status || status.type === 'idle') };
      result.questionRejection = openCodeQuestionRejection(rejectionState);
      result.permissionRejection = openCodePermissionRejection(rejectionState);
      if (result.questionRejection) result.reason = 'native_question_rejected_without_terminal_reply';
      if (result.permissionRejection) result.reason = 'native_permission_rejected_without_terminal_reply';
      if (requests.length === 1) {
        const { kind, request } = requests[0];
        const { messageID, callID } = request.tool || {};
        const assistant = messageID && callID && tail.find(message => message.info.id === messageID);
        const parts = assistant?.parts instanceof Map ? [...assistant.parts.values()] : assistant?.parts || [];
        const calls = parts.filter(part => part.type === 'tool' && part.callID === callID);
        if (openCode.connected && calls.length === 1 && calls[0].messageID === messageID
            && calls[0].sessionID === row.threadId && ['pending', 'running'].includes(calls[0].state?.status))
          result.approvalEvidence = { id: request.id, kind, messageId: user.info.id };
        result.waitingRequest = {
          kind,
          id: str(request.id),
          ...(kind === 'question'
            ? { questions: Array.isArray(request.questions) ? request.questions : [] }
            : { permission: str(request.permission),
                patterns: Array.isArray(request.patterns) ? request.patterns : [] }),
        };
      }
    }
  } catch { result.assistantAfter = false; }
  return result;
}

export async function readCodexBackendTaskProgress(backend, row, args) {
  const cached = args.after_message_id ? readCodexBackendProgress(backend, row, args) : {};
  if (cached.waiting || cached.exactCompletion || cached.exactFailure || !args.terminal_only && cached.exactActive)
    return { available:true, ...cached };
  const generation = backend.client.generation;
  const signal = cdpRead.getStore() || AbortSignal.timeout(8000);
  let thread = await backend.readNativeThread(row.threadId, signal);
  const current = () => backend.client.generation === generation && backend.client.ready;
  signal.throwIfAborted();
  if (!current()) return {};
  let observed = args.after_message_id ? readCodexBackendProgress(backend, row, args, thread) : {};
  const needsWriter = !backend.hasWriter(row.threadId);
  let queue;
  if (!observed.nativeTurnId && (args.reconcile_codex_send || args.native_queued && needsWriter)) {
    const preflight = args.expected_codex_submit?.phase === 'preflight';
    queue = await readCodexBackendSubmitQueue(backend, row,
      preflight ? { ...args, after_message_id:'' } : args, thread, generation, signal);
  }
  if (needsWriter && (observed.exactActive || queue?.reconciledQueueId)) {
    // Subscribe to the original native writer after a relay restart. Native
    // goals must not continue merely because a task is being observed.
    thread = await backend.load(row.threadId, { deferGoalContinuation: true });
    signal.throwIfAborted();
    if (!current()) return {};
    observed = readCodexBackendProgress(backend, row, args, thread);
  }
  if (!observed.nativeTurnId && queue) return current() ? { available:true, ...queue } : {};
  const terminal = observed.exactCompletion || observed.exactFailure || observed.exactCancellation;
  const dispatchOccupancy = observed.exactCancellation && observed.nativeTurnId !== args.expected_cancel_turn_id
    ? await readCodexBackendOccupancy(backend, row, thread, generation, signal).catch(() => undefined)
    : undefined;
  signal.throwIfAborted();
  if (!current()) return {};
  return { available:true, ...observed, dispatchOccupancy,
    busy:!terminal && !!(row.busy || observed.busy || cached.exactActive) };
}

export async function readCodexBackendOccupancy(backend, row, thread, generation, signal) {
  if (thread?.id !== row.threadId || thread.disconnected || !samePath(thread.cwd, row.workspace)
      || !Array.isArray(thread.turns) || !backend.client.ready || backend.client.generation !== generation) return;
  const live = backend.threads.get(row.threadId), revision = live?.revision;
  const queue = await backend.readNativeQueue(row.threadId, signal);
  signal?.throwIfAborted();
  if (!backend.client.ready || backend.client.generation !== generation || backend.threads.get(row.threadId) !== live
      || live?.revision !== revision) return;
  const requests = [...backend.requests.values()].some(request => request.params?.threadId === row.threadId);
  const active = history => history?.some(turn => turn.status === 'inProgress');
  if (requests || queue.length || active(thread.turns) || active(live?.turns)
      || [thread,live].some(record => record?.status?.type === 'active')) return 'occupied';
  const terminal = turns => turns.every(turn => ['completed','failed'].includes(turn.status) || codexBackendInterrupted(turn));
  if (['idle','notLoaded'].includes(thread.status?.type) && terminal(thread.turns) && (!live || terminal(live.turns)))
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
      || entry.input[0].type !== 'text' || entry.input[0].text !== args.expected_prompt) return {};
  return { reconciledQueueId: entry.id };
}

export function prepareCodexBackendInteraction(backend, row, receipt, pending, { decision, answers, prompt, beforeAction, approvalTaskId }) {
  const read = () => {
    const state = codexBackendTaskState(backend, row, receipt, prompt);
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
    await backend.answer(threadId, (question ? 'async:' : 'approval:') + JSON.stringify([threadId, turnId, requestId]), index, fields, turnId, approvalTaskId);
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
    return call(source.cdp, `nativeSessionAction('codex', ${JSON.stringify(row.threadId)}, ${JSON.stringify(fresh.kind)}, ${JSON.stringify({
      ...fresh.native, requestKey: fresh.questionKey || fresh.permissionKey, project: row.workspace,
      nativeInputKey: codexInputKey(submission.input), receipt, decision, answers: response,
    })})`, contextFor(row));
  };
}

// These task reads share the existing page closure so they can use the native
// transcript projections without adding another page export.
const desktopPage = PAGE_SRC.slice(0, PAGE_SRC.lastIndexOf('\n  return {'));
const readDesktopPage = (cdp, row, expression) => cdp.evaluate(
  `${desktopPage}
  return ${expression};
})(${JSON.stringify(contextFor(row))})`, { timeout: 10000 });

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

function readDevinObservation(thread, receipt) {
  const native = nativeSessionInfo('devin', thread, 'taskObservation', receipt);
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

function readCursorRequestSnapshot(cdp, row, receipt, generationId, progress = false) {
  const thread = JSON.stringify(row.threadId);
  const message = JSON.stringify(receipt);
  return readDesktopPage(cdp, row, `(async () => {
    const turn = await codexFusionTurn(${message}, '', [], ${JSON.stringify(generationId)});
    const fusion = await nativeSessionInfo('cursor', ${thread}, 'fusionState');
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

export function assertNativeProject(context, project, threadId) {
  // The realpath comparator deliberately rejects empty paths. Only an explicit
  // Cursor empty-workspace context can match an empty requested project.
  const projectless = context?.app === 'cursor' && project === '' && context.cwd === ''
    && context.projectless === true && Array.isArray(context.roots) && context.roots.length === 0;
  if (!context || context.host || str(context.threadId) !== str(threadId)
      || (!projectless && !samePath(context.cwd, project)) || context.roots?.some(root => root.host))
    fail('native_project_context_mismatch');
}

export async function readNativeContext(cdp, app, threadId) {
  const expression = `nativeSessionInfo(${JSON.stringify(app)}, ${JSON.stringify(threadId)}, 'context')`;
  if (!IS_WIN || app !== 'devin') return call(cdp, expression);

  // Cdp.evaluate can join a helper installation started with a longer deadline.
  const deadline = AbortSignal.timeout(4000), parent = cdpRead.getStore();
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  let context;
  try {
    context = await cdpRead.run(signal, () => cdp.evaluate(helpersCall(expression), { timeout: 3900 }));
  } catch (error) {
    const firstLine = typeof error?.message === 'string' ? error.message.split(/\r?\n/, 1)[0] : '';
    if ((deadline.aborted && error === deadline.reason)
        || (error?.code === 'CDP_TRANSPORT' && firstLine === 'CDP 调用超时: Runtime.evaluate')
        || firstLine === 'Error: native_devin_context_catalog_timeout')
      throw Object.assign(new Error('native_cdp_timeout', { cause: error }), { code: 'native_cdp_timeout', outcomeUnknown: false });
    if (firstLine === 'Error: Devin 原生目录尚未提供这个会话的项目路径') fail('native_project_context_unavailable');
    throw error;
  }
  if (context?.app === 'devin' && context.threadId === threadId && !context.host
      && (typeof context.cwd !== 'string' || !context.cwd.trim())) fail('native_project_context_unavailable');
  return context;
}

export function nativeSettingWriter(app, kind) {
  if (app === 'devin' && kind === 'model') return setDevinAcpModel;
}

async function setDevinAcpModel(view, row, transport, value, recheck) {
  const binding = ConversationRef.capture(view), { cdp } = binding;
  const checkWindow = () => {
    if (!binding.isCurrent(view) || !transport || cdp?.wsUrl !== transport || binding.windowId !== row.windowId
        || binding.threadId !== row.threadId) fail('native_window_context_changed');
  };
  checkWindow();
  const thread = JSON.stringify(row.threadId), context = contextFor(row);
  const before = await call(cdp, `nativeSessionInfo('devin', ${thread}, 'settingsMenu', 'model')`, context);
  assertNativeProject(before?.context, row.workspace, row.threadId);
  if (before.context.app !== row.app) fail('native_window_context_changed');
  if (!before.context.provider) fail('native_settings_receipt_unconfirmed');
  if (before.context.provider !== 'devin-cli') return null;
  if (!before.snapshot || !Array.isArray(before.menu?.items)) fail('native_settings_receipt_unconfirmed');
  const ids = before.menu.items.filter(item => item.id === value);
  const choices = ids.length ? ids : before.menu.items.filter(item => item.label === value);
  if (choices.length !== 1 || !choices[0].id || choices[0].disabled) fail('native_setting_not_available');
  const selected = choices[0].id;
  await recheck();
  checkWindow();
  const request = { cwd: before.context.cwd, snapshot: before.snapshot, value: selected };
  const after = await call(cdp, `nativeSessionAction('devin', ${thread}, 'modelSetting', ${JSON.stringify(request)})`, context);
  if (after?.reason) fail(after.reason);
  try {
    await recheck();
    checkWindow();
    if (!after) fail('native_settings_receipt_unconfirmed');
    assertNativeProject(after?.context, row.workspace, row.threadId);
    const checked = after?.menu?.items?.filter(item => item.checked);
    if (after.context.app !== row.app || after.context.provider !== before.context.provider
        || after.snapshot?.configId !== before.snapshot.configId || after.snapshot?.currentValue !== selected
        || checked?.length !== 1 || checked[0].id !== selected
        || after.menu.items.filter(item => item.id === selected).length !== 1) fail('native_settings_receipt_unconfirmed');
    return { kind: 'model', model: after.menu.model, fast: after.menu.fast,
      items: after.menu.items.map(item => ({ ...item, value: String(item.id ?? item.label) })),
      selection: binding.key, state: 'CONFIRMED', applies_to: 'next_submission' };
  } catch (error) {
    throw Object.assign(error, { outcomeUnknown: before.snapshot.currentValue !== selected });
  }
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
  })()`, { timeout: 10000 });
}

async function readDesktopTaskProgress(cdp, row, args, receipt) {
  const matchesTurn = id => (typeof id === 'string' && !!id || Number.isSafeInteger(id))
    && (args.expected_turn_id === undefined || args.expected_turn_id === id)
    && (args.expected_cancel_turn_id === undefined || args.expected_cancel_turn_id === id);
  const bound = (turnId, extra) => ({ available: true, currentTurn: true,
    lastUserMessageId: receipt, nativeTurnId: turnId, ...extra });
  if (row.app === 'devin') {
    const native = await readDesktopPage(cdp, row,
      `(${readDevinObservation.toString()})(${JSON.stringify(row.threadId)}, ${JSON.stringify(receipt)})`);
    if (native?.thread !== row.threadId || native.providerId !== 'devin-cli' || !/^acp\d+$/.test(receipt)
        || native.human?.i !== receipt || !matchesDevinNativePrompt(native.human.t, args.expected_prompt)
        || !matchesTurn(native.turnId) || !Array.isArray(native.pending)) fail('devin_native_turn_unverifiable');
    if (native.pending.length) {
      if (native.pending.length !== 1) fail('native_request_ambiguous');
      const permission = devinPermissionFromFusion(row, receipt, args.expected_prompt, await readDevinFusion(cdp, row));
      if (permission.turnId !== native.turnId || !permission.pending) fail('native_request_turn_mismatch');
      return bound(native.turnId, { busy: true, waiting: permission.pending.id, waitingRequest: permission.pending });
    }
    if (native.active === true) return bound(native.turnId, { busy: true, exactActive: true });
    if (native.active !== false || native.request !== null || !native.terminal) fail('devin_native_terminal_unverifiable');
    return desktopTerminal(native.turnId, native.terminal.status, native.terminal.error, native.reply, native.ownsOutput);
  }

  const prefix = row.threadId + ':user-message:';
  const messageId = receipt.startsWith(prefix) ? receipt.slice(prefix.length) : receipt;
  const expectedGeneration = args.expected_native_generation_id;
  const snapshot = await readCursorRequestSnapshot(cdp, row, messageId, expectedGeneration, true);
  const { turn, ownsOutput } = snapshot || {};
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
  return { ...desktopTerminal(turn.turnId, turn.interrupted ? 'cancelled' : turn.failed ? 'failed'
    : turn.completed || ownsOutput ? 'completed' : '', turn.error, turn.text, ownsOutput), nativeGenerationId };

  function desktopTerminal(turnId, status, error, text, ownsOutput) {
    const hasText = !!str(text).trim();
    if (status === 'completed' && !error && (hasText || ownsOutput === true))
      return bound(turnId, { busy: false, statusKnown: true, exactCompletion: true, completed: true, assistantAfter: hasText, last: str(text) });
    if (status === 'cancelled' || status === 'failed')
      return bound(turnId, { busy: false, statusKnown: true, cancelled: status === 'cancelled', exactFailure: status === 'failed',
        error, run: { id: turnId, status: status === 'cancelled' ? 'stopped' : 'error' } });
    fail('native_task_terminal_unverifiable');
  }
}

export async function readNativeConversationProgress(source, row, args) {
  if (!source?.cdp) return { available: false, reason: 'native_cdp_unavailable' };
  const context = await readNativeContext(source.cdp, row.app, row.threadId);
  const project = args.project_path || row.workspace;
  assertNativeProject(context, project, row.threadId);
  const receipt = str(args.after_message_id);
  if (row.app === 'cursor' || row.app === 'devin') {
    if (!receipt || context.app !== row.app || context.roots?.length !== 1 || !samePath(context.roots[0].root, project)
        || row.app === 'devin' && context.provider !== 'devin-cli') fail('native_task_scope_unverifiable');
    const observed = await readDesktopTaskProgress(source.cdp, row, args, receipt);
    const current = await readNativeContext(source.cdp, row.app, row.threadId);
    assertNativeProject(current, project, row.threadId);
    if (current.app !== context.app || current.provider !== context.provider || current.roots?.length !== 1
        || !samePath(current.roots[0].root, project)) fail('native_task_scope_unverifiable');
    return observed;
  }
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
    if (turn?.interrupted && turn.threadId === row.threadId && turn.turnId === args.expected_cancel_turn_id) {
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
    })()`, { timeout: 10000 });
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
  const currentTurn = matches && turn.current === true;
  const runMatches = !state.run?.id || [turn?.turnId, turn?.generationId].includes(state.run.id);
  if (row.app === 'codex' && args.reconcile_codex_send && matches && turn.interrupted && turn.ended) {
    codexSubmissionInput(row, receipt, args.expected_prompt, args.expected_native_submission, turn);
    return { available: true, busy: false, waiting: '', run: { id: turn.turnId, status: 'stopped' },
      statusKnown: true, cancelled: true, exactCancellation: true, currentTurn,
      lastUserMessageId: receipt, nativeTurnId: turn.turnId };
  }
  const exactCompletion = matches && turn.ended === true && turn.completed === true && !turn.error
    && !waitingRequest && !!str(turn.text).trim() && (!currentTurn || runMatches && !state.busy && !state.waiting
      && !['running', 'in_progress', 'busy', 'inProgress'].includes(state.run?.status));
  const run = exactCompletion ? { id: turn.turnId, status: 'completed' } : state.run;
  const text = currentTurn || exactCompletion ? str(turn.text).slice(0, 16000) : '';
  let approvalBlocker;
  if (row.app === 'codex' && currentTurn && state.waiting && !waitingRequest) {
    approvalBlocker = runMatches && requestBlocker?.turn_id === turn.turnId
      ? requestBlocker : codexApprovalBlocker(row, turn.turnId, runMatches ? undefined : 'native_request_turn_mismatch');
  }
  return { available: true, busy: exactCompletion ? false : !!state.busy, commandApproval,
    waiting: waitingRequest ? waitingRequest.id : exactCompletion ? '' : str(state.waiting), run, waitingRequest, approvalBlocker,
    last: text, lastUserMessageId: row.app === 'codex' && (currentTurn || exactCompletion) ? receipt : str(turn?.lastUserMessageId), currentTurn,
    ...(row.app === 'codex' && matches ? { nativeTurnId: turn.turnId, exactActive: currentTurn && runMatches && turn.active } : {}),
    assistantAfter: (currentTurn || exactCompletion) && !!text.trim(),
    statusKnown: (currentTurn && runMatches || exactCompletion) && turn.ended === true,
    completed: exactCompletion, exactCompletion,
    reason: matches && !currentTurn && !exactCompletion ? 'native_turn_changed' : !matches ? 'no_native_send_correlation'
      : approvalBlocker?.reason || '',
  };
}

const cursorDraftThread = id => id === 'empty-state-draft' || id.startsWith('draft-');

export async function inspectNativeWindow(cdp, app, allowCursorDraft = false) {
  const startup = await call(cdp, `agentStartupState(${JSON.stringify(app)}, true)`);
  if (!startup || startup.login) fail('native_window_not_ready');
  const state = await call(cdp, 'agentState()');
  const draft = await call(cdp, 'composerDraft()');
  if (!state || str(state.thread) !== str(startup.thread)) fail('native_window_context_changed');
  return { threadId: str(startup.thread), busy: !!state.busy, waiting: str(state.waiting), draft: !!draft,
    creationReady: app !== 'codex' || await call(cdp,
      `nativeSessionInfo('codex', ${JSON.stringify(str(startup.thread))}, 'creationReady')`) === true,
    context: startup.thread && !(allowCursorDraft && app === 'cursor' && cursorDraftThread(startup.thread))
      ? await readNativeContext(cdp, app, startup.thread) : null };
}

export async function readDesktopDispatchSettings(row, targets, sourceFor, fresh = false) {
  const peers = new Set(fresh ? [] : targets.filter(target => target.app === row.app && target.ws).map(target => target.pageId || target.id));
  peers.delete(row.windowId);
  const read = windowId => sourceFor({ app: row.app, windowId }).cdp.evaluate(helpersCall(
    `nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(row.threadId)}, 'dispatchSettings')`), { timeout: 4000 });
  const [selected, ...others] = await Promise.allSettled([row.windowId, ...peers].map(async id => read(id)));
  if (selected.status !== 'fulfilled' || !selected.value) return null;
  const views = [selected, ...others].filter(view => view.status === 'fulfilled' && view.value).map(view => view.value);
  const completedOwner = row.app === 'devin' && selected.value.completedOwner === true;
  return { ...selected.value, busy: views.some(view => view.busy), waiting: views.some(view => view.waiting),
    statusKnown: selected.value.statusKnown && others.every(view => view.status === 'fulfilled'
      || completedOwner && view.reason?.code === 'CDP_TRANSPORT') };
}

export async function inspectDesktopDispatchWindow(cdp, editorCdp, app) {
  const startup = await call(cdp, `agentStartupState(${JSON.stringify(app)}, true)`);
  if (!startup || startup.login) fail('native_window_not_ready');
  const id = str(startup.thread);
  const draft = app === 'cursor' && cursorDraftThread(id);
  const [state, context] = await Promise.all([
    call(cdp, `nativeSessionInfo(${JSON.stringify(app)}, ${JSON.stringify(id)}, 'dispatchWindow')`),
    id && !draft ? readNativeContext(cdp, app, id) : null,
  ]);
  if (!state?.ready || state.threadId !== id) fail('native_window_not_ready');
  const roots = state.surface === 'agent'
    ? app === 'cursor' ? [state.agentRoot].filter(Boolean) : context?.roots || []
    : await editorRoots(editorCdp, app === 'devin' ? devinEditorApp : app);
  if (roots.length !== 1 || roots[0].host || !roots[0].root) fail('native_window_project_ambiguous');
  if (context) assertNativeProject(context, roots[0].root, id);
  if (await call(cdp, 'activeThread()') !== id) fail('native_window_context_changed');
  return { ...state, context, workspace: roots[0].root, host: '', creationReady: true };
}

export async function prepareNativeView(view, row, project, { allowBusy = false, preserveDraft = false, desktopDispatch = false } = {}) {
  const cdp = view.cdp, windowId = view.windowId;
  if (typeof view.projectWindowState !== 'function') fail('native_window_safety_unavailable');
  const safety = await view.projectWindowState({ id: windowId }, desktopDispatch ? '' : row.threadId, true);
  const before = desktopDispatch ? await inspectDesktopDispatchWindow(cdp, view.editorCdp, row.app)
    : await inspectNativeWindow(cdp, row.app, true);
  if (desktopDispatch && !samePath(before.workspace, project)) fail('native_project_context_mismatch');
  const sameThread = before.threadId === row.threadId;
  const busy = desktopDispatch ? safety.terminalBusy || sameThread && before.busy : safety.busy || before.busy;
  if ((busy || before.waiting) && !(allowBusy && sameThread)
      || (safety.draft || before.draft) && !(preserveDraft && sameThread)) fail('native_window_busy_waiting_or_draft');
  const cursorRoots = row.app === 'cursor' && !desktopDispatch ? await editorRoots(view.editorCdp, row.app) : null;
  if (cursorRoots && (project ? !cursorRoots.some(root => !root.host && samePath(root.root, project))
      : cursorRoots.length !== 0)) fail('native_project_context_mismatch');
  if (cursorRoots && !sameThread && (cursorDraftThread(before.threadId) || before.context?.projectless === true)) {
    // In an empty renderer, a confirmed projectless target is legal. A
    // project-bearing target still requires the existing exact single root.
    if (project && (cursorRoots.length !== 1 || cursorRoots[0].host || !samePath(cursorRoots[0].root, project))) fail('native_project_context_mismatch');
  } else if (before.context) assertNativeProject(before.context, project, before.threadId);
  const target = await readNativeContext(cdp, row.app, row.threadId);
  assertNativeProject(target, project, row.threadId);
  if (before.threadId !== row.threadId) {
    if (desktopDispatch) {
      const latest = await call(cdp, `nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(before.threadId)}, 'dispatchWindow')`);
      if (!latest?.ready || latest.waiting || latest.draft) fail('native_window_busy_waiting_or_draft');
      const status = await call(cdp, `nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(row.threadId)}, 'dispatchSettings')`);
      if (!status?.statusKnown || !allowBusy && (status.busy || status.waiting)) fail('session_busy_or_waiting');
    }
    if (row.app === 'codex') {
      if (!await view.selectCodexThread(row.threadId)) fail('native_thread_selection_failed');
      await view.adoptCodexThread(row.threadId);
    } else {
      // reuseWindow avoids Devin ensureDevinIde and Cursor source-window routing.
      await view.adapter.openAgent.call(view, row.threadId, '', { reuseWindow: true,
        ...(desktopDispatch && row.app === 'devin' ? { dispatchAgent: true, projectRoot: project } : {}) });
    }
  }
  if (view.cdp !== cdp || view.windowId !== windowId) fail('native_window_context_changed');
  const after = desktopDispatch ? await inspectDesktopDispatchWindow(cdp, view.editorCdp, row.app)
    : await inspectNativeWindow(cdp, row.app);
  if (desktopDispatch && !samePath(after.workspace, project)) fail('native_project_context_mismatch');
  if (after.threadId !== row.threadId) fail('native_thread_selection_failed');
  if ((after.busy || after.waiting) && !allowBusy || after.draft && !preserveDraft) fail('native_window_busy_waiting_or_draft');
  assertNativeProject(after.context, project, row.threadId);
  if (row.app === 'cursor' && !project && (await editorRoots(view.editorCdp, row.app)).length)
    fail('native_project_context_mismatch');
  SessionBinding.commit(view, { threadId: row.threadId, selectedThread: row.threadId, bindingReady: true });
  await view.assertSelectedThread();
}

export async function createNativeSessionOnView(view, task, beforeCreate) {
  const cdp = view.cdp, windowId = view.windowId;
  if (typeof view.projectWindowState !== 'function') fail('native_window_safety_unavailable');
  const safety = await view.projectWindowState({ id: windowId }, '', true);
  const desktopDispatch = ['cursor', 'devin'].includes(task.app) && !!task.routing_settings;
  if ((desktopDispatch ? safety.terminalBusy : safety.busy) || safety.draft)
    fail('native_window_busy_waiting_or_draft');
  const before = desktopDispatch ? await inspectDesktopDispatchWindow(cdp, view.editorCdp, task.app)
    : await inspectNativeWindow(cdp, task.app);
  if (!before.creationReady) fail('native_creation_adapter_unavailable');
  if (!desktopDispatch && before.busy || before.waiting || before.draft) fail('native_window_busy_waiting_or_draft');
  if (before.context) assertNativeProject(before.context, task.project, before.threadId);
  const roots = desktopDispatch ? null : await view.currentRoots();
  if (desktopDispatch ? !samePath(before.workspace, task.project)
    : roots.length !== 1 || roots[0].host || !samePath(roots[0].root, task.project))
    fail('native_window_project_ambiguous');
  if (view.cdp !== cdp || view.windowId !== windowId) fail('native_window_context_changed');
  const creationContext = task.app === 'codex' ? {
    ...(before.context || { host: '', cwd: task.project, roots }), app: 'codex', threadId: before.threadId,
  } : undefined;
  let threadId;
  beforeCreate?.();
  // Once creation is attempted, an exception is an unknown outcome, never a retry.
  try {
    if (desktopDispatch) {
      const created = await call(cdp, `nativeSessionAction(${JSON.stringify(task.app)}, ${JSON.stringify(before.threadId)}, 'createDispatch', ${JSON.stringify({
        ...task.routing_settings, desktopDispatch: true, root: task.project, requestId: task.task_id, role: 'main',
        title: 'RA MCP Task ' + task.task_id.slice(0, 8),
      })})`);
      if (created?.dispatchRejected) fail(created.dispatchRejected);
      threadId = created?.threadId;
    } else if (task.app === 'cursor') {
      threadId = await call(cdp, `nativeSessionAction('cursor', '', 'createProjectChat', ${JSON.stringify(task.project)})`);
    } else {
      const created = await call(cdp, `nativeSessionAction(${JSON.stringify(task.app)}, ${JSON.stringify(before.threadId)}, 'create', ${JSON.stringify({
        root: task.project, requestId: task.task_id, role: 'main', title: 'RA MCP Task ' + task.task_id.slice(0, 8),
      })})`, creationContext);
      threadId = created?.threadId;
    }
    if (typeof threadId !== 'string' || !threadId || threadId === before.threadId || threadId.length > 256)
      throw Error('native_independent_session_unconfirmed');
    if (view.cdp !== cdp || view.windowId !== windowId) throw Error('native_window_context_changed');
    // Return the irreversible creation identity before waiting on the new
    // session's projections. First submission performs fresh preparation.
    return { window_id: windowId, thread_id: threadId };
  } catch (error) {
    if (desktopDispatch && error.outcomeUnknown === false && !threadId) throw error;
    if ((task.app === 'codex' || desktopDispatch) && !threadId) {
      // Creation can ACK its identity before the later context read fails.
      // Read only the exact original request record; never create or send again.
      try {
        const record = await call(cdp, `nativeSessionInfo(${JSON.stringify(task.app)}, ${JSON.stringify(before.threadId)}, 'creation', ${JSON.stringify(task.task_id)})`, creationContext);
        if (typeof record?.nativeThreadId === 'string' && record.nativeThreadId
            && record.nativeThreadId.length <= 256 && !/[\0\r\n]/.test(record.nativeThreadId)) threadId = record.nativeThreadId;
      } catch { /* The original creation outcome remains UNKNOWN. */ }
    }
    throw Object.assign(error, { outcomeUnknown: true,
      ...(typeof threadId === 'string' && threadId && threadId !== before.threadId && threadId.length <= 256
        ? { created_session: { window_id: windowId, thread_id: threadId } } : {}) });
  }
}

export async function cancelExactNativeTurn(source, row, receipt, options = {}) {
  if (row.app === 'devin' && /^acp\d+$/.test(receipt)) {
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
    if (binding.length > 64000 || options.binding !== undefined && options.binding !== binding) fail('native_cancel_turn_changed');
    return { binding, turn: { id: receipt, threadId: row.threadId, turnId: state.turnId,
      generationId: state.request.key, current: true, ended: false }, stop: async () => {
      await options.beforeStop?.();
      return call(source.cdp, `nativeSessionAction('devin', ${JSON.stringify(row.threadId)}, 'stop', ${JSON.stringify({
        messageId: receipt, prompt, turnId: state.turnId, providerId: state.providerId, project: row.workspace, cancelKey: binding,
      })})`, contextFor(row));
    } };
  }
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
      return call(source.cdp, `nativeSessionAction('codex', ${JSON.stringify(row.threadId)}, 'stop', ${JSON.stringify({
        messageId: receipt, nativeInputKey, project: row.workspace, turnId: turn.turnId, cancelKey: binding,
      })})`, contextFor(row));
    } };
  }
  const messageId = row.app === 'cursor' && receipt.startsWith(row.threadId + ':user-message:')
    ? receipt.slice((row.threadId + ':user-message:').length) : receipt;
  const turn = await readNativeTurn(source.cdp, row, messageId, row.app === 'cursor');
  if (!turn?.id || !turn.turnId || turn.threadId !== row.threadId || !turn.current || turn.ended
      || ![turn.id, `${row.threadId}:user-message:${turn.id}`].includes(receipt)
      || row.app !== 'codex' && !turn.generationId) fail('cannot_prove_active_native_turn_for_cancel');
  const name = { messageId, turnId: turn.turnId, generationId: turn.generationId };
  if (row.app === 'cursor') {
    const context = await readNativeContext(source.cdp, row.app, row.threadId);
    assertNativeProject(context, row.workspace, row.threadId);
    if (context.app !== 'cursor' || context.roots?.length !== 1 || !samePath(context.roots[0].root, row.workspace)
        || turn.user !== options.prompt || typeof options.prompt !== 'string' || !options.prompt.trim())
      fail('native_cancel_turn_changed');
    name.expectedPrompt = options.prompt;
  }
  const binding = JSON.stringify(name);
  if (options.binding !== undefined && options.binding !== binding) fail('native_cancel_turn_changed');
  return { turn, binding, stop: async () => {
    await options.beforeStop?.();
    return call(source.cdp,
      `nativeSessionAction(${JSON.stringify(row.app)}, ${JSON.stringify(row.threadId)}, 'stop', ${JSON.stringify(name)})`, contextFor(row));
  } };
}
