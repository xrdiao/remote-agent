import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { safeHomePath, projectList, createProjectFolder } from '../../agent/project-paths.mjs';
import { watchChatUpdates } from '../../agent/updates.mjs';
import { ConversationRef } from '../../session/binding.mjs';
import { rememberSelection } from '../../../lib/auth.mjs';
import { uploads, updateUpload, pendingUploads, uploadAttachments, removeUpload, consumePendingUploads } from '../../../lib/uploads.mjs';
import { markSendSubmitted } from '../../ws/send-lifecycle.mjs';
import { currentOperation, withOperation } from '../../operations.mjs';
import { currentTaskDiagnostic, diagnosticEvent } from '../../agent/task-diagnostics.mjs';
import { AGY, agy, agyDirectory, agyToolCommand, unsupported } from './state.mjs';
import { agyBinding, createAgyDriver, turnIds } from './driver.mjs';
import { historyAttachments } from './content.mjs';
import { agyQueue } from './queue.mjs';
import { requireAgyFusionTools, toolNotReady } from './fusion-mcp.mjs';

export const agyDriver = createAgyDriver(agy, agyQueue);
const name = 'Antigravity';
const reasons = {
  agy_cli_unavailable: '未在 PATH 或 ~/.local/bin 找到可执行的 Antigravity CLI',
  agy_wrapper_unavailable: '找不到可执行的 Antigravity CLI 包装器',
  agy_wrapper_path_invalid: 'RA_AGY_BIN 需要填写包装器的绝对路径',
  agy_wrapper_bypass_refused: '请选择受保护的 Antigravity CLI 包装器',
  agy_wrapper_required: 'Antigravity CLI 启动目标必须是可执行包装脚本',
  agy_handshake_failed: 'Antigravity CLI 的 ACP 握手失败',
  agy_protocol_unsupported: '当前 Antigravity CLI 的 ACP 版本不受支持',
  agy_authentication_failed: 'Antigravity CLI 尚未登录，请在本机通过包装器登录',
  agy_connection_closed: 'Antigravity CLI 的 ACP 连接已退出',
  agy_fusion_mcp_not_ready: 'Antigravity Fusion 主会话的原生工具尚未就绪',
  native_session_missing: '该 Antigravity 会话不存在或项目已变更',
  native_operation_unsupported: 'Antigravity CLI 当前不支持该操作',
  agy_invalid_attachment: '图片或项目文件无法作为 Antigravity 附件读取',
};
function fusionMainBinding(view) {
  const run = view.fusionRun;
  if (!run || run.removedAt || !view.threadId) return null;
  return run.bindings.find(row => row.id === run.main.bindingId && row.app === AGY
    && row.threadId === view.threadId && row.project.root === view.windowId && !row.project.host) || null;
}
function fusionMainContext(view, binding = fusionMainBinding(view)) {
  if (!binding) return null;
  const context = view.fusionWorker().controller.context;
  return context?.app === AGY && context.role === 'main' && context.ref.deviceId === 'fusion:' + binding.id
    && context.ref.threadId === binding.threadId && context.ref.projectPath === binding.project.root ? context : null;
}
const ref = view => fusionMainContext(view)?.ref || agyBinding(view.deviceId, view.windowId, view.threadId, 'pwa');
const selection = view => ({ id: AGY, app: AGY, windowId: view.windowId, threadId: view.threadId,
  project: { root: view.windowId, host: '' } });
const explained = run => async function (...args) {
  try { return await run.apply(this, args); }
  catch (error) {
    if (reasons[error.code]) error.message = reasons[error.code];
    throw error;
  }
};
const assertView = (view, message) => {
  if (message.sel && message.sel !== view.selectionKey()) throw Error('会话已切换，操作未执行');
};

