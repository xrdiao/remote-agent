export const sessionRoute = id => '/session/' + encodeURIComponent(id);

// All transports share the native request shape. The callers still own the
// proof required for their RA task, UI operation or peer job.
export function postOpenCodeInput(client, threadId, input, options) {
  const { method, messageId, model, variant, command, commandArgs, parts } = input;
  const effort = variant ? { variant } : {};
  const body = method === 'summarize' ? { ...model, auto: false }
    : method === 'command' ? { messageID: messageId, command, arguments: commandArgs,
      model: model.providerID + '/' + model.modelID, ...effort, parts }
    : { messageID: messageId, ...(model && { model }), ...effort, parts };
  return client.request(sessionRoute(threadId) + '/' + method, { ...options, method: 'POST', body });
}

export function abortOpenCodeTurn(client, threadId, options) {
  return client.request(sessionRoute(threadId) + '/abort', { ...options, method: 'POST' });
}

export function replyOpenCodeRequest(client, request, options) {
  const { kind, id, decision, answers } = request;
  const rejectQuestion = kind === 'question' && decision === 'reject';
  const endpoint = '/' + kind + '/' + encodeURIComponent(id) + (rejectQuestion ? '/reject' : '/reply');
  const body = kind === 'permission' ? { reply: decision } : rejectQuestion ? undefined : { answers };
  return client.request(endpoint, { ...options, method: 'POST', body });
}
