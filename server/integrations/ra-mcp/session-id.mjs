// A selector for the existing native address. All ownership and workspace
// checks still run on the receiving Relay.
const actions = new Set(['send_message', 'read_session', 'submit_task', 'set_session_setting', 'manage_session', 'queue_action']);
const addressFields = ['app', 'thread_id', 'window_id', 'project_path'];
const prefix = 'ras1.';
export const supportsSessionId = action => actions.has(action);
export const sessionIdSchema = { type: 'string', maxLength: 36000, pattern: '^ras1\\.[A-Za-z0-9_-]+$',
  description: 'Stable session_id returned by list_sessions. Use it in place of the native session address.' };

export function projectSessionId(computer, row) {
  const { app, thread_id, window_id, workspace } = row;
  if (typeof app !== 'string' || typeof thread_id !== 'string' || !thread_id
      || typeof workspace !== 'string' || !workspace) return row;
  const value = prefix + Buffer.from(JSON.stringify([computer, app, thread_id, window_id || '', workspace])).toString('base64url');
  return value.length <= sessionIdSchema.maxLength ? { ...row, session_id: value } : row;
}

export function expandSessionId(action, params) {
  if (!supportsSessionId(action) || !Object.hasOwn(params, 'session_id')) return { params };
  const { session_id, ...input } = params;
  const invalid = { error: 'invalid_session_ref' };
  if (typeof session_id !== 'string' || session_id.length > sessionIdSchema.maxLength
      || !/^ras1\.[A-Za-z0-9_-]+$/.test(session_id)
      || [...addressFields, 'continue_task_id', 'transport'].some(key => Object.hasOwn(input, key))
      || input.session_policy === 'new') return invalid;
  let tuple;
  try { tuple = JSON.parse(Buffer.from(session_id.slice(prefix.length), 'base64url').toString('utf8')); }
  catch { return invalid; }
  if (!Array.isArray(tuple) || tuple.length !== 5 || tuple.some(field => typeof field !== 'string')
      || !/^[a-f0-9]{16}$/.test(tuple[0]) || !tuple[1] || !tuple[2] || !tuple[4]) return invalid;
  const [computer, app, thread_id, window_id, project_path] = tuple;
  return { computer, params: { ...input, app, thread_id, ...(window_id && { window_id }), project_path } };
}
