export function submitCodexNative({ state, backend }) {
  return state.send(...backend);
}

export function cancelCodexNative({ backend, id, turnId, continueQueue = false }) {
  return continueQueue ? backend.cancelTurn(id, turnId) : backend.stop(id, turnId);
}

export function answerCodexNative({ backend, args }) {
  return backend.answer(...args);
}

export function updateCodexNativeSettings({ client, id, settings, options }) {
  return client.request('thread/settings/update', { threadId: id, ...settings }, options);
}
