import { timing } from '../../task-timing.mjs';
import { failDesktopTask as fail } from './desktop-task-errors.mjs';
import fs from 'node:fs';
import { cdpRead } from '../../cdp.mjs';
import { helpersCall, PAGE_SRC } from '../../page/build.mjs';
import { nativeWindow, nativeWindowAt } from '../../native-windows.mjs';
import { agentDefinitions } from '../../agents/definitions.mjs';
import { IS_WIN } from '../../../lib/platform.mjs';
import { sameWindowsRealProject } from '../../../lib/platform/windows.mjs';

export const str = value => value == null ? '' : String(value);
export { failDesktopTask as fail } from './desktop-task-errors.mjs';
export const contextFor = row => ({ app: row.app, host: '', threadId: row.threadId });
export const isNativeWindowChange = error => (error?.code || error?.message) === 'native_window_context_changed';

// A read may acquire a new renderer for its original session and project.
export async function retryNativeWindowRead(select, read) {
  let original;
  const selectSameSession = async () => {
    const selected = await select();
    const { app, windowId, threadId, workspace } = selected.row;
    const backend = !!selected.verdict.backend;
    if (original && (app !== original.app || windowId !== original.windowId || threadId !== original.threadId))
      fail('binding_mismatch');
    if (original && workspace !== original.workspace) fail('native_project_context_mismatch');
    if (original && backend !== original.backend) fail('native_window_context_changed');
    original ??= { app, windowId, threadId, workspace, backend };
    return selected;
  };
  const attempt = async () => {
    const selected = await selectSameSession();
    if (selected.verdict.backend) return read(selected);
    return read(selected, async () => {
      const current = await selectSameSession();
      if (current.verdict.target?.ws !== selected.verdict.target?.ws)
        fail('native_window_context_changed');
      return current;
    });
  };
  try { return await attempt(); }
  catch (error) {
    if (original?.backend || !isNativeWindowChange(error)) throw error;
    cdpRead.getStore()?.throwIfAborted();
    return attempt();
  }
}

export const call = (cdp, expression, context) => {
  if (!agentDefinitions[context?.app]?.task?.backgroundDesktop) return cdp.evaluate(helpersCall(expression, context), { timeout: timing('desktop_context_read') });
  const attached = nativeWindow(cdp), source = nativeWindowAt(cdp.wsUrl);
  if (!source || attached && attached !== source || !attached && source.cdp !== cdp
      || source.cdp.wsUrl !== cdp.wsUrl || (source.app || source.win?.app) !== context.app)
    fail('codex_exact_native_window_unavailable');
  return source.composerCall(expression, context);
};
export const samePath = (a, b) => {
  if (IS_WIN) return sameWindowsRealProject(a, b);
  if (!a || !b) return false;
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
};

export function assertNativeProject(context, project, threadId) {
  // The realpath comparator deliberately rejects empty paths. Only an explicit
  // Cursor empty-workspace context can match an empty requested project.
  const projectless = agentDefinitions[context?.app]?.task?.projectlessContext && project === '' && context.cwd === ''
    && context.projectless === true && Array.isArray(context.roots) && context.roots.length === 0;
  if (!context || context.host || str(context.threadId) !== str(threadId)
      || (!projectless && !samePath(context.cwd, project)) || context.roots?.some(root => root.host))
    fail('native_project_context_mismatch');
}

export async function readNativeContext(cdp, app, threadId) {
  const expression = `nativeSessionInfo(${JSON.stringify(app)}, ${JSON.stringify(threadId)}, 'context')`;
  if (!IS_WIN || !(agentDefinitions[app]?.task?.rendererProfile === 'tabbed-session')) return call(cdp, expression);

  // Cdp.evaluate can join a helper installation started with a longer deadline.
  const deadline = AbortSignal.timeout(timing('desktop_context_budget')), parent = cdpRead.getStore();
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  let context;
  try {
    context = await cdpRead.run(signal, () => cdp.evaluate(helpersCall(expression), { timeout: timing('desktop_context_eval') }));
  } catch (error) {
    const firstLine = typeof error?.message === 'string' ? error.message.split(/\r?\n/, 1)[0] : '';
    if ((deadline.aborted && error === deadline.reason)
        || (error?.code === 'CDP_TRANSPORT' && firstLine === 'CDP 调用超时: Runtime.evaluate')
        || firstLine === 'Error: native_devin_context_catalog_timeout')
      throw Object.assign(new Error('native_cdp_timeout', { cause: error }), { code: 'native_cdp_timeout', outcomeUnknown: false });
    if (firstLine === 'Error: Devin 原生目录尚未提供这个会话的项目路径') fail('native_project_context_unavailable');
    throw error;
  }
  if ((agentDefinitions[context?.app]?.task?.rendererProfile === 'tabbed-session') && context.threadId === threadId && !context.host
      && (typeof context.cwd !== 'string' || !context.cwd.trim())) fail('native_project_context_unavailable');
  return context;
}

// These task reads share the existing page closure so they can use the native
// transcript projections without adding another page export.
const desktopPage = PAGE_SRC.slice(0, PAGE_SRC.lastIndexOf('\n  return {'));
export const readDesktopPage = (cdp, row, expression) => cdp.evaluate(
  `${desktopPage}
  return ${expression};
})(${JSON.stringify(contextFor(row))})`, { timeout: timing('desktop_context_read') });

export function nativeQuestionAnswers(answers, questions) {
  if (!Array.isArray(answers) || answers.length !== questions.length) fail('invalid_question_answers');
  return answers.map((entry, i) => {
    const values = typeof entry === 'string' ? [entry] : entry, question = questions[i];
    if (!Array.isArray(values) || !values.length || values.length > 20
        || !question.allowMultiple && values.length !== 1
        || values.some(value => typeof value !== 'string' || !value.trim() || value.length > 4000 || value.includes('\0')
          || !value.isWellFormed()) || new Set(values).size !== values.length) fail('invalid_question_answers');
    let free = 0;
    for (const value of values) {
      const matches = question.options.filter(option => option === value).length;
      if (matches > 1) fail('native_question_option_ambiguous');
      if (!matches && (!question.allowCustom || ++free > 1)) fail('native_question_option_not_exact');
    }
    return values;
  });
}
