import { publishSelectedQuota } from '../../agent/quota-view.mjs';
import { readClaudeQuota } from './quota.mjs';
import { timing } from '../../task-timing.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ConversationRef, SessionBinding } from '../../session/binding.mjs';
import { SourceRef, projectWritablePath } from '../../session/source-ref.mjs';
import { safeHomePath, projectList, createProjectFolder } from '../../agent/project-paths.mjs';
import { invalidateSelection, rememberSelection } from '../../../lib/auth.mjs';
import { projectPathAllowed, samePath } from '../../../lib/platform.mjs';
import { resolveLocal, writeTextFile } from '../../../lib/files.mjs';
import { uploads, pendingUploads, uploadAttachments, removeUpload, updateUpload, consumePendingUploads } from '../../../lib/uploads.mjs';
import { publishSessionChange, rememberSessionMessage, rememberSessionStatuses, removeLibrarySession } from '../../../lib/session-library.mjs';
import { cdpRead, awaitCdpRead } from '../../cdp.mjs';
import { currentOperation, withOperation } from '../../core/pwa.mjs';
import { markSendSubmitted } from '../../core/pwa.mjs';
import { diagnosticEvent } from '../../agent/task-diagnostics.mjs';
import { watchChatUpdates } from '../../agent/updates.mjs';
import { beginNativeAppend, claudeAppendNotices,
  nativeAppendReceipt, updateNativeAppend, watchClaudeQueue } from './queue.mjs';
import { claudeCode, claudeDirectory, sameClaudeConversation } from './state.mjs';
import { UUID } from './protocol.mjs';
import { claudeSettings } from './settings.mjs';
import { claudeDriver } from './driver.mjs';
import { allFusionRuns } from '../../fusion/state.mjs';

function fusionMainContext(view, thread = view.threadId, directory = view.windowId) {
  const run = view.fusionRun;
  if (!thread || !run || run.removedAt) return null;
  const context = view.fusionWorker().controller.context;
  return context?.app === 'claude' && context.controller && context.ref.threadId === thread
    && context.ref.projectPath === directory ? context : null;
}
import { claudeChat, conversationRows, modelLabel, runOf, settingsKey } from './chat.mjs';
import { chatItems, contextUsage, fileChanges, lastRun, transcriptRows } from './transcript.mjs';
import { catalogSession, claudeRef, noteSessionMutation, sessionTitle, settleClaudeOverview } from './overview.mjs';

const PAGE = 30;
const OLDER = 60;
const PDF_REQUEST_LIMIT = 30_000_000;
const FOREIGN_POLL_MS = 4000;
const NEW = 'new:';
const name = 'Claude Code';
const REASONS = {
  session_busy_or_waiting: '该会话正在运行，或正被其他 Claude Code 窗口使用，请稍后再试',
  native_session_missing: 'Claude Code 会话已不存在，请刷新列表',
  native_session_archived: '该会话已归档，请从列表重新选择',
  claude_cli_unavailable: 'Claude Code 命令行当前不可用',
  claude_metadata_unavailable: '读取 Claude Code 模型与命令超时',
  native_setting_not_available: 'Claude Code 未切换到所选设置',
  claude_session_mutation_unconfirmed: 'Claude Code 尚未确认会话操作，请刷新列表核对',
};

const native = (s, threadId, root) => claudeRef(s.deviceId, threadId, root);
const fromView = s => fusionMainContext(s)?.ref || native(s, s.threadId, s.windowId);
const selected = s => ({ app: 'claude', id: 'claude', windowId: s.windowId, threadId: s.threadId,
  project: { root: s.windowId, host: '' } });
const attached = (s, initial = false, materializedFrom) => s.emit({
  t: 'attached', ...selected(s), title: name, appName: name, project: path.basename(s.windowId),
  sel: s.selectionKey(), ready: true, initial, materializedFrom,
});
const assertView = (s, m) => {
  if (m.sel && m.sel !== s.selectionKey()) throw Error('会话已切换，操作未执行');
};
const localDirectory = value => claudeDirectory(safeHomePath(value).real);
const fastMenuState = ({ value, items }) => {
  const unavailable = items.find(item => item.disabled);
  return { on: value === 'on', disabled: Boolean(unavailable),
    description: unavailable?.sub || '下一轮请求，实际状态以原生回执为准' };
};
const explained = action => async function (m) {
  try { return await action.call(this, m); }
  catch (error) {
    const message = REASONS[error?.code];
    throw message ? Object.assign(Error(message, { cause: error }), { code: error.code, outcomeUnknown: error.outcomeUnknown === true }) : error;
  }
};

