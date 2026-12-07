import { prepareAcpFusionQuestion } from '../../shared/acp-elicitation.mjs';
import { createAcpFusionToolObserver } from '../../shared/acp-fusion-tools.mjs';
import { fusionMcp } from '../../../fusion/mcp.mjs';
import { nativeSettingChoice } from '../../../agent/setting-feedback.mjs';
import { GROK_TRANSPORT, GROK_WINDOW } from './client.mjs';
import { createGrokDriver } from './driver.mjs';
import { grokAcp, grokBinding, grokProject } from './state.mjs';
import { grokUi } from './ui.mjs';

const identity = ref => ({ app: ref.app, threadId: ref.threadId, cwd: ref.projectPath, host: '',
  roots: [{ root: ref.projectPath, host: '' }] });
const same = (binding, ref) => binding.threadId === ref.threadId && binding.projectPath === ref.projectPath;
const userIds = rows => rows.filter(row => row.role === 'user' && row.nativeId).map(row => row.nativeId);
const settings = config => ({ model: config.model?.value || '', effort: config.effort?.value || '' });

export function createGrokFusion({ runtime = grokAcp, driver = createGrokDriver(runtime), mcp = fusionMcp } = {}) {
  const active = ref => {
    const turn = runtime.active.get(ref.threadId);
    return turn && same(turn.binding, ref) && runtime.owns(turn) ? turn : null;
  };
  const owned = ({ ref }, id) => {
    const turn = active(ref);
    if (!turn || turn.binding.deviceId !== ref.deviceId || turn.requestId !== id) throw Error('Grok 原生轮次已变化');
    return turn;
  };
  const observeTool = createAcpFusionToolObserver(runtime, {
    label: 'Grok',
    tools: turn => turn.rows.flatMap(row => row.tool ? [row.tool] : []),
    matches: (row, name) => {
      const meta = row._meta;
      return meta?.['x.ai/toolName'] === 'mcp__ra-fusion__' + name
        || meta?.serverName === 'ra-fusion' && meta.toolName === name;
    },
  });

  async function setSettings(ref, wanted) {
    const { config } = await driver.session.readHistory(ref);
    let effort = config.effort;
    if (wanted.model && wanted.model !== config.model?.value) {
      await driver.settings.updateSettings(ref, 'model', wanted.model);
      if (wanted.effort) effort = await driver.settings.readSettings(ref, 'effort');
    }
    if (!wanted.effort) return '';
    const choice = nativeSettingChoice('effort', effort?.items || [], wanted.effort);
    if (effort.value !== choice.value) await driver.settings.updateSettings(ref, 'effort', choice.value);
    return choice.value;
  }

  return {
    app: 'cursor', name: 'Cursor', kind: 'acp', transport: GROK_TRANSPORT, windowId: GROK_WINDOW,
    controller: true, worker: true, modelSource: 'Grok ACP configOptions', cleanupAction: 'close',
    async connected() { return (await runtime.probe()).available; },
    async prepareProject() {
      const status = await runtime.probe();
      if (!status.available) throw Error('Grok ACP 不可用：' + status.reason);
      if (status.capabilities?.mcpCapabilities?.http !== true) throw Error('此 Grok CLI 未声明支持会话级 HTTP MCP');
    },
    async models(root) {
      const cwd = await grokProject(root);
      const ref = await runtime.create(grokBinding('', cwd, ''));
      try {
        const { config } = await driver.session.readHistory(ref);
        return (config.model?.items || []).map(({ id, label }) => ({ id, label,
          efforts: (config.effort?.items || []).map(item => ({ id: item.id, label: item.label })) }));
      } finally { await driver.session.manageSession(ref, { action: 'close' }); }
    },
    resourceModels(allowSession) {
      return [...runtime.active.values(), ...runtime.fresh.values(), ...runtime.turns.values()]
        .filter(row => allowSession({ workspace: row.binding?.projectPath || row.cwd }))
        .flatMap(row => row.config?.model?.items || []);
    },
    async create(agent, _context, spec, run, creation) {
      const cwd = await grokProject(spec.root);
      let channel;
      try {
        if (spec.role === 'main') {
          await this.prepareProject();
          channel = await mcp.bind(creation, { tools: spec.tools, instructions: spec.instructions,
            identify() { throw Error('Grok 主控尚未启动轮次'); }, changed() {},
            recordConfig(config) { agent.commit(run, next => { next.main.creations.find(row => row.id === creation.id).mcp = config; }); },
          });
        }
        const { binding } = await driver.session.createSession(grokBinding('', cwd, ''), {
          mcpServers: channel ? [channel.config] : [], beforeCreate: spec.beforeCreate,
          onCreated: ref => spec.onCreated?.(ref.threadId, cwd),
        });
        return identity(binding);
      } finally { await channel?.close(); }
    },
    async open(binding, { archived = false } = {}) {
      const cwd = await grokProject(binding.project.root);
      const ref = grokBinding('fusion:' + binding.id, cwd, binding.threadId, 'fusion');
      try { await driver.session.readSession(ref); }
      catch (error) { if (!archived || error.code !== 'native_session_missing') throw error; }
      return { app: ref.app, backend: GROK_WINDOW, page: { id: GROK_WINDOW }, native: identity(ref), ref, role: binding.role };
    },
    async prepareTask(context, attempt, task) {
      if (task.access === 'read') throw Error('Grok ACP 未提供可验证的只读沙箱');
      await setSettings(context.ref, attempt);
      return attempt.id;
    },
    async submit(_agent, context, input, beforeSubmit) {
      const { ref, fusionMcp: channel } = context;
      if (context.role === 'main' && !channel) throw Error('Grok Fusion 主会话的 MCP 通道尚未就绪');
      const result = await driver.submission.send(ref, { mode: 'start', native: {
        requestId: input.requestId, content: [{ type: 'text', text: input.text }],
        mcpServers: channel ? [channel.config] : [],
        beforeSubmit() {
          if (channel && context.fusionMcp !== channel) throw Error('Grok Fusion 主控通道已改变');
          return beforeSubmit?.();
        },
      } });
      if (result.outcome === 'submitted') return { thread: ref.threadId, turnId: result.ids.nativeTurnId,
        messageId: result.ids.nativeMessageId };
    },
    async readTurn(_agent, { ref }, { id, generationId, attemptId } = {}) {
      const key = generationId || id || attemptId;
      const turn = key ? runtime.find(ref, key) : [...runtime.turns.values()].findLast(row =>
        same(row.binding, ref) && row.binding.deviceId === ref.deviceId && row.accepted);
      if (!turn?.accepted) {
        // Only a previously acknowledged generation can be settled as lost.
        // A successful load proves this exact session can be read again.
        // Do not infer completion from text, or mark a claimed session idle.
        if (!turn && generationId && (!id || id === generationId)
            && !runtime.turns.has(key) && !runtime.active.has(ref.threadId)) {
          const { rows } = await driver.session.readHistory(ref);
          return { threadId: ref.threadId, ids: userIds(rows), id: key, turnId: key, generationId: key,
            accepted: true, ended: true, completed: false, current: false, error: 'grok_acp_native_turn_lost' };
        }
        if (key) return { threadId: ref.threadId, ids: [] };
        const { rows } = await driver.session.readHistory(ref);
        return { threadId: ref.threadId, ids: userIds(rows) };
      }
      return { threadId: ref.threadId, ids: turn.userIds || userIds(turn.rows), id: turn.requestId,
        turnId: turn.requestId, generationId: turn.requestId, accepted: true, current: runtime.owns(turn),
        ended: Boolean(turn.finishedAt), completed: turn.state === 'completed', stopped: turn.state === 'cancelled',
        error: ['failed', 'unknown'].includes(turn.state) ? turn.reason : '',
        text: turn.output, user: turn.user, settings: settings(turn.config) };
    },
    async content(_agent, { ref }, history, before) {
      const data = await driver.session.readHistory(ref);
      if (history && before != null) {
        const index = data.rows.findIndex(row => (row.nativeId || row.id) === before);
        if (index < 0) throw Error('未找到 Grok 历史消息');
        data.rows = data.rows.slice(0, index);
      }
      const chat = grokUi.chat(ref, data, history ? null : active(ref), [], 80);
      if (chat.earlier) chat.before = chat.items[0]?.i;
      return chat;
    },
    async status(agent, context) {
      const chat = await this.content(agent, context);
      return { chat, state: { busy: chat.busy, waiting: chat.waiting, waitingText: chat.waitingText, ...chat.nativeInteraction } };
    },
    routingStatus({ ref }) {
      const turn = active(ref);
      return { busy: Boolean(turn), waiting: Boolean(turn?.pending.size) };
    },
    subscribe({ ref }, notify) { return driver.events.subscribe(binding => { if (same(binding, ref)) notify(); }); },
    async info(_agent, { ref, native }, field, id) {
      if (field === 'name') {
        const row = await driver.session.readSession(ref);
        return { exists: true, title: row.title, context: native, renameSupported: false };
      }
      if (field === 'settings' || field === 'routingSettings') return settings((await driver.session.readHistory(ref)).config);
      if (field === 'sendError') {
        const turn = runtime.find(ref, id);
        if (turn?.terminal && !turn.accepted && turn.state === 'failed')
          return { status: 'error', outcome: 'rejected', message: turn.reason };
      }
      return null;
    },
    action(_agent, { ref }, action, value) {
      if (!['model', 'effort'].includes(action)) throw Error('Grok ACP 尚未提供该原生操作');
      return driver.settings.updateSettings(ref, action, value);
    },
    stop(_agent, context, native) { return driver.control.cancel(context.ref, { turn: owned(context, native.turnId) }); },
    prepareInteraction(_agent, context, action, native) {
      if (action.kind !== 'codexRequest') return;
      return prepareAcpFusionQuestion(runtime, owned(context, native.turnId), context.ref, action);
    },
    interaction(_agent, context, action, native) {
      const turn = owned(context, native.turnId), item = String(action.item || '');
      if (!item.startsWith('permission:') || !['once', 'reject'].includes(action.actionId)) throw Error('Grok 原生审批已变化');
      return driver.control.approve(context.ref, { turn, requestId: item.slice(11), decision: action.actionId });
    },
    async bindController(agent, context, run, spec) {
      const binding = run.bindings.find(row => row.id === run.main.bindingId);
      if (!binding || context.role !== 'main' || context.ref.deviceId !== 'fusion:' + binding.id)
        throw Error('Grok Fusion 主会话身份不匹配');
      if (context.fusionMcp) return { profileReady: true };
      await this.prepareProject();
      context.fusionMcp = await mcp.bind(binding, { tools: spec.tools, instructions: spec.instructions,
        identify: args => observeTool(context.ref, args), changed: () => context.fusionChanged?.(),
        recordConfig: config => agent.commit(run, next => { next.bindings.find(row => row.id === binding.id).mcp = config; }),
      });
      try {
        const wanted = run.main;
        const effort = await setSettings(context.ref, wanted);
        if (effort && effort !== wanted.effort && run.main.bindingId === binding.id && run.main.effort === wanted.effort)
          agent.commit(run, next => { next.main.effort = effort; });
      }
      catch (error) { await this.unbindController(agent, context); throw error; }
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
      return { exists: Boolean(row), running: Boolean(active(ref)), context: native };
    },
    async cleanup(_agent, { ref }, action) {
      const result = await driver.session.manageSession(ref, { action });
      const { nativeCloseOutcome } = result;
      if (result.closed !== true || !['closed', 'notResident'].includes(nativeCloseOutcome))
        throw Error('Grok 原生会话未确认关闭');
      if (result.historyWasEmpty && nativeCloseOutcome === 'closed')
        return { confirmed: true, action: 'close', nativeCloseOutcome, historyPreserved: false, historyWasEmpty: true };
      const { rows } = await driver.session.readHistory(ref, { verifyHistory: true });
      if (!rows.length) throw Error('grok_acp_history_unverified');
      return { confirmed: true, action: 'close', nativeCloseOutcome, historyPreserved: true };
    },
  };
}

export const fusionGrok = createGrokFusion();
