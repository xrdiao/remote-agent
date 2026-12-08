import { timing } from '../../task-timing.mjs';
import { detectOpenCode, launchOpenCode } from './launch.mjs';
import { agentDefinitions } from '../../agents/definitions.mjs';
import { ConversationRef, SessionBinding } from '../../session/binding.mjs';
import { bindConnectionDelivery } from '../../session/connection-view.mjs';
import path from 'node:path';
import { localFilePath, samePath } from '../../../lib/platform.mjs';
import os from 'node:os';
import { openCode } from './state.mjs';
import { openCodeBinding, openCodeDriver } from './driver.mjs';
import { cdpRead, awaitCdpRead } from '../../cdp.mjs';
import { safeHomePath, projectList, createProjectFolder } from '../../agent/project-paths.mjs';
import { rememberSelection } from '../../../lib/auth.mjs';
import { resolveLocal, writeTextFile } from '../../../lib/files.mjs';
import { rememberSessionMessage, rememberSessionStatuses } from '../../../lib/session-library.mjs';
import { currentOperation, withOperation } from '../../core/pwa.mjs';
import { createMessageID } from './client.mjs';
import { uploads, pendingUploads, uploadAttachments, removeUpload, updateUpload, consumePendingUploads } from '../../../lib/uploads.mjs';
import { watchChatUpdates } from '../../agent/updates.mjs';
import { markSendSubmitted } from '../../core/pwa.mjs';
import { currentTaskDiagnostic, diagnosticEvent } from '../../agent/task-diagnostics.mjs';
import { SourceRef, projectWritablePath } from '../../session/source-ref.mjs';
import { normalizeOpenCodeQuestions, validateOpenCodeAnswers } from './questions.mjs';
import { readOpenCodeQuota, openCodeProviderOf } from './quota.mjs';
import { publishSelectedQuota } from '../../agent/quota-view.mjs';

export const capabilities = agentDefinitions.opencode.ui.capabilities;

function selection(s) {
  return { id: 'opencode', app: 'opencode', windowId: s.nativeProject, threadId: s.threadId,
    project: { root: s.nativeProject, host: '' } };
}

function attached(s, initial = false, materializedFrom) {
  s.emit({ t: 'attached', ...selection(s), title: 'OpenCode', appName: 'OpenCode', project: path.basename(s.nativeProject),
    sel: s.selectionKey(), ready: true, initial, materializedFrom });
}

const PAGE_SIZE = 30;
const SEND_RECONCILE_MS = timing('opencode_pwa_readback');
const COMPACT = { name: 'compact', description: '压缩当前会话的上下文' };
async function commands(directory, signal) {
  const rows = await openCodeDriver.runtime.listCommands(directory, { signal });
  return rows.some(row => row.name === COMPACT.name) ? rows : [COMPACT, ...rows];
}
const messageKey = row => ({ created: row.info.time?.created || 0, id: row.info.id });
const beforeMessage = (row, key) => (row.info.time?.created || 0) < key.created
  || (row.info.time?.created || 0) === key.created && row.info.id.localeCompare(key.id) < 0;
function viewPage(id) {
  const rows = openCode.messageRows(id).slice(-PAGE_SIZE);
  return { start: rows.length ? messageKey(rows[0]) : null, tools: new Set() };
}
function viewRows(id, page) {
  return openCode.messageRows(id).filter(row => !page.start || !beforeMessage(row, page.start));
}
function hasEarlier(id, page) {
  return !!openCode.historyPages.get(id)?.before || !!page.start && openCode.messageRows(id).some(row => beforeMessage(row, page.start));
}

function publish(s, sent) {
  const selected = openCode.selection(s.threadId || s.nativeProject);
  const page = s.openCodePages?.get(s.threadId);
  const chat = s.threadId ? openCode.chat(s.threadId, { rows: viewRows(s.threadId, page), tools: page.tools }) : { thread: '', items: [], busy: false,
    model: openCode.models.get(selected.key)?.name || selected.key,
    effort: selected.variant || '默认（服务端）', permission: '手动审批', context: openCode.context(s.nativeProject),
    global: [], questions: null, queued: [], subagents: [] };
  rememberSessionStatuses([{ app: 'opencode', threadId: chat.thread, busy: chat.busy,
    waiting: chat.waiting === 'question' ? 'q:' : chat.waiting, run: openCode.overviewRun(chat.thread), statusKnown: openCode.connected }]);
  s.emit({ t: 'chat', sel: s.selectionKey(), chat: { ...chat, windowed: true, earlier: !!page && hasEarlier(s.threadId, page), empty: !s.threadId } }, sent);
}

