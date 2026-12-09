export function explicitAcpSettings(wanted) {
  return wanted.explicitSettings ? {
    model: wanted.explicitSettings.model ? wanted.model : '',
    effort: wanted.explicitSettings.effort ? wanted.effort : '',
  } : wanted;
}

export const acpUserMessageIds = rows => rows.filter(row => row.role === 'user' && row.nativeId).map(row => row.nativeId);
export const sameAcpSession = (binding, ref) => binding.threadId === ref.threadId && binding.projectPath === ref.projectPath;

export function acpFusionTurn(runtime, ref, turn, ids, settings) {
  return { threadId: ref.threadId, ids, id: turn.requestId, turnId: turn.requestId, generationId: turn.requestId,
    accepted: true, current: runtime.owns(turn), ended: Boolean(turn.finishedAt), completed: turn.state === 'completed',
    stopped: turn.state === 'cancelled', error: ['failed', 'unknown'].includes(turn.state) ? turn.reason : '',
    text: turn.output, user: turn.user, settings };
}

export async function readAcpFusionSession(driver, ref) {
  return driver.session.readSession(ref).catch(error => {
    if (error.code === 'native_session_missing') return null;
    throw error;
  });
}

export function createAcpFusionBridge({ label, driver, runtime, mcp, observeTool, renderChat, active,
  transportConfig, configureChannel, workerMcpReady, initializeController, generationId = false, hideHistoricalTurn = false }) {
  return {
    controller: true, worker: true, nativeDefaultSettings: true, controllerContextRequired: true, cleanupAction: 'close',
    async connected() { return (await runtime.probe()).available; },
    async submit(_agent, context, input, beforeSubmit) {
      const { ref, fusionMcp: channel } = context;
      if (context.role === 'main' && !channel) throw Error(label + ' Fusion 主会话的 MCP 通道尚未就绪');
      const result = await driver.submission.send(ref, { mode: 'start', native: {
        requestId: input.requestId, content: [{ type: 'text', text: input.text }],
        mcpServers: channel ? [transportConfig(channel)] : [],
        beforeSubmit() {
          if (channel && context.fusionMcp !== channel) throw Error(label + ' Fusion 主控通道已改变');
          return beforeSubmit?.();
        },
      } });
      if (result.outcome === 'submitted') return { thread: ref.threadId, turnId: result.ids.nativeTurnId,
        messageId: result.ids.nativeMessageId, ...(generationId && { generationId: result.ids.nativeTurnId }) };
    },
    async content(_agent, { ref }, history, before) {
      const data = await driver.session.readHistory(ref);
      const page = history && before != null;
      let rows = data.rows;
      if (page) {
        const index = rows.findIndex(row => (row.nativeId || row.id) === before);
        if (index < 0) throw Error('未找到 ' + label + ' 历史消息');
        rows = rows.slice(0, index);
      }
      const turn = page || history && hideHistoricalTurn ? null : active(ref);
      const chat = renderChat(ref, page ? { ...data, rows } : data, turn, [], 80);
      if (chat.earlier) chat.before = chat.items[0]?.i;
      return chat;
    },
    async status(agent, context) {
      const chat = await this.content(agent, context);
      return { chat, state: { busy: chat.busy, waiting: chat.waiting, waitingText: chat.waitingText, ...chat.nativeInteraction } };
    },
    subscribe({ ref }, notify) {
      return driver.events.subscribe(binding => { if (sameAcpSession(binding, ref)) notify(); });
    },
    async workerTools(context, _run, _attemptId, spec) {
      if (context.role !== 'worker' || !context.ref.deviceId?.startsWith('fusion:'))
        throw Error(label + ' Fusion Worker identity mismatch');
      if (workerMcpReady && !workerMcpReady(context)) return;
      try { await this.prepareProject(); }
      catch { return; }
      const channel = await mcp.bind({}, {
        ...spec, identify: args => observeTool(context.ref, args), recordConfig() {},
      });
      configureChannel?.(channel);
      context.fusionMcp = channel;
      return async () => {
        context.fusionMcp = null;
        await channel.close();
      };
    },
    async bindController(agent, context, run, spec) {
      const binding = run.bindings.find(row => row.id === run.main.bindingId);
      if (!binding || context.role !== 'main' || context.ref.deviceId !== 'fusion:' + binding.id)
        throw Error(label + ' Fusion 主会话身份不匹配');
      if (context.fusionMcp) return { profileReady: true };
      await this.prepareProject();
      const channel = await mcp.bind(binding, {
        tools: spec.tools, instructions: spec.instructions,
        identify: args => observeTool(context.ref, args), changed: () => context.fusionChanged?.(),
        recordConfig: config => agent.commit(run, next => { next.bindings.find(row => row.id === binding.id).mcp = config; }),
      });
      configureChannel?.(channel);
      context.fusionMcp = channel;
      try { await initializeController(agent, context, run, binding); }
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
  };
}
