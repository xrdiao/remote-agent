function questionGroups(item) {
  return Array.isArray(item.questions) ? item.questions.flatMap(row => {
    const title = row?.title || row?.question;
    if (typeof title !== 'string' || !title.trim()) return [];
    const options = Array.isArray(row.options) ? row.options.flatMap(option => {
      const label = typeof option === 'string' ? option : option?.label || option?.title;
      return typeof label === 'string' && label.trim() ? [label] : [];
    }) : [];
    return [{ title, options }];
  }) : [];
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
      const id = 'async-message:' + JSON.stringify([thread.id, turn.id, item.id]);
      if (id === answered) return null;
      const choices = groups.length === 1 ? groups[0].options : [];
      const fields = groups.flatMap(group => groups.length > 1 && group.options.length ? [
        { label: group.title, value: '', type: 'text', options: group.options.map(label => ({ value: label, label })) },
        { label: '其他回答', value: '', type: 'text' },
      ] : [{ label: group.title, value: '', type: 'text' }]);
      return { id, kind: 'question', text: groups.map(group => group.title).join('\n'), fields, submitOnly: true,
        buttons: [...choices.map(label => ({ label })), { label: 'Send' }] };
    }
  }
  return null;
}

export function asyncQuestionAnswer(question, { n, fields }) {
  if (!Number.isInteger(n) || !question.buttons[n]) throw new Error('问题选项已变化');
  if (n < question.buttons.length - 1) return question.buttons[n].label;
  const answerAt = index => {
    const value = Array.isArray(fields) && fields.find(row => row?.n === index)?.value;
    return typeof value === 'string' ? value.trim() : '';
  };
  const answers = [];
  for (let index = 0; index < question.fields.length; index++) {
    const field = question.fields[index];
    let value = answerAt(index);
    if (field.options) {
      const custom = answerAt(++index);
      value = custom || field.options.find(option => option.value === value)?.value;
    }
    if (!value) throw new Error('请完成所有问题后再发送');
    answers.push(question.fields.length === 1 ? value : `${field.label}：${value}`);
  }
  return answers.join('\n');
}
