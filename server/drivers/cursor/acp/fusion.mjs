import { acpFusionTurn, acpUserMessageIds as userIds, createAcpFusionBridge, explicitAcpSettings,
  readAcpFusionSession, sameAcpSession } from '../../shared/acp-fusion-bridge.mjs';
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
const settings = config => ({ model: config.model?.value || '', effort: config.effort?.value || '' });

export function createGrokFusion({ runtime = grokAcp, driver = createGrokDriver(runtime), mcp = fusionMcp } = {}) {
  const active = ref => {
    const turn = runtime.active.get(ref.threadId);
    return turn && sameAcpSession(turn.binding, ref) && runtime.owns(turn) ? turn : null;
  };
  const owned = ({ ref }, id) => {
    const turn = active(ref);
    if (!turn || turn.binding.deviceId !== ref.deviceId || turn.requestId !== id) throw Error('Grok 原生轮次已变化');
    return turn;
  };
  const wrapped = row => Object.hasOwn(row._meta || {}, 'x.ai/tool') && typeof row.rawInput?.tool_name === 'string';
  const observeTool = createAcpFusionToolObserver(runtime, {
    label: 'Grok Build',
    tools: turn => turn.rows.flatMap(row => row.tool ? [row.tool] : []),
    matches: (row, name) => {
      const meta = row._meta;
      return meta?.['x.ai/toolName'] === 'mcp__ra-fusion__' + name
        || meta?.serverName === 'ra-fusion' && meta.toolName === name
        || wrapped(row) && row.rawInput.tool_name === 'ra-fusion__' + name;
    },
    argumentsOf(row) {
      if (!wrapped(row)) return row.rawInput;
      const input = row.rawInput.tool_input;
      if (typeof input !== 'string') return input;
      try { return JSON.parse(input); } catch { return null; }
    },
    pending: row => ['pending', 'in_progress'].includes(row.status) || wrapped(row) && row.status == null,
  });

  async function setSettings(ref, wanted) {
    wanted = explicitAcpSettings(wanted);
    if (!wanted.model && !wanted.effort) return '';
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
    app: 'cursor', name: 'Grok Build', kind: 'acp', transport: GROK_TRANSPORT, windowId: GROK_WINDOW,
    ...createAcpFusionBridge({ label: 'Grok Build', driver, runtime, mcp, observeTool, renderChat: grokUi.chat, active,
      transportConfig: channel => channel.config, hideHistoricalTurn: true,
      // A provisional session requires the same MCP config used by session/new.
      workerMcpReady: ({ ref }) => !runtime.fresh.get(ref.threadId)?.provisional,
      async initializeController(agent, context, run, binding) {
        const wanted = run.main;
        const effort = await setSettings(context.ref, wanted);
        if (effort && effort !== wanted.effort && run.main.bindingId === binding.id && run.main.effort === wanted.effort)
          agent.commit(run, next => { next.main.effort = effort; });
      },
    }),
    modelSource: 'Grok ACP configOptions',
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
        return (config.model?.items || []).map(({ id, label }) => ({ id, label, isDefault: id === config.model?.value,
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
    async readTurn(_agent, { ref }, { id, generationId, attemptId } = {}) {
      const key = generationId || id || attemptId;
      const turn = key ? runtime.find(ref, key) : [...runtime.turns.values()].findLast(row =>
        sameAcpSession(row.binding, ref) && row.binding.deviceId === ref.deviceId && row.accepted);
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
      return acpFusionTurn(runtime, ref, turn, turn.userIds || userIds(turn.rows), settings(turn.config));
    },
    routingStatus({ ref }) {
      const turn = active(ref);
      return { busy: Boolean(turn), waiting: Boolean(turn?.pending.size) };
    },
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
    async cleanupState(_agent, { ref, native }) {
      const row = await readAcpFusionSession(driver, ref);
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
