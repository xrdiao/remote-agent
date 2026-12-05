import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { fusionMcp } from '../../fusion/mcp.mjs';
import { timing } from '../../task-timing.mjs';
import { DEVIN_ACP, DEVIN_ACP_WINDOW } from './acp/client.mjs';
import { createDevinAcpDriver } from './acp/driver.mjs';
import { devinAcp, devinAcpBinding, devinProject, devinReplayResult } from './acp/state.mjs';
import { devinAcpChat } from './acp/ui.mjs';

const entry = fileURLToPath(new URL('./acp/mcp-stdio.mjs', import.meta.url));
const toolName = tool => 'mcp__ra-fusion__' + tool;
const identity = (threadId, cwd) => ({ app: 'devin', threadId, cwd, host: '', roots: [{ root: cwd, host: '' }] });
const same = (left, right) => left?.binding.threadId === right.threadId && left.binding.projectPath === right.projectPath;
const userIds = rows => rows.filter(row => row.role === 'user' && row.nativeId).map(row => row.nativeId);
const pending = turn => Boolean(turn?.pending.size);
const nativeSettings = config => ({ model: config?.model?.value || '', effort: config?.effort?.value || '' });

function identifyTool(runtime, context, { tool, arguments: args }) {
  const { ref } = context, turn = runtime.active.get(ref.threadId);
  if (!same(turn, ref) || turn.binding.deviceId !== ref.deviceId || !runtime.owns(turn))
    throw Error('未核对到 Devin 主控的原生轮次');
  return new Promise((resolve, reject) => {
    const finish = (error, result) => {
      clearTimeout(timer);
      runtime.off('change', observe);
      if (error) reject(error); else resolve(result);
    };
    const observe = () => {
      if (!runtime.owns(turn)) return finish(Error('Devin 原生轮次已结束'));
      const matches = [...turn.tools.values()].filter(row => row._meta?.['cognition.ai/toolName'] === toolName(tool)
        && ['pending', 'in_progress'].includes(row.status) && isDeepStrictEqual(row.rawInput, args));
      if (matches.length > 1) return finish(Error('Devin 原生工具调用参数相同，无法确认归属'));
      const id = matches[0]?.toolCallId;
      if (turn.accepted && id) finish(null, { id, params: {
        threadId: ref.threadId, turnId: turn.requestId, callId: id, tool, arguments: args,
      } });
    };
    const timer = setTimeout(() => finish(Error('Devin 原生 MCP 调用未确认')), timing('fusion_tool_receipt'));
    runtime.on('change', observe);
    observe();
  });
}

