import { timing } from '../../task-timing.mjs';
import path from 'node:path';
import { localFilePath, pathKey } from '../../../lib/platform.mjs';
import { OpenCodeClient, readEvents } from './client.mjs';
import { replyOpenCodeRequest } from './native-operations.mjs';
import { cdpRead } from '../../cdp.mjs';
import { withOperation } from '../../operations.mjs';
import { invalidateSelection, readState, saveState } from '../../../lib/auth.mjs';
import { rememberSessionMessage } from '../../../lib/session-library.mjs';
import { isAbortedOpenCodeRequest } from './requests.mjs';
import { chatImageReaders } from '../../page/chat-image-sources.mjs';

const { markdownImageSources } = chatImageReaders();

export class OpenCodeState {
  constructor(client = new OpenCodeClient(), automaticSessions = [], saveApprovals = () => {}) {
    this.client = client;
    this.saveApprovals = saveApprovals;
    this.sessions = new Map();
    this.childSessions = new Map();
    this.todos = new Map();
    this.messages = new Map();
    this.historyPages = new Map();
    this.statuses = new Map();
    this.taskPromptSubmissions = new Map();
    this.permissions = new Map();
    this.automaticSessions = new Set(automaticSessions);
    this.autoReplies = new Map();
    this.approvalErrors = new Map();
    this.questions = new Map();
    this.models = new Map();
    this.selections = new Map();
    this.listeners = new Set();
    this.revision = 0;
    this.connected = false;
    this.error = '';
  }