function setHistory(view, history) {
  const anchor = view.rows?.[view.start]?.id;
  const rows = view.rows = transcriptRows(history);
  const at = anchor ? rows.findIndex(row => row.ids.includes(anchor)) : -1;
  view.start = at >= 0 ? at : Math.max(0, rows.length - PAGE);
  view.loadedAt = Date.now();
}

function viewRows(s) {
  const view = s.claudeView, active = s.threadId ? claudeCode.viewing(fromView(s)) : null;
  if (active) Object.assign(view, { lastTurn: active, live: active.live });
  return conversationRows(view.rows, view.lastTurn, view.live);
}

function publish(s, sent) {
  const view = s.claudeView;
  if (!view) return false;
  const ref = fromView(s), rows = viewRows(s);
  const chat = claudeChat(ref, rows, { start: view.start, tools: view.tools, turn: view.lastTurn });
  if (ref.threadId) {
    const run = runOf(ref, lastRun(rows));
    rememberSessionStatuses([{ app: 'claude', threadId: ref.threadId, busy: chat.busy,
      waiting: chat.waiting === 'question' ? 'q:' : chat.waiting, run, statusKnown: chat.busy || !!run && run.status !== 'unknown' }]);
  }
  const appendNotices = claudeAppendNotices(ref);
  const active = claudeCode.interactive(ref);
  s.emit({ t: 'chat', sel: s.selectionKey(), chat: { ...chat, queued: claudeDriver.submission.readQueue(ref), appendNotices,
    claudeCanAppend: claudeCode.canAppendNext(active), windowed: true, earlier: view.start > 0, empty: !s.threadId } }, sent);
}

// Reads the native transcript outside the command that triggered it. Only the
// conversation that asked may receive the rows.
async function reload(s) {
  const view = s.claudeView, binding = ConversationRef.capture(s);
  if (!view || !binding.threadId) return false;
  if (view.reloading) {
    view.reloadAgain = true;
    return view.reloading;
  }
  return view.reloading = (async () => {
    let changed = false;
    do {
      view.reloadAgain = false;
      const turn = view.lastTurn;
      const history = await cdpRead.run(null, () => claudeDriver.session.readHistory(native(s, binding.threadId, binding.windowId))).catch(() => null);
      if (!history || s.claudeView !== view || !binding.isCurrent(s)) return false;
      setHistory(view, history);
      // A finished turn's frames are in the transcript now, or never will be.
      if (turn?.released && view.lastTurn === turn) Object.assign(view, { live: [], reloadedTurn: turn });
      changed = true;
    } while (view.reloadAgain);
    return changed;
  })().finally(() => { view.reloading = null; });
}

// Another Claude Code window can append to this transcript.
async function foreignChange(s) {
  const view = s.claudeView, ref = fromView(s);
  if (!view || !ref.threadId || claudeCode.viewing(ref) || view.reloading || view.checking) return false;
  view.checking = true;
  try {
    const info = await cdpRead.run(null, () => claudeDriver.session.readSession(ref, { newSession: true })).catch(() => null);
    const stamp = info && info.lastModified + ':' + info.fileSize;
    const previous = view.stamp;
    if (stamp) view.stamp = stamp;
    return !!stamp && !!previous && stamp !== previous && await reload(s);
  } finally { view.checking = false; }
}

function watch(s) {
  return watchChatUpdates(s, refresh => {
    const stop = claudeDriver.events.watchView(binding => {
      if (binding.threadId !== s.threadId || binding.projectPath !== s.windowId) return;
      const turn = s.claudeView?.lastTurn;
      if (turn?.released && s.claudeView.reloadedTurn !== turn) void reload(s).then(refresh, () => {});
      refresh();
    });
    const stopQueue = watchClaudeQueue(binding => {
      if (sameClaudeConversation(binding, fromView(s))) refresh();
    });
    const timer = setInterval(() => { void foreignChange(s).then(changed => { if (changed) refresh(); }, () => {}); }, FOREIGN_POLL_MS);
    timer.unref?.();
    return () => {
      stop();
      stopQueue();
      clearInterval(timer);
    };
  }, sent => publish(s, sent));
}