export function createDevinFusion({ runtime = devinAcp, driver = createDevinAcpDriver(runtime), mcp = fusionMcp } = {}) {
  function running(ref) {
    const turn = runtime.active.get(ref.threadId);
    return same(turn, ref) && !turn.terminal ? turn : null;
  }

  async function start(context, input, beforeSubmit) {
    const { ref } = context, channel = context.fusionMcp;
    if (context.role === 'main' && !channel) throw Error('Devin Fusion 主会话的 MCP 通道尚未就绪');
    return driver.submission.send(ref, { mode: 'start', native: {
      ...input, mcpServers: channel ? [channel.stdio] : [],
      beforeSubmit() {
        if (channel && context.fusionMcp !== channel) throw Error('Devin Fusion 主控通道已改变');
        return beforeSubmit?.();
      },
    } });
  }

  return {
    app: 'devin', name: 'Devin', kind: 'backend', transport: DEVIN_ACP, windowId: DEVIN_ACP_WINDOW,
    controller: true, worker: true, modelSource: 'Devin ACP configOptions', cleanupAction: 'archive',
    async connected() { return (await runtime.probe()).available; },
    models: project => runtime.models(project),
    async prepareProject() {
      const status = await runtime.probe();
      if (!status.available) throw Error('Devin ACP 不可用：' + status.reason);
      if (status.capabilities?.mcpCapabilities?.stdio === false)
        throw Error('此 Devin CLI 不支持会话级 stdio MCP');
    },
    async create(_agent, _context, spec) {
      const cwd = await devinProject(spec.root);
      const { binding } = await driver.session.createSession(devinAcpBinding('', cwd, ''), {
        beforeCreate: spec.beforeCreate, onCreated: value => spec.onCreated?.(value.threadId, cwd),
      });
      return identity(binding.threadId, cwd);
    },
    async open(binding, { archived = false } = {}) {
      const cwd = await devinProject(binding.project.root);
      const ref = { ...devinAcpBinding('fusion:' + binding.id, cwd, binding.threadId), origin: 'fusion' };
      try { await driver.session.readSession(ref); }
      catch (error) { if (!archived || error.code !== 'native_session_missing') throw error; }
      return { app: 'devin', backend: DEVIN_ACP_WINDOW, page: { id: DEVIN_ACP_WINDOW }, role: binding.role,
        native: identity(ref.threadId, cwd), ref };
    },
    async prepareTask(context, attempt, task) {
      if (task.access === 'read') throw Error('Devin ACP 未提供可验证的只读沙箱');
      const { ref } = context, { config } = await driver.session.readHistory(ref);
      if (attempt.model && attempt.model !== config.model?.value) await driver.settings.updateSettings(ref, 'model', attempt.model);
      if (attempt.effort && attempt.effort !== config.effort?.value) await driver.settings.updateSettings(ref, 'effort', attempt.effort);
      return attempt.id;
    },
    async submit(_agent, context, input, beforeSubmit) {
      const result = await start(context, { requestId: input.requestId, content: [{ type: 'text', text: input.text }] }, beforeSubmit);
      if (result.outcome === 'submitted') return { thread: context.ref.threadId,
        turnId: result.ids.nativeTurnId, messageId: result.ids.nativeMessageId, generationId: result.ids.nativeTurnId };
    },
    async readTurn(_agent, context, { id, attemptId, generationId } = {}) {
      const { ref } = context;
      const key = generationId || id || attemptId;
      const possible = key ? runtime.find(ref, key) : [...runtime.turns.values()].findLast(row => same(row, ref)
        && row.binding.deviceId === ref.deviceId && row.accepted);
      const turn = possible?.binding.deviceId === ref.deviceId ? possible : null;
      const cached = turn?.userIds || (!key && !turn && context.userIds);
      const rows = cached ? [] : turn?.rows || running(ref)?.rows || (await driver.session.readHistory(ref)).rows;
      const ids = cached || userIds(rows);
      if (!turn?.accepted) {
        const replay = key && devinReplayResult(rows, key);
        return { threadId: ref.threadId, ids, ...(replay && { id: key, turnId: key, accepted: true }) };
      }
      return { threadId: ref.threadId, id: turn.requestId, ids, turnId: turn.requestId, generationId: turn.requestId,
        accepted: true, current: runtime.owns(turn), ended: !!turn.finishedAt, completed: turn.state === 'completed',
        stopped: turn.state === 'cancelled', error: ['failed', 'unknown'].includes(turn.state) ? turn.reason : '',
        user: turn.user, text: turn.output, settings: nativeSettings(turn.config) };
    },
    async content(_agent, { ref }, history, before) {
      const turn = running(ref), data = await driver.session.readHistory(ref);
      const count = 80;
      if (history && before != null) {
        const index = data.rows.findIndex(row => (row.nativeId || row.id) === before);
        if (index < 0) throw Error('未找到 Devin 历史消息');
        const chat = devinAcpChat(ref, { ...data, rows: data.rows.slice(0, index) }, null, [], count);
        if (chat.earlier) chat.before = chat.items[0]?.i;
        return chat;
      }
      const chat = devinAcpChat(ref, data, turn, [], count);
      if (chat.earlier) chat.before = chat.items[0]?.i;
      return chat;
    },
    async routingStatus({ ref }) {
      const turn = running(ref), row = await driver.session.readSession(ref);
      return { busy: Boolean(turn || row.held || row.busy), waiting: pending(turn) };
    },
    async status(agent, context) {
      const chat = await this.content(agent, context);
      return { chat, state: { busy: chat.busy, waiting: chat.waiting } };
    },
    subscribe({ ref }, notify) { return driver.events.subscribe(binding => {
      if (binding.threadId === ref.threadId && binding.projectPath === ref.projectPath) notify();
    }); },
    async info(_agent, { ref, native }, field) {
      if (field === 'name') return { exists: true, title: (await driver.session.readSession(ref)).title, context: native };
      if (field === 'settings' || field === 'routingSettings') return nativeSettings((await driver.session.readHistory(ref)).config);
      return null;
    },
    async action(_agent, { ref }, action, value) {
      if (action === 'rename') return runtime.changeSession(ref, action, value);
      if (['model', 'effort'].includes(action)) return driver.settings.updateSettings(ref, action, value);
      throw Error('Devin ACP 尚未提供该原生操作');
    },
    async stop(_agent, { ref }, native) {
      const turn = running(ref);
      if (!turn || turn.binding.deviceId !== ref.deviceId || turn.requestId !== native.turnId) throw Error('Devin 原生轮次已变化');
      await driver.control.cancel(ref, { turn });
    },
    async interaction(_agent, { ref }, action, native) {
      const turn = running(ref), item = String(action.item || '');
      if (!turn || turn.binding.deviceId !== ref.deviceId || turn.requestId !== native.turnId
          || !item.startsWith('permission:') || !['once', 'reject'].includes(action.actionId)) throw Error('Devin 原生审批已变化');
      return driver.control.approve(ref, { turn, requestId: item.slice(11), decision: action.actionId });
    },
    async bindController(agent, context, run, spec) {
      const binding = run.bindings.find(row => row.id === run.main.bindingId);
      if (!binding || context.role !== 'main' || context.ref.deviceId !== 'fusion:' + binding.id)
        throw Error('Devin Fusion 主会话身份不匹配');
      if (context.fusionMcp) return { profileReady: true };
      await this.prepareProject();
      const channel = await mcp.bind(binding, {
        tools: spec.tools, instructions: spec.instructions,
        identify: args => identifyTool(runtime, context, args), changed: () => context.fusionChanged?.(),
        recordConfig: config => agent.commit(run, next => { next.bindings.find(row => row.id === binding.id).mcp = config; }),
      });
      channel.stdio = { name: channel.config.name, command: process.execPath, args: [entry],
        env: [{ name: 'RA_DEVIN_FUSION_ENDPOINT', value: channel.config.url }] };
      context.fusionMcp = channel;
      try {
        const { config, rows } = await driver.session.readHistory(context.ref);
        context.userIds = userIds(rows);
        for (const kind of ['model', 'effort']) if (run.main[kind] && run.main[kind] !== config[kind]?.value)
          await driver.settings.updateSettings(context.ref, kind, run.main[kind]);
      } catch (error) {
        await this.unbindController(agent, context);
        throw error;
      }
      return { profileReady: true };
    },
    async unbindController(_agent, context) {
      const channel = context.fusionMcp;
      context.fusionMcp = null;
      await channel?.close();
    },
    toolRequests(_agent, { fusionMcp }) { return fusionMcp?.requests() || []; },
    replyTool(_agent, { fusionMcp }, request, result) { return fusionMcp.reply(request.id, result); },
    toolReplyReceipt() { return null; },
    async cleanupState(_agent, { ref, native }) {
      const row = await driver.session.readSession(ref).catch(error => {
        if (error.code === 'native_session_missing') return null;
        throw error;
      });
      return { exists: Boolean(row), archived: row?.archived, running: Boolean(row?.held || row?.busy || running(ref)), context: native };
    },
    cleanup(_agent, { ref }) { return runtime.changeSession(ref, 'archive'); },
  };
}

export const fusionDevinAcp = createDevinFusion();
