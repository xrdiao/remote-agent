// MCP task operations reuse the application's native, thread-addressed adapters.
import { helpersCall } from '../../page/build.mjs';
import { ConversationRef, SessionBinding } from '../../session/binding.mjs';
import { editorRoots } from '../../../lib/files.mjs';
import { IS_WIN, devinEditorApp } from '../../../lib/platform.mjs';

import { assertNativeProject, call, contextFor, fail, readNativeContext, samePath, str } from './desktop-task-context.mjs';

export { assertNativeProject, readNativeContext } from './desktop-task-context.mjs';
export function nativeSettingWriter(app, kind) {
  if (app === 'devin' && kind === 'model') return setDevinAcpModel;
}

async function setDevinAcpModel(view, row, transport, value, recheck) {
  const binding = ConversationRef.capture(view), { cdp } = binding;
  const checkWindow = () => {
    if (!binding.isCurrent(view) || !transport || cdp?.wsUrl !== transport || binding.windowId !== row.windowId
        || binding.threadId !== row.threadId) fail('native_window_context_changed');
  };
  checkWindow();
  const thread = JSON.stringify(row.threadId), context = contextFor(row);
  const before = await call(cdp, `nativeSessionInfo('devin', ${thread}, 'settingsMenu', 'model')`, context);
  assertNativeProject(before?.context, row.workspace, row.threadId);
  if (before.context.app !== row.app) fail('native_window_context_changed');
  if (!before.context.provider) fail('native_settings_receipt_unconfirmed');
  if (before.context.provider !== 'devin-cli') return null;
  if (!before.snapshot || !Array.isArray(before.menu?.items)) fail('native_settings_receipt_unconfirmed');
  const ids = before.menu.items.filter(item => item.id === value);
  const choices = ids.length ? ids : before.menu.items.filter(item => item.label === value);
  if (choices.length !== 1 || !choices[0].id || choices[0].disabled) fail('native_setting_not_available');
  const selected = choices[0].id;
  await recheck();
  checkWindow();
  const request = { cwd: before.context.cwd, snapshot: before.snapshot, value: selected };
  const after = await call(cdp, `nativeSessionAction('devin', ${thread}, 'modelSetting', ${JSON.stringify(request)})`, context);
  if (after?.reason) fail(after.reason);
  try {
    await recheck();
    checkWindow();
    if (!after) fail('native_settings_receipt_unconfirmed');
    assertNativeProject(after?.context, row.workspace, row.threadId);
    const checked = after?.menu?.items?.filter(item => item.checked);
    if (after.context.app !== row.app || after.context.provider !== before.context.provider
        || after.snapshot?.configId !== before.snapshot.configId || after.snapshot?.currentValue !== selected
        || checked?.length !== 1 || checked[0].id !== selected
        || after.menu.items.filter(item => item.id === selected).length !== 1) fail('native_settings_receipt_unconfirmed');
    return { kind: 'model', model: after.menu.model, fast: after.menu.fast,
      items: after.menu.items.map(item => ({ ...item, value: String(item.id ?? item.label) })),
      selection: binding.key, state: 'CONFIRMED', applies_to: 'next_submission' };
  } catch (error) {
    throw Object.assign(error, { outcomeUnknown: before.snapshot.currentValue !== selected });
  }
}

const cursorDraftThread = id => id === 'empty-state-draft' || id.startsWith('draft-');

export async function inspectNativeWindow(cdp, app, allowCursorDraft = false) {
  const startup = await call(cdp, `agentStartupState(${JSON.stringify(app)}, true)`);
  if (!startup) fail('native_window_not_ready');
  const state = await call(cdp, 'agentState()');
  const draft = await call(cdp, 'composerDraft()');
  if (!state || str(state.thread) !== str(startup.thread)) fail('native_window_context_changed');
  return { threadId: str(startup.thread), busy: !!state.busy, waiting: str(state.waiting), draft: !!draft,
    creationReady: app !== 'codex' || await call(cdp,
      `nativeSessionInfo('codex', ${JSON.stringify(str(startup.thread))}, 'creationReady')`) === true,
    context: startup.thread && !(allowCursorDraft && app === 'cursor' && cursorDraftThread(startup.thread))
      ? await readNativeContext(cdp, app, startup.thread) : null };
}

