  const desktopTurnReceipt = async (id = '', attemptId = '', previous = [], generationId = '') => {
    if (remoteContext?.app === 'devin') return devinDesktopTurnReceipt(remoteContext.threadId, id, generationId, attemptId);
    const threadId = remoteContext?.threadId || activeThread();
    if (devinSurface()) {
      const messages = devinMessages(threadId);
      const body = item => (item.content || []).filter(block => block.content?.type === 'text').map(block => block.content.text).join('\n');
      const users = messages.filter(item => item.kind === 'user_message' && !item.content?.some(block => block._meta?.['cognition.ai/isOptimistic']));
      const user = id ? users.find(item => item.id === id) : attemptId ? users.findLast(item => !previous.includes(item.id) && body(item).includes(attemptId)) : users.at(-1);
      const start = messages.indexOf(user), tail = start >= 0 ? messages.slice(start + 1) : [];
      const next = tail.findIndex(item => item.kind === 'user_message');
      const reply = (next < 0 ? tail : tail.slice(0, next)).findLast(item => item.kind === 'agent_message');
      const requests = Object.values(devinAgentRequests(threadId)).filter(request => request.method === 'session/prompt' && request.params?.sessionId === threadId);
      const request = remoteContext && generationId
        ? Object.entries(devinAgentRequests(threadId)).find(([key, request]) => key === generationId && requests.includes(request))?.[1]
        : requests.findLast(request => request.params?.prompt?.some?.(block => attemptId && block.text?.includes(attemptId)));
      const session = devinSessionRecord(threadId);
      const failed = remoteContext?.app === 'devin' && request?.status === 'failed';
      return { id: user?.id || '', ids: users.map(item => item.id), turnId: request?.id || user?.id || '', threadId, current: !!user && user === users.at(-1),
        text: reply ? body(reply) : '', completed: !!reply && request?.status === 'completed' && (remoteContext ? true : !['active', 'pending', 'canceling', 'unknown_error'].includes(session?.status)),
        ended: failed || request?.status === 'completed' && (remoteContext ? true : !['active', 'pending', 'canceling', 'unknown_error'].includes(session?.status)),
        error: failed ? request.errorMessage : session?.status === 'unknown_error' ? devinItems(devinLog()).find(item => item.kind === 'error')?.t || 'Devin 原生 unknown_error' : '', items: [] };
    }
    const service = cursorSessionServices()?.data;
    if (!service || !threadId) return { id: '', ids: [], threadId, text: '', completed: false };
    const peek = await service.composerDataHandleManager.peekComposerData(threadId);
    const data = peek?.source === 'memory' ? peek.handle.data : peek?.data;
    if (data?.composerId !== threadId) return { id: '', ids: [], threadId, text: '', completed: false };
    const headers = data?.fullConversationHeadersOnly || [];
    const users = headers.filter(header => header.type === 1);
    const load = async header => {
      const cached = data.conversationMap[header.bubbleId];
      if (cached && !cached.isPlaceholder) return cached;
      return (await service._composerMessageStorageService.retrieveMessagesBatch(threadId, [header.bubbleId])).get(header.bubbleId);
    };
    const accepted = (header, message) => header && message?.bubbleId === header.bubbleId && message.type === 1
      && !message.isPlaceholder && !message.isOptimistic && !message.isSteer && !message.isSimulatedMsg && !message.isDisplayOnly;
    let user = id ? users.find(header => header.bubbleId === id) : attemptId ? null : users.at(-1);
    if (!id && attemptId) for (const header of users.filter(header => !previous.includes(header.bubbleId)).reverse()) {
      const message = await load(header);
      if (accepted(header, message) && message.text?.includes(attemptId)) { user = header; break; }
    }
    const acceptedUser = user ? await load(user) : null;
    const nativeGeneration = acceptedUser?.requestId || '';
    const wrongGeneration = !!generationId && !!nativeGeneration && generationId !== nativeGeneration;
    const later = users.slice(users.indexOf(user) + 1);
    let supersededBy;
    if (accepted(user, acceptedUser) && !wrongGeneration) for (const header of later) {
      const message = await load(header);
      if (accepted(header, message) && message.requestId && message.requestId !== (nativeGeneration || generationId)) {
        supersededBy = { messageId: message.bubbleId, generationId: message.requestId };
        break;
      }
    }
    const start = headers.indexOf(user), end = later.length ? headers.indexOf(later[0]) : headers.length;
    const messages = start < 0 || supersededBy ? [] : await Promise.all(headers.slice(start + 1, end).filter(header => header.type === 2).map(load));
    const final = messages.findLast(item => item?.text?.trim() && !item.toolFormerData && !item.thinking);
    // The memory handle can change while a bubble is fetched. Use its current selection for live status.
    const live = peek?.source === 'memory' ? peek.handle.data : data;
    const latestGeneration = live.latestChatGenerationUUID || '';
    const liveHeaders = live.fullConversationHeadersOnly || [];
    const latestUser = liveHeaders.findLast(header => header.type === 1);
    const status = live.status;
    // Cursor can retain a different user request ID after a generation fails.
    // The task's previously observed generation identifies the retained abort.
    const recordedFailure = remoteContext?.app === 'cursor' && peek?.source === 'memory' && live.composerId === threadId
      && status === 'aborted' && live.abortReason === 'error' && !live.chatGenerationUUID
      && !live.conversationActionManager && Array.isArray(live.queueItems) && live.queueItems.length === 0
      && !!id && latestUser?.bubbleId === id && !!generationId && generationId === latestGeneration;
    const matches = accepted(user, acceptedUser) && (!wrongGeneration || recordedFailure);
    const current = matches && !!latestGeneration && latestUser?.bubbleId === user.bubbleId
      && (!generationId || generationId === latestGeneration)
      && (recordedFailure || nativeGeneration === latestGeneration || !nativeGeneration && status !== 'generating');
    const nativeAbort = !user && !!id && !!generationId && latestGeneration === generationId && status === 'aborted';
    if (supersededBy) {
      const before = liveHeaders.findIndex(header => header.type === 1 && header.bubbleId === user.bubbleId);
      const after = liveHeaders.findIndex(header => header.type === 1 && header.bubbleId === supersededBy.messageId);
      const expected = nativeGeneration || generationId;
      if (before < 0 || after <= before || expected && (latestGeneration === expected || live.chatGenerationUUID === expected))
        supersededBy = undefined;
    }
    const messageId = matches ? user.bubbleId : nativeAbort ? id : '';
    const ended = !!supersededBy || (nativeAbort || current && ['completed', 'aborted'].includes(status)) && (remoteContext || !isBusy());
    return { id: messageId, ids: users.map(header => header.bubbleId), turnId: messageId, threadId,
      accepted: matches && !!(nativeGeneration || current), user: acceptedUser?.text || '',
      generationId: current || nativeAbort ? latestGeneration : nativeGeneration, current: current || nativeAbort,
      ...(supersededBy ? { supersededBy } : {}),
      ...(remoteContext?.app === 'cursor' && current ? { settings: {
        ...cursorSessionSettings(threadId), nativeModel: acceptedUser.modelInfo?.modelName || '',
      } } : {}),
      text: final?.text || '', completed: !!(ended && current && final && status === 'completed'), ended: !!ended,
      active: current && status === 'generating', interrupted: ended && current && status === 'aborted' && live.abortReason === 'user',
      failed: ended && current && status === 'aborted' && live.abortReason === 'error',
      error: (current || nativeAbort) && status === 'aborted' ? `Cursor 原生执行已中断：${live.abortReason || '原因未知'}` : '', items: [] };
  };