  changed(id = '', event) { for (const listener of this.listeners) listener(id, event); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  async connect() {
    if (this.connected) return;
    if (this.connecting) return this.connecting;
    this.connecting = cdpRead.run(null, () => withOperation(null, () => this.initialize()))
      .finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async initialize() {
    this.controller?.abort();
    this.client.resetCompatibility?.();
    this.taskPromptSubmissions.clear();
    const controller = this.controller = new AbortController();
    // Bound the whole initial snapshot, including SSE headers and paged bodies.
    // Clear this timer after initialization: the established SSE stream is long-lived.
    const deadline = setTimeout(() => controller.abort(new DOMException('OpenCode 初始化超时', 'TimeoutError')), timing('opencode_initialize'));
    deadline.unref?.();
    try {
      await this.client.health(controller.signal);
      const response = await this.client.request('/global/event', { signal: controller.signal, response: true });
      const pending = [];
      let loading = true, streamError;
      this.stream = (async () => {
        for await (const event of readEvents(response)) {
          if (this.controller !== controller || controller.signal.aborted) return;
          if (loading) pending.push(event);
          else this.apply(event.payload);
        }
        if (!controller.signal.aborted) throw new Error('OpenCode 事件连接已关闭');
      })().catch(error => {
        if (this.controller !== controller || controller.signal.aborted) return;
        streamError = error;
        this.connected = false;
        this.error = error.message;
        this.changed();
      });
      const [sessions, catalog, config] = await Promise.all([
        this.client.sessions(controller.signal),
        this.client.request('/config/providers', { signal: controller.signal }),
        this.client.request('/config', { signal: controller.signal }),
      ]);
      controller.signal.throwIfAborted();
      this.sessions = new Map(sessions.filter(row => !row.parentID && !row.time.archived).map(row => [row.id, { ...row, directory: localFilePath(row.directory) }]));
      this.childSessions = new Map(sessions.filter(row => row.parentID && !row.time.archived).map(row => [row.id, { ...row, directory: localFilePath(row.directory) }]));
      this.models.clear();
      for (const provider of catalog.providers)
        for (const model of Object.values(provider.models)) this.models.set(`${provider.id}/${model.id}`, {
          ...model, providerID: provider.id, label: `${provider.name} / ${model.name}`,
        });
      const provider = catalog.providers.length === 1 ? catalog.providers[0] : null;
      const nativeDefault = provider && `${provider.id}/${catalog.default?.[provider.id]}`;
      this.defaultModel = config.model ?? (this.models.has(nativeDefault) ? nativeDefault : undefined);
      this.statuses.clear(); this.permissions.clear(); this.questions.clear();
      await Promise.all([...new Set(sessions.map(row => localFilePath(row.directory)))].map(async directory => {
        const [statuses, permissions, questions] = await Promise.all([
          this.client.request('/session/status', { directory, signal: controller.signal }),
          this.client.request('/permission', { directory, signal: controller.signal }),
          this.client.request('/question', { directory, signal: controller.signal }),
        ]);
        controller.signal.throwIfAborted();
        for (const [id, status] of Object.entries(statuses)) this.statuses.set(id, status);
        // OpenCode can retain a pending approval after its session is deleted.
        for (const request of permissions) if (this.sessions.has(request.sessionID) || this.childSessions.has(request.sessionID))
          this.permissions.set(request.id, request);
        for (const request of questions) this.questions.set(request.id, request);
      }));
      // Pending requests can outlive aborted turns across a relay restart.
      // Hydrate only their exact tool message and parent, within a short deadline.
      await this.loadPendingRequestContexts('', controller.signal);
      loading = false;
      for (const event of pending) this.apply(event.payload);
      if (streamError) throw streamError;
      controller.signal.throwIfAborted();
      this.connected = true;
      this.error = '';
      for (const request of this.permissions.values()) this.approveAutomatically(request.id);
      this.changed();
    } catch (error) {
      controller.abort();
      throw error;
    } finally { clearTimeout(deadline); }
  }

  async createSession(directory, body, onCreated, signal, { unprojected = false, lenientJson = false } = {}) {
    const native = await this.client.request('/session', { directory, method: 'POST', body, signal, lenientJson });
    if (unprojected) return native;
    native.directory = localFilePath(native.directory);
    onCreated?.(native);
    this.sessions.set(native.id, native);
    this.setSelection(native.id, this.selection(directory));
    this.changed(native.id);
    signal?.throwIfAborted();
    return native;
  }

  setSelection(id, selection) { this.selections.set(id, selection); }

  close() { this.connected = false; this.controller?.abort(); }

  approvalMode(id) { return this.automaticSessions.has(id) ? '自动审批' : '手动审批'; }

  setAutomatic(id, enabled) {
    const automatic = new Set(this.automaticSessions);
    if (enabled) automatic.add(id);
    else automatic.delete(id);
    this.saveApprovals([...automatic]);
    this.automaticSessions = automatic;
    this.changed(id);
    if (enabled) for (const request of this.permissions.values())
      if (request.sessionID === id) this.approveAutomatically(request.id);
  }

  forgetAutomatic(id) {
    if (this.automaticSessions.delete(id)) this.saveApprovals([...this.automaticSessions]);
  }

  forgetSession(id) {
    for (const values of [this.sessions, this.childSessions, this.messages, this.historyPages, this.selections,
      this.todos, this.statuses, this.taskPromptSubmissions]) values.delete(id);
    for (const values of [this.permissions, this.questions]) for (const [key, request] of values)
      if (request.sessionID === id) { values.delete(key); this.approvalErrors.delete(key); }
    this.forgetAutomatic(id);
  }

  approveAutomatically(id) {
    const request = this.permissions.get(id);
    if (!request || !this.automaticSessions.has(request.sessionID) || this.autoReplies.has(id)) return;
    const signal = AbortSignal.timeout(timing('opencode_state_read'));
    let unconfirmed = false;
    const reply = replyOpenCodeRequest(this.client, { kind: 'permission', id, decision: 'once' }, {
      directory: this.sessions.get(request.sessionID).directory, signal,
    }).then(() => {
      this.permissions.delete(id);
      this.approvalErrors.delete(id);
    }).catch(error => {
      unconfirmed = signal.aborted || !Number.isInteger(error?.status) || error.status >= 500;
      if (this.permissions.has(id)) this.approvalErrors.set(id, unconfirmed
        ? '自动审批结果未确认：请核对原生状态' : '自动审批失败：' + error.message);
    }).finally(() => {
      // A timed-out POST may already have been accepted. Keep its request ID
      // across reconnects and repeated permission events; never auto-submit it again.
      if (!unconfirmed) this.autoReplies.delete(id);
      this.changed(request.sessionID);
    });
    this.autoReplies.set(id, reply);
  }

  async discover(report) {
    try {
      await this.client.health(AbortSignal.timeout(timing('opencode_health')));
      if (!this.connected && !this.connecting) {
        this.connect().catch(error => {
          this.error = error.message;
          this.changed();
        });
      }
      report?.push({ app: 'opencode', windows: 1, address: this.client.url });
      return [{ id: 'opencode', app: 'opencode', title: 'OpenCode', kind: 'local' }];
    } catch (error) {
      report?.push({ app: 'opencode', windows: 0, address: this.client.url, error: error.message });
      return [];
    }
  }

  apply(event) {
    const p = event.properties || {};
    const id = p.sessionID || p.info?.sessionID || p.info?.id || p.part?.sessionID || '';
    this.revision++;
    switch (event.type) {
      case 'session.created': case 'session.updated':
        if (!p.info.time.archived) (p.info.parentID ? this.childSessions : this.sessions).set(p.info.id, { ...p.info, directory: localFilePath(p.info.directory) });
        else this.forgetSession(p.info.id);
        break;
      case 'session.deleted': {
        const { id, directory } = p.info;
        invalidateSelection({ app: 'opencode', threadId: id, project: { root: directory, host: '' } });
        this.forgetSession(id);
        break;
      }
      case 'session.status': this.statuses.set(p.sessionID, p.status); break;
      case 'session.idle': this.statuses.set(p.sessionID, { type: 'idle' }); break;
      case 'todo.updated': this.todos.set(p.sessionID, { items: p.todos, revision: this.revision }); break;
      case 'message.updated': {
        const message = this.message(p.info.sessionID, p.info.id);
        Object.assign(message, { info: p.info, revision: this.revision });
        if (p.info.role === 'user' && !p.info.synthetic) {
          const submission = this.taskPromptSubmissions.get(p.info.sessionID);
          if (submission && (p.info.id === submission.messageId || p.info.time?.created >= submission.startedAt))
            this.taskPromptSubmissions.delete(p.info.sessionID);
          if (this.sessions.has(p.info.sessionID))
            rememberSessionMessage('opencode', p.info.sessionID, p.info.time?.created);
        }
        break;
      }
      case 'message.part.updated': {
        const message = this.message(p.part.sessionID, p.part.messageID);
        this.outputPart(message, { ...p.part, revision: this.revision });
        break;
      }
      case 'message.part.delta': {
        const message = this.message(p.sessionID, p.messageID), part = message.parts.get(p.partID);
        if (part) this.outputPart(message, { ...part, [p.field]: (part[p.field] || '') + p.delta, revision: this.revision },
          p.field === 'text' && !part.synthetic && ['text', 'reasoning'].includes(part.type)
            ? (part.outputChars ?? Array.from(part.text || '').length) + Array.from(p.delta).length : undefined);
        break;
      }
      case 'message.removed': this.messages.get(p.sessionID)?.delete(p.messageID); break;
      case 'message.part.removed': {
        const message = this.messages.get(p.sessionID)?.get(p.messageID);
        if (message?.outputSample) message.outputSample.chars -= message.parts.get(p.partID)?.outputChars || 0;
        message?.parts.delete(p.partID);
        break;
      }
      case 'permission.asked': this.permissions.set(p.id, p); this.approveAutomatically(p.id); break;
      case 'permission.replied': this.permissions.delete(p.requestID); this.approvalErrors.delete(p.requestID); break;
      case 'question.asked': this.questions.set(p.id, p); break;
      case 'question.replied': case 'question.rejected': this.questions.delete(p.requestID); break;
      case 'session.error': {
        const error = p.error?.data?.message || p.error?.name || 'OpenCode 执行失败';
        this.statuses.set(p.sessionID, { type: 'idle', error });
        const submission = this.taskPromptSubmissions.get(p.sessionID);
        if (submission && (!p.messageID || p.messageID === submission.messageId) && typeof error === 'string')
          submission.error = error;
        break;
      }
      default: return;
    }
    this.changed(id, event);
  }

  message(sessionID, messageID) {
    if (!this.messages.has(sessionID)) this.messages.set(sessionID, new Map());
    const messages = this.messages.get(sessionID);
    if (!messages.has(messageID)) messages.set(messageID, { info: { id: messageID, sessionID }, parts: new Map(), revision: 0 });
    return messages.get(messageID);
  }

  outputPart(message, part, chars, live = true) {
    const previous = message.parts.get(part.id);
    const output = value => value && !value.synthetic && ['text', 'reasoning'].includes(value.type)
      ? Array.from(value.text || '').length : 0;
    part.outputChars = chars ?? output(part);
    const difference = part.outputChars - (previous?.outputChars ?? output(previous));
    if (message.info.role === 'assistant' && !message.info.time?.completed && difference && (live || message.outputSample)) {
      const now = Date.now();
      const sample = message.outputSample ||= { chars: [...message.parts.values()].reduce((n, p) => n + (p.outputChars ?? output(p)), 0),
        baseline: null, startedAt: null, updatedAt: null };
      sample.chars += difference;
      if (sample.startedAt === null) { sample.startedAt = now; sample.baseline = sample.chars; }
      sample.updatedAt = now;
    }
    message.parts.set(part.id, part);
  }

  async loadPendingRequestContexts(id = '', signal) {
    const requests = [...this.permissions.values(), ...this.questions.values()].filter(request =>
      (!id || request.sessionID === id) && this.sessions.has(request.sessionID)
      && typeof request.tool?.messageID === 'string' && request.tool.messageID.length > 0 && request.tool.messageID.length <= 300
      && typeof request.tool?.callID === 'string' && request.tool.callID.length > 0 && request.tool.callID.length <= 300
      && !isAbortedOpenCodeRequest(request, this.messageRows(request.sessionID), request.sessionID));
    if (!requests.length) return;
    const deadline = AbortSignal.timeout(timing('opencode_probe'));
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let next = 0;
    await Promise.allSettled(Array.from({ length: Math.min(4, requests.length) }, async () => {
      while (!bounded.aborted && next < requests.length) {
        const request = requests[next++];
        try { await this.loadRequestContext(request, bounded); } catch { /* Keep unverifiable requests visible. */ }
      }
    }));
  }

  async loadRequestContext(request, signal) {
    const sessionID = request.sessionID, session = this.sessions.get(sessionID);
    if (!session || signal?.aborted) return;
    const revision = this.revision, directory = session.directory;
    const read = id => this.client.request('/session/'+encodeURIComponent(sessionID)+'/message/'+encodeURIComponent(id), { directory, signal });
    const assistant = await read(request.tool.messageID), info = assistant?.info;
    if (info?.id !== request.tool.messageID || info.sessionID !== sessionID || info.role !== 'assistant'
        || typeof info.parentID !== 'string' || !info.parentID || info.parentID.length > 300
        || !Array.isArray(assistant.parts)) return;
    const parent = await read(info.parentID);
    if (parent?.info?.id !== info.parentID || parent.info.sessionID !== sessionID || parent.info.role !== 'user') return;
    const tools = assistant.parts.filter(part => part.type === 'tool');
    if (tools.some(part => !part.id || part.sessionID !== sessionID || part.messageID !== info.id)) return;
    // Preserve newer stream events and cache only metadata/tool states needed
    // for request identity. Text/reasoning is loaded by normal transcript reads.
    for (const row of [parent, assistant]) {
      const message = this.message(sessionID, row.info.id);
      if (message.revision <= revision) message.info = row.info;
    }
    const message = this.message(sessionID, info.id);
    for (const part of tools)
      if ((message.parts.get(part.id)?.revision || 0) <= revision) this.outputPart(message, { ...part, revision }, undefined, false);
  }

  async loadMessages(id, before, signal = cdpRead.getStore()) {
    const revision = this.revision;
    const directory = (this.sessions.get(id) || this.childSessions.get(id)).directory;
    const page = await this.client.messages(id, directory, before, signal);
    for (const row of page.rows) {
      const message = this.message(id, row.info.id);
      if (message.revision <= revision) message.info = row.info;
      for (const part of row.parts)
        if ((message.parts.get(part.id)?.revision || 0) <= revision) this.outputPart(message, { ...part, revision }, undefined, false);
    }
    const first = page.rows.map(row => row.info).sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0) || a.id.localeCompare(b.id))[0];
    const previous = this.historyPages.get(id);
    if (!previous?.first || first && ((first.time?.created || 0) < (previous.first.time?.created || 0)
      || (first.time?.created || 0) === (previous.first.time?.created || 0) && first.id.localeCompare(previous.first.id) < 0)
      || before && before === previous.before) this.historyPages.set(id, { first: first || previous?.first, before: page.before });
    await this.loadPendingRequestContexts(id, signal);
    return page;
  }

