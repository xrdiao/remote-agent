import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ConversationRef, SessionBinding } from '../session/binding.mjs';
import { safeHomePath, projectList, createProjectFolder } from '../agent/project-paths.mjs';
import { rememberSelection } from '../../lib/auth.mjs';
import { pendingUploads } from '../../lib/uploads.mjs';
import { rememberSessionMessage } from '../../lib/session-library.mjs';
import { cdpRead, awaitCdpRead } from '../cdp.mjs';
import { currentOperation, withOperation } from '../operations.mjs';
import { markSendSubmitted } from '../ws/send-lifecycle.mjs';
import { watchChatUpdates } from '../agent/updates.mjs';
import { claudeCode, claudeDirectory } from '../claude/state.mjs';
import { contentText, UUID } from '../claude/protocol.mjs';

const PAGE = 30;
const NEW = 'new:';
const name = 'Claude Code';
const transportId = 'claude:agent-sdk';

const native = (s, threadId, root) => ({ app: 'claude', transportId, deviceId: s.deviceId, threadId, projectPath: root });
const fromView = s => native(s, s.threadId, s.windowId);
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
const unsupported = () => { throw Error('Claude Code 目前只接收文本消息'); };

function questionCard(pending) {
  return { i: 'question:' + pending.id, k: 'opencodeQuestion', requestID: pending.id, keep: true,
    questions: pending.questions.map(row => ({ question: row.question, header: row.header,
      multiple: row.allowMultiple, custom: row.allowCustom,
      options: row.options.map((label, index) => ({ label, description: row.optionDescriptions[index] })) })) };
}
function approvalCard(pending) {
  return { i: 'permission:' + pending.id, k: 'tool', src: 'claude', kind: pending.command ? 'command' : 'other',
    t: pending.title, cmd: pending.command || pending.blockedPath, output: pending.description,
    actions: ['once', 'reject'], b: ['允许一次', '拒绝'], keep: true };
}

function publish(s, sent) {
  const view = s.claudeView;
  if (!view) return false;
  const rows = view.history.slice(-view.limit);
  const items = rows.flatMap(row => {
    const t = contentText(row.message?.content);
    return t.trim() ? [{ i: row.uuid, k: row.type === 'assistant' ? 'assistant' : 'human', ...(row.type === 'assistant' ? { bodyFormat: 'markdown' } : {}), t,
      order: row.timestamp, ...(row.type === 'user' ? { sentAt: row.timestamp } : {}) }] : [];
  });
  const turn = view.lastTurn;
  const snapshot = turn?.snapshot();
  if (turn?.accepted && !rows.some(row => row.uuid === turn.messageId))
    items.push({ i: turn.messageId, k: 'human', t: view.lastPrompt });
  if (snapshot?.output && !items.some(row => row.k === 'assistant' && row.t === snapshot.output))
    items.push({ i: (snapshot.resultId || turn.messageId) + ':output', k: 'assistant', bodyFormat: 'markdown', t: snapshot.output, live: !turn.finished });
  if (snapshot?.pending) items.push(snapshot.pending.kind === 'question' ? questionCard(snapshot.pending) : approvalCard(snapshot.pending));
  if (turn?.finished && snapshot.state === 'cancelled') items.push({ i: turn.messageId + ':cancelled', k: 'notice', t: '已停止' });
  if (turn?.finished && ['unknown', 'failed'].includes(snapshot.state))
    items.push({ i: turn.messageId + ':status', k: 'notice', t: snapshot.state === 'unknown' ? '原生结果待确认' : 'Claude Code 本轮失败' });
  s.emit({ t: 'chat', sel: s.selectionKey(), chat: { thread: s.threadId, items,
    busy: !!s.threadId && claudeCode.busy(s.threadId),
    waiting: snapshot?.pending?.kind === 'question' ? 'question' : snapshot?.pending ? 'approval' : '',
    global: [], queued: [], subagents: [], questions: null, windowed: true,
    earlier: view.history.length > rows.length, empty: !s.threadId } }, sent);
}

function watch(s) {
  return watchChatUpdates(s, refresh => claudeCode.subscribe(ref => {
    if (ref.threadId === s.threadId && ref.projectPath === s.windowId) refresh();
  }), sent => publish(s, sent));
}

