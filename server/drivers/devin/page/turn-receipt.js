  const devinDesktopMessageText = message => (message?.content || []).filter(block => block.content?.type === 'text').map(block => block.content.text).join('\n');
  const captureDevinDesktopTurns = (id, spec) => {
    for (const [generationId, request] of Object.entries(devinAgentRequests(id)))
      if (request.method === 'session/prompt' && request.params.sessionId === id)
        spec.turns.set(generationId, { ...spec.turns.get(generationId), ...request, generationId });
    const messages = devinMessages(id);
    for (const turn of spec.turns.values()) {
      const clientId = turn.params._meta?.['cognition.ai/clientMessageId'];
      const user = clientId && messages.find(row => row.kind === 'user_message'
        && row.content.some(block => block._meta?.['cognition.ai/clientMessageId'] === clientId && !block._meta?.['cognition.ai/isOptimistic']));
      if (!user) continue;
      turn.messageId = user.id; turn.user = devinDesktopMessageText(user);
      const start = messages.indexOf(user), rest = messages.slice(start + 1), next = rest.findIndex(row => row.kind === 'user_message');
      const reply = (next < 0 ? rest : rest.slice(0, next)).findLast(row => row.kind === 'agent_message');
      if (reply) { turn.replyText = devinDesktopMessageText(reply); turn.hasReply = true; }
    }
  };
  const devinDesktopTurnReceipt = (id, messageId = '', generationId = '', attemptId = '') => {
    // Desktop cancellation must match the exact native generation rather than
    // guessing from the most recent message in a shared transcript.
    const spec = { turns: new Map() };
    captureDevinDesktopTurns(id, spec);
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