  async loadTasks(id, signal = cdpRead.getStore()) {
    const revision = this.revision, directory = (this.sessions.get(id) || this.childSessions.get(id)).directory;
    let items;
    try { items = await this.client.request(`/session/${id}/todo`, { directory, signal }); }
    catch {
      signal?.throwIfAborted();
      // Tasks are supplementary: a failed task read must not discard the transcript
      // or overwrite a newer todo.updated event with an empty snapshot.
      if ((this.todos.get(id)?.revision || 0) <= revision) this.todos.delete(id);
      return;
    }
    if ((this.todos.get(id)?.revision || 0) <= revision) this.todos.set(id, { items, revision });
  }

  confirmedSelection(id) {
    const native = (this.sessions.get(id) || this.childSessions.get(id))?.model;
    return this.selections.get(id) || (native?.providerID && native.id ? {
      key: `${native.providerID}/${native.id}`,
      variant: native.variant && native.variant !== 'default' ? native.variant : '',
    } : null);
  }

  selection(id) {
    return this.confirmedSelection(id) || { key: this.defaultModel, variant: '' };
  }

  context(id) {
    const calls = [...this.messages.get(id)?.values() || []].map(row => row.info)
      .filter(info => info.role === 'assistant' && info.time?.completed && info.tokens)
      .sort((a, b) => b.time.created - a.time.created || b.id.localeCompare(a.id));
    let call, used = null;
    for (const info of calls) {
      const t = info.tokens;
      const count = t.input + t.output + t.reasoning + t.cache.read + t.cache.write;
      if (count > 0) { call = info; used = count; break; }
    }
    const key = call ? `${call.providerID}/${call.modelID}` : this.selection(id).key;
    const model = this.models.get(key), limit = model?.limit?.context || null;
    const dur = call ? call.time.completed - call.time.created : null;
    const t = call?.tokens, cacheIn = t ? t.input + t.cache.read + t.cache.write : 0;
    return { source: 'opencode', basis: 'used', used, limit, model: model?.name || key || '',
      tokens: t || null, durationMs: dur,
      speedTokS: t && dur > 0 ? (t.output + t.reasoning) / (dur / 1000) : null,
      cacheRate: t && cacheIn > 0 ? Math.round(t.cache.read / cacheIn * 1000) / 10 : null,
      pct: used != null && limit ? Math.round(used / limit * 1000) / 10 : null,
      updated: call?.time.completed || null };
  }

