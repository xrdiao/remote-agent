import { acpFusionTurn, acpUserMessageIds as userIds, createAcpFusionBridge, explicitAcpSettings,
  readAcpFusionSession, sameAcpSession } from '../shared/acp-fusion-bridge.mjs';
import { prepareAcpFusionQuestion } from '../shared/acp-elicitation.mjs';
import { fileURLToPath } from 'node:url';
import { createAcpFusionToolObserver } from '../shared/acp-fusion-tools.mjs';
import { fusionMcp } from '../../fusion/mcp.mjs';
import { DEVIN_ACP, DEVIN_ACP_WINDOW } from './acp/client.mjs';
import { createDevinAcpDriver } from './acp/driver.mjs';
import { devinAcp, devinAcpBinding, devinProject, devinReplayResult } from './acp/state.mjs';
import { devinAcpChat } from './acp/ui.mjs';

const entry = fileURLToPath(new URL('./acp/mcp-stdio.mjs', import.meta.url));
const stdioConfig = channel => ({ name: channel.config.name, command: process.execPath, args: [entry],
  env: [{ name: 'RA_DEVIN_FUSION_ENDPOINT', value: channel.config.url }] });
const toolName = tool => 'mcp__ra-fusion__' + tool;
const identity = (threadId, cwd) => ({ app: 'devin', threadId, cwd, host: '', roots: [{ root: cwd, host: '' }] });
const pending = turn => Boolean(turn?.pending.size);
const nativeSettings = config => ({ model: config?.model?.value || '', effort: config?.effort?.value || '' });

export function createDevinFusion({ runtime = devinAcp, driver = createDevinAcpDriver(runtime), mcp = fusionMcp } = {}) {
  const observeTool = createAcpFusionToolObserver(runtime, {
    label: 'Devin', tools: turn => [...turn.tools.values()],
    matches: (row, tool) => row._meta?.['cognition.ai/toolName'] === toolName(tool),
    pending: row => row.status == null || ['pending', 'in_progress'].includes(row.status),
  });

  function running(ref) {
    const turn = runtime.active.get(ref.threadId);
    return turn && sameAcpSession(turn.binding, ref) && !turn.terminal ? turn : null;
  }

  return {
    app: 'devin', name: 'Devin', kind: 'backend', transport: DEVIN_ACP, windowId: DEVIN_ACP_WINDOW,
    ...createAcpFusionBridge({ label: 'Devin', driver, runtime, mcp, observeTool, renderChat: devinAcpChat, active: running,
      transportConfig: channel => channel.stdio, generationId: true,
      configureChannel(channel) {
        channel.stdio = stdioConfig(channel);
      },
      async initializeController(_agent, context, run) {
        const { config, rows } = await driver.session.readHistory(context.ref);
        context.userIds = userIds(rows);
        const wanted = explicitAcpSettings(run.main);
        for (const kind of ['model', 'effort']) if (wanted[kind] && wanted[kind] !== config[kind]?.value)
          await driver.settings.updateSettings(context.ref, kind, wanted[kind]);
      },
    }),
    modelSource: 'Devin ACP configOptions',
    models: project => runtime.models(project),
    resourceModels(allowSession) {
      return [...runtime.turns.values()].filter(row => allowSession({ workspace: row.binding.projectPath }))
        .flatMap(row => row.config?.model?.items || []);
    },
    async prepareProject() {
      const status = await runtime.probe();
      if (!status.available) throw Error('Devin ACP 不可用：' + status.reason);
      if (status.capabilities?.mcpCapabilities?.stdio === false)
        throw Error('此 Devin CLI 不支持会话级 stdio MCP');
    },
    async create(agent, _context, spec, run, creation) {
      const cwd = await devinProject(spec.root);
      let channel;
      try {
        if (spec.role === 'main') {
          channel = await mcp.bind(creation, {
            tools: spec.tools, instructions: spec.instructions,
            identify() { throw Error('Devin 主控尚未启动轮次'); },
            recordConfig(config) {
              agent.commit(run, next => { next.main.creations.find(row => row.id === creation.id).mcp = config; });
            },
          });
        }
        const { binding } = await driver.session.createSession(devinAcpBinding('', cwd, ''), {
          mcpServers: channel ? [stdioConfig(channel)] : [],
          beforeCreate: spec.beforeCreate, onCreated: value => spec.onCreated?.(value.threadId, cwd),
        });
        return identity(binding.threadId, cwd);
      } finally { await channel?.close(); }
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
      const wanted = explicitAcpSettings(attempt);
      if (wanted.model && wanted.model !== config.model?.value) await driver.settings.updateSettings(ref, 'model', wanted.model);
      if (wanted.effort && wanted.effort !== config.effort?.value) await driver.settings.updateSettings(ref, 'effort', wanted.effort);
      return attempt.id;
    },
    async readTurn(_agent, context, { id, attemptId, generationId } = {}) {
      const { ref } = context;
      const key = generationId || id || attemptId;
      const possible = key ? runtime.find(ref, key) : [...runtime.turns.values()].findLast(row => sameAcpSession(row.binding, ref)
        && row.binding.deviceId === ref.deviceId && row.accepted);
      const turn = possible?.binding.deviceId === ref.deviceId ? possible : null;
      const cached = turn?.userIds || (!key && !turn && context.userIds);
      const rows = cached ? [] : turn?.rows || running(ref)?.rows || (await driver.session.readHistory(ref)).rows;
      const ids = cached || userIds(rows);
      if (!turn?.accepted) {
        const replay = key && devinReplayResult(rows, key);
        return { threadId: ref.threadId, ids, ...(replay && { id: key, turnId: key, accepted: true }) };
      }
      return acpFusionTurn(runtime, ref, turn, ids, nativeSettings(turn.config));
    },
    async routingStatus({ ref }) {
      const turn = running(ref), row = await driver.session.readSession(ref);
      return { busy: Boolean(turn || row.held || row.busy), waiting: pending(turn) };
    },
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
    prepareInteraction(_agent, { ref }, action, native) {
      if (action.kind !== 'codexRequest') return;
      const turn = running(ref);
      if (turn?.requestId !== native.turnId) throw Error('Devin 原生轮次已变化');
      return prepareAcpFusionQuestion(runtime, turn, ref, action);
    },
    async interaction(_agent, { ref }, action, native) {
      const turn = running(ref), item = String(action.item || '');
      if (!turn || turn.binding.deviceId !== ref.deviceId || turn.requestId !== native.turnId
          || !item.startsWith('permission:') || !['once', 'reject'].includes(action.actionId)) throw Error('Devin 原生审批已变化');
      return driver.control.approve(ref, { turn, requestId: item.slice(11), decision: action.actionId });
    },
    async cleanupState(_agent, { ref, native }) {
      const row = await readAcpFusionSession(driver, ref);
      const ownedRelease = runtime.releasePending.has(ref.threadId);
      return { exists: Boolean(row), archived: row?.archived,
        action: runtime.supportsArchive(runtime.client) ? 'archive' : 'close',
        running: Boolean(row?.held && !ownedRelease || row?.busy || running(ref)), context: native };
    },
    cleanup(_agent, { ref }, action) { return driver.session.manageSession(ref, { action }); },
  };
}

export const fusionDevinAcp = createDevinFusion();
