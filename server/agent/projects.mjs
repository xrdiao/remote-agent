import { AGENT_REGISTRY, runAdapterMethod } from '../apps/index.mjs';
import { ConversationRef, SessionBinding } from '../session/binding.mjs';
// 项目与会话：项目目录、窗口复用、会话切换
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { workspaces, windowRoots, workspaceLabel, editorRoots } from '../../lib/files.mjs';
import { IS_WIN, IS_MAC, mod, normPath, localFilePath, pathKey, samePath } from '../../lib/platform.mjs';
import { Cdp, cdpRead, awaitCdpRead } from '../cdp.mjs';
import { devinSource, NativeCdp, nativeSessionCatalog, nativeWindowAt, withNativeWindowRead } from '../native-windows.mjs';
import { openCodexSidebar as openCodexSidebarWindows } from '../platform/windows/codex.mjs';
import { listWindows, codexWindows } from '../windows.mjs';
import { CODEX_CDP_URL, EDITORS } from '../config.mjs';
import { PAGE_SRC, helpersCall } from '../page/build.mjs';
import { fusionProject, fusionWindowInUse } from '../fusion/state.mjs';
import { trackProjectWindow, storedProjectSession, fusionTargets, orderedProjectWindows, ownedProjectWindow } from '../project-windows.mjs';
import { parseAgentRef } from '../../lib/shared-rules.mjs';
import { sessionId } from '../../lib/session-library.mjs';
import { safeHomePath, projectList, createProjectFolder, openFolder } from './project-paths.mjs';