async function bind(s, req) {
  const origin = ConversationRef.capture(s);
  if (req.project?.host || req.threadId && !UUID.test(req.threadId)) throw Error('Claude Code 会话或项目不匹配');
  await awaitCdpRead(claudeCode.sdk());
  const directory = await localDirectory(req.project?.root || (path.isAbsolute(req.windowId || '') ? req.windowId : undefined));
  let id = req.threadId || '';
  if (!id && !req.newSession) {
    const sessions = await awaitCdpRead(claudeDriver.session.listSessions(directory));
    for (const row of sessions) {
      if (await claudeDirectory(row.cwd).catch(() => null) === directory) { id = row.sessionId; break; }
    }
  }
  const ref = native(s, id, directory);
  const currentTurn = id ? claudeCode.viewing(ref) : null;
  const reserved = id && allFusionRuns().some(run => run.bindings.some(binding =>
    binding.id === run.main.bindingId && binding.app === 'claude' && binding.threadId === id
    && !binding.project.host && binding.project.root === directory && binding.nativeProject?.reserved === true));
  const info = id ? await awaitCdpRead(claudeDriver.session.readSession(ref, { newSession: !!currentTurn || !!reserved })) : null;
  const history = info ? await awaitCdpRead(claudeDriver.session.readHistory(ref)) : [];
  origin.assertCurrent(s);
  cdpRead.getStore()?.throwIfAborted();
  s.replaceBinding({ app: 'claude', targetId: 'claude', windowId: directory, threadId: id, selectedThread: id,
    cdp: null, editorCdp: null, bindingReady: true, selectionHome: false, winTitle: name });
  s.claudeView = { tools: new Set(), live: [], ...(currentTurn && { lastTurn: currentTurn }) };
  setHistory(s.claudeView, history);
  rememberSelection(s.deviceId, selected(s));
  attached(s, req.initial === true);
  await s.setMode(s.mode, true);
}

async function list(s, m) {
  const origin = ConversationRef.capture(s);
  const rows = await awaitCdpRead(claudeDriver.session.listSessions());
  origin.assertCurrent(s);
  const { home } = safeHomePath();
  s.emit({ t: 'agents', app: 'claude', sel: origin.key, silent: m.silent === true,
    list: [{ id: NEW + encodeURIComponent(origin.windowId), title: '＋ 新建会话', workspace: origin.windowId,
      window: path.basename(origin.windowId), group: '', ui: true },
    ...rows.filter(row => projectPathAllowed(row.cwd, home)).sort((a, b) => b.lastModified - a.lastModified).map(row => ({
      id: row.sessionId, title: sessionTitle(row), workspace: row.cwd, window: path.basename(row.cwd), group: '',
      current: row.sessionId === origin.threadId, running: claudeCode.busy(row.sessionId) || row.nativeBusy === true,
      lastUsed: row.lastModified,
    }))] });
}

async function sessionRef(s, id) {
  if (!UUID.test(String(id || ''))) throw Error(REASONS.native_session_missing);
  if (id === s.threadId) return fromView(s);
  if (!catalogSession(id)) await awaitCdpRead(settleClaudeOverview(id));
  const row = catalogSession(id);
  if (!row) throw Error(REASONS.native_session_missing);
  return native(s, id, row.directory);
}

