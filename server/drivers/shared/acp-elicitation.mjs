import { createHash } from 'node:crypto';
import { elicitationFields, elicitationForm } from '../../../lib/shared-rules.mjs';

const actions = ['accept', 'decline', 'cancel'];
const pendingRows = turn => turn && !turn.terminal && !turn.finishedAt ? [...turn.pending.values()] : [];
const isPermission = row => row.kind === 'permission' || row.kind == null;
const permissionKinds = { once: 'allow_once', reject: 'reject_once' };

export function receiveAcpElicitation(client, frame, lookup, onQuestion) {
  const direct = frame.method === 'elicitation/create' || frame.method === '_session/elicitation';
  const nested = frame.method === 'ext/method' && frame.params?.method === '_session/elicitation';
  if (!direct && !nested) return false;
  const params = nested ? frame.params.params : frame.params;
  if (!(Number.isSafeInteger(frame.id) || typeof frame.id === 'string' && frame.id.length)) return true;
  const turn = typeof params?.sessionId === 'string' && lookup(params.sessionId);
  const schema = params?.requestedSchema;
  if (!turn || turn.client !== client || turn.terminal || turn.finishedAt) {
    client.respond(frame.id, { action: 'cancel' });
    return true;
  }
  const id = 'acp-question:' + createHash('sha256')
    .update(JSON.stringify([client.generation, turn.binding.threadId, turn.requestId, frame.id])).digest('hex');
  if (turn.pending.has(id) || turn.questionResponses?.has(id)) return true;
  const form = elicitationForm(!params.mode || params.mode === 'form' ? schema : undefined);
  const unsupported = params.mode === 'url' ? 'acp_url_elicitation_unsupported'
    : params.mode && params.mode !== 'form' ? 'acp_elicitation_schema_unsupported' : form?.unsupported;
  const title = typeof params.message === 'string' && params.message.trim() || 'Agent 在问你';
  turn.pending.set(id, { id, kind: 'question', wireId: frame.id, sessionId: params.sessionId,
    method: frame.method, title, schema, fields: form.fields, buttons: form.buttons, unsupported });
  onQuestion(turn);
  return true;
}

export function acpWaiting(turn) {
  const rows = pendingRows(turn);
  const questions = rows.filter(row => row.kind === 'question');
  return { waiting: questions.length ? 'q:' : rows.length ? 'approval' : '',
    waitingText: (questions.length ? questions : rows).map(row => row.command || row.title).filter(Boolean).join('\n') };
}

function acpInteractionIdentity(turn, row) {
  return { id: row.id, requestId: row.id, rpcRequestId: row.wireId ?? row.requestId,
    sessionId: turn.binding.threadId, nativeSessionId: row.sessionId,
    turnId: turn.receiptTurnId || turn.requestId };
}

export function acpPwaInteraction(binding, turn) {
  const sameSession = turn && turn.binding.threadId === binding.threadId && turn.binding.projectPath === binding.projectPath;
  const rows = pendingRows(sameSession ? turn : null);
  const owned = sameSession && turn.binding.deviceId === binding.deviceId;
  const questions = owned ? rows.filter(row => row.kind === 'question') : [];
  const approvals = owned ? rows.filter(row => isPermission(row) && acpPermissionOptions(row).length) : [];
  const question = questions.find(row => !row.submitted) || questions[0];
  const approval = approvals[0];
  const waiting = question || approval;
  return {
    status: {
      waiting: question ? 'q:' : approval ? 'approval' : '',
      waitingText: (question ? questions : approvals).map(row => row.command || row.title).filter(Boolean).join('\n'),
      ...(waiting && { nativeInteraction: {
        ...(question && { question: acpInteractionIdentity(turn, question) }),
        ...(approval && { approval: acpInteractionIdentity(turn, approval) }),
      } }),
      ...(rows.length && !waiting && { interactionUnavailable: owned ? 'native_options' : 'other_owner' }),
    },
    approvals,
    owned,
  };
}

export function acpPermissionCardId(turn, request) {
  const scoped = createHash('sha256').update(JSON.stringify([
    turn.client.generation, turn.binding.threadId, turn.requestId, request.id, request.toolId ?? request.toolUseId,
  ])).digest('hex');
  return 'permission:' + scoped;
}

export const acpPermissionReplyKey = (id, toolId) => JSON.stringify([id, toolId]);

export function observeAcpPermissionProgress(turn, toolId) {
  for (const approval of turn.approvals.values())
    if (approval.toolId === toolId) approval.resolve(toolId);
}

export function prepareAcpFusionQuestion(runtime, turn, ref, action) {
  if (action.kind !== 'codexRequest') return;
  const prepared = prepareAcpElicitation(turn, ref, action);
  return () => {
    submitAcpElicitation(turn, prepared);
    runtime.changed(turn);
  };
}

export function acpQuestionCards(turn, app) {
  const requests = pendingRows(turn).filter(row => row.kind === 'question').map(row => ({
    id: row.id, kind: 'question', native: acpInteractionIdentity(turn, row), text: row.unsupported
      ? row.title + ' · 此问题格式需要在原生 Agent 中处理，也可在这里拒绝或取消。' : row.title,
    fields: row.fields, submitOnly: true, ...(row.submitted && { responseState: 'submitted' }),
    buttons: row.buttons,
  }));
  return requests.length ? { codex: true, src: app, requests } : null;
}

