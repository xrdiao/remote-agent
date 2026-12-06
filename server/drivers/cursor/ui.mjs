import { timing } from '../../task-timing.mjs';
import { cursorComposer } from './composer.mjs';
import { grokUi } from './acp/ui.mjs';
import { GROK_WINDOW } from './acp/client.mjs';
import { grokAcp, isGrokThread } from './acp/state.mjs';
import { agentDefinitions } from '../../agents/definitions.mjs';
import { stopWindowThread, windowQueue } from '../../apps/capabilities/window-actions.mjs';
import { Cdp, cdpRead, awaitCdpRead, pollUntil } from '../../cdp.mjs';
import { changeDesktopFiles, desktopUsageContext, showDesktopSettings, terminalProjectFromRoots, withDesktopFiles } from '../../apps/capabilities/desktop-editor.mjs';
import { fusionModelMenu } from '../../apps/capabilities/fusion-model-menu.mjs';
import { ConversationRef, SessionBinding } from '../../session/binding.mjs';
import { localFilePath, mod, samePath } from '../../../lib/platform.mjs';
import { cursorSource } from '../../native-windows.mjs';
import { editorRoots } from '../../../lib/files.mjs';
import { helpersCall, PAGE_SRC } from '../../page/build.mjs';
import { cursorUsage } from '../../agent/primitives.mjs';
import { activateQueuedAction } from '../../agent/queued-action.mjs';
import { ownedProjectWindow, rememberCursorSessionProject, storedProjectSession } from '../../project-windows.mjs';
import { listWindows } from '../../windows.mjs';

// Phone viewers of the same window share its native menu/thought UI.
const cursorUiReads = new Map();

async function answerCursorQuestion(_qi, _oi, part, text, message) {
  const binding = ConversationRef.capture(this);
  await this.assertSelectedThread();
  binding.assertCurrent(this);
  if (!message?.nativeQuestionId || !binding.threadId) throw new Error('原生问题已更新，请重新查看');
  const args = { id: message.nativeQuestionId, questionId: message.questionId, optionId: message.optionId, part, text };
  const result = await binding.cdp.evaluate(helpersCall(
    `nativeSessionAction('cursor', ${JSON.stringify(binding.threadId)}, 'question', ${JSON.stringify(args)})`,
    { app: 'cursor', threadId: binding.threadId }));
  binding.assertCurrent(this);
  if (result !== true) throw Object.assign(new Error('Cursor 尚未确认收到回答，请核对原生请求'), { outcomeUnknown: true });
  this.refreshSoon(300);
  return part === 'option' ? 'selected' : result;
}

async function cursorQueueDelivery(message, action) {
  const binding = ConversationRef.capture(this);
  await this.assertSelectedThread();
  binding.assertCurrent(this);
  const request = { id: String(message.id), runId: message.runId };
  const result = await binding.cdp.evaluate(helpersCall(
    `nativeSessionAction('cursor', ${JSON.stringify(binding.threadId)}, ${JSON.stringify(action)}, ${JSON.stringify(request)})`));
  if (binding.isCurrent(this)) this.refreshSoon(300);
  return result;
}

const projectPanelHidden = `(() => {
  const workbench = document.querySelector('.monaco-workbench');
  const panel = workbench?.querySelector('.part.auxiliarybar');
  return !!panel && (workbench.classList.contains('noauxiliarybar') || panel.getBoundingClientRect().width === 0);
})()`;

// Implementation support; runtime availability comes from the selected view and native menus.
export const capabilities = agentDefinitions.cursor.ui.capabilities;

const grokAddress = request => {
  const window = request.windowId || (request.id?.includes(':') ? request.id : '');
  return { window, backend: window === GROK_WINDOW || window === 'cursor:' + GROK_WINDOW };
};

