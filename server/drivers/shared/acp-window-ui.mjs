import { emitNativeAttachments, nativeProjectRoutes, saveNativeProjectFile } from './native-project-ui.mjs';
import { publishSelectedQuota } from '../../agent/quota-view.mjs';
import { normalizeQuota, quotaUnavailable } from '../../agent/quota.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { rememberSelection } from '../../../lib/auth.mjs';
import { uploads, pendingUploads, removeUpload, updateUpload, consumePendingUploads } from '../../../lib/uploads.mjs';
import { samePath } from '../../../lib/platform.mjs';
import { acpProjectFile, acpProjectChanges, acpImageUpload, acpReferencedFiles, acpWorkspaceRoot } from './acp-workspace.mjs';
import { projectFileMentions } from './file-mentions.mjs';
import { safeHomePath, projectList } from '../../agent/project-paths.mjs';
import { assertFreshNativeSessionUnclaimedByTask } from '../../core/driver.mjs';
import { ConversationRef } from '../../session/binding.mjs';
import { deliverHistoryPage } from '../../agent/history-page.mjs';
import { watchChatUpdates } from '../../agent/updates.mjs';
import { markSendSubmitted } from '../../core/pwa.mjs';
import { acpPermissionCardId, acpPermissionOptions, acpPwaInteraction,
  acpQuestionCards, answerAcpElicitation } from './acp-elicitation.mjs';
import { manageAcpSession } from './acp-session-actions.mjs';
import { currentOperation, withOperation } from '../../core/pwa.mjs';
import { currentTaskDiagnostic, diagnosticEvent } from '../../agent/task-diagnostics.mjs';

export const acpUiCapabilities = Object.freeze({
  model: true, queue: true, queueEdit: true, cancel: true, approvals: true, questions: true, permissionReceipt: true,
  fileReferences: true, editor: true, terminal: true, steer: false, queueNow: false, settings: false, usage: false,
});

export function scrollAcpHistory(view, message, read, scroll) {
  return message.history ? deliverHistoryPage(view, message, read) : scroll();
}

export function acpHistoryPage(rows, cursor, view, render) {
  const end = cursor == null ? Math.max(0, rows.length - view.count)
    : rows.findIndex(row => (row.nativeId || row.id) === cursor);
  if (end < 0) throw Error('历史起点已变化，请重新读取会话');
  const start = Math.max(0, end - 80);
  view.count = Math.max(view.count, rows.length - start);
  return { items: render(rows.slice(start, end), start), hasMore: start > 0,
    cursor: rows[start]?.nativeId || rows[start]?.id || null };
}

