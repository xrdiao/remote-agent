import { agentDefinitions } from '../agents/definitions.mjs';
import { boundedAcpDiagnostic } from '../agent/native-process-diagnostics.mjs';

const actionCapabilities = {
  list_sessions: 'listSessions', read_history: 'readSession', create_session: 'createSession',
  send: 'send', steer: 'steer', queue: ['nativeQueue', 'raQueue'], cancel: 'exactCancel',
  approve: 'permissionApproval', question: 'question', read_settings: 'readSettings',
  write_settings: 'updateSettings', manage_session: 'manageSession',
};
const versionFields = ['application', 'base', 'extension', 'sdk', 'cli', 'bundled_cli'];
const states = new Set(['supported', 'degraded', 'unsupported']);

// Evidence is scoped to the actions actually exercised. A newer version can
// still expose the same working interfaces.
const verifiedVersions = {
  'claude:agent-sdk': [{ versions: { sdk: '0.3.334', cli: '2.1.334' }, actions: ['cancel'],
    evidence: 'docs/refactor/native-driver-progress.md#claude-sdk-应答与执行证据分离' }],
  'cursor:acp': [{ versions: { cli: '2.0.9' },
    actions: ['list_sessions', 'read_history', 'create_session', 'send', 'cancel', 'approve', 'read_settings', 'write_settings'],
    evidence: 'docs/refactor/backend-unification-probe.md#grok-build-33225-与-cli-209' }],
  'devin:acp': [{ versions: { cli: '3000.16.16' },
    actions: ['list_sessions', 'read_history', 'create_session', 'send', 'cancel', 'approve', 'read_settings', 'write_settings'],
    evidence: 'docs/refactor/backend-unification-probe.md#devin-desktop-31616-与已登录-cli-30001616' }],
  'agy:desktop': [{ versions: { application: '2.38.0' },
    actions: ['list_sessions', 'read_history', 'send', 'cancel', 'approve', 'read_settings', 'write_settings', 'manage_session'],
    evidence: 'docs/refactor/backend-unification-probe.md#antigravity-桌面候选驱动复验' }],
  'agy:acp': [{ versions: { cli: '1.5.23' }, actions: ['list_sessions', 'create_session', 'send', 'read_settings', 'write_settings'],
    evidence: 'docs/refactor/agy-integration.md#acp-v1-观察' }],
};
const versionPattern = /^\d+\.\d+\.\d+(?:[-+.][\da-zA-Z.-]+)?$/;
export const nativeVersion = value => typeof value === 'string' && value.length <= 64 && versionPattern.test(value) ? value : null;

export function interfaceMethod(owner, method, label = method) {
  return owner == null ? { status: 'degraded', reason: 'native_interface_not_observed' }
    : typeof owner[method] === 'function' ? { status: 'supported', reason: 'native_interface_present' }
      : { status: 'unsupported', reason: 'native_interface_missing', interface: label };
}

export function compatibilitySnapshot(app, transport, {
  versions = {}, actions = {}, reason = 'native_interface_not_observed', acpDiagnostic,
} = {}) {
  const capabilities = agentDefinitions[app]?.task?.capabilities || {};
  const version = Object.fromEntries(versionFields.filter(key => Object.hasOwn(versions, key))
    .map(key => [key, nativeVersion(versions[key])]));
  const observedVersion = Object.values(version).some(Boolean);
  const verified = verifiedVersions[transport]?.find(item =>
    Object.entries(item.versions).every(([key, value]) => version[key] === value));
  const status = verified ? 'verified' : observedVersion ? 'unverified' : 'unavailable';
  const result = Object.fromEntries(Object.entries(actionCapabilities).map(([action, keys]) => {
    const value = actions[action];
    const available = [keys].flat().some(key => capabilities[key] === true);
    if (!available) return [action, { status: 'unsupported', reason: 'not_implemented_for_app' }];
    if (states.has(value?.status)) {
      const safeReason = /^[a-z0-9_]{1,64}$/.test(value.reason) ? value.reason : reason;
      const name = value.interface;
      return [action, { status: value.status, reason: safeReason,
        ...(typeof name === 'string' && /^[@\w.: /-]{1,90}$/.test(name) && { interface: name }) }];
    }
    return [action, { status: 'degraded', reason }];
  }));
  return { transport, versions: version, version_status: status,
    version_reason: status === 'verified' ? '' : status === 'unverified' ? '未验证版本' : '原生版本未读到',
    ...(verified && { verified_actions: verified.actions, verification_evidence: verified.evidence }),
    observed_at: Date.now(), actions: result,
    ...(acpDiagnostic && { acp_diagnostics: boundedAcpDiagnostic(acpDiagnostic) }) };
}

export function compatibilityReport(app, snapshots) {
  const transports = snapshots.filter(Boolean);
  if (!transports.length) transports.push(compatibilitySnapshot(app, null, { reason: 'native_runtime_not_observed' }));
  const actions = Object.fromEntries(Object.keys(actionCapabilities).map(action => {
    const values = transports.map(row => row.actions[action]);
    const statuses = new Set(values.map(row => row.status));
    return [action, statuses.size === 1 ? values[0]
      : { status: 'degraded', reason: 'native_transport_capabilities_differ' }];
  }));
  return { actions, transports };
}

export function warnCompatibility(app, snapshot, previous = '', logger = console.warn) {
  const actions = Object.entries(snapshot.actions).filter(([, action]) =>
    action.status === 'unsupported' && action.reason !== 'not_implemented_for_app'
    || action.status === 'degraded' && action.reason === 'native_interface_changed');
  const issues = [
    ...(snapshot.version_status === 'unverified' ? [snapshot.version_reason] : []),
    ...actions.map(([name, value]) => name + '=' + value.reason + (value.interface ? ' (' + value.interface + ')' : '')),
  ];
  if (!issues.length) return '';
  const message = `[native-compatibility:${app}:${snapshot.transport}] ${JSON.stringify(snapshot.versions)} ${issues.join(', ')}`;
  if (previous !== message) logger(message);
  return message;
}

export function createCompatibilityTracker(app, transport) {
  const data = { versions: {}, actions: {} };
  const observations = new Map();
  let snapshot, warning;
  function update({ versions, actions } = {}) {
    const next = { versions: { ...data.versions, ...versions }, actions: { ...data.actions, ...actions } };
    if (snapshot && JSON.stringify(data) === JSON.stringify(next)) return;
    Object.assign(data, next);
    snapshot = compatibilitySnapshot(app, transport, data);
    warning = warnCompatibility(app, snapshot, warning);
  }
  const publish = action => {
    const values = [...observations.get(action).values()];
    const result = values.find(value => value.status === 'unsupported')
      || values.find(value => value.status === 'degraded') || values[0];
    update({ actions: { [action]: result } });
  };
  return {
    update,
    clear(action, name) {
      if (observations.get(action)?.delete(name)) publish(action);
    },
    observe(action, name, status) {
      const reason = status === 'supported' ? 'native_interface_present'
        : status === 'unsupported' ? 'native_interface_missing' : 'native_interface_changed';
      if (!observations.has(action)) observations.set(action, new Map());
      const interfaces = observations.get(action);
      interfaces.set(name, { status, reason, interface: name });
      publish(action);
    },
    snapshot: () => snapshot,
  };
}