function confirmSend(s, requestID, pending) {
  if (!s.openCodeSends.has(pending.messageID)) return;
  const message = openCode.messages.get(pending.threadID)?.get(pending.messageID);
  const record = reason => diagnosticEvent('receipt', {
    reason, thread_id: pending.threadID, expected_message_id: pending.messageID, observed_message_id: message?.info.id,
  }, pending.diagnostic || null);
  if (message?.info.role !== 'user') {
    record(message ? 'native_message_role_mismatch' : 'native_receipt_missing');
    return;
  }
  const parts = [...message.parts.values()];
  const files = parts.filter(part => part.type === 'file');
  for (const expected of pending.attachments) {
    const index = files.findIndex(part => part.filename === expected.filename && part.mime === expected.mime);
    if (index < 0) { record('native_candidate_attachment_mismatch'); return; }
    files.splice(index, 1);
  }
  const text = parts.filter(part => part.type === 'text' && !part.synthetic).map(part => part.text).join('\n');
  if (!pending.command && text !== pending.text) { record('native_candidate_text_mismatch'); return; }
  record('readback_matched');
  rememberSessionMessage('opencode', pending.threadID, message.info.time?.created);
  finishSend(s, requestID, pending, { messageId: message.info.id });
}

function releasePending(s, pending) {
  pending.unsubscribe?.();
  clearTimeout(pending.reconcile);
  clearTimeout(pending.deadline);
  pending.read?.abort();
  s.openCodeSends.delete(pending.messageID);
  pending.operation?.releaseReceipt();
}

function rejectSend(s, requestId, pending, message) {
  releasePending(s, pending);
  s.emit({ t: 'sendFailed', requestId, sel: pending.sel, materializedFrom: pending.materializedFrom, message });
  if (pending.binding.isCurrent(s)) publish(s);
}

function finishSend(s, requestID, pending, result) {
  releasePending(s, pending);
  const consumedUploadIds = consumePendingUploads(pending.files, pending.inputSelection);
  if (s.openCodeDrafts?.get(pending.inputSelection) === pending.inputDraft) s.openCodeDrafts?.delete(pending.inputSelection);
  if (pending.sel !== s.selectionKey() || pending.binding.isCurrent(s))
    s.emit({ t: 'attachments', sel: pending.sel, list: uploadAttachments(pending.sel, s.deviceId) });
  withOperation(pending.operation, () => s.emit({ t: 'sent', requestId: requestID, draft: pending.draft,
    sel: pending.sel, ...result, queued: false, materializedFrom: pending.materializedFrom, consumedUploadIds }));
}

function watch(s) {
  return watchChatUpdates(s, refresh => openCodeDriver.events.subscribe(id => {
    while (openCode.childSessions.has(id)) id = openCode.childSessions.get(id).parentID;
    if (id && id !== s.threadId) return;
    refresh();
  }), sent => {
    if (!openCode.connected) {
      s.emit({ t: 'status', ok: false, msg: openCode.error });
      return false;
    }
    if (s.threadId && !openCode.sessions.has(s.threadId)) {
      s.clearViewState();
      SessionBinding.commit(s, { threadId: '', selectedThread: '' });
      attached(s);
      s.stopChatUpdates();
      s.chatUpdatesStop = watch(s);
    }
    publish(s, sent);
  });
}

