import { agentDefinitions } from '../../../agents/definitions.mjs';
import { ConversationRef } from '../../../session/binding.mjs';
import { bindConnectionDelivery } from '../../../session/connection-view.mjs';
import { parseAgentRef } from '../../../../lib/shared-rules.mjs';
import { Cdp, cdpRead, awaitCdpRead } from '../../../cdp.mjs';
import { IS_WIN, samePath, localFilePath } from '../../../../lib/platform.mjs';
import { codexSidebarSockets } from '../window/discovery.mjs';
import { CODEX_CDP_URL } from '../../../config.mjs';
import { refreshSidebarCatalog } from '../window/catalog.mjs';
import { publishSessionChange, readLibrary, rememberSessionMessage, rememberSessionStatuses } from '../../../../lib/session-library.mjs';
import { bindOperation, currentOperation } from '../../../operations.mjs';
import { markSendSubmitted } from '../../../ws/send-lifecycle.mjs';
import { diagnosticEvent } from '../../../agent/task-diagnostics.mjs';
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
import { randomUUID } from 'node:crypto';
import { backendCodexUsage, codexAccountMetadata, publishCodexAccount } from './account-usage.mjs';
import { answerCodexNative, cancelCodexNative, submitCodexNative } from '../operations.mjs';
import { defaultCodexModelEffort, readCodexModelMenu, pickCodexModelMenu } from './model-settings.mjs';
import { readCodexSettings, saveCodexSetting } from './config-settings.mjs';

export const capabilities = agentDefinitions.codex.ui.capabilities;
const goalCommand = { key: 'goal', label: 'Goal', sub: '设置或查看当前会话的目标', section: 'commands' };
const permissionModes = ['Ask for approval', 'Approve for me', 'Full access'];
const permissionItems = current => permissionModes.map(label => ({ label, checked: current === label }));

const goalVersion = goal => goal ? JSON.stringify([goal.updatedAt, goal.status, goal.objective]) : '';

async function codexGoalRequest(session, id, action, message) {
  const request = (method, params = {}) => codexBackend.client.request('thread/goal/' + method, { ...params, threadId: id });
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
  await codexBackend.client.connect();
  const update = async thread => {
    const goal = await change(thread);
    codexBackend.goals.set(id, goal || null);
    codexBackend.changed(id);
    return goal;
  };
  if (action === 'read') {
    const native = await codexBackend.readNativeMetadata(id);
    if (!samePath(native.cwd, session.nativeProject)) throw new Error('Codex 原生会话项目已变化');
    return update();
  }
  return codexBackend.withWriter(id, update, { deferGoalContinuation: true, resumeProject: session.nativeProject });
}

function backendAgentRows(s) {
  return [...codexBackend.records.values()].filter(row => {
    const saved = readLibrary().codex?.[row.id];
    return !saved?.archived && !saved?.deleted;
  }).map(row => ({ id: `thread:${CODEX_BACKEND}:${row.id}`,
    title: row.title, workspace: row.cwd, window: path.basename(row.cwd), group: '', lastUsed: row.updatedAt * 1000,
    current: row.id === s.threadId,
    running: (!codexBackend.threads.get(row.id)?.disconnected && (codexBackend.threads.get(row.id)?.turns.some(turn => turn.status === 'inProgress') || false)) }));
}

async function backendSkills(s) {
  const { data } = await codexBackend.client.request('skills/list', { cwds: [s.nativeProject] });
  return data.flatMap(entry => entry.skills.filter(skill => skill.enabled).map(skill => ({ label: skill.name,
    sub: skill.shortDescription || skill.description, key: skill.path, path: skill.path, section: 'Skills' })));
}

function backendAttached(s, initial = false) {
  const phoneControl = codexBackend.phoneControl(s.threadId);
  s.emit({ t: 'attached', id: 'codex', app: 'codex', title: 'Codex', appName: 'Codex',
    windowId: CODEX_BACKEND, threadId: s.threadId, project: path.basename(s.nativeProject),
    sel: s.selectionKey(), ready: true, initial,
    codexAccount: s.codexAccount, capabilities: { ...capabilities, extraActions: false },
    ...(phoneControl ? { phoneControl: { id: phoneControl.id, title: phoneControl.title } } : {}) });
}

