import { TaskAdapterError } from '../../integrations/ra-mcp/task-adapter.mjs';
import { UUID } from './protocol.mjs';
import { completedClaudeMessage } from './transcript.mjs';

const unconfirmed = cause => new TaskAdapterError('outcome_unknown', 'claude_fork_unconfirmed', { cause });

export async function forkClaudeSession(state, binding, { title, upToMessageId } = {}, authorize = () => {}, allowChild = () => true) {
  const { sdk } = await state.sdk();
  if (typeof sdk.forkSession !== 'function' || typeof sdk.importSessionToStore !== 'function')
    throw new TaskAdapterError('unsupported', 'native_operation_unsupported');
  return state.mutateSession(binding, {}, async () => {
    const parent = await state.info(binding);
    const history = upToMessageId && await state.history(binding);
    const boundary = history ? history.findIndex(row => row.uuid === upToMessageId && row.type === 'assistant'
      && completedClaudeMessage(row.message?.stop_reason)) : -1;
    if (upToMessageId && boundary < 0)
      throw new TaskAdapterError('definitely_not_applied', 'invalid_claude_fork_boundary');
    const excluded = new Set(history ? history.slice(boundary + 1).map(row => row.uuid) : []);
    authorize();
    const dir = binding.projectPath;
    try {
      const { sessionId } = await sdk.forkSession(binding.threadId, { dir, ...(title && { title }), ...(upToMessageId && { upToMessageId }) });
      if (!UUID.test(sessionId) || sessionId === binding.threadId || !allowChild(sessionId)) throw unconfirmed();
      await state.info({ ...binding, threadId: sessionId });
      let matches = false, anchor = !upToMessageId, afterBoundary = false;
      await sdk.importSessionToStore(sessionId, { append: async (_key, rows) => {
        for (const row of rows) {
          const origin = row.forkedFrom;
          if (row.sessionId !== sessionId || origin?.sessionId !== binding.threadId || !UUID.test(origin.messageUuid)) continue;
          matches = true;
          anchor ||= origin.messageUuid === upToMessageId;
          afterBoundary ||= excluded.has(origin.messageUuid);
        }
      } }, { dir, includeSubagents: false });
      const source = await state.info(binding);
      if (!matches || !anchor || afterBoundary || source.lastModified !== parent.lastModified || source.fileSize !== parent.fileSize) throw unconfirmed();
      return { ok: true, action: 'fork', thread_id: sessionId, parent_thread_id: binding.threadId, project_path: dir, ...(upToMessageId && { up_to_message_id: upToMessageId }) };
    } catch (cause) { throw unconfirmed(cause); }
  });
}
