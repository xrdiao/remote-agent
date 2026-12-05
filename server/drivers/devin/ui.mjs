import { timing } from '../../task-timing.mjs';
import { fusionProject } from '../../fusion/state.mjs';
import { devinComposer } from './composer.mjs';
import { DEVIN_ACP_WINDOW } from './acp/client.mjs';
import { attachDevinAcp, devinAcpUi, setDevinAcpMode } from './acp/ui.mjs';
import { agentDefinitions } from '../../agents/definitions.mjs';
import { answerComposerQuestion, stopWindowThread, windowQueue } from '../../apps/capabilities/window-actions.mjs';
import { changeDesktopFiles, desktopUsageContext, showDesktopSettings, terminalProjectFromRoots } from '../../apps/capabilities/desktop-editor.mjs';
import { fusionModelMenu } from '../../apps/capabilities/fusion-model-menu.mjs';
import { withMentionLock } from '../../apps/capabilities/mention-lock.mjs';
import { ConversationRef, SessionBinding } from '../../session/binding.mjs';
import crypto from 'node:crypto';
import path from 'node:path';
import { editorRoots } from '../../../lib/files.mjs';
import { agentMarks } from '../../../lib/marks.mjs';
import { IS_WIN, devinEditorApp, mod, localFilePath, samePath } from '../../../lib/platform.mjs';
import { listWindows } from '../../windows.mjs';
import { cdpRead, awaitCdpRead, pollUntil } from '../../cdp.mjs';
import { PAGE_SRC, helpersCall } from '../../page/build.mjs';
import { FOCUS_COMPOSER } from '../../agent/primitives.mjs';
import { devinSource, nativeTargets, nativeSessionCatalog, nativeWindowAt, withNativeWindowRead } from '../../native-windows.mjs';

// Shared across phone sessions: thread|start → end ms (null while the turn is still running).
const devinTurnEnds = new Map();
const devinThreadReady = `async id => {
  const thread = h.activeThread(), ready = thread === id && h.hasComposer();
  const context = ready && id ? await h.nativeSessionInfo('devin', id, 'bind') : null;
  return { thread, ready: ready && h.activeThread() === id, context };
}`;

function devinAbsoluteFilePath(value) {
  try {
    const file = localFilePath(value);
    return path.isAbsolute(file) && (!IS_WIN || /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+)/i.test(file)) ? file : '';
  } catch { return ''; }
}

