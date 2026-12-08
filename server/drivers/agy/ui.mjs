import { acpHistoryPage, createAcpWindowUi, scrollAcpHistory } from '../shared/acp-window-ui.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { safeHomePath } from '../../agent/project-paths.mjs';
import { watchChatUpdates } from '../../agent/updates.mjs';
import { ConversationRef } from '../../session/binding.mjs';
import { rememberSelection } from '../../../lib/auth.mjs';
import { publishSessionChange } from '../../../lib/session-library.mjs';
import { pendingUploads } from '../../../lib/uploads.mjs';
import { markSendSubmitted } from '../../core/pwa.mjs';
import { currentOperation } from '../../core/pwa.mjs';
import { currentTaskDiagnostic, diagnosticEvent } from '../../agent/task-diagnostics.mjs';
import { AGY, agy, agyDirectory, agyToolCommand, rejectUnsupported } from './state.mjs';
import { agyBinding, createAgyDriver } from './driver.mjs';
import { historyAttachments } from './content.mjs';
import { agyQueue } from './queue.mjs';
import { withSessionMutation } from '../../core/driver.mjs';
import { assertNativeSessionUnclaimedByTask } from '../../core/driver.mjs';
import { DESKTOP, DESKTOP_WINDOW, agyDesktop, agyDesktopDriver, desktopBinding } from './desktop/runtime.mjs';
import { agyDesktopExecutable } from './desktop/launcher.mjs';
import { requireAgyFusionTools, toolNotReady } from './fusion-mcp.mjs';
import { agyDesktopQuota, readAgyAccountQuota } from './quota.mjs';
import { publishSelectedQuota } from '../../agent/quota-view.mjs';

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
function fusionMainContext(view, required) {
  const binding = fusionMainBinding(view);
  if (!binding) return null;
  const context = view.fusionWorker().controller.context;
  if (context?.app === AGY && context.role === 'main' && context.ref.deviceId === 'fusion:' + binding.id
    && context.ref.threadId === binding.threadId && context.ref.projectPath === binding.project.root) return context;
  if (required) throw toolNotReady();
}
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

function transcriptText(row) {
  const text = row.tool?.title || row.blocks.filter(block => block.type === 'text').map(block => block.text).join('');
  if (row.role !== 'user') return text;
  const names = historyAttachments(row.blocks).filter(item => item.uri)
    .map(item => '@' + (item.name || path.posix.basename(item.uri))).filter(label => !text.includes(label));
  return names.length ? [text, ...names].filter(Boolean).join('\n') : text;
}

function transcriptTool(tool) {
  const output = tool.kind === 'execute' && (Array.isArray(tool.content) ? tool.content : [])
    .filter(block => block.type === 'content' && block.content?.type === 'text')
    .map(block => block.content.text).join('').slice(0, 32000);
  return { kind: tool.kind === 'execute' ? 'command' : tool.kind || 'other',
    cmd: agyToolCommand(tool), ...(output && { output }) };
}

const cli = createAcpWindowUi({
  app: AGY, name, projectFromWindow: value => path.isAbsolute(value || '') ? value : null, nativeTransport: '',
  makeBinding: (deviceId, project, threadId) => agyBinding(deviceId, project, threadId, 'pwa'),
  project: agyDirectory, runtime: agy, driver: agyDriver, queue: agyQueue, labels: reasons, unsupported: rejectUnsupported,
  startView: agyDriver.runtime.probe, renderImages: true, effort: true, retainDrafts: true, mainContext: fusionMainContext,
  capabilities: { editor: false, usage: true, effort: true, attachments: true },
  readHistory: binding => agy.load(binding),
  currentHistory(binding) {
    const history = agy.sessions.get(binding.threadId);
    return history?.cwd === binding.projectPath ? history : { rows: [], config: {} };
  },
  async preparePrompt(binding, { text, mentions, files, main }) {
    const tools = main ? await requireAgyFusionTools(main) : undefined;
    const content = await agyDriver.files.prepareContent(binding, text, {
      file_references: [...new Set(mentions.map(item => item?.path).filter(Boolean))],
    });
    for (const [, file] of files) content.push(await agyDriver.files.uploadAttachment(file));
    if (!content.length) throw Error('消息为空');
    return { content, options: { tools }, beforeSubmit(view) {
      if (main && fusionMainContext(view) !== main) throw toolNotReady();
      tools?.assertReady();
    } };
  },
  mentionFiles: (root, query, trigger) => trigger === '@' ? agyDriver.files.fileMentions(root, query) : [],
  accountUsage: readAgyAccountQuota,
  presentation: {
    text: transcriptText, tool: transcriptTool,
    settingLabel: setting => setting?.items.find(row => row.checked)?.label,
    observePermissions: true, permissionMenu: true, emptyEffort: '', raQueue: binding => binding.origin !== 'fusion',
    session: row => ({ window: path.basename(row.cwd), running: agy.active.has(row.sessionId), lastUsed: row.updatedAt }),
  },
});
export const agyChat = (binding, rows, turn, config = {}, queued, count, offset) => cli.chat(binding, { rows, config }, turn, queued, count, offset);

