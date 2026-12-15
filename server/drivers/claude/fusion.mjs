import { timing } from '../../task-timing.mjs';
import { isDeepStrictEqual } from 'node:util';
import { sdkToolServer } from './sdk-tool-server.mjs';
import { FUSION_READ_TOOL } from '../../fusion/contract.mjs';
import { claudeCode, claudeDirectory } from './state.mjs';
import { claudeDriver } from './driver.mjs';
import { claudeChat, conversationRows } from './chat.mjs';
import { matchesUser, UUID } from './protocol.mjs';
import { transcriptRows } from './transcript.mjs';

const app = 'claude';
const transport = 'claude:agent-sdk';
const identity = (threadId, cwd, reserved = false) => ({ app, threadId, cwd, host: '', roots: [{ root: cwd, host: '' }], reserved });
const fusionRef = (binding, cwd) => ({ app, transportId: transport, threadId: binding.threadId, projectPath: cwd, deviceId: 'fusion:' + binding.id });
const owns = (ref, turn) => turn?.binding.deviceId === ref.deviceId
  && (turn.taskId === turn.messageId || turn.fusion && !turn.taskId) ? turn : null;
const current = ref => owns(ref, claudeCode.viewing(ref));
const toolName = name => 'mcp__ra-fusion__' + name;

function controllerChannel(context, tools, instructions, invoke) {
  const pending = new Map(), claimed = new Set();
  let closed = false;
  const catalog = tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations }));
  const config = sdkToolServer({ name: 'ra-fusion', tools: catalog, instructions }, async (params, signal) => {
    if (closed || !tools.some(tool => tool.name === params.name)) throw new Error('Fusion 原生工具通道不可用');
    const native = await identify(context, { tool: params.name, arguments: params.arguments });
    signal.throwIfAborted();
    if (closed || claimed.has(native.id)) throw new Error('该 Fusion 工具调用已结束或已认领');
    claimed.add(native.id);
    if (invoke) return invoke(native.params, signal);
    const reply = Promise.withResolvers();
    pending.set(native.id, { native, reply });
    const abort = () => reply.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      context.fusionChanged?.();
      return await reply.promise;
    } finally {
      signal.removeEventListener('abort', abort);
      pending.delete(native.id);
    }
  });
  return {
    config,
    requests: () => [...pending.values()].map(row => row.native),
    reply(id, result) {
      const request = pending.get(id);
      if (!request) throw new Error('原生 MCP 请求已结束，未回复其他请求');
      pending.delete(id);
      request.reply.resolve({ content: result.contentItems.map(item => ({ type: 'text', text: item.text })), isError: !result.success });
    },
    async close() {
      closed = true;
      for (const { reply } of pending.values()) reply.reject(new Error('Fusion 原生工具通道已关闭'));
      await config.instance.close();
    },
  };
}

function identify(context, { tool, arguments: input }) {
  const turn = current(context.ref);
  if (!turn?.accepted) throw Error('未核对到 Claude 主控的原生轮次');
  return new Promise((resolve, reject) => {
    const finish = (error, value) => {
      clearTimeout(timer);
      stop();
      if (error) reject(error); else resolve(value);
    };
    const read = () => {
      if (current(context.ref) !== turn) return finish(Error('Claude 主控工具请求已离开原生轮次'));
      const rows = turn.live.filter(row => row.role === 'assistant' && turn.transcriptIds.has(row.id));
      const matching = rows.flatMap(row => row.content).filter(block => block.type === 'tool_use'
        && block.name === toolName(tool) && isDeepStrictEqual(block.input, input));
      if (matching.length > 1) return finish(Error('Claude 主控有多个同参数原生工具调用'));
      if (matching.length === 1 && matching[0].id) finish(null, { id: matching[0].id, params: {
        threadId: context.ref.threadId, turnId: turn.messageId, callId: matching[0].id, tool, arguments: input,
      } });
    };
    const stop = claudeDriver.events.watchView(binding => {
      if (binding.deviceId === context.ref.deviceId && binding.threadId === context.ref.threadId) queueMicrotask(read);
    });
    const timer = setTimeout(() => finish(Error('Claude 主控原生工具调用未确认')), timing('fusion_tool_receipt'));
    read();
  });
}
const receipt = (ref, id, result, history, current) => ({
  threadId: ref.threadId, id, ids: history.filter(row => row.type === 'user').map(row => row.uuid),
  turnId: id, generationId: id, current, accepted: true,
  ended: !!result.resultId || result.closedByRelay === true || result.state === 'failed' && !!result.error,
  completed: result.state === 'completed' && !!result.resultId,
  stopped: result.state === 'cancelled' && (!!result.resultId || result.closedByRelay === true),
  text: result.output || '', error: result.state === 'failed' ? result.error || result.reason || 'Claude failed' : '',
});