async function devinProjectFileRows(binding, rows) {
  if (!rows.length || !binding.threadId) return rows;
  const id = JSON.stringify(binding.threadId);
  const scope = await binding.cdp.evaluate(helpersCall(`nativeSessionInfo('devin', ${id}, 'fileReferenceScope')`));
  const project = devinAbsoluteFilePath(scope?.cwd);
  if (!project) return rows;
  const roots = (scope.roots || []).map(devinAbsoluteFilePath);
  const inProject = file => {
    const relative = path.relative(project, file);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  return rows.filter(({ label, folder }) => {
    const file = devinAbsoluteFilePath(label);
    if (file) return inProject(file);
    if (!folder || /…|(?:^|[\\/])\.{3}(?:[\\/]|$)/.test(folder)) return true;
    const absoluteFolder = devinAbsoluteFilePath(folder);
    if (absoluteFolder) return inProject(path.resolve(absoluteFolder, label));
    if (/^(?:[~\\/]|[a-z][\w+.-]*:)/i.test(folder)) return true;
    // Relative folders can only rule out a file when every native search root is known.
    return !roots.length || roots.some(root => !root || inProject(path.resolve(root, folder, label)));
  });
}

// Support belongs to Devin's adapter; selected-model and surface availability stay native.
export const capabilities = agentDefinitions.devin.ui.capabilities;

export const navigation = {
  backendAttach(request) {
    if (!this.fusionBinding && request.windowId === DEVIN_ACP_WINDOW) return request;
  },
  backendProject(root, newSession, threadId) {
    if (this.nativeTransport === 'backend') return { project: { root }, newSession, threadId };
  },
  activateSession(selection) {
    return this.ensureDevinIde(selection.threadId?.replace(/^tab:/, '') || this.threadId);
  },

  projectThreadId: id => id.replace(/^tab:/, ''),
  projectCatalogRow(thread, window) { return this.devinProjectRow(thread, window); },
  async projectSession(thread) {
    const row = await this.devinProjectRow(thread);
    return { row, root: row?.workspace || (await this.currentRoots())[0]?.root };
  },

  prepareAgentList() { return this.ensureDevinIde(); },
  editorProjectRoots(cdp) { return this.devinWindowRoots(cdp); },
  projectWindows(windows, readOnly) { return this.devinProjectWindows(windows, readOnly); },
  readProjectWindow(probe) { return probe.evaluate(`(async () => {
            const h = ${PAGE_SRC};
            return { list: await h.sessionPickerRows(true), surface: h.devinSurface() };
          })()`); },

  async prepareProjectPanel(pending) {
    if (!pending.threadId && !pending.newSession) {
      const state = await this.adapter.openDefaultSession.call(this);
      if (!await this.confirmDevinThread(state.thread || '', '已打开项目')) throw new Error('Devin 项目会话尚未就绪，请重试');
    }
  },
  async prepareProject(_target, _newSession, threadId, root) { await this.ensureDevinIde(threadId.replace(/^tab:/, ''), root); },
  projectCreationRoot(root) { return IS_WIN && !this.fusionBinding ? root : undefined; },
  validateProjectCreation(chat, pending) {
    if (chat.session?.cwd && fusionProject(chat.session.cwd)?.id !== fusionProject(pending.root)?.id)
      throw new Error('Devin 新会话的工作目录与所选项目不一致，尚未发送消息；请检查电脑端的工作目录');
    this.syncSession(chat);
  },

  async useAttachedProject(real, newSession, threadId) {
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
  },

  canReuseWindow(req) {
    return req.project?.root && !req.project.host;
  },

  async sameWindowOptions(req, origin) {
    const id = req.threadId.replace(/^tab:/, '');
    const [trust, roots, row] = await Promise.all([
      this.editorCdp.evaluate(helpersCall('workspaceTrustState()')),
      this.devinWindowRoots(),
      this.devinProjectRow(id),
    ]);
    origin.assertCurrent(this);
    const { project } = req;
    if (trust.required || !this.projectMatches(roots, project.root, project.host || '')
        || !this.projectMatches([project], row?.workspace || '')) return;
    const owner = await devinSource(id, this.windowId, project, { legacyOwnerOnly: true });
    origin.assertCurrent(this);
    if (!owner || owner.win.id === this.windowId) return { projectRoot: project.root };
  },

  projectThreadCarrier(req) {
    return devinSource(req.threadId, req.windowId, req.project);
  },

  projectWindowCarrier(req) {
    return nativeTargets().find(win => win.app === 'devin' && win.id === req.windowId);
  },
};

export const adapter = {
  attachBackend: attachDevinAcp,
  setBackendMode: setDevinAcpMode,
  detach: devinAcpUi.detach,
  // Devin shows a command's text only while its card is expanded. Once read (by briefly expanding the
  // card) it is kept here, so every emitted item carries it and later polls never toggle the card again.
  fillDevinCommands(chat) {
    this.syncSession(chat);   // acp ids repeat across sessions: switch to this session's cache first
    if (!this.devinCmds?.size) return;
    for (const it of chat?.items || []) if (it.src === 'devin' && it.kind === 'command' && !it.cmd && this.devinCmds.has(it.i)) it.cmd = this.devinCmds.get(it.i);
  },
  async expandCommands(chat, { detailBinding, thread, cdp, sel, read }) {
    for (const item of (chat?.items || []).filter(it => it.src === 'devin' && it.kind === 'command' && !it.cmd)) {
      const cached = this.devinHist.get(item.i)?.cmd;
      if (cached) { item.cmd = cached; continue; }
      // A card whose text could not be read is retried at most every 30 s, not on every poll.
      if (Date.now() - (this.devinCmdTried.get(item.i) || 0) < 30000) continue;
      this.devinCmdTried.set(item.i, Date.now());
      const wasOpen = await this.chatDetailAction(detailBinding, thread, `setCommandOpen(${JSON.stringify(item.i)}, true)`);
      if (wasOpen == null) continue;
      try {
        await awaitCdpRead(new Promise(r => setTimeout(r, 150)));
        const full = await read();
        if (!this.liveRead(cdp, sel)) return;
        const command = full?.thread === thread && full.items?.find(it => it.i === item.i && it.cmd);
        if (command) { Object.assign(item, command); this.devinCmds.set(item.i, command.cmd); }
      } finally {
        if (!wasOpen) await this.chatDetailAction(detailBinding, thread, `setCommandOpen(${JSON.stringify(item.i)}, false)`, true);
      }
    }
    return true;
  },

  async readPlan(windows, probe, current) {
    for (const win of windows) {
      if (current()) return;
      const plan = await probe(win.ws, win.app, win.id, async cdp => {
        return (await cdp.evaluate(helpersCall('readDevinUsage()'), { timeout: 30000 }))?.plan;
      }).catch(() => {});
      if (plan) return plan;
    }
  },
  nativeMenus: {
    read: { mode(_kind, requestId) { return this.readWindowsDevinMode(requestId); } },
    pick: { mode(_kind, label) { return this.pickWindowsDevinMode(label); } },
  },
  effortPricing() { return this.cdp.evaluate(helpersCall('devinPricing()')); },
  async answerRequest(message) {
    const binding = ConversationRef.capture(this);
    await this.assertSelectedThread();
    binding.assertCurrent(this);
    const ack = await binding.cdp.evaluate(helpersCall(`nativeSessionAction('devin', ${JSON.stringify(binding.threadId)}, 'question', ${JSON.stringify({ id: message.id, n: message.n, fields: message.fields })})`));
    if (!(ack === true || ack && !ack.error && (ack.accepted === true || ack.ok === true || ack.submitted === true)))
      throw Object.assign(new Error('Devin 尚未确认收到回答，请核对原生请求'), { outcomeUnknown: true });
    binding.assertCurrent(this);
    return true;
  },
  async newChat(projectRoot) {
    if (!projectRoot) return this.devinNewChat();
    const { threadId, cwd } = await this.resolveDevinProjectSession(projectRoot);
    await this.openDevinProjectSession(threadId, cwd);
  },

  // A cold start keeps the native home/new-chat view.
  async openDefaultSession() {
    if (await this.cdp.evaluate(helpersCall('devinSurface()')) === 'editor'
        && !await this.cdp.evaluate(helpersCall('hasComposer()'))) await this.openEditorChat();
    const st = await this.waitFor('agentStartupState("devin")', 250);
    if (!st) throw new Error('Devin 项目与会话尚未就绪，请重试');
    return st;
  },

  async openAgent(id, title = '', { reuseWindow = false, projectRoot = '', dispatchAgent = false } = {}) {
    if (IS_WIN && id.startsWith('window:devin:')) {
      await this.attach(id.slice('window:'.length));
      await this.listAgents();
      return;
    }
    const switching = this.switchingThread;
    let confirmed = false;
    let focusedCdp;
    this.switchingThread = true;
    try {
      const tab = id.startsWith('tab:');
      if (tab) id = id.slice(4);
      const open = async () => {
        const origin = ConversationRef.capture(this);
        if (origin.cdp.nativeWindow && !origin.cdp.nativeWindow.focus.has(origin.cdp)) {
          focusedCdp = origin.cdp;
          await origin.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
        }
        const state = await origin.cdp.evaluate(`(async () => {
          const h = ${PAGE_SRC}, id = ${JSON.stringify(id)};
          const surface = h.devinSurface(), title = document.title;
          if (surface !== 'editor' && !(surface === 'agent' && ${dispatchAgent}))
            return { surface, session: h.devinSession(), title };
          if (!h.hasComposer()) return { surface, title };
          if (h.activeThread() !== id) {
            if (${tab} && h.devinSession()?.tabs.some(tab => tab.id === id)) {
              if (!h.clickDevinTab(id)) throw new Error('这个会话标签已经关闭了');
            } else if (surface !== 'agent' || !await h.agentTarget(id, true)) {
              await h.nativeSessionAction('devin', id, 'open');
            }
          }
          return { surface, title, opened: true, first: await (${devinThreadReady})(id) };
        })()`);
        origin.assertCurrent(this);
        return state;
      };
      return await this.withFocus(async () => {
        let state = await open();
        if (state.surface !== 'editor' && !(dispatchAgent && state.surface === 'agent' && state.opened)) {
          if (reuseWindow) {
            const error = new Error('请先把已绑定的 Devin 窗口切到 Editor，再打开 Fusion 主会话');
            if (IS_WIN && state.surface === 'agent') error.code = 'devin_editor_surface_required';
            throw error;
          }
          await this.ensureDevinIde(id, projectRoot, state);
          state = await open();
        }
        if (state.surface === 'editor' && !state.opened) {
          await this.openEditorChat();
          state = await open();
        }
        this.winTitle = state.title;
        if (state.surface !== 'editor' && !(dispatchAgent && state.surface === 'agent' && state.opened)) {
          if (!id || id.length > 200) throw new Error('这条 Agent 已经不在列表里');
          const pos = await this.cdp.evaluate(helpersCall(`agentTarget(${JSON.stringify(id)}, true)`));
          if (!pos) throw new Error('这条 Agent 已经不在列表里');
          if (pos !== true) await this.tapCss(pos.x, pos.y);
        }
        confirmed = await this.confirmDevinThread(id, tab ? '已切换会话' : '已切换 Agent',
          tab ? 15 : 12, tab ? 100 : 150, state.first, projectRoot);
        if (!confirmed) throw new Error('会话切换没有生效');
      });
    } finally {
      this.switchingThread = switching;
      this.lastChatAt = 0;
      if (focusedCdp) await cdpRead.run(null, () => focusedCdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }));
      if (!switching && confirmed) {
        this.publishThread();
        await this.pollChat(true, true);
      }
    }
  },

  async listAgents(silent, readOnly, emit) {
    return emit({ list: await this.editorSessions(), surface: 'editor' });
  },

  async currentRoots() {
    if (this.nativeTransport === 'backend') return [{ root: this.nativeProject, host: '' }];
    if (this.threadId) {
      const context = await this.cdp.evaluate(helpersCall(`nativeSessionInfo('devin', ${JSON.stringify(this.threadId.replace(/^tab:/, ''))}, 'context')`));
      return context.roots.map(root => root.host ? root : { ...root, root: localFilePath(root.root) });
    }
    const session = await this.cdp.evaluate(helpersCall('devinSession()'));
    if (session?.surface === 'agent') return session.cwd ? [{ root: localFilePath(session.cwd), host: null, source: 'devin', workspaceFile: '' }] : [];
    return (await editorRoots(this.editorCdp, devinEditorApp)).filter(w => !w.host);
  },

  async queueAction(id, action) {
    return this.devinQueueAction(id, action);
  },

  changeAction: changeDesktopFiles,
  terminalProject: terminalProjectFromRoots,
  usageContext: desktopUsageContext,
  async showSettings(requestId, section) {
    if (IS_WIN || this.desktopSettingsOwned !== undefined) return showDesktopSettings.call(this, requestId, section);
    const binding = ConversationRef.capture(this), { editorCdp, threadId } = binding;
    const thread = JSON.stringify(threadId);
    const editor = threadId && await editorCdp.evaluate(`(() => {
      const h = ${PAGE_SRC}, id = ${thread};
      const shell = document.querySelector('.desktop-shell-root');
      const actions = h.nativeSessionInfo('devin', id, 'devinActions');
      return h.activeThread() === id && h.devinSurface() === 'editor' && (!shell || getComputedStyle(shell).visibility === 'hidden')
        && actions?.runtime === 'legacy-acp' && actions.provider === 'devin-cli';
    })()`);
    binding.assertCurrent(this);
    const close = editor ? async () => {
      binding.assertCurrent(this);
      await this.closeSettings(editorCdp, threadId);
      const restored = await pollUntil(() => {
        binding.assertCurrent(this);
        return editorCdp.evaluate(`(() => {
          const h = ${PAGE_SRC};
          return !h.settingsOpen(true) && h.activeThread() === ${thread};
        })()`);
      }, { timeout: 4000 });
      binding.assertCurrent(this);
      if (!restored) throw new Error('Devin 设置关闭后未回到原会话');
    } : undefined;
    try {
      return await showDesktopSettings.call(this, requestId, section, close);
    } catch (error) {
      if (close && this.desktopSettingsOwned === close && binding.isCurrent(this)) {
        try { await this.closeDesktopSettings(); }
        catch (restore) { throw new Error(`${error.message}；${restore.message}`, { cause: error }); }
      }
      throw error;
    }
  },

  async listChanges() {
    const s = await this.withFiles(async s => s);
    if (!s.count) {
      const chat = await this.cdp.evaluate(helpersCall('extract()'));
      this.syncSession(chat);
      this.mergeDevinHistory(chat);
      const files = new Map();
      const items = Number.isFinite(chat?.historyBefore) ? this.devinHist.values() : chat?.items || [];
      for (const it of items) if (it.kind === 'edit' && it.f) {
        const prev = files.get(it.f);
        const add = (prev?.add || 0) + (it.add || 0), del = (prev?.del || 0) + (it.del || 0);
        files.set(it.f, { name: it.f, add, del });
      }
      return this.emit({ t: 'changes', devin: true, historical: true, files: [...files.values()].map(f => ({ ...f, add: `+${f.add}`, del: `-${f.del}` })), actions: [], count: files.size });
    }
    this.emit({ t: 'changes', ...s, devin: true });
  },

  async mentionQuery(q, cat, seq, trigger, query) {
    const binding = ConversationRef.capture(this), { cdp } = binding;
    const out = await this.withMentionLock(seq, async () => {
      if (this.mentionSeq !== seq) return null;
      binding.assertCurrent(this);
      await this.assertSelectedThread();
      binding.assertCurrent(this);
      return this.withComposerQuery(query, async before => {
        let prefix = '';
        binding.assertCurrent(this);
        await cdp.send('Input.insertText', { text: '@' });
        await new Promise(r => setTimeout(r, 450));
        binding.assertCurrent(this);
        if (cat) {
          const root = await this.mentionSettle(seq, binding);
          if (this.mentionSeq !== seq) return null;
          const idx = root.findIndex(r => r.label.toLowerCase() === cat.toLowerCase());
          if (idx >= 0) {
            await this.assertSelectedThread();
            binding.assertCurrent(this);
            for (let i = 0; i < idx; i++) {
              binding.assertCurrent(this);
              await this.key('ArrowDown', { cdp });
            }
            binding.assertCurrent(this);
            await this.key('Enter', { cdp });
            await new Promise(r => setTimeout(r, 350));
            binding.assertCurrent(this);
            const now = await cdp.evaluate(helpersCall('composerState()'));
            prefix = (now || '').slice((before || '').length).trim();
          }
        } else if (q) {
          await this.assertSelectedThread();
          binding.assertCurrent(this);
          await cdp.send('Input.insertText', { text: q });
        }
        let rows = await this.mentionSettle(seq, binding);
        if (q.startsWith('file:') || prefix === '@file:') rows = await devinProjectFileRows(binding, rows);
        await this.assertSelectedThread();
        binding.assertCurrent(this);
        return { rows, prefix };
      });
    }).catch(e => {
      if (binding.isCurrent(this) && this.mentionSeq === seq) {
        this.emit({ t: 'status', ok: false, msg: e.message, sel: binding.key });
        return { rows: [], prefix: '' };
      }
      return null;
    });
    if (out && binding.isCurrent(this) && this.mentionSeq === seq) {
      this.emit({ t: 'mentions', sel: binding.key, seq, q, cat, prefix: out.prefix, root: !q && !cat, rows: out.rows.slice(0, 40).map(r => ({ label: r.label, sub: r.sub })) });
    }
  },

  async withFiles(fn, { act = false } = {}) {
    const state = () => this.cdp.evaluate(helpersCall('filesState()'));
    const settle = async (s, ok) => { for (let i = 0; i < 15 && !ok(s); i++) { await new Promise(r => setTimeout(r, 100)); s = await state(); } return s; };
    let s = await settle(await state(), x => x.files.length >= x.count);
    if (!act) return fn(s);
    let toggled = false;
    if (!s.open) {
      const t = await this.cdp.evaluate(helpersCall('fileTarget(0, "", "toggle")'));
      if (t) {
        await this.tapCss(t.x, t.y);
        toggled = true;
        s = await settle(s, x => x.open);
      }
    }
    try {
      return await fn(s);
    } finally {
      if (toggled && (await state()).open) {
        const t = await this.cdp.evaluate(helpersCall('fileTarget(0, "", "toggle")'));
        if (t) await this.tapCss(t.x, t.y);
      }
    }

  },

  async accountUsage(request, automatic) {
    return this.cdp.evaluate(helpersCall(`readDevinUsage(${!automatic})`));
  },

  ...devinComposer,

  async fileAgentMarks(f, text) {
    const m = agentMarks(this.devinHist, f.path, text);
    if (m && (m.add.length || m.del.length)) return { marks: m, markSource: 'agent' };
    return null;
  },

  async pickModelMenu(label) {
    if (!await this.cdp.evaluate(helpersCall(`pickDevinModel(${JSON.stringify(String(label))})`))) return false;
    await this.waitModel(label);
    await this.closeMenus();
    this.fusion = await this.cdp.evaluate(helpersCall('fusionConfig(true)'));
    this.refreshModelChat().catch(() => {});
    return true;
  },
};