async function bind(s, req) {
  const origin = ConversationRef.capture(s);
  await awaitCdpRead(openCode.connect());
  const native = req.threadId ? openCode.sessions.get(req.threadId) : null;
  if (req.threadId && !native) throw new Error('OpenCode 会话已不存在');
  const directory = safeHomePath(req.project?.root || native?.directory || req.windowId ||
    openCodeDriver.session.listSessions().sort((a, b) => b.time.updated - a.time.updated)[0]?.directory || os.homedir()).real;
  if (native && !samePath(native.directory, directory)) throw new Error('OpenCode 会话不属于所选项目');
  const thread = native || (req.newSession ? await createSession(directory) : openCodeDriver.session.listSessions()
    .filter(row => samePath(row.directory, directory)).sort((a, b) => b.time.updated - a.time.updated)[0]);
  if (thread) await awaitCdpRead(Promise.all([openCode.loadMessages(thread.id), openCode.loadTasks(thread.id)]));
  origin.assertCurrent(s);
  const knownDirectory = thread && openCode.sessions.get(thread.id)?.directory;
  // Refuse only a confirmed different project; an unloaded catalog is not a change (v538).
  if (knownDirectory && !samePath(knownDirectory, directory))
    throw new Error('OpenCode 会话状态已变化，请重新选择');
  const threadId = thread?.id || '';
  s.replaceBinding({ app: 'opencode', targetId: 'opencode', windowId: directory, nativeProject: directory,
    threadId, selectedThread: threadId, bindingReady: true, selectionHome: false, winTitle: 'OpenCode' });
  s.openCodePages ||= new Map();
  if (thread) s.openCodePages.set(thread.id, viewPage(thread.id));
  rememberSelection(s.deviceId, selection(s));
  attached(s, req.initial === true);
  await s.setMode(s.mode, true);
}

async function list(s, m = {}) {
  await awaitCdpRead(openCode.connect());
  const rows = openCodeDriver.session.listSessions().sort((a, b) => b.time.updated - a.time.updated).map(row => ({
    id: row.id, title: row.title, workspace: row.directory, window: path.basename(row.directory), group: '',
    current: s.threadId === row.id, running: openCode.statuses.get(row.id)?.type === 'busy', lastUsed: row.time.updated,
  }));
  rows.unshift({ id: 'new:' + encodeURIComponent(s.nativeProject), title: '＋ 新建会话',
    workspace: s.nativeProject, window: path.basename(s.nativeProject), group: '', ui: true });
  s.emit({ t: 'agents', app: 'opencode', sel: s.selectionKey(), silent: m.silent === true, list: rows });
}

async function createSession(directory) {
  const { nativeResult } = await openCodeDriver.session.createSession(openCodeBinding('', directory), { signal: cdpRead.getStore() });
  return nativeResult;
}

async function ensureSession(s) {
  const origin = ConversationRef.capture(s), previous = origin.key;
  if (origin.threadId) return origin;
  const native = await createSession(origin.nativeProject);
  origin.assertCurrent(s);
  s.clearViewState();
  SessionBinding.commit(s, { threadId: native.id, selectedThread: native.id });
  const selected = s.selectionKey(), draft = s.openCodeDrafts?.get(previous);
  for (const [, file] of pendingUploads(previous, s.deviceId)) updateUpload(file, { sel: selected });
  if (draft) {
    s.openCodeDrafts.delete(previous);
    s.openCodeDrafts.set(selected, draft);
  }
  s.openCodePages.set(native.id, viewPage(native.id));
  s.stopChatUpdates();
  s.chatUpdatesStop = watch(s);
  rememberSelection(s.deviceId, selection(s));
  attached(s, false, previous);
  return ConversationRef.capture(s);
}

export async function manageOpenCodeSession(id, action, name) {
  const binding = openCodeBinding(id, openCodeDriver.session.cachedSession(id)?.directory);
  return (await openCodeDriver.session.manageSession(binding, { action, name }, { signal: cdpRead.getStore() })).nativeResult;
}

