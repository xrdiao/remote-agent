import { helpersCall } from '../../page/build.mjs';

export function callCodexWindow(call, id, method, selector, value) {
  const args = [id, selector, value].map(arg => JSON.stringify(arg) ?? 'undefined').join(', ');
  return call(method + "('codex', " + args + ')');
}

// Window calls retain the carrier's CDP and verified binding. A mounted
// composer and a Fusion-owned thread use different native WebView interfaces.
export function submitCodexNative({ state, backend, composer, call, id, value }) {
  if (backend) return state.send(...backend);
  if (composer) {
    const { cdp, args } = composer;
    return cdp.evaluate(helpersCall('submitCodexMessage(' + args.map(arg => JSON.stringify(arg) ?? 'undefined').join(', ') + ')'));
  }
  return callCodexWindow(call, id, 'nativeSessionAction', 'send', value);
}

export function cancelCodexNative({ backend, id, turnId, continueQueue = false, call, value }) {
  if (backend) return continueQueue ? backend.cancelTurn(id, turnId) : backend.stop(id, turnId);
  return callCodexWindow(call, id, 'nativeSessionAction', 'stop', value);
}

export function answerCodexNative({ backend, args, call, id, kind, value }) {
  if (backend) return backend.answer(...args);
  if (kind) return callCodexWindow(call, id, 'nativeSessionAction', kind, value);
  return call('codexRequestAction(' + args.map(arg => JSON.stringify(arg)).join(', ') + ')');
}

export function updateCodexNativeSettings({ client, id, settings, options, call, action, value }) {
  if (client) return client.request('thread/settings/update', { threadId: id, ...settings }, options);
  return callCodexWindow(call, id, 'nativeSessionAction', action, value);
}
