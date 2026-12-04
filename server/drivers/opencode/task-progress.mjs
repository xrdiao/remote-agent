import { timing } from '../../task-timing.mjs';
import { isAbortedOpenCodeRequest } from './requests.mjs';
import { readOpenCodeTaskCancellation } from './task-cancellation.mjs';
import { openCodeQuestionRejection, openCodePermissionRejection } from '../../integrations/ra-mcp/questions.mjs';

const str = value => value == null ? '' : String(value);

export async function readOpenCodeDispatchStatus(driver, binding, options) {
  const root = binding.projectPath;
  const [statuses, permissions, questions] = await Promise.all([
    driver.session.readStatus(root, options),
    driver.control.readRequests(root, 'permission', options),
    driver.control.readRequests(root, 'question', options),
  ]);
  if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)
      || !Array.isArray(permissions) || !Array.isArray(questions)) return;
  const thread = binding.threadId, status = statuses[thread]?.type;
  if ([...permissions, ...questions].some(request => (request.sessionID || request.sessionId) === thread)
      || status === 'busy' || status === 'retry') return 'active';
  if (!Object.hasOwn(statuses, thread) || status === 'idle') return 'idle';
}

export async function readOpenCodeTaskProgress(openCode, row, args, readPreview, sameProject, signal = AbortSignal.timeout(timing('opencode_progress'))) {
  if (args.expected_opencode_cancel) {
    return readOpenCodeTaskCancellation(openCode.client, row, args, signal, sameProject);
  }
  if (args.expected_opencode_creation) {
    const client = openCode.client;
    const query = { directory:row.workspace, signal }, sessionPath = '/session/' + encodeURIComponent(row.threadId);
    const [session, messages, statuses, permissions, questions] = await Promise.all([
      client.request(sessionPath, query), client.request(sessionPath + '/message', query),
      client.request('/session/status', query), client.request('/permission', query), client.request('/question', query),
    ]);
    const clear = session.id === row.threadId && await sameProject(session.directory, row.workspace)
      && Array.isArray(messages) && messages.length === 0 && statuses && !Array.isArray(statuses)
      && (!statuses[row.threadId] || statuses[row.threadId].type === 'idle')
      && [permissions, questions].every(requests => Array.isArray(requests)
        && !requests.some(request => request.sessionID === row.threadId));
    return { available:true, ...(clear ? { notSubmitted:true } : {}) };
  }
  const result = await readPreview();
  if (!result.available || !args.after_message_id) return result;
  try {
    const current = openCode.chat(row.threadId, { rows: [], tools: new Set(), children: false });
    result.busy = !!current.busy;
    result.waiting = str(current.waiting);
    const rows = openCode.messageRows(row.threadId) || [];
    const at = rows.findIndex(item => str(item.info?.id) === str(args.after_message_id));
    const user = rows[at], userParts = user?.parts instanceof Map ? [...user.parts.values()] : user?.parts || [];
    if (user?.info?.role !== 'user' || user.info.synthetic || user.info.sessionID !== row.threadId
        || args.expected_opencode_prompt && userParts.filter(part => part.type === 'text' && !part.synthetic)
          .map(part => part.text || '').join('\n') !== args.expected_prompt) return result;
    const replies = rows.slice(at + 1).filter(item => item.info?.role === 'assistant'
      && item.info.sessionID === row.threadId && item.info.parentID === user.info.id && !item.info.synthetic);
    result.assistantAfter = replies.length !== 0;
    result.statusKnown = !!openCode.connected;
    const session = openCode.sessions.get(row.threadId);
    if (session?.id === row.threadId && await sameProject(session.directory, row.workspace)) {
      const lastUser = rows.findLast(item => item.info?.role === 'user' && !item.info.synthetic
        && item.info.sessionID === row.threadId);
      result.lastUserMessageId = str(lastUser?.info?.id);
      result.currentTurn = at >= 0 && lastUser?.info?.id === args.after_message_id;
      const tail = result.currentTurn ? replies : [];
      const reply = replies.at(-1);
      result.exactCompletion = !reply?.info?.error && ['stop', 'end-turn', 'completed'].includes(reply?.info?.finish);
      result.exactFailure = !!reply?.info?.error && Number.isFinite(reply.info.time?.completed);
      if (result.exactCompletion || result.exactFailure) result.resultId = reply.info.id;
      result.exactActive = openCode.connected && result.currentTurn && result.busy;
      if (result.exactCompletion || result.exactFailure) result.lastUserMessageId = user.info.id;
      const parts = reply?.parts instanceof Map ? [...reply.parts.values()] : reply?.parts || [];
      result.last = parts.filter(part => part.type === 'text').map(part => part.text || '').join('\n').slice(0, 16000);
      result.completed = ['stop', 'end-turn', 'completed'].includes(reply?.info?.finish) && !reply?.info?.error;
      result.cancelled = reply?.info?.sessionID === row.threadId && reply.info.parentID === args.after_message_id
        && reply.info.error?.name === 'MessageAbortedError' && reply.info.error?.data?.message === 'Aborted'
        && Number.isFinite(reply.info.time?.completed) && reply.info.time.completed > 0;
      result.exactCancellation = result.cancelled;
      if (!result.currentTurn && (result.exactCompletion || result.exactFailure)) {
        result.busy = false;
        result.waiting = '';
        result.statusKnown = openCode.connected;
        return { ...result, completed:result.exactCompletion,
          ...(result.exactFailure ? { error:reply.info.error.data?.message || reply.info.error.name,
            run:{ id:user.info.id, status:'error' } } : {}) };
      }
      if (reply?.info?.error) {
        result.error = str(reply.info.error.data?.message || reply.info.error.name || 'native_turn_failed');
        result.run = { id: args.after_message_id, status: 'error' };
      }
      const requests = [
        ...[...openCode.questions.values()].map(request => ({ kind: 'question', request })),
        ...[...openCode.permissions.values()].map(request => ({ kind: 'permission', request })),
      ].filter(item => str(item.request?.sessionID) === str(row.threadId)
        && !isAbortedOpenCodeRequest(item.request, rows, row.threadId));
      const status = openCode.statuses.get(row.threadId);
      const rejectionState = { messages: rows, sessionID: row.threadId, receipt: args.after_message_id,
        idle: openCode.connected && !result.busy && !result.waiting && requests.length === 0 && (!status || status.type === 'idle') };
      result.questionRejection = openCodeQuestionRejection(rejectionState);
      result.permissionRejection = openCodePermissionRejection(rejectionState);
      if (result.questionRejection) result.reason = 'native_question_rejected_without_terminal_reply';
      if (result.permissionRejection) result.reason = 'native_permission_rejected_without_terminal_reply';
      if (requests.length === 1) {
        const { kind, request } = requests[0];
        const { messageID, callID } = request.tool || {};
        const assistant = messageID && callID && tail.find(message => message.info.id === messageID);
        const parts = assistant?.parts instanceof Map ? [...assistant.parts.values()] : assistant?.parts || [];
        const calls = parts.filter(part => part.type === 'tool' && part.callID === callID);
        if (openCode.connected && calls.length === 1 && calls[0].messageID === messageID
            && calls[0].sessionID === row.threadId && ['pending', 'running'].includes(calls[0].state?.status))
          result.approvalEvidence = { id: request.id, kind, messageId: user.info.id, toolUseId: callID };
        result.waitingRequest = {
          kind,
          id: str(request.id),
          ...(kind === 'question'
            ? { questions: Array.isArray(request.questions) ? request.questions : [] }
            : { permission: str(request.permission),
                patterns: Array.isArray(request.patterns) ? request.patterns : [] }),
        };
      }
    }
  } catch { result.assistantAfter = false; }
  return result;
}
