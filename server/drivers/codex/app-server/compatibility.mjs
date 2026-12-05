import { createCompatibilityTracker, nativeVersion } from '../../compatibility.mjs';

const id = value => typeof value === 'string' && value.length > 0;
const routes = {
  'thread/list': ['list_sessions', value => Array.isArray(value?.data) && value.data.every(row => id(row?.id))],
  'thread/read': ['read_history', value => id(value?.thread?.id)],
  'thread/start': ['create_session', value => id(value?.thread?.id)],
  'turn/start': ['send', value => id(value?.turn?.id)],
  'turn/steer': ['steer', value => id(value?.turnId || value?.turn?.id)],
  'thread/queue/add': ['queue', value => id(value?.queuedSubmission?.id)],
  'turn/interrupt': ['cancel', () => true],
  'model/list': ['read_settings', value => Array.isArray(value?.data)],
  'thread/settings/update': ['write_settings', () => true],
  'thread/archive': ['manage_session', () => true],
  'thread/name/set': ['manage_session', () => true],
};
const requestActions = {
  'item/commandExecution/requestApproval': 'approve',
  'item/fileChange/requestApproval': 'approve',
  'item/permissions/requestApproval': 'approve',
  'item/tool/requestUserInput': 'question',
};

export function codexProtocolCompatibility() {
  const tracker = createCompatibilityTracker('codex', 'codex:app-server');
  return {
    snapshot: tracker.snapshot,
    response(method, value, error) {
      if (method === 'initialize' && !error) {
        const reported = String(value?.userAgent || '').match(/\bcodex[\w-]*(?:\/|\s)(\d+\.\d+\.\d+[^\s)]*)/i)?.[1];
        tracker.update({ versions: { cli: nativeVersion(value?.serverInfo?.version) || nativeVersion(value?.version) || nativeVersion(reported) } });
        return;
      }
      if (!Object.hasOwn(routes, method)) return;
      const [action, valid] = routes[method];
      if (error && error.code !== -32601) return;
      tracker.observe(action, method, error ? 'unsupported' : valid(value) ? 'supported' : 'degraded');
    },
    request(packet) {
      if (!Object.hasOwn(requestActions, packet.method) || packet.id == null) return;
      tracker.observe(requestActions[packet.method], packet.method,
        id(packet.params?.threadId) && id(packet.params?.turnId) ? 'supported' : 'degraded');
    },
  };
}
