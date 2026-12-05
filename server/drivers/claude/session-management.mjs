import { TaskAdapterError } from '../contract.mjs';
import { forkClaudeSession } from './fork.mjs';

const methods = { rename: 'renameSession', archive: 'archiveSession', delete: 'deleteSession', fork: 'forkSession' };

export async function manageNativeClaudeSession(state, binding, { action, title, upToMessageId, authorize, allowChild }) {
  const { sdk } = await state.sdk();
  if (action === 'actions') return { actions: Object.keys(methods).filter(key => typeof sdk[methods[key]] === 'function'
    && (key !== 'fork' || typeof sdk.importSessionToStore === 'function')) };
  if (action === 'fork') return forkClaudeSession(state, binding, { title, upToMessageId }, authorize, allowChild);
  const method = Object.hasOwn(methods, action) && methods[action];
  if (!method || typeof sdk[method] !== 'function') throw new TaskAdapterError('unsupported', 'native_operation_unsupported');
  if (action === 'rename' && !title) throw new TaskAdapterError('definitely_not_applied', 'invalid_session_name');

  return state.mutateSession(binding, { allowArchived: action === 'delete' }, async () => {
    await authorize?.();
    const { threadId, projectPath } = binding;
    const options = { dir: projectPath };
    try {
      await sdk[method](threadId, ...(action === 'rename' ? [title, options] : [options]));
      const current = action === 'delete' ? await sdk.getSessionInfo(threadId, options)
        : await state.info(binding, { allowArchived: action === 'archive' });
      if (action === 'delete' ? current !== undefined : current?.sessionId !== threadId ||
          (action === 'archive' ? current.archived !== true : current.customTitle !== title))
        throw new Error('claude_session_mutation_unconfirmed');
    } catch (cause) {
      throw new TaskAdapterError('outcome_unknown', 'claude_session_mutation_unconfirmed', { cause });
    }
    return { ok: true, action, thread_id: threadId };
  });
}
