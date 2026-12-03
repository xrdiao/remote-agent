  // Token counters and elapsed time retain their native call/turn scope, separate from context capacity.
  const nativePerformance = (app, thread, run, model, data) => {
    if (!run) return null;
    let tokens = null, counter = null, usageId = run.id, runId = run.id, startedAt = run.startedAt, completedAt = run.completedAt;
    let busy = run.status === 'running';
    if (app === 'cursor') {
      const usage = data.turnTokenUsage;
      if (usage) tokens = { input: usage.inputTokens, output: usage.outputTokens,
        cacheRead: usage.cacheReadTokens, cacheWrite: usage.cacheWriteTokens };
      counter = tokens?.output ?? null;
    } else if (app === 'codex') {
      const usage = data.latestTokenUsageInfo;
      if (usage?.last) tokens = { input: usage.last.inputTokens, output: usage.last.outputTokens,
        reasoning: usage.last.reasoningOutputTokens, cacheRead: usage.last.cachedInputTokens, cacheWrite: usage.last.cacheWriteInputTokens };
      counter = usage?.total?.outputTokens ?? null;
    } else {
      usageId = data?.currentTurnId || '';
      runId = usageId;
      const stats = data?.turnStats?.[usageId];
      const dimensions = stats?.responseDimensions;
      const user = data?.messages.findLast(message => message.kind === 'user_message'
        && message.content.some(block => block._meta?.['cognition.ai/clientMessageId'] === usageId));
      startedAt = Date.parse(user?.content.find(block => block._meta?.['cognition.ai/timestamp'])?._meta['cognition.ai/timestamp'] || '');
      const last = data?.messages.findLast(message => message.turnId === usageId && Array.isArray(message.content));
      completedAt = stats?.cause === 'complete'
        ? Date.parse(last?.content.findLast(block => block._meta?.['cognition.ai/timestamp'])?._meta['cognition.ai/timestamp'] || '') : 0;
      busy = stats?.cause !== 'complete' && busy;
      if (dimensions) {
        const values = Object.fromEntries(dimensions.map(row => [row.uid, row.kind.value]));
        tokens = { input: values.input_tokens, output: values.output_tokens,
          cacheRead: values.cached_input_tokens, cacheWrite: values.cached_write_tokens };
        counter = tokens.output ?? null;
        model = values.model || model;
      }
    }
    const durationMs = completedAt && Number.isFinite(startedAt) ? completedAt - startedAt : null;
    return { source: app, runId, usageId, busy, model, tokens, counter, startedAt, completedAt,
      unit: 'tokens', durationMs,
      rate: app !== 'codex' && !busy && counter != null && durationMs > 0 ? counter / (durationMs / 1000) : null };
  };