export const methods = {
...fusionModelMenu,
async resolveDevinProjectSession(root, threadId = '') {
  const native = threadId
    ? await this.cdp.evaluate(helpersCall(`nativeSessionInfo('devin', ${JSON.stringify(threadId)}, 'context')`))
    : await this.cdp.evaluate(helpersCall(`nativeSessionAction('devin', ${JSON.stringify(this.threadId)}, 'create', ${JSON.stringify({ root, requestId: crypto.randomUUID() })})`));
  if (!this.projectMatches(native.roots, root)) throw new Error('Devin 返回的会话项目与所选目录不一致');
  return native;
},

async openDevinProjectSession(threadId, createdRoot = '', projectRoot = createdRoot) {
  await this.adapter.openAgent.call(this, threadId, '', { projectRoot });
  const source = this.cdp.nativeWindow;
  if (createdRoot && source) {
    source.devinCatalog ||= new Map();
    source.devinCatalog.set(threadId, { id: threadId, workspace: createdRoot, archived: false });
  }
},

async devinWindowRoots(cdp = this.editorCdp) {
  return (await editorRoots(cdp, devinEditorApp)).map(root => ({ ...root, source: 'devin' }));
},
async readWindowsDevinMode(requestId) {
  const sel = this.sel, thread = this.threadId;
  const data = await this.cdp.evaluate(helpersCall(`nativeSessionInfo('devin', ${JSON.stringify(thread)}, 'mode')`, { app: 'devin', threadId: thread }));
  if (!data.items.length) throw new Error('该 Devin 会话未提供原生模式选项');
  if (this.sel === sel) this.emit({ t: 'menu', kind: 'mode', ...data, requestId, sel: this.selectionKey() });
},

async pickWindowsDevinMode(label) {
  const thread = this.threadId;
  await this.cdp.evaluate(helpersCall(`nativeSessionAction('devin', ${JSON.stringify(thread)}, 'mode', ${JSON.stringify(label)})`, { app: 'devin', threadId: thread }));
  await this.refreshModelChat();
},


// Devin virtualizes its transcript: only rows near the viewport stay mounted, so a poll
// sees a sliding window of acp-indexed rows. Merge each window into per-session history
// keyed by the stable acp ids; remembered rows keep their last seen content. Sorted by
// acp index (a thinking item `acpN:think` travels with row N) and capped at ~1500 items.
mergeDevinHistory(chat) {
  if (!chat?.items) return;
  this.syncSession(chat);
  if (chat.empty) { this.devinHist.clear(); this.devinCmds?.clear(); this.devinCmdTried?.clear(); chat.earlier = false; return; }
  if (!chat.items.some(it => it.src === 'devin') && !(this.devinHist?.size && !chat.items.length)) return;
  if (!this.devinHist) this.devinHist = new Map();
  const hist = this.devinHist;
  const num = id => {
    const m = /^acp(\d+)/.exec(id || '');
    return m ? Number(m[1]) : -1;
  };
  const mounted = chat.items.map(it => num(it.i)).filter(n => n >= 0);
  const minM = mounted.length ? Math.min(...mounted) : Infinity;
  const maxM = mounted.length ? Math.max(...mounted) : -1;
  if (hist.size && mounted.length) {
    const known = [...hist.keys()].map(num).filter(n => n >= 0);
    if (known.length) {
      const minR = Math.min(...known), maxR = Math.max(...known);
      const overlap = mounted.some(n => n >= minR && n <= maxR);
      // A new session restarts indexes at 0; sliding to a range entirely below what we
      // remember means the window was switched without an attach reset.
      if (maxM < minR || (!overlap && minM === 0)) hist.clear();
    }
  }
  // Sticky thoughts: a remounted collapsed thought has no body; keep the body we already have.
  for (const it of chat.items) {
    const next = it.src === 'devin' ? it : { ...it, src: 'devin' };
    const prev = hist.get(it.i);
    const pb = prev?.k === 'thinking' ? this.thinkingBody(prev) : '';
    if (next.k === 'tasks' && !next.items && prev?.items && prev.done === next.done && prev.total === next.total) hist.set(it.i, { ...next, items: prev.items });
    else hist.set(it.i, next.k === 'thinking' && pb.length > this.thinkingBody(next).length
      ? { ...next, t: `${this.thinkingTitle(next)}\n${pb}` }
      : next);
  }
  const merged = [...hist.values()].sort((a, b) => num(a.i) - num(b.i));
  while (merged.length > 1500) hist.delete(merged.shift().i);
  // Thought bodies are kept up to ~2 MB in total; the oldest drop to title-only first.
  let kept = 0;
  for (const it of merged.slice().reverse()) {
    if (it.k !== 'thinking') continue;
    const n = this.thinkingBody(it).length;
    if (!n) continue;
    if (kept + n > 2000000) hist.set(it.i, { ...it, t: this.thinkingTitle(it) });
    else kept += n;
  }
  // Payload: newest thoughts (12 or 80 KB) carry their body; older ones are title-only with more:true
  // and their body is requested on demand with {t:'thought', i}.
  let used = 0, count = 0;
  const full = [...hist.values()].sort((a, b) => num(a.i) - num(b.i));
  const sent = new Set();
  for (const it of full.slice().reverse()) {
    if (it.k !== 'thinking') continue;
    const n = this.thinkingBody(it).length;
    if (!n) continue;
    if (count < 12 && used + n <= 80000) { used += n; count++; sent.add(it.i); }
  }
  const paged = Number.isFinite(chat.historyBefore);
  const visible = paged ? chat.items.map(it => hist.get(it.i) || it) : full;
  chat.items = visible.map(it => it.k === 'thinking' && this.thinkingBody(it) && !sent.has(it.i)
    ? { ...it, t: this.thinkingTitle(it), more: true }
    : it);
  if (paged) return;
  const known = [...hist.keys()].map(num).filter(n => n >= 0);
  const floor = known.length ? Math.min(...known) : minM;
  chat.earlier = floor > 0;
},


async devinQueueAction(id, action) {
  if (!['send', 'remove'].includes(action)) throw new Error('不支持的排队操作');
  const binding = ConversationRef.capture(this), { cdp, threadId } = binding;
  const nativeId = JSON.stringify(String(id)), thread = JSON.stringify(threadId);
  const call = `nativeSessionInfo('devin', ${thread}, 'queueDelivery', ${nativeId})`;
  const before = await cdp.evaluate(helpersCall(call));
  binding.assertCurrent(this);
  if (!before.queued || before.messageId || before.delivered || !await cdp.evaluate(`(() => {
    const h = ${PAGE_SRC};
    return h.activeThread() === ${thread} && h.devinQueueTarget(${nativeId}, ${JSON.stringify(action)});
  })()`))
    throw new Error('这条排队消息已执行或当前不可操作');
  const confirmed = await pollUntil(async () => {
    binding.assertCurrent(this);
    const after = await cdp.evaluate(helpersCall(call));
    binding.assertCurrent(this);
    if (after.thread !== threadId || after.queueId !== String(id) || after.queued) return null;
    const delivered = !!after.messageId || after.delivered;
    if (action === 'remove') return delivered ? null : {};
    return delivered && { messageId: after.messageId, turnId: after.turnId, delivered: true };
  }, { timeout: timing('devin_queue_receipt') }).catch(() => null);
  this.pollChat(true).catch(() => {});
  // v538: the native queue action was triggered; a slow delivery receipt is not a failure.
  return confirmed || {};
},


// Devin "edit": take the queued message out of the queue and hand its text to the phone's input box.
async devinTakeOut(id) {
  const text = await this.cdp.evaluate(`(() => {
    const h = ${PAGE_SRC}, id = ${JSON.stringify(String(id))}, thread = ${JSON.stringify(this.threadId)};
    if (h.activeThread() !== thread) throw new Error('会话已切换，请重新读取队列');
    const text = h.devinQueued(thread, id);
    if (!text || !h.devinQueueTarget(id, 'remove')) throw new Error('这条排队消息已执行或当前不可操作');
    return text;
  })()`);
  this.emit({ t: 'unqueued', id, text, sel: this.selectionKey() });
  this.pollChat(true).catch(() => {});
},

async devinClearQueue() {
  const pos = await this.cdp.evaluate(helpersCall('devinQueueClearTarget()'));
  if (!pos) throw new Error('没找到清空排队消息的按钮（可能 Devin 版本不同）');
  await this.tapCss(pos.x, pos.y);
  this.emit({ t: 'status', ok: true, msg: '已清空排队消息' });
  this.refreshSoon(300);
},

async subagentAction(name, part) {
  const cdp = this.cdp;
  const call = `subTarget(${JSON.stringify(String(name))}, ${JSON.stringify(part)})`;
  let pos = await this.cdp.evaluate(helpersCall(call));
  if (pos?.expand) {
    await this.tapCss(pos.x, pos.y);
    for (let i = 0; i < 8 && (!pos || pos.expand); i++) {
      await new Promise(r => setTimeout(r, 120));
      pos = await this.cdp.evaluate(helpersCall(call));
    }
  }
  if (!pos || pos.expand) throw new Error(this.appMessage('这个子 Agent 已经结束了，或者 {app} 里找不到它'));
  if (part === 'open') {
    const tab = await this.cdp.evaluate(helpersCall('activeChatTab()'));
    if (tab && await this.cdp.evaluate(helpersCall('hasComposer()'))) this.mainTab = { label: tab, child: '', cdp };
    this.selectedThread = '';
  }
  await this.tapCss(pos.x, pos.y);
  if (part === 'open' && this.mainTab?.cdp === cdp) {
    const parent = this.mainTab;
    const child = await this.waitFor(`activeChatTab() && activeChatTab() !== ${JSON.stringify(parent.label)} && activeChatTab()`, 12);
    if (this.cdp === cdp && this.mainTab === parent) parent.child = child || '';
  }
  this.refreshSoon(500);
},

async backToMain() {
  const pos = this.mainTab?.cdp === this.cdp && await this.cdp.evaluate(helpersCall(`tabTarget(${JSON.stringify(this.mainTab.label)})`));
  if (!pos) throw new Error('找不到原来的主对话标签页，请在「画面」里手动切回');
  this.selectedThread = '';
  await this.tapCss(pos.x, pos.y);
  this.mainTab = null;
  this.refreshSoon(400);
},


// Devin thoughts beyond the payload budget are title-only; the body is read from the history,
// or expanded in the transcript once (and folded back) when it was never captured.
async thought(id) {
  if (!/^acp\d+:think$/.test(id)) return this.emit({ t: 'thought', i: id, text: null });
  const binding = ConversationRef.capture(this);
  const it = this.devinHist.get(id);
  let body = it ? this.thinkingBody(it) : '';
  if (!body && this.cdp) {
    body = await this.readThought(id);
    if (!binding.isCurrent(this)) return;
    if (body && it) this.devinHist.set(id, { ...it, t: `${this.thinkingTitle(it)}\n${body}` });
  }
  this.emit({ t: 'thought', i: id, text: body || null });
},


// Devin: a collapsed thought has no body in the DOM. Expand it (only if the user has not), wait up to
// ~1.5 s for the body to render, read it, and fold it back to the state it was in. Returns '' if not read.
async readThought(id) {
  const binding = ConversationRef.capture(this);
  const action = (call, restore) => this.chatDetailAction(binding, binding.threadId, call, restore);
  const st = await action(`thoughtState(${JSON.stringify(id)})`);
  if (!st) return '';
  const bodyText = `thoughtBodyText(${JSON.stringify(id)})`;
  if (st.expanded) return (await action(bodyText)) || '';
  if (!await action(`setThoughtOpen(${JSON.stringify(id)}, true)`)) return '';
  try {
    for (let k = 0; k < 15 && binding.isCurrent(this); k++) {
      await awaitCdpRead(new Promise(r => setTimeout(r, 100)));
      const body = await action(bodyText);
      if (body || body === null) return body || '';
    }
    return '';
  } finally {
    await action(`setThoughtOpen(${JSON.stringify(id)}, false)`, true);
  }
},


// Devin: finished thoughts in the mounted transcript that have no body yet, plus collapsed finished
// thoughts we hold a body for — it was captured mid-stream and may be truncated, so re-read once and
// treat the read as authoritative even when shorter. The live flag misses thoughts whose title shows
// a running timer, so a stored body (or a seen-live id) is the trigger; an empty extracted body means
// the row collapsed, i.e. finished. Expanded rows keep their extracted body — the merge handles those.
// Up to 2 per poll (finalization candidates first); a thought is only marked tried once its body was
// read, or after 3 failed reads on different polls.
async captureThoughts(chat) {
  if (this.app !== 'devin') return;
  const binding = ConversationRef.capture(this);
  this.thoughtPoll = (this.thoughtPoll || 0) + 1;
  this.thoughtFails = this.thoughtFails || new Map();
  this.thinkLiveSeen = this.thinkLiveSeen || new Set();
  this.thinkFinal = this.thinkFinal || new Set();
  const items = chat?.items || [];
  for (const it of items) if (it.k === 'thinking' && it.live && it.src === 'devin') this.thinkLiveSeen.add(it.i);
  while (this.thinkLiveSeen.size > 200) this.thinkLiveSeen.delete(this.thinkLiveSeen.keys().next().value);
  const fin = items.filter(it => it.k === 'thinking' && !it.live && it.src === 'devin'
    && !this.thinkingBody(it) && !this.thinkFinal.has(it.i)
    && (this.thinkLiveSeen.has(it.i) || this.thinkingBody(this.devinHist.get(it.i)) || this.thinking.get(it.i)?.body));
  const finIds = new Set(fin.map(it => it.i));
  const fresh = items.filter(it => it.k === 'thinking' && !it.live && it.src === 'devin' && !finIds.has(it.i)
    && !this.thinkingBody(it) && !this.thinkingTried.has(it.i) && !(this.devinHist.get(it.i) && this.thinkingBody(this.devinHist.get(it.i))));
  const todo = [...fin.reverse(), ...fresh.reverse()].slice(0, 2);
  for (const it of todo) {
    const body = await this.readThought(it.i);
    if (!this.liveRead(binding.cdp, binding.sel)) return;
    if (body) {
      it.t = `${this.thinkingTitle(it)}\n${body}`;
      this.thinkingTried.set(it.i, 1);
      this.thinkFinal.add(it.i);
      if (finIds.has(it.i)) {
        this.devinHist.set(it.i, { ...(this.devinHist.get(it.i) || it), t: it.t });
        this.thinking.set(it.i, { body });
        if (this.keptThink?.has(it.i)) this.keptThink.get(it.i).body = body;
        if (this.latestThink?.id === it.i) this.latestThink.body = body;
        this.thinkFinal.add(it.i);
      }
      continue;
    }
    const f = this.thoughtFails.get(it.i) || { n: 0, poll: 0 };
    if (f.poll !== this.thoughtPoll) f.n++;
    f.poll = this.thoughtPoll;
    this.thoughtFails.set(it.i, f);
    if (f.n >= 3) {
      this.thinkingTried.set(it.i, 1);
      if (finIds.has(it.i)) this.thinkFinal.add(it.i);
    }
  }
},


// Devin sessions: everything remembered from a transcript (rows, thought bodies, task lists) belongs to ONE
// session. When the desktop shows another session (a tab was clicked there, the phone switched, a new
// session started) park this session's state under its title and load the other's, never merge them.
// A rename (the title changed while the set of tabs stayed the same) keeps the state.
syncSession(chat) {
  const sess = chat?.session;
  if (this.app !== 'devin' || !sess) return;
  // Keep the session's real working directory so the phone's project label is right
  // even when the window itself has no folder ("Untitled (Workspace)").
  if (!samePath(sess.cwd || '', this.sessionCwd || '')) {
    this.sessionCwd = localFilePath(sess.cwd || '');
    this.emit({ t: 'thread', windowId: this.windowId || '', threadId: this.threadId || '', sel: this.selectionKey(), project: this.projectName() });
  }
  const key = chat.thread || sess.key;
  if (this.curSession === undefined || this.curSession === key) { this.curSession = key; return; }
  if (!this.sessStore) this.sessStore = new Map();
  const FIELDS = ['devinHist', 'devinCmds', 'devinCmdTried', 'thinking', 'thinkingTried', 'keptThink', 'tasksTried', 'thoughtFails', 'latestThink', 'thinkLiveSeen', 'thinkFinal'];
  const fresh = () => ({ devinHist: new Map(), devinCmds: new Map(), devinCmdTried: new Map(), thinking: new Map(), thinkingTried: new Map(), keptThink: new Map(), tasksTried: new Map(), thoughtFails: new Map(), latestThink: null, thinkLiveSeen: new Set(), thinkFinal: new Set() });
  const saved = {};
  for (const f of FIELDS) saved[f] = this[f];
  this.sessStore.set(this.curSession, saved);
  const next = this.sessStore.get(key) || fresh();
  for (const f of FIELDS) this[f] = next[f];
  while (this.sessStore.size > 24) this.sessStore.delete(this.sessStore.keys().next().value);
  this.curSession = key;
  this.lastChat = '';
  this.thoughtPoll = 0;
},


// Devin revert: hover + click the row's revert button. Devin then either rewinds the transcript at once
// (nothing on disk to undo: no dialog) or shows a confirmation with the file changes. Nothing is
// confirmed here; the phone answers with revertOk (confirm) or revertCancel.
async revert(i) {
  if (this.app !== 'devin' || !/^acp\d+$/.test(String(i))) throw new Error('不支持的操作');
  this.pendingRevert = null;
  const num = Number(/\d+/.exec(i)[0]);
  const row = await this.cdp.evaluate(helpersCall(`revertTarget(${JSON.stringify(i)}, 'row')`));
  if (!row) throw new Error('这条消息已经不在了');
  await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: row.x, y: row.y });
  await new Promise(r => setTimeout(r, 150));
  let btn = null;
  for (let k = 0; k < 6 && !btn; k++) {
    btn = await this.cdp.evaluate(helpersCall(`revertTarget(${JSON.stringify(i)}, 'btn')`));
    if (!btn) await new Promise(r => setTimeout(r, 100));
  }
  if (!btn) throw new Error('没找到回退按钮（可能 Devin 版本不同）');
  await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: btn.x, y: btn.y });
  await this.tapCss(btn.x, btn.y);
  const gone = async () => { const s = await this.cdp.evaluate(helpersCall(`revertState(${JSON.stringify(i)})`)); return !s.rowHas || s.max < num; };
  let dlg = null, done = false;
  for (let k = 0; k < 40 && !dlg && !done; k++) {
    await new Promise(r => setTimeout(r, 200));
    dlg = await this.cdp.evaluate(helpersCall('revertDialog()'));
    if (!dlg) done = await gone();
  }
  if (done) return this.afterRevert(num);
  if (!dlg) throw new Error('没有出现回退确认框，也没看到对话被回退，请到电脑上看一下');
  this.pendingRevert = { i, num };
  this.emit({ t: 'revertConfirm', i, title: dlg.title || '回退到这条消息？', body: dlg.body || '', apply: dlg.apply, force: !!dlg.force });
},

