import { TaskAdapterError } from '../task-adapter.mjs';

// Keep the legacy error codes and the dispatch-uncertainty flag consumed by
// Core. Some legacy transport errors omit the flag and Core uses its fence.
function classifyLegacyError(error) {
  if (error.outcomeUnknown) return 'outcome_unknown';
  const code = error.code || error.message || '';
  if (/unsupported|not_enabled_for_app/.test(code)) return 'unsupported';
  if (/mismatch|context_changed|identity_changed|^native_turn_changed$/.test(code)) return 'binding_mismatch';
  if (/unavailable|not_ready|timed out|^ECONNREFUSED$/.test(code)) return 'temporarily_unavailable';
  return error.outcomeUnknown === false ? 'definitely_not_applied' : 'outcome_unknown';
}
export function protectDesktopTaskAdapter(adapter) {
  for (const [name, operation] of Object.entries(adapter)) {
    if (typeof operation !== 'function') continue;
    adapter[name] = function (...args) {
      const annotate = error => {
        if (error instanceof Error && !(error instanceof TaskAdapterError) && !error.kind && Object.isExtensible(error))
          Object.defineProperty(error, 'kind', { value: classifyLegacyError(error) });
        throw error;
      };
      try {
        const result = operation.apply(this, args);
        return typeof result?.then === 'function' ? result.catch(annotate) : result;
      } catch (error) { return annotate(error); }
    };
  }
  return adapter;
}

export async function readDesktopSession(binding, args, context, row) {
  const read = context.deps?.readSessionHistory || (await import('../session-history.mjs')).readSessionHistory;
  const history = await read(row, args);
  context.assertDevice();
  const current = await context.selectSession(args);
  if (current.workspace !== row.workspace) throw new TaskAdapterError('binding_mismatch', 'native_project_context_mismatch');
  return { app: row.app, window_id: row.windowId, thread_id: row.threadId,
    busy: current.busy, waiting: current.waiting, status_known: current.statusKnown, ...history };
}
