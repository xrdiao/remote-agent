import { pathKey } from '../../lib/platform.mjs';
import { ConversationRef } from '../session/binding.mjs';
import { digestId, hash, RaCoreError } from './workspace-contract.mjs';

export function createOriginRegistry({ computerId, sessions, agents }) {
  function candidate(deviceId, session) {
    const binding = ConversationRef.capture(session);
    const { app, threadId, sessionProject } = binding;
    if (session.deviceId !== deviceId || session.disposed || session.switchingThread || session.offThread
      || !binding.bindingReady || binding.selectionHome || !agents[app]?.discover
      || typeof threadId !== 'string' || !threadId || threadId.length > 512 || /[\x00-\x1f\x7f]/.test(threadId)) return;
    const roots = agents[app]?.adapter?.originRoots?.(binding);
    if (!roots) return;
    const project = roots.filter(row => row.root).map(({ host, root }) => JSON.stringify([host || '', pathKey(root, !host)])).sort();
    const projectId = project.length ? hash(project) : undefined;
    const origin = { id: hash([computerId, deviceId, app, threadId, projectId || null]), deviceId, computerId, app, threadId,
      ...(projectId ? { projectId } : {}) };
    return { origin, session, binding };
  }

  const candidates = deviceId => [...sessions(deviceId)].map(session => candidate(deviceId, session)).filter(Boolean);
  const find = (deviceId, id) => {
    if (!digestId(id)) throw new RaCoreError(400, 'invalid_origin');
    const row = candidates(deviceId).find(({ origin }) => origin.id === id);
    if (!row) throw new RaCoreError(403, 'origin_unavailable');
    return row;
  };

  return {
    list: deviceId => [...new Map(candidates(deviceId).map(({ origin }) => [origin.id, origin])).values()],
    require: (deviceId, id) => find(deviceId, id).origin,
    async verify(deviceId, id) {
      const { origin, session, binding } = find(deviceId, id);
      if (!binding.isCurrent(session) || ![...sessions(deviceId)].includes(session) || candidate(deviceId, session)?.origin.id !== id)
        throw new RaCoreError(409, 'origin_stale');
      return origin;
    },
  };
}