export const fusionClaude = {
  app, name: 'Claude', kind: 'sdk', transport, windowId: app, worker: true, controller: true, toolReceiptSource: 'claude-sdk-history',
  modelSource: 'Claude Code SDK', cleanupAction: 'archive',
  async connected() {
    const result = await claudeDriver.runtime.probe();
    return !!result.sdk && !result.executable?.reason && result.auth?.state !== 'unavailable';
  },
  async models(directory) {
    const { models } = await claudeDriver.runtime.metadata(directory);
    return models.map(row => ({ id: row.value, label: row.displayName || row.value, efforts: row.supportedEffortLevels || [] }));
  },
  explicitResourceModels() { return this.models(process.cwd()); },
  resourceModels(allowSession) {
    return claudeCode.cachedResourceModels(allowSession).map(row => ({ id: row.value, label: row.displayName }));
  },
  async create(_agent, _context, spec) {
    const root = await claudeDirectory(spec.root);
    await claudeDriver.runtime.requireRuntime();
    // Main creation supplies its durable creation ID. Worker creation may already have an exact session UUID.
    const threadId = spec.threadId ?? spec.requestId;
    if (!UUID.test(threadId)) throw new Error('缺少 Claude Fusion 原生会话 UUID');
    const native = identity(threadId, root, true);
    await claudeDriver.session.createSession({ app, transportId: transport, threadId: native.threadId, projectPath: root }, {
      requireVacant: false, beforeCreate: spec.beforeCreate, onCreated: () => spec.onCreated?.(native.threadId, root),
    });
    return native;
  },
  async open(binding, { archived = false, routingOnly = false } = {}) {
    const cwd = await claudeDirectory(binding.project.root);
    if (binding.project.host || !binding.id || !UUID.test(binding.threadId)) throw new Error('Claude Fusion 项目或会话归属不符');
    const ref = fusionRef(binding, cwd);
    const reserved = binding.nativeProject?.reserved === true;
    const info = await claudeDriver.session.readSession(ref, { newSession: reserved, allowArchived: archived });
    return { app, backend: app, page: { id: app }, native: identity(ref.threadId, cwd, !info && reserved),
      ref, archived: !!info?.archived, routingOnly };
  },
  loadContext(context) { context.routingOnly = false; },
  async routingStatus({ ref }) {
    const turn = current(ref);
    const owner = await claudeCode.nativeOwner(ref);
    return { busy: owner.state !== 'clear' || claudeCode.busy(ref.threadId), waiting: !!turn?.snapshot().pending };
  },
  async prepareTask(context, attempt, task) {
    if (!UUID.test(attempt.id)) throw new Error('Claude Fusion attempt 缺少原生消息 UUID');
    context.model = attempt.model;
    context.effort = attempt.effort === 'default' ? '' : attempt.effort;
    context.readOnly = task.access === 'read';
    context.created = context.native.reserved && attempt.sessionRoute === 'created';
    const models = await this.models(context.ref.projectPath);
    const model = models.find(row => row.id === context.model);
    if (!model || context.effort && !model.efforts.includes(context.effort))
      throw new Error('Claude 未提供所选 Fusion 模型或思考强度');
    return attempt.id;
  },
  async submit(_agent, context, value, beforeSubmit) {
    const { ref, model, effort, created, readOnly, controller, workerCollaboration } = context;
    const id = value.requestId;
    if (value.messageId && value.messageId !== id || !UUID.test(id)) throw new Error('Claude Fusion 提交 UUID 不匹配');
    const { nativeResult: turn } = await claudeDriver.submission.send(ref, {
      mode: 'start',
      native: {
        requestId: id, messageId: id, taskId: id, prompt: value.text,
        model: model === 'default' ? '' : model, effort, created: created || !!controller && context.native.reserved,
        beforeSubmit, ...(controller ? { controller } : { worker: { readOnly, collaboration: workerCollaboration } }),
      },
    });
    if ((await claudeDriver.submission.readReceipt(turn, timing('claude_ack'))).outcome === 'submitted') {
      context.native.reserved = false;
      return { thread: ref.threadId, turnId: id, messageId: id };
    }
  },
  async readTurn(_agent, { ref, native }, { id = '', attemptId = '', generationId = '' } = {}) {
    id ||= attemptId;
    const live = current(ref), latest = owns(ref, claudeCode.latest(ref));
    // Claude Fusion submits the same UUID as task ID and native message ID.
    // Main-controller stop and recovery supply the recorded native message ID.
    const exact = id && (!attemptId || id === attemptId) && (!generationId || id === generationId);
    const turn = id ? exact && (owns(ref, claudeCode.find(ref, id)) || claudeCode.find(ref, id, id)) : live || latest;
    const history = native.reserved && !live && !latest && !id ? [] : await claudeDriver.session.readHistory(ref).catch(error => {
      if (error.code === 'native_session_missing') return [];
      throw error;
    });
    if (turn?.accepted && (!generationId || generationId === turn.messageId)) {
      // The exact SDK result can arrive before the iterator and transcript finish draining.
      // A Fusion observer must see that result as soon as the turn is no longer current.
      const final = turn.finished;
      const result = (final?.resultId || final?.closedByRelay) && ['completed', 'failed', 'cancelled'].includes(final.state) ? final : turn.snapshot();
      return receipt(ref, turn.messageId, result, history, !final && live === turn);
    }
    if (exact) {
      const recovered = await claudeCode.recover(ref, id, id);
      if (recovered) return receipt(ref, id, recovered, history, false);
      if (history.some(row => matchesUser(row, ref.threadId, id)))
        return receipt(ref, id, {}, history, false);
    }
    return { threadId: ref.threadId, ids: history.filter(row => row.type === 'user').map(row => row.uuid) };
  },
  observeNativeAgents(binding, turnIds) {
    const ref = fusionRef(binding, binding.project.root);
    const observations = new Map();
    for (const id of turnIds) {
      const turn = claudeCode.find(ref, id, id);
      if (turn?.accepted && turn.nativeAgents)
        observations.set(id, [...turn.nativeAgents.values()].map(({ run_id: _run, ...agent }) => agent));
    }
    return observations;
  },
  workerTools(context, _run, _attemptId, spec) {
    const channel = controllerChannel(context, spec.tools, spec.instructions, spec.invoke);
    context.workerCollaboration = { servers: { 'ra-fusion': channel.config },
      names: spec.tools.map(({ name }) => toolName(name)), instructions: spec.instructions };
    return async () => {
      context.workerCollaboration = null;
      await channel.close();
    };
  },
  async bindController(_agent, context, _run, spec) {
    const tools = [...spec.tools, FUSION_READ_TOOL];
    // The protected CLI can have a different loopback from the relay. Use
    // the Agent SDK control stream for the workbench's scoped MCP channel.
    context.fusionMcp = controllerChannel(context, tools, spec.instructions);
    context.controller = { servers: { 'ra-fusion': context.fusionMcp.config }, names: tools.map(row => row.name),
      instructions: spec.instructions };
    return { profileReady: true };
  },
  async unbindController(_agent, context) {
    await context.fusionMcp?.close();
    context.fusionMcp = null;
    context.controller = null;
  },
  toolRequests(_agent, context) { return context.fusionMcp.requests(); },
  replyTool(_agent, context, request, result) { return context.fusionMcp.reply(request.id, result); },
  async toolReplyReceipt(_agent, { ref }, { native, nativeReceipt }) {
    if (nativeReceipt.transport !== 'mcp' || native.threadId !== ref.threadId) return null;
    const rows = await claudeDriver.session.readHistory(ref);
    const anchor = rows.findIndex(row => matchesUser(row, ref.threadId, native.turnId));
    if (anchor < 0) return null;
    let call;
    for (const row of rows.slice(anchor + 1)) {
      const content = row.message?.content;
      if (row.type === 'user' && matchesUser(row, ref.threadId, row.uuid)) break;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (row.type === 'assistant' && block.type === 'tool_use' && block.id === native.callId
            && block.name === toolName(nativeReceipt.tool)) call = block;
        if (row.type === 'user' && block.type === 'tool_result' && block.tool_use_id === call?.id) {
          const chunks = typeof block.content === 'string' ? [{ type: 'text', text: block.content }] : block.content;
          if (!Array.isArray(chunks) || chunks.some(item => item.type !== 'text' || typeof item.text !== 'string')) return null;
          return { source: this.toolReceiptSource, status: 'consumed', host: '', threadId: ref.threadId,
            turnId: native.turnId, callId: call.id, tool: nativeReceipt.tool, arguments: call.input,
            result: { success: block.is_error !== true, contentItems: chunks.map(item => ({ type: 'inputText', text: item.text })) } };
        }
      }
    }
    return null;
  },
  async action(_agent, context, action, value) {
    if (action === 'model' || action === 'effort') {
      const models = await this.models(context.ref.projectPath);
      if (action === 'model') {
        if (!models.some(row => row.id === value)) throw Error('Claude 模型不可用');
        context.model = value;
      } else {
        const model = models.find(row => row.id === (context.model || 'default'));
        if (value && value !== 'default' && !model?.efforts.includes(value)) throw Error('Claude 思考强度不可用');
        context.effort = value === 'default' ? '' : value;
      }
      return;
    }
    if (action === 'rename') {
      try { await claudeDriver.session.manageSession(context.ref, { action, title: value }); }
      catch (error) {
        if (error.outcomeUnknown) throw Error('Claude 重命名未确认', { cause: error });
        throw error;
      }
      return { confirmed: true, title: value };
    }
    throw Error('Claude Fusion 操作未提供');
  },
  subscribe({ ref }, changed) {
    return claudeDriver.events.subscribe(binding => {
      if (binding.deviceId === ref.deviceId && binding.threadId === ref.threadId && binding.projectPath === ref.projectPath) changed();
    });
  },
  async info(_agent, context, field) {
    if (field === 'sendError' || field === 'routingSettings') return null;
    if (field === 'name') {
      const info = await claudeDriver.session.readSession(context.ref, { newSession: context.native.reserved });
      return { exists: !!info, reserved: !info && context.native.reserved, title: info?.customTitle, context: context.native };
    }
    const chat = await this.content(null, context);
    return { model: context.model || chat.model, effort: context.effort || chat.effort, usage: chat.context,
      usageBasis: 'Claude Code 会话上下文' };
  },
  async content(_agent, { ref, native }, history, before) {
    const turn = current(ref);
    const rows = conversationRows(transcriptRows(native.reserved && !turn && !owns(ref, claudeCode.latest(ref)) ? [] : await claudeDriver.session.readHistory(ref)), turn);
    const end = before == null ? rows.length : rows.findIndex(row => row.id === before);
    if (end < 0) throw new Error('没有找到 Claude 历史位置');
    const start = Math.max(0, end - 80);
    return { ...claudeChat(ref, rows.slice(start, end), { tools: new Set(), turn }), earlier: start > 0, before: rows[start]?.id };
  },
  async status(_agent, context) {
    const chat = await this.content(null, context);
    const pending = current(context.ref)?.snapshot().pending;
    return { chat, state: { waiting: pending?.id || '', waitingText: chat.waitingText, busy: chat.busy } };
  },
  async stop(_agent, { ref }, native) {
    const turn = current(ref);
    if (!turn || native.messageId !== turn.messageId || native.turnId !== turn.messageId || (await claudeDriver.control.cancel(ref, { turn })).outcome !== 'submitted')
      throw new Error('Claude 未确认停止该原生轮次');
  },
  async interaction(_agent, { ref }, action, native) {
    const turn = current(ref);
    if (!turn || native.messageId !== turn.messageId || native.turnId !== turn.messageId) throw new Error('Claude 原生轮次不匹配');
    const question = action.kind === 'opencodeQuestion';
    if (!question && (action.kind !== 'button' || !['once', 'reject'].includes(action.actionId)))
      throw new Error('未知的 Claude 原生交互');
    const id = question ? action.id : String(action.item).replace(/^permission:/, '');
    const respond = question ? claudeDriver.control.answerQuestion : claudeDriver.control.approve;
    const decision = question ? action.reject ? 'reject' : 'once' : action.actionId;
    const result = await respond(ref, { turn, requestId: id, decision, answers: action.answers });
    if (result.outcome !== 'submitted') throw new Error('Claude 原生交互回执待确认');
  },
  async cleanupState(_agent, { ref, native }) {
    const info = await claudeDriver.session.readSession(ref, { newSession: true, allowArchived: true });
    return { exists: !!info, archived: info?.archived === true, context: native,
      running: !!info && !info.archived && (await this.routingStatus({ ref })).busy };
  },
  async cleanup(_agent, { ref }) {
    try { await claudeDriver.session.manageSession(ref, { action: 'archive' }); }
    catch (error) {
      if (error.outcomeUnknown) throw Error('Claude 归档未确认', { cause: error });
      throw error;
    }
    return { confirmed: true, action: 'archive' };
  },
};
