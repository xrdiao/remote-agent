import { TaskAdapterError } from '../../integrations/ra-mcp/task-adapter.mjs';

export async function readDesktopSession(binding, args, context, row) {
  const read = context.deps?.readSessionHistory || (await import('../../integrations/ra-mcp/session-history.mjs')).readSessionHistory;
  const { sessionMetadata, ...history } = await read(row, context.observeSession ? { ...args, summaryMetadata: true } : args);
  context.assertDevice();
  const current = await context.selectSession(args);
  if (current.workspace !== row.workspace) throw new TaskAdapterError('binding_mismatch', 'native_project_context_mismatch');
  context.observeSession?.({ ...sessionMetadata, workspace: current.workspace, model: sessionMetadata?.model || current.run?.model,
    changedFiles: sessionMetadata?.changedFiles ?? (current.changed > 0 ? current.changed : undefined) });
  return { app: row.app, window_id: row.windowId, thread_id: row.threadId,
    busy: current.busy, waiting: current.waiting, status_known: current.statusKnown,
    ...(current.transport && { transport: current.transport, route_reason: current.routeReason }), ...history };
}
