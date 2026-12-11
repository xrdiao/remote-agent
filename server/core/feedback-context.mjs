const recent = new Map();
const caller = (device, principal) => JSON.stringify([device, principal]);

export function rememberFeedbackContext(device, principal, action, details = {}) {
  if (['feedback', 'describe', 'pull_events', 'list_event_subscriptions', 'update_event_subscription'].includes(action)
      || typeof action !== 'string' || !device || !principal) return;
  const key = caller(device, principal);
  const history = recent.get(key) ?? [];
  recent.delete(key);
  recent.set(key, [{
    action, at: Date.now(),
    ...Object.fromEntries(['operation_id', 'task_id', 'state', 'error', 'computer_id', 'build']
      .filter(field => typeof details[field] === 'string').map(field => [field, details[field]])),
  }, ...history].slice(0, 5));
  if (recent.size > 512) recent.delete(recent.keys().next().value);
}

export const recentFeedbackContext = (device, principal) => recent.get(caller(device, principal)) ?? [];
