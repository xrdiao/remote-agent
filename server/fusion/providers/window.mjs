import { helpersCall } from '../../page/build.mjs';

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
  create(agent, context, spec) { return this.action(agent, context, 'create', spec); }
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
    throw new Error('该原生交互尚无不切换普通会话的后台接口');
  }
  initialContext(cdp, project, threadId) {
    return threadId ? cdp.evaluate(helpersCall(`nativeSessionInfo(${JSON.stringify(this.app)}, ${JSON.stringify(threadId)}, 'context')`))
      : { app: this.app, threadId: '', host: project.host || '', cwd: '', roots: [] };
  }
  models(agent, context) { return agent.call(context, 'modelItemsFast(true)', context.native.threadId ? context.native : null); }
  readTurn(agent, context, { id = '', attemptId = '', previous = [], generationId = '' } = {}) {
    return agent.call(context, `codexFusionTurn(${JSON.stringify(id)}, ${JSON.stringify(attemptId)}, ${JSON.stringify(previous)}, ${JSON.stringify(generationId)})`);
  }
  content(agent, context, history, before) {
    return agent.call(context, `extract(${history === true}, [], 80)`, { ...context.native, ...(before != null ? { before } : {}) });
  }
  bindController(agent, context, _controller, spec) { return this.action(agent, context, 'bindTools', spec); }
  unbindController(agent, context) { return this.action(agent, context, 'unbindTools'); }
  cleanupState(agent, context) { return this.info(agent, context, 'cleanup'); }
  cleanup(agent, context) { return this.action(agent, context, 'cleanup'); }
  toolRequests(agent, context) { return this.info(agent, context, 'tools'); }
  replyTool(agent, context, request, result) {
    return this.action(agent, context, 'toolReply', { requestId: request.id, result });
  }
  toolReplyReceipt() { return null; }
}
