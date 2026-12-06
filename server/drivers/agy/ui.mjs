import { acpQuestionCards, acpWaiting, answerAcpElicitation } from '../shared/acp-elicitation.mjs';
import { acpUiCapabilities } from '../shared/acp-window-ui.mjs';
import { manageAcpSession } from '../shared/acp-session-actions.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { safeHomePath, projectList, createProjectFolder } from '../../agent/project-paths.mjs';
import { watchChatUpdates } from '../../agent/updates.mjs';
import { ConversationRef } from '../../session/binding.mjs';
import { rememberSelection } from '../../../lib/auth.mjs';
import { publishSessionChange } from '../../../lib/session-library.mjs';
import { uploads, updateUpload, pendingUploads, uploadAttachments, removeUpload, consumePendingUploads } from '../../../lib/uploads.mjs';
import { markSendSubmitted } from '../../ws/send-lifecycle.mjs';
import { currentOperation, withOperation } from '../../operations.mjs';
import { currentTaskDiagnostic, diagnosticEvent } from '../../agent/task-diagnostics.mjs';
import { AGY, agy, agyDirectory, agyToolCommand, unsupported } from './state.mjs';
import { agyBinding, createAgyDriver, turnIds } from './driver.mjs';
import { historyAttachments } from './content.mjs';
import { agyQueue } from './queue.mjs';
import { withSessionMutation } from '../../session/mutation.mjs';
import { assertNativeSessionUnclaimedByTask } from '../../session/task-ownership.mjs';
import { DESKTOP, DESKTOP_WINDOW, agyDesktop, agyDesktopDriver, desktopBinding } from './desktop/runtime.mjs';
import { agyDesktopExecutable } from './desktop/launcher.mjs';
import { requireAgyFusionTools, toolNotReady } from './fusion-mcp.mjs';
import { readAgyQuota } from './quota.mjs';

