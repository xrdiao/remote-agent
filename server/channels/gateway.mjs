
import { randomBytes, randomUUID } from 'node:crypto';
import { ChannelInbox, channelRequestId, checked, publishChannelNotice, registerChannelMailbox, submitChannelTurn } from './runtime.mjs';
import { routeChannelText, routeId } from './routing.mjs';
import { expandSessionId } from '../integrations/ra-mcp/session-id.mjs';

const accepted = new Set(['ACKNOWLEDGED', 'RUNNING', 'WAITING', 'QUEUED', 'COMPLETED', 'CANCELLED']);
const rejected = new Set(['invalid_args', 'invalid_when', 'workspace_not_authorized', 'scope_required', 'authentication_required',
  'unsupported_tool_action', 'principal_target_not_allowed', 'target_mismatch', 'invalid_session_ref', 'target_offline', 'unknown_target']);
const terminal = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const attention = new Set(['task.question_required', 'task.approval_required', 'task.blocked']);
const finalEvent = new Set(['task.completed', 'task.failed', 'task.cancelled']);
const clip = value => String(value ?? '').slice(0, 3200);

function pendingEntry(computer, task) {
  const url = new URL('https://xrdiao.github.io/remote-agent/');
  const { app, thread_id: threadId, window_id: windowId, project: root } = task;
  if (/^[a-f0-9]{16}$/.test(computer) && app && threadId && root && (windowId === 'backend' || windowId === root))
    url.hash = new URLSearchParams({ win: JSON.stringify({ computer, win: app, windowId, threadId, project: { root } }) });
  return url.href;
}

export class ConversationGateway {
  #tail = Promise.resolve();
  #pump;
  #boot = randomUUID();
  #mailbox;
  #inbox;
  #mailboxAt = 0;
  #watchAt = 0;
  #notices = true;
  constructor({ call, channelId, binding, state, save, send, report = () => {} }) {
    if (!channelId || !binding?.owner || !binding.target || (!binding.session_id && (!binding.app || !binding.project_path)))
      throw Error('channel_binding_required');
    if (binding.session_id) {
      const reference = expandSessionId('submit_task', { session_id: binding.session_id });
      if (reference.error || reference.computer !== binding.target) throw Error('channel_default_session_mismatch');
      binding = { ...binding, app: reference.params.app, project_path: reference.params.project_path };
    }
    Object.assign(this, { call, channelId, binding, state, save, send, report });
    state.turns ??= state.pendingTurn ? [{ ...state.pendingTurn, submitted: true }] : [];
    state.tasks ??= [];
    state.recent ??= [state.lastInboundId, ...state.tasks.map(task => task.inboundId)].filter(Boolean).slice(-512);
    state.routes ??= {};
    if (state.continuation && !binding.session_id) state.routes[routeId(binding)] ??= state.continuation;
    state.cleanup ??= state.tasks.map(task => task.sub).filter(Boolean);
    state.tasks = state.tasks.filter(task => !task.done);
    state.inboxCursor ??= 0;
    state.noticeCursor ??= 0;
    state.sent ??= {};
    state.completedTasks ??= [];
    state.artifacts ??= [];
    delete state.pendingTurn;
    delete state.continuation;
    delete state.lastInboundId;
  }