export function createAcpWindowUi({ app, name, windowId, makeBinding, project, runtime, driver, queue,
  unsupported, labels, renderImages = false, effort = false, startView, capabilities, mainContext,
  nativeTransport = 'backend', projectFromWindow, readHistory = driver?.session.readHistory, currentHistory, preparePrompt,
  mentionFiles, accountUsage, readContext, modelMenu, presentation = {}, retainSubmittedDrafts = false }) {
  const explained = method => async function (...args) {
    try { return await method.apply(this, args); }
    catch (error) {
      const label = labels[error.code] || (error.code === 'native_setting_not_available' && '当前会话没有可选的原生设置');
      if (label) error.message = label;
      throw error;
    }
  };
  const rootOf = view => view.nativeProject || (projectFromWindow ? view.windowId : '');
  const ref = view => mainContext?.(view)?.ref || ({ ...makeBinding(view.deviceId, rootOf(view), view.threadId), origin: 'pwa' });
  const drafts = new WeakMap();
  const draftKey = binding => JSON.stringify([binding.key, binding.nativeProject]);
  function clearSubmittedDraft(view, { key, entry }, text) {
    const entries = drafts.get(view);
    if (!retainSubmittedDrafts && entry?.text === text && entries?.get(key) === entry) entries.set(key, { text: '' });
  }
  const deferred = Boolean(driver?.submission.readReceipt);
  const activeTurn = binding => {
    const turn = runtime.active.get(binding.threadId);
    return turn?.binding.projectPath === binding.projectPath ? turn : undefined;
  };
  function assertSelection(view, message) {
    if (message.sel && message.sel !== view.selectionKey()) throw Error('会话已切换，操作未执行');
  }

  function chat(binding, history, turn, queued = [], count = 80, offset = 0) {
    const kinds = { user: 'human', assistant: 'assistant', thinking: 'thinking', tool: 'tool' };
    const settingLabel = presentation.settingLabel || (row => row?.value);
    const start = Math.max(0, history.rows.length - count);
    const items = history.rows.slice(start).map((row, index) => ({
      i: row.nativeId || row.id, k: kinds[row.role], order: offset + start + index,
      ...(row.role === 'assistant' && { bodyFormat: 'markdown' }),
      t: presentation.text?.(row) ?? (row.tool?.title || row.blocks.filter(item => item.type === 'text').map(item => item.text).join('')),
      ...imagesOf(row.blocks),
      ...(row.tool && { src: app, kind: row.tool.kind === 'execute' ? 'command' : 'other',
        ...(row.tool.rawInput?.command && { cmd: row.tool.rawInput.command }),
        status: row.tool.status, done: ['completed','failed'].includes(row.tool.status), ...presentation.tool?.(row.tool) }),
    }));
    const interaction = acpPwaInteraction(binding, turn);
    for (const request of interaction.approvals) {
      const choices = acpPermissionOptions(request);
      const i = turn.client ? acpPermissionCardId(turn, request) : 'permission:' + request.id;
      items.push({ i, k: 'tool', src: app, kind: 'permission', t: request.title, cmd: request.command,
        b: choices.map(row => row.name || row.optionId), actions: choices.map(row => row.kind === 'allow_once' ? 'once' : 'reject') });
    }
    return { thread: binding.threadId, items, busy: !!turn && !turn.terminal && !turn.finishedAt, ...interaction.status,
      questions: interaction.owned ? acpQuestionCards(turn, app) : null,
      model: settingLabel(history.config.model) || '', ...(effort && { effort: history.config.effort?.value ?? presentation.emptyEffort }),
      permission: settingLabel(history.config.permission),
      permissionMenu: presentation.permissionMenu ?? !!history.config.permission, windowed: true, earlier: history.rows.length > count,
      queued, raQueue: presentation.raQueue?.(binding) ?? true, queueCapabilities: queue.capabilities,
      historyCursor: history.rows.length ? items[0].i : null,
      fileReferences: true, nativeDetails: false, global: [] };
  }

  function imagesOf(blocks) {
    if (!renderImages) return;
    const images = blocks.filter(block => block.type === 'image' && /^image\/(?:png|jpeg|webp|gif)$/.test(block.mimeType)
      && typeof block.data === 'string').map(block => 'data:' + block.mimeType + ';base64,' + block.data);
    return images.length ? { images } : undefined;
  }

  function publish(view, sent) {
    if (!view.acpWindowView || !view.connectionView.matchesDelivery()) return false;
    const binding = ref(view), native = activeTurn(binding);
    if (native?.rows) view.acpWindowView.history = { rows: native.rows, config: native.config };
    const { history, count, context } = view.acpWindowView;
    const payload = chat(binding, currentHistory ? currentHistory(binding) : history, native, queue.list(binding), count);
    if (readContext) payload.context = context ?? null;
    view.emit({ t: 'chat', sel: view.selectionKey(), chat: payload }, sent);
    return true;
  }

  async function refreshContext(view, options) {
    if (!readContext || !view.acpWindowView || !view.threadId) return false;
    const selection = ConversationRef.capture(view);
    const state = view.acpWindowView;
    const pending = state.contextRead = readContext(selection.threadId, options).catch(() => null);
    const value = await pending;
    if (!selection.isCurrent(view) || view.acpWindowView !== state || state.contextRead !== pending) return false;
    state.context = value;
    return true;
  }

  const selection = view => ({ id: app, app, windowId: view.windowId, threadId: view.threadId,
    project: { root: rootOf(view), host: '' } });

  const attach = explained(async function (request) {
    const origin = ConversationRef.capture(this);
    if (request.project?.host || this.fusionBinding) unsupported();
    const availability = await startView?.();
    if (availability && !availability.available) throw Object.assign(Error(availability.reason), { code: availability.reason });
    origin.assertCurrent(this);
    let root = request.project?.root || projectFromWindow?.(request.windowId);
    if (!root && request.threadId && !projectFromWindow) {
      const rows = (await driver.session.listSessions()).filter(row => row.id === request.threadId);
      if (rows.length !== 1) throw Error('找不到此 ' + name + ' ACP 会话');
      root = rows[0].cwd;
    }
    const workspace = await project(safeHomePath(root || rootOf(this)).real);
    let binding = makeBinding(this.deviceId, workspace, request.threadId || '');
    if (request.newSession && !request.threadId) {
      ({ binding } = await driver.session.createSession(binding, { beforeCreate: () => origin.assertCurrent(this) }));
    }
    const history = binding.threadId ? await readHistory(binding) : { rows: [], config: {} };
    origin.assertCurrent(this);
    this.replaceBinding({ app, targetId: app, nativeTransport, nativeProject: projectFromWindow ? '' : workspace,
      windowId: projectFromWindow ? workspace : windowId, threadId: binding.threadId,
      selectedThread: binding.threadId, bindingReady: true, selectionHome: false, winTitle: name });
    const images = capabilities?.attachments ?? (renderImages && availability?.capabilities?.promptCapabilities?.image === true);
    this.acpWindowView = { count: 80, history, images };
    rememberSelection(this.deviceId, selection(this));
    this.emit({ t: 'attached', ...selection(this), sel: this.selectionKey(), initial: request.initial === true,
      title: name, appName: name, ready: true, project: path.basename(workspace),
      capabilities: { ...acpUiCapabilities, ...capabilities, attachments: images },
      ...(request.materializedFrom && { materializedFrom: request.materializedFrom }) });
    await this.setMode(this.mode, true);
  });

  function setMode() {
    if (this.mode !== 'chat' || !this.acpWindowView || !this.connectionView.matchesDelivery()) return;
    this.stopChatUpdates();
    if (this.connectionView.acceptsDelivery()) this.chatUpdatesStop = watchChatUpdates(this, refresh =>
      driver.events.subscribe((binding, turn) => {
        if (binding.threadId !== this.threadId || binding.projectPath !== rootOf(this)) return;
        if (turn?.rows) this.acpWindowView.history = { rows: turn.rows, config: turn.config };
        refresh();
        if (turn?.terminal) void refreshContext(this, { refresh: true }).then(updated => { if (updated) refresh(); });
      }), sent => publish(this, sent));
    publish(this);
    if (readContext) void refreshContext(this).then(updated => { if (updated) publish(this); });
  }

  function attachInProject(view, request) {
    return attach.call(view, { project: { root: rootOf(view) }, ...request });
  }

  function finishSend(view, current, fields, message, files, draft, storedDraft, result) {
    if (result.outcome !== 'submitted') {
      view.emit({ t: 'sendFailed', ...fields, unknown: result.outcome === 'unknown' && result.nativeResult.state !== 'failed',
        message: labels[result.reason] || name + ' 原生发送回执待确认' });
    } else {
      clearSubmittedDraft(view, storedDraft, String(message.text || ''));
      const consumedUploadIds = consumePendingUploads(files, draft);
      view.emit({ t: 'sent', ...fields, draft: message.draft, queued: false, messageId: result.ids.nativeMessageId, consumedUploadIds });
      if ((deferred || files.length) && current.isCurrent(view)) routes.attachments.call(view, {});
    }
  }

  const routes = {
    async agents(message) {
      const current = ConversationRef.capture(this);
      const root = rootOf(this), rows = await driver.session.listSessions(root);
      if (!current.isCurrent(this)) return;
      const list = rows.filter(row => !row.archived).map(row => ({
        id: row.id ?? row.sessionId, title: row.title || name, workspace: row.cwd,
        current: (row.id ?? row.sessionId) === this.threadId, running: row.busy, ...presentation.session?.(row),
      }));
      this.sessionEntries = new Map(list.map(row => [row.id, { ...row, app }]));
      this.emit({ t: 'agents', app, sel: current.key, silent: message.silent === true,
        list: [{ id: 'new', title: '＋ 新建会话', workspace: root, ui: true }, ...list] });
    },
    openAgent(message) {
      return attachInProject(this, message.id === 'new' ? { newSession: true } : { threadId: message.id });
    },
    ...nativeProjectRoutes((view, request) => attach.call(view, request), rootOf),
    projects(message) { this.emit({ t: 'projects', ...projectList(message.path || '') }); },
    draft(message) {
      assertSelection(this, message);
      const current = ConversationRef.capture(this), key = draftKey(current);
      let entries = drafts.get(this);
      if (message.text !== undefined) {
        if (!entries) drafts.set(this, entries = new Map());
        entries.set(key, { text: String(message.text) });
      }
      const entry = entries?.get(key);
      this.emit({ t: 'draftAck', sel: current.key, ok: true, text: entry?.text ?? '',
        read: message.text === undefined && Boolean(entry), draftEpoch: this.draftEpoch || '', revision: message.revision });
    },
    send: explained(async function (message) {
      if (message.submit === false) return routes.draft.call(this, message);
      assertSelection(this, message);
      const origin = ConversationRef.capture(this), draft = origin.key, text = String(message.text || ''), id = message.requestId || randomUUID();
      const key = draftKey(origin), storedDraft = { key, entry: drafts.get(this)?.get(key) };
      const files = pendingUploads(draft, this.deviceId), mentions = message.mentions || [];
      if (message.when === 'now' || !preparePrompt && ((!text.trim() && !files.length) || files.length > 4
          || files.length && !this.acpWindowView.images)) unsupported();
      const main = mainContext?.(this, true);
      if (deferred && message.when === 'queue' && (main || !this.threadId || files.length || mentions.length)) unsupported();
      if (message.when === 'queue' && (files.length || mentions.length)) throw Error('含附件或文件引用的消息请在会话空闲时发送');
      const prepared = message.when !== 'queue' && preparePrompt
        ? await preparePrompt(ref(this), { text, mentions, files, main }) : undefined;
      origin.assertCurrent(this);
      if (!this.threadId) await attachInProject(this, { newSession: true, ...(deferred && { materializedFrom: draft }) });
      const current = ConversationRef.capture(this), binding = ref(this);
      const fields = { requestId: message.requestId, sel: current.key, ...(current.key !== draft && { materializedFrom: draft }) };
      if (message.when === 'queue') {
        if (main) throw Error('Fusion 主会话请在空闲时发送');
        await markSendSubmitted({ threadId: binding.threadId, project: binding.projectPath, requestId: id });
        const row = queue.enqueue(binding, { requestId: id, text });
        clearSubmittedDraft(this, storedDraft, text);
        this.emit({ t: 'sent', ...fields, draft: message.draft, queued: row.state === 'QUEUED',
          ...(deferred && { pending: ['SUBMITTING', 'UNKNOWN'].includes(row.state) }), queueId: row.id });
        return publish(this);
      }
      const content = prepared?.content || [...(text.trim() ? [{ type: 'text', text }] : []),
        ...await acpReferencedFiles(current, mentions), ...await Promise.all(files.map(([, file]) => acpImageUpload(file)))];
      const diagnostic = deferred ? currentTaskDiagnostic() : undefined;
      const result = await driver.submission.send(binding, { mode: 'start', native: {
        requestId: id, content,
        ...(prepared?.options || (main && { mcpServers: [main.fusionMcp.stdio || main.fusionMcp.config] })),
        ...(diagnostic && { diagnostic }),
        beforeSubmit: async () => {
          current.assertCurrent(this);
          if (prepared) prepared.beforeSubmit?.(this);
          else {
            if (files.some(([id, file]) => uploads.get(id) !== file || !file.pending || file.sel !== draft))
              throw Error('附件已更改，请重新发送');
            if (main && mainContext(this, true) !== main) throw Error('Fusion 主会话已改变');
            await assertFreshNativeSessionUnclaimedByTask(binding);
            current.assertCurrent(this);
          }
          await markSendSubmitted({ threadId: binding.threadId, project: binding.projectPath, requestId: id, messageId: id, method: 'session/prompt' });
        },
      } });
      if (deferred) {
        const operation = currentOperation();
        operation?.expectReceipt();
        void withOperation(operation, async () => {
          try {
            const receipt = await driver.submission.readReceipt(result.nativeResult);
            diagnosticEvent('receipt', { reason: receipt.outcome === 'submitted' ? 'readback_matched' : receipt.reason,
              thread_id: binding.threadId, native_request_id: result.nativeResult.requestId }, diagnostic || null);
            finishSend(this, current, fields, message, files, draft, storedDraft, receipt);
          } finally {
            operation?.releaseReceipt();
            if (current.isCurrent(this)) publish(this);
          }
        }).catch(() => {});
      } else {
        finishSend(this, current, fields, message, files, draft, storedDraft, result);
      }
      if (current.isCurrent(this)) publish(this);
    }),
    async stop(message) {
      assertSelection(this, message);
      const binding = ref(this), turn = activeTurn(binding);
      if (!turn || turn.binding.deviceId !== binding.deviceId) return false;
      await driver.control.cancel(binding, { turn });
      if (deferred) publish(this);
      return true;
    },
    codexRequest(message) {
      assertSelection(this, message);
      const binding = ref(this), turn = activeTurn(binding);
      answerAcpElicitation(turn, binding, message);
      runtime.changed(turn);
      publish(this);
    },
    async click(message) {
      assertSelection(this, message);
      const binding = ref(this), turn = activeTurn(binding);
      const request = acpPwaInteraction(binding, turn).approvals.find(row => acpPermissionCardId(turn, row) === message.item);
      if (!request) throw Error('这条审批已结束或不属于当前会话');
      const receipt = await driver.control.approve(binding, { turn, requestId: request.id, decision: message.actionId });
      this.emit({ t: 'clickDone', sel: message.sel, item: message.item, actionId: message.actionId,
        requestId: message.requestId, clicked: true, ...(receipt.nativeProgressId && { nativeProgressId: receipt.nativeProgressId }) });
      if (deferred) publish(this);
      return true;
    },
    async refresh() {
      if (currentHistory) return publish(this);
      const current = ConversationRef.capture(this);
      const history = current.threadId && await readHistory(ref(this));
      if (history && current.isCurrent(this)) this.acpWindowView.history = history;
      return publish(this);
    },
    scrollChat(message) {
      const binding = ref(this), view = this.acpWindowView;
      return scrollAcpHistory(this, message, cursor => {
        const history = currentHistory ? currentHistory(binding) : view.history;
        return acpHistoryPage(history.rows, cursor, view, (rows, offset) =>
          chat(binding, { rows, config: history.config }, undefined, [], rows.length, offset).items);
      }, () => { view.count += 80; return publish(this); });
    },
    openMenu: explained(async function (message) {
      const current = ConversationRef.capture(this), row = await driver.settings.readSettings(ref(this), message.kind);
      current.assertCurrent(this);
      const projected = message.kind === 'model' && modelMenu ? modelMenu.project(row) : { items: row.items };
      this.emit({ t: 'menu', sel: current.key, requestId: message.requestId, kind: message.kind, ...projected });
    }),
    pickMenu: explained(async function (message) {
      assertSelection(this, message);
      const current = ConversationRef.capture(this), binding = ref(this);
      const menu = await driver.settings.readSettings(binding, message.kind);
      if (menu.readOnly) return;
      const fusion = message.kind === 'model' && modelMenu && (message.name === 'fusion' || message.label === 'Fusion');
      const value = fusion ? modelMenu.select(menu)
        : menu.items.find(item => (item.id ?? item.value) === message.name || item.label === message.label)?.value;
      const setting = await driver.settings.updateSettings(binding, message.kind, value, () => current.assertCurrent(this));
      if (current.isCurrent(this)) {
        if (!currentHistory) this.acpWindowView.history.config[message.kind] = setting;
        publish(this);
      }
    }),
    attachments(message) {
      assertSelection(this, message);
      const sel = this.selectionKey();
      emitNativeAttachments(this, sel);
    },
    image(message) {
      assertSelection(this, message);
      if (!this.acpWindowView.images) unsupported();
      const file = uploads.get(message.uploadId), sel = this.selectionKey();
      if (!file?.image || !file.complete || file.deviceId !== this.deviceId || file.sel && file.sel !== sel)
        throw Error('上传所属会话不匹配');
      updateUpload(file, { pending: true, sel });
      routes.attachments.call(this, message);
      return message.uploadId;
    },
    removeAttachment(message) {
      assertSelection(this, message);
      const file = uploads.get(message.id);
      if (file && file.deviceId === this.deviceId && file.sel === this.selectionKey()) removeUpload(message.id);
      routes.attachments.call(this, message);
    },
    file(message) {
      assertSelection(this, message);
      const binding = ConversationRef.capture(this);
      return this.openFile(message.path, message.diff || '', message.changes === true, message.requestId, {
        root: binding.nativeProject, resolve: value => acpProjectFile(binding, value),
        theme: async () => this.dark === false ? 'light-plus' : 'dark-plus',
      });
    },
    async saveFile(message) {
      assertSelection(this, message);
      const binding = ConversationRef.capture(this);
      if (message.host || message.root && !samePath(message.root, binding.nativeProject))
        throw Error('文件来源项目已切换，请重新打开');
      return saveNativeProjectFile(this, message, {
        binding, resolve: acpProjectFile, verifySelection: true, text: String(message.text ?? ''),
      });
    },
    async changes(message) {
      assertSelection(this, message);
      const binding = ConversationRef.capture(this);
      const files = await acpProjectChanges(binding.nativeProject);
      if (binding.isCurrent(this)) this.emit({ t: 'changes', sel: binding.key, historical: true, actions: [], files: files.map(({ name, add, del }) => ({
        name, add: add == null ? '' : '+' + add, del: del == null ? '' : '-' + del,
      })) });
    },
    async mentionQuery(message) {
      if (message.sel && message.sel !== this.selectionKey()) return;
      const binding = ConversationRef.capture(this), q = String(message.q || '').slice(0, 80);
      const rows = mentionFiles ? await mentionFiles(rootOf(this), q, message.trigger) : message.trigger === '/' ? []
        : await projectFileMentions(await acpWorkspaceRoot(binding.nativeProject), q, 40, { references: true });
      if (binding.isCurrent(this)) this.emit({ t: 'mentions', sel: binding.key, seq: Number(message.seq) || 0, q, rows });
    },
    async usage(message) {
      const selection = ConversationRef.capture(this);
      if (message.sel && message.sel !== selection.key) return;
      if (readContext) await refreshContext(this);
      if (!selection.isCurrent(this)) return;
      return publishSelectedQuota(this, message, {
        context: readContext ? this.acpWindowView?.context ?? null : this.acpWindowView?.history?.context ?? null,
        read: accountUsage ? () => accountUsage({ automatic: message.automatic }) : () => normalizeQuota(
          quotaUnavailable('unsupported', 'acp_account_quota_unsupported', name + ' 的 ACP 未提供账号额度接口'),
          { source: app + ':acp', refresh: false }),
      });
    },
    async sessionActions(message) {
      const current = ConversationRef.capture(this);
      assertSelection(this, message);
      const target = makeBinding(this.deviceId, rootOf(this), String(message.id || ''));
      const { actions } = await manageAcpSession(driver, target, 'actions');
      if (current.isCurrent(this)) this.emit({ t: 'sessionActions', app, id: message.id, requestId: message.requestId, actions });
    },
    async sessionManage(message) {
      const current = ConversationRef.capture(this);
      assertSelection(this, message);
      const target = makeBinding(this.deviceId, rootOf(this), String(message.id || ''));
      const result = await manageAcpSession(driver, target, message.action, message.name, () => current.assertCurrent(this));
      if (current.isCurrent(this)) await routes.agents.call(this, { silent: true });
      return result;
    },
    sessionBatch(message) {
      const current = ConversationRef.capture(this);
      assertSelection(this, message);
      return this.batchSessions(Array.isArray(message.ids) ? message.ids.map(String) : [], message.requestId, row => {
        const target = makeBinding(this.deviceId, rootOf(this), row.id);
        return manageAcpSession(driver, target, 'archive', undefined, () => current.assertCurrent(this));
      });
    },
  };
  if (modelMenu) Object.assign(routes, {
    fusionOptions: explained(async function (message) {
      const current = ConversationRef.capture(this);
      const setting = await driver.settings.readSettings(ref(this), 'model');
      current.assertCurrent(this);
      this.emit({ t: 'menu', sel: current.key, requestId: message.requestId,
        kind: 'fusion-' + message.part, ...modelMenu.options(setting, message.part) });
    }),
    fusionPick: explained(async function (message) {
      assertSelection(this, message);
      const current = ConversationRef.capture(this), binding = ref(this);
      const menu = await driver.settings.readSettings(binding, 'model');
      const value = modelMenu.pick(menu, message.part, message.value);
      if (menu.readOnly || !value) throw Error('Fusion 组合已变化，请重新读取模型列表');
      const setting = await driver.settings.updateSettings(binding, 'model', value, () => current.assertCurrent(this));
      if (current.isCurrent(this)) {
        if (!currentHistory) this.acpWindowView.history.config.model = setting;
        publish(this);
        if (message.settingsContract !== 1 && message.part !== 'fast')
          await routes.openMenu.call(this, { kind: 'model', requestId: message.requestId });
      }
    }),
  });
  if (capabilities?.editor === false) for (const route of ['file', 'saveFile', 'changes']) delete routes[route];
  const ui = { routes, queue: Object.fromEntries(['read','edit','remove','send', ...(queue.capabilities?.clear ? ['clear'] : [])].map(action => [action, function (message) {
    assertSelection(this, message);
    const row = queue.action(ref(this), message.id, action, message.text);
    publish(this);
    if (action === 'read') return row.t;
    if (action === 'clear') return row;
    return { queueId: row.id, queued: row.state === 'QUEUED', disposition: row.disposition, edit: queue.capabilities?.edit };
  }])) };
  function detach() { this.acpWindowView = null; }
  function roots() { return [{ root: rootOf(this), host: '' }]; }
  return { attach, setMode, detach, chat, roots, ...ui };
}
