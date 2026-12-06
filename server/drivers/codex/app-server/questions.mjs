import { createHash } from 'node:crypto';

function questionOptions(options) {
  return Array.isArray(options) ? options.flatMap(option => {
    if (typeof option === 'string') return option.trim() ? [{ label: option, value: option }] : [];
    const label = [option?.label, option?.title, option?.text, option?.value]
      .find(value => typeof value === 'string' && value.trim());
    if (!label) return [];
    const value = typeof option.value === 'string' && option.value.trim() ? option.value : label;
    return [{ label, value, ...(typeof option.description === 'string' && { description: option.description }) }];
  }) : [];
}

function questionGroups(item) {
  return Array.isArray(item.questions) ? item.questions.flatMap(row => {
    const title = row?.title || row?.question;
    if (typeof title !== 'string' || !title.trim()) return [];
    return [{ title, options: questionOptions(row.options) }];
  }) : [];
}

export function rpcQuestionActions(questions) {
  const skip = questions.length === 1 ? (questions[0].options?.length || 0) : 0;
  return [{ n: skip + 1, role: 'submit', label: '提交回答' }, { n: skip, role: 'skip', label: '跳过' }];
}

export function rpcQuestionFields(questions) {
  return questions.map(q => ({ label: q.question, value: '', type: q.isSecret ? 'password' : 'text',
    required: true, allowCustom: q.isOther === true, options: questionOptions(q.options) }));
}

function validateAnswer(field, answer) {
  if (typeof answer !== 'string' || !answer.trim()) throw new Error('请完成所有问题后再发送');
  if (field.options.length && !field.allowCustom && !field.options.some(option => option.value === answer))
    throw new Error('请选择原生问题提供的选项');
  return answer;
}

function indexedAnswers(fields, allFields) {
  const values = new Map();
  if (!Array.isArray(fields)) throw new Error('问题回答格式不正确');
  for (const row of fields) {
    if (!Number.isInteger(row?.n) || row.n < 0 || row.n >= allFields.length || values.has(row.n))
      throw new Error('问题字段已变化，请重新查看');
    values.set(row.n, row.value);
  }
  return allFields.map((field, n) => validateAnswer(field, values.get(n)));
}

export function rpcQuestionAnswer(questions, n, fields) {
  const action = rpcQuestionActions(questions).find(button => button.n === n)?.role;
  const projected = rpcQuestionFields(questions);
  let answers;
  if (action === 'submit') answers = indexedAnswers(fields, projected);
  else if (action !== 'skip') {
    // Compatible with a cached client sending the original one-click option index.
    const selected = questions.length === 1 && questionOptions(questions[0].options?.slice(n, n + 1)).at(0);
    if (!Number.isInteger(n) || n < 0 || !selected) throw new Error('问题选项已变化');
    answers = [selected.value];
  }
  return { answers: Object.fromEntries(questions.map((q, index) =>
    [q.id, { answers: action === 'skip' ? [] : [answers[index]] }])) };
}

const asyncPrefix = 'async-message:';
export function asyncQuestionIdentity(id) {
  if (typeof id !== 'string' || !id.startsWith(asyncPrefix)) return null;
  try {
    const identity = JSON.parse(id.slice(asyncPrefix.length));
    if (Array.isArray(identity) && identity.length === 3 && identity.every(value => typeof value === 'string' && value))
      return { threadId: identity[0], turnId: identity[1], itemId: identity[2] };
  } catch { /* Legacy IDs that do not match the native identity are rejected. */ }
  return null;
}

export function mergeAgentQuestion(previous, next) {
  if (previous?.type !== 'agentMessage' || next.type !== 'agentMessage' || previous.delivery !== 'async') return next;
  if (next.delivery != null && next.delivery !== 'async') return next;
  return { ...next, delivery: 'async', questions: next.questions?.length ? next.questions : previous.questions };
}

export function preserveAsyncQuestions(previous, current) {
  if (!previous || previous.id !== current.id) return current;
  const cached = new Map();
  for (const turn of previous.turns || []) {
    const items = (turn.items || []).filter(item => item.type === 'agentMessage' && item.delivery === 'async' && item.questions?.length);
    if (items.length) cached.set(turn.id, new Map(items.map(item => [item.id, item])));
  }
  if (!cached.size) return current;
  return { ...current, turns: (current.turns || []).map(turn => {
    const old = cached.get(turn.id);
    return old ? { ...turn, items: turn.items.map(item => mergeAgentQuestion(old.get(item.id), item)) } : turn;
  }) };
}

export function latestAsyncQuestion(thread, answered) {
  for (let i = thread.turns.length - 1; i >= 0; i--) {
    const turn = thread.turns[i];
    for (let j = turn.items.length - 1; j >= 0; j--) {
      const item = turn.items[j];
      if (item.type === 'userMessage') return null;
      if (item.type !== 'agentMessage' || item.delivery !== 'async' || !item.id) continue;
      const groups = questionGroups(item);
      if (!groups.length) continue;
      const id = asyncPrefix + JSON.stringify([thread.id, turn.id, item.id]);
      if (id === answered) return null;
      const submit = groups.length === 1 ? groups[0].options.length : 0;
      const fields = groups.map(group => ({ label: group.title, value: '', type: 'text',
        required: true, options: group.options, allowCustom: true }));
      const clientRequestId = 'codex-answer-' + createHash('sha256').update(id).digest('hex');
      return { id, kind: 'question', source: 'async-message', clientRequestId, text: groups.map(group => group.title).join('\n'),
        native: { turnId: turn.id, itemId: item.id }, fields, submitOnly: true,
        buttons: [{ n: submit, role: 'submit', label: '提交回答' }, { n: submit + 1, role: 'skip', label: '跳过' }] };
    }
  }
  return null;
}

export function asyncQuestionAnswer(question, { n, fields }) {
  if (question.buttons.find(button => button.n === n)?.role === 'submit')
    return indexedAnswers(fields, question.fields).map((value, index) => question.fields.length === 1
      ? value.trim() : `${question.fields[index].label}：${value.trim()}`).join('\n');
  const selected = question.fields.length === 1 && question.fields[0].options[n];
  if (Number.isInteger(n) && n >= 0 && selected) return selected.value;
  throw new Error('问题选项已变化');
}
