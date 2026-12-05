  // Current Devin keeps sessions in the ACP engine. Older builds own them in Redux.
  const devinClient = () => window.__remoteAgentDevinNative;
  const devinLegacy = () => window.__remoteAgentDevinLegacy ? devinClient() : null;
  const devinNativeId = id => devinLegacy() ? id.replace(/^devin-(?=acp\/)/, '') : id.startsWith('acp/') ? 'devin-' + id : id;
  const devinCliSession = id => id.replace(/^devin-/, '').startsWith('acp/devin-cli/');
  const devinLegacyState = () => devinLegacy().acpStore.getState().acp;
  const devinDirectoryRow = id => window.__remoteAgentDevinDirectory?.get(id.replace(/^devin-/, ''));
  let devinUiHandles;
  const devinUiSession = id => {
    if (!devinUiHandles) {
      devinUiHandles = new Map();
      for (const { values } of devinEditorContexts()) for (const value of values)
        if (value.sessionId && value.store && typeof value.resumeSession === 'function') devinUiHandles.set(value.sessionId, value);
    }
    return devinUiHandles.get(devinNativeId(id));
  };
  const devinEngineHandle = (id, method) => {
    const native = devinClient(), key = devinNativeId(id), engine = native.sharedAcpEngine;
    const handle = engine[method](key);
    if (handle) return handle;
    const provider = window.__remoteAgentDevinCreated?.get(key)
      || (native.isKnownSession(key) && native.sessionProviderId(key))
      || (key.startsWith('devin-acp/devin-cli/') && devinDirectoryRow(id) && 'devin-cli');
    return provider ? engine.hostFor(provider)[method](key) : null;
  };
  const devinSessionHandle = id => devinLegacy() ? null : devinUiSession(id) || devinEngineHandle(id, 'peekSession');
  const devinSessionData = id => devinLegacy() ? devinLegacyState().perSession[devinNativeId(id)] : devinSessionHandle(id)?.store.getState();
  const devinConfirmedTranscript = (id, data = devinSessionData(id), session = devinSessionRecord(id)) => {
    if (!session || !Array.isArray(data?.messages) || ['loading', 'failed'].includes(data.loadStatus)
        || data.connectorStates?.[session.providerId] === 'failed'
        || data.lastKnownTranscriptSummary && !['replayed', 'success'].includes(data.loadStatus)) return null;
    return data.messages;
  };
  const devinMessages = (id, data = devinSessionData(id)) => {
    if (!Array.isArray(data?.messages)) return [];
    if (devinLegacy()) return devinLegacy().getAllMessages(data);
    const rows = [...data.messages];
    rows.splice(data.optimisticInsertIndex ?? rows.length, 0, ...(data.optimisticMessages || []));
    return rows;
  };
  const devinSessionRecord = id => {
    if (!id) return null;
    const native = devinClient(), key = devinNativeId(id);
    const directory = devinDirectoryRow(id);
    if (devinLegacy()) {
      const row = devinLegacyState().sessions.find(session => session.sessionId === key);
      if (!row && (!directory || !devinCliSession(id))) return null;
      return { ...row, sessionId: key, providerId: row?.providerId || 'devin-cli',
        title: row?.title || directory?.title || '', cwd: row?.cwd || directory?.workspace || '',
        configOptions: row?.configOptions || [], status: row?.status || 'unknown' };
    }
    const known = native.isKnownSession(key);
    const row = native.getSessionRow(key), data = devinSessionData(id), info = data?.sessionInfo;
    if (!known && !directory && !info) return null;
    const providerId = native.sessionProviderId(key);
    // Check the newly used native cwd before localFilePath can remove dot segments.
    const cliInfoCwd = IS_WIN && providerId === 'devin-cli' && !directory?.workspace && typeof info?.cwd === 'string'
      && (!info.host || info.host === 'local') && (!info.hostId || info.hostId === 'local')
      && /^[a-z]:[\\/]/i.test(info.cwd) && !/[\\/]\.{1,2}(?:[\\/]|$)/.test(info.cwd) ? info.cwd : '';
    const active = data?.promptInFlight || data?.pendingPrompts > 0 || row && native.deriveAgentStatus(row).isWorking;
    return { ...info, sessionId: id.replace(/^devin-/, ''), providerId,
      title: info?.title || native.sessionTitle(key) || directory?.title || '',
      cwd: (providerId === 'devin-cli' ? directory?.workspace || cliInfoCwd : info?.cwd) || native.sessionCwdOf(key) || '',
      configOptions: info?.configOptions || native.sessionConfigOptions(key), status: data?.loadStatus === 'failed' ? 'unknown_error' : active ? 'active' : 'idle',
      updatedAt: row?.updated_at, latest_message_event_at: row?.latest_message_event_at,
      _meta: { ...info?._meta, 'cognition.ai/isArchived': row?.is_archived === true } };
  };
  const devinSessionModel = (id = remoteContext?.app === 'devin' ? remoteContext.threadId : activeThread()) => {
    const key = devinNativeId(id);
    const host = [...devinEditorContexts()].flatMap(context => context.values)
      .find(value => typeof value.peekSession === 'function' && value.peekSession(key));
    const options = host ? host.peekSession(key).store.getState().sessionInfo.configOptions : devinSessionRecord(id)?.configOptions;
    const config = options?.find(option => option.category === 'model');
    return config?.options.flatMap(group => group.options || [group]).find(option => option.value === config.currentValue);
  };
  const devinEditExcerpt = ({ oldText, newText }) => {
    const lines = text => typeof text === 'string' ? text.replace(/\r\n/g, '\n').split('\n') : [];
    const before = lines(oldText), after = lines(newText);
    let start = 0, oldEnd = before.length, newEnd = after.length;
    while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
    if (start === oldEnd && start === newEnd) return '原生工具未改变文件内容';
    while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
    const excerpt = (rows, end) => {
      const text = rows.slice(Math.max(0, start - 2), end + 2).join('\n');
      return text.length > 1800 ? text.slice(0, 1800) + '\n…' : text;
    };
    return `修改前\n${excerpt(before, oldEnd)}\n\n修改后\n${excerpt(after, newEnd)}`;
  };
  const devinMessageItems = (messages, prefix = 'acp', start = 0) => messages.flatMap((message, index) => {
    const id = prefix + (start + index), items = [];
    if (['user_message', 'agent_message', 'agent_thought'].includes(message.kind)) {
      const blocks = message.content || [];
      if (blocks.some(block => block._meta?.['cognition.ai/isOptimistic'])) return [];
      const text = devinMessageText(blocks);
      const images = devinMessageImages(message);
      const timestamp = blocks.find(block => block._meta?.['cognition.ai/timestamp'] != null)?._meta['cognition.ai/timestamp'];
      const at = (typeof timestamp === 'number' ? timestamp : Date.parse(timestamp || '')) || 0;
      if (message.kind === 'agent_thought') items.push({ i: id + ':think', k: 'thinking', t: `Thoughts\n${text}` });
      else if (text || images.length) items.push(nativeMarkdownItem(id, message.kind === 'user_message' ? 'human' : 'assistant', text, at, images));
    } else if (message.kind === 'tool_call') {
      const tool = message.content;
      const nativeContent = tool.content || [];
      const edits = nativeContent.filter(block => block.type === 'diff' && typeof block.newText === 'string');
      const output = nativeContent.flatMap(block => block.type === 'content' && block.content?.type === 'text' ? [block.content.text]
        : edits.includes(block) ? [devinEditExcerpt(block)] : []).join('\n').slice(0, 4000);
      const file = tool.locations?.[0]?.path || edits[0]?.path;
      items.push({ i: id, k: 'tool', src: 'devin', kind: tool.kind === 'execute' ? 'command' : tool.kind || 'other', t: tool.title || '',
        cmd: typeof tool.rawInput?.command === 'string' ? tool.rawInput.command : '',
        output, ...(file ? { f: file } : {}),
        done: tool.status === 'completed', ...(tool.status === 'failed' ? { keep: true } : {}) });
      const images = nativeContent.filter(block => block.type === 'content' && block.content?.type === 'image')
        .map(block => `data:${block.content.mimeType};base64,${block.content.data}`);
      if (images.length) items.push(nativeMarkdownItem(id + ':images', 'assistant', '', 0, images));
    } else if (message.kind === 'plan') {
      const entries = message.content.entries;
      items.push({ i: id, k: 'tasks', total: entries.length, done: entries.filter(step => step.status === 'completed').length,
        items: entries.map(step => ({ t: step.content, status: step.status === 'completed' ? 'done' : step.status })) });
    } else if (['subagent', 'scripted_run', 'workflow_run'].includes(message.kind)) {
      const child = message.childMessages, offset = Math.max(0, child.length - 60);
      items.push({ i: id, k: 'tool', src: 'devin', kind: 'other', t: message.title || message.task || '子 Agent',
        status: message.status, done: message.status !== 'running',
        children: [{ id: id + ':' + (message.runId || message.agentId || message.scriptedRunId || message.workflowRunId),
          title: message.title || message.task || '子 Agent', items: devinMessageItems(child.slice(offset), id + ':child:', offset) }] });
    }
    return items.map(item => ({ ...item, src: 'devin' }));
  });
  const devinSessions = () => (devinLegacy() ? devinLegacyState()?.sessions || [] : devinClient()?.listedSessions?.() || [])
    .filter(row => row?.sessionId).map(row => devinSessionRecord(row.sessionId)).filter(Boolean);
  const devinRequestRecords = () => window.__remoteAgentDevinRequests ||= new Map();
  const devinAgentRequests = id => {
    if (devinLegacy()) return Object.fromEntries(Object.entries(devinLegacyState().agentRequests.byId)
      .filter(([, row]) => !id || row.params?.sessionId === devinNativeId(id)));
    const rows = [...devinRequestRecords()].filter(([, row]) => !id || row.params.sessionId === id);
    const data = id && devinSessionData(id), turn = data?.currentTurnId;
    if (turn != null && turn !== '' && !rows.some(([, row]) => row.turnId === turn || row.method === 'session/prompt' && row.status === 'started')) {
      const user = devinMessages(id).findLast(row => row.kind === 'user_message');
      const meta = user?.content?.find(block => block._meta?.['cognition.ai/clientMessageId'])?._meta;
      const at = user?.content?.[0]?._meta?.['cognition.ai/timestamp'];
      rows.push([turn, { id: turn, method: 'session/prompt', params: { sessionId: id,
        _meta: { 'cognition.ai/clientMessageId': meta?.['cognition.ai/clientMessageId'] } },
        status: data.promptInFlight ? 'started' : data.lastPromptStopReason || data.turnStats?.[turn]?.cause === 'complete' ? 'completed' : 'unknown',
        ...(!data.promptInFlight && data.lastPromptStopReason ? { result: { stopReason: data.lastPromptStopReason } } : {}),
        startedAt: typeof at === 'number' ? at : Date.parse(at || '') || 0, completedAt: 0 }]);
    }
    return Object.fromEntries(rows);
  };
  const devinTaskTerminal = (request, reason, ended, failed) => {
    if (!ended) return null;
    if (reason === 'cancelled') return { status: 'cancelled' };
    if (failed) return { status: 'failed', error: String(request?.errorMessage || '').slice(0, 400) };
    if (request?.status === 'completed' || ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal'].includes(reason))
      return { status: 'completed' };
    return null;
  };
  const devinCancelState = (thread, handle = devinSessionHandle(thread)) => {
    const data = handle?.store.getState(), session = devinSessionRecord(thread);
    if (!data || !session) return null;
    const messages = devinMessages(thread, data), index = messages.findLastIndex(message => message.kind === 'user_message');
    const user = messages[index], human = index < 0 ? null
      : devinMessageItems([user], 'acp', index).find(item => item.k === 'human');
    const flights = Object.entries(devinAgentRequests(thread)).filter(([, row]) => row.method === 'session/prompt'
      && row.params?.sessionId === thread && row.status === 'started');
    const [key, request] = flights.length === 1 ? flights[0] : [];
    const clientId = request?.params?._meta?.['cognition.ai/clientMessageId'];
    const userClientId = user?.content?.find(block => block._meta?.['cognition.ai/clientMessageId'])?._meta['cognition.ai/clientMessageId'];
    const prompt = request?.params?.prompt;
    const promptMatches = prompt === undefined || Array.isArray(prompt) && prompt.every(block => block.type === 'text' && typeof block.text === 'string')
      && devinNativePromptMatches(human?.t, prompt.map(block => block.text).join('\n'));
    const pending = Object.entries(devinClientRequests(thread)).map(([key, row]) => ({ key, providerId: row.providerId,
      id: row.request.id, method: row.request.method }));
    // A devinSend request UUID is not the native currentTurnId. Before the RPC
    // resolves it has no record.turnId; exact prompt + client-message ownership
    // binds it instead. Freeze both identities, never equate or substitute them.
    const requestIdentity = !!request && key === String(request.id);
    const clientOwned = typeof clientId === 'string' && !!clientId && clientId === userClientId && Array.isArray(prompt) && promptMatches;
    const turnOwned = key === String(data.currentTurnId) || request?.turnId === data.currentTurnId;
    const ownedFlight = flights.length === 1
      && requestIdentity && (request.turnId == null || request.turnId === data.currentTurnId)
      && (turnOwned || clientOwned)
      && (clientId == null || typeof clientId === 'string' && !!clientId && clientId === userClientId) && promptMatches;
    const inFlight = data.promptInFlight === true && ownedFlight;
    // A paused prompt needs its unique actual permission RPC. A stale or
    // ambiguous outgoing record cannot be bypassed using that permission.
    const waiting = data.promptInFlight === false && pending.length === 1
      && pending[0].method === 'session/request_permission' && pending[0].providerId === session.providerId
      && (flights.length === 0 || ownedFlight);
    const nativeRequest = request ? { key, id: request.id, direction: 'outgoing_prompt', turnId: request.turnId ?? null,
      clientMessageId: clientId ?? null, prompt: Array.isArray(prompt) ? prompt.map(block => block.text).join('\n') : null }
      : waiting ? { key: pending[0].key, id: pending[0].id, direction: 'incoming_permission', turnId: data.currentTurnId } : null;
    const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 4096
      || typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    const turnId = data.currentTurnId;
    const messageId = user?.content?.find(block => block.messageId != null)?.messageId;
    const terminals = [...devinRequestRecords().values()].filter(row => row.method === 'session/prompt'
      && row.params?.sessionId === thread && (row.turnId == null || row.turnId === turnId)
      && !!userClientId && row.params._meta?.['cognition.ai/clientMessageId'] === userClientId
      && ['completed', 'failed'].includes(row.status));
    const nativeOutcome = terminals.length === 1 ? terminals[0] : null;
    const ownsTurn = identifier(turnId) && !!human && (turnId === userClientId || turnId === messageId || !!nativeOutcome);
    const cause = data.turnStats?.[turnId]?.cause;
    const reason = nativeOutcome?.result?.stopReason ?? (cause === 'complete' ? data.lastPromptStopReason : null);
    const terminal = devinTaskTerminal(nativeOutcome, reason, ownsTurn && terminals.length <= 1
      && data.promptInFlight === false && data.pendingPrompts === 0 && !data.optimisticMessages?.length
      && !pending.length && !flights.length, nativeOutcome?.nativeFailure === true);
    return { thread, providerId: session.providerId, turnId, terminal,
      active: identifier(data.currentTurnId) && String(data.currentTurnId).length <= 300
        && !!nativeRequest?.key && identifier(nativeRequest.id) && !!human
        && (inFlight || waiting) && [0, 1].includes(data.pendingPrompts)
        && !data.optimisticMessages?.length && session.status !== 'unknown_error'
        && data.turnStats?.[data.currentTurnId]?.cause !== 'complete',
      human: human ? { i: human.i, t: human.t, clientMessageId: userClientId ?? null } : null,
      request: nativeRequest,
      stopReason: !data.promptInFlight && data.pendingPrompts === 0 && !data.optimisticMessages?.length
        ? data.lastPromptStopReason ?? null : null,
      pending };
  };
  const devinSend = async (provider, request, requestId = crypto.randomUUID()) => {
    const legacy = devinLegacy();
    if (legacy) {
      const id = request.params.sessionId;
      // The legacy cancel thunk also replies to outstanding requests. The
      // current exact-turn stop needs its own native cancellation evidence.
      if (request.method === 'session/cancel') throw new Error('此 Devin 版本未提供已核对的原生轮次停止');
      if (id && devinSessionRecord(id)?.providerId !== provider) throw new Error('Devin 原生请求与会话连接器不匹配');
      const send = legacy.tryGetAcpSingleton('sendAgentRequest');
      if (typeof send !== 'function') throw new Error('Devin 原生连接尚未就绪');
      const result = await legacy.acpStore.dispatch(legacy.sendAgentRequestThunk(provider,
        id ? { ...request, params: { ...request.params, sessionId: devinNativeId(id) } } : request, send));
      if (request.method === 'session/set_config_option') {
        const { configId, value } = request.params;
        const option = result?.configOptions?.find(option => option.id === configId);
        if (option?.currentValue !== value
            || devinSessionRecord(id)?.configOptions.find(option => option.id === configId)?.currentValue !== value)
          throw new Error('Devin 尚未确认原生设置变更');
      }
      return result;
    }
    const records = devinRequestRecords(), record = { id: requestId, method: request.method, params: request.params,
      status: 'started', startedAt: Date.now(), createdAt: Date.now() };
    records.set(requestId, record);
    const handle = request.params.sessionId && devinSessionHandle(request.params.sessionId);
    if (request.method === 'session/prompt') handle.store.getState().setPromptInFlight(true);
    try {
      const nativeRequest = { ...request, params: { ...request.params,
        ...(request.params.sessionId ? { sessionId: devinNativeId(request.params.sessionId) } : {}) } };
      const result = await (handle ? handle.connection.send(nativeRequest) : devinClient().sharedAcpEngine.send(provider, nativeRequest));
      Object.assign(record, { status: 'completed', completedAt: Date.now(), result });
      if (request.method === 'session/prompt') {
        record.turnId = handle.store.getState().currentTurnId;
        handle.store.getState().setPromptInFlight(false, result.stopReason);
      }
      if (request.method === 'session/set_config_option') handle.store.getState().replaceConfigOptions(result.configOptions);
      if (request.method === 'session/new') {
        const host = devinClient().sharedAcpEngine.hostFor(provider), created = host.adoptCreatedSession(result.sessionId, result);
        (window.__remoteAgentDevinCreated ||= new Map()).set(devinNativeId(result.sessionId), provider);
        host.preloadSession(result.sessionId);
        created.release();
      }
      return result;
    } catch (error) {
      Object.assign(record, { status: 'failed', completedAt: Date.now(), errorMessage: String(error.message || error),
        nativeFailure: Number.isInteger(error.jsonRpcCode) && error.delivery?.stage !== 'outcome-unknown' });
      if (request.method === 'session/prompt') handle.store.getState().setPromptInFlight(false);
      throw error;
    }
  };
  const devinClientRequests = id => {
    if (devinLegacy()) return Object.fromEntries(Object.entries(devinLegacyState().clientRequests)
      .filter(([, row]) => {
        if (row.status !== 'pending') return false;
        const { method, params } = row.request;
        const session = method === 'ext/method' && params.method === '_session/elicitation' ? params.params?.sessionId : params.sessionId;
        return session && (session.startsWith('acp/') ? session : `acp/${row.providerId}/${session}`) === devinNativeId(id);
      }));
    const session = devinSessionRecord(id), pending = devinSessionHandle(id)?.pendingRequests;
    return Object.fromEntries([...(pending || [])].map(([key, request]) => {
      const params = request.method === 'ext/method' && request.params.method === '_session/elicitation'
        ? { ...request.params, params: { ...request.params.params, sessionId: id } } : { ...request.params, sessionId: id };
      return [key, { providerId: session.providerId, status: 'pending', request: { ...request, params } }];
    }));
  };
  const devinReadSession = async (id, read) => {
    const legacy = devinLegacy();
    if (legacy) {
      if (!devinSessionRecord(id) && devinCliSession(id)) await nativeSessionCatalog('devin', [id]);
      const session = devinSessionRecord(id);
      if (!session) throw new Error('Devin 尚未在这个窗口提供该会话：' + id);
      let data = devinSessionData(id);
      const connector = data?.connectorStates?.[session.providerId];
      if (!data?.messages || data.lastKnownTranscriptSummary || connector === 'failed') {
        const { workspaceFolders, homeDir } = devinLegacyState();
        await legacy.acpStore.dispatch(legacy.loadSessionThunk({ sessionId: devinNativeId(id), workspaceFolders,
          homeDir: homeDir || undefined, force: connector === 'failed', caller: 'transcripts', skipQueueDrain: true }));
        data = devinSessionData(id);
      }
      if (data?.connectorStates?.[session.providerId] === 'failed') throw new Error('Devin 原生会话读取失败：' + id);
      if (!data?.messages || data.lastKnownTranscriptSummary) throw new Error('Devin 原生会话尚未就绪：' + id);
      return await read(null, data);
    }
    const ui = devinUiSession(id);
    let handle = ui || devinEngineHandle(id, 'acquire');
    if (!handle && devinNativeId(id).startsWith('devin-acp/devin-cli/')) {
      await nativeSessionCatalog('devin', [id]);
      handle = devinEngineHandle(id, 'acquire');
    }
    if (!handle) throw new Error('Devin 尚未在这个窗口提供该会话：' + id);
    try {
      const { store } = handle;
      handle.resumeSession();
      let data = store.getState();
      if (data.loadStatus === 'loading') {
        let stop, timer;
        const timeout = taskTiming.devin_load;
        try {
          data = await new Promise((resolve, reject) => {
            const changed = state => { if (state.loadStatus !== 'loading') resolve(state); };
            timer = setTimeout(() => reject(new Error(`Devin 原生会话 loadStatus=loading 超时（${timeout}ms，${id}）`)), timeout);
            stop = store.subscribe(changed);
            changed(store.getState());
          });
        } finally { clearTimeout(timer); stop?.(); }
      }
      if (data.loadStatus === 'failed') throw new Error(`Devin 原生会话 loadStatus=failed（${id}）：${data.loadErrorKind}`);
      return await read(handle, data);
    } finally { if (!ui) handle.release(); }
  };
  const devinWatch = (changed, thread = '') => {
    if (devinLegacy()) return { refresh() {}, stop: devinLegacy().acpStore.subscribe(changed) };
    const native = devinClient(); let handle, owned, stop, selected;
    const refresh = () => {
      devinUiHandles = null;
      const id = thread || activeThread();
      const ui = id && devinUiSession(id);
      if (id === selected && (!id || handle && (!ui || ui === handle))) return;
      stop?.(); if (owned) handle.release(); selected = id;
      handle = id ? ui || devinEngineHandle(id, 'acquire') : null;
      owned = !!handle && !ui;
      stop = handle?.store.subscribe(changed); handle?.resumeSession();
    };
    const feed = native.subscribeSessionFeed(() => { refresh(); changed(); });
    const observer = new MutationObserver(() => { const before = selected; refresh(); if (before !== selected) changed(); });
    observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-active'] });
    refresh();
    return { refresh, stop() { feed(); observer.disconnect(); stop?.(); if (owned) handle.release(); } };
  };
  const devinMessageText = blocks => {
    let text = '', stream = null, hasText = false;
    for (const block of blocks || []) {
      if (block.content?.type !== 'text') continue;
      const next = block._meta?.['cognition.ai/streamingMessageId'];
      if (hasText && (!next || next !== stream)) text += '\n';
      text += block.content.text;
      stream = next; hasText = true;
    }
    return text;
  };
  const devinMessageImages = message => (message?.content || []).filter(block => block.content?.type === 'image')
    .map(block => `data:${block.content.mimeType};base64,${block.content.data}`);
  const THINKING_ROOT = '.ui-thinking-collapsible, .chat-thinking-box, .highlight-wrapper';
  const ROW_SEL = `${ITEM_SEL}, ${THINKING_ROOT}`;
  const topItems = panel => [...panel.querySelectorAll(ROW_SEL)].filter(e => vis(e) && !e.parentElement?.closest(ROW_SEL));
  const thinkingHeaderEl = el => el.matches('.ui-thinking-collapsible')
    ? el.querySelector('.ui-collapsible-header')
    : el.matches('.chat-thinking-box')
      ? (el.querySelector('.chat-used-context-label .monaco-button, .chat-used-context-label button') || el.querySelector('.chat-used-context-label'))
      : el.querySelector('[class*="event-header"]');
  // Devin's expanded header is not the toggle; the chevron button is.
  const thinkingToggleEl = el => el.querySelector('button[aria-expanded]') || thinkingHeaderEl(el);
  const thinkingBodyEl = el => el.matches('.ui-thinking-collapsible')
    ? el.querySelector('.ui-collapsible-content')
    : el.matches('.chat-thinking-box')
      ? el.querySelector('.chat-thinking-item')
      : el.querySelector('.ui-collapsible-content, .self-start');
  const thinkingPlain = el => (thinkingBodyEl(el)?.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+$/, '');
  const thinkingTitleOf = el => (thinkingHeaderEl(el)?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const thinkingLive = el => el.classList.contains('chat-thinking-active')
    || !!el.querySelector('[data-loading]')
    || /^thinking\b/i.test(thinkingTitleOf(el));
  const thinkingNodes = () => {
    const rooted = [...doc.querySelectorAll(THINKING_ROOT)].filter(el => el.matches('.ui-thinking-collapsible, .chat-thinking-box') || /^(thinking|thoughts|thought(?: for)? )\b/i.test(thinkingTitleOf(el)));
    const rows = [...doc.querySelectorAll('[data-message-kind="thinking"]')].filter(el => !rooted.some(r => r === el || r.contains(el) || el.contains(r)));
    return [...rooted, ...rows];
  };
  // 'live' is still generating; 'done' has finished and folded its body away.
  const closedThinkingIndexes = (which = 'live') => {
    const idxs = thinkingNodes().flatMap((el, i) => {
      const live = thinkingLive(el);
      if (which === 'live' ? !live : live) return [];
      if (thinkingPlain(el).trim()) return [];
      const header = thinkingToggleEl(el);
      if (!header || header.getAttribute('aria-expanded') === 'true') return [];
      return [i];
    });
    // Finished blocks: read the newest ones. Older traces are optional.
    return (which === 'done' ? idxs.slice(-2) : idxs.slice(0, 4));
  };
  const clickThinking = indexes => {
    const nodes = thinkingNodes();
    for (const i of indexes || []) nodes[i] && thinkingToggleEl(nodes[i])?.click();
    return true;
  };
  // The current layout can change inside an IDE window without changing its window configuration.
  const devinSurface = () => {
    if (IS_WIN) {
      const shell = document.querySelector('.desktop-shell-root');
      if (shell) return getComputedStyle(shell).visibility === 'hidden' ? 'editor' : 'agent';
    }
    const modes = [...document.querySelectorAll('button[id*="devin-editor-mode-menu"]')];
    if (modes.length) {
      const picker = modes.find(vis);
      return picker && codexFiberProps(picker, 24).find(p => p.mode === 'agent' || p.mode === 'editor')?.mode || null;
    }
    const segments = [...document.querySelectorAll('button.switch-segment')];
    const seg = segments.find(e => vis(e) && e.classList.contains('active'));
    if (seg) return seg.classList.contains('agent-segment') ? 'agent' : 'editor';
    if (segments.length) return null;
    const configuration = window.vscode?.context?.configuration?.();
    if (configuration?.product?.applicationName !== 'devin-desktop' || typeof configuration.desktopShellOwnsWindow !== 'boolean') return null;
    return configuration.desktopShellOwnsWindow ? 'agent' : 'editor';
  };
  const devinRowSession = s => {
    const id = s?.sessionId || s?.devin_id || '';
    if (!id) return '';
    const nativeId = id.replace(/^devin-/, '');
    if (nativeId.startsWith('acp/')) return nativeId;
    return devinSessions().find(session => session.providerId === 'devin-cloud'
      && session.sessionId === `acp/devin-cloud/${nativeId}`)?.sessionId || '';
  };
  const devinNodeSessionId = el => {
    const props = codexFiberProps(el, Infinity);
    const id = props.find(p => typeof p.sessionId === 'string' && p.sessionId)?.sessionId
      || props.map(p => devinRowSession(p.session) || devinRowSession({ devin_id: p.value?.devinId })).find(Boolean) || '';
    return devinRowSession({ sessionId: id });
  };
  const devinCatalogRow = session => ({
    id: devinRowSession(session), title: session.title || '', titleNative: !!session.title, titleAt: Date.now(),
    workspace: session.cwd || '', running: ['active', 'pending', 'canceling'].includes(session.status), lastUsed: 0,
  });
  const devinTranscriptRows = log => !log ? [] : log.matches('[data-chat-history-variant]')
    ? [...log.querySelectorAll('[data-transcript-row-key]')].filter(row => row.closest('[data-chat-history-variant]') === log)
    : [...log.children];
  // One extraction sees one synchronous ACP transcript snapshot. Index it
  // once per session, not once per mounted element (row + nested message).
  let devinTranscriptRead = null;
  const withDevinTranscriptRead = fn => {
    const previous = devinTranscriptRead;
    devinTranscriptRead = { rows: new WeakMap(), sessions: new Map() };
    try { return fn(); } finally { devinTranscriptRead = previous; }
  };
  const devinTranscriptIndex = el => {
    const row = el.closest('[data-transcript-row-key]');
    if (!row?.closest('[data-chat-history-variant]')) return null;
    const read = devinTranscriptRead;
    if (read?.rows.has(row)) return read.rows.get(row);
    const props = codexFiberProps(row, 40);
    const data = props.find(p => p.row)?.row;
    const sessionId = devinNodeSessionId(row);
    let index;
    if (read && (!data?.memberIds || Array.isArray(data.memberIds))) {
      let byId = read.sessions.get(sessionId);
      if (!byId) {
        byId = new Map();
        devinMessages(sessionId).forEach((message, i) => {
          if (!byId.has(message.id)) byId.set(message.id, i);
        });
        read.sessions.set(sessionId, byId);
      }
      const indices = [data?.item?.id, ...(data?.memberIds || [])]
        .map(id => byId.get(id)).filter(Number.isInteger);
      index = indices.length ? Math.min(...indices) : -1;
    } else index = devinMessages(sessionId)?.findIndex(message => message.id === data?.item?.id || data?.memberIds?.includes(message.id));
    const value = index >= 0 ? index : null;
    read?.rows.set(row, value);
    return value;
  };
  const surfaceTarget = (to, select = false) => {
    if (IS_WIN && select) {
      const api = codexFiberProps(document.querySelector('#chat'), Infinity)
        .find(props => props.vscodeAPI?.executeCommand)?.vscodeAPI;
      if (!api) throw new Error('Devin 原生视图切换入口尚未就绪');
      return api.executeCommand(to === 'agent' ? 'workbench.action.switchToWindsurfAgentWindowMode'
        : 'workbench.action.switchFromWindsurfAgentWindowToNormalMode').then(() => true);
    }
    const seg = [...document.querySelectorAll(`button.switch-segment.${to}-segment`)].find(vis);
    if (seg) { if (select) { seg.click(); return true; } return center(seg); }
    const picker = [...document.querySelectorAll('button[id*="devin-editor-mode-menu"]')].find(vis);
    if (!picker) return null;
    if (!select) return center(picker);
    const props = codexFiberProps(picker, 24).find(p => (p.mode === 'agent' || p.mode === 'editor') && typeof p.onSelect === 'function');
    if (!props) throw new Error('Devin 原生视图切换入口尚未就绪');
    props.onSelect(to);
    return true;
  };
  const transcriptVisible = () => { const l = devinLog(); return (!!l && vis(l)) || [...doc.querySelectorAll('[data-slate-editor="true"][role="textbox"]')].some(vis); };
  // IDE history is a native conversation picker, separate from the Agents sidebar.
  const sessionSearchTarget = () => {
    const b = [...document.querySelectorAll('button[aria-label]')].find(e => vis(e) && !e.disabled
      && ['Past Conversations', 'Search agents'].some(label => nativeLabel(e.getAttribute('aria-label'), label, true)));
    const input = doc.querySelector('input[data-kb-navigate]');
    return b ? { ...center(b), open: !!input && vis(input) } : null;
  };
  const devinPickerSessions = async () => {
    const native = devinClient();
    let sessions = devinSessions().filter(session => !session._meta?.['cognition.ai/isArchived']);
    const connectors = native.tryGetAcpSingleton('connectorService');
    if (connectors?.hasReceivedConnectors()) {
      const ids = new Set(connectors.getConnectors().map(c => c.id));
      sessions = sessions.filter(s => s.providerId === 'cascade' || ids.has(s.providerId));
    }
    return sessions.sort((a, b) => (Date.parse(b.latest_message_event_at || b.updatedAt) || 0) - (Date.parse(a.latest_message_event_at || a.updatedAt) || 0));
  };
  const sessionPickerRows = async (catalog = false) => {
    if (catalog) {
      const selected = devinTabs().find(tab => tab.active)?.id;
      return (await devinPickerSessions()).map(session => ({ ...devinCatalogRow(session), current: session.sessionId === selected }));
    }
    const rows = [...doc.querySelectorAll('div[data-kb-navigate="true"][tabindex="0"]')].flatMap(row => {
      const session = codexFiberProps(row, 12).find(p => devinRowSession(p.session))?.session;
      return session ? [{ id: devinRowSession(session), title: session.title || '', titleNative: !!session.title,
        titleAt: Date.now(), workspace: session.cwd || '', running: ['active', 'pending', 'canceling'].includes(session.status) }] : [];
    });
    if (rows.length) return rows;
    const w = [...document.querySelectorAll('.quick-input-widget')].find(vis);
    if (!w) return null;
    const sessions = await devinPickerSessions();
    return [...w.querySelectorAll('.monaco-list-row')].filter(vis).map(row => {
      const title = ((row.querySelector('.label-name') || row).innerText || '').trim().split('\n')[0].slice(0, 80);
      const session = sessions[Number(row.getAttribute('data-index'))];
      return { id: devinRowSession(session), title: session?.title || title, titleNative: !!session?.title, titleAt: Date.now(), running: ['active', 'pending', 'canceling'].includes(session?.status) };
    }).filter(r => r.title && r.id);
  };
  // Devin sessions use native ids. The Editor surface keeps the open sessions as tabs above
  // the transcript (the active one has the active-tab background); the Agent surface uses the sidebar.
  const sessNorm = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  // The tabs live in the chat panel (#chat) even when the open session is empty and has no transcript.
  const devinTabEls = () => [...document.querySelectorAll('#chat [draggable="true"]')].filter(e => vis(e) && /h-\[34px\]/.test(String(e.className)));
  const devinTabs = () => devinTabEls().map(t => {
    const id = devinRowSession({ sessionId: codexFiberProps(t, 24).find(p => p.sessionId)?.sessionId });
    const session = devinSessionRecord(id);
    return { id, title: session?.title || sessNorm((t.querySelector('span') || t).innerText),
      titleNative: !!session?.title, titleAt: Date.now(), active: /bg-ide-tab-active-background-color/.test(String(t.className)) };
  }).filter(t => t.title);
  const devinSession = () => {
    if (!devinLog() && !devinSurface()) return null;
    const tabs = devinTabs(), surface = devinSurface();
    const active = agentList().find(a => a.current);
    const tab = surface === 'editor' ? devinTabEls()[tabs.findIndex(t => t.active)] : null;
    const node = devinLog() || tab || [...doc.querySelectorAll('[data-slate-editor="true"][role="textbox"]')].find(vis)
      || (surface === 'editor' ? doc.querySelector('.editor-group-container.has-pending-new-session-welcome [data-slate-editor="true"][role="textbox"]') : null);
    const key = (surface === 'agent' ? active?.id : '') || devinNodeSessionId(node);
    const session = devinSessionRecord(key);
    const title = (surface === 'editor' ? tabs.find(t => t.active)?.title : active?.title) || '';
    return { key, title, surface, tabs, cwd: (surface === 'agent' ? active?.workspace : '') || session?.cwd || active?.workspace || '' };
  };
  const devinTabTarget = id => {
    const el = devinTabEls().find(t => codexFiberProps(t, 24).some(p => devinRowSession(p) === id));
    if (!el) return null;
    const r = (el.querySelector('span') || el).getBoundingClientRect();
    return { x: r.x + Math.min(r.width / 2, 40), y: r.y + r.height / 2 };
  };
  const clickDevinTab = id => {
    const el = devinTabEls().find(t => codexFiberProps(t, 24).some(p => devinRowSession(p) === id));
    if (!el) return false;
    el.click();
    return true;
  };
  // The tab's own close button (an icon at its right edge, hover-revealed); null while it has no size.
  const devinTabCloseTarget = id => {
    const el = devinTabEls().find(t => codexFiberProps(t, 24).some(p => devinRowSession(p) === id));
    const b = el?.querySelector('button');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return r.width > 2 && r.height > 2 ? { x: r.x + r.width * 0.78, y: r.y + r.height / 2 } : null;
  };
  const clickDevinTabClose = id => {
    const el = devinTabEls().find(t => codexFiberProps(t, 24).some(p => devinRowSession(p) === id));
    el.querySelector('button').click();
  };
  const sessionPickerTarget = async (id, select = false) => {
    const nativeRow = [...doc.querySelectorAll('div[data-kb-navigate="true"][tabindex="0"]')]
      .find(row => codexFiberProps(row, 12).some(p => devinRowSession(p.session) === id));
    if (nativeRow) {
      if (select) {
        const props = codexFiberProps(nativeRow, 12).find(p => devinRowSession(p.session) === id && typeof p.onOpen === 'function');
        if (!props) return null;
        props.onOpen();
        return true;
      }
      nativeRow.scrollIntoView({ block: 'nearest' });
      return center(nativeRow);
    }
    const index = (await devinPickerSessions()).findIndex(s => devinRowSession(s) === id);
    if (index < 0) return null;
    const widget = [...document.querySelectorAll('.quick-input-widget')].find(vis);
    const scroller = widget?.querySelector('.monaco-list .monaco-scrollable-element');
    const first = widget?.querySelector('.monaco-list-row');
    if (scroller && first) {
      scroller.scrollTop = index * first.getBoundingClientRect().height;
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    const row = [...(widget?.querySelectorAll('.monaco-list-row') || [])].find(r => Number(r.getAttribute('data-index')) === index);
    if (!row) return null;
    if (select) { row.click(); return true; }
    row.scrollIntoView({ block: 'nearest' });
    return center(row);
  };

  // Devin "Revert to this point": a hover-only button at the left edge of a user message row.
  // Unverified on the live window (never clicked while developing); the dialog is read generically.
  const revertTarget = (i, part) => {
    const row = [...(devinLog()?.children || [])].find(r => itemKey(r) === i);
    if (!row || !row.querySelector('[role=group][aria-label="User message"]')) return null;
    if (part === 'row') { row.scrollIntoView({ block: 'center' }); return center(row); }
    const b = [...row.querySelectorAll('button')].find(x => /absolute/.test(x.className) && /left-full/.test(x.className));
    return b && vis(b) ? center(b) : null;
  };
  // Revert opens a preview that either confirms by itself (no file changes to undo: the transcript just
  // rewinds, no dialog) or, after ~0.5 s, a dialog listing the file changes with an "Apply these reverts"
  // checkbox and a Confirm (or Force revert) button.
  const revertConfirmBtn = () => [...document.querySelectorAll('button')].find(b => vis(b) && /^(Confirm|Force revert)$/.test((b.innerText || '').trim()) && !b.closest('[data-band-item]'));
  const revertDialogEl = () => {
    const b = revertConfirmBtn();
    if (!b) return null;
    const d = b.closest('[role="dialog"], [role="alertdialog"]');
    if (d) return d;
    let p = b;
    for (let i = 0; i < 8 && p.parentElement; i++) {
      p = p.parentElement;
      if (/^(fixed|absolute)$/.test(getComputedStyle(p).position) && p.getBoundingClientRect().width > 200) return p;
    }
    return b.parentElement?.parentElement || null;
  };
  const revertDialog = () => {
    const d = revertDialogEl();
    if (!d) return null;
    const box = d.querySelector('input[type="checkbox"]');
    return {
      title: ((d.querySelector('h1, h2, h3') || {}).innerText || '').trim().slice(0, 120),
      body: (d.innerText || '').trim().slice(0, 1200),
      apply: box ? box.checked : null,
      force: /force/i.test(revertConfirmBtn()?.innerText || ''),
    };
  };
  const revertDialogButton = which => {
    const d = revertDialogEl();
    if (!d) return null;
    if (which === 'toggle') { const t = d.querySelector('label') || d.querySelector('input[type="checkbox"]'); return t ? center(t) : null; }
    const cancel = b => /cancel|close|取消|关闭/i.test((b.innerText || b.getAttribute('aria-label') || '').trim());
    const btns = [...d.querySelectorAll('button')].filter(vis);
    const b = which === 'cancel' ? btns.find(cancel) : revertConfirmBtn();
    return b ? center(b) : null;
  };
  // Is the user message still in the transcript, and what is the highest index mounted?
  const revertState = i => {
    const rows = [...(devinLog()?.children || [])];
    const nums = rows.map(r => Number(/^acp(\d+)/.exec(itemKey(r) || '')?.[1])).filter(n => Number.isFinite(n));
    const row = rows.find(r => itemKey(r) === i);
    return { rowHas: !!row && !!row.querySelector('[role=group][aria-label="User message"]'), max: nums.length ? Math.max(...nums) : -1 };
  };

  // Devin thoughts by item id (acpN:think): the row's chevron, its open state, and its body text
  // (same lines devinItems reads: the event group minus its title). Collapsed rows carry no body.
  const thoughtRow = id => [...(devinLog()?.children || [])].find(r => itemKey(r) === String(id).replace(/:think$/, ''));
  const thoughtState = id => {
    const b = thoughtRow(id)?.querySelector('button[aria-expanded]');
    return b ? { expanded: b.getAttribute('aria-expanded') === 'true' } : null;
  };
  const setThoughtOpen = (id, open) => {
    const b = thoughtRow(id)?.querySelector('button[aria-expanded]');
    if (!b) return false;
    if ((b.getAttribute('aria-expanded') === 'true') !== open) b.click();
    return true;
  };
  const thoughtBodyText = id => {
    const row = thoughtRow(id);
    const eg = row && (row.classList.contains('event-group') ? row : row.querySelector('.event-group'));
    if (!eg) return '';
    return (eg.innerText || '').split('\n').map(s => s.trim()).filter(Boolean).slice(1).join('\n');
  };

  // Devin: transcript index (for clickThinking) of the thought with item id `acpN:think`.
  const thoughtIndexFor = id => thinkingNodes().findIndex(el => {
    const row = el.closest('[data-acp-msg-index]');
    return !!row && `${itemKey(row)}:think` === id;
  });
  const closeThinkingIfOpen = indexes => {
    const nodes = thinkingNodes();
    for (const i of indexes || []) {
      const el = nodes[i];
      if (el && thinkingPlain(el)) thinkingToggleEl(el)?.click();
    }
    return true;
  };

  // Messages sent while the Agent is running wait in Cursor's queue tray until the current turn ends.
  const QUEUE_ROW = '[data-queue-row], .composer-toolbar-queue-item[data-queue-item-id]';
  const queueRows = () => [...doc.querySelectorAll(QUEUE_ROW)].filter(vis);
  const queued = (full = false) => queueRows().map(e => ({
    id: e.dataset.queueItemId,
    t: full ? (e.dataset.queueItemQuery || e.innerText || '').trim() : (e.dataset.queueItemQuery || e.innerText || '').trim().slice(0, 4000),
  }));
  // The submit button becomes "Stop generation" while a turn is running.
  // The stop icon on a human bubble (Ctrl+Shift+Backspace) reverts that message instead.
  const stopGenerationButton = () => [...doc.querySelectorAll('button, [role=button]')].find(e => {
    if (!vis(e) || inItem(e) || e.closest('.composer-human-message, .human-message-action-slot')) return false;
    if (e.matches('.ui-prompt-input-submit-button[data-state="stop"]')) return true;
    const label = (e.getAttribute('aria-label') || '').trim();
    if (nativeLabel(label, 'Stop generation', true)) return true;
    return !!e.closest('[data-composer-body]') && (nativeLabel(label, 'Stop') || nativeLabel(label, 'Stop generating'));
  });
  const legacyStopIcon = () => [...document.querySelectorAll('.composer-button-area .codicon-debug-stop, .send-with-mode .codicon-debug-stop')].find(e => vis(e) && !e.closest('.composer-human-message, .human-message-action-slot'));
  // Devin: while a turn runs the submit button reads "Cancel" (empty input) or "Queue" (typed text).
  const devinSubmitBusy = () => {
    if (!devinSurface()) return false;
    const id = devinSession()?.key;
    const session = devinSessionRecord(id);
    return ['active', 'pending', 'canceling'].includes(session?.status);
  };
  const isBusy = () => {
    const codex = codexPromptEl();
    if (codex?.closest('[data-composer-body]')) {
      const state = codexFiberProps(codex, Infinity).find(p => typeof p.isResponseInProgress === 'boolean');
      return state?.isResponseInProgress === true || !!stopGenerationButton();
    }
    const cursor = window.__SSG_COMPOSER_PROVIDER__?.getStates?.().find(s => s.id === activeThread());
    return cursor?.state === 'generating' || !!stopGenerationButton() || !!legacyStopIcon() || devinSubmitBusy();
  };
  // Queue data comes from the bound session; native controller callbacks use the same entry IDs.
  const devinQueueBars = () => [...doc.querySelectorAll('span.text-12')].filter(s => {
    const text = s.innerText || '';
    const count = Number(/\d+/.exec(text)?.[0]);
    return vis(s) && (count > 0 && text.trim() === devinText('inputBox.queuedMessagesCount', { count })
      || /\d+\s+messages?\s+queued/i.test(text) || /排队(?:中)?\s*\d+\s*条/.test(text));
  });
  const devinCloudQueueState = thread => devinLegacy() && devinSessionRecord(thread)?.providerId === 'devin-cloud'
    ? devinNativeSubmission(thread, true)?.session?.store.getState() : null;
  const devinQueueRows = (thread = remoteContext?.app === 'devin' ? remoteContext.threadId : activeThread()) => {
    if (!thread) return [];
    const data = devinSessionData(thread);
    const cloud = devinCloudQueueState(thread)?.queuedMessages ?? data?.cloudQueuedMessages;
    const rows = new Map();
    for (const queue of [data?.localQueuedMessages, data?.queuedMessages, cloud]) {
      for (const row of queue || []) if (!rows.has(String(row.id))) rows.set(String(row.id), row);
    }
    return [...rows.values()];
  };
  const devinQueueCount = () => devinQueueRows().length;
  const devinQueued = (thread = remoteContext?.app === 'devin' ? remoteContext.threadId : activeThread(), messageId = null) => {
    const queue = devinQueueRows(thread);
    const blocks = row => Array.isArray(row.contentBlocks)
      ? row.contentBlocks.map(content => ({ content, _meta: content._meta })) : row.content || [];
    if (messageId !== null) {
      const row = queue.find(row => String(row.id) === messageId);
      return row && devinMessageText(blocks(row));
    }
    const controls = queue.length && thread === activeThread()
      ? devinQueueControls(new Set(queue.map(row => String(row.id)))) : [];
    return queue.map(row => {
      const content = blocks(row);
      const id = String(row.id), control = controls.find(({ props }) => props.entries.some(entry => String(entry.id) === id));
      const entry = control?.props.entries.find(entry => String(entry.id) === id);
      return { id, t: devinMessageText(content).slice(0, 4000), src: 'devin',
        ...(entry ? { sendDisabled: !devinQueueSendEnabled(control.props, entry), sending: !!entry.sending } : {}),
        imageCount: content.filter(block => block.content?.type === 'image').length };
    });
  };
  const devinQueueControls = ids => devinQueueBars().flatMap(bar => {
    const props = devinCommittedFibers(bar).map(fiber => fiber.memoizedProps).find(props => typeof props?.onRemove === 'function'
      && Array.isArray(props.entries) && props.entries.some(entry => ids.has(String(entry.id))));
    return props ? [{ bar, props }] : [];
  });
  const devinQueueSendEnabled = (props, entry) => !props.controlsDisabled && !entry.sendDisabled
    && !entry.sending && typeof props.onSendNow === 'function';
  const devinQueueDelivery = (thread, queueId, withMessage = false, baseline) => {
    const data = devinSessionData(thread), messages = devinMessages(thread, data);
    const confirmed = row => row?.kind === 'user_message' && !data?.optimisticMessages?.includes(row)
      && !row.content.some(block => block._meta?.['cognition.ai/isOptimistic']);
    const clientId = row => row?.content.find(block => block._meta?.['cognition.ai/clientMessageId'] != null)
      ?._meta['cognition.ai/clientMessageId'];
    const matches = row => (withMessage ? confirmed(row) : row.kind === 'user_message'
      && !row.content.some(block => block._meta?.['cognition.ai/isOptimistic'])) && row.content.some(block => block._meta?.['cognition.ai/clientMessageId'] === queueId);
    let index = messages.findLastIndex(matches), turnId = messages[index]?.turnId ?? null;
    const queued = devinQueueRows(thread);
    const stillQueued = queued.some(row => String(row.id) === queueId);
    if (withMessage && index < 0 && baseline && !queued.length && !devinLegacy()) {
      // Shared ACP can replace the queue's client ID when delivering it. The
      // queue was witnessed after the one enqueue call on this same thread.
      // Bind the successor only if it is the sole new confirmed user row.
      const session = devinSessionRecord(thread);
      const transcript = devinConfirmedTranscript(thread, data, session);
      if (session?.providerId !== 'devin-cli' || !transcript || data.optimisticMessages?.length) return null;
      const anchor = transcript.slice(0, baseline.count).findLastIndex(row => row.kind === 'user_message');
      const prior = transcript[anchor];
      if ('acp' + anchor !== baseline.anchor || !confirmed(prior)
          || (prior.turnId ?? clientId(prior) ?? prior.content.find(block => block.messageId != null)?.messageId) !== baseline.turnId) return null;
      const newer = transcript.slice(baseline.count).flatMap((row, n) => confirmed(row) ? [baseline.count + n] : []);
      if (newer.length !== 1) return null;
      [index] = newer;
      const message = transcript[index], nativeClient = clientId(message);
      const human = devinMessageItems([message], 'acp', index).find(item => item.k === 'human');
      turnId = message.turnId ?? nativeClient ?? message.content.find(block => block.messageId != null)?.messageId;
      if (!human || human.sentAt && human.sentAt < baseline.sentAt || turnId == null || turnId === baseline.turnId
          || data.currentTurnId !== turnId || typeof nativeClient === 'string' && nativeClient.startsWith('queued-')) return null;
      return { thread, queueId, queued: false, messageId: human.i, prompt: human.t, turnId };
    }
    if (withMessage && (index < 0 || messages.findIndex(matches) !== index)) return null;
    const cloud = devinCloudQueueState(thread);
    const delivered = cloud?.queuedMessagesDeliveredIds ?? data?.queuedMessagesDeliveredIds ?? data?.cloudQueueSnapshotDeliveredIds;
    return { thread, queueId, queued: stillQueued,
      messageId: index < 0 ? null : 'acp' + index, turnId,
      ...(withMessage && { prompt: devinMessageText(messages[index].content) }),
      delivered: !!delivered?.includes(queueId) };
  };
  const devinQueueTarget = (id, action) => {
    if (!devinQueueRows(activeThread()).some(row => String(row.id) === id)) return null;
    const [control] = devinQueueControls(new Set([id]));
    if (!control) return null;
    const { bar, props } = control;
    if (!action) return center(bar);
    if (props.controlsDisabled) return null;
    const entry = props.entries.find(entry => String(entry.id) === id);
    const handler = action === 'send' && devinQueueSendEnabled(props, entry) ? props.onSendNow : action === 'remove' ? props.onRemove : null;
    if (!handler) return null;
    handler(entry.id);
    return true;
  };
  const devinQueueClearTarget = () => {
    const [control] = devinQueueControls(new Set(devinQueueRows(activeThread()).map(row => String(row.id))));
    if (!control?.props.onClearAll) return null;
    const b = [...doc.querySelectorAll('button[aria-label]')].find(e => vis(e) && !e.disabled
      && devinCommittedFibers(e).some(fiber => fiber.memoizedProps?.onClick === control.props.onClearAll));
    return b ? center(b) : null;
  };

  // First call (no action) returns the row center to hover over; hover-only buttons appear after that.
  const queueTarget = (id, action) => {
    const row = queueRows().find(e => e.dataset.queueItemId === id);
    if (!row) return null;
    row.scrollIntoView({ block: 'nearest' });
    if (!action) return center(row);
    const b = row.querySelector(`[data-queue-action="${CSS.escape(action)}"]`)
      || [...row.querySelectorAll('[aria-label]')].find(e => e.getAttribute('aria-label') === { send: 'Send now', remove: 'Remove', edit: 'Edit' }[action]);
    if (!b || !vis(b)) return null;
    const p = center(b);
    return b.contains(doc.elementFromPoint(p.x, p.y)) ? p : (b.click(), true);
  };

  // Running subagents: task cards in the transcript plus the "N subagents running" tray above the composer.
  // Clicking a tray row opens that subagent's own transcript as a chat-editor tab (no composer there).
  const SUB_ROW = '.composer-toolbar-background-job-item';
  const subRowName = e => e.querySelector('.composer-toolbar-background-job-item-text')?.innerText.trim() || '';
  const subagents = () => {
    const names = new Set();
    for (const h of doc.querySelectorAll('.task-tool-call-header')) {
      if (!vis(h) || !h.closest(ITEM_SEL)?.querySelector('.ui-subagent-status-indicator--running-loader, .task-subagent-header-pill-button--stop')) continue;
      const n = h.querySelector('span.truncate')?.childNodes[0]?.textContent.trim();
      if (n) names.add(n);
    }
    for (const r of doc.querySelectorAll(SUB_ROW)) if (subRowName(r)) names.add(subRowName(r));
    return [...names];
  };
  const subTrayHeader = () => [...doc.querySelectorAll('div')].find(e => vis(e) && [...e.childNodes].some(n => n.nodeType === 3 && /^\d+ subagents? running$/.test(n.textContent.trim())));
  const subTarget = (name, part) => {
    const row = [...doc.querySelectorAll(SUB_ROW)].find(r => vis(r) && subRowName(r) === name);
    if (!row) { const h = subTrayHeader(); return h ? { expand: true, ...center(h) } : null; }
    if (part === 'stop') {
      const s = [...row.querySelectorAll('span.truncate')].find(e => e.innerText.trim() === 'Stop');
      return s ? center(s) : null;
    }
    return center(row.querySelector('.composer-toolbar-background-job-item-text') || row);
  };
  const activeChatTab = () => [...doc.querySelectorAll('.tab.active')].map(e => e.getAttribute('aria-label') || '').find(l => /Chat Editors/.test(l)) || null;
  const tabTarget = label => {
    const t = [...doc.querySelectorAll('.tab')].find(e => vis(e) && e.getAttribute('aria-label') === label);
    return t ? center(t) : null;
  };
  const hasComposer = () => {
    revealDevinComposer();
    if ([...doc.querySelectorAll('.aislash-editor-input[contenteditable="true"], .ui-prompt-input-editor__input[contenteditable="true"]')].some(vis)) return true;
    // Devin's prompt is a plain contenteditable. Its message bubbles are role=group too, so only those are excluded.
    return [...doc.querySelectorAll('[contenteditable="true"]')].some(e => vis(e) && !e.closest('.monaco-editor, [aria-label="User message"], [aria-label="Devin message"]'));
  };

  // The Agent's ask-question tool renders as a toolbar above the composer, outside the message list.
  const QN = '.composer-questionnaire-toolbar';
  const qnBox = () => [...doc.querySelectorAll(QN)].find(vis);
  const inQn = el => !!el.closest(QN);
  const qnOptions = q => [...q.querySelectorAll('.composer-questionnaire-toolbar-option')];
  const qnAction = (box, re) => [...box.querySelectorAll('.composer-questionnaire-toolbar-actions > *')].find(e => vis(e) && re.test(e.innerText));
  const questions = () => {
    const box = qnBox();
    if (!box) return null;
    const list = [...box.querySelectorAll('.composer-questionnaire-toolbar-question')].map(q => ({
      text: (q.querySelector('.composer-questionnaire-toolbar-question-label .markdown-root') || q.querySelector('.composer-questionnaire-toolbar-question-label'))?.innerText.trim() || '',
      options: qnOptions(q).map(o => {
        const ta = o.querySelector('textarea');
        return {
          label: ta ? '' : o.querySelector('.composer-questionnaire-toolbar-option-label')?.innerText.trim() || '',
          free: !!ta, value: ta?.value || '',
          sel: !!o.querySelector('.composer-questionnaire-toolbar-option-letter-selected'),
        };
      }),
    }));
    const submit = qnAction(box, /continue|submit|继续|提交/i);
    return { list, canSubmit: !!submit && submit.dataset.disabled !== 'true' };
  };
  // Agent surface, new-session screen: "Local ▾" (where the agent runs: Local / Worktree / Cloud) and the folder
  // chip next to it. Both are only enabled before the first message; in a running session Local is disabled.
  // The folder chip opens a quick pick (role=listbox aria-label="Select a directory"; rows "name, path" and Browse...).
  const workdirChips = () => {
    if (!devinSurface()) return null;
    const btns = [...document.querySelectorAll('button')].filter(b => vis(b) && b.getBoundingClientRect().y > 120);
    const env = btns.find(b => ['Local', 'Worktree', 'Cloud'].some(label => nativeLabel((b.innerText || '').trim(), label)) && b.getAttribute('aria-haspopup') === 'menu');
    if (!env) return null;
    const folder = env.nextElementSibling;
    return folder ? { env, folder } : null;
  };
  const workdirInfo = () => {
    const c = workdirChips();
    if (!c) return null;
    const lines = (c.folder.innerText || '').split('\n').map(x => x.trim()).filter(Boolean);
    return { name: lines[0] || '', extra: lines[1] || '', env: (c.env.innerText || '').trim(), editable: !c.env.disabled && !c.folder.disabled };
  };
  const workdirTarget = which => {
    const c = workdirChips();
    return c ? center(which === 'env' ? c.env : c.folder) : null;
  };
  const workdirRows = () => {
    const lb = [...document.querySelectorAll('[role="listbox"][aria-label="Select a directory"]')].find(vis);
    if (!lb) return null;
    return [...lb.querySelectorAll('[role="option"]')].filter(vis).map(o => {
      const label = o.getAttribute('aria-label') || (o.innerText || '').trim();
      const at = label.indexOf(', ');
      const r = o.getBoundingClientRect();
      return { name: at < 0 ? label : label.slice(0, at), path: at < 0 ? '' : label.slice(at + 2), browse: /Browse\.\.\./i.test(label), x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
  };
  const envRows = () => [...document.querySelectorAll('[role="menuitem"]')].filter(e => vis(e) && ['Local', 'Worktree', 'Cloud'].some(label => nativeLabel((e.innerText || '').trim(), label)))
    .map(e => { const r = e.getBoundingClientRect(); return { label: (e.innerText || '').trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  // Devin "@" mentions: typing "@" in the prompt opens a listbox (root: Files, Directories, Git, Rules, Skills,
  // Conversations, Terminal, Codemaps; "@file:ser" lists files, "@terminal:" lists terminals). Clicking an option
  // swaps the typed text for a chip. composerState() is the prompt's text without placeholder / zero-width marks.
  const composerState = () => {
    const ed = [...doc.querySelectorAll('[data-slate-editor="true"][role="textbox"]')].find(vis);
    if (!ed) return null;
    const ph = ed.querySelector('[data-slate-placeholder]')?.innerText || '';
    let t = ed.innerText || '';
    if (ph) t = t.split(ph).join('');
    return t.replace(/[\u200b\ufeff]/g, '').trim();
  };
  const mentionRows = () => {
    const lb = [...document.querySelectorAll('[role="listbox"]')].find(e => vis(e) && e.getBoundingClientRect().height > 20 && e.querySelector('[role="option"]'));
    if (!lb) return null;
    return [...lb.querySelectorAll('[role="option"]')].filter(vis).map(o => {
      const r = o.getBoundingClientRect();
      const lines = (o.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
      return { label: lines[0] || '', sub: lines.slice(1).join(' · ').slice(0, 120), folder: lines.length === 2 ? lines[1] : '',
        sel: o.getAttribute('aria-selected') === 'true', x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }).filter(r => r.label && r.label !== 'Loading…');
  };
  // Devin: the question card sits in a `[data-band-item]` above the composer, one question at a time
  // (Skip, a "1 of 2" pager only when there are several, option rows `div[role=button]`; multi-select rows carry a role=checkbox and the
  // card has a Submit button). A single choice answers as soon as its row is clicked. Free text goes
  // through the normal composer ("Other answer" placeholder).
  const devinQnBand = () => !devinLog() ? null : [...document.querySelectorAll('[data-band-item]')]
    .find(e => vis(e) && [...e.querySelectorAll('button')].some(b => nativeLabel(b.getAttribute('aria-label'), 'Skip')));
  const devinQnRows = band => [...band.querySelectorAll('[data-slot="scroll-area-viewport"] > [role="button"]')];
  const devinQnButton = (band, name) => [...band.querySelectorAll('button')].find(b => vis(b) && (nativeLabel(b.getAttribute('aria-label'), name) || nativeLabel((b.innerText || '').trim(), name)));
  const devinPermissionEntries = thread => Object.entries(devinClientRequests(thread))
    .filter(([, row]) => row.status === 'pending' && row.request.method === 'session/request_permission'
      && (row.request.params.sessionId.startsWith('acp/') ? row.request.params.sessionId : `acp/${row.providerId}/${row.request.params.sessionId}`) === thread)
    .map(([key, row]) => ({ key, row, id: 'devin-permission:' + JSON.stringify([thread, row.providerId, key, row.request.id]) }));
  const devinPermissions = thread => devinPermissionEntries(thread).map(({ id, row }) => ({ id,
    text: [row.request.params.toolCall?.title, row.request.params.toolCall?._meta?.['cognition.ai/editableCommand'], row.request.params.toolCall?._meta?.['cognition.ai/permissionRule']].filter(Boolean).join('\n'),
    buttons: row.request.params.options.map(option => ({ label: option.name })), fields: [] }));
  const devinPermissionState = thread => {
    const data = devinSessionData(thread), session = devinSessionRecord(thread);
    if (!data || !session) return null;
    const messages = devinMessages(thread, data), index = messages.findLastIndex(message => message.kind === 'user_message');
    const human = index < 0 ? null : devinMessageItems([messages[index]], 'acp', index).find(item => item.k === 'human');
    const entries = devinPermissionEntries(thread), pendingCount = Object.keys(devinClientRequests(thread)).length;
    return { thread, providerId: session.providerId, turnId: data.currentTurnId,
      // ACP keeps one prompt in flight while a tool permission is pending
      // (observed on the real local Devin). Older revisions may clear it.
      // A new queued user is unsafe unless that one in-flight prompt owns it.
      active: pendingCount === 1 && entries.length === 1 && session.status !== 'unknown_error'
        && (data.pendingPrompts === 0 || data.pendingPrompts === 1 && data.promptInFlight === true)
        && !data.optimisticMessages?.length,
      pendingCount,
      human: human ? { i: human.i, t: human.t } : null,
      entries: entries.map(({ id, key, row }) => ({ id, key,
        providerId: row.providerId, requestId: row.request.id,
        toolCall: row.request.params.toolCall, options: row.request.params.options })) };
  };
  const devinElicitationEntries = thread => Object.entries(devinClientRequests(thread))
    .filter(([, row]) => row.status === 'pending')
    .flatMap(([key, row]) => {
      const params = row.request.method === 'elicitation/create' ? row.request.params
        : row.request.method === 'ext/method' && row.request.params.method === '_session/elicitation' ? row.request.params.params : null;
      if (!params?.requestedSchema || !params.sessionId) return [];
      const sessionId = params.sessionId.startsWith('acp/') ? params.sessionId : `acp/${row.providerId}/${params.sessionId}`;
      return sessionId === thread ? [{ key, row, params, id: 'devin-elicitation:' + JSON.stringify([thread, row.providerId, key, row.request.id]) }] : [];
    });
  const devinNativeRequests = thread => [...devinPermissions(thread), ...devinElicitationEntries(thread).map(({ id, params }) => ({ id,
    text: params.message, fields: RemoteAgentRules.elicitationFields(params.requestedSchema),
    buttons: ['accept', 'decline', 'cancel'].map(label => ({ label })) }))];
  const devinQuestions = (thread = remoteContext?.app === 'devin' ? remoteContext.threadId : activeThread()) => {
    const requests = devinNativeRequests(thread);
    if (requests.length) return { codex: true, src: 'devin', requests, list: [] };
    if (activeThread() !== thread) return null;
    const band = devinQnBand();
    if (!band) return null;
    const pg = /\b(\d+) of (\d+)\b/.exec(band.innerText || '');
    const rows = devinQnRows(band);
    const options = rows.map(r => {
      const cb = r.querySelector('[role="checkbox"]');
      const ps = [...r.querySelectorAll('p')].map(p => (p.innerText || '').trim());
      return { label: ps[0] || (r.innerText || '').trim(), desc: ps[1] || '', sel: cb ? cb.getAttribute('aria-checked') === 'true' : false };
    });
    const multi = rows.some(r => r.querySelector('[role="checkbox"]'));
    const text = [...band.querySelectorAll('p')].find(p => !p.closest('[data-slot="scroll-area"]'))?.innerText.trim() || '';
    const submit = devinQnButton(band, 'Submit') || devinQnButton(band, 'Continue');
    const prev = devinQnButton(band, 'Previous question'), next = devinQnButton(band, 'Next question');
    const question = devinNativeQuestion();
    const canText = !!question?.currentQuestion && typeof question.submitAllWithText === 'function';
    const active = question?.currentEvent;
    return {
      devin: true, src: 'devin', list: [{ text, options, multi }],
      pager: pg ? { cur: Number(pg[1]), total: Number(pg[2]) } : null,
      canPrev: !!prev && !prev.disabled, canNext: !!next && !next.disabled,
      hasSubmit: !!submit, canSubmit: !!submit && !submit.disabled,
      canText,
      textKey: active?.event_id || '',
    };
  };
  const devinQuestionTarget = (oi, part) => {
    const band = devinQnBand();
    if (!band) return null;
    if (part === 'option') {
      const row = devinQnRows(band)[oi];
      if (!row) return null;
      row.scrollIntoView({ block: 'nearest' });
      return center(row);
    }
    const name = { skip: 'Skip', prev: 'Previous question', next: 'Next question' }[part];
    const b = part === 'submit' ? (devinQnButton(band, 'Submit') || devinQnButton(band, 'Continue')) : devinQnButton(band, name);
    return b && !b.disabled ? center(b) : null;
  };
  const questionTarget = (qi, oi, part) => {
    if (devinQnBand()) return devinQuestionTarget(oi, part);
    const box = qnBox();
    if (!box) return null;
    if (part === 'submit' || part === 'skip') {
      const b = qnAction(box, part === 'skip' ? /skip|跳过/i : /continue|submit|继续|提交/i);
      return b ? center(b) : null;
    }
    const q = box.querySelectorAll('.composer-questionnaire-toolbar-question')[qi];
    const o = q && qnOptions(q)[oi];
    if (!o) return null;
    o.scrollIntoView({ block: 'nearest' });
    return center(o.querySelector('textarea') || o);
  };

  // Files changed by the Agent: the "N Files" toggle above the composer expands a list with per-file undo / keep.
  const filesToggle = () => [...document.querySelectorAll('span.cursor-pointer')].find(e => vis(e) && /^\d+ Files?$/.test(e.innerText.trim().replace(/\s+/g, ' ')));
  // Devin's review bar: a "N files with changes" header above the composer, per-row
  // Accept file (check icon) / Reject file (x icon) buttons and Reject all / Accept all spans.
  const stripBidi = s => (s || '').replace(/[⁦-⁩]/g, '');
  // The bar is "N files | +a -d | Quick review | Reject all | Accept all" when collapsed; the
  // expanded list box sits above it. Collapsed, the list keeps its text but is display:none.
  const devinChangesHdr = () => [...document.querySelectorAll('div.group.cursor-pointer')]
    .find(e => /files? with changes/.test(stripBidi(e.innerText)));
  const devinChangesBox = () => {
    const h = devinChangesHdr();
    if (h) return h.closest('div.flex.min-w-0.flex-col.gap-1') || h.parentElement;
    return [...document.querySelectorAll('div.flex.min-w-0.flex-col.gap-1')].find(e => vis(e) && /\bReject all\b/.test(e.innerText || '')) || null;
  };
  const devinChangedRows = () => [...(devinChangesBox()?.querySelectorAll('div.group.cursor-pointer.hover\\:bg-tint-secondary') || [])];
  const devinBarLeft = () => [...(devinChangesBox()?.querySelectorAll('div.select-none') || [])]
    .find(e => vis(e) && /^\d+ files?\b/.test(e.innerText.trim()) && !/with changes/.test(e.innerText));
  const devinOpen = () => devinChangedRows().some(vis);
  // Devin's editor surface can drop the chat bar while its "Review N files" button (editor pane) still counts.
  const devinCascadeCount = () => devinLog() ? Number(/Review\s+(\d+)\s+files?/.exec(stripBidi([...document.querySelectorAll('.cascade-bar')].map(b => b.innerText || '').join(' ')))?.[1]) || 0 : 0;
  const changedCount = () => codexThread() ? codexChanges().count : parseInt(filesToggle()?.innerText || '0', 10) || 0
    || Number(/(\d+)\s+files?\b/.exec(stripBidi(devinChangesBox()?.innerText))?.[1]) || devinCascadeCount();
  const changedRows = () => [...document.querySelectorAll('.composer-file-list-item')].filter(vis);
  const changedFiles = () => {
    const rows = changedRows();
    if (rows.length) return rows.map(r => {
      const stat = [...r.querySelectorAll('.tabular-nums span')].map(s => s.innerText.trim());
      return {
        name: r.querySelector('span[style*="nowrap"]')?.innerText.trim() || r.innerText.trim().split('\n')[0],
        add: stat.find(s => s.startsWith('+')) || '',
        del: stat.find(s => /^[-−]/.test(s)) || '',
      };
    });
    return devinChangedRows().map(r => {
      const texts = [...r.querySelectorAll('span')].map(s => stripBidi(s.innerText).trim()).filter(Boolean);
      // Directory-prefixed rows render as two leaves ("app/" + "index.html"); join them.
      const name = texts.filter(t => !/^[+−-]\s?\d+$/.test(t)).join('') || stripBidi(r.innerText).split('\n').filter(Boolean)[0] || '';
      return {
        name,
        add: (texts.find(t => /^\+\s?\d+$/.test(t)) || '').replace(/\s+/g, ''),
        del: (texts.find(t => /^[−-]\s?\d+$/.test(t)) || '').replace(/\s+/g, ''),
      };
    });
  };
  const filesBar = () => {
    let t = filesToggle();
    while (t && !t.querySelector('[data-click-ready]')) t = t.parentElement;
    return t;
  };
  // Bar-level actions besides Stop (handled elsewhere) and Review (desktop-only diff view), e.g. Keep All / Undo All.
  const fileBarButtons = () => {
    const cur = [...(filesBar()?.querySelectorAll('[data-click-ready]') || [])].filter(vis)
      .map(e => ({ el: e, label: (e.querySelector('.truncate') || e).innerText.trim() }))
      .filter(x => x.label && !/^(stop|review)$/i.test(x.label));
    if (cur.length) return cur;
    const box = devinChangesBox();
    if (!box) return [];
    return [...box.querySelectorAll('span')].filter(e => vis(e) && /^(Reject all|Accept all)$/.test((e.innerText || '').trim()))
      .map(e => ({ el: e, label: e.innerText.trim() }));
  };
  const filesState = () => ({
    files: changedFiles(),
    actions: fileBarButtons().map(x => x.label),
    open: changedRows().length > 0 || (!!devinChangesBox() && devinOpen()),
    count: changedCount(),
  });
  // Devin: hovering a file row reveals two 18px icon buttons — first the check
  // ("Accept file", act 'keep'), then the x ("Reject file", act 'undo'). The
  // 'toggle' is the collapsed "N files" bar item, which expands/collapses the list.
  const devinFileTarget = (i, name, act) => {
    if (act === 'toggle') {
      // Folded: the "N files" group opens the list. Expanded: its header "N files with changes" folds it.
      const l = devinBarLeft() || (devinChangesHdr() && vis(devinChangesHdr()) ? devinChangesHdr() : null);
      return l ? center(l) : null;
    }
    if (act === 'bar') { const b = fileBarButtons().find(x => x.label === name); return b ? center(b.el) : null; }
    const row = devinChangedRows()[i];
    if (!row || !vis(row) || changedFiles()[i]?.name !== name) return null;
    row.scrollIntoView({ block: 'nearest' });
    if (act === 'row') return center(row);
    const pick = row.querySelectorAll('button')[act === 'undo' ? 1 : 0];
    return pick && vis(pick) ? center(pick) : null;
  };
  const fileTarget = (i, name, act) => {
    if (devinChangesBox()) return devinFileTarget(i, name, act);
    if (act === 'toggle') { const t = filesToggle(); return t ? center(t) : null; }
    if (act === 'bar') return (b => b ? center(b.el) : null)(fileBarButtons().find(x => x.label === name));
    const row = changedRows()[i];
    if (!row || changedFiles()[i].name !== name) return null;
    row.scrollIntoView({ block: 'nearest' });
    if (act === 'row') return center(row);
    const icon = row.querySelector(act === 'undo' ? '.codicon-x-two' : '.codicon-check-two');
    return icon ? center(icon.closest('.anysphere-icon-button') || icon) : null;
  };

  // Editing a queued message loads it into the main composer, which is tagged with the item id until saved.
  const focusQueueEdit = id => {
    const bar = [...doc.querySelectorAll('[data-editing-queue-item-id]')].find(e => vis(e) && e.dataset.editingQueueItemId === id);
    const ed = bar && [...bar.querySelectorAll('[contenteditable="true"]')].find(vis);
    if (!ed) return false;
    ed.focus();
    return true;
  };

  const stopTarget = (click = false) => {
    const target = el => {
      if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return null;
      if (!click) return center(el);
      el.click();
      return true;
    };
    const btn = stopGenerationButton();
    if (btn) return target(btn);
    const icon = legacyStopIcon();
    if (icon) return target(icon.closest('button, [role=button], .anysphere-icon-button') || icon);
    const cancel = devinLog() && [...document.querySelectorAll('button[aria-label]')].find(e => vis(e) && !e.disabled && nativeLabel(e.getAttribute('aria-label'), 'Cancel') && e.querySelector('svg'));
    return target(cancel);
  };

  // Native callbacks own rich-content conversion, attachment cleanup and queue semantics.
  const devinEditorContexts = function* () {
    for (const el of doc.querySelectorAll('[data-slate-editor="true"][role="textbox"]')) {
      let host = el;
      while (host && !Object.keys(host).some(key => key.startsWith('__reactFiber'))) host = host.parentElement;
      const key = host && Object.keys(host).find(key => key.startsWith('__reactFiber'));
      if (key) yield { el, fiber: host[key], values: devinContextValues(host[key]) };
    }
  };
  const devinAccountServices = () => {
    const roots = new Set();
    for (const el of doc.querySelectorAll('*')) {
      const key = Object.keys(el).find(key => key.startsWith('__reactContainer'));
      if (key) roots.add(el[key].stateNode.current);
    }
    for (const root of roots) {
      let api, UserStatus;
      const pending = [root];
      while (pending.length) {
        const node = pending.pop(), value = node.memoizedProps?.value;
        if (value?.api?.auth) api = value.api;
        if (value?.userStatus) UserStatus = value.userStatus.constructor;
        if (node.child) pending.push(node.child);
        if (node.sibling) pending.push(node.sibling);
      }
      if (api && UserStatus) return { api, UserStatus };
    }
    return null;
  };
  const devinContextValues = fiber => {
    const values = [];
    for (let f = fiber, depth = 0; f && depth < 200; f = f.return, depth++) {
      if (f.tag === 10) {
        let root = f;
        while (root.return) root = root.return;
        const current = root.stateNode.current === root ? f : f.alternate;
        const value = current?.memoizedProps?.value;
        if (value && typeof value === 'object') values.push(value);
      }
      for (let dep = f.dependencies?.firstContext; dep; dep = dep.next) {
        const value = dep.memoizedValue;
        if (!value || typeof value !== 'object') continue;
        values.push(value);
        for (const symbol of Object.getOwnPropertySymbols(value)) {
          const current = value[symbol]?.v?.current;
          if (current && typeof current === 'object') values.push(current);
        }
      }
    }
    return [...new Set(values)];
  };
  const devinQuestionContext = value => typeof value?.submitAllWithText === 'function' && 'currentQuestion' in value;
  const devinCommittedFibers = el => {
    const fibers = codexFibers(el);
    const root = fibers.at(-1);
    if (!root || root.stateNode?.current === root || !fibers[0].alternate) return fibers;
    const alternate = [];
    for (let fiber = fibers[0].alternate; fiber; fiber = fiber.return) alternate.push(fiber);
    return alternate.at(-1) === root.stateNode?.current ? alternate : fibers;
  };
  const devinLegacySubmitControl = id => {
    const key = devinNativeId(id);
    if (!key || devinLegacyState().focusedSessionId !== key) return null;
    const matching = [...devinEditorContexts()].flatMap(({ el }) => {
      if (!vis(el) || inItem(el)) return [];
      const fibers = devinCommittedFibers(el);
      const props = fibers.map(fiber => fiber.memoizedProps).filter(Boolean);
      const composer = props.find(value => typeof value.handleSend === 'function');
      if (!composer || !props.some(value => value.sessionId === key)) return [];
      const values = devinContextValues(fibers[0]);
      const input = values.find(value => value.composerRef?.current && typeof value.getSelectedImages === 'function');
      return [{ handleSend: composer.handleSend, input, values }];
    });
    if (matching.length !== 1) return null;
    const [owner] = matching;
    // The native split control shares one submit callback with its menu and fork buttons.
    const controls = [...doc.querySelectorAll('button[aria-label]')].flatMap(el => {
      if (!vis(el) || !['Send', 'Queue', 'Cancel'].some(label => nativeLabel(el.getAttribute('aria-label'), label))) return [];
      const props = devinCommittedFibers(el).map(fiber => fiber.memoizedProps).find(value => value?.handleSend === owner.handleSend
        && typeof value.isInputEmpty === 'boolean' && typeof value.isQueueDisabled === 'boolean');
      return props ? [{ el, props, input: owner.input, values: owner.values }] : [];
    });
    return controls.length === 1 ? controls[0] : null;
  };
  const devinNativeSubmission = (id, exactStoreOwner = false, inspect = false) => {
    if (!id) return null;
    const key = devinNativeId(id);
    for (const { el, values } of devinEditorContexts()) {
      if (!vis(el)) continue;
      const session = values.find(value => {
        if (!value.store || typeof value.sessionId !== 'string') return false;
        if (!exactStoreOwner) return value.sessionId === key;
        if (devinNativeId(value.sessionId) !== key) return false;
        const owner = value.store.getState().sessionId;
        if (typeof owner === 'string') return devinNativeId(owner) === key;
        return owner == null && devinEngineHandle(id, 'peekSession')?.store === value.store;
      });
      if (!session) continue;
      const propsList = exactStoreOwner ? devinCommittedFibers(el).map(fiber => fiber.memoizedProps) : codexFiberProps(el, Infinity);
      const props = propsList.find(p => p?.['data-devin-input-box'] && p.channelId
        && (!exactStoreOwner || !p.isSecondaryComposer) && (inspect || typeof p.onSubmit === 'function'));
      if (props) return { el, props, session, question: values.find(devinQuestionContext) || null };
    }
    return null;
  };
  const devinNativeQuestion = () => devinNativeSubmission(activeThread())?.question || null;
  const devinCheckSession = id => {
    const active = activeThread();
    if (active && active !== id) throw new Error('Devin 会话已切换，请重试');
  };
  const devinLegacyCli = session => !!devinLegacy() && session?.providerId === 'devin-cli';
  const devinFlowActions = (id, session = devinSessionRecord(id),
    control = session && devinLegacy() && devinLegacySubmitControl(id),
    submission = session && !control ? devinNativeSubmission(id, true) : null) => {
    const provider = session?.providerId || '';
    const connector = provider && devinLegacy()?.tryGetAcpSingleton('connectorService')?.getConnectorById(provider);
    const data = session && (submission?.session?.store.getState() ?? devinSessionData(id));
    const meta = (connector?.capabilities ?? data?.connectionInfo?.agentCapabilities)?._meta;
    const midTurnPrompts = meta?.['cognition.ai/midTurnPrompts'] === true;
    // The legacy CLI starts another ACP turn when the desktop sends a mid-turn prompt.
    const steer = midTurnPrompts && !devinLegacyCli(session);
    const queue = meta?.['cognition.ai/queuedMessages'] === true || typeof submission?.props.onEnqueue === 'function'
      || !!control && (!control.props.isQueueDisabled || midTurnPrompts && provider === 'devin-cli' && !!control.input);
    return { queue, queueNow: queue || !!data?.queuedMessages?.length || !!data?.localQueuedMessages?.length, steer, provider };
  };
  const devinLegacyEnqueue = async (id, control) => {
    const { input, values } = control, editor = input.composerRef.current;
    if (input.getSelectedQuotes().length) throw new Error('当前 Devin 输入框含有引用，请使用原生发送');
    const api = values.find(value => typeof value.api?.readTerminalForAcp === 'function')?.api;
    const images = input.getSelectedImages();
    const contentBlocks = await editor.toAcpBlocks({ readTerminal: api?.readTerminalForAcp.bind(api) });
    for (const image of images) contentBlocks.push({ type: 'image', data: image.base64Data, mimeType: image.mimeType });
    if (!contentBlocks.length) throw new Error('Devin 原生输入框为空');
    devinCheckSession(id);
    const sessionId = devinNativeId(id);
    if (devinLegacyState().focusedSessionId !== sessionId || !['active', 'pending'].includes(devinSessionRecord(id)?.status))
      throw new Error('Devin 当前轮次已结束或会话已切换');
    // This is the desktop's Redux queue, drained by its own ACP end_turn listener.
    const queueId = crypto.randomUUID();
    devinLegacy().acpStore.dispatch({ type: 'acp/addQueuedMessage',
      payload: { sessionId, message: { id: queueId, contentBlocks } } });
    const row = devinQueued(id).find(item => item.id === queueId);
    if (!row) throw new Error('Devin 原生队列没有接受这条消息');
    editor.clear();
    input.setSelectedImages([]);
    return { queueId: row.id, imageCount: row.imageCount };
  };
  const devinSharedSendControl = found => {
    const matches = [...doc.querySelectorAll('button[aria-label]')].flatMap(el => {
      if (!vis(el) || inItem(el) || !['Send', 'Search'].some(label => nativeLabel(el.getAttribute('aria-label'), label))) return [];
      const fibers = devinCommittedFibers(el);
      const props = fibers.map(fiber => fiber.memoizedProps).find(value => typeof value?.checkAndSubmit === 'function'
        && typeof value.isInputEmpty === 'boolean' && typeof value.submitDisabled === 'boolean');
      if (!props || !devinContextValues(fibers[0]).some(value => value.store === found.session.store)) return [];
      return [{ el, props }];
    });
    return matches.length === 1 ? matches[0] : null;
  };

  const devinComposerObservation = (id, requestId) => {
    const record = window.__remoteAgentDevinComposerSubmissions?.get(requestId);
    return record?.threadId === id ? { ...record.evidence } : null;
  };

  const devinSubmitComposer = async (id, spec) => {
    const submissions = window.__remoteAgentDevinComposerSubmissions ||= new Map();
    const previous = submissions.get(spec.requestId);
    if (previous) return { submission: devinComposerObservation(id, spec.requestId) };
    if (submissions.size >= 256) submissions.delete(submissions.keys().next().value);
    const observation = {};
    submissions.set(spec.requestId, { threadId: id, evidence: observation });
    const reject = (reason, detail) => {
      observation.failure_reason = reason;
      if (detail) observation.failure_detail = detail;
      return { submission: { ...observation } };
    };
    const invoke = async (handler, action) => {
      observation.draft_ready_at ||= Date.now();
      observation.handler = handler;
      observation.handler_called_at = Date.now();
      try {
        const result = await action();
        if (result === false) return reject('handler_rejected');
        return { ...result, submission: { ...observation } };
      } catch (error) {
        return reject('handler_rejected', String(error?.message || error).split('\n')[0].slice(0, 300));
      }
    };
    // Readiness can lag behind CDP typing by a React commit. Only the read
    // gates are polled. The selected native callback below is entered once.
    try {
      return await waitForDevinComposer(id, spec, observation, invoke, reject);
    } catch (error) {
      return reject('composer_preflight_failed', String(error?.message || error).split('\n')[0].slice(0, 300));
    }
  };

  const waitForDevinComposer = async (id, spec, observation, invoke, reject) => {
    const deadline = performance.now() + taskTiming.devin_composer_ready;
    let controlDeadline = 0;
    const remaining = () => Math.max(deadline, controlDeadline) - performance.now();
    let reason;
    while (!reason || remaining() >= 0) {
      if (activeThread() !== id) return reject('session_changed');
      const session = devinSessionRecord(id);
      if (!session) return reject('session_unavailable');
      if (spec.expectedTurnId != null && devinNativeCancelState(id)?.turnId !== spec.expectedTurnId)
        return reject('turn_changed');
      const legacy = devinLegacy(), cloud = legacy && session.providerId === 'devin-cloud';
      observation.branch = cloud ? 'cloud' : legacy ? 'legacy' : 'shared_acp';
      const control = legacy && devinLegacySubmitControl(id);
      if (devinLegacyCli(session) && (spec.now || spec.when === 'now')) return reject('steer_unsupported');
      const found = !control || cloud ? devinNativeSubmission(id, true) : null;
      const draft = composerDraft();
      const images = control?.input ? control.input.getSelectedImages().length : attachmentRows().length;
      const draftMatches = spec.draftText === undefined || draft.trimEnd() === spec.draftText.trimEnd();
      // The mounted Send button caches isInputEmpty. The Slate document read
      // above is authoritative for a known RA draft on this exact composer.
      const exactDraft = found && spec.draftText !== undefined && draftMatches && !!draft.trim() && !!composerSlate(found.el);
      reason = '';
      if (!(control || found) || found && composerTarget(doc) !== found.el) reason = 'composer_not_ready';
      else if (!draftMatches) reason = 'draft_not_committed';
      else if (images < spec.imageCount) return reject('attachments_changed');
      else if (control && !found && control.props.isInputEmpty && !images) reason = 'input_empty';
      else if (found && spec.submit && !cloud) {
        const send = devinSharedSendControl(found);
        if (!send) reason = 'send_control_not_bound';
        else if (send.props.isInputEmpty && !images && !exactDraft) reason = 'input_empty';
        else {
          observation.draft_ready_at ||= Date.now();
          const staleEmpty = exactDraft && send.props.isInputEmpty && !images;
          const disabledBy = send.props.submitDisabled ? 'react_submit_disabled'
            : send.el.getAttribute('aria-disabled') === 'true' ? 'aria_disabled'
              : send.el.disabled && !staleEmpty ? 'dom_disabled' : '';
          if (disabledBy) {
            observation.disabled_by = disabledBy;
            reason = 'send_control_disabled';
            if ((exactDraft || images > 0) && !controlDeadline)
              controlDeadline = performance.now() + taskTiming.devin_send_control_ready;
          }
        }
      }
      if (!reason) {
        observation.draft_ready_at ||= Date.now();
        return runDevinComposer(id, spec, session, control, found, invoke, reject);
      }
      if (remaining() <= 0) break;
      await new Promise(resolve => setTimeout(resolve, taskTiming.devin_composer_poll));
    }
    return reject(reason);
  };

  const runDevinComposer = async (id, spec, session, control, found, invoke, reject) => {
    if (control && session.providerId !== 'devin-cloud') {
      const { props, el } = control;
      if (props.isEditingPastMessage || props.isSubmitting || props.isCanceling || props.isSendDisabledMessage
          || spec.submit && el.disabled || el.getAttribute('aria-disabled') === 'true') return reject('send_control_disabled');
      const { queue, steer } = devinFlowActions(id, session, control);
      if (spec.submit ? props.isRunning : !props.isRunning) return reject('turn_changed');
      if (!spec.submit && !spec.now && queue && props.isQueueDisabled)
        return invoke('redux_enqueue', () => devinLegacyEnqueue(id, control));
      if (Object.keys(devinClientRequests(id)).length) return reject('native_request_pending');
      if (!spec.submit && !(spec.now ? steer || queue : queue)) return reject('queue_control_unavailable');
      return invoke('handleSend', () => props.handleSend({ shouldInterrupt: spec.now === true && !steer }));
    }
    if (!found) {
      if (spec.submit && !control.el.disabled && control.el.getAttribute('aria-disabled') !== 'true')
        return invoke('cloud_send_click', () => control.el.click());
      return reject('send_control_disabled');
    }
    const canEnqueue = typeof found.props.onEnqueue === 'function';
    if (spec.submit || spec.now && !canEnqueue && devinFlowActions(id, session, control, found).steer)
      return invoke('onSubmit', () => found.props.onSubmit());
    if (!canEnqueue) return reject('queue_control_unavailable');
    return invoke('onEnqueue', async () => {
      const before = new Set(devinQueued(id).map(row => row.id));
      await found.props.onEnqueue();
      await new Promise(resolve => requestAnimationFrame(resolve));
      const row = devinQueued(id).find(row => !before.has(row.id));
      if (!row || spec.now === true && activeThread() === id && devinQueueTarget(row.id, 'send')) return;
      return { queueId: row.id, imageCount: row.imageCount,
        ...(spec.now === true ? { message: '未能立即发送，消息仍在排队' } : {}) };
    });
  };
  const devinNativeQuestionText = async (id, spec = {}) => {
    const text = String(spec.text ?? '');
    if (!text.trim()) throw new Error('回答不能为空');
    devinCheckSession(id);
    const question = devinNativeQuestion();
    if (!question?.currentQuestion || typeof question.submitAllWithText !== 'function') throw new Error('当前问题不支持自由文字回答');
    const result = await question.submitAllWithText(text, [{ text }]);
    if (typeof result === 'string') throw new Error(result);
    return { answered: true };
  };
