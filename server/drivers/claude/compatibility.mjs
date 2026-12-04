import { createCompatibilityTracker, interfaceMethod, nativeVersion } from '../compatibility.mjs';

const sdkActions = {
  list_sessions: 'listSessions', read_history: 'getSessionMessages',
  create_session: 'query', send: 'query', manage_session: 'renameSession',
};

export function claudeSdkCompatibility() {
  const tracker = createCompatibilityTracker('claude', 'claude:agent-sdk');
  let frameVersion;
  return {
    snapshot: tracker.snapshot,
    runtime(report, cli) {
      const actions = Object.fromEntries(Object.entries(sdkActions).map(([action, method]) =>
        [action, report.missingApis?.includes(method) ? interfaceMethod({}, method) : interfaceMethod(report.sdk, method)]));
      if (report.sdk && typeof report.sdk.renameSession !== 'function'
          && ['archiveSession', 'deleteSession'].some(method => typeof report.sdk[method] === 'function'))
        actions.manage_session = { status: 'degraded', reason: 'native_interface_changed', interface: 'renameSession' };
      tracker.update({ versions: { sdk: report.version, bundled_cli: report.bundledCliVersion, cli: frameVersion || cli }, actions });
    },
    query(query) {
      const writeMethod = ['setModel', 'setPermissionMode'].find(method => typeof query?.[method] !== 'function') || 'setModel';
      const readMethod = ['initializationResult', 'getSettings'].find(method => typeof query?.[method] !== 'function') || 'getSettings';
      tracker.update({ actions: {
        read_settings: interfaceMethod(query, readMethod),
        write_settings: interfaceMethod(query, writeMethod),
      } });
    },
    init(frame, query) {
      frameVersion = nativeVersion(frame.claude_code_version) || frameVersion;
      if (frameVersion) tracker.update({ versions: { cli: frameVersion } });
      const flags = Array.isArray(frame.capabilities) ? frame.capabilities : [];
      if (flags.includes('interrupt_receipt_v1') && typeof query.interrupt === 'function')
        tracker.observe('cancel', 'interrupt', 'supported');
      else if (typeof query.close === 'function')
        tracker.update({ actions: { cancel: { status: 'degraded', reason: 'native_interrupt_receipt_unavailable' } } });
      else tracker.observe('cancel', 'close', 'unsupported');
      if (flags.includes('msg_lifecycle_v1') && flags.includes('request_marker_lists_v1'))
        tracker.observe('steer', 'msg_lifecycle_v1', 'supported');
    },
    request(name) {
      tracker.observe(name === 'AskUserQuestion' ? 'question' : 'approve', 'canUseTool', 'supported');
    },
  };
}
