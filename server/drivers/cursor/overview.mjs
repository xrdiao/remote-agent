import { isGrokThread } from './acp/state.mjs';
import { samePath, IS_WIN, localFilePath } from '../../../lib/platform.mjs';
import { editorRoots } from '../../../lib/files.mjs';
import { storedProjectSession } from '../../project-windows.mjs';
import { nativeTargets, nativeWindowAt } from '../../native-windows.mjs';
import { helpersCall } from '../../page/build.mjs';
import { grokOverview } from './acp/overview.mjs';

// Cursor's native header list is global to the application, not a list of
// threads owned by the renderer that returned it. Empty URI can also mean an
// unresolved workspace identifier; only explicit projectless proves empty.
function cursorWindowRank(roots, native, workspace, host) {
  if (!workspace) return roots.length ? 0 : native?.projectless === true ? 2 : 1;
  return native?.workspaceConfirmed === true && native.projectless !== true
    && (native.host || '') === host && samePath(native.workspace, workspace, !host)
    && roots.some(root => (root.host || '') === host && samePath(root.root, workspace, !host)) ? 2 : 0;
}

// MCP accepts exact current window/thread bindings. Cached Cursor roots can
// survive a workspace switch, so read the roots and directory per renderer.
async function prepareMcp() {
  const cursorWindows = new Map();
  await Promise.all(nativeTargets().filter(win => win.app === 'cursor').map(async win => {
    const source = nativeWindowAt(win.ws);
    if (!source) return;
    try {
      await source.connect();
      const [roots, catalog] = await Promise.all([
        editorRoots(source.cdp, 'cursor'),
        source.cdp.evaluate(helpersCall("nativeSessionInfo('cursor', '', 'list')"), { timeout: 8000 }),
      ]);
      if (Array.isArray(roots) && Array.isArray(catalog) && nativeWindowAt(win.ws) === source
          && nativeTargets().some(target => target.app === 'cursor' && target.ws === win.ws
            && (target.pageId || target.id) === (win.pageId || win.id)))
        cursorWindows.set(win.pageId || win.id, { roots, catalog, source });
    } catch { /* Unverified windows can only contribute dormant historical rows. */ }
  }));
  return cursorWindows;
}

export const cursorOverview = {
  ...grokOverview,
  async prepareMcp() {
    const [windows] = await Promise.all([prepareMcp(), grokOverview.refresh()]);
    return windows;
  },
  windowRows(row) { return !!row.workspace; },
  includeLocalRows: true,
  reconcileRow(value, known) {
    if (known?.workspaceConfirmed) value.workspace = known.workspace;
  },
  excludeRow: isGrokThread,
  excludeFavorite: isGrokThread,
  favoriteFields: { transport: 'cursor:cdp', transportLabel: 'Cursor Desktop' },
  project({ roots, row, key, local, verified, belongs, source, observations }) {
    const saved = !row.workspace && !row.projectless && storedProjectSession('cursor', key);
    const native = local.get(key);
    const workspace = localFilePath(native?.workspaceConfirmed ? native.workspace
      : native?.projectless === true ? '' : row.workspace || (saved?.workspaceConfirmed ? saved.workspace : ''), !row.host && IS_WIN);
    const host = native?.workspaceConfirmed ? native.host || '' : row.host || '';
    const rank = cursorWindowRank(roots, native, workspace, host);
    const ready = verified && rank === 2 && !host && (!workspace || roots.length === 1);
    const idleScope = row.cursorEmptyIdle;
    const idle = !!idleScope?.workspace && !row.busy && !row.waiting && !row.run && row.thread === key
      && host === idleScope.host && samePath(idleScope.workspace, workspace, !host) && belongs(idleScope)
      && source.cdp.ws?.readyState === 1 && source.readRevision === source.revision && source.updatedAt > 0;
    return { workspace, host, idle, owner: observations ? ready ? 4 : verified ? rank : -1 : rank,
      identity: 'cursor', current: verified ? native?.current === true : undefined,
      fields: { transport: 'cursor:cdp', transportLabel: 'Cursor Desktop', ...(observations && { dormant: !ready }) } };
  },
  relocateSelection: true,
};
