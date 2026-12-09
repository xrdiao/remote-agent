import { agentDefinitions } from '../agents/definitions.mjs';
import { getUiAdapter } from '../agents/registry.mjs';
import { invalidateSelection, recoveryScope, recoverySnapshot } from '../../lib/auth.mjs';
import { readScope } from '../read-scope.mjs';

export function catalogProvesAbsence(app, threadId, catalog) {
  return catalog?.ready === true && Array.isArray(catalog.rows) && !catalog.rows.some(row => row.id === threadId)
    && (agentDefinitions[app]?.ui?.project?.recoveryCatalog === 'confirmed-missing'
      ? catalog.cliReady === true && catalog.missing?.includes(threadId) === true
      : agentDefinitions[app]?.ui?.project?.recoveryCatalog === 'complete' && catalog.complete === true);
}

async function provesAbsence(selection, signal) {
  if (selection.project.host) return false;
  const native = getUiAdapter(selection.app)?.adapter.sessionMissing;
  if (native) {
    const result = await native(selection, signal);
    if (result !== undefined) return result;
  }
  return false;
}

// Validate only an exact persisted reference. A request with scope omitted cannot
// establish which project supplied an identical native ID.
export async function recoverEntrySelection(deviceId, app, request, assertCurrent, verify = true) {
  if (!request.restore && (!request.initial || request.resume)) return request;
  const snapshot = recoverySnapshot(deviceId, app);
  const compatible = snapshot.app && getUiAdapter(app)?.navigation?.restoreCompatible?.(request, snapshot.app) !== false;
  const source = request.restore ? (compatible ? snapshot.app : null)
    : [snapshot.last, snapshot.app].find(item => item?.app === app && item.windowId === request.windowId
      && item.id === request.id && recoveryScope(item) === recoveryScope({ ...request, app }));
  const selected = request.restore && source ? { ...request, ...source } : request;
  if (!verify || !recoveryScope(source) || !(getUiAdapter(app)?.adapter.sessionMissing || agentDefinitions[app]?.ui?.project?.recoveryCatalog)) return selected;
  const parent = readScope.getStore(), timeout = AbortSignal.timeout(7000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  const missing = await readScope.run(signal, () => provesAbsence(source, signal)).catch(() => false);
  parent?.throwIfAborted();
  assertCurrent();
  if (missing && !signal.aborted) {
    invalidateSelection(source, { deviceId, snapshot });
    throw new Error('原生会话已不存在，请从项目或会话列表重新选择');
  }
  return selected;
}
