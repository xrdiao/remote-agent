  const fusionDevinBody = message => (message?.content || []).filter(block => block.content?.type === 'text').map(block => block.content.text).join('\n');
  const fusionDevinCapture = (id, spec) => {
    const data = devinSessionData(id);
    if (data) spec.data = data;
    for (const [generationId, request] of Object.entries(devinAgentRequests(id)))
      if (request.method === 'session/prompt' && request.params.sessionId === id)
        spec.turns.set(generationId, { ...spec.turns.get(generationId), ...request, generationId });
    const messages = devinMessages(id);
    for (const turn of spec.turns.values()) {
      const clientId = turn.params._meta?.['cognition.ai/clientMessageId'];
      const user = clientId && messages.find(row => row.kind === 'user_message'
        && row.content.some(block => block._meta?.['cognition.ai/clientMessageId'] === clientId && !block._meta?.['cognition.ai/isOptimistic']));
      if (!user) continue;
      turn.messageId = user.id; turn.user = fusionDevinBody(user);
      const start = messages.indexOf(user), rest = messages.slice(start + 1), next = rest.findIndex(row => row.kind === 'user_message');
      const reply = (next < 0 ? rest : rest.slice(0, next)).findLast(row => row.kind === 'agent_message');
      if (reply) { turn.replyText = fusionDevinBody(reply); turn.hasReply = true; }
    }
  };
  const fusionDevinStates = () => window.__remoteAgentDevinTurns ||= new Map();
  const fusionDevinState = id => {
    const states = fusionDevinStates();
    let state = states.get(id);
    if (!state) {
      state = { turns: fusionNativeControllers().get(fusionNativeKey('devin', id))?.turns || new Map(), data: null, stop: null, listeners: new Set() };
      states.set(id, state);
      fusionDevinCapture(id, state);
    }
    return state;
  };
  const fusionDevinWatch = (id, changed) => {
    const state = fusionDevinState(id), listener = () => changed?.();
    state.listeners.add(listener);
    if (!state.stop) {
      const watch = devinWatch(() => {
        fusionDevinCapture(id, state);
        for (const notify of state.listeners) notify();
      }, id);
      state.stop = () => { state.stop = null; watch.stop(); };
    }
    fusionDevinCapture(id, state);
    return () => {
      state.listeners.delete(listener);
      if (!state.listeners.size) state.stop?.();
    };
  };
  const fusionDevinTurn = (id, messageId = '', generationId = '', attemptId = '') => {
    // acpN task receipts are native transcript positions, not Fusion message
    // IDs. MCP cancellation uses nativeSessionInfo('devin', id, 'cancelState')
    // and must never substitute the latest ledger turn for an unmatched ID.
    const spec = fusionDevinState(id);
    fusionDevinCapture(id, spec);
    const clientId = row => row.params._meta?.['cognition.ai/clientMessageId'], values = [...spec.turns.values()];
    let turn = generationId ? spec.turns.get(generationId)
      : messageId ? values.find(row => row.messageId === messageId)
      : attemptId ? values.find(row => clientId(row) === attemptId)
      : values.findLast(row => row.messageId);
    if (attemptId && (!turn || clientId(turn) !== attemptId)) turn = undefined;
    const current = !!turn && turn === values.at(-1);
    const failed = turn?.status === 'failed' || current && devinSessionRecord(id)?.status === 'unknown_error';
    const ended = failed || turn?.status === 'completed';
    return { id: turn?.messageId || '', ids: values.map(row => row.messageId).filter(Boolean), turnId: turn?.messageId || '',
      generationId: turn?.generationId || '', threadId: id, current, accepted: !!turn?.messageId,
      user: turn?.user || '', text: turn?.replyText || '', ended, completed: !failed && turn?.status === 'completed' && !!turn.hasReply,
      error: failed ? turn.errorMessage || 'Devin 原生执行失败' : '', items: [] };
  };
  const fusionDevinBind = async (id, spec) => {
    const native = await import('@exa/chat-client'), session = devinSessionRecord(id);
    const connector = native.tryGetAcpSingleton('connectorService').getConnectors().find(row => row.id === session.providerId);
    if (!connector?.capabilities?.mcpCapabilities?.http) throw new Error('这个 Devin 连接器未提供会话级 HTTP MCP 工具');
    const controllers = fusionNativeControllers(), key = fusionNativeKey('devin', id), previous = controllers.get(key);
    const state = { ...spec, waiting: previous?.waiting || new Set(), turns: fusionDevinState(id).turns, applied: previous?.applied };
    controllers.set(key, state);
    state.stop = fusionDevinWatch(id);
    previous?.stop?.();
    const profile = JSON.stringify(spec.mcp);
    if (state.applied === profile || session.mcpServers?.some(server => JSON.stringify(server) === profile)) {
      state.applied = profile;
      return { profileReady: true };
    }
    if (['active', 'pending', 'canceling'].includes(session.status)) return { profileReady: false };
    await devinSend(session.providerId,
      { method: 'session/load', params: { sessionId: id, cwd: session.cwd, additionalDirectories: session.additionalDirectories || [],
        mcpServers: [...(session.mcpServers || []).filter(server => server.name !== spec.mcp.name), spec.mcp] } });
    state.applied = profile;
    return { profileReady: true };
  };
  const fusionDevinCall = (id, input) => {
    const spec = fusionNativeControllers().get(fusionNativeKey('devin', id));
    if (!spec) throw new Error('这个 Devin 会话没有绑定主控工具');
    const canonical = value => JSON.stringify(value && typeof value === 'object'
      ? Array.isArray(value) ? value.map(item => JSON.parse(canonical(item)))
        : Object.fromEntries(Object.keys(value).sort().map(key => [key, JSON.parse(canonical(value[key]))])) : value);
    return new Promise((resolve, reject) => {
      const waiting = { stop: null, reject };
      const finish = (value, error) => { waiting.stop?.(); spec.waiting.delete(waiting); error ? reject(error) : resolve(value); };
      const read = () => {
        const session = devinSessionRecord(id);
        const messages = devinMessages(id);
        const user = messages.findLast(row => row.kind === 'user_message' && !row.content?.some(block => block._meta?.['cognition.ai/isOptimistic']));
        const start = messages.indexOf(user), tail = start >= 0 ? messages.slice(start + 1) : [];
        const matches = tail.filter(row => row.kind === 'tool_call' && row.content._meta?.['cognition.ai/toolName'] === 'mcp__ra-fusion__' + input.tool
          && ['pending', 'in_progress'].includes(row.content.status) && canonical(row.content.rawInput) === canonical(input.arguments));
        if (matches.length > 1) { finish(null, new Error('多个原生工具调用参数相同，无法确认本次归属')); return; }
        if (matches.length === 1 && user) {
          const tool = matches[0].content;
          fusionDevinCapture(id, spec);
          const generation = [...spec.turns.values()].find(row => row.messageId === user.id && row.status === 'started');
          if (!generation) { finish(null, new Error('没有找到这个工具的实际原生执行轮次')); return; }
          finish({ id: tool.toolCallId, params: { threadId: id, turnId: user.id, generationId: generation.generationId,
            callId: tool.toolCallId, tool: input.tool, arguments: input.arguments } });
        } else if (!['active', 'pending', 'canceling'].includes(session.status)) finish(null, new Error('原生轮次已结束，未找到对应管理工具请求'));
      };
      waiting.stop = devinWatch(read, id).stop; spec.waiting.add(waiting); read();
    });
  };
