import { agyDriver, agyChat } from './ui.mjs';
import { AGY, AGY_TRANSPORT, agy, agyDirectory, unsupported } from './state.mjs';
import { agyBinding, turnIds } from './driver.mjs';
import { agyModels } from './models.mjs';

const identity = (threadId, cwd) => ({ app: AGY, threadId, cwd, host: '', roots: [{ root: cwd, host: '' }] });
const asContext = (binding, cwd) => ({
  app: AGY, backend: AGY, page: { id: AGY },
  native: identity(binding.threadId, cwd), ref: agyBinding('fusion:' + binding.id, cwd, binding.threadId, 'fusion'),
});
export const fusionAgy = {
  app: AGY, name: 'Antigravity', kind: 'acp', transport: AGY_TRANSPORT, windowId: AGY, worker: true, controller: false,
  modelSource: 'Antigravity CLI models',
  async connected() { return (await agyDriver.runtime.probe()).available; },
  models: agyModels,
  async create(_agent, _context, spec) {
    const project = await agyDirectory(spec.root);
    const { binding } = await agyDriver.session.createSession(agyBinding('', project), {
      beforeCreate: spec.beforeCreate, onCreated: binding => spec.onCreated?.(binding.threadId, project),
    });
    return identity(binding.threadId, project);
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
  async submit(_agent, { ref }, input, beforeSubmit) {
    const { nativeResult: turn } = await agyDriver.submission.send(ref, {
      mode: 'start', native: { requestId: input.requestId, content: [{ type: 'text', text: input.text }], beforeSubmit },
    });
    const result = await agyDriver.submission.readReceipt(turn);
    if (result.outcome === 'submitted') return { thread: ref.threadId, turnId: result.ids.nativeTurnId, messageId: result.ids.nativeMessageId };
  },
  async readTurn(_agent, { ref }, { id, attemptId, generationId } = {}) {
    const active = agy.active.get(ref.threadId);
    const turn = id || attemptId ? agy.find(ref, attemptId || id) : active?.binding.deviceId === ref.deviceId && active;
    const ids = (agy.sessions.get(ref.threadId)?.rows || []).filter(row => row.role === 'user').map(row => row.nativeId || row.id);
    if (!turn?.accepted) return { threadId: ref.threadId, ids };
    const proof = turnIds(turn);
    if (generationId && generationId !== proof.nativeTurnId) return { threadId: ref.threadId, ids };
    return { threadId: ref.threadId, id: proof.nativeMessageId, ids, turnId: proof.nativeTurnId,
      generationId: proof.nativeTurnId, current: turn === active, accepted: true,
      ended: Boolean(turn.finishedAt && turn.state !== 'unknown'), completed: turn.state === 'completed',
      stopped: turn.state === 'cancelled', text: turn.output, error: turn.state === 'failed' ? turn.reason : '' };
  },
  async stop(_agent, { ref }, native) {
    const turn = agy.active.get(ref.threadId);
    if (!turn || turn.binding.deviceId !== ref.deviceId || turnIds(turn).nativeTurnId !== native.turnId) throw Error('Antigravity 轮次已变化');
    await agyDriver.control.cancel(ref, { turn });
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
    if (field === 'routingSettings') return {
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
    return { chat, state: { busy: chat.busy, waiting: chat.waiting } };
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
