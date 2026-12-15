import { splitWorkerPrompt } from '../../../lib/worker-prompt.mjs';

const MAX_EXCERPT = 360;

// Only collapse an intact Core dispatch appendix. Keep quoted fragments,
// malformed IDs, truncated content and the detailed transcript untouched.
const dispatchText = ' Use ra_mail_send for progress or questions, and ra_mail_read for replies. '
  + 'Before finishing, call ra_worker_result with both IDs, a stable client_request_id, and a brief summary. '
  + 'Use succeeded when the work is done, including work with findings, or failed when unfinished. '
  + 'Recover an uncertain result with operation_status and the original client_request_id.';
const id = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const dispatchHeader = new RegExp('\\n\\nRA dispatch: task_id=' + id + ', dispatch_id=' + id + '[.]$');

export const hasConversationContent = row => row.text?.trim() || row.tool || row.attachments?.length || row.text_truncated;

function workerReply(row, dispatch) {
  const prefix = 'RA_WORKER_RESULT ';
  const line = row.text.trimEnd().split('\n').at(-1);
  if (!line.startsWith(prefix) || line.length > 8192 + prefix.length) return row;
  let report;
  try { report = JSON.parse(line.slice(prefix.length)); } catch { return row; }
  if (report?.task_id !== dispatch.task_id || report.dispatch_id !== dispatch.dispatch_id
      || !['succeeded', 'failed'].includes(report.status) || typeof report.client_request_id !== 'string'
      || report.summary !== undefined && typeof report.summary !== 'string'
      || Object.keys(report).some(key => !['task_id','dispatch_id','client_request_id','status','summary'].includes(key))) return row;
  const body = row.text.slice(0, row.text.lastIndexOf(line)).trimEnd();
  const text = body || report.summary;
  if (!text?.trim()) return row;
  return { ...row, text, worker_status: report.status,
    ...(body && report.summary && report.summary !== body && { worker_summary: report.summary }) };
}

export function conversationMessages(messages) {
  let dispatch;
  return messages.map(row => {
    if (row.role === 'user') dispatch = undefined;
    if (!row.text || row.text_truncated) return row;
    if (dispatch && row.role === 'assistant') return workerReply(row, dispatch);
    if (row.role !== 'user') return row;
    dispatch = splitWorkerPrompt(row.text);
    if (dispatch) return { ...row, text: dispatch.text };
    if (!row.text.endsWith(dispatchText)) return row;
    const content = row.text.slice(0, -dispatchText.length);
    const start = content.search(dispatchHeader);
    return start > 0 ? { ...row, text: content.slice(0, start) } : row;
  }).filter(hasConversationContent);
}

function excerpt(message) {
  if (!message) return null;
  const text = message.text.trim().replace(/\s+/g, ' ');
  const truncated = text.length > MAX_EXCERPT || message.text_truncated === true;
  return { text: text.slice(0, MAX_EXCERPT).toWellFormed(), truncated,
    ...(message.id && { id: message.id }) };
}

export function summarizeSession(address, history, observation = {}) {
  const messages = conversationMessages(history.messages ?? []);
  const latest = role => messages.findLast(row => row.role === role && typeof row.text === 'string' && row.text.trim());
  return { app: address.app, thread_id: history.thread_id, window_id: history.window_id ?? address.window_id ?? null,
    ...(history.transport && { transport: history.transport }), workspace: observation.workspace ?? address.project_path ?? null,
    model: observation.model || null, busy: history.busy ?? null, waiting: history.waiting ?? observation.waiting ?? null,
    changed_files: Number.isSafeInteger(observation.changedFiles) ? observation.changedFiles : null,
    history_status: history.history_status || 'available', last_user_goal: excerpt(latest('user')),
    last_assistant_conclusion: excerpt(latest('assistant')) };
}