function backendPublish(s, sent) {
  if (!codexBackend.owns(s.threadId) || !codexBackend.threads.has(s.threadId)) return false;
  const chat = codexBackend.chat(s.threadId, s.codexHistoryLimit || 60, undefined, s.expandedTools || new Set());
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

function backendCommands() {
  return [
    ['compact', 'Compact', '压缩当前会话上下文'], ['plan', 'Plan', '切换计划模式'],
    ['model', 'Model', '选择模型'], ['permissions', 'Permissions', '选择权限模式'], ['skills', 'Skills', '查看技能'],
  ].map(([key, label, sub]) => ({ key, label, sub, section: 'commands' })).concat(goalCommand);
}

async function syncCodexCatalog() {
  // Refresh the extension directory only. RA conversations stay on App Server.
  const sockets = await codexSidebarSockets(CODEX_CDP_URL);
  await Promise.all(sockets.map(async socket => {
    const cdp = new Cdp(socket);
    try {
      await cdp.connect();
      await cdp.evaluate(refreshSidebarCatalog());
    } finally { cdp.close(); }
  }));
}

codexBackend.on('catalogChanged', id => {
  if (codexBackend.phoneControl(id)) return;
  syncCodexCatalog().catch(error => console.error('Codex 桌面会话列表同步失败:', error.message));
});

async function bindBackend(s, req) {
  const origin = ConversationRef.capture(s);
  if (req.project?.host) throw new Error('请选择目标机器的 Remote Agent 打开该项目');
  let directory = req.project?.root ? safeHomePath(req.project.root).real
    : req.threadId ? null : safeHomePath(s.nativeProject || os.homedir()).real;
  if (!req.threadId && !req.newSession) await codexBackend.refreshDirectory().catch(() => {});
  const id = req.threadId || (!req.newSession && [...codexBackend.records.values()].filter(row => {
    const saved = readLibrary().codex?.[row.id];
    return !saved?.archived && !saved?.deleted && !row.phoneControl && samePath(path.resolve(localFilePath(row.cwd)), directory);
  })
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))[0]?.id);
  if (id && codexBackend.hasWriter(id) && !codexBackend.owns(id)) await awaitCdpRead(codexBackend.discoverThread(id));
  const thread = await awaitCdpRead(id ? codexBackend.read(id) : codexBackend.create(directory));
  if (id && !codexBackend.owns(id)) await awaitCdpRead(codexBackend.discoverThread(id)).catch(() => null);
  const account = codexBackend.cachedAccount();
  directory = safeHomePath(directory || thread.cwd).real;
  if (!samePath(path.resolve(localFilePath(thread.cwd)), directory)) throw new Error('Codex 会话不属于所选项目');
  origin.assertCurrent(s);
  s.replaceBinding({ app: 'codex', targetId: 'codex', nativeTransport: CODEX_BACKEND, windowId: CODEX_BACKEND,
    nativeProject: localFilePath(thread.cwd), threadId: thread.id, selectedThread: thread.id,
    bindingReady: true, selectionHome: false });
  diagnosticEvent('selection', { reason: codexBackend.hasWriter(thread.id) ? 'app_server_writer' : 'app_server_directory',
    thread_id: thread.id, window_id: CODEX_BACKEND });
  s.codexHistoryLimit = 60;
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
  settings(m) { return readCodexSettings.call(this, m); },
  codexInstructions(m) { return saveCodexSetting.call(this, { ...m, id: 'developer_instructions', value: m.text }); },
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
    const binding = ConversationRef.capture(this);
    await codexBackend.refreshDirectory();
    binding.assertCurrent(this);
    const list = backendAgentRows(this);
    list.unshift({ id: 'new:backend:' + encodeURIComponent(this.nativeProject), title: '＋ 新建会话', workspace: this.nativeProject, ui: true });
    this.emit({ t: 'agents', app: 'codex', sel: binding.key, silent: m.silent === true, list });
  },
  async openAgent(m) {
    const { kind, id } = parseAgentRef(m.id);
    if (kind === 'new') return bindBackend(this, { project: { root: id }, newSession: true });
    return bindBackend(this, { threadId: id });
  },
  newProjectChat() { return bindBackend(this, { project: { root: this.nativeProject }, newSession: true }); },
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
  draft(m) {
    if ((m.draftEpoch || '') !== (this.draftEpoch || '')) return;
    const read = m.text === undefined;
    this.draftRevision = m.revision;
    if (!read) codexBackend.draft(this.threadId, String(m.text));
    const text = this.lastDraft = codexBackend.draft(this.threadId);
    this.emit({ t: 'draftAck', sel: this.selectionKey(), ok: true, text, read, draftEpoch: m.draftEpoch || '', revision: m.revision });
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
        if (!samePath(localFilePath(thread.cwd), this.nativeProject)) throw new Error('Codex 会话项目已变化，请重新打开会话');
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
    const id = this.threadId, directory = this.nativeProject;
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
    if (typeof m.id === 'string' && m.id.startsWith('async-message:')) {
      const binding = ConversationRef.capture(this), id = binding.threadId;
      if (m.sel && m.sel !== binding.key) throw new Error('会话已切换，问题未回答');
      await codexBackend.runCommand(id, async () => {
        try {
          await submitCodexNative({ state: codexBackend, backend: [id, [], 'idle', randomUUID(), null, {
            resumeProject: binding.nativeProject, question: m,
            authorize: () => {
              binding.assertCurrent(this);
              codexBackend.assertPhoneToolAccess(id, this.deviceId);
              assertCodexTaskApprovalOwner(id);
            },
          }] });
        } catch (error) {
          if (error.code === 'CODEX_RPC_TIMEOUT' || error.code === 'CODEX_RPC_DISCONNECTED') error.outcomeUnknown = true;
          throw error;
        }
      });
      if (binding.isCurrent(this)) backendPublish(this);
      return;
    }
    if (codexBackend.requestRows(this.threadId).some(row => row.id === m.id)) {
      if (m.field == null) {
        codexBackend.assertPhoneToolAccess(this.threadId, this.deviceId);
        await answerCodexNative({ backend: codexBackend, args: [this.threadId, m.id, m.n, m.fields] });
      }
      return;
    }
    throw new Error('这条请求已处理或不属于当前 App Server 会话');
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
    const source = new SourceRef('chat-file', { binding, root: binding.nativeProject });
    if (m.host) throw new Error('只支持修改本地文件');
    const file = await resolveLocal({ root: source.root, host: '' }, m.path);
    const target = await projectWritablePath(source, file.path);
    const receipt = await writeTextFile(target, String(m.text), { expected: m.expected_sha256, requireVersion: true });
    this.emit({ t: 'saved', requestId: m.requestId, path: m.path, host: '', ok: true, ...receipt });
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
      if (!m.automatic) previous.automatic = false;
      return previous.promise;
    }
    const request = this.codexUsageRequest = { sel, generation, automatic: m.automatic === true };
    const current = () => this.sel === generation && this.selectionKey() === sel && this.codexUsageRequest === request;
    const transcript = codexBackend.threads.get(thread);
    const context = transcript ? codexBackend.chat(thread, undefined, transcript).context : null;
    request.promise = backendCodexUsage(metadata => { if (current()) publishCodexAccount(this, metadata); })
      .then(data => { if (current()) this.emit({ t: 'usage', sel, automatic: request.automatic, context, ...data }); })
      .catch(error => {
        if (current() && !cdpRead.getStore()?.aborted)
          this.emit({ t: 'usage', sel, automatic: request.automatic, context, error: '额度接口请求失败', detail: error.message });
      }).finally(() => { if (this.codexUsageRequest === request) this.codexUsageRequest = null; });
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
      const { files } = await codexBackend.client.request('fuzzyFileSearch', { query: String(m.q || ''), roots: [this.nativeProject] });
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
      const { id } = parseAgentRef(row.id);
      const thread = await codexBackend.read(id);
      if (thread.turns.some(turn => turn.status === 'inProgress')) throw new Error('会话正在运行，已跳过');
      return backendRoutes.codexArchive.call(this, { id: row.id });
    });
    return backendRoutes.agents.call(this, {});
  },
  async codexRename(m) {
    const id = parseAgentRef(m.id).id;
    const project = codexBackend.records.get(id)?.cwd || (id === this.threadId ? this.nativeProject : undefined);
    const title = await adapter.manageBackendThread(id, 'rename', m.name, '', project && safeHomePath(project).real);
    publishSessionChange('codex', id, { action: 'rename', title });
    return backendRoutes.agents.call(this, {});
  },
  async codexArchive(m) {
    const id = parseAgentRef(m.id).id;
    const project = codexBackend.records.get(id)?.cwd || (id === this.threadId ? this.nativeProject : undefined);
    await adapter.manageBackendThread(id, 'archive', undefined, '', project && safeHomePath(project).real);
    publishSessionChange('codex', id, { action: 'archive' });
    this.emit({ t: 'codexArchived', id: m.id });
    return backendRoutes.agents.call(this, {});
  },
};