const isDesktop = view => view.nativeTransport === DESKTOP;
const ref = view => desktopBinding(view.deviceId, view.nativeProject, view.threadId, 'pwa');
const selection = view => ({ id: AGY, app: AGY, windowId: view.windowId, threadId: view.threadId,
  project: { root: view.nativeProject, host: '' } });

function publish(view, sent) {
  if (!view.agyView) return false;
  const binding = ref(view), turn = agyDesktop.active, native = view.agyView.native;
  const active = turn?.binding.threadId === binding.threadId && turn.binding.projectPath === binding.projectPath ? turn : undefined;
  const chat = agyChat(binding, view.agyView.rows || [], active, view.agyView.config, [], view.agyView.count);
  view.emit({ t: 'chat', sel: view.selectionKey(), chat: { ...chat,
    busy: chat.busy || Boolean(native?.busy), waiting: chat.waiting || (native?.waiting ? 'approval' : ''),
    waitingText: chat.waitingText || native?.waitingText || '', raQueue: false, fileReferences: false } }, sent);
  return true;
}
function attached(view, initial = false, materializedFrom) {
  view.emit({ t: 'attached', ...selection(view), title: name, appName: name, project: path.basename(view.nativeProject),
    projectRoot: view.nativeProject, sel: view.selectionKey(), ready: true, initial, materializedFrom });
}
async function bindDesktop(view, req) {
  const origin = ConversationRef.capture(view);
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
    rejectUnsupported();
  const operation = currentOperation();
  const diagnostic = currentTaskDiagnostic();
  operation?.expectReceipt();
  try {
    const turn = await withSessionMutation(binding, 'pwa', async () => {
      const requestId = message.requestId || randomUUID();
      const { nativeResult } = await agyDesktopDriver.submission.send(binding, { mode: 'start', native: {
        requestId, text: String(message.text || ''),
        beforeSubmit: () => origin.assertCurrent(view),
        authorizeCommit: () => {
          origin.assertCurrent(view);
          return markSendSubmitted({ threadId: binding.threadId, requestId });
        },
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

const desktopRoutes = {
  projects: cli.routes.projects, draft: cli.routes.draft,
  usage(message) { return publishSelectedQuota(this, message, { context: null, read: agyDesktopQuota }); }, attachments: cli.routes.attachments,
  removeAttachment: cli.routes.removeAttachment,
  async agents(message) {
    const origin = ConversationRef.capture(this), root = this.nativeProject;
    const rows = await agyDesktopDriver.session.listSessions(root);
    if (!origin.isCurrent(this)) return;
    this.emit({ t: 'agents', app: AGY, sel: origin.key, silent: message.silent === true,
      list: [{ id: 'new', title: '＋ 新建会话', workspace: root, ui: true }, ...rows.map(row => ({
        id: row.sessionId, title: row.title || name, workspace: row.cwd, window: path.basename(row.cwd),
        current: row.sessionId === origin.threadId, running: row.busy, lastUsed: row.updatedAt,
      }))] });
  },
  openAgent: explained(function (message) {
    return bindDesktop(this, { project: { root: this.nativeProject }, ...(message.id === 'new' ? { newSession: true } : { threadId: message.id }) });
  }),
  newProjectChat: explained(function () { return bindDesktop(this, { project: { root: this.nativeProject }, newSession: true }); }),
  openProject: explained(function (message) { return bindDesktop(this, { project: { root: message.path }, newSession: message.newSession }); }),
  newProject: explained(function () { throw Object.assign(Error('agy_desktop_project_not_bound'), { code: 'agy_desktop_project_not_bound' }); }),
  send: explained(function (message) {
    if (message.submit === false) return cli.routes.draft.call(this, message);
    assertView(this, message);
    return sendDesktop(this, message);
  }),
  async stop(message) {
    assertView(this, message);
    const binding = ref(this), turn = agyDesktop.active;
    if (!turn || turn.binding.threadId !== binding.threadId || turn.binding.deviceId !== binding.deviceId) return false;
    await agyDesktopDriver.control.cancel(binding, { turn, authorize: () => assertView(this, message) });
    await refreshDesktop(this);
    return true;
  },
  codexRequest: rejectUnsupported,
  async click(message) {
    let clicked = false;
    try {
      assertView(this, message);
      const binding = ref(this), turn = agyDesktop.active;
      if (!turn || turn.binding.threadId !== binding.threadId || turn.binding.deviceId !== binding.deviceId
          || !message.item?.startsWith('permission:')) return false;
      clicked = await agyDesktopDriver.control.approve(binding, { turn, requestId: message.item.slice(11),
        decision: message.actionId, authorize: () => assertView(this, message) });
      await refreshDesktop(this);
      return clicked;
    } finally {
      this.emit({ t: 'clickDone', sel: message.sel, item: message.item, actionId: message.actionId, requestId: message.requestId, clicked });
    }
  },
  refresh() { return refreshDesktop(this); },
  scrollChat(message) {
    const view = this.agyView;
    return scrollAcpHistory(this, message, cursor => acpHistoryPage(view.rows || [], cursor, view, (rows, offset) =>
      agyChat(ref(this), rows, undefined, view.config, [], rows.length, offset).items),
    () => { if (view) view.count += 80; return publish(this); });
  },
  openMenu: explained(async function (message) {
    const original = ConversationRef.capture(this);
    const menu = await agyDesktopDriver.settings.readSettings(ref(this), message.kind);
    original.assertCurrent(this);
    this.emit({ t: 'menu', kind: message.kind, items: menu.items, requestId: message.requestId, sel: original.key });
  }),
  pickMenu: explained(async function (message) {
    assertView(this, message);
    const origin = ConversationRef.capture(this);
    const menu = await agyDesktopDriver.settings.readSettings(ref(this), message.kind);
    const value = menu.items.find(item => item.id === message.name || item.label === message.label)?.value;
    if (menu.readOnly) return;
    const current = await agyDesktopDriver.settings.updateSettings(ref(this), message.kind, value, () => origin.assertCurrent(this));
    if (origin.isCurrent(this)) {
      this.agyView.config = { ...this.agyView.config, [message.kind]: current };
      publish(this);
    }
  }),
  image: rejectUnsupported,
  async sessionActions(message) {
    assertView(this, message);
    const current = ConversationRef.capture(this);
    const binding = desktopBinding(this.deviceId, this.nativeProject, message.id, 'pwa');
    const { actions } = await agyDesktopDriver.session.manageSession(binding, { action: 'actions' });
    if (current.isCurrent(this)) this.emit({ t: 'sessionActions', app: AGY, id: message.id, requestId: message.requestId, actions });
  },
  async sessionManage(message) {
    assertView(this, message);
    const current = ConversationRef.capture(this);
    const binding = desktopBinding(this.deviceId, this.nativeProject, message.id, 'pwa');
    const result = await agyDesktopDriver.session.manageSession(binding, { action: message.action, authorize: () => {
      current.assertCurrent(this);
      assertNativeSessionUnclaimedByTask(binding);
    } });
    if (result.archived) publishSessionChange(AGY, binding.threadId, { action: 'archive' }, DESKTOP_WINDOW);
    if (current.isCurrent(this)) await desktopRoutes.agents.call(this, { silent: true });
    return result;
  },
};

export const agyUi = {
  adapter: {
    attach: explained(function (req) {
      if (req.project?.host) throw Error('Antigravity CLI 仅支持本机项目');
      return req.windowId === DESKTOP_WINDOW || req.transport === DESKTOP ? bindDesktop(this, req) : cli.attach.call(this, req);
    }),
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
    currentRoots: cli.roots,
    terminalProject() { return cli.roots.call(this)[0]; },
    async mentionQuery(q, _category, seq, trigger) {
      const origin = ConversationRef.capture(this);
      if (!isDesktop(this)) return cli.routes.mentionQuery.call(this, { sel: origin.key, seq, q, trigger });
      this.emit({ t: 'mentions', sel: origin.key, seq, q, rows: [] });
    },
    async setMode() {
      if (!isDesktop(this)) return cli.setMode.call(this);
      if (this.mode !== 'chat' || !this.agyView || !this.connectionView.matchesDelivery()) return;
      this.stopChatUpdates();
      if (this.connectionView.acceptsDelivery()) {
        this.chatUpdatesStop = watchChatUpdates(this, refresh =>
          agyDesktopDriver.events.subscribe(binding => { if (binding.threadId === this.threadId) refresh(); }),
        sent => {
          void refreshDesktop(this, undefined, sent).then(ok => { if (!ok) sent(); }, () => sent());
          return true;
        });
      }
      if (this.threadId) {
        const original = ConversationRef.capture(this);
        const entries = await Promise.allSettled(['model','permission'].map(kind => agyDesktopDriver.settings.readSettings(ref(this), kind)));
        if (!original.isCurrent(this)) return;
        this.agyView.config = Object.fromEntries(entries.flatMap(item => item.value ? [[item.value.kind, item.value]] : []));
      }
      publish(this);
    },
    detach() { this.stopChatUpdates(); this.agyView = null; cli.detach.call(this); },
  },
  nativeCapabilities: { headless: cli, [DESKTOP]: { routes: desktopRoutes, queue: Object.fromEntries(
    ['read', 'edit', 'remove', 'send'].map(action => [action, rejectUnsupported])) } },
};
