  const devinSessionMenu = id => {
    for (const row of doc.querySelectorAll('li[data-slot="sidebar-menu-item"]')) {
      const props = codexFiberProps(row, 16);
      if (!props.some(p => devinRowSession(p.session) === id)) continue;
      return { row, actions: props.find(p => p.menuActions)?.menuActions || [] };
    }
    for (const row of doc.querySelectorAll('div[data-kb-navigate="true"][tabindex="0"]')) {
      const props = codexFiberProps(row, 12);
      if (!props.some(p => devinRowSession(p.session) === id)) continue;
      const actions = props.find(p => p.onRename && p.onArchiveToggle);
      return { row, actions: actions ? [
        { label: 'Rename', onClick: actions.onRename, direct: true },
        { label: 'Archive', onClick: actions.onArchiveToggle },
      ] : [] };
    }
    return null;
  };

  const devinLegacyBinding = (legacy, id, providerId) => {
    const binding = legacy.tryUnprefixSessionId(devinNativeId(id));
    return binding?.connectorId === providerId && binding.sessionId ? binding : null;
  };

  const devinAcpModelSetting = (id, menu = nativeSettingMenu('devin', id, 'model')) => {
    const session = devinSessionRecord(id);
    const configs = session?.configOptions?.filter(option => option.category === 'model');
    if (session?.providerId !== 'devin-cli' || configs?.length !== 1 || !configs[0].id || !menu) return null;
    const { id: configId, currentValue } = configs[0];
    return { menu, snapshot: { configId, currentValue,
      options: menu.items.map(item => [item.id, item.label, !!item.disabled]) } };
  };

  const setDevinWindowSetting = ({ provider, id, configId, picker, cloud }, value) => {
    if (cloud) return cloud.onCapabilityChange(value);
    if (picker) return picker.onModelSelect(value);
    return devinSend(provider, { method: 'session/set_config_option', params: { sessionId: id, configId, value } });
  };
  const changeDevinModelOption = (provider, id, configId, value) => setDevinWindowSetting({ provider, id, configId }, value);
  const replyDevinWindow = (responder, requestId, response) => responder.respond(requestId, response);
  const sendDevinCancellation = (send, sessionId) => send({ method: 'session/cancel', params: { sessionId } });
  const devinCancellationConfirmed = ack =>
    ack === true || !!ack && !ack.error && (ack.accepted === true || ack.ok === true || ack.cancelled === true);

  const devinLegacyAnswer = (legacy, id, entry, response) => {
    const { providerId, request } = entry.row;
    const binding = devinLegacyBinding(legacy, id, providerId);
    const transport = legacy.tryGetAcpSingleton('acpTransport');
    if (!binding || !transport || entry.key !== `${providerId}/${request.id}`) return false;
    const pending = () => {
      let found = false;
      // The desktop transport replays its live incoming requests on subscribe.
      const unsubscribe = transport.subscribe((provider, live) => {
        if (provider !== providerId || live.id !== request.id || live.method !== request.method) return;
        const sessionId = live.method === 'ext/method' && live.params.method === '_session/elicitation'
          ? live.params.params.sessionId : live.params.sessionId;
        found ||= sessionId === binding.sessionId;
      });
      unsubscribe();
      return found;
    };
    if (!pending()) return false;
    replyDevinWindow(transport, entry.key, response);
    return !pending() && !devinLegacyState().clientRequests[entry.key];
  };

  const devinLegacyPromptState = (id, legacy) => {
    const { agentRequests, perSession, sessions } = devinLegacyState();
    const sessionId = devinNativeId(id), data = perSession[sessionId];
    const session = sessions.find(row => row.sessionId === sessionId);
    const providerId = session?.providerId;
    if (providerId !== 'devin-cli' || !data?.messages || !devinLegacyBinding(legacy, id, providerId)) return null;
    const keys = agentRequests.order.filter(key => {
      const request = agentRequests.byId[key];
      return request?.method === 'session/prompt' && request.providerId === providerId && request.params.sessionId === sessionId;
    });
    const key = keys.at(-1), request = agentRequests.byId[key], turnId = data.currentTurnId;
    if (!request || turnId == null || turnId === '' || data.optimisticMessages?.length) return null;
    const messages = devinMessages(id, data), index = messages.findLastIndex(message => message.kind === 'user_message');
    const user = messages[index];
    if (!user) return null;
    const clientMessageId = user.content.find(block => block._meta?.['cognition.ai/clientMessageId'] != null)?._meta['cognition.ai/clientMessageId'] ?? null;
    if (turnId !== (clientMessageId ?? user.content.find(block => block.messageId != null)?.messageId)) return null;
    const item = devinMessageItems([user], 'acp', index).find(row => row.k === 'human');
    if (!item) return null;
    const prompt = request.params.prompt;
    const rawText = prompt?.every(block => block.type === 'text') ? prompt.map(block => block.text).join('\n') : null;
    const submittedId = request.params._meta?.['cognition.ai/clientMessageId'];
    const owned = submittedId != null ? submittedId === clientMessageId
      : item.sentAt >= request.startedAt && devinNativePromptMatches(item.t, rawText);
    if (!owned) return null;
    const pending = Object.entries(devinClientRequests(id)).map(([key, row]) => ({ key,
      providerId: row.providerId, id: row.request.id, method: row.request.method }));
    const active = session.status === 'active' && request.status === 'started'
      && !keys.slice(0, -1).some(otherKey => agentRequests.byId[otherKey].status === 'started');
    const reason = request.result?.stopReason ?? (request.status === 'completed' && session.status === 'cancelled' ? 'cancelled' : null);
    const ended = !['active','pending','canceling'].includes(session.status) && !data.promptInFlight
      && !data.pendingPrompts && !pending.length && keys.every(key => agentRequests.byId[key].status !== 'started');
    const terminal = devinTaskTerminal(request, reason, ended,
      request.status === 'failed' && Number.isInteger(request.result?.error?.code ?? request.error?.code));
    return { key, state: { thread: id, providerId, turnId, active, terminal,
      human: { i: item.i, t: item.t, clientMessageId },
      request: active ? { key, id: key, direction: 'outgoing_prompt', turnId, clientMessageId, prompt: rawText } : null,
      stopReason: request.status === 'completed' && (session.status === 'cancelled' || request.result?.stopReason === 'cancelled')
        ? 'cancelled' : null,
      pending } };
  };

  const devinNativeCancelState = (id, legacy = devinLegacy()) => legacy
    ? devinLegacyPromptState(id, legacy)?.state || null : devinCancelState(id);

  const devinNativePermissionState = id => {
    const state = devinPermissionState(id), legacy = devinLegacy();
    if (!legacy || !state) return state;
    if (state.pendingCount !== 1 || state.entries.length !== 1 || devinQueueRows(id).length)
      return { ...state, active: false };
    // Legacy Redux has no engine prompt counters. Use its bound outgoing prompt
    // and the exact incoming request rather than treating missing counters as zero.
    const prompt = devinLegacyPromptState(id, legacy)?.state;
    const [entry] = state.entries, [pending] = prompt?.pending || [];
    const active = prompt?.active === true && prompt.thread === state.thread && prompt.providerId === state.providerId
      && prompt.turnId === state.turnId && prompt.human?.i === state.human?.i && prompt.human?.t === state.human?.t
      && prompt.pending.length === 1 && pending.method === 'session/request_permission'
      && pending.providerId === state.providerId && pending.providerId === entry.providerId
      && pending.id === entry.requestId && pending.key === entry.key && pending.key === `${pending.providerId}/${pending.id}`;
    return { ...state, active };
  };

  const devinLegacyCancelSender = (legacy, providerId) =>
    legacy.tryGetAcpSingleton('connectorService')?.getConnectorById(providerId)?.status === 'connected'
      ? legacy.tryGetAcpSingleton('sendAgentRequest') : null;

  const devinCancelAvailable = id => {
    const legacy = devinLegacy(), state = devinNativeCancelState(id, legacy);
    return !!state?.active && (legacy ? typeof devinLegacyCancelSender(legacy, state.providerId) === 'function'
      : typeof devinSessionHandle(id)?.connection?.send === 'function');
  };

  const devinLegacyStop = async (legacy, id, state) => {
    const send = devinLegacyCancelSender(legacy, state.providerId);
    const binding = devinLegacyBinding(legacy, id, state.providerId);
    if (typeof send !== 'function' || !binding) return false;
    let resolve, unsubscribe, timer;
    const receipt = new Promise(done => { resolve = done; });
    const read = () => {
      const current = devinLegacyPromptState(id, legacy);
      if (!current || current.key !== state.request.key || current.state.turnId !== state.turnId
          || current.state.human.i !== state.human.i || current.state.human.t !== state.human.t) resolve(false);
      else if (current.state.stopReason === 'cancelled' && !current.state.pending.length) resolve(true);
    };
    try {
      unsubscribe = legacy.acpStore.subscribe(read);
      const deadline = new Promise(done => { timer = setTimeout(() => done(false), taskTiming.devin_cancel_receipt); });
      // The legacy cancel thunk also replies to pending questions. Use the
      // wire notification and require the original prompt's native terminal state.
      const dispatched = sendDevinCancellation(packet => send(state.providerId, packet), binding.sessionId);
      read();
      return await Promise.race([Promise.resolve(dispatched).then(() => receipt), deadline]);
    } finally { clearTimeout(timer); unsubscribe?.(); }
  };
  async function* devinCliSessionPages(native, checkDeadline) {
    const send = native.tryGetAcpSingleton('sendAgentRequest');
    let cursor;
    do {
      checkDeadline?.();
      const page = await send('devin-cli', { method: 'session/list', params: cursor ? { cursor } : {} });
      // An in-flight ACP request may settle after its caller timed out.
      checkDeadline?.();
      yield page.sessions;
      cursor = page.nextCursor;
    } while (cursor);
  }

  const devinDesktopDispatchStatus = id => {
    const record = devinSessionRecord(id), data = devinSessionData(id);
    const waiting = !!data && Object.keys(devinClientRequests(id)).length > 0;
    const queued = !!data && (data.pendingPrompts > 0 || data.promptInFlight
      || data.queuedMessages?.length || data.localQueuedMessages?.length);
    const legacy = record?.status === 'end_turn' && devinLegacy();
    const completedTurn = !!(legacy && devinLegacyPromptState(id, legacy)?.state.terminal?.status === 'completed');
    const busy = !!queued || ['active', 'pending', 'canceling'].includes(record?.status);
    return { waiting, busy, completedTurn,
      statusKnown: !!data && (completedTurn || ['idle', 'active', 'pending', 'canceling'].includes(record?.status)) };
  };

  const devinActionProfile = id => {
    const session = devinSessionRecord(id);
    if (!session) return null;
    const legacy = devinLegacy(), provider = session.providerId;
    const flow = devinFlowActions(id, session);
    const cancelSupported = !legacy || provider === 'devin-cli';
    const questions = legacy ? typeof legacy.tryGetAcpSingleton('acpTransport')?.respond === 'function'
      : typeof devinSessionHandle(id)?.respondToClientRequest === 'function' || !!devinSessionHandle(id)?.connection;
    const action = (available, reason, supported = available) => ({
      available, supported, status: available ? 'supported' : supported ? 'temporarily_unavailable' : 'unsupported',
      reason: available ? '' : `Devin ${provider}: ${reason}`,
    });
    const mounted = activeThread() === id && hasComposer();
    return {
      provider, runtime: legacy ? 'legacy-acp' : 'shared-acp', turnId: devinSessionData(id)?.currentTurnId ?? null,
      queue: action(flow.queue, mounted ? '当前原生输入框未提供排队' : '打开原生输入框后核对排队能力', !mounted || flow.queue),
      queueNow: action(flow.queueNow, mounted ? '当前原生队列未提供立即发送' : '打开原生输入框后核对队列立即发送', !mounted || flow.queueNow),
      steer: action(flow.steer, '当前连接器未提供轮中追加'),
      cancel: action(devinCancelAvailable(id), cancelSupported ? '未确认可停止的当前原生轮次' : '该版本未提供此连接器的精确停止回执', cancelSupported),
      questions: action(questions, '未取得该会话的原生回答接口', !mounted || questions),
    };
  };

  const devinSessionInfo = (id, catalog, previous) => {
    const app = 'devin';
    if (catalog === 'devinActions') return devinActionProfile(id);
    if (catalog === 'fileReferenceScope') {
      if (!devinClient() || !devinCliSession(id) || activeThread() !== id) return null;
      const session = devinSessionRecord(id);
      if (session?.providerId !== 'devin-cli' || !session.cwd) return null;
      const control = devinLegacy() && devinLegacySubmitControl(id);
      const api = control?.values.find(value => typeof value.api?.getWorkspaceFolderPaths === 'function')?.api;
      const roots = api?.getWorkspaceFolderPaths();
      return { cwd: session.cwd, roots: Array.isArray(roots) ? roots : [] };
    }
    if (catalog === 'queueDelivery') return devinQueueDelivery(id, String(previous));
    if (catalog === 'taskObservation') {
      const { receipt, occupancy, cancelTurnId } = typeof previous === 'string' ? { receipt: previous } : previous || {};
      if (remoteContext?.app !== app || remoteContext.threadId !== id) throw new Error('请求不属于这个任务 Binding');
      const data = devinSessionData(id), session = devinSessionRecord(id), legacy = devinLegacy();
      const messages = devinConfirmedTranscript(id, data, session);
      if (session?.providerId !== 'devin-cli' || !messages || data.optimisticMessages?.length
          || legacy && !devinLegacyBinding(legacy, id, session.providerId)) return null;
      const lastUser = messages.findLastIndex(row => row.kind === 'user_message');
      if (lastUser < 0 || 'acp' + lastUser !== receipt) return null;
      const native = devinNativeCancelState(id, legacy);
      if (native && native.human?.i !== receipt) return null;
      const replies = messages.slice(lastUser + 1).flatMap((row, offset) => {
        if (row.kind !== 'agent_message' || row.content?.some(block => block._meta?.['cognition.ai/isOptimistic'])) return [];
        const text = devinMessageText(row.content);
        return text.trim() ? [{ id: 'acp' + (lastUser + 1 + offset), text }] : [];
      });
      const withReply = (bound, reply) => ({ ...bound, replyId: reply?.id, reply: reply?.text.slice(0, 16000) || '' });
      if (native?.terminal) return withReply(native, native.terminal.status === 'completed' ? replies.at(-1) : null);
      if (native?.active || native?.pending?.length) return native;
      if (!legacy && cancelTurnId != null && native?.turnId === cancelTurnId && native.active === false
          && native.request === null && native.pending?.length === 0 && native.stopReason === 'cancelled'
          && (native.human.clientMessageId === cancelTurnId
            || messages[lastUser].content.some(block => block.messageId === cancelTurnId)))
        return withReply({ ...native, terminal: { status: 'cancelled' } }, null);
      // Native ACP can retain its idle transcript after the prompt RPC/stop
      // projection disappears. Window-level waiting belongs to no ACP turn.
      const pending = Object.values(devinClientRequests(id));
      if (session.status !== 'idle' || data.promptInFlight || data.pendingPrompts > 0
          || pending.length || devinQueueRows(id).length || !occupancy && replies.length !== 1) return null;
      const user = messages[lastUser];
      const clientId = user.content.find(block => block._meta?.['cognition.ai/clientMessageId'] != null)
        ?._meta['cognition.ai/clientMessageId'];
      const messageId = user.content.find(block => block.messageId != null)?.messageId;
      const turnId = data.currentTurnId ?? clientId ?? messageId;
      if (!(typeof turnId === 'string' && turnId || Number.isSafeInteger(turnId))
          || turnId !== clientId && turnId !== messageId) return null;
      const human = devinMessageItems([user], 'acp', lastUser).find(row => row.k === 'human');
      if (!human) return null;
      const prompts = Object.values(devinAgentRequests(id)).filter(row => row.method === 'session/prompt');
      if (prompts.some(row => row.status === 'started')) return null;
      const last = prompts.at(-1);
      if (last) {
        const recordedClient = last.params?._meta?.['cognition.ai/clientMessageId'];
        const recordedPrompt = last.params?.prompt;
        if (last.status === 'failed' || last.result?.stopReason === 'cancelled'
            || (last.turnId != null && last.turnId !== turnId)
            || (recordedClient != null ? recordedClient !== clientId : last.id !== turnId && last.turnId !== turnId)
            || recordedPrompt !== undefined && (!Array.isArray(recordedPrompt)
              || !recordedPrompt.every(block => block.type === 'text' && typeof block.text === 'string')
              || !devinNativePromptMatches(human.t, recordedPrompt.map(block => block.text).join('\n')))) return null;
      }
      return withReply({ thread: id, providerId: session.providerId, turnId, active: false, request: null, pending: [],
        human: { i: human.i, t: human.t }, terminal: replies.length === 1 ? { status: 'completed' } : null }, replies[0]);
    }
    if (catalog === 'cancelState') {
      if (remoteContext && (remoteContext.app !== app || remoteContext.threadId !== id)) throw new Error('请求不属于这个任务 Binding');
      return devinNativeCancelState(id);
    }
    if (catalog === 'missing') {
      const state = devinSessionData(id);
      return state?.loadStatus === 'failed' && state.loadErrorKind === 'session_not_found';
    }
    if (catalog === 'receipt') {
      // Send receipts read the already selected native store. Resuming here
      // reloads an active prompt and can wait for generation or approval.
      const messages = devinConfirmedTranscript(id);
      if (!messages) throw new Error('Devin 原生会话尚未就绪');
      const first = Math.max(0, messages.length - 120);
      const turnId = devinNativeCancelState(id)?.turnId;
      const latestUser = messages.findLastIndex(row => row.kind === 'user_message');
      const human = messages.slice(first).flatMap((row, index) => {
        if (row.kind !== 'user_message') return [];
        const observedTurn = row.turnId ?? (first + index === latestUser ? turnId : null);
        return devinMessageItems([row], 'acp', first + index).map(item => ({ ...item, turnId: observedTurn }));
      });
      return { thread: id, draft: composerDraft(), queued: devinQueued(id), human, turnId, confirmedCount: messages.length,
        ...(previous && { submission: devinComposerObservation(id, previous) }) };
    }
    if (catalog === 'connection') {
      if (!devinLegacy()) return null;
      const session = devinSessionRecord(id), data = devinSessionData(id);
      const status = data?.connectorStates?.[session?.providerId];
      // Redux keeps transcript rows even when this window's ACP load failed.
      if (status === 'success' && data.messages && !data.lastKnownTranscriptSummary) return 'success';
      return status === 'failed' ? 'failed' : null;
    }
    if (catalog === 'mode') {
      const config = devinSessionRecord(id).configOptions.find(option => option.category === 'mode');
      return { items: (config?.options || []).flatMap(group => group.options || [group]).map(option => ({
        label: option.name, id: option.value, desc: option.description || '', checked: option.value === config.currentValue })) };
    }
    if (catalog === 'actions') return (async () => {
      const native = await import('@exa/chat-client'), session = devinSessionRecord(id);
      if (!session) return null;
      const connector = native.tryGetAcpSingleton('connectorService').getConnectorById(session.providerId);
      if (connector?.status !== 'connected') throw new Error('Devin 原生连接尚未就绪');
      return { title: session.title || '', archived: session._meta?.['cognition.ai/isArchived'] === true,
        running: ['active', 'pending', 'canceling'].includes(session.status),
        actions: [...(connector.capabilities?._meta?.['cognition.ai/sessionRename'] ? ['rename'] : []),
          ...(connector.capabilities?._meta?.['cognition.ai/sessionArchiving'] ? ['archive'] : []),
          ...(connector.capabilities?.sessionCapabilities?.delete ? ['delete'] : [])] };
    })();
    if (catalog === 'fusionCall') return fusionDevinCall(id, previous);
    return desktopActionUnhandled;
  };

  const devinSessionAction = (id, action, name) => {
    const app = 'devin';
    if (action === 'question') return (async () => {
      if (remoteContext && (remoteContext.app !== app || remoteContext.threadId !== id)) throw new Error('请求不属于这个任务 Binding');
      if (name.id.startsWith('devin-permission:')) return nativeSessionAction(app, id, 'permission', name);
      if (name.questionKey) {
        const context = await nativeSessionContext(app, id);
        const state = devinNativePermissionState(id);
        const questions = devinQuestions(id)?.requests?.filter(request => !request.id.startsWith('devin-permission:'));
        if (!remoteContext || context.host || context.roots.length !== 1
            || !samePath(context.cwd, name.project) || context.roots.some(root => root.host || !samePath(root.root, name.project))
            || state?.thread !== id || state.turnId !== name.turnId || state.human?.i !== name.messageId
            || !devinNativePromptMatches(state.human.t, name.prompt) || questions?.length !== 1
            || questions[0].id !== name.id || JSON.stringify(questions[0]) !== name.questionKey
            || ![0, 1].includes(name.n)) throw new Error('Devin 原生问题不属于该任务的当前轮次');
      }
      const entry = devinElicitationEntries(id).find(entry => entry.id === name.id);
      if (!entry) throw new Error('这条问题已处理或不属于当前会话');
      const choice = ['accept', 'decline', 'cancel'][name.n];
      if (!choice) throw new Error('问题选项已变化');
      const answer = { action: choice, ...(choice === 'accept' ? { content: RemoteAgentRules.elicitationFields(entry.params.requestedSchema, name.fields || []) } : {}) };
      const response = entry.row.providerId === 'devin-cloud' && entry.row.request.method === 'ext/method' ? { action: answer } : answer;
      const legacy = devinLegacy();
      if (legacy) return devinLegacyAnswer(legacy, id, entry, response);
      const handle = devinSessionHandle(id);
      if (!handle) throw new Error('此 Devin 版本未提供已核对的原生问题回执');
      return replyDevinWindow(handle, entry.key, response);
    })();
    if (action === 'permission') return (async () => {
      if (remoteContext && (remoteContext.app !== app || remoteContext.threadId !== id)) throw new Error('请求不属于这个任务 Binding');
      if (name.permissionKey) {
        const context = await nativeSessionContext(app, id);
        const state = devinNativePermissionState(id);
        if (!remoteContext || context.host || context.roots.length !== 1
            || !samePath(context.cwd, name.project) || context.roots.some(root => root.host || !samePath(root.root, name.project))
            || !state?.active || state.thread !== id || state.turnId == null || state.turnId === '' || state.turnId !== name.turnId
            || state.pendingCount !== 1 || state.entries.length !== 1
            || state.human?.i !== name.messageId || !devinNativePromptMatches(state.human.t, name.prompt)
            || JSON.stringify(state) !== name.permissionKey)
          throw new Error('Devin 原生权限不属于该任务的当前轮次');
      }
      const entry = devinPermissionEntries(id).find(entry => entry.id === name.id);
      if (!entry) throw new Error('这条权限请求已结束或不属于当前会话');
      const options = entry.row.request.params.options, option = options[name.n];
      if (!option) throw new Error('原生权限选项已变化');
      if (name.permissionKey && (entry.key !== name.key || option.optionId !== name.optionId
          || !['allow_once', 'reject_once'].includes(name.kind) || option.kind !== name.kind
          || option.name !== name.label || options.filter(item => item.kind === name.kind).length !== 1))
        throw new Error('禁止持久化或不明确的原生权限决定');
      const response = { outcome: { outcome: 'selected', optionId: option.optionId } };
      const legacy = devinLegacy();
      if (name.permissionKey && legacy) return devinLegacyAnswer(legacy, id, entry, response);
      const handle = devinSessionHandle(id);
      if (!handle) throw new Error('此 Devin 版本未提供已核对的原生权限回执');
      return replyDevinWindow(handle, entry.key, response);
    })();
    if (['rename', 'archive', 'delete'].includes(action)) return (async () => {
      if (remoteContext && (remoteContext.app !== app || remoteContext.threadId !== id)) throw new Error('请求不属于这个任务 Binding');
      const session = devinSessionRecord(id);
      if (!session) throw new Error('没有找到这个会话');
      const info = await nativeSessionInfo(app, id, 'actions');
      if (!info.actions.includes(action)) throw new Error('此会话没有对应的原生操作入口');
      const legacy = devinLegacy();
      if (action === 'rename' && legacy) {
        const binding = devinLegacyBinding(legacy, id, session.providerId);
        if (!binding) throw new Error('Devin 重命名目标与原生连接器不匹配');
        await legacy.acpStore.dispatch(legacy.renameSessionThunk(binding.connectorId, binding.sessionId, name));
        let title;
        if (binding.connectorId === 'devin-cli') {
          for await (const rows of devinCliSessionPages(legacy)) {
            const row = rows.find(row => row.sessionId === binding.sessionId);
            if (row) { title = row.title; break; }
          }
        } else title = devinLegacyState().sessions.find(row => row.sessionId === devinNativeId(id) && row.providerId === binding.connectorId)?.title;
        return { action, confirmed: title === name, ...(remoteContext ? { title } : {}) };
      }
      if (action === 'rename') await devinSend(session.providerId, { method: '_cognition.ai/session/rename', params: { sessionId: id, title: name } });
      else await devinSend(session.providerId,
        { method: action === 'archive' ? 'session/archive' : 'session/delete', params: { sessionId: id, ...(action === 'archive' ? { archived: true } : {}) } });
      const after = action === 'delete' ? await nativeSessionCleanup(app, id) : nativeSessionInfo(app, id);
      return { action, confirmed: action === 'rename' ? after?.title === name : action === 'archive' ? !!after?.archived : !after.exists, ...(remoteContext && action === 'rename' ? { title: after?.title } : {}) };
    })();
    if (action === 'open') return (async () => {
      const native = await import('@exa/chat-client');
      const api = codexFiberProps(document.querySelector('#chat'), Infinity)
        .find(props => props.vscodeAPI?.executeCommand)?.vscodeAPI;
      if (!api) throw new Error('Devin 原生会话导航尚未就绪');
      await api.executeCommand('devin.sendChatActionMessage', {
        actionType: 'openCascadeIdInChatPanel', payload: native.encodeOpenCascadeIdInChatPanelPayload(devinNativeId(id)),
      });
      return true;
    })();
    if (action === 'createNative') return (async () => {
      const parent = devinSessionRecord(id || activeThread());
      const native = await import('@exa/chat-client');
      const cli = native.tryGetAcpSingleton('connectorService')?.getConnectorById('devin-cli');
      const provider = parent?.providerId || (cli?.status === 'connected' && cli.id);
      if (!provider) throw new Error('当前 Devin 窗口没有就绪的原生连接');
      // Legacy Devin CLI otherwise keeps new empty sessions in memory, where rename does not persist.
      const persistOnCreate = provider === 'devin-cli' && cli?.capabilities?._meta?.['cognition.ai/persistOnCreate'] === true;
      const created = await devinSend(provider,
        { method: 'session/new', params: { cwd: localFilePath(name.root), mcpServers: name.mcp ? [name.mcp] : [],
          _meta: { 'cognition.ai/skipPreferenceSeeding': true, ...(persistOnCreate ? { 'cognition.ai/persistOnCreate': true } : {}) } } });
      created.sessionId = created.sessionId.replace(/^devin-/, '');
      window.__remoteAgentNativeCreations.get(name.requestId).nativeThreadId = created.sessionId;
      return devinReadSession(created.sessionId, async () => {
        if (name.role === 'main' && name.model) {
          const config = devinSessionRecord(created.sessionId)?.configOptions?.find(row => row.category === 'model');
          if (name.desktopDispatch) {
            if (!config?.options.flatMap(group => group.options || [group]).some(row => row.value === name.model))
              throw Error('native_task_model_unavailable');
            if (config.currentValue !== name.model) await changeDevinModelOption(provider, created.sessionId, config.id, name.model);
          } else await nativeSessionAction(app, created.sessionId, 'model', name.model);
        }
        return nativeSessionContext(app, created.sessionId);
      });
    })();
    if ((action === 'queue' || action === 'submitPrompt'))
      return submitDevinWindow(id, { ...name, submit: action === 'submitPrompt' }, true);
    if (action === 'questionText') return devinNativeQuestionText(id, name);
    if (action === 'mode') return (async () => {
      const session = devinSessionRecord(id), config = session.configOptions.find(option => option.category === 'mode');
      const option = config?.options.flatMap(group => group.options || [group]).find(option => option.name === name);
      if (!option) throw new Error('模式不属于该 Devin 会话的原生候选');
      await changeDevinModelOption(session.providerId, id, config.id, option.value);
      return true;
    })();
    if (action === 'modelSetting') return (async () => {
      const read = async () => {
        const context = await nativeSessionContext(app, id);
        if (remoteContext?.app !== app || remoteContext.threadId !== id || activeThread() !== id
            || context.provider !== 'devin-cli' || context.host || !context.cwd || !samePath(context.cwd, name.cwd)) return null;
        const setting = devinAcpModelSetting(id);
        return setting && { context, ...setting };
      };
      const before = await read();
      if (!before) return { reason: 'native_window_context_changed' };
      if (JSON.stringify(before.snapshot) !== JSON.stringify(name.snapshot)) return { reason: 'native_setting_config_changed' };
      const choices = before.menu.items.filter(item => item.id === name.value);
      if (choices.length !== 1 || choices[0].disabled) return { reason: 'native_setting_not_available' };
      const { configId, currentValue } = before.snapshot;
      if (currentValue === name.value) return before;
      const ack = await changeDevinModelOption(before.context.provider, id, configId, name.value);
      const configs = ack?.configOptions?.filter(option => option.category === 'model');
      if (configs?.length !== 1 || configs[0].id !== configId || configs[0].currentValue !== name.value) return null;
      return read();
    })();
    if (action === 'model') return (async () => {
      if (remoteContext) {
        const session = devinSessionRecord(id), config = session.configOptions.find(option => option.category === 'model');
        if (!config?.options.flatMap(group => group.options || [group]).some(option => option.value === name)) throw new Error('模型不属于该原生会话的可用候选');
        await changeDevinModelOption(session.providerId, id, config.id, name);
        return true;
      }
      const picker = devinPickerProps(true), model = devinConfigs(picker).find(row => row.modelUid === name);
      if (!model) throw new Error('模型不属于当前 Devin 原生候选');
      await setDevinWindowSetting({ picker }, model); return true;
    })();
    return desktopActionUnhandled;
  };

  const submitDevinWindow = (id, name, composer = false) => {
    if (composer) return devinSubmitComposer(id, name);
    return recordDesktopSubmission(id, name, () => {
      const session = devinSessionRecord(id);
      fusionDevinState(id);
      return devinSend(session.providerId,
        { method: 'session/prompt', params: { sessionId: id, prompt: [{ type: 'text', text: name.text }],
          _meta: { 'cognition.ai/clientMessageId': name.requestId } } }, name.requestId);
    });
  };

  const confirmSharedDevinStop = async (id, handle, before, dispatched) => {
    let rejected = false, failure;
    Promise.resolve(dispatched).then(ack => { rejected = ack === false || !!ack?.error; }, error => { failure = error; });
    const deadline = performance.now() + taskTiming.devin_cancel_receipt;
    do {
      if (failure) throw failure;
      if (rejected) return false;
      const live = devinSessionHandle(id);
      if (live?.store !== handle.store || live?.connection !== handle.connection) return false;
      const current = devinCancelState(id, live);
      if (current?.turnId !== before.turnId || current?.providerId !== before.providerId
          || current.human?.i !== before.human?.i) return false;
      if (!current.active && !current.pending.length) {
        if (current.terminal) return current.terminal.status === 'cancelled';
        if (current.stopReason === 'cancelled' && before.stopReason !== 'cancelled') return true;
      }
      await new Promise(resolve => setTimeout(resolve, taskTiming.devin_composer_poll));
    } while (performance.now() < deadline);
    return false;
  };

  const cancelDevinWindow = async (id, name) => {
    const legacy = devinLegacy();
    if ((!name || name.cancelKey || name.phoneTurnId != null)) {
      if ((!remoteContext && name?.cancelKey) || (remoteContext && (name?.phoneTurnId != null || remoteContext.app !== 'devin' || remoteContext.threadId !== id)))
        throw new Error('请求不属于这个任务 Binding');
      const context = name?.cancelKey && await nativeSessionContext('devin', id);
      const handle = devinSessionHandle(id), state = legacy ? devinNativeCancelState(id, legacy) : devinCancelState(id, handle);
      if (name?.phoneTurnId != null && state?.turnId !== name.phoneTurnId)
        throw new Error('Devin 原生轮次已变化，请核对后再停止');
      if (name?.cancelKey && (context.host || context.provider !== name.providerId || context.roots.length !== 1
          || !samePath(context.cwd, name.project) || context.roots.some(root => root.host || !samePath(root.root, name.project))
          || !state?.active || state.thread !== id || state.providerId !== name.providerId
          || state.turnId !== name.turnId || state.human?.i !== name.messageId
          || !devinNativePromptMatches(state.human.t, name.prompt)
          || JSON.stringify(state) !== name.cancelKey))
        throw new Error('Devin 原生已不在该任务的精确在途轮次');
      if (!state?.active) return false;
      if (legacy) return devinLegacyStop(legacy, id, state);
      if (typeof handle?.connection?.send !== 'function') throw new Error('Devin 原生停止接口尚未就绪');
      // No await or second handle lookup between this final native snapshot
      // and dispatch to this exact session connection. Never answer a tool permission.
      const dispatched = sendDevinCancellation(packet => handle.connection.send(packet), devinNativeId(id));
      return confirmSharedDevinStop(id, handle, state, dispatched);
    }
    if (/^acp\d+$/.test(name?.messageId || '')) throw new Error('Devin ACP 取消缺少任务轮次证明');
    if (name?.turnId) await desktopExpectedStopTurn(name);
    const session = devinSessionRecord(id);
    if (!session) throw new Error('Devin 原生会话不可用');
    const ack = await sendDevinCancellation(packet => devinSend(session.providerId, packet), id);
    return devinCancellationConfirmed(ack);
  };
