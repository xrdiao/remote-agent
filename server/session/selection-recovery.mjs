import { invalidateSelection, recoveryScope, recoverySnapshot } from '../../lib/auth.mjs';
import { cdpRead } from '../cdp.mjs';
import { withNativeWindowRead } from '../native-windows.mjs';
import { helpersCall } from '../page/build.mjs';
import { listWindows } from '../windows.mjs';
import { openCode } from '../opencode/state.mjs';
import { openCodeSessionMissing } from '../opencode/client.mjs';

async function desktopSelectionMissing(selection, signal) {
  const { app, threadId } = selection;
  if (app === 'devin' && !threadId.startsWith('acp/devin-cli/')) return false;
  const localWindows = async () => (await listWindows(null, app)).filter(win => win.kind !== 'ssh');
  const windows = await localWindows();
  if (!windows.length) return false;
  const read = helpersCall(`nativeSessionInfo(${JSON.stringify(app)}, [${JSON.stringify(threadId)}], true)`);
  const results = await Promise.allSettled(windows.map(win => withNativeWindowRead(win.ws, app, win.id,
    cdp => cdp.evaluate(read, { timeout: 6000 }))));
  if (!results.every(result => result.status === 'fulfilled' && catalogProvesAbsence(app, threadId, result.value))) return false;
  signal.throwIfAborted();
  const current = await localWindows();
  // A disconnected or newly discovered window leaves the directory incomplete.
  return windows.length === current.length && windows.every(win => current.some(row => row.id === win.id && row.ws === win.ws));
}

export function catalogProvesAbsence(app, threadId, catalog) {
  return catalog?.ready === true && Array.isArray(catalog.rows) && !catalog.rows.some(row => row.id === threadId)
    && (app === 'devin' ? catalog.cliReady === true && catalog.missing?.includes(threadId) === true
      : app === 'cursor' && catalog.complete === true);
}

async function provesAbsence(selection, signal) {
  if (selection.project.host) return false;
  if (selection.app === 'opencode') {
    try {
      await openCode.client.request('/session/' + encodeURIComponent(selection.threadId), {
        directory: selection.project.root, signal,
      });
    } catch (error) { return openCodeSessionMissing(error); }
  }
  if (['devin', 'cursor'].includes(selection.app)) return desktopSelectionMissing(selection, signal);
  return false;
}

// Validate only an exact persisted reference. A request with scope omitted cannot
// establish which project supplied an identical native ID.
export async function recoverEntrySelection(deviceId, app, request, assertCurrent, verify = true) {
  if (!request.restore && (!request.initial || request.resume)) return request;
  const snapshot = recoverySnapshot(deviceId, app);
  const source = request.restore ? snapshot.app
    : [snapshot.last, snapshot.app].find(item => item?.app === app && item.windowId === request.windowId
      && item.id === request.id && recoveryScope(item) === recoveryScope({ ...request, app }));
  const selected = request.restore && source ? { ...request, ...source } : request;
  if (!verify || !recoveryScope(source) || !['opencode', 'devin', 'cursor'].includes(app)) return selected;
  const parent = cdpRead.getStore(), timeout = AbortSignal.timeout(7000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  const missing = await cdpRead.run(signal, () => provesAbsence(source, signal)).catch(() => false);
  parent?.throwIfAborted();
  assertCurrent();
  if (missing && !signal.aborted) {
    invalidateSelection(source, { deviceId, snapshot });
    throw new Error('原生会话已不存在，请从项目或会话列表重新选择');
  }
  return selected;
}