export function agyChat(binding, rows, turn, config = {}, queued = [], count = 80) {
  const items = rows.slice(-count).map(row => {
    const k = {user:'human',assistant:'assistant',thinking:'thinking',tool:'tool'}[row.role];
    const images = row.blocks.filter(block => block.type === 'image' && /^image\/(?:png|jpeg|webp|gif)$/.test(block.mimeType)
      && typeof block.data === 'string').map(block => 'data:' + block.mimeType + ';base64,' + block.data);
    let t = row.tool?.title || row.blocks.filter(block => block.type === 'text').map(block => block.text).join('');
    if (row.role === 'user') {
      const names = historyAttachments(row.blocks).filter(item => item.uri)
        .map(item => '@' + (item.name || path.posix.basename(item.uri))).filter(name => !t.includes(name));
      if (names.length) t = [t, ...names].filter(Boolean).join('\n');
    }
    const tool = row.tool;
    const command = agyToolCommand(tool);
    const output = tool?.kind === 'execute' && (Array.isArray(tool.content) ? tool.content : [])
      .filter(block => block.type === 'content' && block.content?.type === 'text')
      .map(block => block.content.text).join('\n').slice(0, 32000);
    return { i: row.nativeId || row.id, k, t,
      ...(images.length && { images }), ...(tool && { src: AGY, kind: tool.kind === 'execute' ? 'command' : tool.kind || 'other',
        ...(command && { cmd: command }), ...(output && { output }),
        done: ['completed', 'failed'].includes(tool.status), status: tool.status }) };
  });
  for (const pending of turn?.pending.values() || []) {
    const actions = pending.options.filter(option => ['allow_once','reject_once'].includes(option.kind));
    items.push({ i: 'permission:' + pending.id, k: 'tool', src: AGY, kind: 'permission', t: pending.title,
      b: actions.map(option => option.name), actions: actions.map(option => option.kind === 'allow_once' ? 'once' : 'reject') });
  }
  return { thread: binding.threadId || '', items, busy: !!turn, waiting: turn?.pending.size ? 'approval' : '',
    model: config.model?.items.find(row => row.checked)?.label || '', effort: config.effort?.value || '',
    permissionMenu: true, permission: config.permission?.items.find(row => row.checked)?.label, queued,
    windowed: true, earlier: rows.length > count, global: [], raQueue: binding.origin !== 'fusion', fileReferences: true };
}
function publish(view, sent) {
  if (!view.agyView) return false;
  const binding = ref(view), state = agy.sessions.get(binding.threadId);
  view.emit({ t: 'chat', sel: view.selectionKey(), chat: agyChat(binding, state?.rows || [], agy.active.get(binding.threadId),
    state?.config, agyDriver.submission.readQueue(binding), view.agyView.count) }, sent);
}
function attached(view, initial = false, materializedFrom) {
  view.emit({ t: 'attached', ...selection(view), title: name, appName: name, project: path.basename(view.windowId),
    sel: view.selectionKey(), ready: true, initial, materializedFrom });
}
async function bind(view, req) {
  const origin = ConversationRef.capture(view);
  if (req.project?.host) throw Error('Antigravity CLI 仅支持本机项目');
  const runtime = await agyDriver.runtime.probe();
  if (!runtime.available) throw Object.assign(Error(runtime.reason), { code: runtime.reason });
  const selected = req.project?.root || (path.isAbsolute(req.windowId || '') ? req.windowId : null);
  const directory = await agyDirectory(safeHomePath(selected || '').real);
  let binding = agyBinding(view.deviceId, directory, req.threadId || '', 'pwa');
  if (req.newSession && !req.threadId)
    binding = (await agyDriver.session.createSession(binding, { beforeCreate: () => origin.assertCurrent(view) })).binding;
  else if (binding.threadId) await agyDriver.session.readHistory(binding);
  origin.assertCurrent(view);
  view.replaceBinding({ app: AGY, targetId: AGY, windowId: directory, threadId: binding.threadId, selectedThread: binding.threadId,
    cdp: null, editorCdp: null, bindingReady: true, selectionHome: false, winTitle: name });
  view.agyView = { count: 80 };
  rememberSelection(view.deviceId, selection(view));
  attached(view, req.initial === true);
  await view.setMode(view.mode, true);
}