export const agyDriver = createAgyDriver(agy, agyQueue);
const name = 'Antigravity';
const reasons = {
  agy_desktop_authentication_required: '请在 Antigravity 桌面应用中登录',
  agy_desktop_window_not_open: '请从受管入口启动 Antigravity 桌面应用',
  agy_desktop_window_unmanaged: '请正常退出已有 Antigravity 窗口，然后从受管入口启动',
  agy_desktop_project_not_bound: '请在 Antigravity 桌面应用的 Add Folder 中将该目录添加为本地项目',
  agy_desktop_executable_unavailable: '未在 PATH 或 ~/.local/bin 找到可执行的 Antigravity 桌面程序',
  agy_desktop_wrapper_unavailable: '找不到可执行的 Antigravity 桌面包装器',
  agy_desktop_wrapper_path_invalid: 'RA_AGY_DESKTOP_BIN 需要填写包装器的绝对路径',
  agy_desktop_wrapper_bypass_refused: '请选择受保护的 Antigravity 桌面包装器',
  agy_desktop_renderer_incompatible: '当前 Antigravity 桌面未提供已验证的界面控件',
  agy_desktop_session_not_ready: 'Antigravity 桌面会话尚未就绪',
  agy_desktop_original_receipt_unavailable: 'Antigravity 桌面原生发送回执待确认',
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
const isDesktop = view => view.nativeTransport === DESKTOP;
const rootOf = view => isDesktop(view) ? view.nativeProject : view.windowId;
const ref = view => isDesktop(view) ? desktopBinding(view.deviceId, rootOf(view), view.threadId, 'pwa') : fusionMainContext(view)?.ref || agyBinding(view.deviceId, view.windowId, view.threadId, 'pwa');
const selection = view => ({ id: AGY, app: AGY, windowId: view.windowId, threadId: view.threadId,
  project: { root: rootOf(view), host: '' } });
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
  const requests = [...(turn?.pending.values() || [])];
  for (const pending of requests) {
    if (pending.kind === 'question') continue;
    const actions = pending.options.filter(option => ['allow_once','reject_once'].includes(option.kind));
    items.push({ i: 'permission:' + pending.id, k: 'tool', src: AGY, kind: 'permission', t: pending.title, cmd: pending.command,
      b: actions.map(option => option.name), actions: actions.map(option => option.kind === 'allow_once' ? 'once' : 'reject') });
  }
  return { thread: binding.threadId || '', items, busy: !!turn, ...acpWaiting(turn),
    questions: turn?.binding.deviceId === binding.deviceId ? acpQuestionCards(turn, AGY) : null,
    model: config.model?.items.find(row => row.checked)?.label || '', effort: config.effort?.value || '',
    permissionMenu: true, permission: config.permission?.items.find(row => row.checked)?.label, queued,
    windowed: true, earlier: rows.length > count, global: [], raQueue: binding.origin !== 'fusion', fileReferences: true };
}
function publish(view, sent) {
  if (!view.agyView) return false;
  if (isDesktop(view)) {
    const binding = ref(view), turn = agyDesktop.active;
    const rows = view.agyView.rows || [];
    const active = turn?.binding.threadId === binding.threadId && turn.binding.projectPath === binding.projectPath ? turn : undefined;
    const chat = agyChat(binding, rows, active, view.agyView.config, [], view.agyView.count);
    const native = view.agyView.native;
    view.emit({ t: 'chat', sel: view.selectionKey(), chat: { ...chat,
      busy: chat.busy || Boolean(native?.busy), waiting: chat.waiting || (native?.waiting ? 'approval' : ''),
      waitingText: chat.waitingText || native?.waitingText || '',
      raQueue: false, fileReferences: false } }, sent);
    return true;
  }
  const binding = ref(view), state = agy.sessions.get(binding.threadId);
  view.emit({ t: 'chat', sel: view.selectionKey(), chat: agyChat(binding, state?.rows || [], agy.active.get(binding.threadId),
    state?.config, agyDriver.submission.readQueue(binding), view.agyView.count) }, sent);
}
function attached(view, initial = false, materializedFrom) {
  view.emit({ t: 'attached', ...selection(view), title: name, appName: name, project: path.basename(rootOf(view)),
    ...(isDesktop(view) ? { projectRoot: rootOf(view) } : {
      capabilities: { ...acpUiCapabilities, editor: false, effort: true, attachments: true, usage: true },
    }),
    sel: view.selectionKey(), ready: true, initial, materializedFrom });
}
async function bind(view, req) {
  const origin = ConversationRef.capture(view);
  if (req.project?.host) throw Error('Antigravity CLI 仅支持本机项目');
  if (req.windowId === DESKTOP_WINDOW || req.transport === DESKTOP) {
    await agyDesktopDriver.runtime.requireRuntime();
    let project = req.project?.root;
    if (!project && req.threadId) {
      const matches = (await agyDesktopDriver.session.listSessions()).filter(row => row.sessionId === req.threadId);
      if (matches.length !== 1) throw Object.assign(Error('native_session_missing'), { code: 'native_session_missing' });
      project = matches[0].cwd;
    }
    if (!project) throw Object.assign(Error('agy_desktop_project_not_bound'), { code: 'agy_desktop_project_not_bound' });
    const directory = await agyDirectory(safeHomePath(project).real);
    const binding = desktopBinding(view.deviceId, directory, req.threadId || '', 'pwa');
    const runtime = await agyDesktopDriver.runtime.probe(directory);
    if (!runtime.available) throw Object.assign(Error(runtime.reason), { code: runtime.reason });
    const rows = binding.threadId ? await agyDesktopDriver.session.readHistory(binding) : [];
    const native = binding.threadId ? await agyDesktopDriver.session.readSession(binding) : undefined;
    origin.assertCurrent(view);
    view.replaceBinding({ app: AGY, targetId: AGY, windowId: DESKTOP_WINDOW, threadId: binding.threadId,
      selectedThread: binding.threadId, nativeTransport: DESKTOP, nativeProject: directory,
      cdp: null, editorCdp: null, bindingReady: true, selectionHome: false, winTitle: name });
    view.agyView = { count: 80, rows, native };
    rememberSelection(view.deviceId, selection(view));
    attached(view, req.initial === true);
    await view.setMode(view.mode, true);
    return;
  }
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
    cdp: null, editorCdp: null, nativeTransport: '', nativeProject: '', bindingReady: true, selectionHome: false, winTitle: name });
  view.agyView = { count: 80 };
  rememberSelection(view.deviceId, selection(view));
  attached(view, req.initial === true);
  await view.setMode(view.mode, true);
}