async revertAnswer(ok, apply) {
  const pr = this.pendingRevert;
  if (!pr) return;
  this.pendingRevert = null;
  if (ok && typeof apply === 'boolean') {
    const d = await this.cdp.evaluate(helpersCall('revertDialog()'));
    if (d && d.apply !== null && d.apply !== apply) {
      const t = await this.cdp.evaluate(helpersCall('revertDialogButton("toggle")'));
      if (t) await this.tapCss(t.x, t.y);
    }
  }
  const pos = await this.cdp.evaluate(helpersCall(`revertDialogButton(${ok ? '"confirm"' : '"cancel"'})`));
  if (pos) await this.tapCss(pos.x, pos.y);
  else if (!ok) await this.key('Escape');
  else throw new Error('没找到回退确认按钮（可能 Devin 版本不同）');
  if (!ok) return void this.refreshSoon(500);
  for (let k = 0; k < 40; k++) {
    await new Promise(r => setTimeout(r, 250));
    const s = await this.cdp.evaluate(helpersCall(`revertState(${JSON.stringify(pr.i)})`));
    if (!s.rowHas || s.max < pr.num) return this.afterRevert(pr.num);
  }
  this.emit({ t: 'status', ok: false, msg: '已点了确认，但还没看到对话被回退，请到电脑上看一下' });
},