  messageRows(id) {
    return [...this.messages.get(id)?.values() || []].sort((a, b) => (a.info.time?.created || 0) - (b.info.time?.created || 0) || a.info.id.localeCompare(b.info.id));
  }

  chat(id, { rows, tools, children = true } = {}) {
    const session = this.sessions.get(id) || this.childSessions.get(id), items = [];
    const messages = this.messageRows(id);
    for (const { info, parts } of rows || messages) {
      const start = items.length;
      const partsArr = [...parts.values()];
      const compaction = partsArr.find(p => p.type === 'compaction');
      const label = compaction ? (compaction.auto ? '已完成自动压缩上下文' : '已完成压缩上下文') : '';
      if (info.role === 'user') {
        const files = partsArr.filter(p => p.type === 'file');
        const images = files.filter(p => p.mime.startsWith('image/')).map(p => p.url);
        const t = [...partsArr.filter(p => p.type === 'text' && !p.synthetic).map(p => p.text),
          ...files.filter(p => !p.mime.startsWith('image/')).map(p => '[附件：' + p.filename + ']')].join('\n');
        if (compaction && !t.trim()) {
          items.push({ i: info.id, k: 'notice', kind: 'compaction', t: label, order: info.time.created });
        } else if (t.trim() || images.length) {
          items.push({ i: info.id, k: 'human', t, ...(images.length ? { images } : {}), sentAt: info.time.created, order: info.time.created });
        }
        continue;
      }
      const hasContent = partsArr.some(p =>
        (p.type === 'text' && !p.synthetic && (p.text || '').trim()) ||
        (p.type === 'reasoning' && p.text?.trim()) || p.type === 'tool' || p.type === 'file' && p.mime.startsWith('image/'));
      if (compaction && !hasContent) {
        items.push({ i: info.id, k: 'notice', kind: 'compaction', t: label, order: info.time?.created || 0 });
        continue;
      }
      for (const part of partsArr) {
        if (part.type === 'file' && part.mime.startsWith('image/'))
          items.push({ i: part.id, k: 'assistant', bodyFormat: 'markdown', t: '', images: [part.url] });
        if (part.type === 'text') {
          if (part.synthetic || !part.text?.trim()) continue;
          const images = markdownImageSources(part.text);
          items.push({ i: part.id, k: 'assistant', bodyFormat: 'markdown', t: part.text,
            ...(images.length ? { images, imageSources: [] } : {}) });
        }
        if (part.type === 'reasoning' && part.text?.trim()) items.push({ i: part.id, k: 'thinking', t: '思考\n' + (part.text || ''), live: !info.time?.completed });
        if (part.type === 'tool') {
          const item = toolItem(part, !tools || tools.has(part.id));
          const childId = part.state.metadata?.sessionId;
          if (children && item.details && childId && this.messages.has(childId)) item.children = [{
            id: childId, title: this.childSessions.get(childId)?.title || part.state.input?.description || '子 Agent',
            items: this.chat(childId, { rows: this.messageRows(childId).slice(-30), tools: new Set(), children: false }).items,
          }];
          items.push(item);
          const images = (part.state.attachments || []).filter(file => file.mime.startsWith('image/')).map(file => file.url);
          if (images.length) items.push({ i: part.id + ':images', k: 'assistant', bodyFormat: 'markdown', t: '', images });
        }
      }
      if (info.error) items.push({ i: info.id + ':error', k: 'notice', t: info.error.data?.message || info.error.name });
      for (let i = start; i < items.length; i++) items[i].order = info.time?.created || 0;
    }
    const todos = this.todos.get(id)?.items || [];
    if (todos.length) items.push({ i: id + ':tasks', k: 'tasks', total: todos.length,
      done: todos.filter(todo => todo.status === 'completed').length,
      items: todos.map(todo => ({ t: todo.content, status: todo.status === 'completed' ? 'done' : todo.status })) });
    const active = request => request.sessionID === id && !isAbortedOpenCodeRequest(request, messages, id);
    const permissions = [...this.permissions.values()].filter(active);
    const questions = [...this.questions.values()].filter(active);
    for (const p of permissions) items.push({ i: 'permission:' + p.id, k: 'tool', src: 'opencode', kind: 'command',
      t: '请求批准：' + p.permission, cmd: p.patterns.join('\n'), output: [this.approvalErrors.get(p.id), p.metadata.diff].filter(Boolean).join('\n'),
      b: ['允许一次', '拒绝'], actions: ['once', 'reject'], keep: true });
    for (const q of questions) items.push({ i: 'question:' + q.id, k: 'opencodeQuestion', requestID: q.id, questions: q.questions, keep: true });
    const selected = this.selection(id), model = this.models.get(selected.key), status = this.statuses.get(id);
    if (status?.error) items.push({ i: id + ':status', k: 'notice', t: status.error });
    if (status?.type === 'retry') items.push({ i: id + ':retry', k: 'notice', live: true,
      t: ['正在重试（第 ' + status.attempt + ' 次）', status.message, status.next ? '下次重试：' + new Date(status.next).toISOString() : ''].filter(Boolean).join(' · ') });
    const context = this.context(id), userIndex = messages.findLastIndex(row => row.info.role === 'user');
    const latest = messages.slice(userIndex + 1).findLast(row => row.info.role === 'assistant');
    const busy = !!status && status.type !== 'idle', live = busy && latest && !latest.info.time?.completed;
    const call = busy ? latest?.info : context.updated && messages.find(row => row.info.time?.completed === context.updated)?.info;
    const nativeTokens = call?.tokens;
    const tokens = nativeTokens && (call.time?.completed || nativeTokens.input + nativeTokens.output + nativeTokens.reasoning
      + nativeTokens.cache.read + nativeTokens.cache.write > 0) ? nativeTokens : null;
    const sample = live && latest.outputSample;
    const elapsed = sample ? sample.updatedAt - sample.startedAt : 0;
    const user = messages[userIndex]?.info, startedAt = call?.time?.created || user?.time?.created || null;
    const completedAt = call?.time?.completed || null;
    const durationMs = startedAt ? Math.max(0, (completedAt || Date.now()) - startedAt) : null;
    const modelKey = call ? [call.providerID, call.modelID].filter(Boolean).join('/') : selected.key;
    const cacheInput = tokens ? tokens.input + tokens.cache.read + tokens.cache.write : 0;
    const performance = call || busy && user ? { source: 'opencode', runId: call?.id || user.id, busy: !!live || !call && busy,
      model: this.models.get(modelKey)?.name || modelKey || '', startedAt, completedAt,
      unit: live || !call && busy ? 'characters' : 'tokens',
      rate: live ? elapsed > 0 ? Math.max(0, sample.chars - sample.baseline) / (elapsed / 1000) : null
        : tokens && durationMs > 0 ? (tokens.output + tokens.reasoning) / (durationMs / 1000) : null,
      durationMs,
      tokens: tokens ? { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cacheRead: tokens.cache.read, cacheWrite: tokens.cache.write } : null,
      cacheRate: tokens && cacheInput > 0 ? Math.round(tokens.cache.read / cacheInput * 1000) / 10 : null } : null;
    return { thread: id, title: session?.title || '', items, busy, tasks: this.taskProgress(id),
      model: model?.name || selected.key || '', effort: selected.variant || '默认（服务端）',
      permission: this.approvalMode(id), context, performance,
      generation: performance ? { start: user?.time?.created || performance.startedAt, end: busy ? null : performance.completedAt } : null,
      global: [], questions: questions.length ? { src: 'opencode', ids: questions.map(row => row.id) } : null,
      queued: [], subagents: [], changed: session?.summary?.files || 0,
      waiting: questions.length ? 'question' : permissions.length ? 'approval' : '',
      waitingText: questions[0]?.questions[0]?.question || permissions[0]?.patterns.join(' · ') || '',
    };
  }

