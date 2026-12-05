import { FusionAgent } from './agent.mjs';
import { allFusionRuns, fusionProject } from './state.mjs';
import { withSessionMutation } from '../session/mutation.mjs';
import { TaskAdapterError } from '../integrations/ra-mcp/task-adapter.mjs';
import { workspaceAllowsSession } from '../integrations/ra-mcp/workspace.mjs';

export async function archiveFusionAttemptSession(args, auth) {
  if (!auth?.scope?.split(/\s+/).includes('ra:control')) throw new Error('scope_required');
  const project = args.project_path && fusionProject(args.project_path);
  const matches = allFusionRuns().flatMap(run => run.bindings.flatMap(binding =>
    binding.role !== 'main' && !binding.remote && !binding.project.host
    && binding.app === args.app && binding.threadId === args.thread_id
    && (project ? project.id === binding.project.id && (!args.window_id || args.window_id === binding.windowId)
      : args.window_id === binding.windowId)
      ? [{ run, binding }] : []));
  if (!matches.length) return null;
  if (matches.length !== 1) throw new Error('session_not_found_or_ambiguous');
  const [{ run, binding }] = matches;
  auth.assertDevice?.();
  if (!(auth.allowSession || workspaceAllowsSession)({ ...binding, workspace: binding.project.root }))
    throw new Error('session_not_allowed');
  return withSessionMutation(binding, 'mcp', async () => {
    const attempts = run.attempts.filter(row => row.kind !== 'main' && row.bindingId === binding.id);
    const attempt = attempts.findLast(row => row.native?.threadId === binding.threadId && row.app === binding.app);
    if (!attempt) throw new Error('session_not_found_or_ambiguous');
    if (attempts.some(row => !row.endedAt)) throw new Error('session_busy_or_waiting');
    try {
      const result = await new FusionAgent().cleanupBinding(run, binding, { archiveOnly: true });
      return { ok: true, action: result.action, thread_id: binding.threadId, attempt_id: attempt.id };
    } catch (cause) {
      const effect = run.effects.find(row => row.id === 'native-cleanup:' + binding.id);
      if (['executing', 'outcomeUnknown'].includes(effect?.status))
        throw new TaskAdapterError('outcome_unknown', 'operation_receipt_unconfirmed', { cause });
      throw cause;
    }
  });
}
