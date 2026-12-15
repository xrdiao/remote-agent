import { prepareAcpFusionQuestion } from '../shared/acp-elicitation.mjs';
import { agyDriver, agyChat } from './ui.mjs';
import { AGY, AGY_TRANSPORT, agy, agyDirectory, unsupported } from './state.mjs';
import { agyBinding, turnIds } from './driver.mjs';
import { agyModels } from './models.mjs';
import { FUSION_READ_TOOL } from '../../fusion/contract.mjs';
import { agyFusionToolArgs, agyFusionToolName, agyMcpAvailable, createAgyFusionChannel,
  requireAgyFusionTools, toolNotReady } from './fusion-mcp.mjs';

const identity = (threadId, cwd) => ({ app: AGY, threadId, cwd, host: '', roots: [{ root: cwd, host: '' }] });
const asContext = (binding, cwd) => ({
  app: AGY, backend: AGY, page: { id: AGY }, role: binding.role,
  native: identity(binding.threadId, cwd), ref: agyBinding('fusion:' + binding.id, cwd, binding.threadId, 'fusion'),
});
async function loadAgyTools(ref, definitions, instructions) {
  let tools = agy.sessions.get(ref.threadId)?.tools;
  if (!tools) {
    if (agy.sessions.has(ref.threadId)) await agyDriver.session.manageSession(ref, { action: 'close' });
    tools = await createAgyFusionChannel(definitions, instructions);
    try { await agyDriver.session.loadWithTools(ref, tools); }
    catch (error) { await tools.close(); throw error; }
  }
  await tools.requireReady();
  return tools;
}

