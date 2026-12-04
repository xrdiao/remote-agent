import { helpersCall } from '../../page/build.mjs';
import { compatibilitySnapshot, warnCompatibility } from '../compatibility.mjs';

export async function observeDesktopCompatibility(source, app, outcome) {
  const transport = app + ':cdp';
  let data;
  try {
    data = await source.cdp.evaluate(helpersCall(`agentCompatibility(${JSON.stringify(app)})`), { timeout: 3000 });
  } catch { /* A slow or unavailable renderer is not evidence of a removed method. */ }
  if (outcome?.code === 'native_compatibility_api_missing') {
    const unsupported = { status: 'unsupported', reason: 'native_interface_missing', interface: '@exa/chat-client' };
    data = { versions: data?.versions, actions: Object.fromEntries([
      'list_sessions', 'read_history', 'create_session', 'send', 'cancel', 'approve', 'question', 'read_settings',
      'write_settings', 'manage_session', 'queue', 'steer',
    ].map(action => [action, unsupported])) };
  }
  const snapshot = compatibilitySnapshot(app, transport, data || { reason: 'native_renderer_not_observed' });
  source.compatibilityWarning = warnCompatibility(app, snapshot, source.compatibilityWarning);
  return snapshot;
}