export { safeHomePath, projectList, createProjectFolder, openFolder };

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
      ...(binding.app === 'devin' ? { sessionCwd: roots[0]?.root || '' } : {}) });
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
    const inspect = async (editor, chat = editor) => {
      if (threadId && await chat.evaluate(helpersCall('activeThread()')) === threadId.replace(/^tab:/, '')) return { thread: threadId.replace(/^tab:/, '') };
      const [state, terminalBusy, draft] = await Promise.all([
        chat.evaluate(helpersCall('agentState()')),
        editor.evaluate(`(() => {
          const terms = new Set([...document.querySelectorAll('.xterm-wrapper, .terminal-wrapper')].map(el => el.xterm).filter(Boolean));
          return [...terms].some(term => {
            if (${app === 'devin'} && term.options.disableStdin) return false;
            const detector = (term._addonManager?._addons || []).map(a => a.instance || a).find(a => a.capabilities)?.capabilities.get(2);
            return !detector || !!detector.currentCommand?.commandExecutedMarker;
          });
        })()`),
        withDraft ? chat.evaluate(helpersCall('composerDraft()')) : null,
      ]);
      return { thread: state?.thread || '', busy: !!state?.busy || terminalBusy, agentBusy: !!state?.busy, terminalBusy, ...(withDraft ? { draft: !!draft } : {}) };
    };
    if (this.app === app && this.editorCdp && (id === this.windowId || `${app}:${id}` === this.windowId))
      return inspect(this.editorCdp, app === 'codex' ? this.cdp : this.editorCdp);
    return withNativeWindowRead(page.ws || page.webSocketDebuggerUrl, app, id, async editor => {
      if (app !== 'codex') return inspect(editor);
      const view = page.chatWs ? page : (await codexWindows(CODEX_CDP_URL, false, id))[0];
      return view?.chatWs ? withNativeWindowRead(view.chatWs, app, id, chat => inspect(editor, chat)) : inspect(editor);
    });
  },
  projectMatches(roots, root, host = '') {
    const identity = value => host ? path.posix.join(normPath(value), '.') : fusionProject(value)?.id;
    const target = identity(root);
    return !!target && roots.some(project => (project.host || '') === host && identity(project.root) === target);
  },
  async useProject(folder, newSession = false, threadId = '', title = '', ownerWindow = '', { reuseOnly = false, desktopApp } = {}) {
    const signal = cdpRead.getStore();
    signal?.throwIfAborted();
    const { real } = safeHomePath(folder);
    const app = desktopApp || this.app;
    const backend = !desktopApp && AGENT_REGISTRY[app]?.navigation.backendProject?.call(this, real, newSession, threadId);
    if (backend) return this.adapter.attachBackend.call(this, backend);
    if (app === 'devin' && !this.fusionBinding && this.cdp) {
      let selected = threadId.replace(/^tab:/, '');
      if (!newSession && !selected) {
        const catalog = nativeSessionCatalog('devin') || await this.cdp.evaluate(helpersCall("nativeSessionInfo('devin', [], true)"));
        if (!catalog.ready) throw new Error('Devin 原生会话目录尚未就绪');
        selected = catalog.rows.filter(row => !row.archived && this.projectMatches([{ root: row.workspace, host: row.host || '' }], real))
          .sort((a, b) => b.lastUsed - a.lastUsed || a.id.localeCompare(b.id))[0]?.id || '';
      }
      const switching = this.switchingThread, previousCdp = this.cdp;
      this.switchingThread = true;
      this.bindingReady = false;
      try {
        if (!newSession && selected) {
          const source = await devinSource(selected, this.windowId, { root: real });
          if (source && source.win.id !== this.windowId) {
            await this.openBound(source.win, source.win.editorWs || source.win.ws, null, {
              windowId: source.win.id, threadId: selected, deferred: true,
            });
            if (this.pendingProject?.trust) return;
          }
        }
        const native = await this.resolveDevinProjectSession(real, newSession ? '' : selected);
        this.prioritizeNavigationRead?.(this.cdp, this.editorCdp);
        await this.openDevinProjectSession(native.threadId, newSession || !selected ? native.cwd : '', real);
        this.pendingProject = null;
        this.bindingReady = true;
        this.projectReady({ root: real, newSession, threadId: selected });
      } finally {
        if (switching) this.switchingThread = switching;
        else await this.resumeProjectSwitch(previousCdp);
      }
      return;
    }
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
      if ((IS_WIN && app === 'codex' ? state.agentBusy : state.busy) || state.draft) return false;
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
        const roots = cdp => IS_WIN && app === 'devin' ? this.devinWindowRoots(cdp) : editorRoots(cdp, app);
        const current = own ? await roots(this.editorCdp) : await withNativeWindowRead(page.webSocketDebuggerUrl, app, page.id, roots);
        return belongs(current) ? page : null;
      }));
      signal?.throwIfAborted();
      return found.flatMap(row => row.status === 'fulfilled' && row.value ? [row.value] : []);
    };
    if (this.editorCdp && ownId && (!ownerId || ownerId === ownId)) {
      tried.add(ownId);
      const own = { id: ownId, title: this.winTitle, webSocketDebuggerUrl: this.editorCdp.wsUrl,
        ...(app === 'codex' && this.cdp !== this.editorCdp ? { chatWs: this.cdp.wsUrl } : {}) };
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
    let reused = false;
    if (!target && app === 'cursor') {
      for (const page of projectPages) {
        if (page.title === 'Cursor Agents' && !ownedProjectWindow(app, page.id)) continue;
        const state = await this.projectWindowState(page, '', true);
        if (state.busy || state.draft || fusionWindowInUse({ app, id: page.id })) continue;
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
        reused = true;
        break;
      }
    }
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
      if (this.windowId !== (app === 'codex' ? target.id : `${app}:${target.id}`) || !this.cdp) {
        if (app === 'codex') {
          const view = (await codexWindows(CODEX_CDP_URL, false, target.id))[0];
          target = { ...target, ...view };
        }
        const win = { id: app === 'codex' ? 'codex' : `${app}:${target.id}`, app,
          title: target.rawTitle || target.title, ws: target.ws || target.webSocketDebuggerUrl, port: editor.url };
        binding = await this.openBound(win, win.ws, target.chatWs || null, {
          windowId: app === 'codex' ? target.id : win.id, threadId, deferred: true,
        });
      }
      this.prioritizeNavigationRead?.(this.cdp, this.editorCdp);
      this.pendingProject = { ...this.pendingProject, root: real, app, windowId: this.windowId, newSession, threadId, title, reopening: (newWindow || reused) && !!threadId };
      if (await this.checkProjectTrust({}, binding?.trust)) return;
      if (app === 'devin') await this.ensureDevinIde(threadId.replace(/^tab:/, ''), real);
      if (app === 'codex' && !await this.ensureCodexReady(target, newSession)) return;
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
  async ensureCodexReady(target, needThread) {
    const operationDeadline = cdpRead.getStore()?.deadline || Infinity;
    let deadline = Math.min(operationDeadline, Date.now() + 25000);
    const pageOf = pages => pages.find(p => p.pageId === target.id);
    const openSidebar = async () => {
      const editorCdp = new Cdp(target.ws || target.webSocketDebuggerUrl);
      await editorCdp.connect();
      try {
        await this.key(mod('Shift+p'), { cdp: editorCdp });
        await editorCdp.send('Input.insertText', { text: 'Codex: Open Codex Sidebar' });
        await this.key('Enter', { cdp: editorCdp });
      } finally { editorCdp.close(); }
    };
    let pages = this.cdp !== this.editorCdp && this.windowId === target.id
      ? [{ ...target, pageId: target.id, chatWs: this.cdp.wsUrl }]
      : await codexWindows(CODEX_CDP_URL, false, target.id);
    const ready = async nextStageDeadline => {
    if (!pageOf(pages)?.chatWs) {
      // A window that just opened (or just left Restricted Mode) can take a while
      // to activate the Codex extension: re-issue the command every 5 s.
      if (!IS_WIN) await openSidebar();
      this.emit({ t: 'status', ok: true, msg: '正在等待 Codex 就绪…' });
      let nextCmd = Date.now() + 5000;
      while (!pageOf(pages)?.chatWs && Date.now() < deadline) {
        if (this.pendingProject?.trust) return;
        await new Promise(r => setTimeout(r, 150));
        pages = await codexWindows(CODEX_CDP_URL, false, target.id);
        if (!IS_WIN && !pageOf(pages)?.chatWs && Date.now() >= nextCmd) {
          nextCmd = Date.now() + 5000;
          await openSidebar().catch(() => {});
        }
      }
      if (!pageOf(pages)?.chatWs) throw new Error('项目已打开，但 Codex 侧边栏尚未就绪');
    }
    if (IS_WIN) deadline = Math.min(operationDeadline, nextStageDeadline());
    if (this.cdp === this.editorCdp) {
      const page = pageOf(pages);
      await this.openBound({ id: 'codex', app: 'codex', title: page.rawTitle || target.title, ws: page.ws, port: CODEX_CDP_URL },
        page.ws, page.chatWs, { windowId: target.id, threadId: this.pendingProject?.threadId || '', deferred: true });
    }
    if (await this.checkCodexLogin()) return false;
    if (needThread) return this.waitCodexNewChatReady();
    const state = await this.cdp.evaluate(helpersCall('agentStartupState("codex", true)'), { timeout: Math.max(1, deadline - Date.now()) })
      || await this.waitFor('agentStartupState("codex", true)', Math.max(0, Math.ceil((deadline - Date.now()) / 120)));
    if (!state) throw new Error('项目已打开，但 Codex 会话数据尚未就绪');
    if (state.login) { await this.checkCodexLogin(); return false; }
    if (this.fusionBinding && !await this.waitFor('modelItemsFast(true)?.length > 0', Math.max(0, Math.ceil((deadline - Date.now()) / 120))))
      throw new Error('Codex 侧边栏已打开，但主工作台的原生模型目录尚未就绪');
    return true;
    };
    if (IS_WIN && !pageOf(pages)?.chatWs) {
      const editorCdp = new NativeCdp(target.ws || target.webSocketDebuggerUrl, 'codex');
      try {
        await editorCdp.connect();
        return await openCodexSidebarWindows(editorCdp, deadline, ready);
      } finally { editorCdp.close(); }
    }
    return ready(() => deadline);
  },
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
          // Trust just activated the Codex extension; bind its webview before reading the target.
          if (this.app === 'codex') {
            const page = (await codexWindows(CODEX_CDP_URL, false, pending.windowId))[0];
            if (page && !await this.ensureCodexReady({ id: page.pageId, ws: page.ws }, pending.newSession)) return;
          }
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
    if (this.app === 'cursor') await this.adapter.ensureProjectPanel.call(this);
    if (this.fusionBinding && this.app === 'cursor' && !await this.waitFor('control("model")', 250))
      throw new Error('主会话的原生模型控件尚未就绪');
    if (this.app === 'cursor') {
      if (!pending.threadId && !pending.newSession) {
        const thread = await this.waitFor(`nativeSessionInfo('cursor', '', 'projectThread', ${JSON.stringify(pending.root)})`, 250);
        if (!thread) throw new Error('Cursor 项目会话尚未就绪，请重试');
        if (this.threadId !== thread) this.clearViewState();
        SessionBinding.commit(this, { threadId: thread, selectedThread: thread });
      } else if (!pending.newSession && !await this.waitFor('agentStartupState("cursor")', 250))
        throw new Error('Cursor 项目已切换，会话面板尚未就绪');
    }
    if (this.app === 'devin' && !pending.threadId && !pending.newSession) {
      const state = await runAdapterMethod(this, 'openDefaultSession');
      if (!await this.confirmDevinThread(state.thread || '', '已打开项目')) throw new Error('Devin 项目会话尚未就绪，请重试');
    }
    if (this.app === 'codex' && !pending.threadId && !pending.newSession) {
      const thread = await this.cdp.evaluate(helpersCall('codexThread()')) || '';
      if (this.threadId !== thread) this.clearViewState();
      SessionBinding.commit(this, { threadId: thread, selectedThread: thread });
    }
    let chat;
    if (this.app === 'codex' && pending.threadId) {
      const current = await this.cdp.evaluate(helpersCall('codexThread()'));
      if (current !== pending.threadId && !await this.selectCodexThread(pending.threadId)) throw new Error('项目已打开，但没有找到所选会话');
      await this.adoptCodexThread(pending.threadId);
    }
    if (this.app !== 'codex' && pending.threadId) {
      if (this.app === 'cursor' && pending.reopening) {
        let ready = false;
        for (let i = 0; i < 100 && !ready; i++) {
          ready = await this.cdp.evaluate(`(() => { const h = ${PAGE_SRC}; h.nativeSessionInfo('cursor', ${JSON.stringify(pending.threadId)}); return !!window.__remoteAgentCursorServices; })()`);
          if (!ready) await new Promise(resolve => setTimeout(resolve, 150));
        }
        if (!ready) throw new Error('项目已打开，Cursor 原生会话目录尚未就绪');
      }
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
      if (this.app !== 'cursor' || this.winTitle !== 'Cursor Agents') {
        const roots = await (IS_WIN && this.app === 'devin' ? this.devinWindowRoots() : editorRoots(this.editorCdp, this.app));
        if (!roots.some(w => !w.host && samePath(w.root, pending.root))) throw new Error('当前窗口不属于所选项目，尚未创建会话');
      }
      const createInProject = this.app === 'cursor' || IS_WIN && this.app === 'devin' && !this.fusionBinding;
      await runAdapterMethod(this, 'newChat', createInProject ? pending.root : undefined);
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
      if (this.app === 'devin' && chat.session?.cwd && fusionProject(chat.session.cwd)?.id !== fusionProject(pending.root)?.id)
        throw new Error('Devin 新会话的工作目录与所选项目不一致，尚未发送消息；请检查电脑端的工作目录');
      chat.empty = true;
      if (this.app === 'devin') this.syncSession(chat);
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
    return path.posix.basename(normPath((this.app === 'devin' ? this.sessionCwd : roots[0]?.root) || ''));
  },
  publishThread(statusMsg) {
    const source = this.cdp?.nativeWindow;
    if (!this.switchingThread && source) source.setThread(this.threadId || '');
    if (this.bindingReady && !this.switchingThread) this.selectionHome = false;
    if (this.selectedThread !== undefined) this.selectedThread = this.threadId || '';
    const msg = {
      t: 'attached', id: this.targetId, title: this.app === 'codex' ? 'Codex' : this.winTitle, app: this.app, appName: this.appMessage('{app}'),
      project: this.projectName(), windowId: this.windowId || '', threadId: this.threadId || '', sel: this.selectionKey(), keepQuota: true, ready: this.bindingReady !== false && !this.switchingThread,
    };
    this.emit(msg);
    this.emit({ t: 'thread', windowId: msg.windowId, threadId: msg.threadId, sel: msg.sel });
    if (statusMsg) this.emit({ t: 'status', ok: true, msg: statusMsg });
  },
  async listAgents(silent = false, readOnly = false, projectWindow = '', checkTrust = false) {
    if (!silent && this.catalogError?.app === this.app)
      this.emit({ t: 'status', ok: false, msg: '会话目录同步失败：' + this.catalogError.error.message });
    if (this.app === 'devin' && !readOnly && !projectWindow) await this.ensureDevinIde();
    if ((!readOnly || checkTrust) && !projectWindow && await this.checkProjectTrust({ prompt: true })) return;
    const cdp = this.cdp, sel = this.sel, app = this.app, selection = this.selectionKey();
    const grouped = app === 'cursor' || app === 'devin';
    if (grouped) {
      this.projectAgentWindows ||= new Map();
      this.projectAgentCache ||= new Map();
      {
        let windows = (await listWindows(null, app)).filter(w => w.app === app);
        if (app === 'devin') windows = await this.devinProjectWindows(windows, readOnly && !projectWindow && !checkTrust);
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
        const data = await withNativeWindowRead(w.ws, app, w.id, probe => app === 'devin' ? probe.evaluate(`(async () => {
            const h = ${PAGE_SRC};
            return { list: await h.sessionPickerRows(true), surface: h.devinSurface() };
          })()`) : probe.evaluate(`(() => {
            const h = ${PAGE_SRC};
            const surface = h.devinSurface();
            const state = surface === 'editor' ? h.agentState() : null;
            const list = surface === 'editor' ? (h.devinSession()?.tabs || []).map(t => ({ id: 'tab:' + t.id, title: t.title, current: t.active, running: t.active && !!state?.busy })) : h.agentList();
            return { list, surface };
          })()`));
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
        const stored = this.app === 'cursor' && !row.workspace && !row.projectless ? storedProjectSession('cursor', row.id) : null;
        const workspace = row.workspace || (this.app === 'cursor' ? (stored?.workspaceConfirmed ? stored.workspace : '') : project?.root || '');
        const host = row.host || (this.app === 'cursor' ? '' : project?.host || '');
        const rowProject = `${host}|${pathKey(workspace || w.id, !host)}`;
        const rowLabel = workspace ? path.posix.basename(normPath(workspace)) : label;
        if (workspace && (samePath(workspace, project?.root, !host) || (!host && !project?.host))) addNew(w, rowLabel, rowProject, !host && !project?.host ? workspace : '');
        const key = `${rowProject}|${this.app === 'devin' ? row.id.replace(/^tab:/, '') : row.id}`;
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
    const openHere = async (root, host, thread, context) => {
      if (!root || this.app === 'devin' && !this.fusionBinding && !host) return false;
      const roots = IS_WIN && this.app === 'devin' ? await this.devinWindowRoots() : await editorRoots(this.editorCdp, this.app);
      origin.assertCurrent(this);
      if (!this.projectMatches(roots, root, host)) return false;
      this.prioritizeNavigationRead?.(this.cdp, this.editorCdp);
      if (this.app === 'codex') {
        if (!await this.selectCodexThread(thread)) throw new Error('没有找到所选会话');
        await this.adoptCodexThread(thread, '已切换会话');
      } else await runAdapterMethod(this, 'openAgent', thread, title, { context });
      return true;
    };
    const stored = storedProjectSession(this.app, id);
    if (this.app !== 'codex' && stored?.dormant && (this.app !== 'cursor' || stored.workspaceConfirmed)) {
      if (await openHere(stored.workspace, stored.host || '', sessionId(this.app, id))) return;
      return this.useProject(stored.workspace, false, sessionId(this.app, id), title);
    }
    if ((this.app === 'cursor' || this.app === 'devin') && (id.startsWith('project:') || id.startsWith('project-new:'))) {
      const { kind, windowId: window, id: value } = parseAgentRef(id);
      if (!window.startsWith(this.app + ':')) throw new Error('项目不属于当前 Agent');
      const source = this.projectAgentWindows?.get(this.app)?.find(w => w.id === window)
        || (await listWindows(null, this.app)).find(w => w.id === window);
      const row = this.app === 'devin' && kind === 'project'
        ? await this.devinProjectRow(sessionId('devin', id), window)
        : this.projectAgentCache?.get(window)?.list.find(r => r.id === value);
      const existingCursor = this.app === 'cursor' && kind === 'project';
      const root = kind === 'project-new' && value ? value : row?.workspace || (existingCursor
        ? (!row?.projectless && stored?.workspaceConfirmed && stored.workspace)
        : source?.project?.root || windowRoots(source?.title || '', this.app)[0]?.root);
      const host = row?.host || (!existingCursor && source?.project?.host) || '';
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
    if (this.app === 'cursor' || this.app === 'devin') {
      const thread = id.replace(/^tab:/, '');
      const row = this.app === 'devin' ? await this.devinProjectRow(thread)
        : await this.cdp.evaluate(helpersCall(`nativeSessionInfo('cursor', ${JSON.stringify(thread)}, 'context')`));
      const root = this.app === 'cursor' ? row.cwd || (!row.projectless && stored?.workspaceConfirmed && stored.workspace)
        : row?.workspace || (await this.currentRoots())[0]?.root;
      if (await openHere(root, row?.host || '', id, this.app === 'cursor' ? row : undefined)) return;
      if (root && !row?.host) return this.useProject(root, false, id, title, stored?.ownerWindow || '');
      const state = await this.projectWindowState({ id: this.windowId });
      if (state.busy && state.thread !== thread) throw new Error('当前窗口正在运行，尚无法确认目标项目路径；请刷新项目与会话列表');
      origin.assertCurrent(this);
      this.prioritizeNavigationRead?.(this.cdp, this.editorCdp);
      return runAdapterMethod(this, 'openAgent', id, title, { context: this.app === 'cursor' ? row : undefined });
    }
    return this.app === 'codex' ? this.openCodexAgent(id, true) : runAdapterMethod(this, 'openAgent', id, title);
  },
  async newChat() {
    return runAdapterMethod(this, 'newChat');
  }
};
