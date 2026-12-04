import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { rememberSelection } from '../../../../lib/auth.mjs';
import { pendingUploads } from '../../../../lib/uploads.mjs';
import { safeHomePath, projectList, createProjectFolder } from '../../../agent/project-paths.mjs';
import { assertNativeSessionUnclaimedByTask } from '../../../session/task-ownership.mjs';
import { ConversationRef } from '../../../session/binding.mjs';
import { watchChatUpdates } from '../../../agent/updates.mjs';
import { markSendSubmitted } from '../../../ws/send-lifecycle.mjs';
import { DEVIN_ACP_WINDOW } from './client.mjs';
import { devinAcp, devinAcpBinding, devinProject } from './state.mjs';
import { devinAcpDriver, unsupportedAcp } from './driver.mjs';
import { devinAcpQueue } from './queue.mjs';

const labels = {
  devin_acp_executable_unavailable: '找不到可执行的 Devin CLI',
  devin_acp_executable_path_invalid: 'RA_DEVIN_BIN 必须是绝对路径',
  devin_acp_handshake_failed: 'Devin CLI 的 ACP 握手失败',
  devin_acp_protocol_unsupported: '当前 Devin CLI 版本不支持受管的 ACP 连接',
  devin_acp_authentication_required: 'Devin CLI 尚未登录，请在电脑上登录',
  native_session_claimed: '此会话由另一 Devin 客户端持有，请使用原窗口或等它关闭会话',
};
const explained = method => async function (...args) {
  try { return await method.apply(this, args); }
  catch (error) { if (labels[error.code]) error.message = labels[error.code]; throw error; }
};
const ref = view => ({ ...devinAcpBinding(view.deviceId, view.nativeProject, view.threadId), origin: 'pwa' });
function assertSelection(view, message) {
  if (message.sel && message.sel !== view.selectionKey()) throw Error('会话已切换，操作未执行');
}

export function devinAcpChat(binding, history, turn, queued, count) {
  const kinds = { user: 'human', assistant: 'assistant', thinking: 'thinking', tool: 'tool' };
  const items = history.rows.slice(-count).map(row => ({
    i: row.nativeId || row.id, k: kinds[row.role],
    t: row.tool?.title || row.blocks.filter(item => item.type === 'text').map(item => item.text).join(''),
    ...(row.tool && { src: 'devin', kind: row.tool.kind === 'execute' ? 'command' : 'other',
      ...(row.tool.rawInput?.command && { cmd: row.tool.rawInput.command }),
      status: row.tool.status, done: ['completed','failed'].includes(row.tool.status) }),
  }));
  if (turn?.binding.deviceId === binding.deviceId)
    for (const request of turn.pending.values()) {
      const choices = request.options.filter(row => ['allow_once','reject_once'].includes(row.kind));
      if (!choices.length) continue;
      items.push({ i: 'permission:' + request.id, k: 'tool', src: 'devin', kind: 'permission', t: request.title,
        b: choices.map(row => row.name || row.optionId), actions: choices.map(row => row.kind === 'allow_once' ? 'once' : 'reject') });
    }
  return { thread: binding.threadId, items, busy: !!turn && !turn.terminal, waiting: turn?.pending.size ? 'approval' : '',
    model: history.config.model?.value || '', permission: history.config.permission?.value,
    permissionMenu: !!history.config.permission, windowed: true, earlier: history.rows.length > count,
    queued, raQueue: true, fileReferences: false, nativeDetails: false, global: [] };
}

function publish(view, sent) {
  if (!view.devinAcpView || !view.connectionView.matchesDelivery()) return false;
  const binding = ref(view), native = devinAcp.active.get(binding.threadId);
  if (native) view.devinAcpView.history = { rows: native.rows, config: native.config };
  const { history, count } = view.devinAcpView;
  view.emit({ t: 'chat', sel: view.selectionKey(),
    chat: devinAcpChat(binding, history, native, devinAcpQueue.list(binding), count) }, sent);
  return true;
}

const selection = view => ({ id: 'devin', app: 'devin', windowId: DEVIN_ACP_WINDOW, threadId: view.threadId,
  project: { root: view.nativeProject, host: '' } });

