import { desktopEditorApp } from '../../agents/platform-catalog.mjs';
import { timing } from '../../task-timing.mjs';
import { pollUntil } from '../../cdp.mjs';
import { agentDefinitions, isDesktopDispatchAgent as desktopDispatchApp } from '../../agents/definitions.mjs';
import { getAgent } from '../../agents/registry-access.mjs';
// MCP task operations reuse the application's native, thread-addressed adapters.
import { helpersCall } from '../../page/build.mjs';
import { SessionBinding } from '../../session/binding.mjs';
import { editorRoots } from '../../../lib/files.mjs';
import { IS_WIN } from '../../../lib/platform.mjs';

import { assertNativeProject, call, contextFor, fail, readNativeContext, samePath, str } from './desktop-task-context.mjs';

export { assertNativeProject, readNativeContext } from './desktop-task-context.mjs';
export function nativeSettingWriter(app, kind) {
  return getAgent(app)?.desktopTask?.settings?.[kind];
}

const cursorDraftThread = id => id === 'empty-state-draft' || id.startsWith('draft-');

export async function inspectNativeWindow(cdp, app, allowCursorDraft = false) {
  const startup = await call(cdp, `agentStartupState(${JSON.stringify(app)}, true)`);
  if (!startup) fail('native_window_not_ready');
  const state = await call(cdp, 'agentState()');
  const draft = await call(cdp, 'composerDraft()');
  if (!state || str(state.thread) !== str(startup.thread)) fail('native_window_context_changed');
  return { threadId: str(startup.thread), busy: !!state.busy, waiting: str(state.waiting), draft: !!draft,
    creationReady: true,
    context: startup.thread && !(allowCursorDraft && (agentDefinitions[app]?.task?.rendererProfile === 'editor-service') && cursorDraftThread(startup.thread))
      ? await readNativeContext(cdp, app, startup.thread) : null };
}

export async function readDesktopDispatchSettings(row, targets, sourceFor, fresh = false) {
  const peers = new Set(fresh ? [] : targets.filter(target => target.app === row.app && target.ws).map(target => target.pageId || target.id));
  peers.delete(row.windowId);
  const read = windowId => sourceFor({ app: row.app, windowId }).cdp.evaluate(helpersCall(
    `nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(row.threadId)}, 'dispatchSettings')`), { timeout: timing('desktop_routing_read') });
  const [selected, ...others] = await Promise.allSettled([row.windowId, ...peers].map(async id => read(id)));
  if (selected.status !== 'fulfilled' || !selected.value) return null;
  const views = [selected, ...others].filter(view => view.status === 'fulfilled' && view.value).map(view => view.value);
  const completedOwner = (agentDefinitions[row.app]?.task?.rendererProfile === 'tabbed-session') && selected.value.completedOwner === true;
  return { ...selected.value, busy: views.some(view => view.busy), waiting: views.some(view => view.waiting),
    statusKnown: selected.value.statusKnown && others.every(view => view.status === 'fulfilled'
      || completedOwner && view.reason?.code === 'CDP_TRANSPORT') };
}

export async function inspectDesktopDispatchWindow(cdp, editorCdp, app, sessionProject = false) {
  // Devin dispatch checks the bound native composer below. It can send with
  // the native defaults even while the model picker is absent.
  const startup = await call(cdp, `agentStartupState(${JSON.stringify(app)}, ${!agentDefinitions[app]?.ui?.project?.sessionCwd})`);
  if (!startup) fail('native_window_not_ready');
  const id = str(startup.thread);
  const draft = (agentDefinitions[app]?.task?.rendererProfile === 'editor-service') && cursorDraftThread(id);
  const [state, context] = await Promise.all([
    call(cdp, `nativeSessionInfo(${JSON.stringify(app)}, ${JSON.stringify(id)}, 'dispatchWindow')`),
    id && !draft ? readNativeContext(cdp, app, id) : null,
  ]);
  if (!state?.ready || state.threadId !== id) fail('native_window_not_ready');
  const roots = sessionProject ? context?.roots || [] : state.surface === 'agent'
    ? (agentDefinitions[app]?.task?.rendererProfile === 'editor-service') ? [state.agentRoot].filter(Boolean) : context?.roots || []
    : await editorRoots(editorCdp, desktopEditorApp(app, IS_WIN));
  if ((!sessionProject || id) && (roots.length !== 1 || roots[0].host || !roots[0].root))
    fail('native_window_project_ambiguous');
  if (context) assertNativeProject(context, roots[0]?.root, id);
  if (await call(cdp, 'activeThread()') !== id) fail('native_window_context_changed');
  return { ...state, context, workspace: roots[0]?.root, host: '', creationReady: true };
}

