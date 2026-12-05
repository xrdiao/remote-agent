import { createCompatibilityTracker } from '../compatibility.mjs';

const sessionId = value => typeof value?.id === 'string';
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const list = value => Array.isArray(value);
const reads = {
  '/experimental/session': ['list_sessions', value => list(value) && value.every(row =>
    sessionId(row) && typeof row.directory === 'string' && object(row.time))],
  '/config/providers': ['read_settings', value => Array.isArray(value?.providers)
    && value.providers.every(row => typeof row?.id === 'string' && object(row.models))],
};
const writes = {
  '/prompt_async': 'send', '/abort': 'cancel',
};
const scopeRoutes = {
  '/session/status': ['send', 'cancel'], '/permission': ['approve'], '/question': ['question'],
  '/global/event': ['send', 'cancel', 'approve', 'question'],
};

export function openCodeApiCompatibility() {
  const tracker = createCompatibilityTracker('opencode', 'opencode:api');
  const degradedRead = new Set();
  const record = (action, route, value, status, valid = () => true) => {
    if (status === 404 || status === 405 || status === 501)
      tracker.observe(action, route, 'unsupported');
    else if (status === undefined)
      tracker.observe(action, route, valid(value) ? 'supported' : 'degraded');
  };
  return {
    snapshot: tracker.snapshot,
    observe(method, route, value, status, raw = false) {
      if (method === 'GET' && route === '/global/health' && status === undefined) {
        tracker.update({ versions: { application: value?.version } });
        if (value?.healthy !== true) tracker.observe('list_sessions', route, 'degraded');
        else tracker.clear('list_sessions', route);
        return;
      }
      if (method === 'GET' && Object.hasOwn(reads, route) && (!raw || status !== undefined)) {
        const [action, valid] = reads[route];
        record(action, route, value, status, valid);
        return;
      }
      if (method === 'GET' && Object.hasOwn(scopeRoutes, route)) {
        const missing = [404, 405, 501].includes(status);
        const changed = status === undefined && (
          route === '/session/status' ? !object(value)
            : route === '/global/event' ? !String(value?.headers?.get('content-type')).includes('text/event-stream') : !list(value));
        if (missing || changed) {
          degradedRead.add(route);
          for (const action of scopeRoutes[route]) tracker.observe(action, route, missing ? 'unsupported' : 'degraded');
        } else if (status === undefined && degradedRead.delete(route)) {
          // Clear an earlier read-side finding. A healthy read alone does not
          // prove that the corresponding mutation is available.
          for (const action of scopeRoutes[route]) tracker.clear(action, route);
        }
        return;
      }
      if (method === 'GET' && /^\/session\/[^/]+\/message$/.test(route) && !raw && status !== 404) {
        record('read_history', '/session/:id/message', value, status, list);
        return;
      }
      if (method === 'POST' && route === '/session') {
        record('create_session', route, value, status, sessionId);
        return;
      }
      const session = /^\/session\/[^/]+(\/[^/]+)?$/.exec(route);
      const answer = /^\/(permission|question)\/[^/]+\/(reply|reject)$/.exec(route);
      const action = method === 'POST'
        ? (session && Object.hasOwn(writes, session[1]) ? writes[session[1]] : answer && (answer[1] === 'permission' ? 'approve' : 'question'))
        : method === 'PATCH' && session && !session[1] ? 'manage_session' : null;
      // A scoped 404 can mean that the particular session or pending request retired.
      if (action && status !== 404) record(action, answer ? '/' + answer[1] + '/:id/' + answer[2]
        : '/session/:id' + (session[1] || ''), value, status);
    },
  };
}
