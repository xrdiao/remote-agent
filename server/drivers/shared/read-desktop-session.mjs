import { TaskAdapterError } from '../../integrations/ra-mcp/task-adapter.mjs';

export async function readDesktopSession(binding, args, context, row) {
  const read = context.deps?.readSessionHistory || (await import('../../integrations/ra-mcp/session-history.mjs')).readSessionHistory;
  const history = await read(row, args);
  context.assertDevice();
  const current = await context.selectSession(args);
  if (current.workspace !== row.workspace) throw new TaskAdapterError('binding_mismatch', 'native_project_context_mismatch');
  return { app: row.app, window_id: row.windowId, thread_id: row.threadId,
    busy: current.busy, waiting: current.waiting, status_known: current.statusKnown,
    ...(current.transport && { transport: current.transport, route_reason: current.routeReason }), ...history };
}
