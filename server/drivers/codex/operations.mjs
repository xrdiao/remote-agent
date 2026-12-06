export function submitCodexNative({ state, backend }) {
  return state.send(...backend);
}

export function cancelCodexNative({ backend, id, turnId, continueQueue = false }) {
  return continueQueue ? backend.cancelTurn(id, turnId) : backend.stop(id, turnId);
}

export function answerCodexNative({ backend, threadId, action, ...options }) {
  return backend.answerInteraction(threadId, action, options);
}

export function updateCodexNativeSettings({ client, id, settings, options }) {
  return client.request('thread/settings/update', { threadId: id, ...settings }, options);
}
