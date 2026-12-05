import { timing } from '../../../task-timing.mjs';
import { openCodexSidebar as openCodexSidebarWindows } from '../../../platform/windows/codex.mjs';
import { agentDefinitions } from '../../../agents/definitions.mjs';
import { answerComposerQuestion, stopWindowThread, windowQueue } from '../../../apps/capabilities/window-actions.mjs';
import { withDesktopFiles } from '../../../apps/capabilities/desktop-editor.mjs';
import { withMentionLock } from '../../../apps/capabilities/mention-lock.mjs';
import { ConversationRef, SessionBinding } from '../../../session/binding.mjs';
import { bindConnectionDelivery } from '../../../session/connection-view.mjs';
import { parseAgentRef, parseSessionRef } from '../../../../lib/shared-rules.mjs';
import { Cdp, cdpRead, awaitCdpRead } from '../../../cdp.mjs';
import { windowRoots, editorRoots, workspaceLabel } from '../../../../lib/files.mjs';
import { agentMarks } from '../../../../lib/marks.mjs';
import { IS_WIN, mod, normPath, pathKey, localFilePath, samePath } from '../../../../lib/platform.mjs';
import { codexWindows, codexContext, codexLatencyWindow } from '../window/discovery.mjs';
import { CODEX_CDP_URL } from '../../../config.mjs';
import { PAGE_SRC, helpersCall } from '../../../page/build.mjs';
import { FOCUS_COMPOSER } from '../../../agent/primitives.mjs';
import { resetThinkingCaches } from '../../../agent/thinking-cache.mjs';
import { computerId, readState, saveState } from '../../../../lib/auth.mjs';
import { fusionProject, allFusionRuns } from '../../../fusion/state.mjs';
import { readLibrary, removeLibrarySession, publishSessionChange, rememberSessionMessage, rememberSessionStatuses, sessionId } from '../../../../lib/session-library.mjs';
import { NativeCdp, nativeWindow, nativeWindowAt, nativeSessionCatalog, nativeTargets } from '../../../native-windows.mjs';
import { bindOperation, currentOperation } from '../../../operations.mjs';
import { markSendSubmitted } from '../../../ws/send-lifecycle.mjs';
import { currentTaskDiagnostic, diagnosticEvent } from '../../../agent/task-diagnostics.mjs';
import { codexBackend, CODEX_BACKEND, isCompletedFileChange, codexChildThreadIds } from '../app-server/state.mjs';
import { assertCodexTaskApprovalOwner } from '../../../session/task-ownership.mjs';
import { safeHomePath, createProjectFolder, projectList } from '../../../agent/project-paths.mjs';
import { rememberSelection } from '../../../../lib/auth.mjs';
import { uploads, pendingUploads, uploadAttachments, removeUpload, updateUpload, consumePendingUploads } from '../../../../lib/uploads.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { resolveLocal, writeTextFile } from '../../../../lib/files.mjs';
import { SourceRef, projectWritablePath } from '../../../session/source-ref.mjs';
import { watchChatUpdates } from '../../../agent/updates.mjs';
import { orderedProjectWindows } from '../../../project-windows.mjs';
import { randomUUID } from 'node:crypto';
import {
  backendCodexUsage, chatGptAccountIdentified, codexAccountMetadata, desktopCodexSource,
  publishCodexAccount, readCodexUsage, sameChatGptAccount,
} from './account-usage.mjs';
import { answerCodexNative, cancelCodexNative, submitCodexNative, updateCodexNativeSettings } from '../operations.mjs';
import { defaultCodexModelEffort, readCodexModelMenu, pickCodexModelMenu } from './model-settings.mjs';
import {
  closeBackendSettings, withBackendSettings, withCodexSettings, showCodexSettings,
  saveCodexInstructions, closeCodexSettings,
} from './settings-owner.mjs';

const conversationProjects = readState().conversationProjects || {};

const goalCommand = { key: 'goal', label: 'Goal', sub: '设置或查看当前会话的目标', section: 'commands' };
const permissionModes = ['Ask for approval', 'Approve for me', 'Full access'];
const permissionItems = current => permissionModes.map(label => ({ label, checked: current === label }));

const goalVersion = goal => goal ? JSON.stringify([goal.updatedAt, goal.status, goal.objective]) : '';

async function codexGoalRequest(session, id, action, message) {
  const owner = session.nativeTransport === CODEX_BACKEND ? await adapter.backendOwner(id, action !== 'read', session.codexAccountWindowId) : null;
  const attached = session.nativeTransport === CODEX_BACKEND ? null : session.cdp;
  const cdp = attached || (owner && new Cdp(owner.chatWs));
  const context = owner && { app: 'codex', threadId: id, cwd: owner.cwd, host: '' };
  const request = (method, params = {}) => {
    const packet = { method: `thread/goal/${method}`, params: { ...params, threadId: id } };
    return cdp ? cdp.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(id)}, 'goal', ${JSON.stringify(packet)})`, context))
      : codexBackend.client.request(packet.method, packet.params);
  };
  const change = async thread => {
    if (message.sel !== session.selectionKey()) throw new Error('会话已切换，请重新打开 Goal');
    const { goal } = await request('get');
    if (action === 'read') return goal;
    if (message.expected !== goalVersion(goal)) throw new Error('目标已在 Codex 更新，请刷新后再操作');
    if (action === 'clear') {
      await request('clear', { origin: 'user' });
      return (await request('get')).goal;
    }
    const update = action === 'set' ? { objective: message.objective.trim(), ...(!goal ? { status: 'active' } : {}) }
      : { status: action === 'pause' ? 'paused' : 'active' };
    if (update.status === 'active' && thread?.settings.collaborationMode?.mode === 'plan') {
      const collaborationMode = { ...thread.settings.collaborationMode, mode: 'default' };
      await codexBackend.updateThreadSettings(id, { collaborationMode });
      thread.settings.collaborationMode = collaborationMode;
      codexBackend.remember(thread);
    }
    return (await request('set', { ...update, origin: 'user' })).goal;
  };
  try {
    if (owner) await cdp.connect();
    if (cdp) return await change();
    await codexBackend.client.connect();
    const update = async thread => {
      const goal = await change(thread);
      codexBackend.goals.set(id, goal || null);
      codexBackend.changed(id);
      return goal;
    };
    if (action === 'read') {
      const native = await codexBackend.readNativeMetadata(id);
      if (!samePath(native.cwd, session.codexDirectory)) throw new Error('Codex 原生会话项目已变化');
      return await update();
    }
    return await codexBackend.withWriter(id, update, { deferGoalContinuation: true, resumeProject: session.codexDirectory });
  } finally { if (owner) cdp.close(); }
}

function backendAgentRows(s, windowStates = []) {
  const busyWindows = new Set(windowStates.filter(state => state?.busy).map(state => state.thread));
  return [...codexBackend.records.values()].filter(row => {
    const saved = readLibrary().codex?.[row.id];
    return !saved?.archived && !saved?.deleted;
  }).map(row => ({ id: `thread:${CODEX_BACKEND}:${row.id}`,
    title: row.title, workspace: row.cwd, window: path.basename(row.cwd), group: '', lastUsed: row.updatedAt * 1000,
    current: row.id === s.threadId && !s.sessionProject?.host,
    running: (!codexBackend.hasWriter(row.id) && busyWindows.has(row.id))
      || (!codexBackend.threads.get(row.id)?.disconnected && (codexBackend.threads.get(row.id)?.turns.some(turn => turn.status === 'inProgress') || false)) }));
}

async function backendSkills(s) {
  const { data } = await codexBackend.client.request('skills/list', { cwds: [s.codexDirectory] });
  return data.flatMap(entry => entry.skills.filter(skill => skill.enabled).map(skill => ({ label: skill.name,
    sub: skill.shortDescription || skill.description, key: skill.path, path: skill.path, section: 'Skills' })));
}

function backendAttached(s, initial = false) {
  const phoneControl = codexBackend.phoneControl(s.threadId);
  s.emit({ t: 'attached', id: 'codex', app: 'codex', title: 'Codex', appName: 'Codex',
    windowId: CODEX_BACKEND, threadId: s.threadId, project: path.basename(s.codexDirectory),
    sel: s.selectionKey(), ready: true, initial,
    codexAccount: s.codexAccount, capabilities: { ...capabilities, extraActions: false },
    ...(phoneControl ? { phoneControl: { id: phoneControl.id, title: phoneControl.title } } : {}) });
}

function backendQuestionState(id) {
  const requests = new Map();
  const sources = new Map();
  let waiting = '', waitingText = '';
  for (const win of nativeTargets().filter(win => win.app === 'codex')) {
    const source = nativeWindowAt(win.ws);
    const local = state => !state?.host || state.host === 'local';
    const snapshots = [...source.conversations.values()].filter(view => view.snapshot?.chat?.thread === id && local(view.snapshot.state));
    const status = source.overviewStates(id).find(row => local(row));
    if (source.snapshot?.chat?.thread === id && status) snapshots.push({ at: source.updatedAt, snapshot: source.snapshot });
    const current = snapshots.sort((a, b) => b.at - a.at)[0];
    for (const row of current?.snapshot.chat?.questions?.requests || []) {
      if ((sources.get(row.id)?.at ?? -1) > current.at) continue;
      requests.set(row.id, row);
      sources.set(row.id, { source, at: current.at });
    }
    if (status?.waiting) {
      if (waiting !== 'q:') waiting = status.waitingKind === 'question' || status.waiting.startsWith('q:') ? 'q:' : 'approval';
      waitingText = status.waitingText || '';
    }
  }
  const question = waiting === 'q:' || [...requests.keys()].some(id => id.startsWith('async:'));
  return { requests: [...requests.values()], sources, waiting: question ? 'q:' : requests.size ? 'approval' : waiting,
    waitingText: [...requests.values()].map(row => row.text).join('\n') || waitingText };
}

function backendPublish(s, sent) {
  if (!codexBackend.owns(s.threadId) || !codexBackend.threads.has(s.threadId)) return false;
  const chat = codexBackend.chat(s.threadId, s.codexHistoryLimit || 60, undefined, s.expandedTools || new Set());
  const requests = new Map(chat.questions.requests.map(row => [row.id, row]));
  const native = backendQuestionState(s.threadId);
  s.codexPublishedQuestions = new Map();
  for (const row of native.requests) if (!requests.has(row.id)) {
    requests.set(row.id, row);
    s.codexPublishedQuestions.set(row.id, { threadId: s.threadId, source: native.sources.get(row.id).source });
  }
  chat.questions.requests = [...requests.values()];
  chat.waiting = chat.waiting === 'q:' || native.waiting === 'q:' ? 'q:' : requests.size ? 'approval' : native.waiting;
  chat.waitingText = chat.questions.requests[0]?.text || native.waitingText;
  rememberSessionStatuses([{ app: 'codex', threadId: s.threadId, busy: chat.busy, waiting: chat.waiting, run: chat.run }]);
  s.emit({ t: 'chat', sel: s.selectionKey(), chat }, sent);
  backendPublishDraft(s);
  return true;
}

function backendPublishDraft(s) {
  if (!codexBackend.owns(s.threadId)) return;
  const text = codexBackend.draft(s.threadId);
  if (!s.draftWriting && !s.sending && text !== s.lastDraft) {
    s.lastDraft = text;
    s.emit({ t: 'draft', sel: s.selectionKey(), text, draftEpoch: s.draftEpoch || '', revision: s.draftRevision });
  }
}

function backendDraftSource(id) {
  return nativeTargets().filter(win => win.app === 'codex').map(win => nativeWindowAt(win.ws))
    .find(source => source.snapshot?.chat?.thread === id && source.snapshot.chat.readonly === false);
}

function recordBackendNativeDraft(source, id, text) {
  let drafts = codexBackend.nativeDrafts.get(id);
  if (!drafts) codexBackend.nativeDrafts.set(id, drafts = new WeakMap());
  drafts.set(source, text);
}

function backendCommands() {
  return [
    ['compact', 'Compact', '压缩当前会话上下文'], ['plan', 'Plan', '切换计划模式'],
    ['model', 'Model', '选择模型'], ['permissions', 'Permissions', '选择权限模式'], ['skills', 'Skills', '查看技能'],
  ].map(([key, label, sub]) => ({ key, label, sub, section: 'commands' })).concat(goalCommand);
}

async function syncCodexCatalog(id = '') {
  await Promise.all(nativeTargets().filter(win => win.app === 'codex').map(async win => {
    const cdp = new Cdp(win.ws);
    try {
      await cdp.connect();
      await cdp.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(id)}, 'refreshCatalog')`));
    } finally { cdp.close(); }
  }));
}

codexBackend.on('catalogChanged', id => {
  if (codexBackend.phoneControl(id)) return;
  syncCodexCatalog(codexBackend.owns(id) ? id : '').catch(error => console.error('Codex 桌面会话列表同步失败:', error.message));
});

// Choose the cheap positive-owner probe only when the selected desktop
// carrier is plausible. A directory root is a scheduling hint, not owner
// evidence: all required native probes and the same final ranking still run.
function preferOwnerHint(requestedWindow, expectedRoot, preferredRoots) {
  if (requestedWindow !== CODEX_BACKEND) return true;
  return !!expectedRoot && !!preferredRoots?.some(root => !root.host && samePath(localFilePath(root.root), localFilePath(expectedRoot)));
}

async function bindBackend(s, req) {
  const origin = ConversationRef.capture(s);
  const preferred = req.windowId && req.windowId !== CODEX_BACKEND ? req.windowId : s.codexAccountWindowId;
  let directory = req.project?.root ? safeHomePath(req.project.root).real
    : req.threadId ? null : safeHomePath(s.codexDirectory || os.homedir()).real;
  if (!req.threadId && !req.newSession) await codexBackend.refreshDirectory().catch(() => {});
  const id = req.threadId || (!req.newSession && [...codexBackend.records.values()].filter(row => {
    const saved = readLibrary().codex?.[row.id];
    return !saved?.archived && !saved?.deleted && !row.phoneControl && samePath(path.resolve(localFilePath(row.cwd)), directory);
  })
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))[0]?.id);
  if (id && !s.codexExactBackend && !codexBackend.hasWriter(id)) {
    const candidate = nativeTargets().find(win => win.app === 'codex' && win.pageId === preferred);
    const preferredRoots = candidate && nativeWindowAt(candidate.ws)?.roots;
    const hintPreferred = preferOwnerHint(req.windowId, directory || codexBackend.records.get(id)?.cwd, preferredRoots);
    const owner = await adapter.backendOwner(id, true, preferred, { cached: true, hintPreferred });
    if (owner) {
      if (directory && !samePath(path.resolve(localFilePath(owner.cwd)), directory)) throw new Error('Codex 会话不属于所选项目');
      origin.assertCurrent(s);
      cdpRead.getStore()?.throwIfAborted();
      await s.attach({ id: 'codex', windowId: owner.pageId, threadId: id, nativeOwner: owner, initial: req.initial });
      diagnosticEvent('selection', { reason: 'native_window_writer', thread_id: id, window_id: owner.pageId });
      if (req.project) s.projectReady({ root: owner.cwd, newSession: false, threadId: id });
      return;
    }
  }
  if (id && codexBackend.hasWriter(id) && !codexBackend.owns(id)) await awaitCdpRead(codexBackend.discoverThread(id));
  const thread = await awaitCdpRead(id ? codexBackend.read(id) : codexBackend.create(directory));
  if (id && !codexBackend.owns(id)) await awaitCdpRead(codexBackend.discoverThread(id)).catch(() => null);
  const account = codexBackend.cachedAccount();
  directory = safeHomePath(directory || thread.cwd).real;
  if (!samePath(path.resolve(localFilePath(thread.cwd)), directory)) throw new Error('Codex 会话不属于所选项目');
  origin.assertCurrent(s);
  s.replaceBinding({ app: 'codex', targetId: 'codex', nativeTransport: CODEX_BACKEND, codexPageId: '', windowId: CODEX_BACKEND,
    codexDirectory: localFilePath(thread.cwd), threadId: thread.id, selectedThread: thread.id,
    bindingReady: true, selectionHome: false });
  diagnosticEvent('selection', { reason: codexBackend.hasWriter(thread.id) ? 'app_server_writer' : 'app_server_directory',
    thread_id: thread.id, window_id: CODEX_BACKEND });
  s.codexHistoryLimit = 60;
  s.codexAccountWindowId = preferred;
  s.codexAccount = codexAccountMetadata(account);
  rememberSelection(s.deviceId, { id: 'codex', app: 'codex', windowId: CODEX_BACKEND, threadId: thread.id, project: { root: thread.cwd, host: '' } });
  backendAttached(s, req.initial === true);
  await s.setMode(s.mode, true);
  if (req.project) s.projectReady({ root: directory, newSession: !id, threadId: id });
  const binding = ConversationRef.capture(s);
  setImmediate(bindConnectionDelivery(() => cdpRead.run(null, async () => {
    if (!binding.isCurrent(s) || !s.connectionView.matchesDelivery()) return;
    const updated = await codexBackend.account().catch(() => null);
    if (updated && binding.isCurrent(s) && s.connectionView.matchesDelivery()) publishCodexAccount(s, codexAccountMetadata(updated));
    if (binding.isCurrent(s)) s.prefetchMenus().catch(() => {});
  })));
}

