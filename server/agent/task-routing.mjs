import { agentDefinitions } from '../agents/definitions.mjs';
import { readState, saveState } from '../../lib/auth.mjs';
import { fusionProject } from '../fusion/state.mjs';

export function routingEffort(app, value) {
  if (typeof value !== 'string') return undefined;
  const effort = value.trim().toLowerCase();
  return agentDefinitions[app]?.task?.defaultEffortAliases?.includes(effort) ? '' : effort;
}

export const routingKey = ({ app, windowId, threadId, host = '' }) => JSON.stringify([app, host, windowId, threadId]);
export const routingSettingsIndex = () => readState().taskSessionSettings || {};

export function rememberRoutingSettings({ app, windowId, threadId, workspace, host = '' }, { model, effort }) {
  if (!app || !windowId || !threadId) return;
  const project = fusionProject(workspace, host);
  if (!project || (!model && typeof effort !== 'string')) return;
  const threadKey = routingKey({ app, host, windowId, threadId });
  const taskSessionSettings = routingSettingsIndex();
  const previous = taskSessionSettings[threadKey];
  const next = { workspace: project.root, model: model || '', effort: routingEffort(app, effort) };
  if (previous?.workspace === next.workspace && previous.model === next.model && previous.effort === next.effort) return;
  saveState({ taskSessionSettings: { ...taskSessionSettings, [threadKey]: { ...next, updatedAt: Date.now() } } });
}

export function automaticSessionReason(target, session, actual) {
  if (session.app !== target.app || fusionProject(session.workspace, session.host || '')?.id !== target.project.id)
    return 'tuple_mismatch';
  const effort = routingEffort(session.app, actual?.effort);
  const targetEffort = routingEffort(target.app, target.effort);
  if (!actual?.model || effort === undefined || !target.model || targetEffort === undefined)
    return 'tuple_unconfirmed';
  if (actual.model !== target.model || effort !== targetEffort) return 'tuple_mismatch';
  const state = actual.authoritativeStatus === true ? actual : session;
  // A queued predecessor without an active turn must not be overtaken by turn/start.
  if (state.queuePredecessor === true && !state.busy) return 'target_busy';
  if (state.busy || state.waiting) return target.when === 'queue' ? 'exact_tuple_queue' : 'target_busy';
  return state.statusKnown && state.busy === false ? 'exact_tuple_idle' : 'tuple_unconfirmed';
}

export const reusableSessionReason = reason => reason === 'exact_tuple_idle' || reason === 'exact_tuple_queue';