export const navigation = {
  openLocalProjectWithoutWindow(request) {
    return this.useProject(request.project.root, request.newSession === true, request.threadId || '', '', request.windowId || '', { desktopApp: 'cursor' });
  },
  explicitBackendAttach(request) {
    const { window, backend } = grokAddress(request);
    if (backend && request.threadId && !isGrokThread(request.threadId) || window && !backend && isGrokThread(request.threadId))
      throw new Error('Cursor 的后台与桌面会话不能跨传输打开');
    if (backend || isGrokThread(request.threadId)) return request;
  },
  async backendAttach(request) {
    if (this.fusionBinding || request.projectSwitch || request.project || request.threadId || grokAddress(request).window) return;
    if ((await listWindows(null, 'cursor', { desktopOnly: true })).length) return;
    if ((await grokAcp.probe()).available) return { ...request, windowId: GROK_WINDOW };
  },
  restoreCompatible(request, saved) {
    const track = value => grokAddress(value).backend || isGrokThread(value.threadId);
    return track(request) === track(saved);
  },
  openLocalProjectDirectly: () => true,
  windowUnavailable: () => '所选 Cursor 桌面窗口未就绪，请检查编辑器是否支持 CDP 调试端口并重新选择',
  backendProject(root, newSession, threadId, { desktop } = {}) {
    if (desktop && isGrokThread(threadId)) throw new Error('Cursor 的后台与桌面会话不能跨传输打开');
    if (!desktop && (isGrokThread(threadId) || !threadId && this.nativeTransport === GROK_WINDOW))
      return { project: { root }, newSession, threadId };
  },
  async projectSession(thread, stored) {
    const row = await this.cdp.evaluate(helpersCall(`nativeSessionInfo('cursor', ${JSON.stringify(thread)}, 'context')`));
    const root = row.cwd || (!row.projectless && stored?.workspaceConfirmed && stored.workspace);
    return { row, root, context: row };
  },

  readProjectWindow(probe) { return probe.evaluate(`(() => {
            const h = ${PAGE_SRC};
            const surface = h.devinSurface();
            const state = surface === 'editor' ? h.agentState() : null;
            const list = surface === 'editor' ? (h.devinSession()?.tabs || []).map(t => ({ id: 'tab:' + t.id, title: t.title, current: t.active, running: t.active && !!state?.busy })) : h.agentList();
            return { list, surface };
          })()`); },

  async prepareProjectPanel(pending) {
    await this.adapter.ensureProjectPanel.call(this);
    if (!pending.threadId && !pending.newSession) {
      const thread = await this.waitFor(`nativeSessionInfo('cursor', '', 'projectThread', ${JSON.stringify(pending.root)})`, 250);
      if (!thread) throw new Error('Cursor 项目会话尚未就绪，请重试');
      if (this.threadId !== thread) this.clearViewState();
      SessionBinding.commit(this, { threadId: thread, selectedThread: thread });
    } else if (!pending.newSession && !await this.waitFor('agentStartupState("cursor")', 250))
      throw new Error('Cursor 项目已切换，会话面板尚未就绪');
    if (pending.threadId && pending.reopening) {
      let ready = false;
      for (let i = 0; i < 100 && !ready; i++) {
        ready = await this.cdp.evaluate(`(() => { const h = ${PAGE_SRC}; h.nativeSessionInfo('cursor', ${JSON.stringify(pending.threadId)}); return !!window.__remoteAgentCursorServices; })()`);
        if (!ready) await new Promise(resolve => setTimeout(resolve, 150));
      }
      if (!ready) throw new Error('项目已打开，Cursor 原生会话目录尚未就绪');
    }
  },
  projectCreationRoot(root) { return root; },
  verifyEditorProject() { return this.winTitle !== 'Cursor Agents'; },

  async recycleProjectWindow(projectPages, real, editor, matching, signal) {
    const app = 'cursor';
    let target;
    for (const page of projectPages) {
      if (page.title === 'Cursor Agents' && !ownedProjectWindow(app, page.id)) continue;
      const state = await this.projectWindowState(page, '', true);
      if (state.busy || state.draft) continue;
      const cdp = new Cdp(page.webSocketDebuggerUrl);
      let nativeWindowId;
      try {
        await cdp.connect();
        const lifecycle = await cdp.evaluate(helpersCall('projectWindowProbe()'));
        if (!lifecycle.ready || lifecycle.dirty || lifecycle.dialog || lifecycle.agentBusy || lifecycle.terminalBusy) continue;
        // The default unowned Cursor Agents window must not be repurposed.
        nativeWindowId = lifecycle.windowId;
        this.stopChatUpdates();
        this.bindingReady = false;
        if (this.editorCdp?.wsUrl === page.webSocketDebuggerUrl) this.detach();
        if (!await cdp.evaluate(helpersCall(`nativeSessionAction('cursor', '', 'project', ${JSON.stringify(real)})`))) continue;
      } finally { cdp.close(); }
      const deadline = Date.now() + 25000;
      while (!target && Date.now() < deadline) {
        const pages = await (await fetch(`${editor.url}/json/list`, { signal })).json();
        const candidates = await matching(pages.filter(p => p.type === 'page' && /workbench/.test(p.url)
          && (p.id === page.id || !projectPages.some(previous => previous.id === p.id))));
        for (const candidate of candidates) {
          if (candidate.id === page.id) { target = candidate; break; }
          if (nativeWindowId == null) continue;
          const rebound = new Cdp(candidate.webSocketDebuggerUrl);
          try {
            await rebound.connect();
            if (await rebound.evaluate('window.vscode?.context?.configuration?.()?.windowId') === nativeWindowId) {
              target = candidate;
              break;
            }
          } finally { rebound.close(); }
        }
        if (!target) await awaitCdpRead(new Promise(resolve => setTimeout(resolve, 150)));
      }
      if (!target) throw new Error('Cursor 绑定窗口尚未完成项目切换');
      return target;
    }
  },

  threadCarrier(req) {
    if (!isGrokThread(req.threadId)) return cursorSource(req.threadId, req.project);
  },

  canReuseWindow(req, source) {
    return !isGrokThread(req.threadId) && (!source || source.cdp.wsUrl === this.cdp.wsUrl);
  },

  async sameWindowOptions(req, origin) {
    const id = req.threadId.replace(/^tab:/, '');
    const [{ trust, context }, roots] = await Promise.all([
      this.editorCdp.evaluate(`(async () => {
        const h = ${PAGE_SRC}, trust = h.workspaceTrustState();
        return { trust, context: !trust.required
          ? await h.nativeSessionInfo('cursor', ${JSON.stringify(id)}, 'context') : null };
      })()`),
      editorRoots(this.editorCdp, 'cursor'),
    ]);
    origin.assertCurrent(this);
    const project = req.project || context?.roots[0];
    const belongs = project?.root ? this.projectMatches(roots, project.root, project.host || '')
      && (!context || this.projectMatches(context.roots, project.root, project.host || ''))
      : context?.projectless && !roots.length;
    if (!trust.required && belongs) return { context, reuseWindow: true };
  },

  async bindThreadCarrier(req, source) {
    const context = await source.cdp.evaluate(helpersCall(`nativeSessionInfo('cursor', ${JSON.stringify(req.threadId)}, 'context')`));
    const roots = await editorRoots(source.cdp, 'cursor'), expected = req.project || context.roots[0];
    if (context.projectless ? !roots.length : expected && this.projectMatches(roots, expected.root, expected.host))
      return { ...req, id: source.win.id, windowId: source.win.id, project: null };
    return req;
  },
};

