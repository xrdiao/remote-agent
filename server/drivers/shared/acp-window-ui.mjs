import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { rememberSelection } from '../../../lib/auth.mjs';
import { pendingUploads } from '../../../lib/uploads.mjs';
import { safeHomePath, projectList, createProjectFolder } from '../../agent/project-paths.mjs';
import { assertNativeSessionUnclaimedByTask } from '../../session/task-ownership.mjs';
import { ConversationRef } from '../../session/binding.mjs';
import { watchChatUpdates } from '../../agent/updates.mjs';
import { markSendSubmitted } from '../../ws/send-lifecycle.mjs';

export function createAcpWindowUi({ app, name, windowId, makeBinding, project, runtime, driver, queue,
  unsupported, labels, renderImages = false, effort = false, startView, capabilities }) {
  const explained = method => async function (...args) {
    try { return await method.apply(this, args); }
    catch (error) { if (labels[error.code]) error.message = labels[error.code]; throw error; }
  };
  const ref = view => ({ ...makeBinding(view.deviceId, view.nativeProject, view.threadId), origin: 'pwa' });
  function assertSelection(view, message) {
    if (message.sel && message.sel !== view.selectionKey()) throw Error('会话已切换，操作未执行');
  }

  function chat(binding, history, turn, queued, count) {
    const kinds = { user: 'human', assistant: 'assistant', thinking: 'thinking', tool: 'tool' };
    const items = history.rows.slice(-count).map(row => ({
      i: row.nativeId || row.id, k: kinds[row.role],
      t: row.tool?.title || row.blocks.filter(item => item.type === 'text').map(item => item.text).join(''),
      ...(row.role === 'assistant' && { bodyFormat: 'markdown' }),
      ...(renderImages && row.blocks.some(block => block.type === 'image') && { images: row.blocks
        .filter(block => block.type === 'image' && /^image\/(?:png|jpeg|webp|gif)$/.test(block.mimeType) && typeof block.data === 'string')
        .map(block => 'data:' + block.mimeType + ';base64,' + block.data) }),
      ...(row.tool && { src: app, kind: row.tool.kind === 'execute' ? 'command' : 'other',
        ...(row.tool.rawInput?.command && { cmd: row.tool.rawInput.command }),
        status: row.tool.status, done: ['completed','failed'].includes(row.tool.status) }),
    }));
    if (turn && turn.binding.deviceId === binding.deviceId)
      for (const request of turn.pending.values()) {
        const choices = request.options.filter(row => ['allow_once','reject_once'].includes(row.kind));
        if (!choices.length) continue;
        items.push({ i: 'permission:' + request.id, k: 'tool', src: app, kind: 'permission', t: request.title,
          b: choices.map(row => row.name || row.optionId), actions: choices.map(row => row.kind === 'allow_once' ? 'once' : 'reject') });
      }
    return { thread: binding.threadId, items, busy: !!turn && !turn.terminal, waiting: turn?.pending.size ? 'approval' : '',
      waitingText: [...(turn?.pending.values() || [])].map(request => request.command || request.title).filter(Boolean).join('\n'),
      model: history.config.model?.value || '', ...(effort && { effort: history.config.effort?.value }), permission: history.config.permission?.value,
      permissionMenu: !!history.config.permission, windowed: true, earlier: history.rows.length > count,
      queued, raQueue: true, fileReferences: false, nativeDetails: false, global: [] };
  }

  function publish(view, sent) {
    if (!view.acpWindowView || !view.connectionView.matchesDelivery()) return false;
    const binding = ref(view), native = runtime.active.get(binding.threadId);
    if (native?.rows) view.acpWindowView.history = { rows: native.rows, config: native.config };
    const { history, count } = view.acpWindowView;
    view.emit({ t: 'chat', sel: view.selectionKey(),
      chat: chat(binding, history, native, queue.list(binding), count) }, sent);
    return true;
  }

  const selection = view => ({ id: app, app, windowId: windowId, threadId: view.threadId,
    project: { root: view.nativeProject, host: '' } });

  const attach = explained(async function (request) {
    const origin = ConversationRef.capture(this);
    if (request.project?.host || this.fusionBinding) unsupported();
    const availability = await startView?.();
    if (availability && !availability.available) throw Object.assign(Error(availability.reason), { code: availability.reason });
    origin.assertCurrent(this);
    let root = request.project?.root || this.nativeProject;
    if (!root && request.threadId) {
      const rows = (await driver.session.listSessions()).filter(row => row.id === request.threadId);
      if (rows.length !== 1) throw Error('找不到此 ' + name + ' ACP 会话');
      root = rows[0].cwd;
    }
    const workspace = await project(safeHomePath(root || '').real);
    let binding = makeBinding(this.deviceId, workspace, request.threadId || '');
    if (request.newSession && !request.threadId) {
      ({ binding } = await driver.session.createSession(binding, { beforeCreate: () => origin.assertCurrent(this) }));
    }
    const history = binding.threadId ? await driver.session.readHistory(binding) : { rows: [], config: {} };
    origin.assertCurrent(this);
    this.replaceBinding({ app, targetId: app, nativeTransport: 'backend', nativeProject: workspace,
      windowId: windowId, threadId: binding.threadId, selectedThread: binding.threadId, bindingReady: true, selectionHome: false });
    this.acpWindowView = { count: 80, history, draft: '' };
    rememberSelection(this.deviceId, selection(this));
    this.emit({ t: 'attached', ...selection(this), sel: this.selectionKey(), initial: request.initial === true,
      title: name, appName: name, ready: true, project: path.basename(workspace), ...(capabilities && { capabilities }) });
    await this.setMode(this.mode, true);
  });

  function setMode() {
    if (this.mode !== 'chat' || !this.acpWindowView || !this.connectionView.matchesDelivery()) return;
    this.stopChatUpdates();
    if (this.connectionView.acceptsDelivery()) this.chatUpdatesStop = watchChatUpdates(this, refresh =>
      driver.events.subscribe((binding, turn) => {
        if (binding.threadId !== this.threadId || binding.projectPath !== this.nativeProject) return;
        if (turn?.rows) this.acpWindowView.history = { rows: turn.rows, config: turn.config };
        refresh();
      }), sent => publish(this, sent));
    publish(this);
  }

  const routes = {
    async agents(message) {
      const current = ConversationRef.capture(this);
      const rows = await driver.session.listSessions(this.nativeProject);
      if (!current.isCurrent(this)) return;
      this.emit({ t: 'agents', app, sel: current.key, silent: message.silent === true,
        list: [{ id: 'new', title: '＋ 新建会话', workspace: this.nativeProject, ui: true }, ...rows.map(row => ({
          id: row.id, title: row.title || name, workspace: row.cwd, current: row.id === this.threadId, running: row.busy,
        }))] });
    },
    openAgent(message) {
      return attach.call(this, message.id === 'new' ? { newSession: true } : { threadId: message.id });
    },
    newProjectChat() { return attach.call(this, { newSession: true }); },
    openProject(message) { return attach.call(this, { project: { root: message.path }, newSession: message.newSession }); },
    newProject(message) {
      return attach.call(this, { project: { root: createProjectFolder(message.parent, message.name) }, newSession: true });
    },
    projects(message) { this.emit({ t: 'projects', ...projectList(message.path || '') }); },
    draft(message) {
      assertSelection(this, message);
      if (message.text !== undefined) this.acpWindowView.draft = String(message.text);
      this.emit({ t: 'draftAck', sel: this.selectionKey(), ok: true, text: this.acpWindowView.draft,
        read: message.text === undefined, draftEpoch: this.draftEpoch || '', revision: message.revision });
    },
    send: explained(async function (message) {
      if (message.submit === false) return routes.draft.call(this, message);
      assertSelection(this, message);
      const draft = this.selectionKey(), text = String(message.text || ''), id = message.requestId || randomUUID();
      if (!text.trim() || message.mentions?.length || pendingUploads(draft, this.deviceId).length || message.when === 'now') unsupported();
      if (!this.threadId) await attach.call(this, { newSession: true });
      const current = ConversationRef.capture(this), binding = ref(this);
      const fields = { requestId: message.requestId, sel: current.key, ...(current.key !== draft && { materializedFrom: draft }) };
      if (message.when === 'queue') {
        const row = queue.enqueue(binding, { requestId: id, text });
        markSendSubmitted();
        if (current.isCurrent(this) && this.acpWindowView.draft === text) this.acpWindowView.draft = '';
        this.emit({ t: 'sent', ...fields, draft: message.draft, queued: row.state === 'QUEUED', queueId: row.id });
        return publish(this);
      }
      const result = await driver.submission.send(binding, { mode: 'start', native: {
        requestId: id, content: [{ type: 'text', text }],
        beforeSubmit: () => { current.assertCurrent(this); assertNativeSessionUnclaimedByTask(binding); markSendSubmitted(); },
      } });
      if (result.outcome !== 'submitted') {
        this.emit({ t: 'sendFailed', ...fields, unknown: result.outcome === 'unknown' && result.nativeResult.state !== 'failed',
          message: labels[result.reason] || name + ' 原生发送回执待确认' });
      } else {
        if (current.isCurrent(this) && this.acpWindowView.draft === text) this.acpWindowView.draft = '';
        this.emit({ t: 'sent', ...fields, draft: message.draft, queued: false, messageId: result.ids.nativeMessageId });
      }
      if (current.isCurrent(this)) publish(this);
    }),
    async stop(message) {
      assertSelection(this, message);
      const binding = ref(this), turn = runtime.active.get(binding.threadId);
      if (!turn || turn.binding.deviceId !== binding.deviceId) return false;
      await driver.control.cancel(binding, { turn });
      return true;
    },
    async click(message) {
      let clicked = false;
      try {
        assertSelection(this, message);
        const binding = ref(this), turn = runtime.active.get(binding.threadId);
        if (!turn || turn.binding.deviceId !== binding.deviceId || !message.item?.startsWith('permission:')) return false;
        await driver.control.approve(binding, { turn, requestId: message.item.slice(11), decision: message.actionId });
        clicked = true;
        return true;
      } finally {
        this.emit({ t: 'clickDone', sel: message.sel, item: message.item, actionId: message.actionId, requestId: message.requestId, clicked });
      }
    },
    async refresh() {
      const current = ConversationRef.capture(this);
      const history = current.threadId && await driver.session.readHistory(ref(this));
      if (history && current.isCurrent(this)) this.acpWindowView.history = history;
      return publish(this);
    },
    scrollChat() { this.acpWindowView.count += 80; return publish(this); },
    attachments(message) {
      assertSelection(this, message);
      this.emit({ t: 'attachments', sel: this.selectionKey(), list: [] });
    },
    changes(message) {
      assertSelection(this, message);
      this.emit({ t: 'changes', sel: this.selectionKey(), historical: true, actions: [], files: [] });
    },
    usage(message) {
      if (message.sel && message.sel !== this.selectionKey()) return;
      this.emit({ t: 'usage', sel: this.selectionKey(), automatic: message.automatic,
        context: this.acpWindowView?.history.context ?? null, quota: [], limits: [], missing: true,
        detail: name + ' ACP 未提供账号额度' });
    },
    mentionQuery(message) {
      if (message.sel && message.sel !== this.selectionKey()) return;
      this.emit({ t: 'mentions', sel: this.selectionKey(), seq: Number(message.seq) || 0, q: String(message.q ?? '').slice(0, 80), rows: [] });
    },
    openMenu: explained(async function (message) {
      const current = ConversationRef.capture(this), row = await driver.settings.readSettings(ref(this), message.kind);
      current.assertCurrent(this);
      this.emit({ t: 'menu', sel: current.key, requestId: message.requestId, kind: message.kind, items: row.items });
    }),
    pickMenu: explained(async function (message) {
      assertSelection(this, message);
      const current = ConversationRef.capture(this), binding = ref(this);
      const menu = await driver.settings.readSettings(binding, message.kind);
      const value = menu.items.find(item => item.value === message.name || item.label === message.label)?.value;
      const setting = await driver.settings.updateSettings(binding, message.kind, value, () => current.assertCurrent(this));
      if (current.isCurrent(this)) {
        this.acpWindowView.history.config[message.kind] = setting;
        publish(this);
      }
    }),
    sessionActions(message) { this.emit({ t: 'sessionActions', app, id: message.id, requestId: message.requestId, actions: [] }); },
  };
  const ui = { routes, queue: Object.fromEntries(['read','edit','remove','send'].map(action => [action, function (message) {
    assertSelection(this, message);
    const row = queue.action(ref(this), message.id, action, message.text);
    publish(this);
    return action === 'read' ? row.t : { queueId: row.id, queued: row.state === 'QUEUED' };
  }])) };
  function detach() { this.acpWindowView = null; }
  return { attach, setMode, detach, chat, ...ui };
}