export async function readDesktopDispatchSettings(row, targets, sourceFor, fresh = false) {
  const peers = new Set(fresh ? [] : targets.filter(target => target.app === row.app && target.ws).map(target => target.pageId || target.id));
  peers.delete(row.windowId);
  const read = windowId => sourceFor({ app: row.app, windowId }).cdp.evaluate(helpersCall(
    `nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(row.threadId)}, 'dispatchSettings')`), { timeout: 4000 });
  const [selected, ...others] = await Promise.allSettled([row.windowId, ...peers].map(async id => read(id)));
  if (selected.status !== 'fulfilled' || !selected.value) return null;
  const views = [selected, ...others].filter(view => view.status === 'fulfilled' && view.value).map(view => view.value);
  const completedOwner = row.app === 'devin' && selected.value.completedOwner === true;
  return { ...selected.value, busy: views.some(view => view.busy), waiting: views.some(view => view.waiting),
    statusKnown: selected.value.statusKnown && others.every(view => view.status === 'fulfilled'
      || completedOwner && view.reason?.code === 'CDP_TRANSPORT') };
}

export async function inspectDesktopDispatchWindow(cdp, editorCdp, app) {
  const startup = await call(cdp, `agentStartupState(${JSON.stringify(app)}, true)`);
  if (!startup) fail('native_window_not_ready');
  const id = str(startup.thread);
  const draft = app === 'cursor' && cursorDraftThread(id);
  const [state, context] = await Promise.all([
    call(cdp, `nativeSessionInfo(${JSON.stringify(app)}, ${JSON.stringify(id)}, 'dispatchWindow')`),
    id && !draft ? readNativeContext(cdp, app, id) : null,
  ]);
  if (!state?.ready || state.threadId !== id) fail('native_window_not_ready');
  const roots = state.surface === 'agent'
    ? app === 'cursor' ? [state.agentRoot].filter(Boolean) : context?.roots || []
    : await editorRoots(editorCdp, app === 'devin' ? devinEditorApp : app);
  if (roots.length !== 1 || roots[0].host || !roots[0].root) fail('native_window_project_ambiguous');
  if (context) assertNativeProject(context, roots[0].root, id);
  if (await call(cdp, 'activeThread()') !== id) fail('native_window_context_changed');
  return { ...state, context, workspace: roots[0].root, host: '', creationReady: true };
}