const backendRoutes = {
  settings(m) { return withBackendSettings(this, context => context.showCodexSettings('', m.requestId)); },
  codexSetting(m) { return withBackendSettings(this, context => context.showCodexSettings(String(m.id || ''), m.requestId, typeof m.value === 'string' ? m.value : undefined)); },
  codexInstructions(m) { return withBackendSettings(this, context => context.saveCodexInstructions(String(m.text || ''), m.requestId)); },
  closeCodexSettings() { return closeBackendSettings(this); },
  async click(m) {
    let clicked = false;
    try {
      if (m.sel !== this.selectionKey()) throw new Error('会话已切换，请使用当前会话的按钮');
      if (!['fork', 'capacity-retry'].includes(m.actionId) || !codexBackend.chat(this.threadId, this.codexHistoryLimit || 60).items.some(item => item.btnItem === m.item && item.actions?.[m.n] === m.actionId))
        throw new Error('请求已更新，请查看最新选项');
      if (m.actionId === 'capacity-retry') {
        codexBackend.assertPhoneToolAccess(this.threadId, this.deviceId);
        await codexBackend.retry(this.threadId, m.item);
      } else {
        const thread = await awaitCdpRead(codexBackend.fork(this.threadId, m.item, defaultCodexModelEffort));
        await bindBackend(this, { threadId: thread.id });
      }
      clicked = true;
    } finally { this.emit({ t: 'clickDone', item: m.item, actionId: m.actionId, sel: m.sel, clicked, requestId: m.requestId }); }
  },
  codexRetry(m) {
    if (m.sel !== this.selectionKey()) return;
    if (m.enabled === true) codexBackend.assertPhoneToolAccess(this.threadId, this.deviceId);
    this.codexRetrySettings = { ...m };
    codexBackend.setRetry(this, this.threadId, { enabled: m.enabled === true && this.visible && this.mode === 'chat',
      count: Math.max(1, Math.min(5, Math.round(Number(m.count) || 1))),
      notify: result => this.emit({ t: 'codexRetryState', sel: m.sel, ...result }) });
  },
  async agents(m) {
    const list = backendAgentRows(this), windows = nativeTargets().filter(row => row.app === 'codex');
    for (const row of nativeSessionCatalog('codex')?.rows || []) {
      if (row.archived || codexBackend.owns(row.id) || codexBackend.phoneControl(row.id)) continue;
      const win = windows.find(win => nativeWindowAt(win.ws)?.roots?.some(root => samePath(root.root, row.workspace, !row.host) && (root.host || '') === (row.host || ''))) || windows[0];
      if (win) list.push({ ...row, id: `thread:${win.pageId || win.id}:${row.id}`, window: path.basename(row.workspace || '') || win.title, group: '', current: false });
    }
    list.unshift({ id: `new:${CODEX_BACKEND}:${encodeURIComponent(this.codexDirectory)}`, title: '＋ 新建会话', window: path.basename(this.codexDirectory), workspace: this.codexDirectory, group: '', ui: true });
    this.emit({ t: 'agents', app: 'codex', sel: this.selectionKey(), silent: m.silent === true, list });
  },
  async openAgent(m) {
    const { kind, windowId, id } = parseAgentRef(m.id);
    if (kind === 'new') return bindBackend(this, { project: { root: id }, newSession: true });
    if (windowId !== CODEX_BACKEND) return this.attach({ id: 'codex', windowId, threadId: id });
    return bindBackend(this, { threadId: id });
  },
  newProjectChat() { return bindBackend(this, { project: { root: this.codexDirectory }, newSession: true }); },
  openProject(m) { return bindBackend(this, { project: { root: m.path }, newSession: m.newSession }); },
  newProject(m) { return bindBackend(this, { project: { root: createProjectFolder(m.parent, m.name) }, newSession: true }); },
  projects(m) {
    const data = projectList(m.path || '');
    if (!m.path) data.recent = [...new Set([...codexBackend.records.values()].map(row => row.cwd))]
      .map(root => ({ name: path.basename(root), path: root }));
    this.emit({ t: 'projects', ...data });
  },
  send(m) { return this.sendMessage(String(m.text || ''), m.submit !== false, m.when, m.mentions || [],
    { requestId: m.requestId, draft: m.draft, text: m.text, draftEpoch: m.draftEpoch, expectedCodexTurnId: m.expectedCodexTurnId }); },
  async draft(m) {
    if ((m.draftEpoch || '') !== (this.draftEpoch || '')) return;
    const read = m.text === undefined, key = this.selectionKey();
    this.draftRevision = m.revision;
    this.draftGeneration++;
    this.draftWriting = true;
    let text;
    try {
      const id = this.threadId, source = backendDraftSource(id);
      if (read) {
        this.draftWriting = false;
        if (source) await this.adapter.syncBackendDraft.call(this);
        text = codexBackend.draft(id);
      } else {
        text = source ? await source.composerCall(`nativeSessionInfo('codex', ${JSON.stringify(id)}, 'draft', ${JSON.stringify({ text: String(m.text), format: 'plain' })})`, { app: 'codex', threadId: id }) : String(m.text);
        codexBackend.draft(id, text);
        if (source) recordBackendNativeDraft(source, id, text);
      }
      this.lastDraft = text;
    } finally { this.draftWriting = false; }
    this.emit({ t: 'draftAck', sel: key, ok: true, text, read, draftEpoch: m.draftEpoch || '', revision: m.revision });
  },
  async stop(m) {
    const expected = m.expectedCodexTurnId ?? m.codexTurnId;
    if ((m.sel || expected !== undefined) && m.sel !== this.selectionKey()) throw new Error('会话已切换，操作未执行');
    return cancelCodexNative({ backend: codexBackend, id: this.threadId,
      turnId: m.codexTurnId === undefined ? expected : m.codexTurnId, continueQueue: m.codexTurnId !== undefined });
  },
  async refresh() {
    const binding = ConversationRef.capture(this);
    await codexBackend.refresh(binding.threadId);
    if (binding.isCurrent(this)) backendPublish(this);
  },
  async toolDetails(m) {
    const binding = ConversationRef.capture(this);
    if (m.sel !== binding.key) return;
    if (this.nativeTransport === CODEX_BACKEND && m.open && codexBackend.owns(this.threadId)) {
      const id = this.threadId, thread = codexBackend.threads.get(id) || await codexBackend.read(id);
      if (!binding.isCurrent(this) || !codexBackend.owns(id)) return;
      const item = thread.turns.flatMap(turn => turn.items).find(item => item.id === m.i);
      if (codexChildThreadIds(item).length) {
        if (!samePath(localFilePath(thread.cwd), this.codexDirectory)) throw new Error('Codex 会话项目已变化，请重新打开会话');
        await codexBackend.readChildren(thread, item);
        if (!binding.isCurrent(this)) return;
      }
    }
    this.expandedTools ||= new Set();
    if (m.open) this.expandedTools.add(m.i); else this.expandedTools.delete(m.i);
    if (this.nativeTransport === CODEX_BACKEND) return backendPublish(this);
    return this.pollChat(true);
  },
  scrollChat(m) {
    if (!m.history) return;
    this.codexHistoryLimit += 160;
    const chat = codexBackend.chat(this.threadId, this.codexHistoryLimit, undefined, this.expandedTools || new Set());
    this.emit({ t: 'historyPage', sel: this.selectionKey(), thread: this.threadId, requestId: m.requestId, items: chat.items, earlier: chat.earlier });
    this.emit({ t: 'historyDone', sel: this.selectionKey(), requestId: m.requestId, earlier: chat.earlier });
  },
  async openMenu(m) {
    if (['model', 'effort', 'fast'].includes(m.kind)) return readCodexModelMenu.call(this, m.kind, m.requestId);
    const sel = this.selectionKey();
    const items = m.kind === 'permission' && !codexBackend.phoneControl(this.threadId) ? permissionItems(codexBackend.chat(this.threadId).permission) : [];
    this.emit({ t: 'menu', kind: m.kind, requestId: m.requestId, sel, items });
  },
  async pickMenu(m) {
    const binding = ConversationRef.capture(this);
    const id = this.threadId, directory = this.codexDirectory;
    if (['model', 'effort', 'fast'].includes(m.kind)) return pickCodexModelMenu.call(this, m.kind, m.label, m.name);
    let update;
    if (m.kind === 'codex-chat') {
      if (m.label === 'Archive') return backendRoutes.codexArchive.call(this, { id: `thread:backend:${id}` });
      return backendRoutes.codexRename.call(this, { id: `thread:backend:${id}`, name: m.name });
    }
    if (m.kind === 'permission' && codexBackend.phoneControl(id)) throw new Error('手机控制会话使用固定的本机权限');
    if (m.kind === 'permission' && (m.sel && m.sel !== this.selectionKey() || !permissionModes.includes(m.label)))
      throw new Error('会话已切换或权限模式无效');
    if (m.kind === 'permission') update = { approvalPolicy: m.label === 'Full access' ? 'never' : 'on-request', approvalsReviewer: m.label === 'Approve for me' ? (IS_WIN ? 'guardian_subagent' : 'auto_review') : 'user', sandboxPolicy: { type: m.label === 'Full access' ? 'dangerFullAccess' : 'workspaceWrite', ...(m.label === 'Full access' ? {} : { writableRoots: [directory], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }) } };
    else throw new Error('当前后台没有此设置');
    await codexBackend.withWriter(id, async thread => {
      binding.assertCurrent(this);
      assertCodexTaskApprovalOwner(id);
      await codexBackend.updateThreadSettings(id, { ...update });
      const turn = thread.turns.findLast(turn => turn.status === 'inProgress');
      const result = turn && await codexBackend.client.request('turn/settings/update', {
        threadId: id, turnId: turn.id, approvalsReviewer: update.approvalsReviewer,
      });
      const settingsMatch = () => thread.settings.approvalPolicy === update.approvalPolicy
        && thread.settings.approvalsReviewer === update.approvalsReviewer
        && thread.settings.sandboxPolicy?.type === update.sandboxPolicy.type;
      if (!settingsMatch()) await new Promise((resolve, reject) => {
        const complete = error => {
          clearTimeout(timer);
          codexBackend.client.off('notification', observe);
          codexBackend.client.off('disconnected', complete);
          if (error) reject(error);
          else resolve();
        };
        const observe = ({ method, params }) => {
          if (method === 'thread/settings/updated' && params.threadId === id && settingsMatch()) complete();
        };
        const timer = setTimeout(() => complete(new Error('Codex 尚未返回当前会话的权限读回')), 1500);
        codexBackend.client.on('notification', observe);
        codexBackend.client.once('disconnected', complete);
      });
      codexBackend.remember(thread);
      codexBackend.changed(id);
      if (!turn || result?.status === 'applied') return;
      const ended = row => ['completed', 'interrupted', 'failed'].includes(row?.status);
      if (result?.status === 'targetUnavailable') {
        if (ended(thread.turns.find(row => row.id === turn.id))) return;
        const current = await codexBackend.readNativeThread(id);
        if (current.id === id && ended(current.turns.find(row => row.id === turn.id))) return;
      }
      throw new Error('下轮权限已保存，当前轮次的审批方式未获确认');
    });
  },
  async codexRequest(m) {
    if (codexBackend.requestRows(this.threadId).some(row => row.id === m.id)) {
      if (m.field == null) {
        codexBackend.assertPhoneToolAccess(this.threadId, this.deviceId);
        await answerCodexNative({ backend: codexBackend, args: [this.threadId, m.id, m.n, m.fields] });
      }
      return;
    }
    const published = this.codexPublishedQuestions?.get(m.id);
    if (!published || published.threadId !== this.threadId) throw new Error('这条请求已处理或不属于当前会话');
    const { source, threadId } = published;
    const context = { app: 'codex', threadId, host: '', cwd: this.codexDirectory };
    const call = code => source.composerCall(code, context);
    const result = m.field != null ? await call(`codexRequestField(${JSON.stringify(m.id)}, ${Number(m.field)}, ${JSON.stringify(m.value || '')})`)
      : await answerCodexNative({ call, args: [m.id, Number(m.n), m.fields || [], m.advance === true] });
    if (!result) throw new Error('原生问题操作未完成');
    await source.readConversation(context, true);
    backendPublish(this);
    return result;
  },
  async queue(m) {
    if (!['read', 'edit', 'send', 'remove'].includes(m.action)) throw new Error('不支持的排队操作');
    const id = this.threadId;
    if (m.action === 'read') {
      await codexBackend.readQueue(id);
      const row = codexBackend.queues.get(id)?.find(row => row.id === m.id);
      if (!row) throw new Error('排队消息已不存在');
      return row.input.filter(part => part.type === 'text').map(part => part.text).join('\n');
    }
    return codexBackend.withWriter(id, async () => {
      if (m.action === 'edit' || m.action === 'send') codexBackend.assertPhoneToolAccess(id, this.deviceId);
      const row = codexBackend.queues.get(id)?.find(row => row.id === m.id);
      if (!row) throw new Error('排队消息已不存在');
      if (m.action === 'edit') await codexBackend.client.request('thread/queue/update', { threadId: id, queuedSubmissionId: m.id,
        input: [{ type: 'text', text: m.text }, ...row.input.filter(part => part.type !== 'text')] });
      else if (m.action === 'send') await codexBackend.startQueued(id, m.id);
      else await codexBackend.client.request('thread/queue/delete', { threadId: id, queuedSubmissionId: m.id });
      codexBackend.refreshQueue(id);
      return { queued: m.action !== 'send' };
    });
  },
  attachments() {
    const sel = this.selectionKey();
    this.emit({ t: 'attachments', sel, list: uploadAttachments(sel, this.deviceId) });
  },
  image(m) {
    const file = uploads.get(m.uploadId);
    if (!file?.image || file.deviceId !== this.deviceId || file.sel !== this.selectionKey()) throw new Error('找不到当前会话的上传图片');
    if (this.imageTransfers?.get(m.clientImageId)?.cancelled) return;
    if (m.replace) {
      const replaced = uploads.get(m.replace);
      if (!replaced || replaced.deviceId !== this.deviceId || replaced.sel !== file.sel) throw new Error('原图片已不在当前输入框中');
      removeUpload(m.replace);
    }
    updateUpload(file, { pending: true });
    backendRoutes.attachments.call(this);
    return m.uploadId;
  },
  removeAttachment(m) {
    const file = uploads.get(m.id);
    if (!file || file.deviceId !== this.deviceId || file.sel !== this.selectionKey()) throw new Error('附件不属于当前会话');
    removeUpload(m.id); return backendRoutes.attachments.call(this);
  },
  async editImage(m) {
    const file = uploads.get(m.id);
    const binding = ConversationRef.capture(this);
    if (!file || file.deviceId !== this.deviceId || file.sel !== binding.key) throw new Error('图片不属于当前会话');
    const data = `data:${file.type};base64,${(await fs.readFile(file.path)).toString('base64')}`;
    if (binding.isCurrent(this)) this.emit({ t: 'imageEdit', id: m.id, sel: binding.key, data, name: file.name, type: file.type });
  },
  file(m) { return this.openFile(m.path, m.diff || '', m.changes === true, m.requestId); },
  async saveFile(m) {
    const binding = ConversationRef.capture(this);
    const source = new SourceRef('chat-file', { binding, root: binding.codexDirectory });
    if (m.host) throw new Error('只支持修改本地文件');
    const file = await resolveLocal({ root: source.root, host: '' }, m.path);
    const target = await projectWritablePath(source, file.path);
    const size = await writeTextFile(target, String(m.text));
    this.emit({ t: 'saved', requestId: m.requestId, path: m.path, host: '', ok: true, size });
  },
  changes(m) {
    const thread = codexBackend.threads.get(this.threadId);
    let turns = thread.turns;
    let isFileChange = item => item.type === 'fileChange';
    if (m.turnId) {
      if (m.sel !== this.selectionKey()) throw new Error('会话已切换，请使用当前会话的按钮');
      turns = turns.filter(turn => turn.id === m.turnId && turn.status === 'completed');
      isFileChange = isCompletedFileChange;
    }
    const files = turns.flatMap(turn => turn.items.filter(isFileChange)
      .flatMap(item => item.changes.map(row => ({ name: row.path, diff: row.diff }))));
    const rows = m.turnId ? Array.from(Map.groupBy(files, row => row.name),
      ([name, changes]) => ({ name, diff: changes.map(row => row.diff).filter(Boolean).join('\n') })) : files;
    this.emit({ t: 'changes', historical: true, actions: [], files: rows });
  },
  async usage(m) {
    const sel = this.selectionKey(), generation = this.sel, thread = this.threadId;
    if (m.sel && m.sel !== sel) return;
    const previous = this.codexUsageRequest;
    if (previous?.generation === generation && previous.sel === sel) {
      if (!m.automatic) {
        previous.automatic = false;
        previous.promoteDesktop?.();
      }
      return previous.promise;
    }
    const request = this.codexUsageRequest = { sel, generation, automatic: m.automatic === true };
    const current = () => this.sel === generation && this.selectionKey() === sel && this.codexUsageRequest === request;
    const publish = metadata => { if (current()) publishCodexAccount(this, metadata); };
    const transcript = codexBackend.threads.get(thread);
    const context = transcript ? codexBackend.chat(thread, undefined, transcript).context : null;
    request.promise = (async () => {
      let data, observed;
      const sameConnection = () => observed && codexBackend.client.ready && codexBackend.client.generation === observed.generation
        && codexBackend.accountRevision === observed.revision;
      try {
        data = await backendCodexUsage(publish, null, value => {
          observed = { value, generation: codexBackend.client.generation, revision: codexBackend.accountRevision };
        });
        if (data.missing && chatGptAccountIdentified(observed?.value)) throw new Error(data.detail);
      } catch (error) {
        cdpRead.getStore()?.throwIfAborted();
        if (!current() || !sameConnection() || !chatGptAccountIdentified(observed.value)) throw error;
        const source = desktopCodexSource(this.codexAccountWindowId);
        if (!source) throw error;
        const desktopUsage = async () => {
          if (!current() || !sameConnection()) throw new Error('Codex 后台账号或会话已切换，请重新读取额度');
          await awaitCdpRead(source.connect());
          return adapter.readCodexUsage(source.cdp, undefined, observed.value);
        };
        request.promoteDesktop = () => source.startBackgroundRead(request);
        try { data = await (request.automatic ? source.deferBackgroundRead(request, desktopUsage) : desktopUsage()); }
        finally { delete request.promoteDesktop; }
        if (!data) throw error;
        if (!sameConnection()) throw new Error('Codex 后台账号已切换，请重新读取额度');
        publish(codexAccountMetadata(observed.value));
      }
      if (current()) this.emit({ t: 'usage', sel, automatic: request.automatic, context, ...data });
    })().catch(error => {
      if (current() && !cdpRead.getStore()?.aborted)
        this.emit({ t: 'usage', sel, automatic: request.automatic, context, error: '额度接口请求失败', detail: error.message });
    }).finally(() => {
      if (this.codexUsageRequest === request) this.codexUsageRequest = null;
    });
    return request.promise;
  },
  async codexPlan() {
    return codexBackend.withWriter(this.threadId, async thread => {
      const settings = thread.settings;
      const collaborationMode = { mode: settings.collaborationMode?.mode === 'plan' ? 'default' : 'plan',
        settings: { model: settings.model || thread.model, reasoning_effort: settings.effort ?? settings.reasoningEffort ?? null } };
      await codexBackend.updateThreadSettings(this.threadId, { collaborationMode });
      settings.collaborationMode = collaborationMode;
      codexBackend.remember(thread);
      codexBackend.changed(this.threadId);
    });
  },
  async codexSkills() { this.emit({ t: 'codexSkills', rows: await backendSkills(this) }); },
  async mentionQuery(m) {
    let rows;
    if (m.trigger === '/') rows = [...backendCommands(), ...await backendSkills(this)].filter(row => (row.label + ' ' + row.sub).toLowerCase().includes(String(m.q || '').toLowerCase()));
    else {
      const { files } = await codexBackend.client.request('fuzzyFileSearch', { query: String(m.q || ''), roots: [this.codexDirectory] });
      rows = files.map(file => ({ label: file.file_name, sub: file.path, key: localFilePath(path.resolve(localFilePath(file.root), localFilePath(file.path))), section: 'files' }));
    }
    this.emit({ t: 'mentions', sel: this.selectionKey(), seq: m.seq, q: m.q, trigger: m.trigger, rows });
  },
  async codexPick(m) {
    const command = backendCommands().find(row => row.key === m.key && m.section === 'commands');
    if (!command) throw new Error('当前后台没有这条命令');
    if (command.key === 'compact') {
      await codexBackend.compact(this.threadId);
      this.emit({ t: 'status', ok: true, msg: '已请求压缩当前会话上下文' });
    } else if (command.key === 'plan') await backendRoutes.codexPlan.call(this);
    else if (command.key === 'skills') await backendRoutes.codexSkills.call(this);
    else await backendRoutes.openMenu.call(this, { kind: command.key === 'permissions' ? 'permission' : 'model' });
  },
  codexGoal(m) { return this.codexGoal(m); },
  codexChat() { this.emit({ t: 'menu', kind: 'codex-chat', items: [{ label: 'Rename' }, { label: 'Archive' }] }); },
  sessionActions(m) { this.emit({ t: 'sessionActions', app: 'codex', id: m.id, requestId: m.requestId, actions: ['rename', 'archive'] }); },
  async sessionBatch(m) {
    await this.batchSessions(m.ids, m.requestId, async row => {
      const { windowId, id } = parseAgentRef(row.id);
      if (windowId === CODEX_BACKEND) {
        const thread = await codexBackend.read(id);
        if (thread.turns.some(turn => turn.status === 'inProgress')) throw new Error('会话正在运行，已跳过');
        return backendRoutes.codexArchive.call(this, { id: row.id });
      }
      const page = nativeTargets().find(win => win.app === 'codex' && (win.pageId || win.id) === windowId);
      if (!page) throw new Error('这个窗口已经关闭');
      const { AgentContext } = await import('../../../agent/context.mjs');
      const context = new AgentContext({ deviceId: this.deviceId, emit: message => this.emit(message) });
      context.app = 'codex'; context.codexPageId = context.windowId = windowId;
      context.cdp = new NativeCdp(page.ws);
      context.listAgents = context.pollChat = async () => {};
      context.publishThread = () => {};
      try {
        await context.cdp.connect();
        context.threadId = await context.cdp.evaluate(helpersCall('codexThread()')) || '';
        await context.archiveBatchSession(row);
      } finally { context.cdp.close(); }
    });
    return backendRoutes.agents.call(this, {});
  },
  async codexRename(m) {
    const id = parseAgentRef(m.id).id;
    const project = codexBackend.records.get(id)?.cwd || (id === this.threadId ? this.codexDirectory : undefined);
    const title = await adapter.manageBackendThread(id, 'rename', m.name, '', project && safeHomePath(project).real);
    publishSessionChange('codex', id, { action: 'rename', title });
    return backendRoutes.agents.call(this, {});
  },
  async codexArchive(m) {
    const id = parseAgentRef(m.id).id;
    const project = codexBackend.records.get(id)?.cwd || (id === this.threadId ? this.codexDirectory : undefined);
    await adapter.manageBackendThread(id, 'archive', undefined, '', project && safeHomePath(project).real);
    publishSessionChange('codex', id, { action: 'archive' });
    this.emit({ t: 'codexArchived', id: m.id });
    return backendRoutes.agents.call(this, {});
  },
};