export function prepareAcpElicitation(turn, binding, message) {
  const request = turn?.pending.get(message.id);
  if (request?.kind !== 'question' || request.submitted || turn.terminal || turn.finishedAt || turn.client.closed
      || turn.binding.deviceId !== binding.deviceId || turn.binding.threadId !== binding.threadId
      || turn.binding.projectPath !== binding.projectPath)
    throw new Error('这条问题已处理或不属于当前会话');
  const action = Number.isInteger(message.n) && actions[message.n];
  if (!action) throw new Error('问题选项已变化');
  const response = { action };
  if (action === 'accept') {
    if (request.unsupported) throw new Error(request.unsupported);
    response.content = elicitationFields(request.schema, message.fields ?? []);
  }
  return { request, response };
}

export function submitAcpElicitation(turn, prepared) {
  const { request, response } = prepared;
  if (!pendingRows(turn).includes(request) || request.submitted || turn.client.closed)
    throw new Error('这条问题已处理或不属于当前会话');
  turn.client.respond(request.wireId, response);
  request.submitted = response.action;
}

export function answerAcpElicitation(turn, binding, message) {
  return submitAcpElicitation(turn, prepareAcpElicitation(turn, binding, message));
}

// Sending a JSON-RPC response yields no RPC acknowledgement of its own.
// Only subsequent native prompt activity can retire a submitted question.
export function observeAcpElicitation(turn, observed) {
  if (!['agent_message_chunk', 'tool_call', 'end_turn', 'refusal', 'max_tokens', 'max_turn_requests'].includes(observed)) return;
  for (const request of pendingRows(turn)) {
    if (request.kind !== 'question' || !request.submitted) continue;
    (turn.questionResponses ||= new Map()).set(request.id, {
      requestId: request.id, rpcRequestId: request.wireId, sessionId: request.sessionId, observed,
      decision: request.submitted === 'accept' ? 'once' : 'reject',
    });
    turn.pending.delete(request.id);
  }
}

export function acpTaskQuestion(turn, ids) {
  if (!turn?.accepted) return;
  const questions = pendingRows(turn).filter(row => row.kind === 'question');
  const request = questions.find(row => !row.submitted) || questions[0];
  if (!request) return;
  return { kind: 'question', requestId: request.id, native: {
    title: request.title, fields: request.fields,
    ...(request.unsupported && { reason: request.unsupported, fallback: 'native_agent_or_reject' }),
    ...(request.submitted && { response_state: 'submitted' }),
    native: { requestId: request.id, rpcRequestId: request.wireId, nativeSessionId: request.sessionId,
      method: request.method, messageId: ids.nativeMessageId, turnId: ids.nativeTurnId,
      sessionId: turn.binding.threadId, generationId: ids.generationId, connectionGeneration: turn.client.generation },
  } };
}

export function acpPermissionOptions(request) {
  const choices = new Map();
  for (const option of request.options) {
    const { kind } = option;
    if (kind === permissionKinds.once || kind === permissionKinds.reject)
      choices.set(kind, choices.has(kind) ? null : option);
  }
  return [...choices.values()].filter(Boolean);
}

export function acpPendingPermission(turn) {
  if (!turn?.accepted) return;
  const permissions = pendingRows(turn).filter(isPermission);
  // Prefer answerable permissions in arrival order. An unanswered blocker still
  // identifies the native wait when no actionable permission remains.
  return permissions.find(request => acpPermissionOptions(request).length) || permissions[0];
}

export function validateAcpTaskPermission(task, options, pending, request, fail) {
  const requestId = options.request_id;
  if (!pending || task.pending?.kind !== 'permission' || pending.requestId !== requestId
      || task.pending.id !== requestId || task.native_turn_id !== pending.native.native.turnId
      || Object.entries(pending.native.native).some(([key, value]) => task.pending.native?.[key] !== value))
    fail('binding_mismatch', 'native_approval_not_current');
  if (!acpPermissionOptions(request).some(option => option.kind === permissionKinds[options.decision]))
    fail('definitely_not_applied', 'native_permission_option_not_once');
}

export function prepareAcpTaskQuestion(binding, turn, ids, task, options, fail) {
  const request = turn?.pending.get(options.request_id);
  if (task.pending?.id !== options.request_id || request?.kind !== 'question' || request.submitted
      || task.pending.native?.rpcRequestId !== request.wireId || task.pending.native?.nativeSessionId !== request.sessionId
      || task.pending.native?.turnId !== ids.nativeTurnId || task.pending.native?.messageId !== ids.nativeMessageId
      || task.pending.native?.connectionGeneration !== turn.client.generation)
    fail('binding_mismatch', 'native_approval_not_current');
  if (request.unsupported && options.decision !== 'reject') fail('unsupported', request.unsupported);
  const values = options.answers ?? [];
  if (!Array.isArray(values) || values.length > request.fields.length)
    fail('definitely_not_applied', 'invalid_question_answers');
  const fields = values.map((value, n) => ({ n, value: request.fields[n].multiple ? value
    : Array.isArray(value) && value.length === 1 ? value[0] : value }));
  let prepared;
  try { prepared = prepareAcpElicitation(turn, binding, { id: request.id, n: options.decision === 'reject' ? 1 : 0, fields }); }
  catch { fail('definitely_not_applied', 'invalid_question_answers'); }
  return { binding, turn, prepared, requestId: request.id,
    approvalPlan: { deferred: true, keepWaitingUntilConfirmed: true, turnId: ids.nativeTurnId } };
}

export function acpTaskQuestionReceipt(turn, task) {
  return task?.pending?.kind === 'question' && turn.questionResponses?.get(task.approval_response?.request_id) || undefined;
}