async function refreshDesktop(view, origin = ConversationRef.capture(view), sent) {
  if (!view.threadId || !isDesktop(view)) return publish(view, sent);
  const binding = ref(view);
  const rows = await agyDesktopDriver.session.readHistory(binding, { select: false });
  const native = await agyDesktopDriver.session.readSession(binding);
  if (!origin.isCurrent(view)) return false;
  Object.assign(view.agyView, { rows, native });
  return publish(view, sent);
}

async function sendDesktop(view, message) {
  const origin = ConversationRef.capture(view);
  const binding = ref(view);
  const originalKey = origin.key;
  if (message.when && message.when !== 'idle' || message.mentions?.length || pendingUploads(originalKey, view.deviceId).length)
    throw unsupported();
  const operation = currentOperation();
  const diagnostic = currentTaskDiagnostic();
  operation?.expectReceipt();
  try {
    const turn = await withSessionMutation(binding, 'pwa', async () => {
      const { nativeResult } = await agyDesktopDriver.submission.send(binding, { mode: 'start', native: {
        requestId: message.requestId || randomUUID(), text: String(message.text || ''),
        beforeSubmit: () => origin.assertCurrent(view),
        authorizeCommit: () => { origin.assertCurrent(view); markSendSubmitted(); },
      } });
      return nativeResult;
    });
    const result = await agyDesktopDriver.submission.readReceipt(turn);
    diagnosticEvent('receipt', { reason: result.outcome === 'submitted' ? 'readback_matched' : result.reason,
      thread_id: turn.binding.threadId, native_request_id: turn.requestId }, diagnostic || null);
    if (!origin.isCurrent(view)) return;
    if (!turn.accepted) {
      view.emit({ t: 'sendFailed', requestId: message.requestId, sel: originalKey, unknown: turn.state !== 'failed',
        message: reasons[result.reason] || 'Antigravity 桌面原生发送回执待确认' });
      return;
    }
    if (!binding.threadId) {
      view.threadId = view.selectedThread = turn.binding.threadId;
      rememberSelection(view.deviceId, selection(view));
      attached(view, false, originalKey);
      await view.setMode(view.mode, true);
    }
    view.emit({ t: 'sent', sel: view.selectionKey(), requestId: message.requestId,
      ...(!binding.threadId && { materializedFrom: originalKey }), draft: message.draft, queued: false, messageId: turn.messageId });
    await refreshDesktop(view);
  } finally { operation?.releaseReceipt(); }
}