// The transcript was rewound: rows from the reverted message on no longer exist. Forget them here and tell
// the phone to drop them from its local copy too.
afterRevert(num) {
  const n = id => Number(/^acp(\d+)/.exec(id || '')?.[1] ?? -1);
  for (const m of [this.devinHist, this.thinking, this.keptThink, this.thinkingTried, this.tasksTried, this.thoughtFails, this.thinkLiveSeen, this.thinkFinal]) {
    for (const k of [...(m?.keys() || [])]) if (n(k) >= num) m.delete(k);
  }
  this.lastChat = '';
  this.emit({ t: 'trunc', from: num });
  this.emit({ t: 'status', ok: true, msg: '已回退到这条消息之前' });
  this.refreshSoon(300);
},

async devinProjectRow(id, windowId = this.windowId) {
  const catalog = nativeSessionCatalog('devin');
  const row = catalog?.rows.find(row => row.id === id);
  const recent = Date.now() - catalog?.observedAt < 15000;
  if (recent && (row?.archived || catalog.removed?.includes(id))) throw new Error('这个 Devin 会话已归档或移除');
  const window = windowId === this.windowId ? this.cdp?.nativeWindow
    : nativeWindowAt(this.projectAgentWindows?.get('devin')?.find(row => row.id === windowId)?.ws);
  const local = window?.cdp.ws?.readyState === 1 && window.devinCatalog?.get(id);
  if (local?.workspace && !local.archived && Date.now() - local.observedAt < 15000
      && (!row?.workspace || samePath(local.workspace, row.workspace))) return local;
  if (row?.workspace && recent) return row;
  const rows = await this.cdp.evaluate(helpersCall('sessionPickerRows(true)'));
  return rows.find(row => row.id === id);
},

