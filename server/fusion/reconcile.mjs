import { stat } from 'node:fs/promises';
import { awaitScopedRead, readScope } from '../read-scope.mjs';
import { timing } from '../task-timing.mjs';
import { fusionAttention } from './attention.mjs';
import { NATIVE_UNSETTLED } from './state.mjs';

const candidates = new Set(['running', 'waiting', 'awaiting_user', 'stopping', 'recovering']);
export const staleRunCandidate = run => !run.removedAt && candidates.has(run.status);
export const unfinishedFusionAttempt = attempt => !attempt.endedAt && (NATIVE_UNSETTLED.includes(attempt.status) || attempt.status === 'queued');

async function workspaceMissing(project) {
  if (!project?.root || project.host || project.remote) return false;
  try { return !(await stat(project.root)).isDirectory(); }
  catch (error) { return ['ENOENT', 'ENOTDIR'].includes(error.code); }
}

async function bindingIdle(agent, binding) {
  if (!binding?.threadId || binding.remote || binding.host || binding.project?.host) return false;
  let context;
  try {
    context = await agent.openBinding(null, binding, { routingOnly: true });
    const provider = agent.providerFor(context);
    const routing = await provider.routingStatus?.(context);
    if (routing?.busy || routing?.waiting) return false;
    if (routing?.busy === false) return true;
    return (await provider.cleanupState(agent, context))?.running === false;
  } catch (error) {
    return error.code === 'native_session_missing';
  } finally { if (context) await agent.close(context); }
}

export async function staleRunReason(run, agent) {
  const pending = run.attempts.filter(unfinishedFusionAttempt);
  if (await workspaceMissing(run.project)) return 'reconciled_workspace_missing';
  if (!run.stopRequested && run.status !== 'stopping' && (fusionAttention(run).length
      || pending.some(row => row.nativeTerminal || row.submission === 'not_submitted')
      || run.effects.some(row => row.status === 'pending'))) return '';
  if ([run.main, ...run.agents].some(owner => owner.creations?.some(row => ['creating', 'unknown'].includes(row.status)))) return '';
  const attempted = pending.filter(row => row.submission !== 'not_submitted');
  if (attempted.some(row => !row.bindingId)) return '';
  const ids = new Set([run.main.bindingId, ...attempted.map(row => row.bindingId)].filter(Boolean));
  const signal = AbortSignal.timeout(timing('task_progress_read'));
  return readScope.run(signal, async () => {
    let missing = false;
    for (const id of ids) {
      const binding = run.bindings.find(row => row.id === id);
      if (binding && !binding.remote && !binding.host && await workspaceMissing(binding.project)) { missing = true; continue; }
      if (!await awaitScopedRead(bindingIdle(agent, binding))) return '';
    }
    return missing ? 'reconciled_workspace_missing' : 'reconciled_native_idle';
  }).catch(() => '');
}