  #serial(run) {
    const result = this.#tail.then(run);
    this.#tail = result.catch(() => {});
    return result;
  }

  async #deliver({ text, messageId, kind, ...rest }) {
    if (this.state.sent[messageId]) return { accepted: true };
    const result = await this.send({ ...rest, to: this.binding.owner, text: clip(text), messageId, kind });
    if (!result?.accepted) throw Error('channel_delivery_not_accepted');
    this.state.sent[messageId] = true;
    await this.save();
    return result;
  }

  async #forget(messageId) {
    delete this.state.sent[messageId];
    await this.save();
  }

  receive(message) {
    return this.#serial(async () => {
      if (message?.sender !== this.binding.owner || !message.id || typeof message.text !== 'string')
        throw Error('channel_sender_not_bound');
      if (this.state.recent.includes(message.id) || this.state.turns.some(turn => turn.id === message.id))
        return { duplicate: true, recorded: true };
      const turn = { id: message.id, text: message.text, requestId: channelRequestId(this.channelId, 'turn', message.id) };
      this.state.turns.push(turn);
      try { await this.save(); }
      catch (error) { this.state.turns.pop(); throw error; }
      if (this.state.turns[0] !== turn) return { queued: true, recorded: true };
      return { ...await this.#advance(), recorded: true };
    });
  }

  async #finish(turn) {
    this.state.turns.shift();
    this.state.recent.push(turn.id);
    if (this.state.recent.length > 512) this.state.recent.shift();
    delete this.state.sent['turn:' + turn.id];
    await this.save();
  }

  async #inform(turn, text) {
    await this.#deliver({ text, messageId: 'turn:' + turn.id, kind: 'conversation' });
    await this.#finish(turn);
  }

  async #accept(receipt, turn) {
    const taskId = receipt?.task_id ?? receipt?.result?.task_id;
    if (taskId && accepted.has(receipt.state)) {
      if (!this.state.tasks.some(task => task.id === taskId))
        this.state.tasks.push({ id: taskId, ...(turn.route?.target && { target: turn.route.target }) });
      const destination = turn.route ?? this.binding;
      if (!destination.session_id) this.state.routes[routeId(destination)] = taskId;
      await this.#finish(turn);
      return { taskId, accepted: true };
    }
    if (['FAILED','REJECTED'].includes(receipt?.state) || receipt?.preflight_rejected
        || (!receipt?.operation_id && !taskId && rejected.has(receipt?.error))) {
      turn.rejection = receipt.error ?? receipt.state;
      await this.save();
      await this.#inform(turn, '任务未提交。' + turn.rejection);
      return { rejected: true };
    }
    return { pending: true };
  }

  async #advance() {
    const turn = this.state.turns[0];
    if (!turn) return {};
    if (turn.rejection) {
      await this.#inform(turn, '任务未提交。' + turn.rejection);
      return { rejected: true };
    }
    if (turn.submitted) {
      try {
        const receipt = await this.call('operation_status',
          { action: 'submit_task', client_request_id: turn.requestId }, turn.route?.target);
        if (!receipt || receipt.error && !receipt.state) throw Error(receipt?.error || 'channel_hub_response_missing');
        return await this.#accept(receipt, turn);
      } catch (error) {
        this.report('channel_turn_recovery_pending', error.message);
        return { pending: true };
      }
    }
    const contact = /^(?:请)?(?:联系|转告)\s*(.+?)[：:]\s*(.+)$/s.exec(turn.text ?? '');
    if (contact) return this.#contact(turn, contact[1], contact[2]);
    if (!turn.route) {
      let route;
      try { route = await routeChannelText(this.call, turn.text, this.state.route ?? this.binding, this.binding, turn.id); }
      catch (error) {
        turn.rejection = error.message;
        await this.save();
        await this.#inform(turn, '无法切换会话。' + turn.rejection);
        return { rejected: true };
      }
      if (route.switched) {
        this.state.route = route.binding;
        if (route.binding.generation) delete this.state.routes[routeId(route.binding)];
      }
      turn.route = route.binding;
      turn.prompt = route.prompt;
      await this.save();
    }
    if (!turn.prompt) {
      await this.#inform(turn, '已切换到 ' + [turn.route.target, turn.route.app].filter(Boolean).join(' · ') + '。');
      return { switched: true };
    }
    turn.submitted = true;
    await this.save();
    let receipt;
    try {
      receipt = await submitChannelTurn({
        call: this.call, channelId: this.channelId, binding: { ...turn.route, owner: this.binding.owner,
          new_task_approval_mode: this.binding.new_task_approval_mode },
        message: { sender: this.binding.owner, id: turn.id, text: turn.prompt },
        continuation: this.state.routes[routeId(turn.route)],
      });
    } catch (error) {
      this.report('channel_turn_unconfirmed', error.message);
      return { pending: true };
    }
    return this.#accept(receipt, turn);
  }

  async #contact(turn, name, body) {
    try {
      await this.#ensureMailbox();
      if (!this.#mailbox) throw Error('微信会话尚未登记可用的通信身份。');
      if (!turn.recipient) {
        const matches = new Set();
        let after;
        do {
          const page = await checked(this.call, 'list_agent_sessions', { ...this.#mailbox,
            ...(after && { after_agent_id: after }) });
          for (const agent of page.agents ?? [])
            if (agent.agent_id === name.trim() || agent.name === name.trim()) matches.add(agent.agent_id);
          after = page.next_after_agent_id;
        } while (after && matches.size < 2);
        if (matches.size !== 1) {
          await this.#inform(turn, '请提供唯一且当前可联系的 Agent 名称或 ID。');
          return { rejected: true };
        }
        [turn.recipient] = matches;
        await this.save();
      }
      await publishChannelNotice({ call: this.call, sender: this.#mailbox, recipient: turn.recipient,
        sourceId: turn.id, text: body });
    } catch (error) {
      if (['unknown_action','unsupported_tool_action','agent_session_not_found','agent_session_retired',
        'channel_mailbox_retired','channel_notice_too_long','principal_target_not_allowed'].includes(error.message)) {
        await this.#inform(turn, '当前无法联系该 Agent。' + error.message);
        return { rejected: true };
      }
      this.report('channel_contact_pending', error.message);
      return { pending: true };
    }
    await this.#inform(turn, '消息已存入目标 Agent 的收件箱。');
    return { accepted: true };
  }

  async #observe(task, event) {
    const view = await checked(this.call, 'get_task', { task_id: task.id, detail: true }, task.target);
    if (view.task_id !== task.id) throw Error('channel_task_identity_mismatch');
    if (terminal.has(view.state)) {
      const result = await checked(this.call, 'read_task_output', { task_id: task.id }, task.target);
      const output = result.output || view.output_preview?.preview || view.error || view.state;
      const id = 'task:' + task.id;
      await this.#deliver({ messageId: id, kind: 'task',
        text: view.state === 'COMPLETED' ? output : '[' + view.state + '] ' + output });
      this.state.tasks = this.state.tasks.filter(row => row !== task);
      this.state.completedTasks.push(task.id);
      if (this.state.completedTasks.length > 512) this.state.completedTasks.shift();
      await this.#forget(id);
    } else if ((event && attention.has(event.data.name) || !event) && view.pending) {
      const id = channelRequestId(this.channelId, 'attention', JSON.stringify([task.id, view.pending]));
      if (id === task.attention) return;
      await this.#deliver({ messageId: id, kind: 'task', text:
        '需要人工处理。任务 ID：' + task.id + (view.thread_id ? '。会话 ID：' + view.thread_id : '')
        + '。原生请求：' + JSON.stringify(view.pending)
        + '\n请在已授权 PWA 中打开对应会话，核对原生请求后再决定：\n' + pendingEntry(task.target, view) });
      task.attention = id;
      await this.#forget(id);
    }
  }

  async #clearOldSubscriptions() {
    for (const id of this.state.cleanup) {
      try {
        const result = await this.call('update_event_subscription', {
          op: 'unsubscribe', id, client_request_id: channelRequestId(this.channelId, 'cleanup', id),
        });
        if (result?.error && result.error !== 'subscription_not_found') throw Error(result.error);
        this.state.cleanup = this.state.cleanup.filter(value => value !== id);
        await this.save();
      } catch (error) { this.report('channel_unsubscribe_pending', error.message); }
    }
  }

  async #tasks() {
    await this.#clearOldSubscriptions();
    if (!this.state.tasks.length) return;
    const observe = async (task, event) => {
      try { await this.#observe(task, event); return true; }
      catch (error) {
        this.report('channel_task_delivery_pending', error.message);
        return false;
      }
    };
    let fallback = this.#watchAt <= Date.now();
    try {
      if (!this.state.subscription) {
        const generation = this.state.subscriptionEpoch ?? 'first';
        const result = await checked(this.call, 'update_event_subscription', {
          op: 'subscribe', replay: 'from_now', client_request_id: channelRequestId(this.channelId, 'task-feed', generation),
        });
        if (!result.id) throw Error('channel_subscription_missing');
        this.state.subscription = result.id;
        await this.save();
        fallback = true;
      }
      const id = this.state.subscription;
      const page = await this.call('pull_events', { id, wait_ms: 0 });
      if (page?.error === 'subscription_not_found') {
        delete this.state.subscription;
        this.state.subscriptionEpoch = randomUUID();
        await this.save();
        fallback = true;
      } else {
        if (page?.error || !Number.isSafeInteger(page?.cursor)) throw Error(page?.error || 'channel_event_page_missing');
        fallback ||= page.truncated;
        let ready = true;
        for (const event of page.events ?? []) {
          const task = this.state.tasks.find(row => row.id === event.data?.task_id
            && (!row.target || row.target === event.computer_id));
          if (task && (finalEvent.has(event.data.name) || attention.has(event.data.name)))
            ready = await observe(task, event) && ready;
        }
        if (ready) await checked(this.call, 'update_event_subscription', {
          op: 'ack', id, cursor: page.cursor,
          client_request_id: channelRequestId(this.channelId, 'ack', id + ':' + page.cursor),
        });
      }
    } catch (error) { this.report('channel_event_feed_pending', error.message); }
    if (fallback) {
      this.#watchAt = Date.now() + 15000;
      for (const task of this.state.tasks) await observe(task);
    }
  }

  async #ensureMailbox() {
    if (!this.binding.computer_id || this.#mailboxAt > Date.now()) return;
    if (!this.state.mailboxKey) {
      this.state.mailboxKey = randomBytes(32).toString('hex');
      await this.save();
    }
    if (!this.#mailbox) {
      this.#mailbox = await registerChannelMailbox({ call: this.call, channelId: this.channelId,
        computerId: this.binding.computer_id, platform: this.binding.platform || 'channel',
        name: this.binding.name || 'RA channel', sessionKey: this.state.mailboxKey,
        existingId: this.state.mailboxId, bootId: this.#boot });
      this.state.mailboxId = this.#mailbox.agent_id;
      await this.save();
      this.#inbox = new ChannelInbox({ call: this.call, mailbox: this.#mailbox, recipient: this.binding.owner,
        channelId: this.channelId, send: row => this.#deliver({ ...row, kind: 'mailbox' }),
        loadCursor: () => this.state.inboxCursor,
        saveCursor: async (cursor, id) => {
          this.state.inboxCursor = cursor;
          if (id) delete this.state.sent[id];
          await this.save();
        },
      });
    } else {
      const current = await checked(this.call, 'register_agent', { session_key: this.#mailbox.session_key,
        client_request_id: channelRequestId(this.channelId, 'presence', randomUUID()) });
      if (current.status === 'retired') {
        this.#mailbox = undefined;
        this.#inbox = undefined;
        throw Error('channel_mailbox_retired');
      }
    }
    this.#mailboxAt = Date.now() + 15 * 60 * 1000;
  }

  async #globalNotices() {
    if (!this.#mailbox || !this.#notices) return;
    const page = await this.call('pull_channel_notices', { ...this.#mailbox, cursor: this.state.noticeCursor });
    if (page?.error === 'unknown_action' || page?.error === 'unsupported_tool_action') {
      this.#notices = false;
      return;
    }
    if (page?.error || !Number.isSafeInteger(page?.cursor)) throw Error(page?.error || 'channel_notice_page_missing');
    if (page.truncated) {
      const id = 'notice-gap:' + this.state.noticeCursor;
      await this.#deliver({ messageId: id, kind: 'notice', text: '通知记录超过 Hub 保留范围。原任务结果仍可在 RA 中查阅。' });
      await this.#forget(id);
    }
    for (const notice of page.notices ?? []) {
      if (!Number.isSafeInteger(notice.cursor) || notice.cursor <= this.state.noticeCursor) continue;
      const id = 'notice:' + notice.id;
      const ownTask = notice.task_id && (this.state.completedTasks.includes(notice.task_id)
        || this.state.tasks.some(task => task.id === notice.task_id));
      if (!ownTask || notice.artifacts?.length) await this.#deliver({ messageId: id, kind: 'notice', text: notice.text });
      for (const [index, artifact] of (notice.artifacts ?? []).entries()) {
        const itemId = id + ':artifact:' + index;
        if (!this.state.artifacts.some(row => row.id === itemId)) this.state.artifacts.push({ id: itemId,
          noticeId: notice.id, cursor: notice.cursor, source: notice.computer_id, artifact, index });
      }
      this.state.noticeCursor = notice.cursor;
      await this.#forget(id);
    }
    this.state.noticeCursor = page.cursor;
    await this.save();
  }

  async #deliverArtifacts() {
    for (const item of this.state.artifacts.slice(0, 4)) {
      try {
        const page = await checked(this.call, 'pull_channel_notices', { ...this.#mailbox, cursor: item.cursor - 1 });
        const notice = page.notices?.find(row => row.id === item.noticeId);
        const authorized = notice?.artifacts?.[item.index];
        if (!authorized || authorized.path !== item.artifact.path || authorized.sha256 !== item.artifact.sha256) {
          this.state.artifacts = this.state.artifacts.filter(row => row !== item);
          await this.save();
          continue;
        }
        await this.#deliver({ messageId: item.id, kind: 'artifact', artifact: item.artifact, sourceComputer: item.source });
        this.state.artifacts = this.state.artifacts.filter(row => row !== item);
        await this.#forget(item.id);
      } catch (error) {
        this.state.artifacts = this.state.artifacts.filter(row => row !== item);
        this.state.artifacts.push(item);
        this.report('channel_artifact_pending', error.message);
      }
    }
  }

  pump() {
    this.#pump ??= this.#serial(async () => {
      await this.#advance().catch(error => this.report('channel_turn_pending', error.message));
      await this.#tasks();
      try { await this.#ensureMailbox(); }
      catch (error) {
        this.#mailboxAt = Date.now() + 60000;
        this.report('channel_mailbox_pending', error.message);
      }
      await this.#inbox?.drain().catch(error => this.report('channel_mailbox_delivery_pending', error.message));
      await this.#globalNotices().catch(error => this.report('channel_notice_pending', error.message));
      if (this.#mailbox) await this.#deliverArtifacts();
    }).finally(() => { this.#pump = undefined; });
    return this.#pump;
  }

  close() {
    return this.#serial(async () => {
      if (this.#mailbox) await checked(this.call, 'update_agent', { ...this.#mailbox, status: 'offline',
        client_request_id: channelRequestId(this.channelId, 'offline', this.#boot) });
    });
  }
}
