import { fusionMcp } from '../mcp.mjs';

// One adapter per native application. Models and reasoning settings are data.
export class NativeAgentProvider {
  constructor({ app, name, transport = 'native', controller = true, worker = true }) {
    Object.assign(this, { app, name, kind: 'window', transport, controller, worker });
  }
  async connected(agent) { return (await agent.carriers(this.app)).length > 0; }
  info(agent, context, catalog, value = null) {
    return agent.call(context, `nativeSessionInfo(${JSON.stringify(this.app)}, ${JSON.stringify(context.native.threadId)}, ${JSON.stringify(catalog)}, ${JSON.stringify(value)})`);
  }
  action(agent, context, action, value) {
    return agent.call(context, `nativeSessionAction(${JSON.stringify(this.app)}, ${JSON.stringify(context.native.threadId)}, ${JSON.stringify(action)}, ${JSON.stringify(value)})`);
  }
  async create(agent, context, spec, controller, creation) {
    if ((this.transport !== 'mcp' && this.app !== 'codex') || spec.role !== 'main') return this.action(agent, context, 'create', spec);
    const channel = await this.mcpChannel(agent, context, creation, spec, mcp => agent.commit(controller, next => {
      next.main.creations.find(row => row.id === creation.id).mcp = mcp;
    }));
    try { return await this.action(agent, context, 'create', { ...spec, mcp: channel.config }); }
    finally { await channel.close(); }
  }
  submit(agent, context, value, beforeSubmit) {
    beforeSubmit();
    return this.action(agent, context, 'send', value);
  }
  stop(agent, context, native) { return this.action(agent, context, 'stop', native); }
  async status(agent, context) {
    const { state, questions, items } = await this.info(agent, context, 'fusionState');
    return { state, chat: { questions, items } };
  }
  subscribe(context, changed) { return context.source.subscribe(changed, context.native, 'fusion-control'); }
  interaction(agent, context, action) {
    if (this.app === 'codex' && action.kind === 'codexRequest')
      return agent.call(context, `codexRequestAction(${JSON.stringify(String(action.id))}, ${Number(action.n)}, ${JSON.stringify(action.fields || [])})`);
    if (this.app === 'devin' && action.kind === 'codexRequest' || ['cursor', 'devin'].includes(this.app) && action.kind === 'question')
      return this.action(agent, context, 'question', action);
    if (this.app === 'cursor' && action.kind === 'button') return this.action(agent, context, 'permission', action.actionId);
    throw new Error('该原生交互尚无不切换普通会话的后台接口');
  }
  models(agent, context) { return agent.call(context, 'modelItemsFast(true)', context.native.threadId || this.app === 'devin' ? context.native : null); }
  readTurn(agent, context, { id = '', attemptId = '', previous = [], generationId = '' } = {}) {
    return agent.call(context, `codexFusionTurn(${JSON.stringify(id)}, ${JSON.stringify(attemptId)}, ${JSON.stringify(previous)}, ${JSON.stringify(generationId)})`);
  }
  content(agent, context, history, before) {
    return agent.call(context, `extract(${history === true}, [], 80)`, { ...context.native, ...(before != null ? { before } : {}) });
  }
  mcpChannel(agent, context, binding, spec, recordConfig) {
    return fusionMcp.bind(binding, {
      tools: spec.tools, instructions: spec.instructions,
      identify: args => this.info(agent, { ...context, native: { ...context.native,
        threadId: binding.threadId || binding.nativeThreadId } }, 'fusionCall', { ...args, ...(this.app === 'codex' ? { server: 'ra-fusion' } : {}) }),
      changed: () => context.fusionChanged?.(), recordConfig,
    });
  }
  async bindController(agent, context, controller, spec) {
    const binding = controller.bindings.find(row => row.id === controller.main.bindingId);
    if (this.transport === 'mcp' || this.app === 'codex' && binding.mcp) {
      context.fusionMcp ||= await this.mcpChannel(agent, context, binding, spec, mcp => agent.commit(controller, next => {
        next.bindings.find(row => row.id === binding.id).mcp = mcp;
      }));
      spec = { ...spec, mcp: context.fusionMcp.config };
    }
    return this.action(agent, context, 'bindTools', spec);
  }
  async unbindController(agent, context) {
    try { return this.app === 'codex' && context.fusionMcp ? true : await this.action(agent, context, 'unbindTools'); }
    finally { await context.fusionMcp?.close(); context.fusionMcp = null; }
  }
  cleanupState(agent, context) { return this.info(agent, context, 'cleanup'); }
  cleanup(agent, context) { return this.action(agent, context, 'cleanup'); }
  toolRequests(agent, context) {
    return context.fusionMcp ? context.fusionMcp.requests() : this.info(agent, context, 'tools');
  }
  replyTool(agent, context, request, result) {
    return context.fusionMcp ? context.fusionMcp.reply(request.id, result)
      : this.action(agent, context, 'toolReply', { requestId: request.id, result });
  }
  toolReplyReceipt(agent, context, data) {
    return this.info(agent, context, 'toolReceipt', { host: data.codexReceipt.host, transport: data.codexReceipt.transport, native: data.native });
  }
}
