  const chatQuestionWaiting = data => {
    const pending = data?.requests?.length ? data.requests : data?.list;
    if (!pending?.length) return {};
    const question = data.list?.length || pending.some(row => /^(async:|devin-elicitation:)/.test(row.id));
    return { waiting: question ? 'q:' : 'approval', waitingText: pending.map(row => row.text).filter(Boolean).join('\n') };
  };
  const extract = (history = false, knownTurns = [], pageSize = 0, nativeCursor = false) => {
    if (nativeCursor) return cursorCurrentChat(extract(history, knownTurns), pageSize || 120);
    if (remoteContext) return nativeConversationChat(history, pageSize || 120);
    const log = tabbedTranscript();
    const devinThread = log && (devinNodeSessionId(log) || activeThread());
    const devinData = devinThread && devinSessionData(devinThread);
    const devinPage = devinData?.messages?.length ? devinHistoryPage(devinMessages(devinThread, devinData), 120) : null;
    const panel = log || (tabbedSurface() ? null : findPanel());
    if (!panel && !log) {
      const modelEl = modelButton();
      const home = !hasComposer() && !activeThread() && agentList().length > 0;
      if (!modelEl && !hasComposer() && !home && !tabbedSurface() && !doc.querySelector('[data-request-input-dismiss]')) return null;
      return {
        _revision: chatRevision(), rect: [0, 0, 0, 0],
        items: [],
        capacityPresent: false,
        ...(tabbedSurface() || home ? { empty: true } : {}),
        global: [],
        busy: isBusy(),
        queued: legacyQueueRows(),
        subagents: subagents(),
        changed: changedCount(),
        ...(tabbedSurface() ? { session: devinSession(), workdir: workdirInfo(), devinActions: devinActionProfile(activeThread()) } : {}),
        readonly: !hasComposer(),
        mode: tabbedSurface() && activeThread() ? nativeSessionInfo(appForRenderer('tabbed-session'), activeThread(), 'mode').items.find(item => item.checked)?.label || null
          : tabbedModeChip()?.innerText.trim() || CONTROLS.mode()?.innerText.trim() || null,
        ...(tabbedSurface() ? { surface: tabbedSurface() } : {}),
        model: agentModelName(),
        permission: permissionLabel(), effort: effortName(),
        thread: activeThread(),
        title: agentState()?.title || '',
        context: contextPct(),
        draft: composerDraft(),
      };
    }
    const r = (log || panel)?.getBoundingClientRect() || { x: 0, y: 0, width: 0, height: 0 };
    const bubbleTimes = log ? null : editorBubbleTimes();
    const items = log ? devinItems(log, devinPage) : (panel ? topItems(panel) : []).flatMap(el => {
      const thoughts = thinkingInside(el).map((th, n) => thinkingItem(th, el, n));
      if (isThinking(el)) return thoughts.length ? thoughts : [thinkingItem(el, el, 0)];
      const main = messageItem(el);
      if (main.k === 'human' && !main.sentAt && bubbleTimes) {
        const at = bubbleTimes.byId.get(el.dataset.messageId || el.querySelector('[data-message-id]')?.dataset.messageId || '');
        if (at) main.sentAt = at;
      }
      if (main.k === 'assistant' && !main.h && !main.b && !main.images?.length) return thoughts;
      return [...thoughts, ...(main.k === 'tool' ? editorToolItems(el, main) : [main])];
    });
    const global = (panel ? buttonsIn(panel, true) : []).filter(x => !inItem(x.el) && !inQn(x.el)
      && !x.el.hasAttribute('data-request-input-dismiss') && !/^stop generation\b/i.test(x.label)).map(x => x.label);
    const modeEl = [...doc.querySelectorAll('.composer-unified-dropdown[data-mode]')].find(vis);
    const generation = bubbleTimes?.generation;
    const questionData = log ? devinQuestions() : questions();
    return {
      rect: [r.x, r.y, r.width, r.height].map(Math.round),
      _revision: chatRevision(),
      ...(devinPage ? { historyBefore: devinPage.before, earlier: devinPage.earlier } : {}),
      ...(generation ? { generation } : {}),
      items,
      global,
      busy: isBusy(),
      queued: tabbedSurface() ? devinQueued() : legacyQueueRows(),
      ...(tabbedTranscript() ? { queuedCount: devinQueueCount() } : {}),
      subagents: subagents(),
      changed: changedCount(),
      questions: questionData, ...chatQuestionWaiting(questionData),
      ...(log ? { devinTurnStart: items.filter(it => it.k === 'human' && Number.isFinite(it.sentAt)).at(-1)?.sentAt ?? null } : {}),
      ...(tabbedTranscript() ? { session: devinSession() } : {}),
      ...(tabbedSurface() ? { workdir: workdirInfo() } : {}),
      readonly: !hasComposer(),
      mode: tabbedSurface() && activeThread() ? nativeSessionInfo(appForRenderer('tabbed-session'), activeThread(), 'mode').items.find(item => item.checked)?.label || null
        : tabbedModeChip()?.innerText.trim() || (modeEl ? modeEl.innerText.trim() || modeEl.dataset.mode : null),
      permission: permissionLabel(), effort: effortName(),
      thread: activeThread(),
      title: agentState()?.title || '',
      model: agentModelName(),
      context: contextPct(),
      performance: log || tabbedSurface()
        ? nativePerformance(appForRenderer('tabbed-session'), activeThread(), agentRun(appForRenderer('tabbed-session'), activeThread()), agentModelName(), devinSessionData(activeThread()))
        : null,
      draft: composerDraft(),
      ...(tabbedSurface() ? { surface: tabbedSurface(), devinActions: devinActionProfile(activeThread()) } : {}),
    };
  };
  const nativeMarkdownItem = (id, kind, text, at, images = []) => ({ i: id, k: kind, t: text,
    ...(kind === 'human' && at ? { sentAt: at } : {}),
    ...(kind === 'assistant' ? { bodyFormat: 'markdown', h: esc(text).replace(/\n/g, '<br>') } : {}),
    ...(images.length ? { images } : {}) });
  const nativeConversationChat = async (history, limit, beforeItem = null, context = remoteContext) => {
    if (rendererUses(context.app, 'tabbed-session')) return devinReadSession(context.threadId,
      () => nativeConversationData(history, limit, beforeItem, context));
    return nativeConversationData(history, limit, beforeItem, context);
  };
  const nativeConversationData = async (history, limit, beforeItem, context) => {
    const { app, threadId: thread } = context;
    let items = [], earlier = false, before = 0, questions = null, title = '', draft, performanceData;
    if (rendererUses(app, 'editor-service')) {
      const { data, capability, decisions } = cursorPendingTool(thread);
      performanceData = data;
      const end = history && typeof beforeItem === 'string'
        ? data.fullConversationHeadersOnly.findIndex(row => beforeItem === row.bubbleId || beforeItem.startsWith(row.bubbleId + ':'))
        : history && Number.isFinite(context.before) ? context.before : data.fullConversationHeadersOnly.length;
      if (end < 0) throw new Error('历史起点已变化，请重新读取会话');
      const headers = data.fullConversationHeadersOnly.slice(Math.max(0, end - limit), end);
      const messages = await cursorMessages(thread, data, headers);
      const pending = new Map(decisions.map(decision => [decision.toolCallId, decision]));
      const rows = await Promise.all(messages.map(cursorNativeBubble));
      for (const [index, message] of messages.entries()) {
        const id = message.bubbleId, tool = message.toolFormerData;
        if (message.thinking?.text) items.push({ i: id + ':think', k: 'thinking', t: `Thoughts\n${message.thinking.text}`,
          live: !Number.isFinite(message.completedAtMs) && data.status === 'generating' });
        const row = rows[index];
        if (!row) continue;
        if (tool && pending.has(tool.toolCallId) && tool.name !== 'ask_question') {
          row.approvalId = tool.toolCallId;
          row.b = ['Run', 'Skip']; row.actions = [tool.toolCallId + ':accept', tool.toolCallId + ':reject'];
        }
        items.push(row);
      }
      items.push(...await cursorStructuredItems(thread, data));
      title = data.name || ''; draft = data.text;
      earlier = end > headers.length;
      before = headers[0]?.bubbleId || null;
      if (!history) questions = cursorNativeQuestions();
    } else {
      const data = devinSessionData(thread);
      performanceData = data;
      const failure = Object.entries(devinAgentRequests(thread)).findLast(([, request]) => request.method === 'session/prompt' && request.params?.sessionId === thread);
      const failed = failure?.[1].status === 'failed';
      const messages = devinMessages(thread, data), end = history && typeof beforeItem === 'string'
        ? Number(/^acp(\d+)/.exec(beforeItem)?.[1]) : history && Number.isFinite(context.before) ? context.before : messages.length;
      ({ items, before, earlier } = devinHistoryPage(messages, limit, end));
      const session = devinSessionRecord(thread);
      if (failed && !history)
        items.push({ i: 'acp' + messages.length + ':error', k: 'tool', src: 'devin', kind: 'error', t: failure[1].errorMessage, keep: true });
      title = session.title || '';
      questions = devinQuestions(thread);
    }
    if (history) {
      for (const item of items) { delete item.b; delete item.actions; delete item.btnItem; delete item.approvalId; }
      return { thread, items, earlier, before };
    }
    const scopes = [], run = agentRun(app, thread, scopes), changed = items.filter(item => item.kind === 'edit').length;
    const waiting = nativeWaiting(app, thread) || {};
    if (rendererUses(app, 'tabbed-session') && questions?.requests?.length) Object.assign(waiting, {
      waiting: JSON.stringify([thread, ...questions.requests.map(request => request.id)]),
      waitingKind: questions.requests.some(request => !request.id.startsWith('devin-permission:')) ? 'question' : '',
      waitingText: questions.requests.map(request => request.text).join('\n'),
    });
    return { thread, title, items, global: [], rect: [0, 0, 0, 0], busy: run?.status === 'running', readonly: false,
      _nativeState: { thread, title, run, busy: run?.status === 'running', host: remoteContext.host, workspace: remoteContext.cwd, ...waiting },
      queued: rendererUses(app, 'editor-service') ? (cursorPendingTool().data.queueItems || []).map(item => ({ id: item.id, t: item.query, src: 'cursor' })) : devinQueued(thread),
      questions, ...chatQuestionWaiting(questions), changed, subagents: [], earlier, historyBefore: before,
      model: agentModelName(), effort: effortName(), permission: null, context: rendererUses(app, 'tabbed-session') ? contextPct() : null,
      ...((rendererUses(app, 'tabbed-session') || rendererUses(app, 'editor-service')) ? { mode: nativeSessionInfo(app, thread, 'mode').items.find(item => item.checked)?.label || null } : {}),
      performance: nativePerformance(app, thread, run, agentModelName(), performanceData),
      ...(draft !== undefined ? { draft } : {}),
      ...(rendererUses(app, 'tabbed-session') ? { surface: tabbedSurface(), devinActions: devinActionProfile(thread),
        session: { key: thread, cwd: remoteContext.cwd }, workdir: { cwd: remoteContext.cwd } } : {}),
      ...(run?.startedAt ? { generation: { start: run.startedAt, end: run.status === 'running' ? null : run.completedAt || null } } : {}) };
  };
  const contextPct = () => {
    if (tabbedSurface()) {
      const thread = rendererUses(remoteContext?.app, 'tabbed-session') ? remoteContext.threadId : activeThread();
      const usage = devinSessionData(thread)?.status?.contextUsage;
      return usage?.size > 0 ? { pct: Math.round(Math.min(100, usage.used / usage.size * 100)), basis: 'used' } : null;
    }
    const el = [...doc.querySelectorAll('button, [role=button], [role=img]')].find(e => vis(e) && /^(?:Context(?:\s+usage)?|上下文用量)[:：]?\s*\d+%/i.test(((e.getAttribute('aria-label') || e.innerText || '').replace(/\s+/g, ' ').trim())));
    if (el) {
      const text = ((el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim());
      return { pct: Number(/(\d+)%/.exec(text)[1]), basis: /left|remaining|剩余/i.test(text) ? 'remaining' : 'used' };
    }
    const thread = activeThread();
    const indicator = [...doc.querySelectorAll('.composer-context-usage-indicator')].find(e => vis(e)
      && (!e.closest('[data-glass-agent-id]') || e.closest('[data-glass-agent-id]').getAttribute('data-glass-agent-id') === thread));
    const ring = indicator?.querySelector('.token-ring-progress');
    if (!ring) return null;
    const length = Number(ring.getAttribute('stroke-dasharray'));
    return { pct: Math.round(Math.max(0, Math.min(100, (1 - Number(ring.getAttribute('stroke-dashoffset')) / length) * 100))), basis: 'used' };
  };
  // Cursor's Agents window shows several agent cards, each with its own composer; the selected one is the
  // sidebar row with data-active.
