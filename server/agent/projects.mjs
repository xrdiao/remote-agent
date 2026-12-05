import { agentDefinitions } from '../agents/definitions.mjs';
import { AGENT_REGISTRY, runAdapterMethod } from '../apps/index.mjs';
import { ConversationRef, SessionBinding } from '../session/binding.mjs';
// 项目与会话：项目目录、窗口复用、会话切换
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { workspaces, windowRoots, workspaceLabel, editorRoots } from '../../lib/files.mjs';
import { IS_WIN, IS_MAC, mod, normPath, localFilePath, pathKey, samePath } from '../../lib/platform.mjs';
import { Cdp, cdpRead, awaitCdpRead } from '../cdp.mjs';
import { nativeWindowAt, withNativeWindowRead } from '../native-windows.mjs';
import { listWindows } from '../windows.mjs';
import { EDITORS } from '../config.mjs';
import { PAGE_SRC, helpersCall } from '../page/build.mjs';
import { fusionProject, fusionWindowInUse } from '../fusion/state.mjs';
import { trackProjectWindow, storedProjectSession, fusionTargets, orderedProjectWindows } from '../project-windows.mjs';
import { parseAgentRef } from '../../lib/shared-rules.mjs';
import { sessionId } from '../../lib/session-library.mjs';
import { safeHomePath, projectList, createProjectFolder, openFolder } from './project-paths.mjs';

