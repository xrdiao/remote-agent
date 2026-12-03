import { createHash } from 'node:crypto';

export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const REQUEST_ID = /^[A-Za-z0-9_.:-]{4,140}$/;
const limit = (value, size) => typeof value === 'string' ? value.slice(0, size) : '';
export const contentText = content => typeof content === 'string' ? content : Array.isArray(content)
  ? content.filter(block => block?.type === 'text').map(block => block.text || '').join('\n') : '';

const hasPromptContent = content => Boolean(contentText(content).trim())
  || Array.isArray(content) && content.some(block => block?.type === 'image' || block?.type === 'document');

export function matchesPrompt(frame, sessionId, messageId) {
  if (frame.session_id !== sessionId || frame.parent_tool_use_id || frame.parent_agent_id || frame.agent_id) return false;
  const ids = frame.user_message_uuids;
  return (Array.isArray(ids) ? ids.length === 1 && ids[0] === messageId : ids === undefined)
    && (frame.user_message_uuid === messageId || frame.user_message_uuid === undefined && ids?.[0] === messageId);
}

export function matchesUser(frame, sessionId, messageId) {
  return frame.type === 'user' && frame.uuid === messageId && frame.session_id === sessionId
    && !frame.parent_tool_use_id && !frame.parent_agent_id && !frame.agent_id && !frame.isSynthetic
    && frame.message?.role === 'user' && hasPromptContent(frame.message.content);
}

export const CLAUDE_AUTH_FAILURE = 'claude_authentication_failed';
const authErrors = new Set(['authentication_failed', 'authentication_error', 'oauth_org_not_allowed', 'cloud_credential_error',
  'gateway_signin_required', 'gateway_access_denied', 'org_verify_failed']);
const authText = /^(?:(?:Error|API Error):\s*)?(?:(?:Not logged in|Invalid API key)\s*(?:[·.\-]\s*)?(?:Please run \/login)?[.!]?|(?:OAuth (?:access )?token|OAuth credentials?)(?: has| have| is| are)? expired\b[^\r\n]*|401\b[^\r\n]*\bauthentication_error\b[^\r\n]*|Authentication (?:failed|required)\b[^\r\n]*)$/i;

export function authenticationMessage(value, { assistant = false } = {}) {
  const reason = [value?.code, value?.error, value?.error?.code, value?.message?.error, value?.message?.error?.type,
    value?.startup_failure_reason].find(code => authErrors.has(code));
  const text = [value?.result, value?.error?.message, value?.message?.error?.message,
    ...(Array.isArray(value?.errors) ? value.errors : []),
    assistant ? contentText(value?.message?.content) : value?.message]
    .filter(value => typeof value === 'string' && value.trim()).map(value => value.trim());
  // Older CLI builds can emit the canonical login notice without an error tag.
  // A standard assistant reply with a model is not a native authentication error.
  const mayUseText = !assistant || !value?.message?.model || value.message.model === '<synthetic>' || value.isApiErrorMessage === true;
  const recognized = mayUseText && text.find(line => authText.test(line));
  return (recognized || (reason && (text[0] || reason) || '')).slice(0, 2000);
}

export function terminalState(frame) {
  const reason = frame.terminal_reason;
  if ((reason === 'aborted_streaming' || reason === 'aborted_tools') && frame.is_error === true) return 'cancelled';
  if (frame.subtype === 'success' && frame.is_error === false && (!reason || reason === 'completed'))
    return 'completed';
  if (frame.is_error === true || frame.subtype?.startsWith('error_')) return 'failed';
  return 'unknown';
}

export function questionSnapshot(input) {
  const questions = input?.questions;
  if (!Array.isArray(questions) || !questions.length || questions.length > 20) throw Error('invalid_native_question');
  const seen = new Set();
  return questions.map(row => {
    const question = row?.question;
    if (typeof question !== 'string' || !question.trim() || question.length > 2000 || seen.has(question))
      throw Error('invalid_native_question');
    seen.add(question);
    if (!Array.isArray(row.options) || !row.options.length || row.options.length > 20) throw Error('invalid_native_question');
    const options = row.options.map(item => limit(item?.label, 500));
    if (options.some((label, index) => !label.trim() || label !== row.options[index].label)
        || new Set(options).size !== options.length) throw Error('invalid_native_question');
    return { question, header: limit(row.header, 500), options,
      optionDescriptions: row.options.map(option => limit(option.description, 2000)),
      allowMultiple: row.multiSelect === true, allowCustom: row.allowFreeformInput !== false };
  });
}

export function questionAnswers(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) throw Error('invalid_question_answers');
  return Object.fromEntries(questions.map((row, index) => {
    const picked = answers[index];
    if (!Array.isArray(picked) || !picked.length || picked.length > 20 || !row.allowMultiple && picked.length !== 1
        || new Set(picked).size !== picked.length || picked.some(value => typeof value !== 'string' || !value.trim()
          || value.length > 2000 || /[\0\r\n]/.test(value) || !row.allowCustom && !row.options.includes(value)))
      throw Error('invalid_question_answers');
    return [row.question, picked.join(', ')];
  }));
}

export function requestSnapshot(run, name, input, options) {
  const id = options.requestId;
  const toolUseId = options.toolUseID;
  if (!REQUEST_ID.test(id || '') || typeof toolUseId !== 'string' || !toolUseId || toolUseId.length > 200)
    throw Error('invalid_native_request_id');
  const kind = name === 'AskUserQuestion' ? 'question' : 'permission';
  const fingerprint = createHash('sha256').update(JSON.stringify([toolUseId, name, input])).digest('hex');
  const native = { method: 'canUseTool', requestId: id, toolUseId, messageId: run.messageId,
    turnId: run.messageId, sessionId: run.binding.threadId, fingerprint };
  return {
    id, kind, native, ...(kind === 'question' ? { questions: questionSnapshot(input) } : {
      permission: limit(name, 200), title: limit(options.title || options.displayName || name, 500),
      description: limit(options.description || options.decisionReason, 2000),
      ...(typeof input.command === 'string' ? { command: limit(input.command, 4000) } : {}),
      ...(typeof input.file_path === 'string' ? { requestedPath: limit(input.file_path, 2048) } : {}),
      ...(options.blockedPath ? { blockedPath: limit(options.blockedPath, 2048) } : {}),
      ...(options.agentID ? { agentId: limit(options.agentID, 200) } : {}),
      ...(options.defaultToNo === true ? { defaultToNo: true } : {}),
      ...(options.mcpServer ? { mcpServer: { name: limit(options.mcpServer.name, 200), source: limit(options.mcpServer.source, 80) } } : {}),
    }),
  };
}