export const attachDevinAcp = explained(async function (request) {
  const origin = ConversationRef.capture(this);
  if (request.project?.host || this.fusionBinding) unsupportedAcp();
  let root = request.project?.root || this.nativeProject;
  if (!root && request.threadId) {
    const rows = (await devinAcpDriver.session.listSessions()).filter(row => row.id === request.threadId);
    if (rows.length !== 1) throw Error('找不到此 Devin ACP 会话');
    root = rows[0].cwd;
  }
  const project = await devinProject(safeHomePath(root || '').real);
  let binding = devinAcpBinding(this.deviceId, project, request.threadId || '');
  if (request.newSession && !request.threadId) {
    ({ binding } = await devinAcpDriver.session.createSession(binding, { beforeCreate: () => origin.assertCurrent(this) }));
  }
  const history = binding.threadId ? await devinAcpDriver.session.readHistory(binding) : { rows: [], config: {} };
  origin.assertCurrent(this);
  this.replaceBinding({ app: 'devin', targetId: 'devin', nativeTransport: 'backend', nativeProject: project,
    windowId: DEVIN_ACP_WINDOW, threadId: binding.threadId, selectedThread: binding.threadId, bindingReady: true, selectionHome: false });
  this.devinAcpView = { count: 80, history, draft: '' };
  rememberSelection(this.deviceId, selection(this));
  this.emit({ t: 'attached', ...selection(this), sel: this.selectionKey(), initial: request.initial === true,
    title: 'Devin', appName: 'Devin', ready: true, project: path.basename(project) });
  await this.setMode(this.mode, true);
});

export function setDevinAcpMode() {
  if (this.mode !== 'chat' || !this.devinAcpView || !this.connectionView.matchesDelivery()) return;
  this.stopChatUpdates();
  if (this.connectionView.acceptsDelivery()) this.chatUpdatesStop = watchChatUpdates(this, refresh =>
    devinAcpDriver.events.subscribe((binding, turn) => {
      if (binding.threadId !== this.threadId || binding.projectPath !== this.nativeProject) return;
      if (turn?.rows) this.devinAcpView.history = { rows: turn.rows, config: turn.config };
      refresh();
    }), sent => publish(this, sent));
  publish(this);
}