// Add UI/library effects only after the driver observes the native mutation.
export async function manageClaudeSession(ref, action, title, upToMessageId) {
  if (action === 'actions') return claudeDriver.session.manageSession(ref, { action });
  if (action === 'fork') {
    const { nativeResult } = await claudeDriver.session.manageSession(ref, {
      action, title: String(title || '').trim().slice(0, 80), upToMessageId,
    });
    noteSessionMutation(nativeResult.thread_id);
    return nativeResult;
  }
  const act = action === 'remove' ? 'delete' : action;
  const next = String(title || '').trim().slice(0, 200), id = ref.threadId;
  try {
    await claudeDriver.session.manageSession(ref, { action: act, title: next });
  } catch (error) {
    if (error.code === 'native_operation_unsupported') throw Error('不支持的 Claude Code 会话操作');
    if (error.code === 'invalid_session_name') throw Error('会话名称不能为空');
    if (REASONS[error.code]) throw Object.assign(Error(REASONS[error.code], { cause: error }),
      error.outcomeUnknown ? { outcomeUnknown: true } : {});
    throw error;
  } finally { noteSessionMutation(id); }
  if (act === 'rename') publishSessionChange('claude', id, { action: 'rename', title: next });
  else if (act === 'archive') publishSessionChange('claude', id, { action: 'archive' });
  else {
    claudeSettings.remove(id);
    invalidateSelection({ app: 'claude', threadId: id, project: { root: ref.projectPath, host: '' } });
    removeLibrarySession('claude', id, 'delete');
  }
  return { ok: true };
}

async function projectFile(binding, ref) {
  const source = new SourceRef('chat-file', { binding, root: binding.windowId });
  const file = await resolveLocal({ root: source.root, host: '' }, ref);
  let target;
  try { target = await projectWritablePath(source, file.path); }
  catch (error) { throw error.code ? error : Error('只能打开或修改当前项目里的文件', { cause: error }); }
  return { ...file, path: target };
}