export const adapter = {
  stripLazyTools(chat) {
    for (const item of chat.items) if (item.src === 'codex' && item.lazy) {
      delete item.cmd; delete item.output; delete item.diff; delete item.add; delete item.del;
      item.details = false;
    }
  },
  resolveBackendFile(text) { return resolveLocal({ root: this.nativeProject, host: '' }, text); },
  imageContext(binding, thread) {
    const native = codexBackend.threads.get(thread);
    return native?.id === thread && samePath(native.cwd, binding.nativeProject)
      ? { root: binding.nativeProject, childRoots: codexBackend.childChats.get(thread) } : {};
  },
  async promptRoutingSettings(binding) {
    const { readCodexRoutingSettings } = await import('../task/task-settings.mjs');
    return readCodexRoutingSettings(codexBackend, binding.threadId);
  },
  runSelectedCommand(owner, action) { return codexBackend.runCommand(owner, action); },
  detach(binding) { return codexBackend.releaseIdle(binding.threadId); },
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
    if (matches()) backendPublish(this);
  },
  async sendBackendMessage(text, submit, when, mentions, receipt) {
    if (!submit) return backendRoutes.draft.call(this, { text, draftEpoch: receipt?.draftEpoch });
    if (receipt) this.draftEpoch = receipt.draftEpoch || '';
    const binding = ConversationRef.capture(this), { threadId: id, key: sel } = binding, files = pendingUploads(sel, this.deviceId);
    codexBackend.assertPhoneToolAccess(id, this.deviceId);
    const resumeProject = this.nativeProject;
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
  attach(req) { return bindBackend(this, req); },
  attachBackend(req) { return bindBackend(this, req); },
  currentRoots() { return this.nativeProject ? [{ root: this.nativeProject }] : []; },
  originRoots(binding) { return binding.nativeProject ? [{ root: binding.nativeProject }] : []; },
  terminalProject() { return { root: this.nativeProject }; },
  async manageBackendThread(id, action, name, _, project) {
    const thread = await codexBackend.readNativeMetadata(id);
    if (!thread || project && !samePath(thread.cwd, project)) throw new Error('Codex 原生会话项目已变化');
    const options = { resumeProject: project, deferGoalContinuation: true };
    if (action === 'archive') return codexBackend.manage(id, action, undefined, options);
    if (action !== 'rename') throw new Error('不支持的 Codex 会话操作');
    const title = String(name ?? '').trim().slice(0, 80);
    if (!title) throw new Error('会话名称不能为空');
    return codexBackend.runCommand(id, () => codexBackend.renameInsideCommand(id, title, options));
  },
};
export const methods = {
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
};
const native = { routes: backendRoutes, actions: { sendMessage: adapter.sendBackendMessage } };
export const nativeCapabilities = { headless: native, backend: native };