const readMenu = function (kind, requestId) { return this.readCursorMenu(kind, requestId); };
const pickMenu = function (kind, label) { return this.withCursorUiRead(() => this.pickCursorMenu(kind, label)); };

export const adapter = {
  attachBackend: grokUi.attach,
  setBackendMode: grokUi.setMode,
  detach: grokUi.detach,
  async discoverAdditionalWindows(report) {
    const state = await grokAcp.probe();
    if (!state.available) {
      report?.push({ app: 'cursor', windows: 0, error: state.reason });
      return [];
    }
    report?.push({ app: 'cursor', windows: 1, transport: 'cursor:acp' });
    return [{ id: 'cursor:' + GROK_WINDOW, app: 'cursor', title: 'Grok', kind: 'local',
      windowId: GROK_WINDOW, transportLabel: 'Grok ACP' }];
  },
  async sessionMissing(selection) {
    if (selection.windowId !== GROK_WINDOW || !isGrokThread(selection.threadId)) return;
    const rows = await grokAcp.list(selection.project.root);
    return !rows.some(row => row.id === selection.threadId);
  },
  answerTerminalButton(item, actionId, label) {
    if (!actionId || !['Run', 'Skip'].includes(label)) return;
    return this.cdp.evaluate(helpersCall(`nativeSessionAction('cursor', ${JSON.stringify(this.threadId)}, 'terminalPermission', ${JSON.stringify({ item, actionId, label })})`));
  },

  async readPlan(windows, probe, current) {
    for (const win of windows) {
      if (current()) return;
      if (!win.ws) continue;
      const plan = await probe(win.ws, win.app, win.id, async cdp => {
        return (await cdp.evaluate(helpersCall('readUsage()')))?.plan || '';
      }).catch(() => {});
      if (plan) return plan;
    }
  },
  nativeMenus: {
    read: { model: readMenu, effort: readMenu, mode: readMenu, fast: readMenu },
    pick: { model: pickMenu, effort: pickMenu, mode: pickMenu, fast: pickMenu },
  },
  async ensureProjectPanel(checkStartup = false) {
    const { hidden, ready } = await this.cdp.evaluate(`(() => {
      const hidden = ${projectPanelHidden};
      return { hidden, ready: !hidden && ${checkStartup ? `!!${helpersCall('agentStartupState("cursor")')}` : 'false'} };
    })()`);
    if (!hidden) return ready;
    await this.withFocus(() => this.key(mod('i')));
    if (!await this.waitFor('agentStartupState("cursor")', 250)) throw new Error('Cursor 会话面板尚未就绪');
    return true;
  },
  async newChat(project = '') {
    const origin = ConversationRef.capture(this);
    await this.adapter.ensureProjectPanel.call(this);
    const coldProject = project && this.winTitle !== 'Cursor Agents'
      && !await origin.cdp.evaluate(helpersCall('agentStartupState("cursor")'));
    let materialized = '';
    if (coldProject) {
      const roots = await editorRoots(this.editorCdp, 'cursor');
      if (!this.projectMatches(roots, project, '')) throw new Error('当前窗口不属于所选项目，尚未创建会话');
      const entry = await this.waitFor(`nativeSessionInfo('cursor', '', 'projectCreationEntry')`, 50);
      if (!entry) throw new Error('Cursor 原生新建会话入口尚未就绪');
      if (entry === 'toolbar') {
        origin.assertCurrent(this);
        const before = await origin.cdp.evaluate(helpersCall('activeThread()'));
        await this.pressControl('newChat');
        // Cursor may reveal an empty draft without creating a stored conversation.
        const mounted = await this.waitFor(`nativeSessionInfo('cursor', '', 'projectCreationDraft')`, 50);
        if (!mounted) throw new Error('Cursor 新会话输入区尚未就绪');
        if (mounted.thread && mounted.thread !== 'empty-state-draft' && mounted.thread !== before) materialized = mounted.thread;
      }
    }
    origin.assertCurrent(this);
    const before = project ? '' : await origin.cdp.evaluate(helpersCall('activeThread()'));
    const created = project ? materialized
      || await origin.cdp.evaluate(helpersCall(`nativeSessionAction('cursor', '', 'createProjectChat', ${JSON.stringify(project)})`)) : '';
    if (!project) await this.pressControl('newChat');
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 150));
      const chat = await this.cdp.evaluate(helpersCall('extract()'));
      if (!chat || (project ? !created || chat.thread !== created || chat.items.length : chat.thread === before && chat.items.length)) continue;
      if (project) {
        const context = await cursorThreadContext(this.cdp, chat.thread);
        if (!context.roots.some(root => !root.host && samePath(root.root, project)))
          throw new Error('Cursor 新会话的原生工作区与所选项目不一致');
        rememberCursorSessionProject(chat.thread, project, this.windowId);
      }
      origin.assertCurrent(this);
      cdpRead.getStore()?.throwIfAborted();
      this.clearViewState();
      SessionBinding.commit(this, { threadId: chat.thread || '', selectedThread: this.selectedThread === undefined ? undefined : chat.thread || '' });
      await this.currentRoots();
      this.publishThread('已新建对话');
      this.lastChatAt = 0;
      await this.pollChat();
      return chat;
    }
    throw new Error(project ? 'Cursor 新会话输入区尚未就绪' : '新建对话没有生效');
  },

  // A cold start keeps the native home/new-chat view.
  async openDefaultSession() {
    await this.adapter.ensureProjectPanel.call(this);
    const st = await this.waitFor('agentStartupState("cursor")', 250);
    if (!st) throw new Error('Cursor 项目与会话尚未就绪，请重试');
  },

  async openAgent(id, title = '', { reuseWindow = false, context } = {}) {
    if (!id || id.length > 200) throw new Error('这条 Agent 已经不在列表里');
    const origin = ConversationRef.capture(this);
    const source = !reuseWindow && !this.fusionBinding && cursorSource(id);
    if (source && source.cdp.wsUrl !== this.cdp.wsUrl) {
      const context = await source.cdp.evaluate(helpersCall(`nativeSessionInfo('cursor', ${JSON.stringify(id)}, 'context')`));
      const roots = await editorRoots(source.cdp, 'cursor');
      if (context.projectless ? !roots.length : context.roots.some(root => this.projectMatches(roots, root.root, root.host))) {
        origin.assertCurrent(this);
        return this.attach({ id: source.win.id, windowId: source.win.id, threadId: id });
      }
    }
    const switching = this.switchingThread;
    let confirmed = false;
    this.switchingThread = true;
    try {
      const open = () => origin.cdp.evaluate(`(async () => {
        const h = ${PAGE_SRC}, id = ${JSON.stringify(id)};
        if (${projectPanelHidden}) return { hidden: true };
        h.nativeSessionInfo('cursor', id);
        if (!window.__remoteAgentCursorServices) return { starting: true };
        const info = ${JSON.stringify(context?.threadId === id ? context : null)} ?? await h.nativeSessionInfo('cursor', id, 'context');
        if (!window.__remoteAgentCursorServices) throw new Error('Cursor 原生会话目录尚未就绪');
        if (!info) throw new Error('Cursor 原生目录中没有这个会话');
        const peek = await window.__remoteAgentCursorServices.data.composerDataHandleManager.peekComposerData(id);
        const data = peek?.source === 'memory' ? peek.handle.data : peek?.data;
        if (!data) throw new Error('Cursor 原生目录中没有这个会话');
        if (data.isArchived) throw new Error('这个 Cursor 会话已归档');
        if (h.activeThread() !== id) await window.__remoteAgentCursorServices.composer.openComposer(id);
        return { info, ready: h.cursorChatReady(id) };
      })()`);
      let opened = await open();
      if (opened.hidden || opened.starting) {
        if (opened.hidden) await this.withFocus(() => this.key(mod('i')));
        if (!await this.waitFor('agentStartupState("cursor")', 250)) throw new Error('Cursor 会话面板尚未就绪');
        origin.assertCurrent(this);
        opened = await open();
        if (!opened.info) throw new Error('Cursor 会话面板尚未就绪');
      }
      const ready = await pollUntil(i => i === 0 && opened.ready
        || origin.cdp.evaluate(helpersCall(`cursorChatReady(${JSON.stringify(id)})`)),
      { timeout: timing('cursor_composer_ready'), delays: timing('cursor_composer_poll') });
      if (!ready) throw new Error('会话切换没有生效');
      origin.assertCurrent(this);
      cdpRead.getStore()?.throwIfAborted();
      if (this.threadId !== id) this.clearViewState();
      SessionBinding.commit(this, { threadId: id, selectedThread: id });
      const roots = cursorContextRoots(id, opened.info);
      await this.currentRoots(roots, cursorImageProject(id, opened.info, roots));
      this.publishThread('已切换会话');
      confirmed = true;
    } finally {
      this.switchingThread = switching;
      this.lastChatAt = 0;
      if (!switching && confirmed) {
        this.publishThread();
        await this.pollChat(true, true);
      }
    }
  },

  async listAgents(silent, readOnly, emit) {
    const list = readOnly && this.cdp.nativeWindow?.catalogAt ? structuredClone(this.cdp.nativeWindow.catalog)
      : await this.cdp.evaluate(helpersCall("nativeSessionInfo('cursor', '', 'list')"));
    emit({ list: list || [], loading: list === null });
  },

  async currentRoots(captureImageProject) {
    if (this.nativeTransport === GROK_WINDOW) return grokUi.roots.call(this);
    if (this.threadId) {
      const id = this.threadId, context = await cursorThreadContext(this.cdp, id);
      const roots = cursorContextRoots(id, context);
      captureImageProject?.(cursorImageProject(id, context, roots));
      return roots;
    }
    if (this.winTitle === 'Cursor Agents') {
      const workspace = await this.cdp.evaluate(helpersCall('cursorWorkspace()'));
      return workspace && !workspace.host ? [{ ...workspace, root: localFilePath(workspace.root) }] : [];
    }
    return (await editorRoots(this.editorCdp, 'cursor')).filter(w => !w.host);
  },

  async queueAction(id, action) {
    const call = a => this.cdp.evaluate(helpersCall(`queueTarget(${JSON.stringify(String(id))}${a ? `, ${JSON.stringify(a)}` : ''})`));
    return activateQueuedAction(this, call, action);
  },

  async editQueued(id, text) {
    const focus = () => this.cdp.evaluate(helpersCall(`focusQueueEdit(${JSON.stringify(String(id))})`));
    let ok = false;
    for (let i = 0; i < 10 && !ok; i++) {
      await new Promise(r => setTimeout(r, 100));
      ok = await focus();
    }
    if (!ok) throw new Error(this.appMessage('{app} 没有进入编辑状态，没改动'));
    await this.key(mod('A'));
    await this.typeText(text);
    if (!await this.cdp.evaluate(helpersCall(`saveQueueEdit(${JSON.stringify(String(id))})`))) throw new Error('Cursor 队列保存入口已不可用');
    if (!await this.waitFor(`queueText(${JSON.stringify(String(id))}, false)?.trim() === ${JSON.stringify(text.trim())}`, 40))
      throw new Error('Cursor 尚未确认排队消息已保存，请核对队列后重试');
    this.pollChat(true).catch(() => {});
    return { queueId: id };
  },

  changeAction: changeDesktopFiles,

  async listChanges() {
    const s = await this.withFiles(async s => s);
    this.emit({ t: 'changes', ...s });
  },

  async mentionQuery(q, cat, seq, trigger) {
  },

  withFiles: withDesktopFiles,

  terminalProject: terminalProjectFromRoots,
  usageContext: desktopUsageContext,

  async accountUsage(request, automatic) {
    return this.readCursorUsage(automatic);
  },

  ...cursorComposer,

  async fileAgentMarks(f, text, changes, diff) {
    return null;
  },

  async pickModelMenu(label) {
    return false;
  },

  showSettings: showDesktopSettings,
};