export async function prepareNativeView(view, row, project, { allowBusy = false, preserveDraft = false, desktopDispatch = false } = {}) {
  const cdp = view.cdp, windowId = view.windowId;
  if (typeof view.projectWindowState !== 'function') fail('native_window_safety_unavailable');
  const safety = await view.projectWindowState({ id: windowId }, desktopDispatch ? '' : row.threadId, true);
  const before = desktopDispatch ? await inspectDesktopDispatchWindow(cdp, view.editorCdp, row.app)
    : await inspectNativeWindow(cdp, row.app, true);
  if (desktopDispatch && !samePath(before.workspace, project)) fail('native_project_context_mismatch');
  const sameThread = before.threadId === row.threadId;
  const busy = desktopDispatch ? safety.terminalBusy || sameThread && before.busy : safety.busy || before.busy;
  if ((busy || before.waiting) && !(allowBusy && sameThread)
      || (safety.draft || before.draft) && !(preserveDraft && sameThread)) fail('native_window_busy_waiting_or_draft');
  const cursorRoots = row.app === 'cursor' && !desktopDispatch ? await editorRoots(view.editorCdp, row.app) : null;
  if (cursorRoots && (project ? !cursorRoots.some(root => !root.host && samePath(root.root, project))
      : cursorRoots.length !== 0)) fail('native_project_context_mismatch');
  if (cursorRoots && !sameThread && (cursorDraftThread(before.threadId) || before.context?.projectless === true)) {
    // In an empty renderer, a confirmed projectless target is legal. A
    // project-bearing target still requires the existing exact single root.
    if (project && (cursorRoots.length !== 1 || cursorRoots[0].host || !samePath(cursorRoots[0].root, project))) fail('native_project_context_mismatch');
  } else if (before.context) assertNativeProject(before.context, project, before.threadId);
  const target = await readNativeContext(cdp, row.app, row.threadId);
  assertNativeProject(target, project, row.threadId);
  if (before.threadId !== row.threadId) {
    if (desktopDispatch) {
      const latest = await call(cdp, `nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(before.threadId)}, 'dispatchWindow')`);
      if (!latest?.ready || latest.waiting || latest.draft) fail('native_window_busy_waiting_or_draft');
      const status = await call(cdp, `nativeSessionInfo(${JSON.stringify(row.app)}, ${JSON.stringify(row.threadId)}, 'dispatchSettings')`);
      if (!status?.statusKnown || !allowBusy && (status.busy || status.waiting)) fail('session_busy_or_waiting');
    }
    if (row.app === 'codex') {
      if (!await view.selectCodexThread(row.threadId)) fail('native_thread_selection_failed');
      await view.adoptCodexThread(row.threadId);
    } else {
      // reuseWindow avoids Devin ensureDevinIde and Cursor source-window routing.
      await view.adapter.openAgent.call(view, row.threadId, '', { reuseWindow: true,
        ...(desktopDispatch && row.app === 'devin' ? { dispatchAgent: true, projectRoot: project } : {}) });
    }
  }
  if (view.cdp !== cdp || view.windowId !== windowId) fail('native_window_context_changed');
  const after = desktopDispatch ? await inspectDesktopDispatchWindow(cdp, view.editorCdp, row.app)
    : await inspectNativeWindow(cdp, row.app);
  if (desktopDispatch && !samePath(after.workspace, project)) fail('native_project_context_mismatch');
  if (after.threadId !== row.threadId) fail('native_thread_selection_failed');
  if ((after.busy || after.waiting) && !allowBusy || after.draft && !preserveDraft) fail('native_window_busy_waiting_or_draft');
  assertNativeProject(after.context, project, row.threadId);
  if (row.app === 'cursor' && !project && (await editorRoots(view.editorCdp, row.app)).length)
    fail('native_project_context_mismatch');
  SessionBinding.commit(view, { threadId: row.threadId, selectedThread: row.threadId, bindingReady: true });
  await view.assertSelectedThread();
}

export async function createNativeSessionOnView(view, task, beforeCreate) {
  const cdp = view.cdp, windowId = view.windowId;
  if (typeof view.projectWindowState !== 'function') fail('native_window_safety_unavailable');
  const safety = await view.projectWindowState({ id: windowId }, '', true);
  const desktopDispatch = ['cursor', 'devin'].includes(task.app) && !!task.routing_settings;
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
  const creationContext = task.app === 'codex' ? {
    ...(before.context || { host: '', cwd: task.project, roots }), app: 'codex', threadId: before.threadId,
  } : undefined;
  let threadId, modelUnconfirmed;
  beforeCreate?.();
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
    } else if (task.app === 'cursor') {
      threadId = await call(cdp, `nativeSessionAction('cursor', '', 'createProjectChat', ${JSON.stringify(task.project)})`);
    } else {
      const created = await call(cdp, `nativeSessionAction(${JSON.stringify(task.app)}, ${JSON.stringify(before.threadId)}, 'create', ${JSON.stringify({
        root: task.project, requestId: task.task_id, role: 'main', title: 'RA MCP Task ' + task.task_id.slice(0, 8),
      })})`, creationContext);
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
    if ((task.app === 'codex' || desktopDispatch) && !threadId) {
      // Creation can ACK its identity before the later context read fails.
      // Read only the exact original request record; never create or send again.
      try {
        const record = await call(cdp, `nativeSessionInfo(${JSON.stringify(task.app)}, ${JSON.stringify(before.threadId)}, 'creation', ${JSON.stringify(task.task_id)})`, creationContext);
        if (typeof record?.nativeThreadId === 'string' && record.nativeThreadId
            && record.nativeThreadId.length <= 256 && !/[\0\r\n]/.test(record.nativeThreadId)) threadId = record.nativeThreadId;
      } catch { /* The original creation outcome remains UNKNOWN. */ }
    }
    throw Object.assign(error, { outcomeUnknown: true,
      ...(typeof threadId === 'string' && threadId && threadId !== before.threadId && threadId.length <= 256
        ? { created_session: { window_id: windowId, thread_id: threadId } } : {}) });
  }
}