async ensureDevinIde(threadId = '', project = '', observed) {
  const { surface, session, composer } = observed || await this.cdp.evaluate(`(() => {
    const h = ${PAGE_SRC}, session = h.devinSession();
    return { surface: session?.surface, session, composer: h.hasComposer() };
  })()`);
  if (surface === 'editor') {
    if (!composer) await this.openEditorChat();
    return false;
  }
  const id = threadId || (!project && session?.key) || '';
  const row = !project && id ? await this.devinProjectRow(id) : null;
  const cwd = project || row?.workspace || (id === session?.key ? session.cwd : '')
    || (!id && (await editorRoots(this.editorCdp, devinEditorApp))[0]?.root);
  if (!cwd) throw new Error('尚未确定 Devin 目标项目，请选择项目后进入 IDE');
  await this.setSurface('editor', { key: id, cwd });
  return true;
},

async devinProjectWindows(windows, background = false) {
  const result = await Promise.all(windows.map(window => {
    const read = () => withNativeWindowRead(window.ws, 'devin', window.id, async cdp => {
      if (await cdp.evaluate(helpersCall('devinSurface()')) !== 'editor') return null;
      return { ...window, project: (await (IS_WIN ? this.devinWindowRoots(cdp) : editorRoots(cdp, 'devin')))[0] };
    });
    const source = background && nativeWindowAt(window.ws);
    return source ? awaitCdpRead(source.deferBackgroundRead('devin-project-window', read, null)) : read();
  }));
  return result.filter(Boolean);
},

async setSurface(to, target) {
  if (this.app !== 'devin') throw new Error('不支持的操作');
  const want = to === 'editor' ? 'editor' : 'agent';
  const session = target || await this.cdp.evaluate(helpersCall('devinSession()'));
  if (session?.surface === want) return this.emit({ t: 'status', ok: true, msg: want === 'editor' ? '已在 Editor 界面' : '已在 Agent 界面' });
  const control = await this.cdp.evaluate(helpersCall(`surfaceTarget(${JSON.stringify(want)}, true)`));
  const deadline = Date.now() + 30000;
  do {
    for (const window of (await listWindows(null, 'devin')).filter(w => w.app === 'devin')
      .sort((a, b) => Number(b.id === this.windowId) - Number(a.id === this.windowId))) {
      const matches = await withNativeWindowRead(window.ws, 'devin', window.id, async cdp => {
        if (await cdp.evaluate(helpersCall('devinSurface()')) !== want) return false;
        if (want === 'editor' && session?.cwd) {
          const roots = IS_WIN ? await this.devinWindowRoots(cdp) : await editorRoots(cdp, 'devin');
          return this.projectMatches(roots, session.cwd);
        }
        return true;
      });
      if (!matches) continue;
      this.cdp.nativeWindow?.invalidate();
      const previousCdp = this.cdp, switching = this.switchingThread;
      this.switchingThread = true;
      try {
        const binding = await this.openBound(window, window.ws, null, { windowId: window.id, threadId: session?.key || '', deferred: true });
        if (await this.checkProjectTrust({ threadId: session?.key || '' }, binding?.trust)) return;
        if (session?.key) await this.adapter.openAgent.call(this, session.key);
        this.bindingReady = true;
        this.emit({ t: 'status', ok: true, msg: want === 'editor' ? '已切到 Editor 界面' : '已切到 Agent 界面' });
      } finally {
        if (switching) this.switchingThread = switching;
        else await this.resumeProjectSwitch(previousCdp);
      }
      return;
    }
    if (!control) break;
    await awaitCdpRead(new Promise(resolve => setTimeout(resolve, 120)));
  } while (Date.now() < deadline);
  if (control) throw new Error('Devin 尚未打开对应视图，请检查电脑端视图切换状态后重试');
  if (want === 'editor' && session?.cwd) return this.useProject(session.cwd, false, session.key);
  throw new Error('没有找到对应的 Devin 窗口');
},


