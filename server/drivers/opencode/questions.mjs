import { choiceQuestionFields } from '../../../lib/shared-rules.mjs';

// OpenCode question options are native labels, not arbitrary object strings.
// Keep the same public snapshot for new and reused native sessions.
export function normalizeOpenCodeQuestions(questions) {
  if (!Array.isArray(questions) || !questions.length || questions.length > 20)
    throw Error('invalid_native_question');
  const text = (value, max, required = false) => {
    if (typeof value !== 'string' || value.length > max || required && !value.trim())
      throw Error('invalid_native_question');
    return value;
  };
  return questions.map(question => {
    if (!question || typeof question !== 'object' || Array.isArray(question))
      throw Error('invalid_native_question');
    const result = { question: text(question.question, 2000, true) };
    if (question.header !== undefined) result.header = text(question.header, 500);
    if (question.options !== undefined) {
      if (!Array.isArray(question.options) || question.options.length > 20)
        throw Error('invalid_native_question');
      result.options = question.options.map(option => text(
        typeof option === 'string' ? option : option?.label, 500, true));
      if (question.options.some(option => typeof option === 'object' && option?.description !== undefined))
        result.optionDescriptions = question.options.map(option =>
          typeof option === 'object' && option?.description !== undefined ? text(option.description, 2000) : '');
    }
    if (question.multiple !== undefined) {
      if (typeof question.multiple !== 'boolean') throw Error('invalid_native_question');
      result.allowMultiple = question.multiple;
    }
    if (question.custom !== undefined) {
      if (typeof question.custom !== 'boolean') throw Error('invalid_native_question');
      result.allowCustom = question.custom;
    }
    return result;
  });
}

export function openCodeQuestionCard(request) {
  const card = { i: 'question:' + request.id, k: 'opencodeQuestion', kind: 'question',
    requestID: request.id, questions: request.questions, keep: true, submitOnly: true,
    buttons: [{ role: 'submit', action: 'reply' }, { role: 'decline', action: 'reject' }] };
  try {
    card.fields = choiceQuestionFields(normalizeOpenCodeQuestions(request.questions));
  } catch {
    card.fields = [];
    card.text = '请在原生 Agent 中处理此问题格式';
    card.buttons[0].disabled = true;
  }
  return card;
}

export function validateOpenCodeAnswers(answers, questions) {
  if (!Array.isArray(answers) || !answers.length || answers.length !== questions.length || answers.length > 20)
    throw Error('invalid_question_answers');
  return answers.map((entry, index) => {
    const question = questions[index];
    if (!Array.isArray(entry) || !entry.length || entry.length > 20
        || question.allowMultiple !== true && entry.length !== 1)
      throw Error('invalid_question_answers');
    return entry.map(value => {
      if (typeof value !== 'string' || !value.trim() || value.length > 2000 || /[\0\r\n]/.test(value)
          || question.allowCustom === false && !question.options?.includes(value))
        throw Error('invalid_question_answers');
      return value;
    });
  });
}

// OpenCode can stop at a rejected tool with finish:"tool-calls". A later
// assistant reply or an active native turn takes precedence over that tool.
export function openCodeToolRejection(user, reply, sessionID) {
  const info = reply?.info, receipt = user?.info?.id;
  if (!receipt || user.info.sessionID !== sessionID || user.info.role !== 'user' || user.info.synthetic
      || info?.sessionID !== sessionID || info.role !== 'assistant' || info.parentID !== receipt || !info.id
      || info.finish !== 'tool-calls' || info.error || info.synthetic
      || !Number.isFinite(info.time?.completed) || info.time.completed <= 0) return;
  const parts = reply.parts instanceof Map ? [...reply.parts.values()] : reply.parts;
  if (!Array.isArray(parts) || parts.some(part => part.type === 'tool'
      && !['completed', 'error'].includes(part.state?.status))) return;
  const rejected = parts.filter(part => part.type === 'tool' && part.state?.status === 'error' && (
    part.state.error === 'The user rejected permission to use this specific tool call.'
    || part.tool === 'question' && part.state.error === 'The user dismissed this question'));
  if (rejected.length !== 1) return;
  const { sessionID: actual, messageID, callID, state } = rejected[0];
  if (actual !== sessionID || messageID !== info.id || typeof callID !== 'string' || !callID
      || callID.length > 300 || !Number.isFinite(state.time?.end) || state.time.end <= 0
      || info.time.completed < state.time.end) return;
  const kind = state.error === 'The user dismissed this question' ? 'question' : 'permission';
  return { kind, sessionID, receipt, messageID, callID, completed: info.time.completed, error: state.error };
}
