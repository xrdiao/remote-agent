import { openCode } from './state.mjs';
import { createMessageID } from './client.mjs';
import { openCodeBinding, openCodeDriver } from './driver.mjs';
import { readScope } from '../../read-scope.mjs';
import { localFilePath, samePath } from '../../../lib/platform.mjs';

const windowId = 'opencode';
const identity = session => ({ app: windowId, threadId: session.id, host: '', cwd: localFilePath(session.directory),
  roots: [{ root: localFilePath(session.directory), host: '' }] });
const bindingOf = ({ native }) => openCodeBinding(native.threadId, native.cwd);

export const fusionOpenCode = {
  app: windowId, name: 'OpenCode', kind: 'api', transport: 'opencode:api', controller: false, worker: true, windowId,
  async connected() {
    return openCodeDriver.runtime.probe(AbortSignal.timeout(2500));
  },
  async models(directory) {
    const { providers } = await openCodeDriver.runtime.listProviders(directory, { signal: AbortSignal.timeout(8000) });
    return providers.flatMap(provider => Object.values(provider.models).filter(model => model.status !== 'deprecated')
      .map(model => {
        const variants = Object.keys(model.variants || {});
        return { id: `${provider.id}/${model.id}`, label: `${provider.name} / ${model.name}`,
          efforts: variants.length ? [...new Set(['default', ...variants])] : [] };
      }));
  },
  resourceModels() {
    return openCode.connected ? [...openCode.models.entries()].map(([id, row]) => ({ id, label: row.label || row.name })) : [];
  },
  async open(binding, { archived = false, routingOnly = false } = {}) {
    await openCode.connect();
    const session = await openCodeDriver.session.readSession(openCodeBinding(binding.threadId, binding.project.root));
    if (session.id !== binding.threadId || !samePath(session.directory, binding.project.root))
      throw new Error('OpenCode 原生子会话身份或项目不一致');
    const native = identity(session);
    if (session.time.archived && !archived) throw new Error('OpenCode 原生子会话已归档');
    const context = { app: windowId, backend: windowId, page: { id: windowId }, native, archived: !!session.time.archived, routingOnly };
    if (!context.archived) {
      openCode.sessions.set(session.id, { ...session, directory: native.cwd });
      if (!routingOnly) await this.loadContext(context);
    }
    return context;
  },
  async loadContext(context) {
    await openCode.loadMessages(context.native.threadId);
    context.routingOnly = false;
  },
  async create(_agent, _context, spec) {
    await openCode.connect();
    await spec.beforeCreate?.();
    const { nativeResult } = await openCodeDriver.session.createSession(openCodeBinding('', spec.root), {
      body: { title: spec.title }, onCreated: session => spec.onCreated?.(session.id, session.directory), signal: readScope.getStore(),
    });
    return identity(nativeResult);
  },
  async routingStatus(context) {
    const id = context.native.threadId;
    const statuses = await openCodeDriver.session.readStatus(context.native.cwd);
    return { busy: !!statuses[id] && statuses[id].type !== 'idle',
      waiting: [...openCode.questions.values(), ...openCode.permissions.values()].some(row => row.sessionID === id) };
  },
  async prepareTask(context, attempt, task) {
    const denied = ['task', 'worktree_create', 'worktree_delete', ...(task.access === 'read' ? ['edit', 'bash'] : [])];
    await openCodeDriver.settings.setPermissionRules(bindingOf(context),
      denied.map(permission => ({ permission, pattern: '*', action: 'deny' })));
    context.model = attempt.model;
    context.effort = attempt.effort;
    if (attempt.sessionRoute === 'created')
      await openCodeDriver.settings.updateSettings(bindingOf(context), 'model',
        { key: attempt.model, variant: attempt.effort === 'default' ? '' : attempt.effort }, { initial: true });
    return createMessageID();
  },
  info(_agent, context, catalog) {
    if (catalog === 'sendError') return null;
    const id = context.native.threadId;
    if (catalog === 'routingSettings') {
      const selected = openCode.confirmedSelection(id);
      return selected && { model: selected.key, effort: selected.variant };
    }
    const selected = openCode.selection(id);
    return { model: context.model || selected.key, effort: context.effort ?? selected.variant,
      usage: openCode.context(id), usageBasis: 'OpenCode 原生会话用量' };
  },
  async readTurn(_agent, context, { id = '' } = {}) {
    const threadId = context.native.threadId;
    const rows = openCode.messageRows(threadId);
    const users = rows.filter(row => row.info.role === 'user');
    const latest = users.at(-1), user = id ? users.find(row => row.info.id === id) : latest;
    const ids = users.map(row => row.info.id);
    if (!user) return { threadId, ids };
    const answer = rows.findLast(row => row.info.role === 'assistant' && row.info.parentID === user.info.id);
    const current = user === latest;
    const status = current ? openCode.statuses.get(threadId) : null;
    const error = answer?.info.error?.data?.message || answer?.info.error?.name || status?.error;
    const text = [...answer?.parts.values() || []].filter(part => part.type === 'text' && !part.synthetic).map(part => part.text).join('\n');
    const idle = !status || status.type === 'idle';
    const ended = idle && (!!error || !!answer?.info.time?.completed && answer.info.finish !== 'tool-calls');
    return { threadId, ids, id: user.info.id, turnId: user.info.id, current, accepted: true, ended,
      completed: ended && !error && !!text.trim(),
      stopped: ended && answer?.info.error?.name === 'MessageAbortedError' && answer.info.error.data?.message === 'Aborted', text, error };
  },
  async action(_agent, context, action, value) {
    if (action === 'stop') return (await openCodeDriver.control.cancel(bindingOf(context), {}, { response: false })).nativeResult;
    if (action !== 'send') throw new Error('OpenCode 不支持该子任务操作');
    const separator = context.model.indexOf('/');
    const model = { providerID: context.model.slice(0, separator), modelID: context.model.slice(separator + 1) };
    return (await openCodeDriver.submission.send(bindingOf(context), {
      mode: 'start', messageId: value.messageId, model, variant: context.effort === 'default' ? '' : context.effort,
      parts: [{ type: 'text', text: value.text }],
    })).nativeResult;
  },
  async submit(agent, context, value, beforeSubmit) {
    await beforeSubmit();
    return this.action(agent, context, 'send', value);
  },
  stop(agent, context) { return this.action(agent, context, 'stop'); },
  subscribe(context, changed) {
    return openCodeDriver.events.subscribe(id => {
      if (!openCode.connected) changed(new Error(openCode.error || 'OpenCode 事件连接已关闭'));
      else if (!id || id === context.native.threadId) changed();
    });
  },
  async content(_agent, context, history, before) {
    const id = context.native.threadId;
    let all = openCode.messageRows(id);
    let end = before == null ? all.length : all.findIndex(row => row.info.id === before);
    if (end < 0) throw new Error('没有找到所选 OpenCode 历史位置');
    const cursor = openCode.historyPages.get(id)?.before;
    if (history && before != null && end < 80 && cursor) {
      await openCode.loadMessages(id, cursor);
      all = openCode.messageRows(id);
      end = all.findIndex(row => row.info.id === before);
    }
    const start = Math.max(0, end - 80);
    const chat = openCode.chat(id, { rows: all.slice(start, end), children: false });
    Object.assign(chat, { earlier: start > 0 || !!openCode.historyPages.get(id)?.before, before: all[start]?.info.id });
    return chat;
  },
  async status(_agent, context) {
    const chat = await this.content(null, context);
    const question = chat.items.find(row => row.k === 'opencodeQuestion');
    const permission = chat.items.find(row => row.i.startsWith('permission:'));
    return { chat, state: { waiting: question?.requestID || (permission && `${permission.i}:${permission.b.join('/')}`) || '',
      waitingText: chat.waitingText } };
  },
  async interaction(_agent, context, action, native) {
    const { threadId } = context.native;
    const question = action.kind === 'opencodeQuestion';
    const id = question ? action.id : String(action.item).slice('permission:'.length);
    const pending = (question ? openCode.questions : openCode.permissions).get(id);
    if (pending?.sessionID !== threadId || (await this.readTurn(null, context)).turnId !== native.turnId)
      throw new Error('OpenCode 原生交互已处理或不属于此子任务');
    if (!question && (action.kind !== 'button' || !['once', 'reject'].includes(action.actionId)))
      throw new Error('未知的 OpenCode 审批操作');
    const decision = question ? action.reject ? 'reject' : 'once' : action.actionId;
    const respond = question ? openCodeDriver.control.answerQuestion : openCodeDriver.control.approve;
    const receipt = await respond(bindingOf(context), { id, decision, answers: action.answers });
    if (receipt.outcome !== 'submitted') throw new Error('OpenCode 原生交互回执待确认');
    return receipt.nativeResult;
  },
  cleanupState(_agent, context) {
    return { exists: true, archived: context.archived, context: context.native, running: !context.archived
      && ['busy', 'retry'].includes(openCode.statuses.get(context.native.threadId)?.type) };
  },
  async cleanup(_agent, context) {
    if (!context.archived) await openCodeDriver.session.manageSession(bindingOf(context), { action: 'archive' }, { signal: readScope.getStore() });
    return { confirmed: true, action: 'archive' };
  },
};