async function waitForBoundDispatchWindow(view, app, cdp, windowId, expectedThread) {
  const ready = await pollUntil(async () => {
    if (view.cdp !== cdp || view.windowId !== windowId) fail('native_window_context_changed');
    if (expectedThread !== undefined && await call(cdp, 'activeThread()') !== expectedThread)
      fail('native_thread_selection_failed');
    let state;
    try { state = await inspectDesktopDispatchWindow(cdp, view.editorCdp, app, true); }
    catch (error) {
      if (error.code === 'native_window_not_ready') return null;
      throw error;
    }
    if (expectedThread !== undefined && state.threadId !== expectedThread) fail('native_thread_selection_failed');
    return state;
  }, { timeout: timing('desktop_create_ready'), delays: [timing('desktop_create_poll')] });
  if (!ready) fail('native_created_session_readiness_timeout');
  return ready;
}

export async function prepareNativeView(view, row, project, { allowBusy = false, preserveDraft = false, desktopDispatch = false } = {}) {
  const cdp = view.cdp, windowId = view.windowId;
  if (typeof view.projectWindowState !== 'function') fail('native_window_safety_unavailable');
  const safety = await view.projectWindowState({ id: windowId }, desktopDispatch ? '' : row.threadId, true);
  const sessionProject = desktopDispatch && agentDefinitions[row.app]?.ui?.project?.sessionCwd === true;
  const before = sessionProject ? await waitForBoundDispatchWindow(view, row.app, cdp, windowId)
    : desktopDispatch ? await inspectDesktopDispatchWindow(cdp, view.editorCdp, row.app)
      : await inspectNativeWindow(cdp, row.app, true);
  const sameThread = before.threadId === row.threadId;
  if (desktopDispatch && (!sessionProject || sameThread) && !samePath(before.workspace, project))
    fail('native_project_context_mismatch');
  const busy = desktopDispatch ? safety.terminalBusy || sameThread && before.busy : safety.busy || before.busy;
  if ((busy || before.waiting) && !(allowBusy && sameThread)
      || (safety.draft || before.draft) && !(preserveDraft && sameThread)) fail('native_window_busy_waiting_or_draft');
  const cursorRoots = (agentDefinitions[row.app]?.task?.rendererProfile === 'editor-service') && !desktopDispatch ? await editorRoots(view.editorCdp, row.app) : null;
  if (cursorRoots && (project ? !cursorRoots.some(root => !root.host && samePath(root.root, project))
      : cursorRoots.length !== 0)) fail('native_project_context_mismatch');
  if (cursorRoots && !sameThread && (cursorDraftThread(before.threadId) || before.context?.projectless === true)) {
    // In an empty renderer, a confirmed projectless target is legal. A
    // project-bearing target still requires the existing exact single root.
    if (project && (cursorRoots.length !== 1 || cursorRoots[0].host || !samePath(cursorRoots[0].root, project))) fail('native_project_context_mismatch');
  } else if (before.context && (!sessionProject || sameThread)) assertNativeProject(before.context, project, before.threadId);
  const target = await readNativeContext(cdp, row.app, row.threadId);
  assertNativeProject(target, project, row.threadId);
  if (sessionProject && (target.roots?.length !== 1 || !samePath(target.roots[0].root, project)))
    fail('native_project_context_mismatch');
  if (before.threadId !== row.threadId) {
    if (desktopDispatch) {
      const latest = await call(cdp, `nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(before.threadId)}, 'dispatchWindow')`);
      if (!latest?.ready || latest.waiting || latest.draft) fail('native_window_busy_waiting_or_draft');
      const status = await call(cdp, `nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(row.threadId)}, 'dispatchSettings')`);
      if (!status?.statusKnown || !allowBusy && (status.busy || status.waiting)) fail('session_busy_or_waiting');
    }
    if (agentDefinitions[row.app]?.task?.backgroundDesktop) {
      if (!await view.selectCodexThread(row.threadId)) fail('native_thread_selection_failed');
      await view.adoptCodexThread(row.threadId);
    } else {
      // reuseWindow avoids Devin ensureDevinIde and Cursor source-window routing.
      await view.adapter.openAgent.call(view, row.threadId, '', { reuseWindow: true,
        ...(desktopDispatch && (agentDefinitions[row.app]?.task?.rendererProfile === 'tabbed-session') ? { dispatchAgent: true, projectRoot: project } : {}) });
    }
  }
  if (view.cdp !== cdp || view.windowId !== windowId) fail('native_window_context_changed');
  const after = sessionProject ? await waitForBoundDispatchWindow(view, row.app, cdp, windowId, row.threadId)
    : desktopDispatch ? await inspectDesktopDispatchWindow(cdp, view.editorCdp, row.app)
      : await inspectNativeWindow(cdp, row.app);
  if (desktopDispatch && !samePath(after.workspace, project)) fail('native_project_context_mismatch');
  if (after.threadId !== row.threadId) fail('native_thread_selection_failed');
  if ((after.busy || after.waiting) && !allowBusy || after.draft && !preserveDraft) fail('native_window_busy_waiting_or_draft');
  assertNativeProject(after.context, project, row.threadId);
  if ((agentDefinitions[row.app]?.task?.rendererProfile === 'editor-service') && !project && (await editorRoots(view.editorCdp, row.app)).length)
    fail('native_project_context_mismatch');
  SessionBinding.commit(view, { threadId: row.threadId, selectedThread: row.threadId, bindingReady: true });
  await view.assertSelectedThread();
}