function cursorThreadContext(cdp, id) {
  return cdp.evaluate(helpersCall(`nativeSessionInfo('cursor', ${JSON.stringify(id)}, 'context')`));
}

function cursorContextRoots(id, context) {
  if (!context.roots.length && !context.projectless) {
    const saved = storedProjectSession('cursor', id);
    if (saved?.workspaceConfirmed) return [{ root: saved.workspace, host: '' }];
  }
  return context.roots.filter(root => !root.host).map(root => ({ ...root, root: localFilePath(root.root) }));
}

function cursorImageProject(id, context, roots) {
  if (context.threadId !== id) return null;
  if (context.cwd) return { root: context.cwd, host: context.host || '' };
  // cursorContextRoots may recover this conversation's confirmed native project.
  return roots[0] || null;
}

export const methods = {
async readCursorMenu(kind, requestId) {
  const sel = this.sel, context = { app: 'cursor', threadId: this.threadId };
  const data = await this.cdp.evaluate(`(async () => {
    const h = ${PAGE_SRC.slice(0, -2)}(${JSON.stringify(context)});
    await h.nativeSessionInfo('cursor', ${JSON.stringify(this.threadId)}, 'context');
    return { items: ${kind === 'mode' ? `h.nativeSessionInfo('cursor', ${JSON.stringify(this.threadId)}, 'mode').items` : kind === 'model' ? 'h.modelItemsFast()' : 'h.effortItems(true)'},
      fast: h.fastInfo(), model: h.agentModelName() };
  })()`);
  if (kind === 'model' && !data.items?.length) throw new Error('Cursor 原生模型列表尚未就绪，请重试');
  if (kind === 'mode' && !data.items?.length) throw new Error('该 Cursor 会话未提供原生模式选项');
  if (this.sel === sel) this.emit({ t: 'menu', kind, ...data, requestId, sel: this.selectionKey() });
},

async pickCursorMenu(kind, label) {
  const context = { app: 'cursor', threadId: this.threadId };
  const confirmed = await this.cdp.evaluate(`(async () => {
    const h = ${PAGE_SRC.slice(0, -2)}(${JSON.stringify(context)});
    await h.nativeSessionInfo('cursor', ${JSON.stringify(this.threadId)}, 'context');
    const label = ${JSON.stringify(label)};
    if (${JSON.stringify(kind)} === 'mode') {
      if (!await h.nativeSessionAction('cursor', ${JSON.stringify(this.threadId)}, 'mode', label)) return false;
      return h.nativeSessionInfo('cursor', ${JSON.stringify(this.threadId)}, 'mode').items.some(item => item.checked && item.label === label);
    }
    if (${JSON.stringify(kind)} === 'model') {
      if (!await h.nativeSessionAction('cursor', ${JSON.stringify(this.threadId)}, 'model', label)) return false;
      return h.modelItemsFast().some(item => item.checked && item.label === label);
    }
    if (${JSON.stringify(kind)} === 'fast') {
      if (!await h.pickFast(label === 'on')) return false;
      const fast = h.fastInfo();
      return fast?.on === (label === 'on') ? { fast } : false;
    }
    if (!await h.pickEffort(label)) return false;
    return h.effortItems().some(item => item.checked && item.label === label);
  })()`);
  if (!confirmed) throw new Error('Cursor 尚未确认设置，请重新读取原生菜单');
  if (kind === 'fast') this.emit({ t: 'fastState', sel: this.selectionKey(), ...confirmed });
  this.refreshModelChat().catch(() => {});
},

async withCursorUiRead(fn) {
  const cdp = this.cdp, sel = this.sel, key = cdp.wsUrl;
  const previous = cursorUiReads.get(key);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  cursorUiReads.set(key, pending);
  try {
    if (previous) await previous;
    if (this.cdp === cdp && this.sel === sel) return await fn();
  } finally {
    release();
    if (cursorUiReads.get(key) === pending) cursorUiReads.delete(key);
  }
},

withCursorFiles: withDesktopFiles,

async readCursorUsage(automatic = false) {
  const editorCdp = this.editorCdp || this.cdp;
  const unavailable = { missing: true, quota: [], limits: [], detail: 'Cursor 桌面未返回 Plan & Usage 额度' };
  if (automatic) {
    const usage = await editorCdp.evaluate(helpersCall('readUsage()'));
    if (usage?.limits?.length && !usage.loading && !usage.missing) {
      cursorUsage.data = { ...usage, updated: Date.now() };
      return cursorUsage.data;
    }
    if (cursorUsage.data) return { ...cursorUsage.data, cached: true };
    if (!cursorUsage.initial) cursorUsage.initial = this.withFocus(() => this.readCursorUsage(false))
      .finally(() => { cursorUsage.initial = null; });
    return cursorUsage.initial;
  }
  const wasOpen = await editorCdp.evaluate(helpersCall('settingsOpen()'));
  await this.ensureSettings(editorCdp);
  try {
    const nav = await editorCdp.evaluate(helpersCall('usageNavTarget()'));
    if (!nav) return unavailable;
    await this.tapCss(nav.x, nav.y, 'left', editorCdp);
    let usage = null;
    for (let i = 0; i < 160; i++) {
      await new Promise(r => setTimeout(r, 250));
      usage = await editorCdp.evaluate(helpersCall('readUsage()'));
      if (usage?.limits?.length && !usage.loading && !usage.missing) break;
    }
    if (usage?.limits?.length && !usage.missing) {
      cursorUsage.data = { ...usage, updated: Date.now() };
      return cursorUsage.data;
    }
    if (usage?.loading) throw new Error('额度还在加载');
    return { ...usage, ...unavailable };
  } finally { if (!wasOpen) await this.closeSettings(editorCdp); }
},

async toggleMax() {
  await this.pressControl('model');
  const t = await this.waitFor('maxToggle()');
  if (!t) { await this.closeMenus(); throw new Error('这个 Cursor 版本没有 MAX Mode 开关'); }
  await this.tapCss(t.x, t.y);
  await new Promise(r => setTimeout(r, 250));
  await this.closeMenus();
  await this.pollChat(true);
  this.emit({ t: 'status', ok: true, msg: '设置已更新' });
},

...fusionModelMenu,
};

export const nativeCapabilities = {
  backend: grokUi,
  window: {
    composer: { directSubmit: true, typeDraft: adapter.typeDraft, submitPrompt: adapter.submitPrompt },
    actions: { stop: stopWindowThread, question: answerCursorQuestion },
    queue: {
      ...windowQueue,
      send(m) { return cursorQueueDelivery.call(this, m, 'queueSend'); },
      steer(m) { return cursorQueueDelivery.call(this, m, 'queueSteer'); },
    },
  },
};