const routes = {
  async agents(message) {
    const origin = ConversationRef.capture(this), root = rootOf(this);
    const desktop = isDesktop(this);
    const rows = await (desktop ? agyDesktopDriver : agyDriver).session.listSessions(root);
    if (!origin.isCurrent(this)) return;
    this.emit({ t: 'agents', app: AGY, sel: origin.key, silent: message.silent === true,
      list: [{ id: 'new', title: '＋ 新建会话', workspace: root, ui: true }, ...rows.map(row => ({
        id: row.sessionId, title: row.title || 'Antigravity', workspace: row.cwd, window: path.basename(row.cwd),
        current: row.sessionId === origin.threadId, running: desktop ? row.busy : agy.active.has(row.sessionId), lastUsed: row.updatedAt,
      }))] });
  },
  openAgent: explained(async function (message) {
    return bind(this, { project: { root: rootOf(this) }, windowId: this.windowId, ...(message.id === 'new' ? { newSession: true } : { threadId: message.id }) });
  }),
  newProjectChat: explained(function () { return bind(this, { project: { root: rootOf(this) }, windowId: this.windowId, newSession: true }); }),
  openProject: explained(function (message) { return bind(this, { project: { root: message.path }, windowId: this.windowId, newSession: message.newSession }); }),
  newProject: explained(function (message) {
    if (isDesktop(this)) throw Object.assign(Error('agy_desktop_project_not_bound'), { code: 'agy_desktop_project_not_bound' });
    return bind(this, { project: { root: createProjectFolder(message.parent, message.name) }, newSession: true });
  }),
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
    if (isDesktop(this)) return sendDesktop(this, message);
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
    const binding = ref(this);
    if (isDesktop(this)) {
      const turn = agyDesktop.active;
      if (!turn || turn.binding.threadId !== binding.threadId || turn.binding.deviceId !== binding.deviceId) return false;
      await agyDesktopDriver.control.cancel(binding, { turn, authorize: () => assertView(this, message) });
      await refreshDesktop(this);
      return true;
    }
    const turn = agy.active.get(binding.threadId);
    if (!turn || turn.binding.deviceId !== binding.deviceId) return false;
    await agyDriver.control.cancel(binding, { turn });
    publish(this); return true;
  },
  codexRequest(message) {
    assertView(this, message);
    if (isDesktop(this)) throw unsupported();
    const binding = ref(this), turn = agy.active.get(binding.threadId);
    answerAcpElicitation(turn, binding, message);
    agy.changes(turn);
    publish(this);
  },
  async click(message) {
    let clicked = false;
    try {
      assertView(this, message);
      const binding = ref(this);
      if (isDesktop(this)) {
        const turn = agyDesktop.active;
        if (!turn || turn.binding.threadId !== binding.threadId || turn.binding.deviceId !== binding.deviceId
            || !message.item?.startsWith('permission:')) return false;
        clicked = await agyDesktopDriver.control.approve(binding, { turn, requestId: message.item.slice(11),
          decision: message.actionId, authorize: () => assertView(this, message) });
        await refreshDesktop(this);
        return clicked;
      }
      const turn = agy.active.get(binding.threadId);
      if (!turn || turn.binding.deviceId !== binding.deviceId || !message.item?.startsWith('permission:')) return false;
      await agyDriver.control.approve(binding, { turn, requestId: message.item.slice(11), decision: message.actionId });
      clicked = true; publish(this); return true;
    } finally {
      this.emit({ t: 'clickDone', sel: message.sel, item: message.item, actionId: message.actionId, requestId: message.requestId, clicked });
    }
  },
  refresh() { return isDesktop(this) ? refreshDesktop(this) : publish(this); },
  scrollChat() { if (this.agyView) this.agyView.count += 80; return publish(this); },
  openMenu: explained(async function (message) {
    const original = ConversationRef.capture(this);
    const menu = await (isDesktop(this) ? agyDesktopDriver : agyDriver).settings.readSettings(ref(this), message.kind);
    original.assertCurrent(this);
    this.emit({ t: 'menu', kind: message.kind, items: menu.items, requestId: message.requestId, sel: original.key });
  }),
  pickMenu: explained(async function (message) {
    assertView(this, message);
    const origin = ConversationRef.capture(this);
    const driver = isDesktop(this) ? agyDesktopDriver : agyDriver;
    const menu = await driver.settings.readSettings(ref(this), message.kind);
    const value = menu.items.find(item => item.id === message.name || item.label === message.label)?.value;
    if (menu.readOnly) return;
    const current = await driver.settings.updateSettings(ref(this), message.kind, value, () => origin.assertCurrent(this));
    if (origin.isCurrent(this)) {
      if (isDesktop(this)) this.agyView.config = { ...this.agyView.config, [message.kind]: current };
      publish(this);
    }
  }),
  attachments(message) {
    assertView(this, message);
    const sel = this.selectionKey();
    this.emit({ t: 'attachments', sel, list: uploadAttachments(sel, this.deviceId) });
  },
  async usage(message) {
    const binding = ConversationRef.capture(this);
    if (message.sel && message.sel !== binding.key) return;
    const account = await readAgyQuota();
    if (!binding.isCurrent(this)) return;
    this.emit({ t: 'usage', sel: binding.key, automatic: message.automatic, context: null, ...account });
  },
  image(message) {
    assertView(this, message);
    if (isDesktop(this)) throw unsupported();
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
    assertView(this, message);
    const current = ConversationRef.capture(this), desktop = isDesktop(this);
    const binding = (desktop ? desktopBinding : agyBinding)(this.deviceId, rootOf(this), message.id, 'pwa');
    const { actions } = await (desktop ? agyDesktopDriver : agyDriver).session.manageSession(binding, { action: 'actions' });
    if (current.isCurrent(this)) this.emit({ t: 'sessionActions', app: AGY, id: message.id, requestId: message.requestId, actions });
  },
  async sessionManage(message) {
    assertView(this, message);
    const current = ConversationRef.capture(this), desktop = isDesktop(this);
    const binding = (desktop ? desktopBinding : agyBinding)(this.deviceId, rootOf(this), message.id, 'pwa');
    const authorize = () => current.assertCurrent(this);
    const result = desktop
      ? await agyDesktopDriver.session.manageSession(binding, { action: message.action, authorize: () => {
        authorize();
        assertNativeSessionUnclaimedByTask(binding);
      } })
      : await manageAcpSession(agyDriver, binding, message.action, message.name, authorize);
    if (desktop && result.archived) publishSessionChange(AGY, binding.threadId, { action: 'archive' }, DESKTOP_WINDOW);
    if (current.isCurrent(this)) await routes.agents.call(this, { silent: true });
    return result;
  },
};