  taskProgress(id) {
    const todos = this.todos.get(id)?.items || [];
    return todos.length ? { done: todos.filter(todo => todo.status === 'completed').length, total: todos.length,
      current: todos.find(todo => todo.status === 'in_progress')?.content || '' } : null;
  }

  overviewRun(id, rows = this.messageRows(id)) {
    const user = rows.findLast(({ info }) => info.role === 'user' && info.sessionID === id && !info.synthetic)?.info;
    if (!user || !(user.time?.created > 0)) return null;
    const reply = rows.findLast(({ info }) => info.role === 'assistant' && info.sessionID === id
      && info.parentID === user.id && !info.synthetic)?.info;
    const native = this.statuses.get(id), ended = reply?.time?.completed >= user.time.created;
    const run = { id: user.id, status: 'unknown', startedAt: user.time.created, completedAt: 0 };
    if (!this.connected) return run;
    if (native && native.type !== 'idle') run.status = 'running';
    else if (ended) {
      if (reply.error) run.status = reply.error.name === 'MessageAbortedError' && reply.error.data?.message === 'Aborted' ? 'stopped' : 'error';
      else if (['stop', 'end-turn', 'completed'].includes(reply.finish)) run.status = 'completed';
      if (run.status !== 'unknown') run.completedAt = reply.time.completed;
    }
    return run;
  }