const routes = {
  async agents(message) {
    const origin = ConversationRef.capture(this), root = this.windowId;
    const rows = await agyDriver.session.listSessions(root);
    if (!origin.isCurrent(this)) return;
    this.emit({ t: 'agents', app: AGY, sel: origin.key, silent: message.silent === true,
      list: [{ id: 'new', title: '＋ 新建会话', workspace: root, ui: true }, ...rows.map(row => ({
        id: row.sessionId, title: row.title || 'Antigravity', workspace: row.cwd, window: path.basename(row.cwd),
        current: row.sessionId === origin.threadId, running: agy.active.has(row.sessionId), lastUsed: row.updatedAt,
      }))] });
  },
  openAgent: explained(async function (message) {
    return bind(this, { project: { root: this.windowId }, ...(message.id === 'new' ? { newSession: true } : { threadId: message.id }) });
  }),
  newProjectChat: explained(function () { return bind(this, { project: { root: this.windowId }, newSession: true }); }),
  openProject: explained(function (message) { return bind(this, { project: { root: message.path }, newSession: message.newSession }); }),
  newProject: explained(function (message) { return bind(this, { project: { root: createProjectFolder(message.parent, message.name) }, newSession: true }); }),
  projects(message) { this.emit({ t: 'projects', ...projectList(message.path || '') }); },
  draft(message) {
    assertView(this, message);
    this.agyDrafts ||= new Map();
    const sel = this.selectionKey();
    if (message.text !== undefined) this.agyDrafts.set(sel, String(message.text || ''));
    this.emit({ t: 'draftAck', sel, ok: true, text: this.agyDrafts.get(sel) || '',
      read: message.text === undefined, draftEpoch: this.draftEpoch || '', revision: message.revision });
  },
  send: explained(async function (message) {
    if (message.submit === false) return routes.draft.call(this, message);
    assertView(this, message);
    const origin = ConversationRef.capture(this), operation = currentOperation(), diagnostic = currentTaskDiagnostic();
    const inputSel = this.selectionKey();
    const mainBinding = fusionMainBinding(this);
    const main = fusionMainContext(this, mainBinding);
    if (mainBinding && !main) throw toolNotReady();
    let binding = main?.ref || agyBinding(this.deviceId, this.windowId, this.threadId, 'pwa');
    const text = String(message.text || '');
    const files = pendingUploads(inputSel, this.deviceId);
    if (message.when === 'now') throw unsupported();
    if (message.when === 'queue') {
      if (main || !binding.threadId || files.length || message.mentions?.length) throw unsupported();
      const queued = await agyDriver.submission.send(binding, { mode: 'queue', native: { requestId: message.requestId || randomUUID(), text } });
      markSendSubmitted();
      const row = queued.nativeResult;
      this.emit({ t: 'sent', requestId: message.requestId, sel: inputSel, draft: message.draft,
        queued: row.state === 'QUEUED', pending: ['SUBMITTING','UNKNOWN'].includes(row.state), queueId: row.id });
      publish(this); return;
    }
    const tools = main ? await requireAgyFusionTools(main) : undefined;
    origin.assertCurrent(this);
    const content = await agyDriver.files.prepareContent(binding, text, {
      file_references: [...new Set((message.mentions || []).map(item => item?.path).filter(Boolean))],
    });
    for (const entry of files) content.push(await agyDriver.files.uploadAttachment(Array.isArray(entry) ? entry[1] : entry));
    if (!content.length) throw Error('消息为空');
    const creating = !binding.threadId;
    if (creating) {
      binding = (await agyDriver.session.createSession(binding, { beforeCreate: () => origin.assertCurrent(this) })).binding;
      origin.assertCurrent(this);
      this.threadId = this.selectedThread = binding.threadId;
      this.stopChatUpdates();
      rememberSelection(this.deviceId, selection(this));
      attached(this, false, inputSel);
      await this.setMode(this.mode, true);
    }
    const current = ConversationRef.capture(this);
    const { nativeResult: turn } = await agyDriver.submission.send(binding, { mode: 'start', native: {
      requestId: message.requestId || randomUUID(), content, diagnostic, tools,
      beforeSubmit: () => {
        current.assertCurrent(this);
        if (main && fusionMainContext(this) !== main) throw toolNotReady();
        tools?.assertReady();
        markSendSubmitted();
      },
    } });
    operation?.expectReceipt();
    void withOperation(operation, async () => {
      try {
        const result = await agyDriver.submission.readReceipt(turn);
        diagnosticEvent('receipt', { reason: result.outcome === 'submitted' ? 'readback_matched' : result.reason,
          thread_id: binding.threadId, native_request_id: turn.requestId }, diagnostic || null);
        const fields = { requestId: message.requestId, sel: current.key, ...(creating && { materializedFrom: inputSel }) };
        if (result.outcome !== 'submitted') {
          this.emit({ t: 'sendFailed', ...fields, unknown: turn.state !== 'failed',
            message: reasons[turn.reason] || 'Antigravity 原生发送回执待确认' });
          return;
        }
        const consumedUploadIds = consumePendingUploads(files, inputSel);
        this.emit({ t: 'sent', ...fields, draft: message.draft, queued: false, messageId: turnIds(turn).nativeMessageId, consumedUploadIds });
        if (current.isCurrent(this)) this.emit({ t: 'attachments', sel: current.key, list: uploadAttachments(current.key, this.deviceId) });
      } finally { operation?.releaseReceipt(); if (current.isCurrent(this)) publish(this); }
    }).catch(() => {});
    publish(this);
  }),
  async stop(message) {
    assertView(this, message);
    const binding = ref(this), turn = agy.active.get(binding.threadId);
    if (!turn || turn.binding.deviceId !== binding.deviceId) return false;
    await agyDriver.control.cancel(binding, { turn });
    publish(this); return true;
  },
  async click(message) {
    let clicked = false;
    try {
      assertView(this, message);
      const binding = ref(this), turn = agy.active.get(binding.threadId);
      if (!turn || turn.binding.deviceId !== binding.deviceId || !message.item?.startsWith('permission:')) return false;
      await agyDriver.control.approve(binding, { turn, requestId: message.item.slice(11), decision: message.actionId });
      clicked = true; publish(this); return true;
    } finally {
      this.emit({ t: 'clickDone', sel: message.sel, item: message.item, actionId: message.actionId, requestId: message.requestId, clicked });
    }
  },
  refresh() { return publish(this); },
  scrollChat() { if (this.agyView) this.agyView.count += 80; return publish(this); },
  openMenu: explained(async function (message) {
    const original = ConversationRef.capture(this), menu = await agyDriver.settings.readSettings(ref(this), message.kind);
    original.assertCurrent(this);
    this.emit({ t: 'menu', kind: message.kind, items: menu.items, requestId: message.requestId, sel: original.key });
  }),
  pickMenu: explained(async function (message) {
    assertView(this, message);
    const origin = ConversationRef.capture(this);
    const menu = await agyDriver.settings.readSettings(ref(this), message.kind);
    const value = menu.items.find(item => item.id === message.name || item.label === message.label)?.value;
    await agyDriver.settings.updateSettings(ref(this), message.kind, value, () => origin.assertCurrent(this));
    if (origin.isCurrent(this)) publish(this);
  }),
  attachments(message) {
    assertView(this, message);
    const sel = this.selectionKey();
    this.emit({ t: 'attachments', sel, list: uploadAttachments(sel, this.deviceId) });
  },
  image(message) {
    assertView(this, message);
    const file = uploads.get(message.uploadId), sel = this.selectionKey();
    if (!file || file.deviceId !== this.deviceId || file.sel && file.sel !== sel) throw Error('上传所属会话不匹配');
    updateUpload(file, { pending: true, sel });
    routes.attachments.call(this, message);
    return message.uploadId;
  },
  removeAttachment(message) {
    assertView(this, message);
    const file = uploads.get(message.id), sel = this.selectionKey();
    if (file?.deviceId === this.deviceId && file.sel === sel) removeUpload(message.id);
    routes.attachments.call(this, message);
  },
  async sessionActions(message) {
    const binding = { ...ref(this), threadId: message.id, nativeSessionId: message.id };
    const { actions } = await agyDriver.session.manageSession(binding, { action: 'actions' });
    this.emit({ t: 'sessionActions', app: AGY, id: message.id, requestId: message.requestId, actions });
  },
};