function serializedCodexPrompt(cdp, thread) {
  const call = `nativeSessionInfo('codex', ${JSON.stringify(thread)}, 'draft')`;
  return cdp.nativeWindow ? cdp.nativeWindow.composerCall(call) : cdp.evaluate(helpersCall(call));
}

// Native support; availability still follows the selected thread, model and controls.
export const capabilities = agentDefinitions.codex.ui.capabilities;

async function readCodexMenu(context, button, select = items => items.length ? items : null) {
  const pos = await context.cdp.evaluate(helpersCall(`codexButtonPoint(${JSON.stringify(button)})`));
  if (!pos) throw new Error(button === 'run' ? '当前没有执行位置菜单' : '当前会话没有 Chat actions');
  await context.tapCss(pos.x, pos.y);
  let value;
  for (let i = 0; i < 10 && !value; i++) {
    await new Promise(r => setTimeout(r, 120));
    value = select(await context.cdp.evaluate(helpersCall('codexRunItems()')) || []);
  }
  return value;
}

export const navigation = {
  windowBinding: selection => ({ codexPageId: selection.windowId }),
  resetWindowAccount(selection) {
    this.codexAccountWindowId = selection.windowId;
    this.codexAccount = null;
  },
  threadRef(id) { return `thread:${this.codexPageId}:${id}`; },
  async restoreNativeOwner(id) {
    if (!await this.selectCodexThread(id)) throw new Error('没有找到所选会话');
    await this.adoptCodexThread(id);
  },

  async openResolvedWindow(req, { codexPages, windowId }, wins, threadId) {
    const pages = orderedProjectWindows('codex', codexPages);
    if (!pages.length) {
      throw new Error('这个 Codex 窗口已经关闭，请重新选择');
    }
    if (windowId && !pages.some(p => p.pageId === windowId)) throw new Error('这个 Codex 窗口已经关闭，请重新选择');
    const picked = windowId && pages.some(p => p.pageId === windowId)
      ? pages.find(p => p.pageId === windowId)
      : (pages.find(p => !/^Welcome\b/.test(p.rawTitle || '') && p.chatWs) || pages.find(p => p.chatWs) || pages[0]);
    if (!picked) throw new Error('没有找到 Codex 窗口。请用 ./scripts/start-codex.sh 启动，并打开 Codex 侧边栏');
    const entry = wins.find(w => w.id === 'codex');
    if (!entry) throw new Error('没有找到 Codex 窗口。请用 ./scripts/start-codex.sh 启动，并打开 Codex 侧边栏');
    await this.openBound({ ...entry, title: picked.rawTitle }, picked.ws, picked.chatWs, { windowId: picked.pageId, threadId, nativeOwner: req.nativeOwner, deferred: req.projectSwitch === true, initial: req.initial === true });
    if (this.cdp === this.editorCdp && !req.projectSwitch) this.emit({ t: 'status', ok: false, msg: 'Codex 侧边栏还没打开' });
    return;
  },

  async resolveWindow(windowId, threadId) {
    let codexPages;
    try {
      codexPages = await codexWindows(CODEX_CDP_URL, true);
      if (windowId && !codexPages.some(p => p.pageId === windowId) && threadId) {
        const recovered = await this.codexPageForThread(codexPages, threadId);
        if (recovered) windowId = recovered.pageId;
      }
    } catch (error) {
      throw new Error(`读取 Codex 调试接口失败，请重试：${error.message}`);
    }
    const windows = codexPages.length
      ? [{ id: 'codex', app: 'codex', title: 'Codex', ws: codexPages[0].ws, port: CODEX_CDP_URL, kind: 'local' }] : [];
    return { windows, codexPages, windowId };
  },

  async reuseVisibleOwner(req, origin) {
    if (req.nativeOwner?.visible && !req.initial && !req.resume
        && req.windowId === this.windowId && req.threadId === this.threadId
        && this.cdp.nativeWindow?.cachedCodexOwner(req.threadId, req.windowId)?.visible
        && req.nativeOwner.cwd === this.codexOwnerRoot && this.sessionProject?.selection === origin.key
        && !(await this.editorCdp.evaluate(helpersCall('workspaceTrustState()'))).required) {
      origin.assertCurrent(this);
      this.prioritizeNavigationRead(this.cdp, this.editorCdp);
      await this.currentRoots(this.sessionProject.roots);
      this.publishThread();
      await this.pollChat(true, true);
      if (this.visible && !this.chatUpdatesStop) await this.setMode('chat', false, true);
      return true;
    }
  },

  openWindowAgent(id) { return this.openCodexAgent(id, true); },

  async projectChatPage(page) {
    return page.chatWs ? page : (await codexWindows(CODEX_CDP_URL, false, page.id || page.pageId))[0];
  },
  async prepareProject(target, newSession) { return !!await this.ensureCodexReady(target, newSession); },
  async afterProjectTrust(pending) {
    const page = (await codexWindows(CODEX_CDP_URL, false, pending.windowId))[0];
    return !page || !!await this.ensureCodexReady({ id: page.pageId, ws: page.ws }, pending.newSession);
  },
  async openProjectThread(thread) {
    if (!await this.selectCodexThread(thread)) throw new Error('没有找到所选会话');
    await this.adoptCodexThread(thread, '已切换会话');
  },
  async openRemoteProjectThread(thread) {
    await this.ensureCodexReady({ id: this.windowId, ws: this.editorCdp.wsUrl }, false);
    if (thread && !await this.selectCodexThread(thread)) throw new Error('没有找到所选会话');
    await this.adoptCodexThread(thread || await this.cdp.evaluate(helpersCall('codexThread()')) || '');
  },
  async finishExistingProject(pending) {
    const current = await this.cdp.evaluate(helpersCall('codexThread()')) || '';
    if (pending.threadId) {
      if (current !== pending.threadId && !await this.selectCodexThread(pending.threadId)) throw new Error('项目已打开，但没有找到所选会话');
      await this.adoptCodexThread(pending.threadId);
    } else {
      if (this.threadId !== current) this.clearViewState();
      SessionBinding.commit(this, { threadId: current, selectedThread: current });
    }
  },

  backendAttach(req) {
    if (!this.fusionBinding && !req.nativeOwner && (req.windowId === CODEX_BACKEND || codexBackend.owns(req.threadId)
        || !req.projectSwitch && (req.threadId && adapter.backendThread(req.threadId, req.project?.host)
          || !req.windowId && !req.threadId))) return req;
  },

  backendProject(root, newSession, threadId) {
    if (this.fusionBinding) return;
    if (newSession || !threadId) return { project: { root }, newSession };
    if (this.adapter.backendThread(threadId, '')) return { project: { root }, threadId };
  },

  backendAgent(id, beforeFocus = false) {
    if (beforeFocus) {
      if (this.cdp || this.fusionBinding || !id.startsWith('thread:')) return;
      const threadId = parseSessionRef('codex', id);
      if (threadId && this.adapter.backendThread(threadId)) return { threadId };
      return;
    }
    if (!this.fusionBinding && id.startsWith('thread:')) {
      const threadId = sessionId('codex', id);
      if (this.adapter.backendThread(threadId)) return { threadId };
    }
    if (/^(?:thread|new):backend:/.test(id)) {
      const { kind, id: value } = parseAgentRef(id);
      return kind === 'new' ? { project: { root: value }, newSession: true } : { threadId: value };
    }
  },

  projectAttach(req) {
    const matches = nativeTargets().filter(win => win.app === 'codex'
      && this.projectMatches(nativeWindowAt(win.ws)?.roots || [], req.project.root, req.project.host));
    const picked = matches.find(win => (win.pageId || win.id) === req.windowId) || orderedProjectWindows('codex', matches)[0];
    if (picked) return { ...req, id: 'codex', windowId: picked.pageId || picked.id, project: null };
    return req;
  },
};

