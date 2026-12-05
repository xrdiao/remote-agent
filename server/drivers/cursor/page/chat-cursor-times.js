
  // Cursor keeps message times only in React props: any transcript bubble's fiber chain reaches the
  // composerHandle, whose cached data lists headers { bubbleId, type: 1 = human / 2 = AI, createdAt, startedAtMs, completedAtMs }.
  const cursorBubbleTimes = () => {
    const el = doc.querySelector('[data-message-id]');
    const cd = el && rendererFiberProps(el, 40).find(p => p.source?.transcriptSource?.composerHandle)?.source?.transcriptSource?.composerHandle?._cachedData;
    const headers = cd?.fullConversationHeadersOnly;
    if (!Array.isArray(headers)) return null;
    const ms = h => Number.isFinite(h.startedAtMs) ? h.startedAtMs : Date.parse(h.createdAt || '');
    const byId = new Map();
    for (const h of headers) if (h.bubbleId && Number.isFinite(ms(h))) byId.set(h.bubbleId, ms(h));
    let generation = null;
    const lastHuman = headers.map((h, i) => h.type === 1 ? i : -1).filter(i => i >= 0).at(-1);
    const start = lastHuman != null ? byId.get(headers[lastHuman].bubbleId) : null;
    if (Number.isFinite(start)) {
      let end = null;
      if (!isBusy()) {
        for (const h of headers.slice(lastHuman + 1)) {
          const e = Number.isFinite(h.completedAtMs) ? h.completedAtMs : (Number.isFinite(h.startedAtMs) ? h.startedAtMs : Date.parse(h.createdAt || ''));
          if (Number.isFinite(e)) end = end == null ? e : Math.max(end, e);
        }
        end ??= start;
      }
      generation = { start, end };
    }
    return { byId, generation };
  };

  const cursorRunCompletedAt = (data, userHeader, finalHeader, startedAt) => {
    const generation = data.latestChatGenerationUUID;
    if (!generation || data.chatGenerationUUID || finalHeader.type !== 2) return 0;
    const user = data.conversationMap?.[userHeader.bubbleId], final = data.conversationMap?.[finalHeader.bubbleId];
    if (user?.bubbleId !== userHeader.bubbleId || user.type !== 1 || user.requestId !== generation
        || user.isPlaceholder || user.isOptimistic || user.isSteer || user.isSimulatedMsg || user.isDisplayOnly
        || final?.bubbleId !== finalHeader.bubbleId || final.type !== 2 || final.requestId !== generation
        || final.isPlaceholder || final.isOptimistic || final.isSimulatedMsg || final.isDisplayOnly) return 0;

    // Native turn timing is indexed by the same conversation turn as the hydrated bubbles.
    const index = user.conversationTurnIndex, native = data.conversationState;
    const timing = Number.isInteger(index) && index >= 0 && final.conversationTurnIndex === index
      && native?.turns?.length === index + 1 && native.turns[index]?.length
      && native.turnTimings?.length === native.turns.length
      ? native.turnTimings[index]?.timestampMs : undefined;
    for (const value of [timing, final.completedAtMs, finalHeader.completedAtMs]) {
      const time = typeof value === 'bigint' ? Number(value) : value;
      if (Number.isSafeInteger(time) && time > 0 && time >= startedAt) return time;
    }
    return 0;
  };

  const cursorImageCompletionAt = (thread, data) => {
    if (data?.composerId !== thread || data.isArchived || data.chatGenerationUUID || data.status !== 'generating') return 0;
    const headers = data.fullConversationHeadersOnly || [];
    const user = headers.findLast(header => header.type === 1);
    const message = user && data.conversationMap?.[user.bubbleId];
    const final = headers.at(-1);
    const reply = final && data.conversationMap?.[final.bubbleId];
    if (!message?.context?.selectedImages?.length || message.text?.trim() || final?.type !== 2
        || reply?.toolFormerData || reply?.thinking || nativeWaiting('cursor', thread)?.waitingToolIds?.length !== 0) return 0;
    const startedAt = Number(user.startedAtMs) || Date.parse(user.createdAt || '') || 0;
    return cursorRunCompletedAt(data, user, final, startedAt);
  };

  const cursorSteeredTurnKey = (thread, message, generation) => JSON.stringify([thread, message, generation]);
  const cursorSteeredTurnTerminal = (thread, message, generation) => {
    const data = cursorSessionServices()?.data.getComposerDataIfLoaded(thread);
    if (data?.composerId !== thread || data.chatGenerationUUID === generation) return null;
    return window.__remoteAgentCursorSteeredTurns?.get(cursorSteeredTurnKey(thread, message, generation))?.terminal;
  };

  const watchCursorSteeredTurn = (service, thread, message, generation) => {
    if (!message) return;
    const records = window.__remoteAgentCursorSteeredTurns ||= new Map();
    const key = cursorSteeredTurnKey(thread, message, generation);
    if (records.has(key)) return;
    const witness = {};
    records.set(key, witness);
    // Capture the native terminal state while this exact generation still owns
    // it. The successor's state and assistant text cannot reconstruct it later.
    const observe = () => {
      const data = service.getComposerDataIfLoaded(thread);
      if (data?.composerId !== thread || data.isArchived
          || (data.chatGenerationUUID || data.latestChatGenerationUUID) !== generation) {
        records.delete(key);
        return true;
      }
      if (data.chatGenerationUUID || !['completed', 'aborted'].includes(data.status)
          || nativeWaiting('cursor', thread)?.waitingToolIds?.length !== 0) return false;
      const headers = data.fullConversationHeadersOnly || [];
      const origins = headers.filter(header => header.bubbleId === message);
      const origin = origins.length === 1 && origins[0], user = data.conversationMap?.[message];
      if (origin?.type !== 1 || user?.type !== 1 || user.bubbleId !== message || user.requestId !== generation
          || user.isSteer || user.isOptimistic || user.isPlaceholder || user.isSimulatedMsg || user.isDisplayOnly) return false;
      const rest = headers.slice(headers.indexOf(origin) + 1);
      if (rest.some(header => header.type === 1 && data.conversationMap?.[header.bubbleId]?.isSteer !== true)) return false;
      const reply = rest.filter(header => header.type === 2).map(header => data.conversationMap?.[header.bubbleId]).findLast(bubble =>
        bubble?.type === 2 && bubble.requestId === generation && !bubble.isPlaceholder && !bubble.isOptimistic
        && !bubble.isSimulatedMsg && !bubble.isDisplayOnly && !bubble.toolFormerData && !bubble.thinking && bubble.text?.trim());
      witness.terminal = { threadId: thread, messageId: message, generationId: generation, user: user.text,
        status: data.status, abortReason: data.abortReason, text: (reply?.text || '').slice(0, 16000) };
      return true;
    };
    if (observe()) return;
    const timer = setInterval(() => { if (observe()) clearInterval(timer); }, 75);
  };