const nativeView = { routes, queue: Object.fromEntries(['read','edit','remove','send'].map(action => [action, function (message) {
  assertView(this, message);
  if (isDesktop(this)) throw unsupported();
  const row = agyDriver.submission.queueAction(ref(this), message.id, action, message.text);
  publish(this); return action === 'read' ? row.t : { queueId: row.id, queued: row.state === 'QUEUED' };
}])) };

export const agyUi = {
  adapter: {
    attach: explained(function (req) { return bind(this, req); }),
    routes,
    async launch(probe) {
      try {
        if (probe) await agyDesktopExecutable();
        else await agyDesktopDriver.runtime.requireRuntime();
        const native = await agyDesktopDriver.runtime.probe();
        if (probe && native.reason === 'agy_desktop_window_not_open') {
          const cli = await agyDriver.runtime.probe();
          if (cli.available) return { app: AGY, status: 'running', launchSupported: false };
          return { app: AGY, status: 'installed', reason: cli.reason };
        }
        return { app: AGY, status: native.available ? 'running' : probe ? 'installed' : 'started', reason: native.reason };
      } catch (error) {
        if (probe && (await agyDriver.runtime.probe()).available) return { app: AGY, status: 'running', launchSupported: false };
        return { app: AGY, status: error.code === 'agy_desktop_executable_unavailable' ? 'missing' : 'failed',
          reason: error.code || 'agy_desktop_handshake_failed' };
      }
    },
    currentRoots() { return [{ root: rootOf(this), host: '' }]; },
    terminalProject() { return { root: rootOf(this), host: '' }; },
    async mentionQuery(q, _category, seq, trigger) {
      const origin = ConversationRef.capture(this);
      const rows = trigger === '@' && !isDesktop(this) ? await agyDriver.files.fileMentions(origin.windowId, q) : [];
      if (origin.isCurrent(this)) this.emit({ t: 'mentions', sel: origin.key, seq, q, rows });
    },
    async setMode() {
      if (this.mode !== 'chat' || !this.agyView || !this.connectionView.matchesDelivery()) return;
      this.stopChatUpdates();
      if (this.connectionView.acceptsDelivery()) {
        const desktop = isDesktop(this), driver = desktop ? agyDesktopDriver : agyDriver;
        this.chatUpdatesStop = watchChatUpdates(this, refresh =>
          driver.events.subscribe(binding => { if (binding.threadId === this.threadId) refresh(); }),
        sent => {
          if (!desktop) return publish(this, sent);
          void refreshDesktop(this, undefined, sent).then(ok => { if (!ok) sent(); }, () => sent());
          return true;
        });
      }
      if (isDesktop(this) && this.threadId) {
        const original = ConversationRef.capture(this);
        const entries = await Promise.allSettled(['model','permission'].map(kind => agyDesktopDriver.settings.readSettings(ref(this), kind)));
        if (!original.isCurrent(this)) return;
        this.agyView.config = Object.fromEntries(entries.flatMap(item => item.value ? [[item.value.kind, item.value]] : []));
      }
      publish(this);
    },
    detach() { this.stopChatUpdates(); this.agyView = null; },
  },
  nativeCapabilities: { headless: nativeView, [DESKTOP]: nativeView },
};