async function openPermissionControl() {
    const binding = await this.codexPermissionBinding();
    const thread = binding.threadId || '';
    const target = `codexButtonPoint('permission', ${JSON.stringify(thread)})`;
    const pos = await this.cdp.evaluate(helpersCall(target)) || await this.waitFor(target, 50);
    binding.assertCurrent(this);
    if (!pos) throw new Error('Codex 原生权限菜单尚未就绪，请重试');
    if (!pos.open) await this.tapCss(pos.x, pos.y);
    return;
}
async function confirmPermissionMenu(permission, label) {
    const check = `codexThread() === ${JSON.stringify(permission.threadId || '')} && (
      ${label === 'Full access' ? `nativeSessionInfo('codex', ${JSON.stringify(permission.threadId || '')}, 'permissionConfirmation') ? "confirm" :` : ''}
      extract()?.permission === ${JSON.stringify(label)} ? "saved" : null)`;
    const result = await this.cdp.evaluate(helpersCall(check)) || await this.waitFor(check);
    permission.assertCurrent(this);
    if (result === 'confirm') {
      this.emit({ t: 'status', ok: true, msg: '请确认 Codex 原生 Full access 提示' });
      this.refreshSoon(500);
      return { pending: true };
    }
    if (result !== 'saved')
      throw new Error('Codex 尚未确认权限设置，请重新读取');
}
const readSettingMenu = function (kind, requestId) { return this.adapter.readModelMenu.call(this, kind, requestId); };
const pickSettingMenu = function (kind, label, name) { return this.adapter.pickModelSetting.call(this, kind, label, name); };

async function historyPage(beforeOrder, known, details) {
    const cdp = this.cdp, sel = this.sel, thread = this.threadId;
    const page = await cdp.evaluate(helpersCall(`codexHistoryPage(${JSON.stringify(beforeOrder)}, ${JSON.stringify(known)}, ${details === true})`));
    if (!this.liveRead(cdp, sel) || page.thread !== thread) return;
    const snapshot = { ...page, historyBefore: page.before, _historyEarlier: page.earlier, busy: this.lastBusy };
    this.mergeCodexItems(snapshot);
    page.items = snapshot.items;
    return page;
}
async function scrollHistory(dy) {
    if (this.historyLoading) return { pending: true };
    const cdp = this.cdp, sel = this.sel, thread = this.threadId;
    this.historyLoading = true;
    let before;
    try {
      before = await cdp.evaluate(helpersCall('scrollCodexHistory(false)'));
      if (!this.codexHistoryTop) this.codexHistoryTop = new Map();
      const top = this.codexHistoryTop.get(thread);
      if (before && top != null) {
        const rows = await cdp.evaluate(helpersCall('historyRows()'));
        await cdp.evaluate(helpersCall(`scrollCodexHistory(${top})`));
        await cdp.evaluate(helpersCall(`waitHistoryRows(${JSON.stringify(rows)}, 150)`));
      }
      if (!this.liveRead(cdp, sel)) return;
      const point = before && await cdp.evaluate(helpersCall('scrollCodexHistory()'));
      if (point) {
        const rows = await cdp.evaluate(helpersCall('historyRows()'));
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY: dy });
        await cdp.evaluate(helpersCall(`waitHistoryRows(${JSON.stringify(rows)})`));
        const chat = await cdp.evaluate(helpersCall('extract(true)'));
        if (!this.liveRead(cdp, sel) || chat?.thread !== thread) return;
        const live = new Map((this.itemCache?.get(thread) || []).map(it => [it.i, it]));
        chat.items = chat.items.map(it => live.get(it.i) || it);
        this.mergeCodexItems({ ...chat, busy: true, capacityPresent: undefined });
        chat.items = this.itemCache.get(thread);
        const after = await cdp.evaluate(helpersCall('scrollCodexHistory(false)'));
        if (after) this.codexHistoryTop.set(thread, after.scrollTop);
        await cdp.evaluate(helpersCall(`scrollCodexHistory(${before.scrollTop})`));
        before = null;
        if (!this.liveRead(cdp, sel)) return;
        this.lastChat = JSON.stringify(chat);
        this.emit({ t: 'chat', sel: this.selectionKey(), chat });
        return { earlier: chat.earlier };
      }
    } finally {
      try {
        if (before && this.liveRead(cdp, sel) && await cdp.evaluate(helpersCall('codexThread()')) === thread) await cdp.evaluate(helpersCall(`scrollCodexHistory(${before.scrollTop})`));
      } finally {
        this.historyLoading = false;
        this.lastChatAt = 0;
      }
    }
  return false;
}
async function writeDraft(text, binding) {
  const { cdp, threadId } = binding;
    const value = await nativeWindow(cdp).composerCall(`nativeSessionInfo('codex', ${JSON.stringify(threadId)}, 'draft', ${JSON.stringify({ text, format: 'plain' })})`, { app: 'codex', threadId });
    if (!binding.isCurrent(this)) return false;
    if (value === text) this.lastDraft = value;
    return value === text;
}
function readDraft() {
  return nativeWindow(this.cdp).composerCall(`nativeSessionInfo('codex', ${JSON.stringify(this.threadId)}, 'draft', { format: 'plain' })`,
    { app: 'codex', threadId: this.threadId });
}
async function readPlan(windows, probe) {
  if (!windows.length) return;
  const page = (await codexWindows(CODEX_CDP_URL)).find(row => row.chatWs);
  if (!page) return;
  return probe(page.chatWs, 'codex', page.pageId, async cdp => {
    const usage = await cdp.evaluate(helpersCall('refreshCodexUsage(false)'), { timeout: 30000 });
    return usage ? usage.account?.planType || '' : undefined;
  });
}
async function followCodexOwner(msg, origin) {
  const owner = await this.adapter.backendOwner(origin.threadId);
  origin.assertCurrent(this);
  cdpRead.getStore()?.throwIfAborted();
  if (!owner) return { message: msg, binding: origin };
  if (msg.t === 'stop' && (msg.codexTurnId !== undefined || msg.expectedCodexTurnId !== undefined))
    throw new Error('当前会话不再由 Codex 后台控制');
  const files = pendingUploads(origin.key, this.deviceId);
  await this.attach({ id: 'codex', windowId: owner.pageId, threadId: origin.threadId, nativeOwner: { cwd: owner.cwd } });
  const binding = ConversationRef.capture(this);
  if (binding.app !== 'codex' || binding.threadId !== origin.threadId || binding.windowId !== owner.pageId
      || !binding.bindingReady) throw new Error('会话已切换，操作未执行');
  for (const [id, file] of files) {
    if (uploads.get(id) === file && file.sel === origin.key) updateUpload(file, { sel: binding.key });
  }
  return { message: msg.sel === origin.key ? { ...msg, sel: binding.key } : msg, binding };
}