const routes = {
  async agents(message) {
    const current = ConversationRef.capture(this);
    const rows = await devinAcpDriver.session.listSessions(this.nativeProject);
    if (!current.isCurrent(this)) return;
    this.emit({ t: 'agents', app: 'devin', sel: current.key, silent: message.silent === true,
      list: [{ id: 'new', title: '＋ 新建会话', workspace: this.nativeProject, ui: true }, ...rows.map(row => ({
        id: row.id, title: row.title || 'Devin', workspace: row.cwd, current: row.id === this.threadId, running: row.busy,
      }))] });
  },
  openAgent(message) {
    return attachDevinAcp.call(this, message.id === 'new' ? { newSession: true } : { threadId: message.id });
  },
  newProjectChat() { return attachDevinAcp.call(this, { newSession: true }); },
  openProject(message) { return attachDevinAcp.call(this, { project: { root: message.path }, newSession: message.newSession }); },
  newProject(message) {
    return attachDevinAcp.call(this, { project: { root: createProjectFolder(message.parent, message.name) }, newSession: true });
  },
  projects(message) { this.emit({ t: 'projects', ...projectList(message.path || '') }); },
  draft(message) {
    assertSelection(this, message);
    if (message.text !== undefined) this.devinAcpView.draft = String(message.text);
    this.emit({ t: 'draftAck', sel: this.selectionKey(), ok: true, text: this.devinAcpView.draft,
      read: message.text === undefined, draftEpoch: this.draftEpoch || '', revision: message.revision });
  },
  send: explained(async function (message) {
    if (message.submit === false) return routes.draft.call(this, message);
    assertSelection(this, message);
    const draft = this.selectionKey(), text = String(message.text || ''), id = message.requestId || randomUUID();
    if (!text.trim() || message.mentions?.length || pendingUploads(draft, this.deviceId).length || message.when === 'now') unsupportedAcp();
    if (!this.threadId) await attachDevinAcp.call(this, { newSession: true });
    const current = ConversationRef.capture(this), binding = ref(this);
    const fields = { requestId: message.requestId, sel: current.key, ...(current.key !== draft && { materializedFrom: draft }) };
    if (message.when === 'queue') {
      const row = devinAcpQueue.enqueue(binding, { requestId: id, text });
      markSendSubmitted();
      if (current.isCurrent(this) && this.devinAcpView.draft === text) this.devinAcpView.draft = '';
      this.emit({ t: 'sent', ...fields, draft: message.draft, queued: row.state === 'QUEUED', queueId: row.id });
      return publish(this);
    }
    const result = await devinAcpDriver.submission.send(binding, { mode: 'start', native: {
      requestId: id, content: [{ type: 'text', text }],
      beforeSubmit: () => { current.assertCurrent(this); assertNativeSessionUnclaimedByTask(binding); markSendSubmitted(); },
    } });
    if (result.outcome !== 'submitted') {
      this.emit({ t: 'sendFailed', ...fields, unknown: result.nativeResult.state !== 'failed',
        message: labels[result.reason] || 'Devin 原生发送回执待确认' });
    } else {
      if (current.isCurrent(this) && this.devinAcpView.draft === text) this.devinAcpView.draft = '';
      this.emit({ t: 'sent', ...fields, draft: message.draft, queued: false, messageId: result.ids.nativeMessageId });
    }
    if (current.isCurrent(this)) publish(this);
  }),
  async stop(message) {
    assertSelection(this, message);
    const binding = ref(this), turn = devinAcp.active.get(binding.threadId);
    if (!turn || turn.binding.deviceId !== binding.deviceId) return false;
    await devinAcpDriver.control.cancel(binding, { turn });
    return true;
  },
  async click(message) {
    let clicked = false;
    try {
      assertSelection(this, message);
      const binding = ref(this), turn = devinAcp.active.get(binding.threadId);
      if (!turn || turn.binding.deviceId !== binding.deviceId || !message.item?.startsWith('permission:')) return false;
      await devinAcpDriver.control.approve(binding, { turn, requestId: message.item.slice(11), decision: message.actionId });
      clicked = true;
      return true;
    } finally {
      this.emit({ t: 'clickDone', sel: message.sel, item: message.item, actionId: message.actionId, requestId: message.requestId, clicked });
    }
  },
  async refresh() {
    const current = ConversationRef.capture(this);
    const history = current.threadId && await devinAcpDriver.session.readHistory(ref(this));
    if (history && current.isCurrent(this)) this.devinAcpView.history = history;
    return publish(this);
  },
  scrollChat() { this.devinAcpView.count += 80; return publish(this); },
  openMenu: explained(async function (message) {
    const current = ConversationRef.capture(this), row = await devinAcpDriver.settings.readSettings(ref(this), message.kind);
    current.assertCurrent(this);
    this.emit({ t: 'menu', sel: current.key, requestId: message.requestId, kind: message.kind, items: row.items });
  }),
  pickMenu: explained(async function (message) {
    assertSelection(this, message);
    const current = ConversationRef.capture(this), binding = ref(this);
    const menu = await devinAcpDriver.settings.readSettings(binding, message.kind);
    const value = menu.items.find(item => item.value === message.name || item.label === message.label)?.value;
    const setting = await devinAcpDriver.settings.updateSettings(binding, message.kind, value, () => current.assertCurrent(this));
    if (current.isCurrent(this)) {
      this.devinAcpView.history.config[message.kind] = setting;
      publish(this);
    }
  }),
  sessionActions(message) { this.emit({ t: 'sessionActions', app: 'devin', id: message.id, requestId: message.requestId, actions: [] }); },
};
export const devinAcpUi = { routes, queue: Object.fromEntries(['read','edit','remove','send'].map(action => [action, function (message) {
  assertSelection(this, message);
  const row = devinAcpQueue.action(ref(this), message.id, action, message.text);
  publish(this);
  return action === 'read' ? row.t : { queueId: row.id, queued: row.state === 'QUEUED' };
}])) };
