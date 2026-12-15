import { timing } from '../../task-timing.mjs';
import { isAbortedOpenCodeRequest, openCodeMessageAborted, openCodeTurnErrorCode } from './requests.mjs';
import { readOpenCodeTaskCancellation } from './task-cancellation.mjs';
import { openCodeToolRejection } from './questions.mjs';

const str = value => value == null ? '' : String(value);

function sessionActivity(statuses, threadId) {
  if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)) return;
  if (!Object.hasOwn(statuses, threadId)) return 'idle';
  const status = statuses[threadId]?.type;
  if (status === 'idle') return 'idle';
  if (status === 'busy' || status === 'retry') return 'active';
}

function turnHistory(rows, threadId, messageId, sessionScoped = false) {
  // Older OpenCode REST history can omit sessionID. Only the thread-scoped
  // read can use the binding in its place, and an explicit mismatch is excluded.
  const belongs = item => item?.info && !item.info.synthetic
    && (item.info.sessionID === threadId || (sessionScoped && item.info.sessionID === undefined));
  const index = rows.findIndex(item => str(item?.info?.id) === str(messageId));
  const user = rows[index];
  const latest = rows.findLast(item => item?.info?.role === 'user' && belongs(item))?.info.id;
  const replies = user?.info?.role === 'user' && belongs(user) ? rows.slice(index + 1)
    .filter(item => item?.info?.role === 'assistant' && belongs(item) && item.info.parentID === user.info.id) : [];
  const reply = replies.at(-1);
  return { user, latest, replies, reply, current: !!latest && latest === messageId,
    exactCompletion: !reply?.info.error && ['stop', 'end-turn', 'completed'].includes(reply?.info.finish),
    exactFailure: !!reply?.info.error && reply.info.error.name !== 'MessageAbortedError'
      && Number.isFinite(reply.info.time?.completed) && reply.info.time.completed > 0 };
}

export async function readOpenCodeNativeTurn(driver, binding, messageId, options) {
  const root = binding.projectPath, threadId = binding.threadId;
  const [messages, statuses, permissions, questions] = await Promise.all([
    driver.session.readHistory(binding, { ...options, raw: true }),
    driver.session.readStatus(root, options),
    driver.control.readRequests(root, 'permission', options),
    driver.control.readRequests(root, 'question', options),
  ]);
  if (![messages, permissions, questions].every(Array.isArray)) return;
  const requests = [permissions, questions].map(rows => rows.filter(entry => (entry?.sessionID || entry?.sessionId) === threadId
    && !isAbortedOpenCodeRequest(entry, messages, threadId)));
  return { ...turnHistory(messages, threadId, messageId, true), activity: sessionActivity(statuses, threadId), requests };
}

export async function readOpenCodeDispatchStatus(driver, binding, options) {
  const root = binding.projectPath;
  const [statuses, permissions, questions] = await Promise.all([
    driver.session.readStatus(root, options),
    driver.control.readRequests(root, 'permission', options),
    driver.control.readRequests(root, 'question', options),
  ]);
  if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)
      || !Array.isArray(permissions) || !Array.isArray(questions)) return;
  const thread = binding.threadId;
  if ([...permissions, ...questions].some(request => (request.sessionID || request.sessionId) === thread))
    return 'active';
  return sessionActivity(statuses, thread);
}

export async function readOpenCodeTaskProgress(openCode, driver, binding, row, args, readPreview, sameProject,
  signal = AbortSignal.timeout(timing('opencode_progress'))) {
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
    const turn = turnHistory(rows, row.threadId, args.after_message_id);
    const { user, replies, reply } = turn;
    const userParts = user?.parts instanceof Map ? [...user.parts.values()] : user?.parts || [];
    if (user?.info?.role !== 'user' || user.info.synthetic || user.info.sessionID !== row.threadId
        || args.expected_opencode_prompt && userParts.filter(part => part.type === 'text' && !part.synthetic)
          .map(part => part.text || '').join('\n') !== args.expected_prompt) return result;
    result.assistantAfter = replies.length !== 0;
    result.statusKnown = !!openCode.connected;
    const session = openCode.sessions.get(row.threadId);
    if (session?.id === row.threadId && await sameProject(session.directory, row.workspace)) {
      result.lastUserMessageId = str(turn.latest);
      result.currentTurn = turn.current;
      const tail = result.currentTurn ? replies : [];
      const parts = reply?.parts instanceof Map ? [...reply.parts.values()] : reply?.parts || [];
      result.last = parts.filter(part => part.type === 'text').map(part => part.text || '').join('\n').slice(0, 16000);
      const aborted = openCodeMessageAborted(reply?.info);
      const rejected = turn.current && openCodeToolRejection(user, reply, row.threadId);
      if (aborted || rejected) {
        const native = await readOpenCodeNativeTurn(driver, binding, args.after_message_id, { signal, query: { limit: 80 } });
        const sameReply = native?.reply?.info.id === reply.info.id;
        const clear = sameReply && (!native.current || native.activity === 'idle' && native.requests.every(rows => rows.length === 0));
        if (clear && aborted && openCodeMessageAborted(native.reply.info)) {
          return { ...result, statusKnown: true, busy: false, waiting: '', completed: false, cancelled: true,
            exactCancellation: true, lastUserMessageId: user.info.id, resultId: reply.info.id, reason: 'native_turn_aborted' };
        }
        const rejection = clear && native.current && rejected && openCodeToolRejection(native.user, native.reply, row.threadId);
        if (rejection) {
          return { ...result, statusKnown: true, busy: false, waiting: '', completed: false, exactFailure: true,
            resultId: reply.info.id, error: rejection.error, toolRejection: rejection,
            reason: 'native_' + rejection.kind + '_rejected' };
        }
        // Wait for the native transcript and status/requests to agree.
        if (native?.activity === 'active' || native?.requests.some(rows => rows.length)) result.busy = true;
      }
      result.exactCompletion = turn.exactCompletion;
      result.exactFailure = turn.exactFailure;
      if (result.exactCompletion || result.exactFailure) result.resultId = reply.info.id;
      result.exactActive = openCode.connected && result.currentTurn && result.busy;
      const status = openCode.statuses?.get(row.threadId);
      if (result.exactActive && status?.type === 'retry') {
        result.reason = /model (?:is )?unavailable/i.test(status.message ?? '')
          ? 'native_model_unavailable_retry' : 'native_provider_retry';
      }
      if (result.exactCompletion || result.exactFailure) result.lastUserMessageId = user.info.id;
      result.completed = turn.exactCompletion;
      const {providerID, modelID} = reply?.info ?? {};
      if (turn.exactCompletion && providerID && modelID)
        result.modelEvidence = { actual_model: providerID + '/' + modelID, source: 'opencode_assistant' };
      if (result.exactFailure) {
        result.error = str(reply.info.error.data?.message || reply.info.error.name || 'native_turn_failed');
        result.errorCode = openCodeTurnErrorCode(reply.info.error);
      }
      if (!result.currentTurn && (result.exactCompletion || result.exactFailure)) {
        result.busy = false;
        result.waiting = '';
        return result;
      }
      const requests = [
        ...[...openCode.questions.values()].map(request => ({ kind: 'question', request })),
        ...[...openCode.permissions.values()].map(request => ({ kind: 'permission', request })),
      ].filter(item => str(item.request?.sessionID) === str(row.threadId)
        && !isAbortedOpenCodeRequest(item.request, rows, row.threadId));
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