const routes = {
  agents(m) { return list(this, m); },
  openAgent: explained(async function (m) {
    if (m.id.startsWith(NEW)) return bind(this, { project: { root: decodeURIComponent(m.id.slice(NEW.length)) }, newSession: true });
    const ref = await sessionRef(this, m.id);
    return bind(this, { project: { root: ref.projectPath }, threadId: ref.threadId });
  }),
  newProjectChat() { return bind(this, { project: { root: this.windowId }, newSession: true }); },
  openProject(m) { return bind(this, { project: { root: m.path }, newSession: m.newSession }); },
  newProject(m) { return bind(this, { project: { root: createProjectFolder(m.parent, m.name) }, newSession: true }); },
  async projects(m) {
    const origin = ConversationRef.capture(this), data = projectList(m.path || '');
    if (!m.path) {
      const rows = await awaitCdpRead(claudeCode.catalog()).catch(() => []);
      origin.assertCurrent(this);
      data.recent = [...new Set(rows.sort((a, b) => b.lastModified - a.lastModified).map(row => row.cwd))]
        .map(root => ({ name: path.basename(root), path: root }));
    }
    this.emit({ t: 'projects', ...data });
  },
  draft(m) {
    assertView(this, m);
    const read = m.text === undefined;
    this.claudeDrafts ||= new Map();
    const sel = this.selectionKey();
    if (!read) this.claudeDrafts.set(sel, { text: String(m.text || '') });
    this.emit({ t: 'draftAck', sel, ok: true, text: this.claudeDrafts.get(sel)?.text || '', read,
      draftEpoch: this.draftEpoch || '', revision: m.revision });
  },
  send: explained(async function (m) {
    if (m.submit === false) return routes.draft.call(this, m);
    assertView(this, m);
    const origin = ConversationRef.capture(this), signal = cdpRead.getStore(), operation = currentOperation();
    const prompt = typeof m.text === 'string' ? m.text : '';
    const files = pendingUploads(origin.key, this.deviceId);
    if (m.goal === true) await awaitCdpRead(claudeDriver.goal.verifyCommand(fromView(this), prompt, files.length,
      () => origin.assertCurrent(this)));
    if (m.when === 'queue') {
      if (!origin.threadId || files.length) throw Error('RA 排队只接受已有 Claude 会话的文本消息');
      const ref = fromView(this);
      await claudeDriver.session.readSession(ref);
      signal?.throwIfAborted();
      origin.assertCurrent(this);
      await markSendSubmitted({ threadId: origin.threadId, project: origin.windowId, requestId: m.requestId });
      const { nativeResult: row } = await claudeDriver.submission.send(ref, {
        mode: 'queue', native: { id: m.requestId, text: prompt },
      });
      this.emit({ t: 'sent', requestId: m.requestId, sel: origin.key, draft: m.draft, queueId: row.id,
        queued: row.state === 'QUEUED', pending: row.state === 'UNKNOWN' || row.state === 'SUBMITTING',
        ...(row.native_message_id && { messageId: row.native_message_id }), message: '已加入 RA 队列，下一轮发送' });
      return;
    }
    if (m.when === 'now') {
      if (!origin.threadId || files.length || !prompt.trim() || Buffer.byteLength(prompt) > 16000 || !UUID.test(m.requestId || ''))
        throw Error('原生追加只接受当前 Claude 会话的文本消息');
      const ref = fromView(this), id = m.requestId;
      const emit = result => withOperation(operation, () => this.emit({ t: 'sent', requestId: id, sel: origin.key,
        draft: m.draft, queueId: id, ...(result.native_message_id && { messageId: result.native_message_id }),
        queued: ['NATIVE_QUEUED', 'NATIVE_RUNNING'].includes(result.state),
        pending: ['NATIVE_SUBMITTING', 'UNKNOWN'].includes(result.state),
        message: result.disposition === 'same_turn' ? '原生结果确认同轮追加'
          : result.disposition === 'next_turn' ? 'Claude 将追加作为下一轮' : '原生追加待轮次回执' }));
      const previous = nativeAppendReceipt(ref, id, prompt);
      if (previous) return emit(previous);
      const receipt = Promise.withResolvers();
      let sent = false;
      await claudeDriver.submission.send(ref, {
        mode: 'steer',
        native: {
          id, text: prompt,
          beforeSubmit: async original => {
            signal?.throwIfAborted();
            origin.assertCurrent(this);
            await markSendSubmitted({ threadId: origin.threadId, project: origin.windowId, requestId: id });
            beginNativeAppend(ref, id, original, prompt);
          },
          update: result => {
            const row = updateNativeAppend(ref, id, result);
            if (row.state !== 'UNKNOWN' || !sent) {
              emit(row);
              sent = row.state !== 'UNKNOWN';
            }
            receipt.resolve();
          }
        },
      });
      // Release the request even if native acceptance is still pending; the operation keeps its original UUID.
      let timer;
      try {
        await Promise.race([receipt.promise, new Promise(resolve => { timer = setTimeout(resolve, timing('claude_append_wait')); })]);
        if (!sent) emit(nativeAppendReceipt(ref, id, prompt));
      } finally { clearTimeout(timer); }
      return;
    }
    if (m.when && m.when !== 'idle') throw Error('Claude Code 不支持此发送方式');
    if (!prompt.trim() && !files.length || Buffer.byteLength(prompt) > 16000) throw Error('消息为空或过长');
    const hasPdf = files.some(([, file]) => path.extname(file.name).toLowerCase() === '.pdf');
    const tooLarge = 'PDF 和其他附件合计超过 Claude 原生请求限制，请分批发送';
    if (hasPdf && files.reduce((size, [, file]) => size + file.size, 0) > PDF_REQUEST_LIMIT * 3 / 4)
      throw Error(tooLarge);
    const blocks = await Promise.all(files.map(([, file]) => claudeDriver.files.uploadAttachment(file)));
    if (hasPdf && Buffer.byteLength(JSON.stringify(blocks)) > PDF_REQUEST_LIMIT) throw Error(tooLarge);
    signal?.throwIfAborted();
    origin.assertCurrent(this);
    const created = !origin.threadId;
    const id = origin.threadId || randomUUID();
    const messageId = randomUUID();
    diagnosticEvent('baseline', { reason: 'native_reservation_id', thread_id: id, expected_message_id: messageId });
    const view = this.claudeView;
    const draft = this.claudeDrafts?.get(origin.key);
    const main = fusionMainContext(this, id, origin.windowId);
    const choice = claudeSettings.get(origin.threadId || origin.windowId);
    const ref = main?.ref || native(this, id, origin.windowId);
    const model = choice.model || this.fusionRun?.main.model;
    const effort = choice.effort || this.fusionRun?.main.effort;
    let binding = origin;
    const { nativeResult: turn } = await claudeDriver.submission.send(ref, {
      mode: 'start',
      native: {
        requestId: m.requestId || messageId,
        messageId, prompt, ...choice, created: created || main?.native.reserved === true,
        ...(main && { controller: main.controller,
          model: model === 'default' ? '' : model, effort: effort === 'default' ? '' : effort }),
        ...(blocks.length && { content: [...(prompt.trim() ? [{ type: 'text', text: prompt }] : []), ...blocks] }),
        beforeSubmit: async () => {
          signal?.throwIfAborted();
          origin.assertCurrent(this);
          await markSendSubmitted({ threadId: id, project: origin.windowId, requestId: m.requestId || messageId, messageId, method: 'query' });
          diagnosticEvent('submit', { reason: 'native_write_started', thread_id: id, method: 'query',
            expected_message_id: messageId, native_request_id: m.requestId || messageId });
          if (!created) return;
          SessionBinding.commit(this, { threadId: id, selectedThread: id });
          binding = ConversationRef.capture(this);
          claudeSettings.inherit(origin.windowId, id);
          for (const [, file] of pendingUploads(origin.key, this.deviceId)) updateUpload(file, { sel: binding.key });
          if (draft) {
            this.claudeDrafts.delete(origin.key);
            this.claudeDrafts.set(binding.key, draft);
          }
          rememberSelection(this.deviceId, selected(this));
          attached(this, false, origin.key);
          this.stopChatUpdates();
          this.chatUpdatesStop = watch(this);
        }
      },
    });
    Object.assign(view, { lastTurn: turn, live: turn.live });
    if (view.rows.length - view.start > PAGE * 2) view.start = view.rows.length - PAGE;
    this.draftEpoch = m.draftEpoch || this.draftEpoch;
    operation?.expectReceipt();
    const receipt = async () => {
      const { outcome } = await claudeDriver.submission.readReceipt(turn, timing('claude_ack'), { tolerateReadError: true });
      const observed = turn.snapshot();
      diagnosticEvent('receipt', { reason: observed.errorCode || (outcome === 'submitted' ? 'readback_matched' : 'readback_unconfirmed'),
        native_reason: observed.reason, thread_id: id, expected_message_id: messageId,
        observed_message_id: outcome === 'submitted' ? messageId : undefined, native_result_id: observed.resultId });
      operation?.releaseReceipt();
      const common = { requestId: m.requestId, sel: binding.key, materializedFrom: created ? origin.key : undefined };
      if (outcome === 'submitted') {
        if (main) main.native.reserved = false;
        rememberSessionMessage('claude', id, Date.now());
        if (this.claudeDrafts?.get(binding.key) === draft) this.claudeDrafts?.delete(binding.key);
        const consumedUploadIds = consumePendingUploads(files, binding.key);
        if (files.length) this.emit({ t: 'attachments', sel: binding.key, list: uploadAttachments(binding.key, this.deviceId) });
        this.emit({ t: 'sent', ...common, draft: m.draft, queued: false, messageId, consumedUploadIds });
      } else this.emit({ t: 'sendFailed', ...common, unknown: true, message: 'Claude Code 原生接收回执待确认' });
      if (binding.isCurrent(this)) publish(this);
    };
    void cdpRead.run(null, () => withOperation(operation, receipt)).catch(() => {});
    if (binding.isCurrent(this)) publish(this);
  }),
  async stop(m) {
    assertView(this, m);
    const turn = claudeCode.interactive(fromView(this));
    if (!turn) return false;
    if ((await claudeDriver.control.cancel(fromView(this), { turn })).outcome !== 'submitted') throw Error('Claude Code 停止请求的原生回执待确认');
    return true;
  },
  async refresh() {
    const binding = ConversationRef.capture(this);
    if (this.mode !== 'chat') return;
    await awaitCdpRead(reload(this));
    if (binding.isCurrent(this)) publish(this);
  },
  async scrollChat(m) {
    if (!m.history) return;
    assertView(this, m);
    const origin = ConversationRef.capture(this), view = this.claudeView, { threadId, key: sel } = origin;
    if (threadId && !view.start) await awaitCdpRead(reload(this));
    origin.assertCurrent(this);
    if (view.start > 0) {
      const all = viewRows(this), start = Math.max(0, view.start - OLDER);
      const rows = all.slice(start, view.start);
      view.start = start;
      this.emit({ t: 'historyPage', sel, requestId: m.requestId, thread: threadId,
        items: chatItems(rows, { all, tools: view.tools }).items, earlier: start > 0 });
    }
    this.emit({ t: 'historyDone', sel, requestId: m.requestId, earlier: view.start > 0 });
  },
  toolDetails(m) {
    if (m.sel !== this.selectionKey() || !this.claudeView) return;
    if (m.open) this.claudeView.tools.add(String(m.i));
    else this.claudeView.tools.delete(String(m.i));
    publish(this);
  },
  async click(m) {
    let clicked = false, unknown = false;
    try {
      assertView(this, m);
      if (typeof m.item !== 'string' || !m.item.startsWith('permission:')) return false;
      const turn = claudeCode.interactive(fromView(this));
      const receipt = await claudeDriver.control.approve(fromView(this), { turn, requestId: m.item.slice(11), decision: m.actionId });
      clicked = receipt.outcome === 'submitted';
      unknown = !clicked;
      return clicked;
    } finally {
      this.emit({ t: 'clickDone', sel: m.sel, item: m.item, actionId: m.actionId, requestId: m.requestId, clicked, unknown });
    }
  },
  async opencodeQuestion(m) {
    assertView(this, m);
    const turn = claudeCode.interactive(fromView(this));
    const receipt = await claudeDriver.control.answerQuestion(fromView(this), {
      turn, requestId: m.id, decision: m.reject === true ? 'reject' : 'once', answers: m.answers,
    });
    if (receipt.outcome !== 'submitted') throw Error('Claude Code 提问回复的原生回执待确认');
    return true;
  },
  attachments(m) {
    assertView(this, m);
    const sel = this.selectionKey();
    this.emit({ t: 'attachments', sel, list: uploadAttachments(sel, this.deviceId) });
    return { ok: true };
  },
  image(m) {
    assertView(this, m);
    const upload = uploads.get(m.uploadId), sel = this.selectionKey();
    if (!upload || upload.deviceId !== this.deviceId) throw Error('图片上传已失效');
    if (upload.sel && upload.sel !== sel) throw Error('上传所属会话不匹配');
    updateUpload(upload, { pending: true, sel });
    this.emit({ t: 'attachments', sel, list: uploadAttachments(sel, this.deviceId) });
    return m.uploadId;
  },
  removeAttachment(m) {
    assertView(this, m);
    const sel = this.selectionKey(), file = uploads.get(m.id);
    if (file && file.deviceId === this.deviceId && file.pending && file.sel === sel) removeUpload(m.id);
    this.emit({ t: 'attachments', sel, list: uploadAttachments(sel, this.deviceId) });
    return { ok: true };
  },
  async usage(m) {
    if (!this.claudeView) return;
    const ref = fromView(this), turn = this.claudeView.lastTurn;
    return publishSelectedQuota(this, m, {
      context: contextUsage(viewRows(this), {
        model: claudeSettings.get(settingsKey(ref)).model, label: value => modelLabel(ref.projectPath, value),
        limits: claudeCode.contextLimits, result: turn?.result,
      }),
      read: () => readClaudeQuota({ automatic: m.automatic, event: turn?.rateLimit || turn?.result?.rateLimit }),
    });
  },
  openMenu: explained(async function (m) {
    const binding = ConversationRef.capture(this), ref = fromView(this);
    const menu = await awaitCdpRead(claudeDriver.settings.readSettings(ref, m.kind));
    const speed = m.kind === 'model' ? await awaitCdpRead(claudeDriver.settings.readSettings(ref, 'fast')) : null;
    binding.assertCurrent(this);
    this.emit({ t: 'menu', kind: m.kind, requestId: m.requestId, sel: binding.key, items: menu.items,
      model: modelLabel(ref.projectPath, claudeSettings.get(settingsKey(ref)).model),
      ...(speed?.items.length && { fast: fastMenuState(speed) }) });
  }),
  pickMenu: explained(async function (m) {
    assertView(this, m);
    const binding = ConversationRef.capture(this), ref = fromView(this);
    const { nativeResult: menu } = await awaitCdpRead(claudeDriver.settings.updateSettings(ref, m.kind, m.kind === 'fast' ? m.label : m.name || m.label,
      () => binding.assertCurrent(this)));
    if (!binding.isCurrent(this)) return;
    if (m.kind === 'fast') this.emit({ t: 'fastState', sel: binding.key, fast: fastMenuState(menu) });
    publish(this);
  }),
  async sessionActions(m) {
    const ref = await sessionRef(this, m.id);
    const { actions } = await manageClaudeSession(ref, 'actions');
    this.emit({ t: 'sessionActions', app: 'claude', id: m.id, requestId: m.requestId, actions });
  },
  async sessionManage(m) {
    assertView(this, m);
    if (m.upToMessageId && (m.action !== 'fork' || m.id !== this.threadId)) throw Error('分叉轮次不属于当前会话');
    const result = await manageClaudeSession(await sessionRef(this, m.id), m.action, m.name, m.upToMessageId);
    await list(this, m);
    if (m.action === 'fork') this.emit({ t: 'status', ok: true, msg: '已分叉会话 ' + result.thread_id });
    return result;
  },
  file(m) {
    const binding = ConversationRef.capture(this);
    return this.openFile(m.path, m.diff || '', m.changes === true, m.requestId, {
      root: binding.windowId, resolve: ref => projectFile(binding, ref),
      theme: async () => this.dark === false ? 'light-plus' : 'dark-plus',
    });
  },
  async saveFile(m) {
    const binding = ConversationRef.capture(this);
    if (m.host || m.root && !samePath(m.root, binding.windowId)) throw Error('文件来源项目已切换，请重新打开');
    const { path: target } = await projectFile(binding, m.path);
    binding.assertCurrent(this);
    const receipt = await writeTextFile(target, m.text, { expected: m.expected_sha256, requireVersion: true });
    this.emit({ t: 'saved', requestId: m.requestId, path: m.path, host: '', ok: true, ...receipt });
  },
  changes() {
    const root = this.windowId;
    this.emit({ t: 'changes', historical: true, actions: [], files: fileChanges(viewRows(this)).map(({ file, add, del }) => {
      const relative = path.relative(root, path.resolve(root, file));
      return { name: relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file, add, del };
    }) });
  },
};

