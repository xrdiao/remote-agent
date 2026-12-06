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

export function automaticSessionReason(target, session, actual, { nativeDefaults = false } = {}) {
  if (session.app !== target.app || fusionProject(session.workspace, session.host || '')?.id !== target.project.id)
    return 'tuple_mismatch';
  const effort = routingEffort(session.app, actual?.effort);
  const targetEffort = routingEffort(target.app, target.effort);
  const requireModel = !nativeDefaults || !!target.model;
  const requireEffort = !nativeDefaults || !!target.effort;
  if (requireModel && (!actual?.model || !target.model) || requireEffort && (effort === undefined || targetEffort === undefined))
    return 'tuple_unconfirmed';
  if (requireModel && actual.model !== target.model || requireEffort && effort !== targetEffort) return 'tuple_mismatch';
  const state = actual.authoritativeStatus === true ? actual : session;
  // A queued predecessor without an active turn must not be overtaken by turn/start.
  if (state.queuePredecessor === true && !state.busy) return 'target_busy';
  if (state.busy || state.waiting) return target.when === 'queue' ? 'exact_tuple_queue' : 'target_busy';
  return state.statusKnown && state.busy === false ? 'exact_tuple_idle' : 'tuple_unconfirmed';
}

export const reusableSessionReason = reason => reason === 'exact_tuple_idle' || reason === 'exact_tuple_queue';

// Backends expose their own catalog and observed state. Automatic requests
// only reuse the transport that would also serve a fresh task.
export function selectBackendTaskSession(query, sessions, observed, unavailableReason) {
  const target = query.routing;
  if (unavailableReason) return { sessions: [], route: {
    reason: 'native_transport_unavailable', native_reason: unavailableReason,
  } };
  const { model, effort } = target;
  const settings = { ...(model && { model }), ...(effort && { effort }) };
  const reasons = new Set();
  let queued;
  for (const row of [...sessions].sort((a, b) => (b.session.updated || 0) - (a.session.updated || 0))) {
    const state = observed(row);
    const session = { ...row.session, app: row.app, workspace: row.projectPath };
    const reason = automaticSessionReason(target, session, { ...session, ...state, authoritativeStatus: true }, { nativeDefaults: true });
    if (!reusableSessionReason(reason)) { reasons.add(reason); continue; }
    if (query.free && !query.free({ app: row.app, windowId: row.windowId, threadId: row.threadId, project: target.project })) {
      reasons.add('target_busy');
      continue;
    }
    const result = { sessions: [row], route: { window_id: row.windowId || '', thread_id: row.threadId,
      transport: row.transportId, sessionRoute: 'reused', reason, settings } };
    if (reason === 'exact_tuple_idle') return result;
    queued ??= result;
  }
  const reason = ['target_busy', 'tuple_unconfirmed', 'tuple_mismatch'].find(value => reasons.has(value)) || 'no_reusable_session';
  return queued || { sessions: [], route: { reason, settings } };
}