export const adapter = {
  stripLazyTools(chat) {
    for (const item of chat.items) if (item.src === 'codex' && item.lazy) {
      delete item.cmd; delete item.output; delete item.diff; delete item.add; delete item.del;
      item.details = false;
    }
  },
  resolveBackendFile(text) { return resolveLocal({ root: this.codexDirectory, host: '' }, text); },
  nativeFileChanges() { return this.cdp.evaluate(helpersCall('codexChanges()')); },
  async desktopExecutionLocation() { return (await this.cdp.evaluate(helpersCall('codexFacts()')))?.view?.run || ''; },

  async watchTargets() {
    const pages = await codexWindows(CODEX_CDP_URL);
    return pages.filter(page => page.chatWs).map(page => ({ id: `codex:${page.pageId}`, title: page.title,
      ws: page.chatWs, editorWs: page.ws, app: 'codex', pageId: page.pageId, kind: 'local' }));
  },

  originRoots(binding) {
    const native = codexBackend.threads.get(binding.threadId);
    if (codexBackend.client.ready && native && samePath(native.cwd, binding.codexDirectory))
      return [{ root: binding.codexDirectory }];
  },

  imageContext(binding, thread) {
    if (binding.nativeTransport !== CODEX_BACKEND) return;
    const native = codexBackend.threads.get(thread);
    return native?.id === thread && samePath(native.cwd, binding.codexDirectory)
      ? { root: binding.codexDirectory, childRoots: codexBackend.childChats.get(thread) } : {};
  },

  async archiveBatchSession(row) {
    const id = sessionId('codex', row.id);
    const fresh = (await this.codexThreadRows(this.cdp)).find(r => r.id === id);
    const state = await this.cdp.evaluate(helpersCall('agentState()'));
    if (!fresh || fresh.running || state?.thread === id && state.busy) throw new Error('会话不存在或正在运行，已跳过');
    await this.codexArchiveThread(row.id);
  },

  async discoverWithoutWindow(report) {
    try {
      const { codexBinary } = await import('../app-server/index.mjs');
      await codexBinary();
      return [{ id: 'codex', title: 'Codex', app: 'codex', kind: 'api' }];
    } catch (error) {
      report?.push({ app: 'codex', windows: 0, error: error.message });
      return [];
    }
  },
  latencyWindow: codexLatencyWindow,
  refreshChatContext(chat, cdp) {
    const page = this.codexPageContext;
    return page?.cdp === cdp && page.thread === chat.thread ? page.value : awaitCdpRead(codexContext(chat.thread));
  },
  async promptRoutingSettings(binding) {
    const { readCodexRoutingSettings } = await import('../task/task-settings.mjs');
    return readCodexRoutingSettings(codexBackend, binding.threadId);
  },
  runSelectedCommand(owner, action) { return codexBackend.runCommand(owner, action); },

  prepareSelectedCommand(message, binding) {
    const backend = binding.nativeTransport === CODEX_BACKEND;
    if (message.t === 'stop' && !backend && (message.codexTurnId !== undefined || message.expectedCodexTurnId !== undefined))
      throw new Error('当前会话不再由 Codex 后台控制');
    if (backend && ['send', 'pickMenu', 'queue', 'codexRequest', 'codexPlan', 'codexPick', 'stop'].includes(message.t))
      return followCodexOwner.call(this, message, binding);
  },

  detach(binding) { return codexBackend.releaseIdle(binding.threadId); },

  openPermissionControl, confirmPermissionMenu, historyPage, scrollHistory, readDraft, writeDraft, readPlan,
  nativeMenus: {
    read: { model: readSettingMenu, effort: readSettingMenu, fast: readSettingMenu },
    pick: { model: pickSettingMenu, effort: pickSettingMenu, fast: pickSettingMenu },
  },
  closeNativeMenus() { return this.cdp.evaluate(helpersCall('closeCodexMenu()')); },
  backendQuestionState,
  readModelMenu: readCodexModelMenu,
  async readPermissionMenu(requestId) {
    const binding = await this.codexPermissionBinding(), id = binding.threadId;
    if (!id) return false;
    const current = await binding.cdp.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(id)}, 'permissionSettings')`));
    binding.assertCurrent(this);
    if (!current) return false;
    this.emit({ t: 'menu', kind: 'permission', requestId, sel: binding.key, items: permissionItems(current) });
    return true;
  },
  async pickPermissionSetting(label, confirmedByUser = false) {
    if (!permissionModes.includes(label)) throw new Error('无效的 Codex 权限模式');
    const binding = await this.codexPermissionBinding(), id = binding.threadId;
    if (!id) return false;
    const confirmed = await updateCodexNativeSettings({
      call: code => binding.cdp.evaluate(helpersCall(code)), id, action: 'permissionSettings',
      value: { label, confirmedByUser: confirmedByUser === true },
    });
    binding.assertCurrent(this);
    if (confirmed?.confirmation) return { pending: true };
    if (confirmed == null) return false;
    this.refreshModelChat().catch(() => {});
    return true;
  },
  readCodexUsage,
  pickModelSetting: pickCodexModelMenu,
  async backendOwner(id, waitForRelease = true, preferred = '', { cached = false, hintPreferred = true } = {}) {
    if (codexBackend.phoneControl(id)) return null;
    if (waitForRelease) await codexBackend.releasing.get(id)?.promise;
    if (codexBackend.hasWriter(id)) return null;
    const pages = await codexWindows(CODEX_CDP_URL);
    if (cached) {
      const owners = pages.flatMap(page => {
        const seen = nativeWindowAt(page.chatWs)?.cachedCodexOwner(id, page.pageId);
        return seen ? [{ ...page, ...seen }] : [];
      });
      if (owners.length) return owners.find(owner => owner.pageId === preferred) || owners[0];
    }
    const available = pages.filter(page => page.chatWs);
    const probe = async (page, hint = false) => {
      const source = nativeWindowAt(page.chatWs);
      const cdp = source?.cdp || new Cdp(page.chatWs);
      try {
        if (source) await source.connect();
        else await cdp.connect();
        const revision = source?.revision;
        const owner = await cdp.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(id)}, ${JSON.stringify(hint ? 'connectionHint' : 'connection')})`));
        if (!hint) source?.rememberCodexOwner(id, owner, page.pageId, revision);
        return owner ? { ...page, ...owner } : null;
      } finally { if (!source) cdp.close(); }
    };
    const wanted = cached && hintPreferred && available.find(page => page.pageId === preferred);
    let matches;
    if (wanted) {
      const others = available.filter(page => page !== wanted);
      // A fresh positive preferred connection wins exactly the existing ranking
      // if no other window can outrank it. Hints cannot establish ownership,
      // and are never used as negative loaded-list evidence or to select RPC.
      const [positive, ...hints] = await Promise.allSettled([
        probe(wanted), ...others.map(page => probe(page, true)),
      ]);
      const first = positive.status === 'fulfilled' ? positive.value : null;
      const stillDesktop = !codexBackend.phoneControl(id) && !codexBackend.hasWriter(id);
      if (stillDesktop && first && hints.every(result =>
        result.status === 'fulfilled' && result.value && result.value.role !== 'owner'
        && (first.role === 'owner' || first.visible || !result.value.visible))) return first;
      const rest = await Promise.allSettled(others.map(page => probe(page)));
      matches = [first, ...rest.flatMap(row => row.status === 'fulfilled' && row.value ? [row.value] : [])].filter(Boolean);
    } else {
      const results = await Promise.allSettled(available.map(page => probe(page)));
      matches = results.flatMap(row => row.status === 'fulfilled' && row.value ? [row.value] : []);
    }
    if (codexBackend.phoneControl(id) || codexBackend.hasWriter(id)) return null;
    const owners = matches.filter(row => row.role === 'owner');
    return owners.find(row => row.pageId === preferred) || owners[0] || matches.find(row => row.pageId === preferred && row.visible) || matches.find(row => row.visible)
      || matches.find(row => row.pageId === preferred) || matches[0] || null;
  },
  async manageBackendThread(id, action, name, preferred = '', project) {
    if (!['rename', 'archive'].includes(action)) throw new Error('不支持的 Codex 会话操作');
    const rename = action === 'rename', title = rename ? String(name ?? '').trim().slice(0, 80) : '';
    if (rename && !title) throw new Error('会话名称不能为空');
    const perform = async () => {
      const owner = await adapter.backendOwner(id, !rename, preferred);
      if (!owner) {
        const options = { resumeProject: project, deferGoalContinuation: true };
        return rename ? codexBackend.renameInsideCommand(id, title, options) : codexBackend.manage(id, action, undefined, options);
      }
      // The desktop client truncates at 60 before persisting, making an exact acknowledgement impossible.
      if (rename && title.length > 60) throw new Error('Codex 桌面会话名称不能超过 60 个字符');
      const cdp = new Cdp(owner.chatWs);
      try {
        await cdp.connect();
        const context = { app: 'codex', threadId: id, host: '', cwd: owner.cwd };
        const result = await cdp.evaluate(helpersCall(`nativeSessionAction('codex', ${JSON.stringify(id)}, ${JSON.stringify(rename ? 'rename' : 'cleanup')}, ${JSON.stringify(title)})`, context));
        if (!result?.confirmed || rename && result.title !== title) throw new Error('Codex 桌面端尚未确认会话操作');
        if (rename) {
          const thread = await codexBackend.refresh(id);
          if (thread.id !== id || thread.name !== title) throw new Error('Codex 尚未确认会话名称');
          return title;
        }
        codexBackend.forget(id);
        codexBackend.changed(id);
      } finally { cdp.close(); }
    };
    return rename ? codexBackend.runCommand(id, perform) : perform();
  },
  backendThread(id, host = nativeSessionCatalog('codex')?.rows.find(row => row.id === id)?.host || '') {
    return !host && !allFusionRuns().some(run => run.bindings.some(binding => binding.app === 'codex' && binding.threadId === id));
  },
  suspendBackend() { return closeBackendSettings(this); },
  attachBackend(req) { return bindBackend(this, req); },
  async setBackendMode() {
    const binding = ConversationRef.capture(this), generation = this.chatWatchGeneration;
    const matches = () => binding.isCurrent(this) && generation === this.chatWatchGeneration
      && this.mode === 'chat' && this.connectionView.matchesDelivery();
    const current = () => matches() && this.connectionView.acceptsDelivery();
    if (!codexBackend.threads.has(binding.threadId) || !codexBackend.owns(binding.threadId))
      await awaitCdpRead(codexBackend.read(binding.threadId));
    if (!matches()) return;
    if (!this.visible || !current()) { backendPublish(this); return; }
    const stop = watchChatUpdates(this, refresh => {
      const stops = [codexBackend.subscribe(binding.threadId, bindConnectionDelivery(error => {
        if (!current()) return;
        if (error) this.emit({ t: 'status', ok: false, msg: error.message });
        refresh();
      }))];
      for (const win of nativeTargets().filter(win => win.app === 'codex')) {
        const source = nativeWindowAt(win.ws), context = { app: 'codex', threadId: this.threadId, host: '', cwd: this.codexDirectory };
        const changed = bindConnectionDelivery(error => {
          if (!current()) return;
          if (error) { this.emit({ t: 'status', ok: false, msg: error.message }); return; }
          if (codexBackend.hasWriter(context.threadId)) refresh();
          else codexBackend.read(context.threadId).then(refresh, changed);
        });
        stops.push(source.subscribe(changed, context), source.subscribe(() => {
          if (!current() || source.snapshot?.chat?.thread !== context.threadId || source.snapshot.chat.readonly) return;
          this.adapter.syncBackendDraft.call(this).catch(error => changed(error));
        }));
        source.readConversation(context).catch(() => {});
      }
      return () => { for (const stop of stops) stop(); };
    }, sent => backendPublish(this, sent));
    const draftChanged = id => { if (id === binding.threadId && current()) backendPublishDraft(this); };
    codexBackend.on('draftChanged', draftChanged);
    const threadId = this.threadId;
    this.chatUpdatesStop = () => {
      codexBackend.off('draftChanged', draftChanged); codexBackend.clearRetry(this); stop();
      codexBackend.releaseIdle(threadId).catch(bindConnectionDelivery(error => {
        if (current()) this.emit({ t: 'status', ok: false, msg: error.message });
      }));
    };
    if (this.codexRetrySettings) backendRoutes.codexRetry.call(this, this.codexRetrySettings);
    await this.adapter.syncBackendDraft.call(this);
    if (matches()) backendPublish(this);
  },
  async syncBackendDraft() {
    const binding = ConversationRef.capture(this), id = binding.threadId;
    const generation = this.draftGeneration, source = backendDraftSource(id);
    if (!source || this.draftWriting || this.sending) return;
    const context = { app: 'codex', threadId: id };
    const composer = await source.composerCall(`nativeSessionInfo('codex', ${JSON.stringify(id)}, 'composer', 'draft')`, context);
    if (!composer || !binding.isCurrent(this) || generation !== this.draftGeneration || this.draftWriting || this.sending) return;
    const previous = codexBackend.nativeDrafts.get(id), first = !previous?.has(source);
    let text = composer.prompt;
    const phoneOwns = first ? (codexBackend.draftTimes.get(id) || 0) > composer.draftEditedAt : previous.get(source) === text;
    if (phoneOwns && codexBackend.drafts.has(id) && codexBackend.draft(id) !== text) {
      text = await source.composerCall(`nativeSessionInfo('codex', ${JSON.stringify(id)}, 'draft', ${JSON.stringify({ text: codexBackend.draft(id), expected: composer.serializedPrompt, format: 'plain' })})`, context);
      if (!binding.isCurrent(this) || generation !== this.draftGeneration || this.draftWriting || this.sending) return;
    }
    if (first || previous.get(source) !== text) codexBackend.draft(id, text);
    recordBackendNativeDraft(source, id, text);
  },
  async sendBackendMessage(text, submit, when, mentions, receipt) {
    if (!submit) return backendRoutes.draft.call(this, { text, draftEpoch: receipt?.draftEpoch });
    if (receipt) this.draftEpoch = receipt.draftEpoch || '';
    const binding = ConversationRef.capture(this), { threadId: id, key: sel } = binding, files = pendingUploads(sel, this.deviceId);
    codexBackend.assertPhoneToolAccess(id, this.deviceId);
    const resumeProject = this.codexDirectory;
    const expectedTurnId = receipt?.expectedCodexTurnId
      ?? codexBackend.threads.get(id)?.turns.findLast(turn => turn.status === 'inProgress')?.id;
    diagnosticEvent('selection', { reason: codexBackend.hasWriter(id) ? 'app_server_writer' : 'app_server_directory',
      thread_id: id, window_id: CODEX_BACKEND });
    diagnosticEvent('baseline', { reason: 'baseline_read', thread_id: id, expected_turn_id: expectedTurnId });
    const inputDraft = codexBackend.draft(id), inputDraftTime = codexBackend.draftTimes.get(id);
    const input = text.trim() ? [{ type: 'text', text }] : [];
    for (const [, file] of files) {
      if (file.type?.startsWith('image/')) input.push({ type: 'image', url: `data:${file.type};base64,${(await fs.readFile(file.path)).toString('base64')}` });
      else input.push({ type: 'text', text: `附加文件（请读取）：${file.path}` });
    }
    for (const mention of mentions || []) {
      if (mention.section === 'Skills') input.push({ type: 'skill', name: mention.label, path: mention.path || mention.key });
      else if (mention.section === 'files' || mention.path) input.push({ type: 'text', text: `引用文件：${mention.path || mention.key}` });
    }
    cdpRead.getStore()?.throwIfAborted();
    if (!binding.isCurrent(this)) throw new Error('会话已切换，消息未发送');
    const operation = currentOperation();
    const accept = result => {
      this.mcpCodexBackendReceipt?.(result);
      const consumedUploadIds = consumePendingUploads(files, sel);
      if (inputDraft === text && codexBackend.draft(id) === inputDraft && codexBackend.draftTimes.get(id) === inputDraftTime)
        codexBackend.draft(id, '');
      if (!result.queued) rememberSessionMessage('codex', id, Date.now());
      this.emit({ t: 'sent', ...receipt, ...result, sel, sentAt: Date.now(), consumedUploadIds });
      if (sel !== this.selectionKey() || binding.isCurrent(this))
        this.emit({ t: 'attachments', sel, list: uploadAttachments(sel, this.deviceId) });
      if (binding.isCurrent(this)) backendPublish(this);
    };
    const unknown = (error, awaitingReceipt) => {
      diagnosticEvent('receipt', { reason: 'readback_unconfirmed', native_reason: error, thread_id: id });
      if (awaitingReceipt) operation?.expectReceipt();
      else operation?.releaseReceipt();
      this.emit({ t: 'sent', ...receipt, pending: true, message: error.message, sel });
    };
    const taskRequest = this.mcpCodexBackendSubmit ? receipt?.requestId : '';
    const result = await submitCodexNative({ state: codexBackend, backend: [id, input, when, taskRequest || randomUUID(), {
      beforeSubmit: (method, turnId) => {
        if (!binding.isCurrent(this)) throw new Error('会话已切换，消息未发送');
        markSendSubmitted();
        diagnosticEvent('submit', { reason: 'native_write_started', thread_id: id, method, expected_turn_id: turnId });
        this.mcpCodexBackendSubmit?.({ threadId: id, requestId: taskRequest, method, turnId });
      },
      unknown,
      acceptLate: bindOperation(accept),
      rejectLate: bindOperation(error => {
        if (typeof error.code === 'number') {
          this.emit({ t: 'sendFailed', requestId: receipt.requestId, message: error.message, cancelled: false, sel });
        } else {
          unknown(error, false);
          operation?.finish();
        }
      }),
    }, { resumeProject, expectedTurnId }] });
    if (!result.pending) accept(result);
    return result.queued;
  },
  async newChat() {
    return this.newCodexChat();
  },

  // A cold start keeps the native home/new-chat view; only bind its webview.
  async openDefaultSession() {
    const page = (await codexWindows(CODEX_CDP_URL)).find(p => p.pageId === this.codexPageId);
    if (page && this.cdp === this.editorCdp) await this.ensureCodexReady({ id: page.pageId, ws: page.ws }, false);
    if (this.pendingProject?.trust) return;
    const state = await this.waitFor('agentStartupState("codex")', 250);
    if (!state) throw new Error('Codex 项目与会话尚未就绪，请重试');
  },

  async openAgent(id, title = '') {
    await this.openCodexAgent(id);
  },

  async listAgents(silent, readOnly, emit) {
    const binding = ConversationRef.capture(this), background = readOnly && !this.fusionBinding;
    const [pages, directoryCurrent] = await Promise.all([
      codexWindows(CODEX_CDP_URL), codexBackend.refreshDirectory().then(() => true, () => false),
    ]);
    const list = [];
    const seen = new Set(), localWindowRows = new Set(), newRoots = new Set();
    const addNew = (p, root, label) => {
      if (!root || newRoots.has(pathKey(root))) return;
      newRoots.add(pathKey(root));
      list.push({ id: `new:${p.pageId}:${encodeURIComponent(root)}`, title: '＋ 新建会话', window: label, workspace: root, group: '', ui: true });
    };
    const states = await Promise.all(pages.map(p => {
      const source = background && nativeWindowAt(p.chatWs);
      const read = () => this.probeCodex(p);
      return source ? this.deferWindowRead('codex-catalog-state', read, source) : read();
    }));
    if (background && !binding.isCurrent(this)) return;
    for (const p of pages) {
      const group = p.title;
      if (p.chatWs) {
        for (const root of states[pages.indexOf(p)]?.roots || []) addNew(p, root, group);
        const read = async () => {
          const own = p.pageId === this.codexPageId;
          const cdp = own ? this.cdp : this.fusionBinding ? new Cdp(p.chatWs) : new NativeCdp(p.chatWs);
          try {
            if (!own) await cdp.connect();
            if (readOnly && cdp.nativeWindow?.catalog) return structuredClone(cdp.nativeWindow.catalog);
            if (readOnly || directoryCurrent) {
              const rows = await cdp.evaluate(helpersCall('codexChatRows(true)'));
              if (readOnly || rows?.length) return rows;
            }
            return await this.codexThreadRows(cdp);
          } finally { if (!own) cdp.close(); }
        };
        const source = background && nativeWindowAt(p.chatWs);
        const rows = source ? await this.deferWindowRead('codex-catalog-rows', read, source) : await read();
        if (background && (!rows || !binding.isCurrent(this))) return;
        this.rememberCodexRoots(rows);
        const folderOf = ws => {
          const parts = String(ws || '').split(/[/\\]/).filter(Boolean);
          return parts.at(-1) || '';
        };
        for (const row of rows) {
          if (codexBackend.owns(row.id) || codexBackend.phoneControl(row.id)
              || !row.host && directoryCurrent && (codexBackend.records.has(row.id) || codexBackend.archivedThreads.has(row.id))) continue;
          const key = JSON.stringify([row.host || '', row.id]);
          if (seen.has(key)) continue;
          seen.add(key);
          if (!row.host) localWindowRows.add(row.id);
          const owner = pages.find((page, i) => states[i]?.thread === row.id && states[i]?.roots?.includes(row.workspace))
            || pages.find((page, i) => states[i]?.roots?.includes(row.workspace)) || p;
          const state = states[pages.indexOf(owner)];
          const folder = folderOf(row.workspace);
          if (!row.host) addNew(owner, row.workspace, folder || owner.title);
          list.push({
            id: `thread:${owner.pageId}:${row.id}`,
            title: row.title,
            titleNative: row.titleNative, titleAt: row.titleAt,
            lastUsed: row.lastUsed,
            window: folder || owner.title,
            workspace: row.workspace, host: row.host,
            group: '',
            current: owner.pageId === this.codexPageId && row.id === this.threadId,
            running: row.id === state?.thread ? !!state?.busy || !!row.running : !!row.running,
          });
        }
      } else {
        const state = states[pages.indexOf(p)];
        list.push({ id: `win:${p.pageId}`, title: '打开这个窗口', window: group, group: '', current: false, running: !!state?.busy || (state?.progress > 0), ui: true });
      }
    }
    list.push(...backendAgentRows(this, states).filter(row => !localWindowRows.has(parseAgentRef(row.id).id)));
    const projectKey = (root, host) => `${host || ''}\0${pathKey(root, !host)}`;
    const projects = new Map();
    for (const row of list) if (row.workspace) {
      projects.set(projectKey(row.workspace, row.host), { root: !row.host ? localFilePath(row.workspace) : row.workspace, host: row.host });
    }
    const allProjects = [...projects.values()];
    const labels = new Map(allProjects.map(project => {
      const { name, detail } = workspaceLabel(project, allProjects);
      return [projectKey(project.root, project.host), detail ? `${name} · ${detail}` : name];
    }));
    emit({ list: list.map(row => ({
      ...row, window: row.workspace ? labels.get(projectKey(row.workspace, row.host)) : row.window,
    })) });
  },

  async currentRoots(captureImageProject) {
    if (this.nativeTransport === CODEX_BACKEND) return [{ root: this.codexDirectory, host: '' }];
    if (this.threadId) {
      const context = await this.cdp.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(this.threadId)}, 'context')`));
      if (context.threadId === this.threadId && context.cwd)
        captureImageProject?.({ root: context.cwd, host: context.host || '' });
      return [{ root: context.cwd, host: context.host }, ...context.roots.filter(root => !samePath(root.root, context.cwd, !root.host) || root.host !== context.host)]
        .filter(root => !root.host).map(root => ({ ...root, root: localFilePath(root.root) }));
    }
    return (await editorRoots(this.editorCdp, 'codex')).filter(w => !w.host);
  },

  async queueAction(id, action) {
    const target = action === 'send' ? await this.cdp.evaluate(helpersCall(`codexFacts()?.queued.find(item => item.id === ${JSON.stringify(String(id))})`)) : null;
    if (!await this.cdp.evaluate(helpersCall(`codexQueueAction(${JSON.stringify(String(id))}, ${JSON.stringify(action)})`))) throw new Error('Codex 排队消息或操作入口已不存在');
    if (action === 'send' && !await this.waitFor(`codexReceiptRows().some(item => item.i === ${JSON.stringify(target?.messageId || '')} || item.nativeIds?.includes(${JSON.stringify(String(id))}))`, 40))
      throw new Error('Codex 尚未确认立即追加结果，请查看会话或队列');
    this.refreshSoon(300);
  },

  async editQueued(id, text) {
    const result = await this.cdp.evaluate(helpersCall(`codexQueueAction(${JSON.stringify(String(id))}, "update", ${JSON.stringify(this.threadId)}, ${JSON.stringify(text)})`));
    if (!result) throw new Error('Codex 排队消息已不属于当前会话');
    await this.pollChat(true);
    return result;
  },

  async changeAction(i, name, act) {
    if (act !== 'bar') throw new Error('Codex 当前没有逐个文件的接受或撤销入口');
    const pos = await this.cdp.evaluate(helpersCall(`codexChangeTarget(${JSON.stringify(String(name))})`));
    if (!pos) throw new Error('文件操作入口已不存在');
    await this.tapCss(pos.x, pos.y);
    await this.listChanges();
  },

  async listChanges() {
    return this.emit({ t: 'changes', codex: true, ...await this.cdp.evaluate(helpersCall('codexChanges()')) });
  },

  withFiles: withDesktopFiles,

  async terminalProject() {
    if (this.nativeTransport === CODEX_BACKEND) return { root: this.codexDirectory, host: '' };
    if (this.codexOwnerRoot) return { root: this.codexOwnerRoot, host: '' };
    const context = await this.cdp.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(this.threadId)}, 'context')`));
    return { root: context.cwd, host: context.host || '' };
  },

  async mentionQuery(q, cat, seq, trigger, query) {
    return this.codexMentionQuery(q, trigger === '/' ? '/' : '@', seq, query);
  },

  usageContext() {
    return codexContext(this.threadId);
  },

  accountUsage() {
    return this.readCodexAccount();
  },

  async typeDraft(text, mentions, { cdp, thread }) {
    if (!await cdp.evaluate(helpersCall(`setComposerDraft(${JSON.stringify(mentions?.length ? '' : text)}, ${JSON.stringify(thread)})`)))
      throw new Error('Codex 输入尚未就绪或已切换会话');
    if (mentions?.length) await this.typeWithCodexMentions(text, mentions);
  },

  async submitPrompt(now, busy, when, queued, mentions, receipt, files = []) {
    const binding = ConversationRef.capture(this), { cdp, key: sel, threadId: receiptThread } = binding;
    const token = this.sendNativeReceipt, source = cdp?.nativeWindow;
    const stillSelected = () => binding.isCurrent(this);
    const hasLocalFiles = mentions?.some(m => m.section === 'local-files');
    const before = await cdp.evaluate(helpersCall('codexSendState(true)'));
    const trace = currentTaskDiagnostic();
    if (trace) {
      diagnosticEvent('selection', { reason: 'native_window_writer', thread_id: receiptThread, window_id: this.windowId }, trace);
      diagnosticEvent('baseline', {
        reason: 'baseline_read', thread_id: receiptThread, observed_turn_id: before.lastTurn,
        baseline_message_ids: before.messages.map(row => row.id), baseline_queue_ids: before.queued.map(row => row.id),
      }, trace);
    }
    const expectedTurn = when === 'now' ? receipt?.expectedCodexTurnId || before.lastTurn : undefined;
    if (when === 'now' && (!busy || !expectedTurn || before.lastTurn !== expectedTurn))
      throw Object.assign(new Error('Codex 原生轮次已变化，追加未提交'), { outcomeUnknown: false });
    const hasAttachments = hasLocalFiles || before.hasDraftAttachments;
    if (before.payload == null) throw new Error('Codex 输入尚未就绪');
    const expected = (await serializedCodexPrompt(cdp, before.thread)).trim();
    if (!stillSelected() || before.thread !== (receiptThread || '')) throw new Error('会话已切换，消息未发送');
    markSendSubmitted();
    this.lastDraft = before.draft;
    queued = !!busy && (when === 'queue' || (!when && before.follow === 'queue'));
    const action = when === 'now' ? 'steer' : when === 'queue' ? 'queue' : '';
    if (source) {
      const operation = currentOperation();
      const trackClientId = !!(receipt?.requestId && before.thread && this.mcpCodexSend);
      const nativeRequestId = receipt ? trackClientId ? receipt.requestId : randomUUID() : '';
      const onNativeReceipt = this.onCodexReceipt;
      if (token) token.pending = true;
      let unregister;
      if (receipt) {
        const first = !before.thread ? (this.codexFirstSend = { binding }) : null;
        operation?.expectReceipt();
        const request = { requestId: nativeRequestId, trackClientId, thread: before.thread, expected, queueExpected: before.payload.trim(),
          action: queued ? 'queue' : busy ? 'steer' : 'send', afterTurn: before.lastTurn,
          beforeTurns: new Set(before.runs.map(row => row.id)),
          hasAttachments: !!hasAttachments,
          before: new Set(before.messages.map(row => row.id)), beforeQueues: new Set(before.queued.map(row => row.id)),
          ...(trace && { observe: details => diagnosticEvent('receipt', { native_request_id: nativeRequestId, ...details }, trace) }),
        };
        unregister = source.registerSend(request, (accepted, error, outcome) => {
          if (accepted) {
            if (onNativeReceipt && !accepted.queued && accepted.thread === before.thread && accepted.messageId)
              onNativeReceipt({ requestId: receipt.requestId, threadId: accepted.thread, messageId: accepted.messageId });
            if (token) {
              delete token.message;
              Object.assign(token, accepted, { pending: false });
            }
            const consumedUploadIds = consumePendingUploads(files, sel);
            if (!accepted.queued) rememberSessionMessage('codex', accepted.thread, Date.now());
            this.emit({ t: 'sent', ...receipt, ...accepted, consumedUploadIds, sel, sentAt: Date.now() });
            if (first && accepted.thread && !accepted.queued && stillSelected()) {
              const adopted = this.adoptCodexThread(accepted.thread);
              first.successor = ConversationRef.capture(this);
              adopted.catch(error => this.emit({ t: 'status', ok: false, msg: error.message }));
            }
          } else if (outcome) {
            if (token) token.message = error;
            this.emit({ t: 'sent', ...receipt, pending: true, message: error, sel });
            if (outcome === 'unknown') {
              operation?.releaseReceipt();
              operation?.finish();
            }
          } else this.emit({ t: 'sendFailed', requestId: receipt.requestId, message: error, sel });
        });
      }
      try {
        const submitted = await cdpRead.run(null, () => submitCodexNative({
          composer: { cdp, args: [action, true, nativeRequestId, before.thread, trackClientId, expectedTurn] },
        }));
        if (!submitted) throw new Error('Codex 提交入口当前不可用');
      } catch (error) {
        if (receipt && error.code === 'CDP_TRANSPORT') {
          if (token?.pending) token.message = error.message;
          return queued;
        }
        unregister?.();
        if (this.codexFirstSend?.binding === binding) this.codexFirstSend = null;
        operation?.releaseReceipt();
        if (token) token.pending = false;
        throw error;
      }
      return queued;
    }
    let submitted, transportError;
    try {
      submitted = await submitCodexNative({ composer: { cdp, args: [action, false, '', before.thread, false, expectedTurn] } });
    }
    catch (error) {
      if (error.code !== 'CDP_TRANSPORT') throw error;
      transportError = error.message;
    }
    if (!submitted && !transportError) throw new Error('Codex 提交入口当前不可用');
    const baseline = { thread: before.thread, messages: before.messages.map(({ id }) => ({ id })), queued: before.queued.map(({ id }) => ({ id })) };
    const accepted = await cdp.evaluate(helpersCall(`waitCodexReceipt(${JSON.stringify(baseline)}, ${JSON.stringify(expected)}, ${JSON.stringify(before.payload.trim())}, ${!!hasAttachments})`), { timeout: timing('codex_window_receipt_transport') }).catch(error => {
      cdpRead.getStore()?.throwIfAborted();
      return null;
    });
    if (accepted && stillSelected()) {
      queued = accepted.queued;
      if (token) Object.assign(token, accepted);
      if (busy && !queued) this.emit({ t: 'status', ok: true, msg: '已追加到当前任务' });
      return queued;
    }
    if (token) {
      token.pending = true;
      if (transportError) token.message = transportError;
    }
    return queued;
  },

  async fileAgentMarks(f, text, changes, diff) {
    const edits = new Map();
    for (const file of changes?.files || []) for (const hunk of (file.diff || '').split(/^@@[^\n]*\n/m)) {
      const diff = hunk.split('\n').filter(l => /^[ +\-]/.test(l) && !/^---|^\+\+\+/.test(l)).map(l => [l[0], l.slice(1)]);
      if (diff.length) edits.set(edits.size, { kind: 'edit', f: file.name, diff });
    }
    const marks = agentMarks(edits, f.path, text);
    if (marks) return { marks, markSource: 'agent', diff };
    return null;
  },

  async showSettings(requestId = 0) {
    return this.showCodexSettings('', requestId);
  },
};