// The IDE history is filtered by its native workspace/search state. Wait for the requested entry.
async openSessionPicker(id) {
  const pos = await this.waitFor('sessionSearchTarget()', 250);
  if (!pos) throw new Error('Devin 会话历史入口尚未就绪');
  if (!pos.open) await this.tapCss(pos.x, pos.y);
  for (let i = 0; i < 20; i++) {
    if (await this.cdp.evaluate(helpersCall(`sessionPickerTarget(${JSON.stringify(id)})`))) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  if (!pos.open) await this.key('Escape');
  const rows = await this.cdp.evaluate(helpersCall('sessionPickerRows(true)'));
  throw new Error(rows.some(row => row.id === id)
    ? 'Devin 当前项目的会话历史尚未就绪，请重试'
    : '原生目录中没有所选 Devin 会话，请刷新项目/会话列表');
},

async editorSessions() {
  const sess = await this.cdp.evaluate(helpersCall('devinSession()'));
  const tabs = sess?.tabs || [];
  const rows = await this.cdp.evaluate(helpersCall('sessionPickerRows(true)'));
  const open = tabs.filter(t => rows.some(r => r.id === t.id)).map(t => ({ ...rows.find(r => r.id === t.id), id: `tab:${t.id}`, title: t.title, group: '已打开的会话', current: t.active }));
  const rest = rows.filter(r => !tabs.some(t => t.id === r.id)).map(r => ({ ...r, picker: true, group: tabs.length ? '全部会话' : '', current: false }));
  return [...open, ...rest];
},


// Close a session tab (Editor surface). The session itself stays in Devin's session list.
async closeTab(title) {
  if (this.app !== 'devin') throw new Error('不支持的操作');
  const before = await this.cdp.evaluate(helpersCall('devinSession()'));
  const tabs = before?.tabs || [];
  if (!tabs.some(t => t.id === title)) throw new Error('这个会话标签已经关闭了');
  if (tabs.length <= 1) throw new Error('这是唯一打开的会话标签，不能关闭');
  const pos = await this.cdp.evaluate(helpersCall(`devinTabTarget(${JSON.stringify(title)})`));
  if (!pos) throw new Error('这个会话标签已经关闭了');
  await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y });
  let x = null;
  for (let i = 0; i < 8 && !x; i++) {
    await new Promise(r => setTimeout(r, 80));
    x = await this.cdp.evaluate(helpersCall(`devinTabCloseTarget(${JSON.stringify(title)})`));
  }
  if (!x) throw new Error('没找到这个标签的关闭按钮（可能 Devin 版本不同）');
  await this.cdp.evaluate(helpersCall(`clickDevinTabClose(${JSON.stringify(title)})`));
  let gone = false;
  for (let i = 0; i < 20 && !gone; i++) {
    await new Promise(r => setTimeout(r, 100));
    gone = !((await this.cdp.evaluate(helpersCall('devinSession()')))?.tabs || []).some(t => t.id === title);
  }
  this.resetDevinView();
  this.emit({ t: 'status', ok: gone, msg: gone ? '已关闭会话标签' : '没有关掉，Devin 可能在等你确认，请到电脑上看一下' });
  this.refreshSoon(300);
},


// Editor surface: the open sessions are tabs above the transcript; clicking one switches the transcript.
async switchTab(title) {
  const switching = this.switchingThread;
  let confirmed = false;
  this.switchingThread = true;
  try {
    const current = await this.cdp.evaluate(helpersCall('devinSession()'));
    if (current?.key !== title) {
      const clicked = await this.cdp.evaluate(helpersCall(`clickDevinTab(${JSON.stringify(String(title))})`));
      if (!clicked) throw new Error('这个会话标签已经关闭了');
    }
    confirmed = await this.confirmDevinThread(title, '已切换会话', 15, 100);
    if (!confirmed) throw new Error('这个会话还没有切过去，请稍后再试');
  } finally {
    this.switchingThread = switching;
    this.lastChatAt = 0;
    if (!switching && confirmed) await this.pollChat(true, true);
  }
},

async confirmDevinThread(id, statusMsg = '已切换 Agent', tries = 12, interval = 150, first, projectRoot = '') {
  const origin = ConversationRef.capture(this);
  const check = `(() => {
      const h = ${PAGE_SRC};
      return (${devinThreadReady})(${JSON.stringify(id)});
    })()`;
  const result = await pollUntil(async i => {
    const state = i === 0 && first ? first : await origin.cdp.evaluate(check);
    return state.thread === id && state.ready ? state : null;
  }, { timeout: tries * interval, delays: [25, 40, 60, 100, 150].map(delay => Math.min(delay, interval)) });
  if (!result) return false;
  origin.assertCurrent(this);
  cdpRead.getStore()?.throwIfAborted();
  const { thread, context } = result;
  if (projectRoot && !this.projectMatches(context?.roots || [], projectRoot))
    throw new Error('Devin 返回的会话项目与所选目录不一致');
  if (this.threadId !== thread) this.clearViewState();
  SessionBinding.commit(this, { threadId: thread, selectedThread: thread });
  if (context) await this.currentRoots(context.roots);
  this.publishThread(statusMsg);
  return true;
},


// Switching surface resets what was read from the old transcript, like opening another agent.
resetDevinView() {
  if (this.selectedThread !== undefined) this.selectedThread = '';
  this.lastChat = '';
  this.lastChatAt = 0;
},

async openEditorChat() {
  if (this.app !== 'devin' || await this.cdp.evaluate(helpersCall('devinSurface()')) !== 'editor') throw new Error('请先切换到 Devin Editor');
  if (!await this.cdp.evaluate(helpersCall('hasComposer()'))) {
    if (!await this.waitFor('devinSurface() === "editor" && !!document.querySelector(\'.codicon-devin-logo[role="button"]\')', 250)) throw new Error('Devin IDE 聊天面板入口尚未就绪');
    await this.editorCdp.evaluate(`(() => {
    const button = document.querySelector('.codicon-devin-logo[role="button"]');
    if (!button) throw new Error('Devin IDE 聊天面板入口尚未就绪');
    if (button.getAttribute('aria-pressed') === 'false') button.click();
    })()`);
  }
  if (!await this.waitFor('transcriptVisible()', 250)) throw new Error('聊天面板没有打开');
  this.resetDevinView();
  if (!this.switchingThread) await this.pollChat();
  this.emit({ t: 'status', ok: true, msg: '聊天面板已打开' });
},


// Devin "New": the Agent surface has the New session control. The Editor surface has none
// visible, so it switches to Agent first and stays there (the new session lives in Agent).
async devinNewChat() {
  const previous = await this.cdp.evaluate(helpersCall('activeThread()'));
  const session = await this.cdp.evaluate(helpersCall('devinSession()'));
  const surface = session?.surface;
  if (surface === 'agent' && session.cwd && session.key.startsWith('acp/devin-cli/')) {
    await this.setSurface('editor');
    return this.devinNewChat();
  }
  if (surface === 'editor') {
    if (!await this.cdp.evaluate(helpersCall('hasComposer()'))) await this.openEditorChat();
    const pos = await this.cdp.evaluate(helpersCall("control('newChat')"));
    if (!pos) throw new Error('没有找到 Devin 新建会话入口');
    await this.tapCss(pos.x, pos.y);
  } else {
    const opened = await this.cdp.evaluate(helpersCall("clickControl('newChat')"));
    if (!opened) throw new Error('没有找到 Devin 新建会话入口');
  }
  this.resetDevinView();
  this.lastChatAt = 0;
  // The old thread can keep an empty transcript on screen while the new session is
  // still being created; only a different active thread with a real native record,
  // a ready composer and the expected working directory counts as the new chat.
  const expectedRoot = this.pendingProject?.root || session?.cwd || '';
  const rootMatches = cwd => !expectedRoot || this.projectMatches([{ root: cwd }], expectedRoot);
  let created = null;
  for (let i = 0; i < 40 && !created; i++) {
    const state = await this.cdp.evaluate(`(() => {
      const h = ${PAGE_SRC};
      const thread = h.activeThread();
      const session = h.devinSession();
      return { thread, key: session?.key || '', surface: session?.surface || '', cwd: session?.cwd || '',
        composer: h.hasComposer(), record: !!thread && !!h.nativeSessionInfo('devin', thread) };
    })()`);
    const isNew = !!state?.thread && state.thread !== previous;
    if (isNew && state.cwd && expectedRoot && !rootMatches(state.cwd))
      throw new Error('Devin 新会话的工作目录与所选项目不一致，尚未发送消息；请检查电脑端的工作目录');
    if (isNew && state.record && state.composer && state.cwd && rootMatches(state.cwd)) created = state;
    else await new Promise(r => setTimeout(r, 150));
  }
  if (!created) throw new Error('新会话尚未就绪，请检查电脑上的会话');
  if (this.threadId !== created.thread) this.clearViewState();
  this.threadId = this.selectedThread = created.thread;
  // Inside a project switch finishProject owns the first screen, thread publish and
  // projectReady; pollChat would throw while switchingThread is still set.
  if (this.pendingProject) return created;
  this.publishThread();
  await this.pollChat(true, true);
  this.emit({ t: 'status', ok: true, msg: '已新建对话' });
},