export const discoverClaude = claudeDriver.runtime.discover;

export const adapter = {
  attach: explained(function (req) { return bind(this, req); }),
  routes,
  currentRoots() { return [{ root: this.windowId, host: '' }]; },
  terminalProject() { return { root: this.windowId, host: '' }; },
  // '/' suggests native slash commands; '@' suggests project files that Claude Code reads as @path.
  async mentionQuery(q, _category, seq, trigger) {
    const binding = ConversationRef.capture(this), query = q.toLowerCase();
    if (trigger === '@') {
      const rows = await claudeDriver.files.fileMentions(binding.windowId, q).catch(() => []);
      if (binding.isCurrent(this)) this.emit({ t: 'mentions', sel: binding.key, seq, q, rows });
      return;
    }
    const { commands } = trigger === '/' ? await awaitCdpRead(claudeDriver.runtime.metadata(binding.windowId)).catch(() => ({ commands: [] })) : { commands: [] };
    if (!binding.isCurrent(this)) return;
    this.emit({ t: 'mentions', sel: binding.key, seq, q, rows: commands
      .filter(row => [row.name, ...(row.aliases || [])].some(value => String(value).toLowerCase().includes(query)))
      .map(row => ({ label: '/' + row.name, sub: [row.argumentHint, row.description].filter(Boolean).join(' · '), section: 'commands' })) });
  },
  async setMode() {
    if (this.mode !== 'chat' || !this.claudeView || !this.connectionView.matchesDelivery()) return;
    const view = this.claudeView;
    if (this.connectionView.acceptsDelivery()) this.chatUpdatesStop = watch(this);
    publish(this);
    // The view was not watching while it was hidden.
    if (Date.now() - view.loadedAt > 1000) void reload(this).then(changed => { if (changed && this.claudeView === view) publish(this); }, () => {});
  },
  detach() {
    this.stopChatUpdates();
    this.claudeView = null;
  },
};
export const nativeCapabilities = { headless: { routes, queue: Object.fromEntries(
  ['read', 'edit', 'remove', 'send'].map(action => [action, async function (m) {
    assertView(this, m);
    const row = await claudeDriver.submission.queueAction(fromView(this), m.id, action, m.text);
    return action === 'read' ? row.t : { queueId: row.id, queued: row.state === 'QUEUED' };
  }]),
) } };