export const methods = {
  async ensureCodexReady(target, needThread) {
    const operationDeadline = cdpRead.getStore()?.deadline || Infinity;
    let deadline = Math.min(operationDeadline, Date.now() + timing('codex_sidebar_ready'));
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
      let nextCmd = Date.now() + timing('codex_sidebar_retry');
      while (!pageOf(pages)?.chatWs && Date.now() < deadline) {
        if (this.pendingProject?.trust) return;
        await new Promise(r => setTimeout(r, timing('codex_sidebar_poll')));
        pages = await codexWindows(CODEX_CDP_URL, false, target.id);
        if (!IS_WIN && !pageOf(pages)?.chatWs && Date.now() >= nextCmd) {
          nextCmd = Date.now() + timing('codex_sidebar_retry');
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
    if (needThread) return this.waitCodexNewChatReady();
    const state = await this.cdp.evaluate(helpersCall('agentStartupState("codex", true)'), { timeout: Math.max(1, deadline - Date.now()) })
      || await this.waitFor('agentStartupState("codex", true)', Math.max(0, Math.ceil((deadline - Date.now()) / 120)));
    if (!state) throw new Error('项目已打开，但 Codex 会话数据尚未就绪');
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

withMentionLock,
async codexPermissionBinding() {
  const binding = ConversationRef.capture(this);
  const first = this.codexFirstSend;
  if (binding.threadId || !first?.binding.isCurrent(this)) return binding;
  await awaitCdpRead(binding.cdp?.nativeWindow?.readReceipts());
  const current = ConversationRef.capture(this);
  if (first.successor?.isCurrent(this) && current.threadId) return current;
  binding.assertCurrent(this);
  throw new Error('Codex 尚未确认新会话的首条消息，请稍后重新打开权限菜单');
},
async codexGoal(message) {
  const { action, requestId, sel, objective } = message, id = this.threadId;
  if (sel !== this.selectionKey()) return;
  const generation = this.sel;
  const report = result => { if (generation === this.sel && sel === this.selectionKey()) this.emit({ t: 'codexGoal', requestId, sel, action, ...result }); };
  try {
    if (!id) throw new Error('请先打开或新建一个 Codex 会话');
    if (!['read', 'set', 'pause', 'resume', 'clear'].includes(action)) throw new Error('未知的 Goal 操作');
    if (action === 'set' || action === 'resume') codexBackend.assertPhoneToolAccess(id, this.deviceId);
    if (action === 'set' && (typeof objective !== 'string' || !objective.trim() || objective.trim().length > 4000))
      throw new Error('请输入 1–4000 字的目标');
    const goal = await codexGoalRequest(this, id, action, message);
    if (goal && goal.threadId !== id) throw new Error('Codex 返回了其他会话的目标');
    report({ goal: goal || null, version: goalVersion(goal) });
  } catch (error) { report({ error: error.message }); }
},

// A virtualized Codex list unmounts older turns. Keep text we already read for this thread.
mergeCodexItems(chat) {
  if (this.app !== 'codex' || !chat?.items) return;
  const thread = chat.thread || '';
  if (thread && this.threadId && thread !== this.threadId) {
    this.latestThink = null;
    this.thinkTries = new Map();
    resetThinkingCaches(this);
  }
  if (thread) this.threadId = thread;
  if (!this.itemCache) this.itemCache = new Map();
  const prev = this.itemCache.get(thread) || [];
  const rows = new Map(prev.map(it => {
    if (it.capacity && it.b?.length) {
      const { b, actions, btnItem, ...notice } = it;
      return [it.i, notice];
    }
    return [it.i, it];
  }));
  const completed = new Map([...(prev.completeTurns || []), ...(chat._completeTurnIds || [])]);
  delete chat._completeTurnIds;
  const partial = new Set(prev.partialTurns || []);
  for (const turn of chat._completeTurns || []) partial.delete(turn);
  for (const turn of chat._partialTurns || []) partial.add(turn);
  delete chat._completeTurns; delete chat._partialTurns;
  let tailOrder = Math.max(0, ...prev.map(it => it.order || 0), ...chat.items.map(it => it.order || 0));
  if (chat.capacityPresent === false) {
    for (const [id, it] of rows) if (it.syntheticCapacity) rows.delete(id);
  }
  for (const [index, { buttonsRead, htmlRead, ...it }] of chat.items.entries()) {
    const old = rows.get(it.i);
    if (htmlRead === false && it.k === 'assistant' && old?.t === it.t && old.bodyFormat === 'html' && old.h) {
      it.h = old.h;
      it.bodyFormat = 'html';
    }
    if (!Number.isFinite(it.order)) it.order = Number.isFinite(old?.order) ? old.order : ++tailOrder;
    // A stored turn has no footer DOM; a mounted turn is authoritative, including removal.
    const retained = buttonsRead === false && it.k === 'assistant' && old?.k === 'assistant'
      && it.completed === true && old.completed === true && it.t === old.t
      ? (old.b || []).map((label, n) => ({ label, action: old.actions?.[n] || '' }))
        .filter(button => /^(Copy message|View changed files|View file changes|Undo|View changes|Fork chat from here)$/.test(button.label)) : [];
    const buttons = retained.length ? [
      ...(it.b || []).map((label, n) => ({ label, action: it.actions?.[n] || '' })),
      ...retained.filter(button => !it.b?.includes(button.label)),
    ] : [];
    const row = buttons.length ? { ...old, ...it, b: buttons.map(button => button.label), btnItem: it.btnItem || old.btnItem || old.i,
      ...(old.actions || it.actions ? { actions: buttons.map(button => button.action) } : {}) } : it;
    chat.items[index] = row;
    rows.set(it.i, row);
  }
  const capacity = chat.capacityPresent && chat.items.find(it => it.syntheticCapacity);
  if (capacity) for (const [id, it] of rows) {
    if (id === capacity.i || !it.b?.length) continue;
    const buttons = it.b.map((label, index) => ({ label, action: it.actions?.[index] || '' }))
      .filter(button => !/^(Retry|Try(?: again)?|重试|再试一次)$/i.test(button.label));
    if (buttons.length !== it.b.length) rows.set(id, { ...it, b: buttons.map(button => button.label),
      ...(it.actions ? { actions: buttons.map(button => button.action) } : {}) });
  }
  if ('historyBefore' in chat) {
    chat.earlier = !!chat._historyEarlier;
    delete chat._historyEarlier; delete chat._historyStart;
    if (!chat.busy) for (const item of chat.items) {
      if (item.k === 'thinking') item.live = false;
      if (item.k === 'tool' && !item.keep) item.done = true;
    }
    // Only completed bodies survive a selection change; current controls come from this read.
    const completedRows = [...rows.values()].filter(item => item.k === 'human'
      || item.k === 'assistant' && item.completed || item.k === 'thinking' && !item.live
      || item.k === 'tool' && item.done || item.k === 'notice' && !item.live)
      .sort((a, b) => a.order - b.order).slice(-400);
    this.itemCache.delete(thread);
    this.itemCache.set(thread, completedRows);
    if (this.itemCache.size > 12) this.itemCache.delete(this.itemCache.keys().next().value);
    return;
  }
  const ordered = [...rows.values()].sort((a, b) => a.order - b.order);
  const turns = [...new Set(ordered.map(it => Math.floor(it.order / 10000)))].slice(-32);
  const retained = ordered.filter(it => turns.includes(Math.floor(it.order / 10000)));
  const anchors = new Set(retained.filter(it => it.k === 'human' || it.syntheticCapacity));
  for (const turn of turns) {
    const final = retained.findLast(it => Math.floor(it.order / 10000) === turn && it.k === 'assistant' && it.completed);
    if (final) anchors.add(final);
  }
  const details = new Set(retained.filter(it => !anchors.has(it)).slice(-400));
  chat.items = retained.filter(it => {
    if (anchors.has(it) || details.has(it)) return true;
    partial.add(Math.floor(it.order / 10000)); return false;
  });
  chat.items.partialTurns = [...partial].filter(turn => turns.includes(turn));
  chat.items.completeTurns = [...completed].filter(([, turn]) => turns.includes(turn));
  chat.earlier = chat._historyEarlier || this.codexEarlier(chat.items, undefined, chat._historyStart);
  delete chat._historyEarlier; delete chat._historyStart;
  if (!chat.busy) chat.items.filter(it => it.k === 'thinking').forEach(it => { it.live = false; });
  if (!chat.busy) chat.items.filter(it => it.k === 'tool' && !it.keep).forEach(it => { it.done = true; });
  this.itemCache.set(thread, chat.items);
},

async selectCodexThread(convId, cdp = this.cdp) {
  this.prioritizeNavigationRead?.(cdp, cdp === this.cdp ? this.editorCdp : null);
  const deadline = cdpRead.getStore()?.deadline ?? Date.now() + 35000;
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new Error('Codex 会话导航超时，请重试');
    return ms;
  };
  const read = call => cdp.evaluate(helpersCall(call), { timeout: remaining() });
  const waitActive = (ms = 1800) => read(`codexWaitThread(${JSON.stringify(convId)}, ${Math.min(ms, remaining())})`);
  let opened = false, pos = null;
  do {
    opened = await read(`openCodexThread(${JSON.stringify(convId)})`);
    if (opened) break;
    pos = await read('codexRecentPoint()');
    if (pos) break;
    await awaitCdpRead(new Promise(r => setTimeout(r, Math.min(120, remaining()))));
  } while (Date.now() < deadline);
  if (!opened && !pos) throw new Error('Codex 会话导航尚未就绪，请稍后重试');
  if (opened) return waitActive(remaining());
  await this.tapCss(pos.x, pos.y, 'left', cdp);
  let point = null;
  for (let i = 0; i < 8 && !point; i++) {
    await awaitCdpRead(new Promise(r => setTimeout(r, Math.min(120, remaining()))));
    point = await read(`codexChatPoint(${JSON.stringify(convId)})`);
  }
  if (!point) {
    await read('closeCodexMenu()');
    return false;
  }
  await this.tapCss(point.x, point.y, 'left', cdp);
  if (await waitActive()) return true;
  await read('closeCodexMenu()');
  return false;
},

async adoptCodexThread(thread, statusMsg) {
  const switching = this.switchingThread;
  this.switchingThread = true;
  try {
    cdpRead.getStore()?.throwIfAborted();
    if (this.threadId !== (thread || '')) this.clearViewState();
    SessionBinding.commit(this, { threadId: thread || '', selectedThread: this.selectedThread === undefined ? undefined : thread || '' });
    const roots = await this.currentRoots();
    if (this.codexOwnerRoot) this.codexOwnerRoot = roots[0]?.root || '';
  } finally {
    this.switchingThread = switching;
  }
  this.publishThread(statusMsg);
  if (!switching && this.bindingReady) {
    await this.pollChat(true, true);
  }
},

codexEarlier(items, partial = items.partialTurns?.length > 0, start = 1) {
  if (partial) return true;
  const turns = [...new Set(items.map(it => Math.floor((it.order ?? Infinity) / 10000)))].sort((a, b) => a - b);
  return !turns.length || turns[0] !== start || turns.some((n, i) => !Number.isFinite(n) || (i > 0 && n !== turns[i - 1] + 1));
},

async waitCodexNewChatReady() {
  for (let i = 0; i < 120; i++) {
    if (this.pendingProject?.trust) return;
    if (await this.cdp.evaluate(helpersCall('codexNewPoint()'))) return true;
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('项目已打开，但 Codex 会话入口尚未就绪');
},

async newCodexChat() {
  if (!this.cdp) throw new Error('还没有连上 Codex');
  await this.cdp.evaluate(helpersCall('codexViewState(true)'));
  const before = await this.cdp.evaluate(helpersCall('codexThread()')) || '';
  const pos = await this.cdp.evaluate(helpersCall('codexNewPoint()'));
  if (!pos) throw new Error('这个窗口里没有新建对话');
  await this.tapCss(pos.x, pos.y);
  let thread = before;
  let turns = 1;
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, 150));
    const view = await this.cdp.evaluate(helpersCall('codexViewState()'));
    thread = view?.thread || '';
    turns = view?.turns ?? 1;
    if ((thread && thread !== before) || (!thread && turns === 0)) break;
  }
  if (thread === before && turns > 0) throw new Error('新建会话没有生效');
  await this.adoptCodexThread(thread === before ? '' : thread, '已新建会话');
},

async openCodexAgent(id, preferCurrentProject = false) {
  if (id.startsWith('win:')) {
    await this.attach({ id: 'codex', windowId: id.slice(4), threadId: '' });
    this.emit({ t: 'status', ok: true, msg: '已切换窗口' });
    return;
  }
  if (id.startsWith('new:')) {
    const { windowId: pageId, id: requestedRoot } = parseAgentRef(id);
    const page = (await codexWindows(CODEX_CDP_URL)).find(p => p.pageId === pageId);
    const root = requestedRoot || windowRoots(page?.rawTitle || '', 'codex')[0]?.root;
    if (!root) throw new Error('无法确认新会话所属项目，请刷新项目与会话列表');
    return this.useProject(root, true);
  }
  const match = /^thread:([^:]+):(.+)$/.exec(id || '');
  if (!match) throw new Error('这条会话已经不在列表里');
  const convId = match[2];
  const own = match[1] === this.codexPageId;
  const page = own ? null : (await codexWindows(CODEX_CDP_URL, false, match[1]))[0];
  const source = page?.chatWs ? new Cdp(page.chatWs) : this.cdp;
  let context;
  try {
    if (source !== this.cdp) await source.connect();
    context = await source.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(convId)}, 'context')`));
  } finally { if (source !== this.cdp) source.close(); }
  const workspace = context?.cwd, host = context?.host || '';
  if (preferCurrentProject && workspace && this.projectMatches(await editorRoots(this.editorCdp, 'codex'), workspace, host)) {
    if (!await this.selectCodexThread(convId)) throw new Error('没有找到所选会话');
    await this.adoptCodexThread(convId, '已切换会话');
    return;
  }
  if (workspace && !host) {
    return this.useProject(workspace, false, convId, '', match[1]);
  }
  if (host) {
    const page = (await codexWindows(CODEX_CDP_URL, false, match[1]))[0];
    if (!page) throw new Error('所选会话窗口已经关闭');
    const state = await this.projectWindowState({ ...page, id: page.pageId });
    if (state.busy && state.thread !== convId) throw new Error('目标远程窗口正在运行，请先在电脑上为目标会话打开独立窗口');
    const switching = this.switchingThread, previousCdp = this.cdp;
    this.switchingThread = true;
    this.bindingReady = false;
    try {
      if (page.pageId !== this.codexPageId) await this.openBound({ id: 'codex', app: 'codex', title: page.rawTitle, ws: page.ws, port: CODEX_CDP_URL },
        page.ws, page.chatWs, { windowId: page.pageId, threadId: convId, deferred: true });
      if (await this.checkProjectTrust({ threadId: convId })) return;
      if (!await this.selectCodexThread(convId)) throw new Error('没有找到所选会话');
      await this.adoptCodexThread(convId, '已切换会话');
      this.bindingReady = true;
    } finally {
      if (switching) this.switchingThread = switching;
      else await this.resumeProjectSwitch(previousCdp);
    }
    return;
  }
  throw new Error('无法确认会话所属项目，请刷新项目与会话列表');
},

async codexPageForThread(pages, threadId) {
  const settled = await Promise.allSettled(pages.filter(p => p.chatWs).map(async page => {
    const cdp = new Cdp(page.chatWs);
    try {
      await cdp.connect();
      const state = await cdp.evaluate(helpersCall('agentState()'));
      const rows = await cdp.evaluate(helpersCall('codexChatRows(true)'));
      const row = rows.find(r => r.id === threadId);
      return { page, active: state?.thread === threadId, inWorkspace: !!row && (!row.workspace || state?.roots?.some(root => samePath(root, row.workspace, !row.host))) };
    } finally { cdp.close(); }
  }));
  const matches = settled.filter(s => s.status === 'fulfilled').map(s => s.value);
  return matches.find(m => m.active && m.inWorkspace)?.page || matches.find(m => m.inWorkspace)?.page || null;
},

async probeCodex(page) {
  if (!page?.chatWs && page?.pageId !== this.codexPageId) return null;
  const source = !this.fusionBinding && nativeWindowAt(page.chatWs);
  if (source?.snapshot) return (await source.read()).states.find(state => state.thread === source.snapshot.chat?.thread) || null;
  if (page.pageId === this.codexPageId && this.cdp) {
    try { return await this.cdp.evaluate(helpersCall('agentState()')); } catch { return null; }
  }
  if (!page.chatWs) return null;
  const cdp = new Cdp(page.chatWs);
  try {
    await cdp.connect();
    return await cdp.evaluate(helpersCall('agentState()'));
  } catch {
    return null;
  } finally {
    try { cdp.close(); } catch {}
  }
},

rememberCodexRoots(rows) {
  if (!this.codexRoots) this.codexRoots = new Map();
  for (const row of rows || []) {
    if (row?.id && row.workspace) {
      this.codexRoots.set(row.id, row.workspace);
      const id = JSON.stringify([computerId(), 'codex', row.host || '', row.id]);
      const project = fusionProject(row.workspace, row.host || '');
      if (project) conversationProjects[id] = { project, originProject: conversationProjects[id]?.originProject || project };
    }
  }
  saveState({ conversationProjects });
},

async codexThreadRows(cdp = this.cdp) {
  const pos = await cdp.evaluate(helpersCall('codexRecentPoint(true)'));
  if (!pos) return [];
  let rows = [];
  for (let i = 0; i < 8 && !rows.length; i++) {
    await new Promise(r => setTimeout(r, 120));
    rows = await cdp.evaluate(helpersCall('codexChatRows()')) || [];
  }
  const recent = await cdp.evaluate(helpersCall('codexChatRows(true)')) || [];
  await cdp.evaluate(helpersCall('closeCodexMenu()'));
  const merged = new Map(recent.map(row => [row.id, row]));
  for (const row of rows) merged.set(row.id, { ...merged.get(row.id), ...row });
  return [...merged.values()];
},

withCodexSettings,
showCodexSettings,
saveCodexInstructions,
closeCodexSettings,

async readCodexAccount() {
  const cdp = this.cdp, sel = this.sel;
  const publish = metadata => { if (this.liveRead(cdp, sel)) publishCodexAccount(this, metadata); };
  const readDesktop = () => cdp.evaluate(helpersCall('refreshCodexUsage(false)'), { timeout: 8500 });
  let failure;
  try {
    const data = await adapter.readCodexUsage(cdp, publish);
    if (!data.missing || !data.account) return data;
    failure = new Error(data.detail);
  } catch (error) { failure = error; }
  cdpRead.getStore()?.throwIfAborted();
  if (!this.liveRead(cdp, sel)) return;
  const account = await readDesktop().catch(() => null);
  cdpRead.getStore()?.throwIfAborted();
  if (!chatGptAccountIdentified(account)) throw failure;
  const data = await backendCodexUsage(() => {}, account);
  if (!sameChatGptAccount(account, await readDesktop())) throw new Error('Codex 桌面账号已切换，请重新读取额度');
  publish(codexAccountMetadata(account));
  return data;
},

async codexPrompt() {
  const text = await this.cdp.evaluate(helpersCall('codexPromptText()'));
  return typeof text === 'string' ? text : '';
},

async codexFocusPrompt() {
  if (!await this.cdp.evaluate(FOCUS_COMPOSER)) throw new Error('没找到 Codex 的输入框');
  const pos = await this.cdp.evaluate(helpersCall('codexPromptPoint()'));
  if (pos) await this.tapCss(pos.x, pos.y);
},

async codexRestorePrompt(before) {
  let now = await this.codexPrompt();
  if (now === before) return;
  await this.closeMenus();
  await new Promise(r => setTimeout(r, 120));
  now = await this.codexPrompt();
  if (now === before) return;
  if (before && now.startsWith(before)) {
    const extra = now.slice(before.length);
    for (let i = 0; i < extra.length; i++) await this.key('Backspace');
    if (await this.codexPrompt() === before) return;
  }
  if (!before) {
    await this.cdp.evaluate(helpersCall('codexSelectPrompt()'));
    await this.key('Backspace');
    await new Promise(r => setTimeout(r, 80));
  }
},

async codexMentionSettle(seq) {
  let last = '', rows = [];
  for (let i = 0; i < 16; i++) {
    if (seq != null && this.mentionSeq !== seq) return null;
    await new Promise(r => setTimeout(r, 140));
    if (seq != null && this.mentionSeq !== seq) return null;
    rows = await this.cdp.evaluate(helpersCall('codexMentionRows()')) || [];
    if (seq != null && this.mentionSeq !== seq) return null;
    const sig = JSON.stringify(rows.map(r => [r.section, r.key, r.label]));
    if (rows.length && sig === last && i >= 2) break;
    last = sig;
  }
  return rows;
},

mentionPayload(rows) {
  return rows.slice(0, 40).map(r => ({ label: r.label, sub: r.sub || '', key: r.key || '', section: r.section || '' }));
},

async codexMentionQuery(q, trigger, seq, query) {
  const out = await this.withMentionLock(seq, async () => {
    if (this.mentionSeq !== seq) return null;
    return this.withComposerQuery(query, async () => {
      await this.cdp.send('Input.insertText', { text: trigger + String(q || '') });
      return this.codexMentionSettle(seq);
    });
  }).catch(e => { this.emit({ t: 'status', ok: false, msg: e.message }); return null; });
  if (out && this.mentionSeq === seq) {
    const rows = this.mentionPayload(out);
    if (trigger === '/' && 'goal'.startsWith(String(q || '').toLowerCase())) {
      const index = rows.findIndex(row => row.section === 'commands' && (row.key === 'goal' || /^goal$/i.test(row.label)));
      if (index < 0) rows.unshift(goalCommand);
      else rows[index] = goalCommand;
    }
    this.emit({ t: 'mentions', sel: this.selectionKey(), seq, q, trigger, rows });
  }
},

async codexOpenMention(trigger, q) {
  await this.codexFocusPrompt();
  await this.cdp.send('Input.insertText', { text: trigger + String(q || '') });
  return this.codexMentionSettle();
},

async codexPick(msg) {
  if (this.app !== 'codex') return;
  const trigger = msg.section === 'commands' || msg.section === 'Skills' ? '/' : '@';
  const parentQ = String(msg.parentQ || msg.q || '').slice(0, 60);
  return this.withMentionLock(null, () => this.withComposerQuery(msg, async () => {
    await this.cdp.send('Input.insertText', { text: trigger + parentQ });
    let rows = await this.codexMentionSettle();
    if (msg.parentKey) {
      const parent = rows.find(r => r.key === msg.parentKey) || rows.find(r => r.label === msg.parentLabel) || rows.find(r => msg.parentLabel && r.label.startsWith(msg.parentLabel));
      if (!parent) throw new Error('电脑上的菜单里没有上一级');
      await this.tapCss(parent.x, parent.y);
      await new Promise(r => setTimeout(r, 350));
      rows = await this.codexMentionSettle();
    }
    const hit = rows.find(r => msg.key && r.key === msg.key) || rows.find(r => r.label === msg.label) || rows.find(r => msg.label && (r.label === msg.label || r.label.startsWith(msg.label)));
    if (!hit) throw new Error('电脑上的菜单里没有这一项');
    await this.tapCss(hit.x, hit.y);
    await new Promise(r => setTimeout(r, 400));
    const dialog = await this.cdp.evaluate(`(() => { const doc = document.getElementById('active-frame')?.contentDocument || document; return [...doc.querySelectorAll('[role=dialog]')].some(e => e.getBoundingClientRect().height > 40); })()`);
    if (dialog) {
      this.emit({ t: 'status', ok: true, msg: '请在请求卡片中确认' });
      this.refreshSoon(300);
      return;
    }
    const next = await this.cdp.evaluate(helpersCall('codexMentionRows()')) || [];
    const branched = next.length && !next.some(r => r.key === hit.key && r.label === hit.label);
    if (branched) {
      this.emit({
        t: 'mentions', sel: this.selectionKey(), seq: Number(msg.seq) || 0, submenu: true, q: '',
        parent: { key: hit.key, label: hit.label, q: parentQ, section: hit.section || msg.section || '' },
        rows: this.mentionPayload(next),
      });
      return;
    }
    this.emit({ t: 'status', ok: true, msg: `已执行 ${hit.label.split('\n')[0]}` });
    this.refreshSoon(300);
  }));
},

async codexSkillList() {
  const rows = await this.withMentionLock(null, async () => {
    await this.codexFocusPrompt();
    const before = await this.codexPrompt();
    try {
      // Opening the native menu loads skills even after its query cache has expired.
      await this.codexOpenMention('/', '');
      return await this.cdp.evaluate(helpersCall('codexSkills()'));
    } finally { await this.codexRestorePrompt(before); }
  });
  this.emit({ t: 'codexSkills', rows });
},

async codexTogglePlan() {
  const before = (await this.cdp.evaluate(helpersCall('codexFacts()')))?.view?.plan;
  await this.codexPick({ section: 'commands', key: 'plan-mode', label: 'Plan mode', q: '', text: await this.codexPrompt(), start: 0, caret: 0 });
  const after = (await this.cdp.evaluate(helpersCall('codexFacts()')))?.view?.plan;
  if (after === before) throw new Error('Plan 模式没有跟着电脑变化');
  this.emit({ t: 'status', ok: true, msg: after ? '已打开 Plan' : '已关闭 Plan' });
},

async codexToggleIde() {
  const before = (await this.cdp.evaluate(helpersCall('codexFacts()')))?.view?.ide?.on;
  await this.codexPick({ section: 'commands', label: 'IDE context', q: 'ide', text: await this.codexPrompt(), start: 0, caret: 0 });
  let after = before;
  for (let i = 0; i < 12 && after === before; i++) {
    await new Promise(r => setTimeout(r, 150));
    after = (await this.cdp.evaluate(helpersCall('codexFacts()')))?.view?.ide?.on;
  }
  if (after === before) throw new Error('IDE 上下文没有切换成功');
  this.emit({ t: 'status', ok: true, msg: after ? 'IDE 上下文已打开' : 'IDE 上下文已关闭' });
},

async codexRunMenu() {
  const items = await readCodexMenu(this, 'run') || [];
  await this.closeMenus();
  this.emit({ t: 'menu', kind: 'codex-run', items: items.filter(it => /^(Local|Cloud|Worktree|Connect Codex web)\b/.test(it.label)).map(it => ({ label: it.label, checked: false })) });
},

async codexRunPick(label) {
  const hit = await readCodexMenu(this, 'run', items => items.find(it => it.label === label));
  if (!hit) { await this.closeMenus(); throw new Error(`没找到执行位置：${label}`); }
  await this.tapCss(hit.x, hit.y);
  await new Promise(r => setTimeout(r, 300));
  const run = (await this.cdp.evaluate(helpersCall('codexFacts()')))?.view?.run || '';
  this.emit({ t: 'status', ok: true, msg: run ? `执行位置：${run}` : `已选择 ${label}` });
  this.refreshSoon(300);
},

async codexChatMenu() {
  const items = await readCodexMenu(this, 'actions') || [];
  await this.closeMenus();
  this.emit({ t: 'menu', kind: 'codex-chat', items: items.map(it => ({ label: it.label, checked: false })) });
},

async codexChatPick(label, name) {
  const hit = await readCodexMenu(this, 'actions', items => items.find(it => it.label === label));
  if (!hit) { await this.key('Escape'); throw new Error(`没找到会话操作：${label}`); }
  const thread = await this.cdp.evaluate(helpersCall('codexThread()'));
  await this.tapCss(hit.x, hit.y);
  await new Promise(r => setTimeout(r, 300));
  if (label === 'Rename' && name) {
    const opened = await this.cdp.evaluate(`(() => {
      const doc = document.getElementById('active-frame')?.contentDocument || document;
      const input = [...doc.querySelectorAll('input, textarea')].find(e => e.getBoundingClientRect().height > 8);
      if (!input) return false;
      input.focus();
      input.select?.();
      return true;
    })()`);
    if (!opened) throw new Error('重命名输入框没有出现');
    await this.typeText(String(name).slice(0, 80));
    await this.key('Enter');
  }
  this.emit({ t: 'status', ok: true, msg: `已执行 ${label}` });
  const now = await this.cdp.evaluate(helpersCall('codexThread()'));
  if (now && now !== thread) await this.adoptCodexThread(now);
  this.refreshSoon(300);
  setTimeout(() => this.listAgents().catch(() => {}), 400);
},

async codexRenameThread(agentId, name) {
  if (this.app !== 'codex') throw new Error('只有 Codex 会话可以重命名');
  const next = String(name || '').trim().slice(0, 80);
  if (!next) throw new Error('会话名称不能为空');
  const match = /^thread:([^:]+):(.+)$/.exec(String(agentId || ''));
  if (!match) throw new Error('这条会话不能重命名');
  const pageId = match[1], convId = match[2];
  const page = (await codexWindows(CODEX_CDP_URL)).find(p => p.pageId === pageId);
  if (!page?.chatWs) throw new Error('这个窗口已经关闭');
  const own = pageId === this.codexPageId && this.cdp;
  const cdp = own ? this.cdp : new Cdp(page.chatWs);
  let beforeThread = '', failure;
  try {
    if (!own) await cdp.connect();
    beforeThread = await cdp.evaluate(helpersCall('codexThread()')) || '';
    if (beforeThread !== convId && !await this.selectCodexThread(convId, cdp)) throw new Error('没有找到这个会话');
    const pos = await cdp.evaluate(helpersCall(`codexButtonPoint('actions')`));
    if (!pos) throw new Error('当前会话没有操作菜单');
    await this.tapCss(pos.x, pos.y, 'left', cdp);
    let hit = null;
    for (let i = 0; i < 10 && !hit; i++) {
      await new Promise(r => setTimeout(r, 120));
      hit = (await cdp.evaluate(helpersCall('codexRunItems()')) || []).find(it => /^Rename(?: chat)?$/i.test(String(it.label || '').replace(/\s+/g, ' ').trim()));
    }
    if (!hit) { await cdp.evaluate(helpersCall('closeCodexMenu()')); throw new Error('没有找到重命名入口'); }
    await this.tapCss(hit.x, hit.y, 'left', cdp);
    const opened = await cdp.evaluate(`(() => {
      const doc = document.getElementById('active-frame')?.contentDocument || document;
      const input = [...doc.querySelectorAll('input, textarea')].find(e => e.getBoundingClientRect().height > 8);
      if (!input) return false;
      input.focus(); input.select?.(); return true;
    })()`);
    if (!opened) throw new Error('重命名输入框没有出现');
    await this.typeText(next, cdp);
    await this.key('Enter', { cdp });
    let renamed = false;
    for (let i = 0; i < 20 && !renamed; i++) {
      await new Promise(r => setTimeout(r, 150));
      const rows = await this.codexThreadRows(cdp).catch(() => []);
      renamed = rows.some(row => row.id === convId && String(row.title || '').trim() === next);
    }
    if (!renamed) throw new Error('桌面端未确认会话名称已更新');
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await cdpRead.run(null, async () => {
        if (beforeThread && beforeThread !== convId && !await this.selectCodexThread(beforeThread, cdp)) throw new Error('未能恢复原会话');
        if (own) { this.lastChatAt = 0; await this.pollChat(); }
      });
    } catch (error) {
      if (failure) throw new AggregateError([failure, error], failure.message);
      throw error;
    } finally {
      if (!own) { try { cdp.close(); } catch {} }
    }
  }
  await this.listAgents();
  publishSessionChange('codex', convId, { action: 'rename', title: next });
  this.emit({ t: 'status', ok: true, msg: '已重命名会话' });
},

async codexArchiveThread(agentId, requiredAction = '') {
  if (this.app !== 'codex') throw new Error('只有 Codex 会话可以这样移除');
  const match = /^thread:([^:]+):(.+)$/.exec(String(agentId || ''));
  if (!match) throw new Error('这条会话不能移除');
  const pageId = match[1], convId = match[2];
  const pages = await codexWindows(CODEX_CDP_URL);
  const page = pages.find(p => p.pageId === pageId);
  if (!page?.chatWs) throw new Error('这个窗口已经关闭');
  const own = pageId === this.codexPageId && this.cdp;
  const cdp = own ? this.cdp : new Cdp(page.chatWs);
  const wasCurrent = !!own && this.threadId === convId;
  try {
    if (!own) await cdp.connect();
    const beforeThread = await cdp.evaluate(helpersCall('codexThread()')) || '';
    const pos = await cdp.evaluate(helpersCall('codexRecentPoint(true)'));
    if (!pos) throw new Error('没有找到会话列表');
    let target = null;
    for (let i = 0; i < 8 && !target; i++) {
      await new Promise(r => setTimeout(r, 120));
      target = await cdp.evaluate(helpersCall(`codexArchiveTarget(${JSON.stringify(convId)}, ${JSON.stringify(requiredAction)})`));
    }
    if (!target?.action) {
      await cdp.evaluate(helpersCall('closeCodexMenu()'));
      if (requiredAction) return false;
      throw new Error(target ? '这个会话没有归档或删除入口' : '没有找到这个会话');
    }
    const archiveContext = target.action === 'Archive chat'
      ? await cdp.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(convId)}, 'context')`)) : null;
    await this.tapCss(target.x, target.y, 'left', cdp);
    let removed = false;
    for (let i = 0; i < 60 && !removed; i++) {
      await new Promise(r => setTimeout(r, 150));
      const confirm = await cdp.evaluate(helpersCall(`codexArchiveConfirm(${JSON.stringify(convId)})`));
      if (confirm) await this.tapCss(confirm.x, confirm.y, 'left', cdp);
      removed = archiveContext
        ? (await cdp.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(convId)}, 'cleanup')`, archiveContext))).archived === true
        : await cdp.evaluate(helpersCall(`codexArchiveDone(${JSON.stringify(convId)}, ${JSON.stringify(target.action)})`));
    }
    await cdp.evaluate(helpersCall('closeCodexMenu()'));
    if (!removed) throw new Error('桌面端尚未确认删除或归档完成');
    const afterThread = await cdp.evaluate(helpersCall('codexThread()')) || '';
    if (!wasCurrent && afterThread && beforeThread && afterThread !== beforeThread) {
      const phoneThread = this.threadId;
      const saved = this.cdp;
      this.cdp = cdp;
      try { if (!await this.selectCodexThread(beforeThread) && own) this.threadId = afterThread; }
      finally { this.cdp = saved; if (!own) this.threadId = phoneThread; }
    } else if (wasCurrent) {
      this.threadId = afterThread;
      await this.currentRoots();
      this.publishThread();
      this.lastChatAt = 0;
      await this.pollChat();
    }
    await this.listAgents();
    if (target.action === 'Delete chat') removeLibrarySession('codex', convId);
    publishSessionChange('codex', convId, { action: target.action === 'Delete chat' ? 'delete' : 'archive' });
    this.emit({ t: 'codexArchived', id: agentId, action: target.action });
    this.emit({ t: 'status', ok: true, msg: target.action === 'Delete chat' ? '已删除' : '已归档' });
    if (requiredAction) return true;
  } catch (e) {
    await this.listAgents().catch(() => {});
    throw e;
  } finally {
    if (!own) { try { cdp.close(); } catch {} }
  }
},

async insertCodexMention(m, before) {
  if (m.section === 'local-files') return this.cdp.evaluate(helpersCall(`codexAddFiles(${JSON.stringify([m.path])})`));
  const trigger = m.trigger === '/' ? '/' : '@';
  const typed = trigger + (m.q || m.label);
  await this.cdp.send('Input.insertText', { text: typed });
  const rows = await this.codexMentionSettle();
  const hit = rows.find(r => m.key && r.key === m.key) || rows.find(r => r.label === m.label) || rows.find(r => m.label && r.label.startsWith(m.label));
  if (!hit) { await this.codexRestorePrompt(before); return false; }
  await this.tapCss(hit.x, hit.y);
  await new Promise(r => setTimeout(r, 250));
  return true;
},

async typeWithCodexMentions(text, mentions) {
  return this.typeWithNativeMentions(text, mentions, async mention => this.insertCodexMention(mention, await this.codexPrompt()));
}
};

async function answerWindowRequest(m) {
  const binding = ConversationRef.capture(this);
  const call = method => nativeWindow(binding.cdp).composerCall(method, { app: 'codex', threadId: binding.threadId });
  let result;
  if (m.field != null) {
    if (!await call(`codexRequestField(${JSON.stringify(String(m.id))}, ${Number(m.field)}, ${JSON.stringify(String(m.value || ''))})`)) throw new Error('请求输入框已不存在');
  } else {
    result = await answerCodexNative({ call, args: [String(m.id), Number(m.n), m.fields || [], m.advance === true] });
    if (!result) {
      const pos = await binding.cdp.evaluate(helpersCall(`codexRequestTarget(${JSON.stringify(String(m.id))}, ${Number(m.n)})`));
      if (!pos) throw new Error('请求已经处理或不存在');
      binding.assertCurrent(this);
      await this.tapCss(pos.x, pos.y);
      binding.assertCurrent(this);
      const requestStillPending = await call(`codexRequestData().some(r => r.id === ${JSON.stringify(String(m.id))})`);
      if (requestStillPending) throw Object.assign(new Error('Codex 尚未确认收到回答，请核对原生请求'), { outcomeUnknown: true });
      result = true;
    }
  }
  this.pollChat(true).catch(() => {});
  return result;
}

export const nativeCapabilities = {
  window: {
    composer: {
      prepareSubmit: cdp => cdp.evaluate(helpersCall('codexViewState(true)')),
      focusDraft: (cdp, thread) => cdp.evaluate(`(() => {
        const h = ${PAGE_SRC};
        if (h.codexPromptText(${JSON.stringify(thread || '')}) == null) return { wrongThread: true };
        const focused = ${FOCUS_COMPOSER};
        return { focused, busy: h.agentState()?.busy, draft: h.composerDraft() };
      })()`),
      cleanFailedDraft(cdp, thread, mentions) {
        if (mentions?.some(m => m.section === 'local-files'))
          return cdp.evaluate(helpersCall(`codexClearDraftAttachments(${JSON.stringify(thread || '')})`)).catch(() => false);
      },
      typeDraft: adapter.typeDraft,
      submitPrompt: adapter.submitPrompt,
    },
    actions: {
      stop(m) {
        return stopWindowThread.call(this, m, (cdp, source, id) => cancelCodexNative({ id,
          call: source ? code => source.composerCall(code, { app: 'codex', threadId: id })
            : code => cdp.evaluate(helpersCall(code)),
        }));
      },
      question: answerComposerQuestion, codexRequest: answerWindowRequest,
      toolDetails: backendRoutes.toolDetails },
    queue: windowQueue,
  },
  backend: { routes: backendRoutes, actions: { sendMessage: adapter.sendBackendMessage } },
};