  overview(threadId) {
    const windows = new Map(), sessions = [];
    const selected = this.sessions.get(threadId);
    for (const session of threadId ? (selected ? [selected] : []) : this.sessions.values()) {
      const root = session.directory, projectId = JSON.stringify(['opencode', '', pathKey(root)]);
      const project = path.basename(root) || root;
      windows.set(pathKey(root), { projectId, win: 'opencode', windowId: root, app: 'opencode', workspace: root, host: '', project });
      const rows = this.messageRows(session.id);
      const lastReply = rows.findLast(row => row.info.role === 'assistant'
        && [...row.parts.values()].some(part => part.type === 'text' && !part.synthetic && part.text?.trim()));
      const chat = this.chat(session.id, { rows: lastReply ? [lastReply] : [], tools: new Set() });
      const last = chat.items.findLast(row => row.k === 'assistant')?.t || '', run = this.overviewRun(session.id, rows);
      sessions.push({ ...windows.get(pathKey(root)), threadId: session.id, title: session.title,
        busy: this.connected && chat.busy, waiting: this.connected ? chat.waiting === 'question' ? 'q:' : chat.waiting : '',
        waitingText: chat.waitingText, last,
        run, statusKnown: this.connected && run?.status !== 'unknown', startedAt: chat.busy ? run?.startedAt || 0 : 0,
        tasks: this.taskProgress(session.id), actions: [], changed: chat.changed,
        lastUsed: session.time.updated, lastMessageAt: run?.startedAt || 0 });
    }
    return { windows: [...windows.values()], sessions };
  }
}