const routes = {
  agents(m) { return list(this, m); },
  openAgent(m) {
    return bind(this, m.id.startsWith('new:') ? { project: { root: decodeURIComponent(m.id.slice(4)) }, newSession: true } : { threadId: m.id });
  },
  newProjectChat() { return bind(this, { project: { root: this.nativeProject }, newSession: true }); },
  openProject(m) { return bind(this, { project: { root: m.path }, newSession: m.newSession }); },
  newProject(m) { return bind(this, { project: { root: createProjectFolder(m.parent, m.name) }, newSession: true }); },
  projects(m) {
    const data = projectList(m.path || '');
    if (!m.path) data.recent = [...new Set(openCodeDriver.session.listSessions().map(row => row.directory))].map(root => ({ name: path.basename(root), path: root }));
    this.emit({ t: 'projects', ...data });
  },
  async send(m) {
    if (m.submit === false) return routes.draft.call(this, m);
    cdpRead.getStore()?.throwIfAborted();
    const origin = ConversationRef.capture(this), directory = origin.nativeProject;
    const model = openCode.selection(origin.threadId || directory), native = openCode.models.get(model.key);
    if (!native) throw new Error('请先选择可用的 OpenCode 模型');
    const files = pendingUploads(origin.key, this.deviceId);
    const signal = cdpRead.getStore(), match = /^\s*\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(m.text || '');
    const command = match && (await commands(directory, signal)).find(row => row.name === match[1]);
    if (command === COMPACT && (files.length || match[2]?.trim())) throw new Error('压缩命令不接受参数或附件');
    const parts = await Promise.all(files.map(([, file]) => openCodeDriver.files.uploadAttachment(file, native)));
    if (!command && m.text?.trim()) parts.unshift({ type: 'text', text: m.text });
    signal?.throwIfAborted();
    origin.assertCurrent(this);
    const binding = await ensureSession(this);
    binding.assertCurrent(this);
    this.draftEpoch = m.draftEpoch || this.draftEpoch;
    const { threadId: threadID, key: selectedScope } = binding;
    const messageID = createMessageID();
    const compact = command === COMPACT;
    await markSendSubmitted({ threadId: threadID, project: directory, requestId: m.requestId, messageId: compact ? undefined : messageID });
    if (!compact) diagnosticEvent('baseline', {
      reason: 'native_reservation_id', thread_id: threadID, expected_message_id: messageID,
    });
    diagnosticEvent('submit', {
      reason: 'native_write_started', thread_id: threadID, method: compact ? 'summarize' : command ? 'command' : 'prompt_async',
      expected_message_id: compact ? undefined : messageID,
    });
    this.beforeOpenCodeTaskSubmit?.({ threadId:threadID, requestId:m.requestId,
      method:compact ? 'summarize' : command ? 'command' : 'prompt_async', messageId:compact ? undefined : messageID });
    this.openCodeSends ||= new Map();
    const pending = { binding, messageID, threadID, materializedFrom: origin.key !== binding.key ? origin.key : undefined, text: m.text?.trim() ? m.text : '', draft: m.draft,
      attachments: parts.filter(part => part.type === 'file').map(({ filename, mime }) => ({ filename, mime })),
      command: !!command, sel: selectedScope, files, inputSelection: selectedScope,
      inputDraft: this.openCodeDrafts?.get(selectedScope), operation: currentOperation(), diagnostic: currentTaskDiagnostic() };
    pending.operation?.expectReceipt();
    if (!compact)
      pending.unsubscribe = openCodeDriver.events.subscribe(bindConnectionDelivery(id => {
        if (!id || id === pending.threadID) confirmSend(this, m.requestId, pending);
      }));
    this.openCodeSends.set(messageID, pending);
    const id = pending.threadID;
    const selected = { providerID: native.providerID, modelID: native.id };
    const timeout = AbortSignal.timeout(timing('opencode_submit_rpc'));
    const postSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let summaryAccepted, unconfirmed;
    try {
      const sent = await openCodeDriver.submission.send(openCodeBinding(id, directory, this.deviceId), {
        mode: 'start', method: compact ? 'summarize' : command ? 'command' : 'prompt_async',
        messageId: compact ? undefined : messageID, model: selected, variant: model.variant, parts,
        command: command?.name, commandArgs: match?.[2] || '',
      }, { signal: postSignal });
      if (compact) summaryAccepted = sent.nativeResult;
      else if (command) confirmSend(this, m.requestId, pending);
    } catch (error) {
      if (!this.openCodeSends.has(messageID)) return;
      diagnosticEvent('receipt', { reason: Number.isInteger(error.status) ? 'native_http_' + error.status : 'readback_unconfirmed',
        native_reason: error, thread_id: id, expected_message_id: messageID });
      if (error.status >= 400 && error.status < 500) return rejectSend(this, m.requestId, pending, error.message);
      unconfirmed = error;
    }
    if (compact && !unconfirmed) {
      if (!summaryAccepted) return rejectSend(this, m.requestId, pending, 'OpenCode 尚未接受压缩命令');
      finishSend(this, m.requestId, pending, { hasUserMessage: false });
    }
    if (this.openCodeSends.has(messageID)) {
      this.emit({ t: 'sent', requestId: m.requestId, sel: pending.sel, materializedFrom: pending.materializedFrom, pending: true, message: unconfirmed?.message });
      pending.deadline = setTimeout(() => {
        diagnosticEvent('receipt', { reason: 'native_receipt_deadline_elapsed', thread_id: id,
          expected_message_id: compact ? undefined : messageID }, pending.diagnostic || null);
        releasePending(this, pending);
        pending.operation?.finish();
      }, SEND_RECONCILE_MS);
      pending.deadline.unref();
      // The summarize POST has no client message ID to correlate to a compaction record.
      if (!compact) {
        pending.reconcile = setTimeout(async () => {
          pending.read = new AbortController();
          try {
            await openCode.loadMessages(id, undefined, pending.read.signal);
            openCode.changed(id);
          } catch (error) {
            if (this.openCodeSends.has(messageID))
              withOperation(pending.operation, () => this.emit({ t: 'sent', requestId: m.requestId, sel: pending.sel, materializedFrom: pending.materializedFrom, pending: true, message: error.message }));
          }
        }, timing('opencode_pwa_retry'));
        pending.reconcile.unref();
      }
    }
    if (binding.isCurrent(this)) publish(this);
  },
  async stop(m) {
    const binding = ConversationRef.capture(this);
    if (m.sel && m.sel !== binding.key) return false;
    const session = openCode.sessions.get(binding.threadId);
    if (!session || !samePath(session.directory, binding.nativeProject)) throw new Error('OpenCode 停止目标不属于当前会话');
    const { nativeResult: accepted } = await openCodeDriver.control.cancel(
      openCodeBinding(binding.threadId, binding.nativeProject, this.deviceId), {}, { signal: cdpRead.getStore() });
    if (binding.isCurrent(this)) this.emit({ t: 'status', ok: accepted, msg: accepted
      ? '已请求停止，正在核对原生状态' : '停止结果未确认，请核对原生运行状态' });
    return accepted;
  },
  async refresh() {
    const binding = ConversationRef.capture(this), id = binding.threadId;
    await awaitCdpRead(openCode.connect());
    if (id) await Promise.all([openCode.loadMessages(id), openCode.loadTasks(id)]);
    if (binding.isCurrent(this)) publish(this);
  },
  async scrollChat(m) {
    if (!m.history) return;
    const binding = ConversationRef.capture(this), { threadId: id, key: sel } = binding;
    const page = this.openCodePages.get(id);
    let rows = openCode.messageRows(id).filter(row => page.start && beforeMessage(row, page.start));
    const cursor = openCode.historyPages.get(id)?.before;
    if (!rows.length && cursor) {
      await openCode.loadMessages(id, cursor);
      if (!binding.isCurrent(this)) return;
      rows = openCode.messageRows(id).filter(row => page.start && beforeMessage(row, page.start));
    }
    rows = rows.slice(-60);
    if (rows.length) {
      page.start = messageKey(rows[0]);
      this.emit({ t: 'historyPage', sel, requestId: m.requestId, thread: id,
        items: openCode.chat(id, { rows, tools: page.tools }).items, earlier: hasEarlier(id, page) });
    }
    this.emit({ t: 'historyDone', sel, requestId: m.requestId, earlier: hasEarlier(id, page) });
  },
  async toolDetails(m) {
    const binding = ConversationRef.capture(this), id = binding.threadId;
    if (m.sel !== binding.key) return;
    const page = this.openCodePages.get(id);
    if (m.open) {
      const part = openCode.messageRows(id).flatMap(row => [...row.parts.values()]).find(part => part.id === m.i);
      const childId = part?.state?.metadata?.sessionId;
      if (childId) {
        const child = await openCodeDriver.session.readSession(openCodeBinding(childId, binding.nativeProject),
          { signal: cdpRead.getStore() });
        if (child.parentID !== id) throw new Error('子 Agent 不属于当前会话');
        openCode.childSessions.set(childId, { ...child, directory: localFilePath(child.directory) });
        await Promise.all([openCode.loadMessages(childId), openCode.loadTasks(childId)]);
      }
      if (!binding.isCurrent(this)) return;
    }
    if (m.open) page.tools.add(m.i);
    else page.tools.delete(m.i);
    publish(this);
  },
  draft(m) {
    if (m.sel !== this.selectionKey()) return;
    const read = m.text === undefined;
    this.openCodeDrafts ||= new Map();
    if (!read) this.openCodeDrafts.set(m.sel, { text: m.text });
    this.emit({ t: 'draftAck', sel: this.selectionKey(), ok: true, text: this.openCodeDrafts.get(m.sel)?.text || '', read,
      draftEpoch: this.draftEpoch || '', revision: m.revision });
  },
  async attachments(m) {
    const sel = m.sel || this.selectionKey();
    this.emit({ t: 'attachments', sel, list: uploadAttachments(sel, this.deviceId) });
    return { ok: true };
  },
  async image(m) {
    const upload = uploads.get(m.uploadId);
    if (!upload || upload.deviceId !== this.deviceId) throw new Error('图片上传已失效');
    if (m.sel && upload.sel && m.sel !== upload.sel) throw new Error('上传所属会话不匹配');
    updateUpload(upload, { pending: true });
    const sel = this.selectionKey();
    this.emit({ t: 'attachments', sel, list: uploadAttachments(sel, this.deviceId) });
    return m.uploadId;
  },
  async removeAttachment(m) {
    const sel = m.sel || this.selectionKey();
    const f = uploads.get(m.id);
    if (f && f.deviceId === this.deviceId && f.pending && f.sel === sel) {
      removeUpload(m.id);
    }
    this.emit({ t: 'attachments', sel, list: uploadAttachments(sel, this.deviceId) });
    return { ok: true };
  },
  async usage(m) {
    return publishSelectedQuota(this, m, {
      context: openCode.context(this.threadId || this.nativeProject),
      read: binding => readOpenCodeQuota({ threadId: binding.threadId, automatic: m.automatic }),
    });
  },
  async openMenu(m) {
    const binding = openCodeBinding(this.threadId, this.nativeProject, this.deviceId);
    const { items, model } = openCodeDriver.settings.readSettings(binding, m.kind, { menu: true });
    this.emit({ t: 'menu', kind: m.kind, requestId: m.requestId, sel: this.selectionKey(),
      items: items.map(({ id, label, checked }) => ({ ...(id === undefined ? {} : { id }), label, checked })), model });
  },
  async pickMenu(m) {
    if (m.kind === 'permission') {
      if (!['手动审批', '自动审批'].includes(m.label)) throw new Error('未知的 OpenCode 审批模式');
      await ensureSession(this);
      const operation = currentOperation();
      if (operation) operation.sel = this.selectionKey();
    }
    const binding = ConversationRef.capture(this), provider = m.kind === 'model' ? openCodeProviderOf(openCode, binding.threadId) : null;
    await openCodeDriver.settings.updateSettings(openCodeBinding(this.threadId, this.nativeProject, this.deviceId),
      m.kind, m.label, { menu: true });
    if (m.kind === 'model' && provider !== openCodeProviderOf(openCode, binding.threadId) && binding.isCurrent(this))
      routes.usage.call(this, { sel: binding.key, automatic: true }).catch(() => {});

  },
  async click(m) {
    const binding = ConversationRef.capture(this);
    const id = String(m.item).slice('permission:'.length), request = openCode.permissions.get(id);
    let clicked = false, unknown = false;
    try {
      if (m.sel !== binding.key || request?.sessionID !== binding.threadId) throw new Error('审批已处理或会话已切换');
      if (!['once', 'reject'].includes(m.actionId)) throw new Error('未知的 OpenCode 审批操作');
      let result;
      try {
        ({ nativeResult: result } = await openCodeDriver.control.approve(
          openCodeBinding(binding.threadId, binding.nativeProject, this.deviceId), { id, decision: m.actionId },
          { signal: cdpRead.getStore(), consume: true }));
      } catch (error) {
        if (error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
        unknown = true;
      }
      if (result !== true) {
        unknown = true;
        throw new Error('OpenCode 尚未确认审批结果，请核对原生请求');
      }
      clicked = true;
      return true;
    } finally { this.emit({ t: 'clickDone', sel: m.sel, item: m.item, actionId: m.actionId, requestId: m.requestId, clicked, unknown }); }
  },
  async opencodeQuestion(m) {
    const request = openCode.questions.get(m.id);
    if (m.sel !== this.selectionKey() || request?.sessionID !== this.threadId) throw new Error('提问已处理或会话已切换');
    const reject = m.reject === true;
    const answers = reject ? undefined : validateOpenCodeAnswers(m.answers, normalizeOpenCodeQuestions(request.questions));
    let result;
    try {
      ({ nativeResult: result } = await openCodeDriver.control.answerQuestion(
        openCodeBinding(this.threadId, this.nativeProject, this.deviceId),
        { id: m.id, decision: reject ? 'reject' : 'once', answers }, { signal: cdpRead.getStore(), consume: true }));
    } catch (error) {
      if (error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
      throw Object.assign(new Error('OpenCode 回答结果未确认，请核对原生请求'), { outcomeUnknown: true });
    }
    if (result !== true) throw Object.assign(new Error('OpenCode 尚未确认收到回答，请核对原生请求'), { outcomeUnknown: true });
    return result;
  },
  sessionActions(m) { this.emit({ t: 'sessionActions', app: 'opencode', id: m.id, requestId: m.requestId, actions: ['rename', 'archive', 'delete'] }); },
  async sessionManage(m) { await manageOpenCodeSession(m.id, m.action, m.name); return list(this); },
  async sessionBatch(m) {
    await this.batchSessions(Array.isArray(m.ids) ? m.ids.map(String) : [], m.requestId,
      row => manageOpenCodeSession(row.id, 'delete'));
    return list(this);
  },
  file(m) {
    const root = this.nativeProject;
    return this.openFile(m.path, m.diff || '', m.changes === true, m.requestId, {
      root, resolve: ref => resolveLocal({ root, host: '' }, ref),
      theme: async () => this.dark === false ? 'light-plus' : 'dark-plus',
    });
  },
  async saveFile(m) {
    const binding = ConversationRef.capture(this);
    const source = new SourceRef('chat-file', { binding, root: binding.nativeProject });
    if (m.host || m.root && !samePath(m.root, source.root)) throw new Error('文件来源项目已切换，请重新打开');
    const file = await resolveLocal({ root: source.root, host: '' }, m.path);
    const target = await projectWritablePath(source, file.path);
    const receipt = await writeTextFile(target, m.text, { expected: m.expected_sha256, requireVersion: true });
    this.emit({ t: 'saved', requestId: m.requestId, path: m.path, host: '', ok: true, ...receipt });
  },
  async changes() {
    const files = await openCodeDriver.session.readChanges(openCodeBinding(this.threadId, this.nativeProject),
      { signal: cdpRead.getStore() });
    this.emit({ t: 'changes', historical: true, actions: [], files: files.map(row => ({ name: row.file, add: row.additions, del: row.deletions })) });
  },
};

export const adapter = {
  originRoots(binding, driver = openCodeDriver) {
    const native = driver.session.cachedSession(binding.threadId);
    if (driver.runtime.isConnected() && native && samePath(native.directory, binding.nativeProject))
      return [{ root: binding.nativeProject }];
  },

  launch: probe => probe ? detectOpenCode() : launchOpenCode(),
  connectRuntime: () => openCodeDriver.runtime.connect(),
  imageContext(binding, thread) {
    const native = openCodeDriver.session.cachedSession(thread);
    return native?.id === thread && samePath(native.directory, binding.nativeProject)
      ? { root: binding.nativeProject } : {};
  },

  sessionMissing(selection, signal) {
    return openCodeDriver.session.isMissing(openCodeBinding(selection.threadId, selection.project.root), { signal });
  },
  promptRoutingSettings({ threadId }) {
    const selected = openCodeDriver.settings.confirmedSelection(threadId);
    return selected && { model: selected.key, effort: selected.variant };
  },

  attach(req) { return bind(this, req); },
  routes,
  async mentionQuery(q, _cat, seq, trigger) {
    const sel = this.selectionKey();
    const rows = trigger === '/' ? (await commands(this.nativeProject, cdpRead.getStore()))
      .filter(row => row.name.toLowerCase().includes(q.toLowerCase()))
      .map(row => ({ label: '/' + row.name, sub: row.description || '', section: 'commands' })) : [];
    this.emit({ t: 'mentions', sel, seq, q, rows });
  },
  currentRoots() { return [{ root: this.nativeProject, host: '' }]; },
  terminalProject() { return { root: this.nativeProject, host: '' }; },
  async setMode() {
    if (this.mode !== 'chat') return;
    const binding = ConversationRef.capture(this), generation = this.chatWatchGeneration;
    await awaitCdpRead(openCode.connect());
    if (!binding.isCurrent(this) || generation !== this.chatWatchGeneration || this.mode !== 'chat'
        || !this.connectionView.matchesDelivery()) return;
    if (this.connectionView.acceptsDelivery()) this.chatUpdatesStop = watch(this);
    publish(this);
  },
  detach() {
    this.openCodePages?.get(this.threadId)?.tools.clear();
    this.stopChatUpdates();
  },
};

export const nativeCapabilities = {
  api: { routes },
};
