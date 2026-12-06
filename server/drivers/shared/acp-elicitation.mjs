import { createHash } from 'node:crypto';
import { elicitationFields } from '../../../lib/shared-rules.mjs';

const actions = ['accept', 'decline', 'cancel'];
const pendingRows = turn => turn && !turn.terminal ? [...turn.pending.values()] : [];

export function receiveAcpElicitation(client, frame, lookup, onQuestion) {
  const direct = frame.method === 'elicitation/create' || frame.method === '_session/elicitation';
  const nested = frame.method === 'ext/method' && frame.params?.method === '_session/elicitation';
  if (!direct && !nested) return false;
  const params = nested ? frame.params.params : frame.params;
  if (!(Number.isSafeInteger(frame.id) || typeof frame.id === 'string' && frame.id.length)) return true;
  const turn = typeof params?.sessionId === 'string' && lookup(params.sessionId);
  const schema = params?.requestedSchema;
  if (!turn || turn.client !== client || turn.terminal || !schema || typeof schema !== 'object' || Array.isArray(schema)
      || schema.type && schema.type !== 'object') {
    client.respond(frame.id, { action: 'cancel' });
    return true;
  }
  const id = 'acp-question:' + createHash('sha256')
    .update(JSON.stringify([client.generation, turn.binding.threadId, turn.requestId, frame.id])).digest('hex');
  if (turn.pending.has(id)) return true;
  let fields;
  try { fields = elicitationFields(schema); }
  catch { client.respond(frame.id, { action: 'cancel' }); return true; }
  const title = typeof params.message === 'string' && params.message.trim() || 'Agent 在问你';
  turn.pending.set(id, { id, kind: 'question', wireId: frame.id, title, schema, fields });
  onQuestion(turn);
  return true;
}

export function acpWaiting(turn) {
  const rows = pendingRows(turn);
  const questions = rows.filter(row => row.kind === 'question');
  return { waiting: questions.length ? 'q:' : rows.length ? 'approval' : '',
    waitingText: (questions.length ? questions : rows).map(row => row.command || row.title).filter(Boolean).join('\n') };
}

export function acpQuestionCards(turn, app) {
  const requests = pendingRows(turn).filter(row => row.kind === 'question').map(row => ({
    id: row.id, kind: 'question', text: row.title, fields: row.fields, submitOnly: true,
    buttons: actions.map(label => ({ label })),
  }));
  return requests.length ? { codex: true, src: app, requests } : null;
}

export function answerAcpElicitation(turn, binding, message) {
  const request = turn?.pending.get(message.id);
  if (request?.kind !== 'question' || turn.terminal || turn.client.closed
      || turn.binding.deviceId !== binding.deviceId || turn.binding.threadId !== binding.threadId
      || turn.binding.projectPath !== binding.projectPath)
    throw new Error('这条问题已处理或不属于当前会话');
  const action = Number.isInteger(message.n) && actions[message.n];
  if (!action) throw new Error('问题选项已变化');
  const response = { action };
  if (action === 'accept') {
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
  turn.client.respond(request.wireId, response);
  turn.pending.delete(request.id);
}