export const fusionAgy = {
  app: AGY, name: 'Antigravity', kind: 'acp', transport: AGY_TRANSPORT, windowId: AGY, worker: true, controller: true, toolReceiptSource: 'agy-acp-tool-call',
  modelSource: 'Antigravity CLI models',
  async connected() { return (await agyDriver.runtime.probe()).available; },
  models: agyModels,
  explicitResourceModels: () => agyModels(process.cwd()),
  resourceModels(allowSession) {
    return [...agy.sessions.values()].filter(row => allowSession({ workspace: row.cwd }))
      .flatMap(row => row.config?.model?.items || []);
  },
  async prepareProject() {
    if (!agyMcpAvailable(await agyDriver.runtime.probe())) throw toolNotReady();
  },
  async create(_agent, _context, spec) {
    const project = await agyDirectory(spec.root);
    let tools;
    if (spec.role === 'main') {
      await this.prepareProject();
      tools = await createAgyFusionChannel([...spec.tools, FUSION_READ_TOOL], spec.instructions);
    }
    try {
      const { binding } = await agyDriver.session.createSession(agyBinding('', project), {
        beforeCreate: spec.beforeCreate, onCreated: binding => spec.onCreated?.(binding.threadId, project), tools,
      });
      return identity(binding.threadId, project);
    } catch (error) {
      await tools?.close();
      throw error;
    }
  },
  async open(binding) {
    if (binding.project?.host) throw Error('Antigravity Fusion 仅支持本机项目');
    const context = asContext(binding, await agyDirectory(binding.project.root));
    await agyDriver.session.readSession(context.ref);
    return context;
  },
  async routingStatus({ ref }) {
    const active = agy.active.get(ref.threadId);
    return { busy: Boolean(active), waiting: Boolean(active?.pending.size) };
  },
  async prepareTask(context, attempt, task) {
    // ACP v1 does not establish a read-only sandbox. Do not emulate one with a prompt.
    if (task.access === 'read') throw Error('Antigravity CLI 未提供可验证的只读沙箱');
    if (attempt.model && attempt.model !== 'default') await agyDriver.settings.updateSettings(context.ref, 'model', attempt.model);
    if (attempt.effort && attempt.effort !== 'default') await agyDriver.settings.updateSettings(context.ref, 'effort', attempt.effort);
    return attempt.id;
  },
  async submit(_agent, context, input, beforeSubmit) {
    const { ref } = context;
    const tools = context.role === 'main' || context.fusionMcp ? await requireAgyFusionTools(context) : undefined;
    const { nativeResult: turn } = await agyDriver.submission.send(ref, {
      mode: 'start', native: { requestId: input.requestId, content: [{ type: 'text', text: input.text }], tools,
        beforeSubmit: () => { tools?.assertReady(); return beforeSubmit?.(); } },
    });
    const result = await agyDriver.submission.readReceipt(turn);
    if (result.outcome === 'submitted') return { thread: ref.threadId, turnId: result.ids.nativeTurnId, messageId: result.ids.nativeMessageId };
  },
  async readTurn(_agent, { ref }, { id, attemptId, turnId, generationId } = {}) {
    const active = agy.active.get(ref.threadId);
    const scoped = row => row.binding.threadId === ref.threadId && row.binding.projectPath === ref.projectPath;
    const generation = generationId || turnId;
    const exact = id || attemptId || generation;
    const stored = agy.turns.get(id || attemptId);
    const turn = !exact && active && scoped(active) ? active : [...agy.turns.values()].findLast(row => {
      if (!scoped(row)) return false;
      const proof = turnIds(row);
      return (!id || id === proof.nativeMessageId) && (!attemptId || id || attemptId === proof.nativeRequestId)
        && (!generation || generation === proof.nativeTurnId) && (!turnId || turnId === proof.nativeTurnId);
    });
    const ids = (agy.sessions.get(ref.threadId)?.rows || []).filter(row => row.role === 'user').map(row => row.nativeId || row.id);
    const session = { threadId: ref.threadId, ids };
    if (!turn) {
      // An accepted attempt can outlive the in-memory turn journal. Settle its
      // exact identity as interrupted only when this driver has no active turn.
      if (id && generation && (!turnId || turnId === generation) && !active && !stored)
        return { ...session, id, turnId: generation, generationId: generation, current: false,
          ended: true, completed: false, state: 'unknown', error: 'agy_native_turn_not_retained' };
      return session;
    }
    if (!turn.accepted && !turn.finishedAt) return session;
    const proof = turnIds(turn);
    const failed = turn.state === 'failed' || turn.state === 'unknown';
    return { ...session, id: proof.nativeMessageId, turnId: proof.nativeTurnId,
      generationId: proof.nativeTurnId, current: turn === active, accepted: Boolean(turn.accepted),
      ended: Boolean(turn.finishedAt), completed: turn.state === 'completed', state: turn.state,
      stopped: turn.state === 'cancelled', user: turn.user, text: turn.output,
      error: failed ? turn.error || turn.reason || 'agy_native_turn_' + turn.state : '' };
  },
  async workerTools(context, _run, _attemptId, spec) {
    const { ref } = context;
    if (context.role !== 'worker' || !ref.deviceId.startsWith('fusion:')) throw toolNotReady();
    const native = await agyDriver.runtime.probe();
    if (!agyMcpAvailable(native) || native.capabilities?.loadSession !== true) return;
    const tools = await loadAgyTools(ref, spec.tools, spec.instructions);
    context.workerToolInvoke = spec.invoke;
    tools.attach(context);
    context.fusionMcp = tools;
    return () => {
      tools.detach(context);
      context.workerToolInvoke = null;
      context.fusionMcp = null;
    };
  },
  async bindController(_agent, context, run, spec) {
    const { ref } = context;
    if (context.role !== 'main' || run.main.bindingId !== ref.deviceId.slice('fusion:'.length)) throw toolNotReady();
    await this.prepareProject();
    const tools = await loadAgyTools(ref, [...spec.tools, FUSION_READ_TOOL], spec.instructions);
    tools.attach(context);
    context.fusionMcp = tools;
    for (const kind of ['model', 'effort']) if (run.main[kind] && run.main[kind] !== 'default')
      await agyDriver.settings.updateSettings(ref, kind, run.main[kind]);
    return { profileReady: true };
  },
  async unbindController(_agent, context) {
    context.fusionMcp?.detach(context);
    context.fusionMcp = null;
  },
  toolRequests(_agent, { fusionMcp }) { return fusionMcp?.requests() || []; },
  replyTool(_agent, { fusionMcp }, request, result) { return fusionMcp.reply(request.id, result); },
  async toolReplyReceipt(_agent, { ref }, { native, nativeReceipt }) {
    if (nativeReceipt.transport !== 'mcp' || native.threadId !== ref.threadId) return null;
    const turn = agy.find(ref, native.turnId);
    const tool = turn?.nativeTools.get(native.callId);
    if (!tool || tool.name !== agyFusionToolName(nativeReceipt.tool)
        || !['completed', 'failed'].includes(tool.status) || !Array.isArray(tool.content)) return null;
    const arguments_ = agyFusionToolArgs(tool);
    const items = tool.content.map(block => block.type === 'content' && block.content?.type === 'text' ? block.content.text : undefined);
    if (!items.length || items.some(text => typeof text !== 'string')) return null;
    return { source: this.toolReceiptSource, status: 'consumed', host: '', threadId: ref.threadId,
      turnId: native.turnId, callId: native.callId, tool: nativeReceipt.tool, arguments: arguments_,
      result: { success: tool.status === 'completed', contentItems: items.map(text => ({ type: 'inputText', text })) } };
  },
  async action(_agent, { ref }, action, value) {
    if (['model', 'effort'].includes(action) && value !== 'default')
      return agyDriver.settings.updateSettings(ref, action, value);
    if (!['model', 'effort'].includes(action)) throw unsupported();
  },
  async stop(_agent, { ref }, native) {
    const turn = agy.active.get(ref.threadId);
    if (!turn || turn.binding.deviceId !== ref.deviceId || turnIds(turn).nativeTurnId !== native.turnId) throw Error('Antigravity 轮次已变化');
    await agyDriver.control.cancel(ref, { turn });
  },
  prepareInteraction(_agent, { ref }, action, native) {
    if (action.kind !== 'codexRequest') return;
    const turn = agy.active.get(ref.threadId);
    if (!turn || turnIds(turn).nativeTurnId !== native.turnId) throw Error('Antigravity 原生轮次已变化');
    return prepareAcpFusionQuestion(agy, turn, ref, action);
  },
  async interaction(_agent, { ref }, action, native) {
    const turn = agy.active.get(ref.threadId);
    if (!turn || turn.binding.deviceId !== ref.deviceId || turnIds(turn).nativeTurnId !== native.turnId
        || !String(action.item).startsWith('permission:') || !['once','reject'].includes(action.actionId)) throw unsupported();
    return agyDriver.control.approve(ref, { turn, requestId: action.item.slice(11), decision: action.actionId });
  },
  subscribe({ ref }, changed) { return agyDriver.events.subscribe(binding => {
    if (binding.threadId === ref.threadId && binding.projectPath === ref.projectPath) changed();
  }); },
  async info(_agent, { ref, native }, field) {
    if (field === 'name') return { exists: true, context: native, title: (await agyDriver.session.readSession(ref)).title };
    if (field === 'sendError') return null;
    if (field === 'routingSettings' || field === 'settings') return {
      model: (await agyDriver.settings.readSettings(ref, 'model')).value,
      effort: (await agyDriver.settings.readSettings(ref, 'effort')).value,
    };
    return {};
  },
  async content(_agent, { ref }) {
    return agyChat(ref, await agyDriver.session.readHistory(ref), agy.active.get(ref.threadId), agy.sessions.get(ref.threadId)?.config);
  },
  async status(agent, context) {
    const chat = await this.content(agent, context);
    return { chat, state: { busy: chat.busy, waiting: chat.waiting, waitingText: chat.waitingText, ...chat.nativeInteraction } };
  },
  async cleanupState(_agent, { ref, native }) {
    const info = await agyDriver.session.readSession(ref).catch(error => {
      if (error.code === 'native_session_missing') return null;
      throw error;
    });
    return { exists: Boolean(info), running: agy.active.has(ref.threadId), context: native };
  },
  cleanup() { throw unsupported(); }, // ACP close is not archive or delete.
};
