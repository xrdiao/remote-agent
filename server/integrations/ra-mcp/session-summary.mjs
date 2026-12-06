const MAX_EXCERPT = 360;

function excerpt(message) {
  if (!message) return null;
  const text = message.text.trim().replace(/\s+/g, ' ');
  const truncated = text.length > MAX_EXCERPT || message.text_truncated === true;
  return { text: text.slice(0, MAX_EXCERPT).toWellFormed(), truncated,
    ...(message.id && { id: message.id }) };
}

export function summarizeSession(address, history, observation = {}) {
  const { messages = [] } = history;
  const latest = role => messages.findLast(row => row.role === role && typeof row.text === 'string' && row.text.trim());
  return { app: address.app, thread_id: history.thread_id, window_id: history.window_id ?? address.window_id ?? null,
    ...(history.transport && { transport: history.transport }), workspace: observation.workspace ?? address.project_path ?? null,
    model: observation.model || null, busy: history.busy ?? null, waiting: history.waiting ?? observation.waiting ?? null,
    changed_files: Number.isSafeInteger(observation.changedFiles) ? observation.changedFiles : null,
    history_status: history.history_status || 'available', last_user_goal: excerpt(latest('user')),
    last_assistant_conclusion: excerpt(latest('assistant')) };
}

