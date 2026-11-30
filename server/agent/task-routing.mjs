import { readState, saveState } from '../../lib/auth.mjs';
import { fusionProject } from '../fusion/state.mjs';

export function routingEffort(app, value) {
  if (typeof value !== 'string') return undefined;
  const effort = value.trim().toLowerCase();
  return app === 'opencode' && ['default', '默认（服务端）'].includes(effort) ? '' : effort;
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
  const codexStatus = session.app === 'codex' && Object.hasOwn(actual, 'statusKnown');
  const state = codexStatus ? actual : session;
  // A queued predecessor without an active turn must not be overtaken by turn/start.
  if (codexStatus && state.waiting === 'queue' && !state.busy) return 'target_busy';
  if (state.busy || state.waiting) return target.when === 'queue' ? 'exact_tuple_queue' : 'target_busy';
  return state.statusKnown && state.busy === false ? 'exact_tuple_idle' : 'tuple_unconfirmed';
}

export const reusableSessionReason = reason => reason === 'exact_tuple_idle' || reason === 'exact_tuple_queue';

export async function readCodexRoutingSettings(backend, id, diagnostic) {
  if (!backend.hasWriter(id)) await backend.client.connect();
  const writer = backend.hasWriter(id), generation = backend.client.generation;
  const live = backend.threads.get(id), revision = live?.revision;
  const thread = writer ? live
    : (await backend.client.request('thread/read', { threadId: id, includeTurns: false })).thread;
  if (thread?.id !== id || thread.disconnected) return null;
  const status = typeof thread.status === 'string' ? thread.status : thread.status?.type;
  const busy = status === 'active' || thread.turns?.some(turn => turn.status === 'inProgress') ? true
    : status === 'idle' || !writer && status === 'notLoaded' ? false : undefined;
  const approval = [...backend.requests.values()].some(request => request.params?.threadId === id);
  const queued = busy === false && !approval ? !!(await backend.readNativeQueue(id)).length : null;
  const waiting = approval ? 'approval' : queued ? 'queue' : '';
  if (!backend.client.ready || backend.client.generation !== generation || backend.hasWriter(id) !== writer
      || backend.threads.get(id) !== live || live?.revision !== revision) return null;
  return { model: thread.settings?.model || thread.model,
    effort: thread.settings?.effort ?? thread.settings?.reasoningEffort ?? thread.reasoningEffort,
    busy, waiting, statusKnown: typeof busy === 'boolean',
    ...(diagnostic ? { routingEvidence: { writer,
      status: ['active', 'idle', 'notLoaded', 'systemError'].includes(status) ? status : 'unknown',
      approval, queue: queued === null ? 'unread' : queued ? 'occupied' : 'empty' } } : {}) };
}