async function bind(s, req) {
  const origin = ConversationRef.capture(s);
  if (req.project?.host || req.threadId && !UUID.test(req.threadId)) throw Error('Claude Code 会话或项目不匹配');
  await awaitCdpRead(claudeCode.sdk());
  const directory = await localDirectory(req.project?.root || (path.isAbsolute(req.windowId || '') ? req.windowId : undefined));
  let id = req.threadId || '';
  if (!id && !req.newSession) {
    const sessions = await awaitCdpRead(claudeCode.list(directory));
    for (const row of sessions) {
      if (await claudeDirectory(row.cwd).catch(() => null) === directory) { id = row.sessionId; break; }
    }
  }
  const ref = native(s, id, directory);
  const currentTurn = id && claudeCode.current(ref);
  if (id) await awaitCdpRead(claudeCode.info(ref, { newSession: !!currentTurn }));
  const history = id ? await awaitCdpRead(claudeCode.history(ref)) : [];
  origin.assertCurrent(s);
  cdpRead.getStore()?.throwIfAborted();
  s.replaceBinding({ app: 'claude', targetId: 'claude', windowId: directory, threadId: id, selectedThread: id,
    cdp: null, editorCdp: null, bindingReady: true, selectionHome: false, winTitle: name });
  s.claudeView = { history: history.filter(row => ['user', 'assistant'].includes(row.type)), limit: PAGE,
    ...(currentTurn && { lastTurn: currentTurn, lastPrompt: currentTurn.prompt }) };
  rememberSelection(s.deviceId, selected(s));
  attached(s, req.initial === true);
  await s.setMode(s.mode, true);
}

async function list(s, m) {
  const origin = ConversationRef.capture(s);
  const rows = await awaitCdpRead(claudeCode.list(origin.windowId));
  origin.assertCurrent(s);
  s.emit({ t: 'agents', app: 'claude', sel: origin.key, silent: m.silent === true,
    list: [{ id: NEW + encodeURIComponent(origin.windowId), title: '＋ 新建会话', workspace: origin.windowId, ui: true },
      ...rows.filter(row => row.cwd === origin.windowId).map(row => ({
        id: row.sessionId, title: row.customTitle || row.summary, workspace: row.cwd, window: path.basename(row.cwd),
        current: row.sessionId === origin.threadId, running: claudeCode.busy(row.sessionId) || row.nativeBusy === true,
        lastUsed: row.lastModified,
      }))] });
}