// PID of the app's main process: the `ps` line carrying this app's CDP port
// (renderer/helper processes always have --type= in their cmdline).
function appMainPid(port) {
  return new Promise(resolve => {
    const out = spawn('ps', ['-eo', 'pid,args'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let text = '';
    out.stdout.on('data', d => { text += d; });
    out.on('close', () => {
      const line = text.split('\n').find(l => l.includes(`--remote-debugging-port=${port}`) && !l.includes('--type='));
      resolve(line ? Number(line.trim().split(/\s+/)[0]) : null);
    });
    out.on('error', () => resolve(null));
  });
}


export const methods = {
  async checkProjectTrust(options = {}, state) {
    const pending = this.pendingProject;
    if (pending?.trust && pending.app === this.app && pending.windowId === this.windowId) {
      Object.assign(pending, options);
      if (options.prompt) this.emit({ t: 'projectTrust', path: pending.root, sel: this.selectionKey() });
      return true;
    }
    const cdp = this.editorCdp;
    state ||= await cdp.evaluate(helpersCall('workspaceTrustState()'));
    if (!state.required || cdp !== this.editorCdp) return false;
    const roots = await editorRoots(cdp, this.app);
    if (cdp !== this.editorCdp) return false;
    this.pendingProject = { root: roots[0]?.root || '', app: this.app, windowId: this.windowId,
      newSession: false, ...pending, ...options, trust: true };
    this.emit({ t: 'projectTrust', path: this.pendingProject.root, sel: this.selectionKey() });
    return true;
  },
  showProjects(dir) {
    this.emit({ t: 'projects', ...projectList(dir || '') });
  },
  workspaceByRoot(root, host) {
    const want = host || null;
    for (const w of workspaces()) {
      if ((w.host || null) !== want) continue;
      if (w.host) {
        if (w.root === root) return w;
        continue;
      }
      try {
        if (samePath(fs.realpathSync(localFilePath(w.root)), fs.realpathSync(localFilePath(root)))) return { ...w, root: localFilePath(fs.realpathSync(localFilePath(w.root))) };
      } catch {}
    }
    return null;
  },


  // Only local workspaces: remote (SSH / Cursor cloud agent) files are not read from the phone.
  async currentRoots(knownRoots, knownImageProject) {
    const binding = ConversationRef.capture(this);
    const previous = binding.sessionProject;
    let imageProject = knownImageProject ?? (knownRoots === previous?.roots && previous?.generation === binding.sel
      ? previous.imageProject : null);
    const captureImageProject = project => { imageProject = project; };
    const roots = knownRoots ?? await runAdapterMethod(this, 'currentRoots', captureImageProject);
    binding.assertCurrent(this);
    cdpRead.getStore()?.throwIfAborted();
    if (this.connectionView && !this.connectionView.matchesDelivery()) throw new Error('连接已移交');
    SessionBinding.commit(this, { sessionProject: Object.freeze({ selection: binding.key, generation: binding.sel,
      imageProject: imageProject ? Object.freeze({ ...imageProject }) : null,
      roots: Object.freeze(roots.map(root => Object.freeze({ ...root }))) }),
      ...(agentDefinitions[binding.app]?.ui?.project?.sessionCwd ? { sessionCwd: roots[0]?.root || '' } : {}) });
    return roots;
  },
  projectRows(list) {
    const all = workspaces();
    return list.map(w => {
      const label = workspaceLabel(w, all);
      return { name: label.name, path: w.root, host: w.host || '', detail: label.detail || '' };
    });
  },
  async projectWindowState(page, threadId = '', withDraft = false, app = this.app) {
    const id = page.id || page.pageId;
    const navigation = AGENT_REGISTRY[app]?.navigation;
    const inspect = async (editor, chat = editor) => {
      if (threadId && await chat.evaluate(helpersCall('activeThread()')) === threadId.replace(/^tab:/, '')) return { thread: threadId.replace(/^tab:/, '') };
      const [state, terminalBusy, draft] = await Promise.all([
        chat.evaluate(helpersCall('agentState()')),
        editor.evaluate(`(() => {
          const terms = new Set([...document.querySelectorAll('.xterm-wrapper, .terminal-wrapper')].map(el => el.xterm).filter(Boolean));
          return [...terms].some(term => {
            if (${!!agentDefinitions[app]?.ui?.project?.sessionCwd} && term.options.disableStdin) return false;
            const detector = (term._addonManager?._addons || []).map(a => a.instance || a).find(a => a.capabilities)?.capabilities.get(2);
            return !detector || !!detector.currentCommand?.commandExecutedMarker;
          });
        })()`),
        withDraft ? chat.evaluate(helpersCall('composerDraft()')) : null,
      ]);
      return { thread: state?.thread || '', busy: !!state?.busy || terminalBusy, agentBusy: !!state?.busy, terminalBusy, ...(withDraft ? { draft: !!draft } : {}) };
    };
    if (this.app === app && this.editorCdp && (id === this.windowId || `${app}:${id}` === this.windowId))
      return inspect(this.editorCdp, navigation?.projectChatPage ? this.cdp : this.editorCdp);
    return withNativeWindowRead(page.ws || page.webSocketDebuggerUrl, app, id, async editor => {
      const view = await navigation?.projectChatPage?.(page);
      return view?.chatWs ? withNativeWindowRead(view.chatWs, app, id, chat => inspect(editor, chat)) : inspect(editor);
    });
  },
  projectMatches(roots, root, host = '') {
    const identity = value => host ? path.posix.join(normPath(value), '.') : fusionProject(value)?.id;
    const target = identity(root);
    return !!target && roots.some(project => (project.host || '') === host && identity(project.root) === target);
  },
  async useProject(folder, newSession = false, threadId = '', title = '', ownerWindow = '', { reuseOnly = false, desktop = false, desktopApp } = {}) {
    const signal = cdpRead.getStore();
    signal?.throwIfAborted();
    const { real } = safeHomePath(folder);
    const app = desktopApp || this.app, navigation = AGENT_REGISTRY[app]?.navigation;
    const sharedEntry = agentDefinitions[app]?.ui?.window?.sharedEntry;
    const backend = !desktopApp && navigation?.backendProject?.call(this, real, newSession, threadId, { desktop });
    if (backend) return this.adapter.attachBackend.call(this, backend);
    if (!this.fusionBinding && this.app === app && this.cdp && navigation?.useAttachedProject)
      return navigation.useAttachedProject.call(this, real, newSession, threadId);
    const editor = EDITORS.find(e => e.app === app);
    const belongs = roots => roots.some(w => !w.host && fusionProject(w.root)?.id === fusionProject(real)?.id);
    const ownId = this.app === app ? this.windowId.replace(/^[^:]+:/, '') : '';
    const ownerId = ownerWindow.replace(/^[^:]+:/, '');
    const tried = new Set();
    const available = async page => {
      if (this.fusionBinding && (fusionTargets().windows.has(app + ':' + page.id)
          || fusionWindowInUse({ app, id: page.id }))) return false;
      const state = await this.projectWindowState(page, threadId, this.fusionBinding, app);
      // Reopening the exact native thread only changes the viewer, even when its turn is running.
      if (!this.fusionBinding && threadId && state.thread === threadId.replace(/^tab:/, '')) return true;
      if ((IS_WIN && sharedEntry ? state.agentBusy : state.busy) || state.draft) return false;
      if (this.fusionBinding) {
        const inspect = cdp => cdp.evaluate(helpersCall('projectWindowProbe()'));
        // Every native Fusion carrier must pass the same live dirty/dialog/terminal check.
        const safety = this.editorCdp?.wsUrl === page.webSocketDebuggerUrl ? await inspect(this.editorCdp)
          : await withNativeWindowRead(page.webSocketDebuggerUrl, app, page.id, inspect);
        if (!safety.ready || safety.dirty || safety.dialog || safety.agentBusy || safety.terminalBusy) return false;
      }
      return true;
    };
    let target, projectPages = [];
    const matching = async pages => {
      const found = await Promise.allSettled(pages.map(async page => {
        const own = this.editorCdp && page.id === ownId;
        const roots = cdp => IS_WIN && navigation?.editorProjectRoots ? navigation.editorProjectRoots.call(this, cdp) : editorRoots(cdp, app);
        const current = own ? await roots(this.editorCdp) : await withNativeWindowRead(page.webSocketDebuggerUrl, app, page.id, roots);
        return belongs(current) ? page : null;
      }));
      signal?.throwIfAborted();
      return found.flatMap(row => row.status === 'fulfilled' && row.value ? [row.value] : []);
    };
    if (this.editorCdp && ownId && (!ownerId || ownerId === ownId)) {
      tried.add(ownId);
      const own = { id: ownId, title: this.winTitle, webSocketDebuggerUrl: this.editorCdp.wsUrl,
        ...(sharedEntry && this.cdp !== this.editorCdp ? { chatWs: this.cdp.wsUrl } : {}) };
      if ((await matching([own])).length && await available(own)) target = own;
    }
    let debuggerUnavailable = false;
    const readProjectPages = async () => {
      try {
        const probeSignal = desktopApp ? AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(1500)]) : signal;
        const response = await fetch(`${editor.url}/json/list`, { signal: probeSignal });
        return (await response.json()).filter(p => p.type === 'page' && /workbench/.test(p.url));
      } catch (error) {
        signal?.throwIfAborted();
        if (!desktopApp) throw error;
        debuggerUnavailable = true;
        return [];
      }
    };
    if (!target) {
      projectPages = orderedProjectWindows(app, await readProjectPages());
      const known = (this.projectAgentWindows?.get(app) || []).filter(w => belongs([w.project || {}])).map(w => w.id.replace(/^[^:]+:/, ''));
      for (const id of new Set([ownerId, ownId, ...known])) {
        const page = projectPages.find(p => p.id === id);
        if (!page || tried.has(id)) continue;
        tried.add(id);
        if ((await matching([page])).length && await available(page)) { target = page; break; }
      }
      if (!target) {
        const candidates = await matching(projectPages.filter(page => !tried.has(page.id)));
        for (const page of candidates) if (await available(page)) { target = page; break; }
      }
    }
    const reused = !target && projectPages.length > 0 && this.app === app
      && await navigation?.recycleProjectWindow?.call(this, projectPages, real, editor, matching, signal);
    target ||= reused;
    const newWindow = !target;
    if (!target) {
      if (reuseOnly) throw new Error('没有可安全切换的项目窗口，请先在桌面打开所选项目');
      const previous = new Set(projectPages.map(p => p.id));
      const findTarget = async () => {
        return (await matching((await readProjectPages()).filter(p => !previous.has(p.id))))[0];
      };
      this.emit({ t: 'status', ok: true, msg: '正在打开项目窗口…' });
      let launchError;
      openFolder(real, app, true, !!desktopApp && debuggerUnavailable).catch(error => { launchError = error; });
      const deadline = Date.now() + 25000;
      const launchHint = '请退出编辑器并用支持远程调试的版本启动（端口 ' + new URL(editor.url).port + '），再重试';
      while (!target && Date.now() < deadline) {
        if (launchError) throw desktopApp ? new Error('项目窗口启动失败：' + launchError.message + '。' + launchHint) : launchError;
        target = await findTarget();
        if (!target) await awaitCdpRead(new Promise(r => setTimeout(r, 150)));
      }
      if (!target && desktopApp) throw new Error('等待项目调试窗口超时。' + launchHint);
    }
    if (!target) throw new Error('应用尚未打开所选项目，请检查电脑上的窗口');
    trackProjectWindow(app, target, real, newWindow);
    const switching = this.switchingThread, previousCdp = this.cdp;
    this.switchingThread = true;
    this.bindingReady = false;
    try {
      let binding;
      if (this.windowId !== (sharedEntry ? target.id : `${app}:${target.id}`) || !this.cdp) {
        if (navigation?.projectChatPage) target = { ...target, ...await navigation.projectChatPage(target) };
        const win = { id: sharedEntry ? app : `${app}:${target.id}`, app,
          title: target.rawTitle || target.title, ws: target.ws || target.webSocketDebuggerUrl, port: editor.url };
        binding = await this.openBound(win, win.ws, target.chatWs || null, {
          windowId: sharedEntry ? target.id : win.id, threadId, deferred: true,
        });
      }
      this.prioritizeNavigationRead?.(this.cdp, this.editorCdp);
      this.pendingProject = { ...this.pendingProject, root: real, app, windowId: this.windowId, newSession, threadId, title, reopening: (newWindow || reused) && !!threadId };
      if (await this.checkProjectTrust({}, binding?.trust)) return;
      if (await navigation?.prepareProject?.call(this, target, newSession, threadId, real) === false) return;
      if (this.pendingProject?.trust) return;
      await this.finishProject();
    } finally {
      if (switching) this.switchingThread = switching;
      else await this.resumeProjectSwitch(previousCdp);
    }
    if (newSession) await this.listAgents(true);
    if (newWindow) cdpRead.run(null, async () => {
        try {
          const { webSocketDebuggerUrl } = await (await fetch(`${editor.url}/json/version`)).json();
          const browser = new Cdp(webSocketDebuggerUrl);
          await browser.connect();
          try {
            const { windowId } = await browser.send('Browser.getWindowForTarget', { targetId: target.id });
            await browser.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
          } finally { browser.close(); }
        } catch {
          // Electron builds expose no window-management methods over CDP; iconify via X11.
          if (!IS_WIN && !IS_MAC && process.env.DISPLAY) {
            try {
              const { x11IconifyWindow } = await import('../../lib/x11.mjs');
              await x11IconifyWindow(await appMainPid(new URL(editor.url).port), target.title);
            } catch {}
          }
        }
    }).catch(() => {});
  },
  async resumeProjectSwitch(previousCdp) {
    this.switchingThread = false;
    this.lastChatAt = 0;
    if (!this.bindingReady || cdpRead.getStore()?.aborted) return;
    if (this.sessionProject?.generation !== this.sel) await this.currentRoots();
    this.publishThread();
    if (this.cdp !== previousCdp || this.mode === 'chat' && !this.chatUpdatesStop) await this.setMode(this.mode, true);
    else await this.pollChat(true, true);
    this.prefetchMenus().catch(() => {});
  },
  // Waits for the Codex webview of a just-opened window, then binds this.cdp to it.
  async newProject(parent, name, newSession = false) {
    const folder = createProjectFolder(parent, name);
    await this.useProject(folder, newSession);
  },
  async newProjectChat() {
    const roots = await this.currentRoots();
    if (!roots.length) return this.showProjects('');
    return this.useProject(roots[0].root, true);
  },
  async confirmProjectTrust(approve, returnTo) {
    const pending = this.pendingProject;
    if (!pending || this.app !== pending.app || this.windowId !== pending.windowId) throw new Error('项目窗口已改变，请重新选择项目');
    const roots = await editorRoots(this.editorCdp, this.app);
    if (!roots.some(w => !w.host && fusionProject(w.root)?.id === fusionProject(pending.root)?.id)) throw new Error('当前窗口不是待确认的项目');
    let state = await this.editorCdp.evaluate(helpersCall('workspaceTrustState()'));
    if (!approve) {
      if (state.decline) await this.tapCss(state.decline.x, state.decline.y, 'left', this.editorCdp);
      pending.trust = true;
      if (returnTo && returnTo.windowId !== this.windowId) {
        await this.attach(returnTo);
        if (this.windowId === returnTo.windowId && !this.pendingProject?.trust)
          this.emit({ t: 'status', ok: true, msg: '已保持限制模式，返回上次对话窗口' });
      } else this.emit({ t: 'status', ok: true, msg: '已保持限制模式，没有可返回的上次对话窗口，请选择其他项目' });
      return;
    }
    if (state.required && !state.trust) {
      await this.key(mod('Shift+p'), { cdp: this.editorCdp });
      await this.editorCdp.send('Input.insertText', { text: 'Workspaces: Manage Workspace Trust' });
      await new Promise(r => setTimeout(r, 200));
      await this.key('Enter', { cdp: this.editorCdp });
      for (let i = 0; i < 20 && !state.trust; i++) {
        await new Promise(r => setTimeout(r, 150));
        state = await this.editorCdp.evaluate(helpersCall('workspaceTrustState()'));
      }
    }
    if (state.required) {
      if (!state.trust) throw new Error('未找到原生信任按钮，请在电脑上检查工作区信任页面');
      await this.tapCss(state.trust.x, state.trust.y, 'left', this.editorCdp);
    }
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 150));
      state = await this.editorCdp.evaluate(helpersCall('workspaceTrustState()'));
      if (!state.required) {
        pending.trust = false;
        const previousCdp = this.cdp;
        this.switchingThread = true;
        try {
          if (await AGENT_REGISTRY[this.app]?.navigation.afterProjectTrust?.call(this, pending) === false) return;
          await this.finishProject();
        } finally {
          await this.resumeProjectSwitch(previousCdp);
        }
        if (pending.newSession) await this.listAgents(true);
        return;
      }
    }
    throw new Error('项目仍处于限制模式，尚未创建 Agent 会话');
  },
  async finishProject() {
    const pending = this.pendingProject;
    if (!pending) return;
    if ((await this.editorCdp.evaluate(helpersCall('workspaceTrustState()'))).required) throw new Error('请先确认项目是否可信');
    const navigation = AGENT_REGISTRY[this.app]?.navigation;
    await navigation?.prepareProjectPanel?.call(this, pending);
    let chat;
    if ((pending.threadId || !pending.newSession) && navigation?.finishExistingProject) await navigation.finishExistingProject.call(this, pending);
    else if (pending.threadId) {
      const current = await this.cdp.evaluate(helpersCall('activeThread()'));
      if (current !== pending.threadId.replace(/^tab:/, '')) await runAdapterMethod(this, 'openAgent', pending.threadId, pending.title || '');
      else if (this.threadId !== current) {
        this.clearViewState();
        this.threadId = current;
        await this.currentRoots();
        this.publishThread();
      }
    }
    if (pending.newSession) {
      if (navigation?.verifyEditorProject?.call(this) !== false) {
        const roots = await (IS_WIN && navigation?.editorProjectRoots ? navigation.editorProjectRoots.call(this) : editorRoots(this.editorCdp, this.app));
        if (!roots.some(w => !w.host && samePath(w.root, pending.root))) throw new Error('当前窗口不属于所选项目，尚未创建会话');
      }
      await runAdapterMethod(this, 'newChat', navigation?.projectCreationRoot?.call(this, pending.root));
      const expected = this.threadId;
      for (let i = 0; i < 20; i++) {
        chat = await this.cdp.evaluate(helpersCall('extract()'));
        const ready = chat && !chat.items?.length && await this.cdp.evaluate(helpersCall('hasComposer()'))
          && (!expected || chat.thread === expected || chat.session?.key === expected);
        if (ready) break;
        chat = null;
        await new Promise(r => setTimeout(r, 150));
      }
      if (!chat) throw new Error('新会话输入区尚未就绪，请检查电脑上的会话');
      chat.empty = true;
      navigation?.validateProjectCreation?.call(this, chat, pending);
      this.threadId = chat.thread || chat.session?.key || '';
      await this.currentRoots();
      this.publishThread();
    }
    const roots = this.sessionProject?.generation === this.sel ? this.sessionProject.roots : await this.currentRoots();
    if (!roots.some(w => !w.host && fusionProject(w.root)?.id === fusionProject(pending.root)?.id)) throw new Error('会话工作目录与所选项目不一致');
    if (this.pendingProject !== pending) throw new Error('项目已切换');
    this.pendingProject = null;
    this.bindingReady = true;
    this.projectReady(pending, chat);
  },
  projectReady(pending, chat) {
    this.emit({ t: 'projectReady', path: pending.root, name: path.basename(pending.root), newSession: pending.newSession, sessionSwitch: !!pending.threadId, sel: this.selectionKey(), chat });
    this.emit({ t: 'status', ok: true, msg: pending.newSession ? '已在所选项目新建会话' : pending.threadId ? '已切换会话' : `已打开 ${path.basename(pending.root)}` });
  },
  projectName() {
    const roots = this.sessionProject?.generation === this.sel ? this.sessionProject.roots : [];
    return path.posix.basename(normPath((agentDefinitions[this.app]?.ui?.project?.sessionCwd ? this.sessionCwd : roots[0]?.root) || ''));
  },
  publishThread(statusMsg) {
    const source = this.cdp?.nativeWindow;
    if (!this.switchingThread && source) source.setThread(this.threadId || '');
    if (this.bindingReady && !this.switchingThread) this.selectionHome = false;
    if (this.selectedThread !== undefined) this.selectedThread = this.threadId || '';
    const msg = {
      t: 'attached', id: this.targetId, title: agentDefinitions[this.app]?.ui?.window?.sharedEntry ? agentDefinitions[this.app].name : this.winTitle, app: this.app, appName: this.appMessage('{app}'),
      project: this.projectName(), windowId: this.windowId || '', threadId: this.threadId || '', sel: this.selectionKey(), keepQuota: true, ready: this.bindingReady !== false && !this.switchingThread,
    };
    this.emit(msg);
    this.emit({ t: 'thread', windowId: msg.windowId, threadId: msg.threadId, sel: msg.sel });
    if (statusMsg) this.emit({ t: 'status', ok: true, msg: statusMsg });
  },
  async listAgents(silent = false, readOnly = false, projectWindow = '', checkTrust = false) {
    if (!silent && this.catalogError?.app === this.app)
      this.emit({ t: 'status', ok: false, msg: '会话目录同步失败：' + this.catalogError.error.message });
    if (!readOnly && !projectWindow) await AGENT_REGISTRY[this.app]?.navigation.prepareAgentList?.call(this);
    if ((!readOnly || checkTrust) && !projectWindow && await this.checkProjectTrust({ prompt: true })) return;
    const cdp = this.cdp, sel = this.sel, app = this.app, selection = this.selectionKey();
    const grouped = agentDefinitions[app]?.ui?.project?.grouped, navigation = AGENT_REGISTRY[app]?.navigation;
    if (grouped) {
      this.projectAgentWindows ||= new Map();
      this.projectAgentCache ||= new Map();
      {
        let windows = (await listWindows(null, app)).filter(w => w.app === app);
        if (navigation?.projectWindows) windows = await navigation.projectWindows.call(this, windows, readOnly && !projectWindow && !checkTrust);
        else for (const w of windows) w.project = windowRoots(w.title, app)[0];
        if (!this.liveRead(cdp, sel)) return;
        this.projectAgentWindows.set(app, windows);
        for (const id of this.projectAgentCache.keys()) if (!windows.some(w => w.id === id)) this.projectAgentCache.delete(id);
        if (!readOnly) for (const w of windows) if (w.id !== this.targetId) this.projectAgentCache.delete(w.id);
        if (readOnly && !this.fusionBinding) for (const w of windows) {
          const source = nativeWindowAt(w.ws);
          if (source?.catalog) this.projectAgentCache.set(w.id, { list: structuredClone(source.catalog), surface: source.snapshot?.surface });
        }
      }
      if (projectWindow) {
        const w = this.projectAgentWindows.get(app).find(w => w.id === projectWindow);
        if (!w || w.id === this.targetId) return;
        const data = await withNativeWindowRead(w.ws, app, w.id, probe => navigation.readProjectWindow(probe));
        if (!this.liveRead(cdp, sel)) return;
        this.projectAgentCache.set(w.id, data);
        return this.emit({ t: 'agents', app, sel: selection, silent: true, list: this.projectAgentRows() });
      }
    }
    const emit = data => {
      if (!this.liveRead(cdp, sel)) return;
      if (grouped) {
        if (data.partial) {
          const remaining = (this.projectAgentCache.get(this.targetId)?.list || []).filter(a => a.picker);
          data = { ...data, list: [...data.list, ...remaining.filter(a => !data.list.some(b => b.id.replace(/^tab:/, '') === a.id))] };
        }
        this.projectAgentCache.set(this.targetId, data);
      }
      this.emit({ t: 'agents', app, sel: selection, silent, ...data, list: grouped ? this.projectAgentRows() : data.list || [] });
    };
    return runAdapterMethod(this, 'listAgents', silent, readOnly, emit);
  },
  projectAgentRows() {
    const list = [], seen = new Set();
    const policy = agentDefinitions[this.app]?.ui?.project;
    const windows = this.projectAgentWindows.get(this.app) || [];
    const addNew = (w, label, key, root = '') => {
      if (seen.has('new:' + key)) return;
      seen.add('new:' + key);
      list.push({ id: `project-new:${encodeURIComponent(w.id)}${root ? ':' + encodeURIComponent(root) : ''}`, title: '＋ 新建会话', window: label, workspace: root, host: w.project?.host || '', group: '', ui: true });
    };
    // Prefer the attached window when several windows show the same project/session.
    for (const w of [...windows].sort((a, b) => Number(b.id === this.targetId) - Number(a.id === this.targetId))) {
      const current = w.id === this.targetId;
      const data = this.projectAgentCache.get(w.id);
      const project = w.project;
      const label = project ? path.posix.basename(normPath(project.root)) : w.title;
      const projectKey = project ? `${project.host || ''}|${pathKey(project.root, !project.host)}` : w.id;
      if (project || !data?.list?.length || data.list.some(row => !row.workspace)) addNew(w, label, projectKey, !project?.host ? project?.root : '');
      for (const row of data?.list || []) {
        const stored = policy?.requireConfirmedRoot && !row.workspace && !row.projectless ? storedProjectSession(this.app, row.id) : null;
        const workspace = row.workspace || (policy?.requireConfirmedRoot ? (stored?.workspaceConfirmed ? stored.workspace : '') : project?.root || '');
        const host = row.host || (policy?.requireConfirmedRoot ? '' : project?.host || '');
        const rowProject = `${host}|${pathKey(workspace || w.id, !host)}`;
        const rowLabel = workspace ? path.posix.basename(normPath(workspace)) : label;
        if (workspace && (samePath(workspace, project?.root, !host) || (!host && !project?.host))) addNew(w, rowLabel, rowProject, !host && !project?.host ? workspace : '');
        const key = `${rowProject}|${AGENT_REGISTRY[this.app]?.navigation.projectThreadId?.(row.id) ?? row.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({ ...row, id: current ? row.id : `project:${encodeURIComponent(w.id)}:${encodeURIComponent(row.id)}`,
          workspace, host,
          window: rowLabel, group: '', current: current && !!row.current });
      }
      if (!data) list.push({ id: `window:${w.id}`, title: '加载会话', window: label, group: '', ui: true, loadWindow: w.id });
      else if (!data.list?.length || (!current && data.surface === 'editor')) list.push({ id: `window:${w.id}`, title: data.surface === 'editor' ? '进入项目查看全部会话' : '进入项目', window: label, group: '', ui: true });
    }
    const projects = new Map();
    const identity = row => JSON.stringify([row.host || '', pathKey(row.workspace, !row.host)]);
    for (const row of list) if (row.workspace) projects.set(identity(row), { root: !row.host ? localFilePath(row.workspace) : row.workspace, host: row.host });
    const all = [...projects.values()];
    const labels = new Map([...projects].map(([key, project]) => {
      const { name, detail } = workspaceLabel(project, all);
      return [key, detail ? `${name} · ${detail}` : name];
    }));
    return list.map(row => row.workspace ? { ...row, window: labels.get(identity(row)) } : row);
  },
  async openAgent(id, title = '') {
    const backend = AGENT_REGISTRY[this.app]?.navigation.backendAgent?.call(this, id);
    if (backend) return this.adapter.attachBackend.call(this, backend);
    if (this.selectionHome) {
      this.selectionHome = false;
      this.bindingReady = true;
      await this.openAgent(id, title);
      if (!this.pendingProject?.trust && !this.chatUpdatesStop) await this.setMode(this.mode, true);
      return;
    }
    const origin = ConversationRef.capture(this);
    const navigation = AGENT_REGISTRY[this.app]?.navigation, policy = agentDefinitions[this.app]?.ui?.project;
    const openHere = async (root, host, thread, context) => {
      if (!root || policy?.standaloneRestore && !this.fusionBinding && !host) return false;
      const roots = IS_WIN && navigation?.editorProjectRoots ? await navigation.editorProjectRoots.call(this) : await editorRoots(this.editorCdp, this.app);
      origin.assertCurrent(this);
      if (!this.projectMatches(roots, root, host)) return false;
      this.prioritizeNavigationRead?.(this.cdp, this.editorCdp);
      if (navigation?.openProjectThread) await navigation.openProjectThread.call(this, thread);
      else await runAdapterMethod(this, 'openAgent', thread, title, { context });
      return true;
    };
    const stored = storedProjectSession(this.app, id);
    if (!navigation?.backendAgent && stored?.dormant && (!policy?.requireConfirmedRoot || stored.workspaceConfirmed)) {
      if (await openHere(stored.workspace, stored.host || '', sessionId(this.app, id))) return;
      return this.useProject(stored.workspace, false, sessionId(this.app, id), title);
    }
    if (policy?.grouped && (id.startsWith('project:') || id.startsWith('project-new:'))) {
      const { kind, windowId: window, id: value } = parseAgentRef(id);
      if (!window.startsWith(this.app + ':')) throw new Error('项目不属于当前 Agent');
      const source = this.projectAgentWindows?.get(this.app)?.find(w => w.id === window)
        || (await listWindows(null, this.app)).find(w => w.id === window);
      const row = navigation?.projectCatalogRow && kind === 'project'
        ? await navigation.projectCatalogRow.call(this, sessionId(this.app, id), window)
        : this.projectAgentCache?.get(window)?.list.find(r => r.id === value);
      const needsConfirmedRoot = policy?.requireConfirmedRoot && kind === 'project';
      const root = kind === 'project-new' && value ? value : row?.workspace || (needsConfirmedRoot
        ? (!row?.projectless && stored?.workspaceConfirmed && stored.workspace)
        : source?.project?.root || windowRoots(source?.title || '', this.app)[0]?.root);
      const host = row?.host || (!needsConfirmedRoot && source?.project?.host) || '';
      if (kind === 'project' && await openHere(root, host, value)) return;
      if (root && !host) await this.useProject(root, kind === 'project-new', kind === 'project' ? value : '', title, window);
      else {
        if (window !== this.targetId && !source) throw new Error('所选会话窗口已经关闭');
        const switching = this.switchingThread, previousCdp = this.cdp;
        this.switchingThread = true;
        this.bindingReady = false;
        try {
          if (window !== this.targetId) {
            await this.openBound(source, source.ws, null, { windowId: window,
              threadId: kind === 'project' ? value : '', deferred: true });
          }
          if (await this.checkProjectTrust({ newSession: kind === 'project-new', threadId: kind === 'project' ? value : '' })) return;
          if (kind === 'project-new') await this.newProjectChat();
          else await this.openAgent(value, title);
          if (!this.pendingProject?.trust) this.bindingReady = true;
        } finally {
          if (switching) this.switchingThread = switching;
          else await this.resumeProjectSwitch(previousCdp);
        }
      }
      return;
    }
    if (id.startsWith(`window:${this.app}:`)) {
      await this.attach(id.slice('window:'.length));
      await this.listAgents(true);
      return;
    }
    if (policy?.grouped) {
      const thread = id.replace(/^tab:/, '');
      const { row, root, context } = await navigation.projectSession.call(this, thread, stored);
      if (await openHere(root, row?.host || '', id, context)) return;
      if (root && !row?.host) return this.useProject(root, false, id, title, stored?.ownerWindow || '');
      const state = await this.projectWindowState({ id: this.windowId });
      if (state.busy && state.thread !== thread) throw new Error('当前窗口正在运行，尚无法确认目标项目路径；请刷新项目与会话列表');
      origin.assertCurrent(this);
      this.prioritizeNavigationRead?.(this.cdp, this.editorCdp);
      return runAdapterMethod(this, 'openAgent', id, title, { context });
    }
    return navigation?.openWindowAgent ? navigation.openWindowAgent.call(this, id) : runAdapterMethod(this, 'openAgent', id, title);
  },
  async newChat() {
    return runAdapterMethod(this, 'newChat');
  }
};
