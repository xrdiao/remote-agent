import { createHash } from 'node:crypto';
import { elicitationFields } from '../../../lib/shared-rules.mjs';

const actions = ['accept', 'decline', 'cancel'];
const pendingRows = turn => turn && !turn.terminal && !turn.finishedAt ? [...turn.pending.values()] : [];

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
  let fields = [], unsupported;
  try {
    if ((params.mode && params.mode !== 'form') || !supportedForm(schema)) throw Error();
    fields = elicitationFields(schema);
  } catch {
    unsupported = params.mode === 'url' ? 'acp_url_elicitation_unsupported' : 'acp_elicitation_schema_unsupported';
  }
  const title = typeof params.message === 'string' && params.message.trim() || 'Agent 在问你';
  turn.pending.set(id, { id, kind: 'question', wireId: frame.id, sessionId: params.sessionId, method: frame.method, title, schema, fields, unsupported });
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

export function acpNativeInteraction(turn) {
  const rows = pendingRows(turn);
  const question = rows.find(row => row.kind === 'question' && !row.submitted)
    || rows.find(row => row.kind === 'question');
  const approval = !question && rows.find(row => row.kind === 'permission' || row.kind == null);
  return { ...(question && { question: acpInteractionIdentity(turn, question) }),
    ...(approval && { approval: acpInteractionIdentity(turn, approval) }) };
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
  const requests = pendingRows(turn).filter(row => row.kind === 'question' && !row.submitted).map(row => ({
    id: row.id, kind: 'question', native: acpInteractionIdentity(turn, row), text: row.unsupported
      ? row.title + ' · 此问题格式需要在原生 Agent 中处理，也可在这里拒绝或取消。' : row.title,
    fields: row.fields, submitOnly: true,
    buttons: actions.map((label, n) => ({ label, ...(n === 0 && row.unsupported && { disabled: true }) })),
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
    const fields = message.fields ?? [];
    if (!Array.isArray(fields)) throw new Error('问题回答格式不正确');
    const required = request.schema.required || [];
    Object.keys(request.schema.properties || {}).forEach((name, n) => {
      if (!required.includes(name)) return;
      const value = fields.find(row => row?.n === n)?.value;
      if (!(typeof value === 'string' && value.trim() || Array.isArray(value) && value.length))
        throw new Error('请完成所有必填问题后再发送');
    });
    response.content = elicitationFields(request.schema, fields);
  }
  return { request, response };
}

function supportedForm(schema) {
  if (!schema || schema.type && schema.type !== 'object' || Array.isArray(schema)
      || typeof schema !== 'object' || schema.oneOf || schema.anyOf || schema.allOf
      || !schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) return false;
  const choices = field => field.enum ? Array.isArray(field.enum)
    : (field.oneOf || field.anyOf)?.every(option => option && Object.hasOwn(option, 'const'));
  return Object.values(schema.properties).every(field => field && typeof field === 'object'
    && (field.type === 'array' ? field.items && choices(field.items)
      : ['string', 'boolean', 'integer', 'number'].includes(field.type) || choices(field)));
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
  if (fields.some(({ n, value }) => request.fields[n].multiple
    ? !Array.isArray(value) || value.some(item => typeof item !== 'string') : typeof value !== 'string'))
    fail('definitely_not_applied', 'invalid_question_answers');
  let prepared;
  try { prepared = prepareAcpElicitation(turn, binding, { id: request.id, n: options.decision === 'reject' ? 1 : 0, fields }); }
  catch { fail('definitely_not_applied', 'invalid_question_answers'); }
  return { binding, turn, prepared, requestId: request.id,
    approvalPlan: { deferred: true, keepWaitingUntilConfirmed: true, turnId: ids.nativeTurnId } };
}

export function acpTaskQuestionReceipt(turn, task) {
  return task?.pending?.kind === 'question' && turn.questionResponses?.get(task.approval_response?.request_id) || undefined;
}