// ---- Devin working directory (Agent surface, before the first message) ----
async openWorkdirChip(which) {
  const pos = await this.cdp.evaluate(helpersCall(`workdirTarget(${JSON.stringify(which)})`));
  if (!pos) throw new Error('现在没有可以更换的工作目录');
  await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y });
  await this.tapCss(pos.x, pos.y);
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 120));
    const rows = await this.cdp.evaluate(helpersCall(which === 'env' ? 'envRows()' : 'workdirRows()'));
    if (rows?.length) return rows;
  }
  return [];
},

async workdirInfoChecked() {
  const info = await this.cdp.evaluate(helpersCall('workdirInfo()'));
  if (!info) throw new Error('这里没有工作目录选项（要在 Agent 界面、新会话里）');
  if (!info.editable) throw new Error('这个会话已经开始了，工作目录只能在新会话发出第一条消息之前更换');
  return info;
},

async workdirList() {
  const info = await this.workdirInfoChecked();
  const rows = await this.openWorkdirChip('folder');
  await this.key('Escape');
  this.emit({ t: 'workdirs', info, rows: rows.filter(r => !r.browse).map(({ name, path }) => ({ name, path })) });
},

async workdirPick(name, dirPath, waitMs = 20000) {
  await this.workdirInfoChecked();
  const rows = await this.openWorkdirChip('folder');
  const hit = rows.find(r => r.name === name && r.path === dirPath) || rows.find(r => r.name === name);
  if (!hit) { await this.key('Escape'); throw new Error('这个文件夹已经不在列表里'); }
  await this.tapCss(hit.x, hit.y);
  // Devin switches the whole workspace: the chip reads "Switching workspace..." and the window reloads the
  // folder, which takes a few seconds (the page is gone for a moment, so evaluations may fail meanwhile).
  this.emit({ t: 'status', ok: true, msg: '正在切换工作区，Devin 会重新载入文件夹…' });
  let info = null;
  for (let i = 0; i < Math.ceil(waitMs / 250); i++) {
    await new Promise(r => setTimeout(r, 250));
    info = await this.cdp.evaluate(helpersCall('workdirInfo()')).catch(() => null);
    if (info?.name === name) break;
  }
  this.lastChat = '';
  this.emit({ t: 'status', ok: info?.name === name, msg: info?.name === name ? `工作目录：${name}` : '没有切换成功，请到电脑上看一下' });
  this.refreshSoon(300);
},

async envPick(label) {
  if (!['Local', 'Worktree', 'Cloud'].includes(label)) throw new Error('不支持的运行位置');
  await this.workdirInfoChecked();
  const rows = await this.openWorkdirChip('env');
  const hit = rows.find(r => r.label === label);
  if (!hit) { await this.key('Escape'); throw new Error('没找到这个选项'); }
  await this.tapCss(hit.x, hit.y);
  await new Promise(r => setTimeout(r, 500));
  this.emit({ t: 'status', ok: true, msg: `运行位置：${label}` });
  this.refreshSoon(300);
},


// ---- Devin "@" mentions: drive Devin's own typeahead so the result is a real chip ----
// Waits until the listbox stops changing (it loads asynchronously) and returns its rows.
async mentionSettle(seq, binding) {
  const cdp = binding?.cdp || this.cdp;
  let last = '', same = 0, rows = null;
  for (let i = 0; i < 18; i++) {
    await new Promise(r => setTimeout(r, 150));
    if (seq != null && this.mentionSeq !== seq) return [];
    binding?.assertCurrent(this);
    rows = await cdp.evaluate(helpersCall('mentionRows()'));
    const sig = JSON.stringify((rows || []).map(r => [r.label, r.sub, r.folder]));
    same = sig === last ? same + 1 : 0;
    last = sig;
    if (rows?.length && same >= 1 && i >= 2) break;
  }
  return rows || [];
},


// Remove what was typed for a query (Escape closes the menu, Backspace removes the text) and check that the
// prompt looks like it did before; if it does not and it was empty, clear it.
async mentionUndo(typed, before) {
  await this.key('Escape');
  await new Promise(r => setTimeout(r, 150));
  for (let i = 0; i < typed; i++) await this.key('Backspace');
  await new Promise(r => setTimeout(r, 250));
  const now = await this.cdp.evaluate(helpersCall('composerState()'));
  if (now !== before && !before) {
    await this.key(mod('A'));
    await this.key('Backspace');
  }
},

withMentionLock,

// Type "@q" and click the option with this label (and folder) so Devin turns it into a chip. False = not found.
async insertMention(m) {
  const binding = ConversationRef.capture(this), { cdp } = binding;
  return this.withMentionLock(null, async () => {
    binding.assertCurrent(this);
    await this.assertSelectedThread();
    const before = await cdp.evaluate(helpersCall('composerState()'));
    binding.assertCurrent(this);
    await cdp.send('Input.insertText', { text: '@' });
    await new Promise(r => setTimeout(r, 450));
    await this.assertSelectedThread();
    binding.assertCurrent(this);
    if (m.q) await cdp.send('Input.insertText', { text: m.q });
    const matching = (await this.mentionSettle(null, binding)).filter(r => r.label === m.label);
    const exact = matching.filter(r => r.sub === (m.sub || ''));
    const candidates = exact.length ? exact : matching;
    const [hit] = m.q?.startsWith('file:') ? await devinProjectFileRows(binding, candidates) : candidates;
    await this.assertSelectedThread();
    binding.assertCurrent(this);
    if (!hit) {
      await this.mentionUndo(1 + (m.q || '').length, before);
      if (candidates.length) throw new Error('Devin 文件不在当前会话项目内');
      return false;
    }
    await this.tapCss(hit.x, hit.y, 'left', cdp);
    await new Promise(r => setTimeout(r, 400));
    return true;
  });
},


// Devin's transcript carries no end-of-turn timestamp, so the relay stamps it: the page reports
// devinTurnStart (the last user message's time); while busy the turn is open-ended, and the first
// idle poll after a busy one records the end. A turn that finished before the relay ever saw it
// busy (e.g. across a relay restart) gets no generation — the phone would otherwise tick forever.
devinGeneration(chat) {
  const start = chat.devinTurnStart;
  delete chat.devinTurnStart;
  if (!Number.isFinite(start)) return;
  const key = `${chat.thread}|${start}`;
  if (!devinTurnEnds.has(key) && devinTurnEnds.size >= 200) devinTurnEnds.delete(devinTurnEnds.keys().next().value);
  if (chat.busy) {
    if (!devinTurnEnds.has(key)) devinTurnEnds.set(key, null);
    chat.generation = { start, end: null };
    return;
  }
  const seen = devinTurnEnds.get(key);
  if (seen === undefined) return;
  if (seen === null) devinTurnEnds.set(key, Date.now());
  chat.generation = { start, end: devinTurnEnds.get(key) };
},

// Text with @tokens: type the text, and at every token let Devin's typeahead insert the real chip.
async typeWithMentions(text, mentions) {
  return this.typeWithNativeMentions(text, mentions, mention => this.insertMention(mention));
}
};

export const nativeCapabilities = {
  backend: devinAcpUi,
  window: {
    composer: {
      interruptWhileBusy: true,
      readAttachmentCount: cdp => cdp.evaluate(helpersCall('attachmentRows().length')),
      typeDraft: adapter.typeDraft,
      submitPrompt: adapter.submitPrompt,
    },
    actions: {
      stop: stopWindowThread,
      async question(qi, oi, part, text) {
        if (part !== 'text') return answerComposerQuestion.call(this, qi, oi, part, text);
        await this.assertSelectedThread();
        await this.cdp.evaluate(helpersCall(`nativeSessionAction('devin', ${JSON.stringify(this.threadId || '')}, 'questionText', ${JSON.stringify({ text: String(text ?? '') })})`));
        this.refreshSoon(300);
      },
      codexRequest: adapter.answerRequest,
    },
    queue: {
      ...windowQueue,
      edit(m) { return this.devinTakeOut(m.id); },
      clear() { return this.devinClearQueue(); },
    },
  },
};