const routes = {
  agents(m) { return list(this, m); },
  openAgent(m) {
    return m.id.startsWith(NEW) ? bind(this, { project: { root: decodeURIComponent(m.id.slice(NEW.length)) }, newSession: true })
      : bind(this, { windowId: this.windowId, threadId: m.id });
  },
  newProjectChat() { return bind(this, { project: { root: this.windowId }, newSession: true }); },
  openProject(m) { return bind(this, { project: { root: m.path }, newSession: m.newSession }); },
  newProject(m) { return bind(this, { project: { root: createProjectFolder(m.parent, m.name) }, newSession: true }); },
  projects(m) { this.emit({ t: 'projects', ...projectList(m.path || '') }); },
  draft(m) {
    assertView(this, m);
    const read = m.text === undefined;
    this.claudeDrafts ||= new Map();
    const sel = this.selectionKey();
    if (!read) this.claudeDrafts.set(sel, { text: String(m.text || '') });
    this.emit({ t: 'draftAck', sel, ok: true, text: this.claudeDrafts.get(sel)?.text || '', read,
      draftEpoch: this.draftEpoch || '', revision: m.revision });
  },
  async send(m) {
    if (m.submit === false) return routes.draft.call(this, m);
    assertView(this, m);
    const origin = ConversationRef.capture(this), signal = cdpRead.getStore(), operation = currentOperation();
    const prompt = m.text;
    if (pendingUploads(origin.key, this.deviceId).length || m.attachments?.length || m.when && m.when !== 'idle') return unsupported();
    if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 16000) throw Error('消息为空或过长');
    const created = !origin.threadId;
    const id = origin.threadId || randomUUID();
    const messageId = randomUUID();
    const view = this.claudeView;
    const draft = this.claudeDrafts?.get(origin.key);
    let binding = origin;
    const turn = await claudeCode.start(native(this, id, origin.windowId), { requestId: m.requestId || messageId,
      messageId, prompt, created, beforeSubmit: () => {
        signal?.throwIfAborted();
        origin.assertCurrent(this);
        markSendSubmitted();
        if (!created) return;
        SessionBinding.commit(this, { threadId: id, selectedThread: id });
        binding = ConversationRef.capture(this);
        if (draft) {
          this.claudeDrafts.delete(origin.key);
          this.claudeDrafts.set(binding.key, draft);
        }
        rememberSelection(this.deviceId, selected(this));
        attached(this, false, origin.key);
        this.stopChatUpdates();
        this.chatUpdatesStop = watch(this);
      } });
    view.lastTurn = turn;
    view.lastPrompt = prompt;
    this.draftEpoch = m.draftEpoch || this.draftEpoch;
    operation?.expectReceipt();
    const receipt = async () => {
      let accepted;
      try { accepted = await claudeCode.accepted(turn, 20000); }
      catch { accepted = false; }
      operation?.releaseReceipt();
      const common = { requestId: m.requestId, sel: binding.key, materializedFrom: created ? origin.key : undefined };
      if (accepted) {
        rememberSessionMessage('claude', id, Date.now());
        if (this.claudeDrafts?.get(binding.key) === draft) this.claudeDrafts?.delete(binding.key);
        this.emit({ t: 'sent', ...common, draft: m.draft, queued: false, messageId });
      } else this.emit({ t: 'sendFailed', ...common, unknown: true, message: 'Claude Code 原生接收回执待确认' });
      if (binding.isCurrent(this)) publish(this);
    };
    void cdpRead.run(null, () => withOperation(operation, receipt)).catch(() => {});
    if (binding.isCurrent(this)) publish(this);
  },
  async stop(m) {
    assertView(this, m);
    const turn = claudeCode.current(fromView(this));
    if (!turn) return false;
    if (!await claudeCode.interrupt(turn)) throw Error('Claude Code 停止请求的原生回执待确认');
    return true;
  },
  async scrollChat(m) {
    assertView(this, m);
    const origin = ConversationRef.capture(this);
    const ref = fromView(this);
    if (!ref.threadId) return;
    const history = await awaitCdpRead(claudeCode.history(ref));
    origin.assertCurrent(this);
    this.claudeView.history = history.filter(row => ['user', 'assistant'].includes(row.type));
    this.claudeView.limit += PAGE;
    publish(this);
  },
  async click(m) {
    let clicked = false, unknown = false;
    try {
      assertView(this, m);
      if (typeof m.item !== 'string' || !m.item.startsWith('permission:')) return false;
      const turn = claudeCode.current(fromView(this));
      const prepared = claudeCode.prepareRequest(turn, m.item.slice(11), 'permission', m.actionId);
      claudeCode.answer(turn, prepared);
      clicked = !!await claudeCode.decisionReceipt(prepared, 4500);
      unknown = !clicked;
      return clicked;
    } finally {
      this.emit({ t: 'clickDone', sel: m.sel, item: m.item, actionId: m.actionId, requestId: m.requestId, clicked, unknown });
    }
  },
  async opencodeQuestion(m) {
    assertView(this, m);
    const turn = claudeCode.current(fromView(this));
    const prepared = claudeCode.prepareRequest(turn, m.id, 'question', m.reject === true ? 'reject' : 'once', m.answers);
    claudeCode.answer(turn, prepared);
    if (!await claudeCode.decisionReceipt(prepared, 4500)) throw Error('Claude Code 提问回复的原生回执待确认');
    return true;
  },
  attachments(m) {
    assertView(this, m);
    this.emit({ t: 'attachments', sel: this.selectionKey(), list: [] });
  },
  image: unsupported,
};

export async function discoverClaude(report) {
  const result = await claudeCode.available();
  const reason = result.reason || (result.executable?.protected && result.executable.reason);
  const available = result.sdk && !reason;
  report?.push({ app: 'claude', windows: available ? 1 : 0, ...(reason && { error: reason }) });
  return available ? [{ id: 'claude', app: 'claude', name, title: name, kind: 'local' }] : [];
}

export const adapter = {
  attach(req) { return bind(this, req); },
  routes,
  currentRoots() { return [{ root: this.windowId, host: '' }]; },
  terminalProject() { return { root: this.windowId, host: '' }; },
  async setMode() {
    if (this.mode !== 'chat' || !this.claudeView || !this.connectionView.matchesDelivery()) return;
    if (this.connectionView.acceptsDelivery()) this.chatUpdatesStop = watch(this);
    publish(this);
  },
  detach() {
    this.stopChatUpdates();
    this.claudeView = null;
  },
};
export const nativeCapabilities = { headless: { routes } };
