import { isAbortedOpenCodeRequest } from './requests.mjs';

const finished = new Set(['stop', 'end-turn', 'completed']);
const terminalTool = new Set(['completed', 'error']);
const timestamp = value => Number.isFinite(value) && value > 0;

export function isOpenCodeTaskCancellation(row) {
  return row.app === 'opencode' && (row.cancel_requested === true
    || row.state === 'UNKNOWN' && ['native_cancel_requested_unconfirmed', 'native_cancel_confirmation_timeout'].includes(row.note))
    && !!row.cancel_operation_id && !!row.native_message_id && row.native_request_id === row.task_id;
}

export async function readOpenCodeTaskCancellation(client, row, args, signal, sameProject) {
  const { threadId, workspace } = row;
  const query = { directory: workspace, signal };
  const [session, statuses, permissions, questions, { rows }] = await Promise.all([
    client.request('/session/' + encodeURIComponent(threadId), query),
    client.request('/session/status', query),
    client.request('/permission', query),
    client.request('/question', query),
    client.messages(threadId, workspace, undefined, signal),
  ]);
  if (session?.id !== threadId || !await sameProject(session.directory, workspace)
      || !statuses || typeof statuses !== 'object' || Array.isArray(statuses)
      || ![permissions, questions, rows].every(Array.isArray)) return {};

  const messages = rows.filter(item => item.info?.sessionID === threadId && !item.info.synthetic)
    .sort((a, b) => (a.info.time?.created || 0) - (b.info.time?.created || 0) || a.info.id.localeCompare(b.info.id));
  const requests = [...permissions, ...questions].filter(request => (request?.sessionID || request?.sessionId) === threadId
    && !isAbortedOpenCodeRequest(request, messages, threadId));
  const native = statuses[threadId];
  const liveTool = messages.some(item => item.parts?.some(part => part.type === 'tool' && !terminalTool.has(part.state?.status)));
  if (['busy', 'retry'].includes(native?.type) || requests.length || liveTool)
    return { available: true, busy: true, dispatchOccupancy: 'occupied' };

  // OpenCode removes idle sessions from /session/status. That absence only
  // corroborates closure of the exact submitted turn in the transcript.
  if (Object.hasOwn(statuses, threadId) && native?.type !== 'idle') return {};
  const userIndex = messages.findLastIndex(item => item.info.role === 'user');
  const user = messages[userIndex];
  if (user?.info.id !== args.after_message_id || !Array.isArray(user.parts) || !timestamp(user.info.time?.created)
      || user.parts.filter(part => part.type === 'text' && !part.synthetic).map(part => part.text || '').join('\n') !== args.expected_prompt) return {};

  const replies = messages.slice(userIndex + 1).filter(item => item.info.role === 'assistant');
  if (!replies.length || !replies.every(({ info, parts }) => info.parentID === user.info.id && Array.isArray(parts)
      && timestamp(info.time?.created) && info.time.created >= user.info.time.created)) return {};
  if (replies.some(({ info }) => !timestamp(info.time.completed) || info.time.completed < info.time.created))
    return { available: true, busy: true, dispatchOccupancy: 'occupied' };

  const { info, parts } = replies.at(-1);
  const cancelled = info.error?.name === 'MessageAbortedError' && info.error?.data?.message === 'Aborted';
  const completed = !info.error && finished.has(info.finish);
  const failed = !!info.error && !cancelled;
  const clear = args.opencode_cancel_acknowledged && (!info.finish || completed || !!info.error);
  return { available: true, statusKnown: true, currentTurn: true, assistantAfter: true,
    lastUserMessageId: user.info.id, resultId: info.id, last: parts.filter(part => part.type === 'text' && !part.synthetic)
      .map(part => part.text || '').join('\n'),
    completed, exactCompletion: completed, cancelled, exactCancellation: cancelled,
    ...(failed ? { run: { id: user.info.id, status: 'error' }, error: info.error.data?.message || info.error.name } : {}),
    ...(clear ? { dispatchOccupancy: 'clear' } : {}) };
}
