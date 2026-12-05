import { TaskAdapterError } from '../../integrations/ra-mcp/task-adapter.mjs';
import { normalizeOpenCodeQuestions, validateOpenCodeAnswers } from '../../integrations/ra-mcp/questions.mjs';
import { isAbortedOpenCodeRequest } from './requests.mjs';

import { sessionRoute } from './native-operations.mjs';
export { sessionRoute } from './native-operations.mjs';
export const messageParts = row => row?.parts instanceof Map ? [...row.parts.values()] : row?.parts || [];
export const userText = row => messageParts(row).filter(part => part.type === 'text' && !part.synthetic).map(part => part.text || '').join('\n');
export const ownsRequest = (request, threadId) => (request?.sessionID || request?.sessionId) === threadId;
const mismatch = code => { throw new TaskAdapterError('binding_mismatch', code); };

export async function readCurrentTaskTurn(state, binding, task, query, unavailable = 'native_turn_unavailable') {
  if (!task.native_message_id || task.native_request_id && task.native_request_id !== task.task_id)
    mismatch('native_receipt_task_mismatch');
  let messages;
  try { messages = await state.client.request(sessionRoute(binding.threadId) + '/message', query); }
  catch { throw new TaskAdapterError('temporarily_unavailable', unavailable); }
  if (!Array.isArray(messages)) throw new TaskAdapterError('temporarily_unavailable', unavailable);
  const users = messages.filter(row => row.info?.role === 'user' && row.info.sessionID === binding.threadId && !row.info.synthetic);
  let receipt = task.native_message_id;
  const placeholder = 'native_session:' + binding.threadId;
  if (task.mode === 'new_opencode_session' && receipt === placeholder && users.length === 1
      && users[0].info.id && userText(users[0]) === task.prompt) receipt = users[0].info.id;
  const current = users.at(-1);
  if (current?.info.id !== receipt || task.dispatch_boundary?.method !== 'command' && userText(current) !== task.prompt)
    mismatch('native_turn_changed');
  return { receipt, messages, ...(receipt !== task.native_message_id ? { previousMessageId: task.native_message_id } : {}) };
}

export async function readTaskRequest(state, binding, task, options, query) {
  const { kind, request_id: id, decision, answers } = options;
  if (!['question', 'permission'].includes(kind) || task.pending?.id !== id || task.pending.kind !== kind || task.state !== 'WAITING')
    mismatch('native_approval_not_current');
  if (!['once', 'reject'].includes(decision)) throw new TaskAdapterError('unsupported', kind + '_must_be_once_or_reject');
  const turn = await readCurrentTaskTurn(state, binding, task, query);
  const requests = await state.client.request('/' + kind, query);
  const matches = Array.isArray(requests) ? requests.filter(row => row.id === id && ownsRequest(row, binding.threadId)) : [];
  const request = matches[0];
  if (matches.length !== 1 || isAbortedOpenCodeRequest(request, turn.messages, binding.threadId))
    mismatch('native_request_expired');
  const tool = request.tool;
  const parent = turn.messages.find(row => row.info?.id === tool?.messageID && row.info?.role === 'assistant'
    && row.info?.parentID === turn.receipt && row.info?.sessionID === binding.threadId && !row.info.synthetic);
  const calls = tool?.callID && messageParts(parent).filter(part => part.type === 'tool' && part.callID === tool.callID
    && part.messageID === tool.messageID && part.sessionID === binding.threadId && ['pending','running'].includes(part.state?.status));
  if (!calls || calls.length !== 1) mismatch('native_request_turn_mismatch');

  let body;
  if (kind === 'permission') {
    const patterns = request.patterns;
    if (!Array.isArray(patterns) || !patterns.length || patterns.length > 20
        || patterns.some(pattern => typeof pattern !== 'string' || !pattern || pattern.length > 1024))
      throw new TaskAdapterError('definitely_not_applied', 'invalid_permission_patterns');
    if (request.permission !== task.pending.permission || JSON.stringify(patterns) !== JSON.stringify(task.pending.patterns))
      mismatch('native_request_changed');
    body = { reply: decision };
  } else {
    const shape = normalizeOpenCodeQuestions(request.questions);
    if (JSON.stringify(shape) !== JSON.stringify(task.pending.questions)) mismatch('native_request_changed');
    if (decision === 'once') body = { answers: validateOpenCodeAnswers(answers, shape) };
  }
  const rejection = decision === 'reject' ? {
    kind, requestId: id, sessionID: binding.threadId, receipt: turn.receipt,
    messageID: tool.messageID, callID: tool.callID,
  } : undefined;
  return { ...turn, request, rejection, body };
}

export function verifyRequestRejection(task, kind, native) {
  if (!native || native.sessionID !== task.thread_id || native.receipt !== task.native_message_id
      || !native.messageID || !native.callID || !Number.isFinite(native.completed) || native.completed <= 0) return;
  const attempted = task['native_' + kind + '_rejection'];
  const confirmed = attempted?.acknowledged === true && !!attempted.requestId
    && ['sessionID','receipt','messageID','callID'].every(key => attempted[key] === native[key]);
  const prefix = 'native_' + kind + '_rejection';
  return { confirmed, completedAt: native.completed, error: 'native_' + kind + '_rejected',
    reason: confirmed ? prefix + '_confirmed' : 'native_' + kind + '_rejected_without_terminal_reply' };
}