function toolItem(part, details = true) {
  const state = part.state, input = state.input || {}, meta = state.metadata || {};
  const kind = { read: 'read', grep: 'search', glob: 'explore', list: 'explore', bash: 'command', edit: 'edit', write: 'edit', apply_patch: 'edit' }[part.tool] || 'other';
  const changes = (meta.diff || '').match(/^(?!\+\+\+|---)[+\-]/gm) || [];
  const diff = details ? (meta.diff || '').split('\n').filter(line => /^[ +\-]/.test(line) && !/^(---|\+\+\+)/.test(line)).map(line => [line[0], line.slice(1)]) : [];
  const f = input.filePath || meta.filepath || '';
  return { i: part.id, k: 'tool', src: 'opencode', kind,
    ...(part.tool === 'task' && meta.sessionId ? { childId: meta.sessionId } : {}),
    t: (state.status === 'error' ? '错误：' : '') + part.tool + ' ' + (state.title || input.pattern || f),
    f, chips: f ? [f] : [], lazy: true, details,
    ...(details ? { cmd: input.command || '', output: state.error || state.output || '', diff } : {}),
    add: changes.filter(sign => sign === '+').length, del: changes.filter(sign => sign === '-').length,
    status: state.status, done: kind !== 'edit' && ['completed', 'error'].includes(state.status), keep: state.status === 'error' };
}

const client = new OpenCodeClient();
export const openCode = new OpenCodeState(client, readState().openCodeApprovals?.[client.url] || [], sessions => {
  saveState({ openCodeApprovals: { ...readState().openCodeApprovals, [client.url]: sessions } });
});