export async function createNativeSessionOnView(view, task, beforeCreate) {
  const cdp = view.cdp, windowId = view.windowId;
  if (typeof view.projectWindowState !== 'function') fail('native_window_safety_unavailable');
  const safety = await view.projectWindowState({ id: windowId }, '', true);
  const desktopDispatch = desktopDispatchApp(task.app) && !!task.routing_settings;
  if ((desktopDispatch ? safety.terminalBusy : safety.busy) || safety.draft)
    fail('native_window_busy_waiting_or_draft');
  const before = desktopDispatch ? await inspectDesktopDispatchWindow(cdp, view.editorCdp, task.app)
    : await inspectNativeWindow(cdp, task.app);
  if (!before.creationReady) fail('native_creation_adapter_unavailable');
  if (!desktopDispatch && before.busy || before.waiting || before.draft) fail('native_window_busy_waiting_or_draft');
  if (before.context) assertNativeProject(before.context, task.project, before.threadId);
  const roots = desktopDispatch ? null : await view.currentRoots();
  if (desktopDispatch ? !samePath(before.workspace, task.project)
    : roots.length !== 1 || roots[0].host || !samePath(roots[0].root, task.project))
    fail('native_window_project_ambiguous');
  if (view.cdp !== cdp || view.windowId !== windowId) fail('native_window_context_changed');
  let threadId, modelUnconfirmed;
  await beforeCreate?.();
  // Once creation is attempted, an exception is an unknown outcome, never a retry.
  try {
    if (desktopDispatch) {
      const created = await call(cdp, `nativeSessionAction(${JSON.stringify(task.app)}, ${JSON.stringify(before.threadId)}, 'createDispatch', ${JSON.stringify({
        ...task.routing_settings, requireModel: !!(task.model || task.effort),
        desktopDispatch: true, root: task.project, requestId: task.task_id, role: 'main',
        title: 'RA MCP Task ' + task.task_id.slice(0, 8),
      })})`);
      if (created?.dispatchRejected) fail(created.dispatchRejected);
      threadId = created?.threadId;
      modelUnconfirmed = created?.modelUnconfirmed === true;
    } else if ((agentDefinitions[task.app]?.task?.rendererProfile === 'editor-service')) {
      threadId = await call(cdp, `nativeSessionAction(${JSON.stringify(task.app)}, '', 'createProjectChat', ${JSON.stringify(task.project)})`);
    } else {
      const created = await call(cdp, `nativeSessionAction(${JSON.stringify(task.app)}, ${JSON.stringify(before.threadId)}, 'create', ${JSON.stringify({
        root: task.project, requestId: task.task_id, role: 'main', title: 'RA MCP Task ' + task.task_id.slice(0, 8),
      })})`);
      threadId = created?.threadId;
    }
    if (typeof threadId !== 'string' || !threadId || threadId === before.threadId || threadId.length > 256)
      throw Error('native_independent_session_unconfirmed');
    if (view.cdp !== cdp || view.windowId !== windowId) throw Error('native_window_context_changed');
    // Return the irreversible creation identity before waiting on the new
    // session's projections. First submission performs fresh preparation.
    return { window_id: windowId, thread_id: threadId, ...(modelUnconfirmed ? { model_unconfirmed: true } : {}) };
  } catch (error) {
    if (desktopDispatch && error.outcomeUnknown === false && !threadId) throw error;
    if (desktopDispatch && !threadId) {
      // Creation can ACK its identity before the later context read fails.
      // Read only the exact original request record; never create or send again.
      try {
        const record = await call(cdp, `nativeSessionInfo(${JSON.stringify(task.app)}, ${JSON.stringify(before.threadId)}, 'creation', ${JSON.stringify(task.task_id)})`);
        if (typeof record?.nativeThreadId === 'string' && record.nativeThreadId
            && record.nativeThreadId.length <= 256 && !/[\0\r\n]/.test(record.nativeThreadId)) threadId = record.nativeThreadId;
      } catch { /* The original creation outcome remains UNKNOWN. */ }
    }
    throw Object.assign(error, { outcomeUnknown: true,
      ...(typeof threadId === 'string' && threadId && threadId !== before.threadId && threadId.length <= 256
        ? { created_session: { window_id: windowId, thread_id: threadId } } : {}) });
  }
}
