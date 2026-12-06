  const cursorTerminalApproval = (thread, data) => {
    if (!data?.chatGenerationUUID || !data.conversationActionManager || data.conversationActionManager.signal.aborted
        || activeThread() !== thread) return null;
    const panel = findPanel(), headers = data.fullConversationHeadersOnly || [];
    const user = headers.findLastIndex(header => header.type === 1);
    if (!panel || user < 0) return null;
    const matches = [];
    for (const card of panel.querySelectorAll('[data-shell-tool-call-marker="root"].ui-shell-tool-call--pending')) {
      const bubbleId = card.closest('[data-message-id]')?.dataset.messageId;
      if (!headers.slice(user + 1).some(header => header.bubbleId === bubbleId)) continue;
      const tool = data.conversationMap[bubbleId]?.toolFormerData;
      if (tool?.name !== 'run_terminal_command_v2' || tool.status !== 'loading' || !tool.toolCallId
          || typeof tool.params?.command !== 'string' || !tool.params.command.trim()
          || ![...card.querySelectorAll('code')].some(code => vis(code) && code.innerText.trim() === '$ ' + tool.params.command.trim())) continue;
      const buttons = [...card.querySelectorAll('button')].filter(button => vis(button) && !button.disabled
        && button.getAttribute('aria-disabled') !== 'true');
      const accept = buttons.filter(button => button.innerText.trim() === 'Run');
      const reject = buttons.filter(button => button.innerText.trim() === 'Skip');
      if (accept.length === 1 && reject.length === 1)
        matches.push({ toolCallId: tool.toolCallId, bubbleId, tool, accept: accept[0], reject: reject[0] });
    }
    return matches.length === 1 ? matches[0] : null;
  };

  const cursorPendingTool = (thread = remoteContext?.threadId || activeThread()) => {
    const data = cursorSessionServices()?.data.getComposerDataIfLoaded(thread);
    const capability = data?.capabilities.find(capability => typeof capability.getPendingUserDecisionGroup === 'function');
    const decisions = capability?.getPendingUserDecisionGroup()() || [];
    // Cursor terminal Allowlist cards use the transcript's own decision controls.
    const terminal = !decisions.length ? cursorTerminalApproval(thread, data) : null;
    return { data, capability, decisions: terminal ? [terminal] : decisions, terminal };
  };

  // The native handler also resolves reconstructed AskQuestion decisions
  // from the conversation headers when its in-memory pending map is empty.
  const cursorQuestionBubbleId = (capability, id) => capability.getPendingDecisionBubbleIdForToolCall(id)
    ?? capability.decisionBubbleIdForToolCall?.(id);

  const cursorNativeQuestions = (thread = remoteContext?.threadId || activeThread(), mounted = false) => {
    const { data, capability, decisions, terminal } = cursorPendingTool(thread);
    if (terminal || !thread || data?.composerId !== thread) return null;
    // The composer action manager can be rebuilt when switching tabs. The
    // selected session's pending decision and exact bubble still own the card.
    if (mounted && (activeThread() !== thread || data.isArchived || data.status === 'aborted')) return null;
    const matches = decisions.filter(decision => capability.getBubbleDataByToolCallId(decision.toolCallId)?.name === 'ask_question');
    if (matches.length !== 1) return null;
    const decision = matches[0];
    const bubble = capability.getBubbleDataByToolCallId(decision.toolCallId);
    const status = bubble?.additionalData?.status;
    if (!bubble?.params?.questions?.length || ['submitted', 'cancelled', 'skipped'].includes(status)) return null;
    if (mounted) {
      const pendingId = capability.getPendingDecisionBubbleIdForToolCall(decision.toolCallId);
      const bubbleId = pendingId ?? cursorQuestionBubbleId(capability, decision.toolCallId);
      const headers = data.fullConversationHeadersOnly || [];
      const currentUser = headers.findLastIndex(header => header.type === 1);
      const at = headers.findIndex(header => header.bubbleId === bubbleId);
      // Some Cursor versions drop the header while the sole native decision remains live.
      if (!bubbleId || currentUser < 0 || (at < 0 ? !pendingId || decisions.length !== 1 : at <= currentUser)) return null;
    }
    const { currentSelections = {}, freeformTexts = {} } = bubble.additionalData || {};
    return { id: decision.toolCallId, hasSubmit: true, canSkip: true, list: bubble.params.questions.map(question => ({ id: question.id, text: question.prompt, multi: !!question.allowMultiple,
      options: [...question.options.map(option => ({ id: option.id, label: option.label, desc: option.description, sel: !!currentSelections[question.id]?.includes(option.id) })),
        { label: '其他…', free: true, value: freeformTexts[question.id] || '', sel: !!currentSelections[question.id]?.includes('__freeform_other__') }] })),
      canSubmit: bubble.params.questions.every(({ id }) => {
        const choices = currentSelections[id];
        return choices?.length > 0 && (!mounted || !choices.includes('__freeform_other__') || !!freeformTexts[id]?.trim());
      }) };
  };

  const cursorMessageImages = message => (message.context?.selectedImages || []).map(image => image.path);