export const agyUi = {
  adapter: {
    attach: explained(function (req) { return bind(this, req); }),
    routes,
    currentRoots() { return [{ root: this.windowId, host: '' }]; },
    terminalProject() { return { root: this.windowId, host: '' }; },
    async mentionQuery(q, _category, seq, trigger) {
      const origin = ConversationRef.capture(this);
      const rows = trigger === '@' ? await agyDriver.files.fileMentions(origin.windowId, q) : [];
      if (origin.isCurrent(this)) this.emit({ t: 'mentions', sel: origin.key, seq, q, rows });
    },
    async setMode() {
      if (this.mode !== 'chat' || !this.agyView || !this.connectionView.matchesDelivery()) return;
      this.stopChatUpdates();
      if (this.connectionView.acceptsDelivery()) this.chatUpdatesStop = watchChatUpdates(this, refresh =>
        agyDriver.events.subscribe(binding => { if (binding.threadId === this.threadId) refresh(); }),
      sent => publish(this, sent));
      publish(this);
    },
    detach() { this.stopChatUpdates(); this.agyView = null; },
  },
  nativeCapabilities: { headless: { routes, queue: Object.fromEntries(['read','edit','remove','send'].map(action => [action, function (message) {
    assertView(this, message);
    const row = agyDriver.submission.queueAction(ref(this), message.id, action, message.text);
    publish(this); return action === 'read' ? row.t : { queueId: row.id, queued: row.state === 'QUEUED' };
  }])) } },
};
