  const desktopActionUnhandled = Symbol('desktopActionUnhandled');
  const nativeValue = value => doc.defaultView.JSON.parse(JSON.stringify(value));
  const nativeSessionContext = async (app, id) => {

    if (rendererUses(app, 'editor-service')) {
      const services = editorSessionServices();
      if (!services) throw new Error('Cursor 原生会话管理器尚未就绪');
      const handle = await services.data.getComposerHandleById(id);
      if (!handle) throw new Error('Cursor 原生目录中没有这个会话');
      const data = handle.data, workspace = services.composer.composerChatService._workspaceContextService.getWorkspace();
      const headers = (await services.data._storageService.collectionQuery('composerHeaders')).map(row => JSON.parse(row));
      const uris = cursorSessionWorkspaceUris(data, headers.find(row => row.composerId === id), workspace);
      if (uris?.some(uri => uri.scheme !== 'file')) throw new Error('请选择目标机器的 Remote Agent 打开该项目');
      const roots = (uris || []).map(uri => ({ root: uriFilePath(uri), host: '' }));
      const agentWorkspace = !roots.length && cursorWorkspace(id);
      if (agentWorkspace) roots.push(agentWorkspace);
      return { app, threadId: id, host: roots[0]?.host || '', cwd: roots[0]?.root || '', roots, projectless: !roots.length && uris?.length === 0 };
    }
    let session = devinSessionRecord(id);
    if (devinCliSession(id) && (IS_WIN ? !session?.cwd : !devinDirectoryRow(id))) {
      if (!IS_WIN) await nativeSessionCatalog('devin', [id]);
      else {
        const budget = taskTiming.desktop_catalog_read, deadline = performance.now() + budget;
        const timeout = new Error('native_devin_context_catalog_timeout');
        let timer, expired = false;
        const checkDeadline = () => { if (expired || performance.now() >= deadline) throw timeout; };
        try {
          await Promise.race([
            new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(timeout); }, budget); }),
            nativeSessionCatalog('devin', [id], checkDeadline),
          ]);
        } finally { clearTimeout(timer); }
      }
      session = devinSessionRecord(id);
    }
    if (!session) throw new Error('Devin 原生目录中没有这个会话');
    if (session.providerId === 'devin-cli' && !session.cwd) throw new Error('Devin 原生目录尚未提供这个会话的项目路径');
    return { app, threadId: id, provider: session.providerId, host: '', cwd: localFilePath(session.cwd || ''), roots: session.cwd ? [{ root: localFilePath(session.cwd), host: '' }] : [] };
  };
  const nativeSessionCatalog = async (app, ids, checkDevinDeadline) => {
    if (rendererUses(app, 'editor-service')) {
      const services = editorSessionServices(), service = services?.data;
      if (!service) return { ready: false };
      await service.whenInitialComposerDataLoaded();
      const rows = (await service._storageService.collectionQuery('composerHeaders')).map(row => JSON.parse(row));
      const loaded = new Map(service.allComposersData.allComposers.map(row => [row.composerId, row]));
      const workspace = services.composer.composerChatService._workspaceContextService.getWorkspace();
      return { ready: true, complete: true, rows: rows.flatMap(row => {
        const current = loaded.get(row.composerId) || row;
        const uris = cursorSessionWorkspaceUris(current, row, workspace), uri = uris?.[0];
        if (uris?.some(place => place.scheme !== 'file')) return [];
        return [{ id: row.composerId, archived: !!row.isArchived, title: current.name || row.name || '',
          workspace: uri ? uriFilePath(uri) : '', host: '',
          workspaceId: (row.workspaceIdentifier || current.workspaceIdentifier)?.id || '', projectless: uris?.length === 0,
          workspaceConfirmed: !!uri,
          lastUsed: current.lastUpdatedAt || row.createdAt || 0, running: cursorSessionRunning(row.composerId) }];
      }) };
    }
    if (rendererUses(app, 'tabbed-session')) {
      const native = await import('@exa/chat-client');
      checkDevinDeadline?.();
      const connectors = native.tryGetAcpSingleton('connectorService');
      if (!connectors?.hasReceivedConnectors()) return { ready: false };
      const sessionsInView = devinSessions();
      const at = Date.now(), cli = [], cliPrefix = 'acp/devin-cli/';
      const cliReady = connectors.getConnectors().some(connector => connector.id === 'devin-cli' && connector.status === 'connected');
      if (cliReady) for await (const rows of devinCliSessionPages(native, checkDevinDeadline))
        cli.push(...rows.map(row => ({ ...row, sessionId: cliPrefix + row.sessionId })));
      const cliIds = new Set(cli.map(row => row.sessionId));
      const sessions = [...sessionsInView.filter(row => !cliReady || row.providerId !== 'devin-cli'
        || row._meta?.['cognition.ai/isArchived'] === true && !cliIds.has(row.sessionId)), ...cli];
      const displayed = new Map(sessionsInView.map(row => [row.sessionId, row]));
      const known = new Set(sessions.map(row => row.sessionId));
      const requests = Object.values(devinAgentRequests()).filter(request => request.status === 'completed'
        && ['session/archive', 'session/delete', 'session/load', 'session/resume'].includes(request.method));
      const times = new Map();
      for (const request of requests) times.set(request.params.sessionId, Math.max(times.get(request.params.sessionId) || 0, request.completedAt));
      const removed = requests.filter(request => request.method === 'session/delete' && !known.has(request.params.sessionId)).map(request => request.params.sessionId);
      const missing = ids.filter(id => cliReady && id.startsWith(cliPrefix) && !known.has(id));
      const rows = sessions.map(row => {
          const current = displayed.get(row.sessionId) || row;
          return { id: row.sessionId, archived: current._meta?.['cognition.ai/isArchived'] === true,
            at: Math.max(Date.parse(current.updatedAt) || 0, times.get(row.sessionId) || 0),
            title: current.title || row.title || '', workspace: localFilePath(row.cwd || current.cwd || ''), host: '',
            lastUsed: Date.parse(current.updatedAt || row.updatedAt) || 0, running: ['active', 'pending', 'canceling'].includes(current.status) };
        });
      const previous = IS_WIN ? window.__remoteAgentDevinDirectory : null;
      const directory = new Map(rows.map(row => {
        const workspace = !row.workspace && previous?.get(row.id)?.workspace;
        return [row.id, workspace ? { ...row, workspace } : row];
      }));
      checkDevinDeadline?.();
      window.__remoteAgentDevinDirectory = directory;
      return { ready: true, complete: false, rows,
        removed, removedAt: Object.fromEntries(removed.map(id => [id, times.get(id)])), missing, cliReady, at };
    }
    return { ready: false };
  };
  const nativePreviewActivity = (tools, model, effort = '', tasks = null) => {
    const states = { completed: 'done', complete: 'done', in_progress: 'run', inProgress: 'run', running: 'run', failed: 'error', error: 'error', declined: 'error' };
    return { model: model || '', effort: effort || '', tasks, tools: [...new Map(tools.map(tool => [tool.id, tool])).values()].slice(-3).map(tool => ({
      id: tool.id, label: String(tool.label || '').replace(/\s+/g, ' ').trim().slice(0, 240), state: states[tool.status] || '',
    })).filter(tool => tool.label) };
  };
  const nativeSessionPreview = async (app, id, previous) => {
    const status = (scopes = [], manager = null, host = '') => {
      const run = agentRun(app, id, scopes, manager), waiting = nativeWaiting(app, id);
      return { threadId: id, host, run, busy: run?.status === 'running', ...waiting, statusKnown: !!run || !!waiting };
    };
    const summary = value => {
      const text = String(value || '').replace(/\s+/g, ' ').trim();
      return { available: true, last: text.slice(-600), text };
    };
    if (rendererUses(app, 'editor-service')) {
      const service = editorSessionServices()?.data;
      const peek = await service.composerDataHandleManager.peekComposerData(id);
      const data = peek?.source === 'memory' ? peek.handle.data : peek?.data;
      if (!data) return { available: false };
      const headers = (data.fullConversationHeadersOnly || []).slice(-12);
      const messages = await cursorMessages(id, data, headers);
      const selected = data.modelConfig?.selectedModels?.[0], model = editorPickerProps(true)?.models.find(m => m.name === selected?.modelId || m.id === selected?.modelId);
      const todos = data.todos || [], tasks = todos.length ? { done: todos.filter(t => t.status === 'completed').length, total: todos.length, current: todos.find(t => t.status === 'in_progress')?.content || '' } : null;
      const tools = messages.slice(messages.findLastIndex(m => m?.type === 1) + 1).filter(m => m?.toolFormerData).map(m => {
        const tool = m.toolFormerData;
        return { id: tool.toolCallId || m.bubbleId, label: tool.toolCall?.tool?.value?.description || tool.params?.commandDescription || tool.name, status: tool.error ? 'error' : tool.status };
      });
      return { ...summary(messages.findLast(m => m?.text?.trim())?.text), status: status(), ...nativePreviewActivity(tools, model?.clientDisplayName || model?.inputboxShortModelName || selected?.modelId || data.modelConfig?.modelName, '', tasks) };
    }
    if (rendererUses(app, 'tabbed-session')) {
      return devinReadSession(id, () => {
        const messages = devinMessages(id);
        const message = messages.findLast(m => ['agent_message', 'user_message'].includes(m.kind)
          && m.content?.some(block => block.content?.type === 'text' && block.content.text?.trim()));
        const model = devinSessionModel(id)?.name;
        const tools = messages.slice(messages.findLastIndex(m => m.kind === 'user_message') + 1).filter(m => m.kind === 'tool_call').map(m => ({
          id: m.content.toolCallId || m.id, label: m.content.title, status: m.content.status,
        }));
        const task = devinMessageItems(messages).findLast(item => item.k === 'tasks');
        const tasks = task ? { done: task.done, total: task.total, current: task.items.find(item => item.status === 'in_progress')?.t || '' } : null;
        return { ...summary(devinMessageText(message?.content)), status: status(), ...nativePreviewActivity(tools, model, '', tasks) };
      });
    }
    throw new Error('此会话不支持原生摘要');
  };
  const dispatchKey = value => String(value || '').trim().toLowerCase().replace(/[‐‑–—]/g, '-');
  const dispatchNativeTarget = (app, requested) => {
    if (rendererUses(app, 'editor-service')) {
      const picker = editorPickerProps(true);
      if (!picker) return null;
      const selected = (picker.selections || picker.initialSelections || [])[0];
      const value = requested.model || selected?.modelId;
      const rows = cursorTaskModelRows(picker);
      const choice = cursorSettingChoice(rows, value, dispatchKey);
      if (!choice) return null;
      const item = picker.models.find(row => row.name === choice.id);
      const definition = item.parameterDefinitions?.find(row => row.id === 'reasoning_effort');
      if (!definition) return requested.effort ? null : { model: item.name, effort: '' };
      const rowsForModel = cursorEffortRows({ ...picker, selections: [{ modelId: item.name }] });
      const current = selected && (selected.modelId === item.name || selected.modelId === item.id);
      const effort = requested.effort || (current && selected.parameters?.find(row => row.id === 'reasoning_effort')?.value);
      const match = cursorSettingChoice(rowsForModel, effort, dispatchKey);
      return match ? { model: item.name, effort: match.id } : null;
    }
    const picker = devinPickerProps(true);
    if (!picker) return null;
    const configs = devinConfigs(picker).filter(row => !row.disabled);
    const key = dispatchKey(requested.model || devinSessionModel(activeThread())?.value);
    if (!key) return null;
    const effort = dispatchKey(requested.effort), owner = devinSessionRecord(activeThread())?.providerId;
    const nativeEffort = row => dispatchKey((row.familyMetadata?.['Reasoning Effort'] || row.familyMetadata?.Effort)?.name);
    const exact = configs.filter(row => dispatchKey(row.modelUid) === key || dispatchKey(row.label) === key
      || !!effort && dispatchKey(row.label) === key + ' ' + effort);
    const matches = exact.filter(row => {
      if (effort && nativeEffort(row) !== effort) return false;
      return row.modelUid !== 'swe-2-1-high' || owner === 'devin-cli' && /^(free|免费)$/i.test(picker.getCostTag?.(row)?.label || '');
    });
    return matches.length === 1 ? { model: matches[0].modelUid, effort: '' } : null;
  };
  const desktopDispatchSettings = async (app, id) => {
    if (rendererUses(app, 'editor-service')) {
      const services = editorSessionServices(), manager = services?.data.composerDataHandleManager;
      const peek = await manager?.peekComposerData(id);
      const data = peek?.source === 'memory' ? peek.handle?.data : peek?.data;
      if (data?.composerId !== id || data.isArchived || data.modelConfig?.selectedModels?.length !== 1) return null;
      const [selected] = data.modelConfig.selectedModels;
      const model = editorPickerProps(true)?.models.find(row => row.id === selected.modelId || row.name === selected.modelId)?.name
        || selected.modelId;
      const effort = selected.parameters?.find(row => row.id === 'reasoning_effort')?.value || '';
      const waiting = cursorPendingTool(id).decisions.length > 0;
      const busy = cursorSessionRunning(id, data);
      const statusKnown = busy || waiting || ['none', 'completed', 'aborted'].includes(data.status);
      return { model, effort, busy, waiting, statusKnown };
    }
    const read = () => {
      const record = devinSessionRecord(id);
      const model = record?.configOptions?.find(row => row.category === 'model')?.currentValue;
      if (!model || record._meta?.['cognition.ai/isArchived']) return null;
      if (model === 'swe-2-1-high' && (record.providerId !== 'devin-cli' || !dispatchNativeTarget(app, { model }))) return null;
      const { busy, waiting, statusKnown, completedTurn } = devinDesktopDispatchStatus(id);
      // Only the mounted, live CLI owner can confirm that a completed session
      // is reusable when another renderer's transport cannot answer.
      const completedOwner = completedTurn && !busy && !waiting && activeThread() === id
        && !!devinLegacySubmitControl(id) && nativeSessionInfo(appForRenderer('tabbed-session'), id, 'connection') === 'success'
        && devinLegacy().tryGetAcpSingleton('connectorService')?.getConnectorById(record.providerId)?.status === 'connected';
      return { model, effort: '', busy, waiting, statusKnown, completedOwner };
    };
    return devinSessionData(id) || !devinCliSession(id) ? read() : devinReadSession(id, read);
  };
  const desktopDispatchWindow = (app, id) => {
    const surface = rendererUses(app, 'editor-service') ? document.title === 'Cursor Agents' ? 'agent' : 'editor' : tabbedSurface();
    if (!surface || activeThread() !== id || workspaceTrustState().required) return null;
    const state = agentState();
    if (!state || state.thread !== id) return null;
    const launch = rendererUses(app, 'tabbed-session') && id ? devinDesktopDispatchStatus(id) : null;
    const nativeInput = rendererUses(app, 'tabbed-session') && id && (devinLegacy() ? devinLegacySubmitControl(id) : devinNativeSubmission(id, true));
    const panel = rendererUses(app, 'tabbed-session') && findPanel(), log = rendererUses(app, 'tabbed-session') && tabbedTranscript();
    const unscoped = launch?.statusKnown && !launch.waiting && !launch.busy && nativeInput && !devinQnBand()
      && panel && log && state.waiting?.startsWith('g:') && buttonsIn(panel, true)
        .filter(({ el, label }) => !inItem(el) && !inQn(el) && WAIT.test(label))
        .every(({ el }) => !log.contains(el) && !el.closest('[role=dialog], [role=alertdialog], [data-band-item], [data-composer-body], .ui-prompt-input'));
    const placement = rendererUses(app, 'editor-service') && surface === 'agent' ? cursorProjectPicker()?.selectedTarget?.id?.uri : null;
    const agentRoot = rendererUses(app, 'editor-service') && surface === 'agent'
      ? id && !/^(?:empty-state-draft$|draft-)/.test(id) ? cursorWorkspace(id)
        : placement?.scheme === 'file' ? { root: uriFilePath(placement), host: '' } : null
      : null;
    return { surface, threadId: id, busy: !!state.busy || !!launch?.busy,
      waiting: !!launch?.waiting || !!state.waiting && !unscoped,
      draft: !!composerDraft() || !!attachmentRows().length || !!(nativeInput?.input && !nativeInput.props.isInputEmpty),
      agentRoot, ready: rendererUses(app, 'editor-service') || (id ? !!nativeInput && !!launch?.statusKnown : surface === 'editor') };
  };
  const nativeSessionInfo = (app, id, catalog = false, previous = null) => {
    if (rendererUses(app, 'editor-service') || rendererUses(app, 'tabbed-session')) {
      const dispatch = rendererUses(app, 'editor-service') ? cursorSessionInfo : devinSessionInfo;
      const result = dispatch(id, catalog, previous);
      if (result !== desktopActionUnhandled) return result;
    }

    if (catalog === 'nativeInteractionState') {
      const questions = rendererUses(app, 'editor-service') ? cursorNativeQuestions() : devinQuestions(id);
      const waiting = nativeWaiting(app, id) || {};
      if (questions?.requests?.length) Object.assign(waiting, {
        waiting: JSON.stringify([id, ...questions.requests.map(request => request.id)]),
        waitingText: questions.requests.map(request => request.text).join('\n'),
      });
      const items = rendererUses(app, 'editor-service') ? (waiting.waitingToolIds || []).filter(approvalId => approvalId !== questions?.id)
        .map(approvalId => {
          const { capability, terminal } = cursorPendingTool(id);
          const tool = terminal?.toolCallId === approvalId ? terminal.tool : capability.getBubbleDataByToolCallId(approvalId);
          const scope = JSON.stringify(tool?.params || {}), permissionKey = JSON.stringify({ name: tool?.name, params: tool?.params || {} });
          return { i: approvalId, approvalId, permission: tool?.name || '', scope: scope.slice(0, 2000),
            permissionKey: permissionKey.length <= 64000 ? permissionKey : null, b: ['Run', 'Skip'],
            actions: [approvalId + ':accept', approvalId + ':reject'] };
        }) : [];
      let requestBinding = null;
      if (rendererUses(app, 'editor-service') && waiting.waitingToolIds?.length === 1) {
        const { data, capability, decisions, terminal } = cursorPendingTool(id);
        const requestId = waiting.waitingToolIds[0];
        const bubbleId = terminal?.toolCallId === requestId ? terminal.bubbleId
          : questions?.id === requestId ? cursorQuestionBubbleId(capability, requestId)
          : capability.getPendingDecisionBubbleIdForToolCall(requestId);
        const headers = data.fullConversationHeadersOnly || [], at = headers.findIndex(header => header.bubbleId === bubbleId);
        const activeOwner = !!data.conversationActionManager && !data.conversationActionManager.signal.aborted;
        // The current Cursor may remove a pending ask_question tool bubble
        // from headers while still holding its unique live native decision.
        const liveQuestion = questions?.id === requestId && decisions.length === 1 && activeOwner
          && capability.getBubbleDataByToolCallId(requestId)?.name === 'ask_question';
        const user = at >= 0 ? headers.slice(0, at).findLast(header => header.type === 1)
          : bubbleId && liveQuestion ? headers.findLast(header => header.type === 1) : null;
        if (user && bubbleId && data.chatGenerationUUID)
          requestBinding = { bubbleId, messageId: user.bubbleId, generationId: data.chatGenerationUUID };
      }
      return { state: { ...waiting, thread: id }, questions, items, requestBinding,
        ...(rendererUses(app, 'tabbed-session') ? { permissions: devinNativePermissionState(id) } : {}) };
    }
    if (catalog === 'history' && (rendererUses(app, 'editor-service') || rendererUses(app, 'tabbed-session'))) return (async () => {
      const context = await nativeSessionContext(app, id);
      return nativeConversationChat(true, 160, previous, context);
    })();
    if (catalog === 'dispatchTarget') return dispatchNativeTarget(app, previous);
    if (catalog === 'dispatchSettings') return desktopDispatchSettings(app, id);
    if (catalog === 'dispatchWindow') return desktopDispatchWindow(app, id);
    if (catalog === 'routingDefaults') {
      const threadId = activeThread() || '';
      if (rendererUses(app, 'editor-service')) {
        const picker = editorPickerProps(true);
        if (!picker) return null;
        const selected = picker.selections || picker.initialSelections || [];
        const active = selected.length === 1 ? selected[0] : null;
        const model = previous || active?.modelId;
        const native = picker.models.find(row => row.name === model || row.id === model);
        if (!native) return null;
        const effort = active?.modelId === model
          ? active.parameters?.find(row => row.id === 'reasoning_effort')?.value : undefined;
        return { threadId, model, effort: effort ??
          (Array.isArray(native.parameterDefinitions) && !native.parameterDefinitions.some(row => row.id === 'reasoning_effort') ? '' : undefined) };
      }
      if (rendererUses(app, 'tabbed-session') && tabbedSurface()) {
        const sessionModel = threadId && devinSessionModel(threadId)?.value;
        const picker = devinPickerProps(true), selected = picker?.selectedModels;
        const model = sessionModel || (selected?.length === 1 ? devinSelectedModel(picker)?.modelUid : undefined);
        return model ? { threadId, model, effort: '' } : null;
      }
      return null;
    }
    if (catalog === 'settings') {
      if (rendererUses(app, 'editor-service')) return cursorSessionSettings(id);
      const config = devinSessionRecord(id)?.configOptions.find(row => row.category === 'model');
      return { model: config?.currentValue || '', family: '', effort: '', usage: null,
        usageBasis: '原生 ACP 会话未提供可归因的任务账单；模型 ID 包含原生强度' };
    }
    if (catalog === 'creation') {
      const value = window.__remoteAgentNativeCreations?.get(previous);
      return value ? { status: value.status, context: value.context, nativeThreadId: value.nativeThreadId, error: value.error } : null;
    }
    if (catalog === 'actions') return nativeSessionInfo(app, id);
    if (rendererUses(app, 'tabbed-session') && catalog === 'bind') return devinReadSession(id, () => nativeSessionContext(app, id));
    if ((rendererUses(app, 'editor-service') || rendererUses(app, 'tabbed-session')) && catalog === 'settingsMenu') return (async () => {
      const context = await nativeSessionContext(app, id);
      const menu = nativeSettingMenu(app, id, previous);
      const setting = context.provider === 'devin-cli' && previous === 'model' && devinAcpModelSetting(id, menu);
      return { context, menu, ...(setting && { snapshot: setting.snapshot }) };
    })();
    if (catalog === 'context') return nativeSessionContext(app, id);
    if (catalog === 'preview') return nativeSessionPreview(app, id, previous);
    if (catalog) return nativeSessionCatalog(app, id);
    if (rendererUses(app, 'editor-service')) {
      const services = editorSessionServices();
      const session = services?.data.allComposersData.allComposers.find(c => c.composerId === id);
      return session ? { title: session.name || 'New Agent', archived: !!session.isArchived, running: cursorSessionRunning(id, undefined, activeThread() === id && isBusy()), actions: ['rename', 'delete'] } : null;
    }
    const session = devinSessionRecord(id);
    if (!session) return null;
    const actions = devinSessionMenu(id)?.actions || [];
    return { title: session.title || '', archived: session._meta?.['cognition.ai/isArchived'] === true, running: ['active', 'pending', 'canceling'].includes(session.status),
      actions: ['rename', 'archive', 'delete'].filter(name => actions.some(a => a.label.toLowerCase() === name && !a.disabled)) };
  };
  const recordDesktopSubmission = async (id, name, submit, steerQueue) => {
    const submissions = window.__remoteAgentNativeSubmissions ||= new Map();
    if (submissions.has(name.requestId)) return true;
    const record = { threadId: id, status: 'submitting', at: Date.now() };
    submissions.set(name.requestId, record);
    const queueBefore = steerQueue && new Set(steerQueue.getQueueItems().map(item => item.id));
    const submitted = submit(record);
    const finished = Promise.resolve(submitted).then(() => {
      record.status = 'handler_finished';
      if (!steerQueue || activeThread() !== id) return;
      const items = steerQueue.getQueueItems();
      const matches = items.filter(item => !queueBefore.has(item.id) && !item.delivery
        && steerQueue.toComposerQueueItem(item)?.query === name.text);
      if (matches.length === 1 && matches[0].id && items.filter(item => item.id === matches[0].id).length === 1) {
        record.queueId = matches[0].id;
        record.steerGenerationId = name.steerGenerationId;
        return { queueId: record.queueId };
      }
    }, error => {
      Object.assign(record, { status: 'error', message: String(error.message || error),
        outcome: error.delivery?.stage === 'outcome-unknown' ? 'unknown' : error.jsonRpcCode != null ? 'rejected' : 'unknown' });
      (window.__remoteAgentSubmitErrors ||= []).push({ requestId: name.requestId, message: String(error.message || error) });
      doc.defaultView.dispatchEvent(new doc.defaultView.Event('remote-agent-submit-error'));
    });
    if (steerQueue) return await finished || true;
    return record.settings ? { settings: record.settings } : true;
  };

  const desktopExpectedStopTurn = async name => {
    if (name?.turnId) {
      const turn = await desktopTurnReceipt(name.messageId, '', [], name.generationId || '');
      if (turn.ended || !turn.current || turn.turnId !== name.turnId
          || name.generationId && turn.generationId !== name.generationId
          || name.expectedPrompt !== undefined && turn.user !== name.expectedPrompt) throw new Error('原生已不在该任务轮次');
      return turn;
    }
    return null;
  };

  const nativeSessionAction = async (app, id, action, name) => {
    if (rendererUses(app, 'editor-service') || rendererUses(app, 'tabbed-session')) {
      const dispatch = rendererUses(app, 'editor-service') ? cursorSessionAction : devinSessionAction;
      const result = dispatch(id, action, name);
      if (result !== desktopActionUnhandled) return result;
    }

    if (action === 'create') {
      const creations = window.__remoteAgentNativeCreations ||= new Map();
      if (!name.requestId) throw new Error('后台会话创建缺少请求身份');
      const previous = creations.get(name.requestId);
      if (previous) return previous.promise;
      const record = { status: 'creating', context: null };
      creations.set(name.requestId, record);
      record.promise = nativeSessionAction(app, id, 'createNative', name).then(context => {
        record.status = 'created'; record.context = context; return context;
      }, error => {
        record.status = record.nativeThreadId ? 'created_context_pending' : error.jsonRpcCode != null ? 'rejected' : 'unknown';
        record.error = String(error.message || error); throw error;
      });
      return record.promise;
    }
    if (action === 'createDispatch') {
      const windowState = desktopDispatchWindow(app, id);
      if (!windowState?.ready || windowState.waiting || windowState.draft)
        return { dispatchRejected: 'native_window_busy_waiting_or_draft' };
      let workspacePlacement;
      if (rendererUses(app, 'editor-service')) {
        if (windowState.surface === 'agent') {
          const props = [...doc.querySelectorAll('[data-glass-agent-id]')]
            .filter(el => id && el.getAttribute('data-glass-agent-id') === id)
            .flatMap(el => rendererFiberProps(el, 24)).find(p => p.agentWorkspace);
          workspacePlacement = props?.agentWorkspace?.workspaceIdentifier
            || cursorProjectPicker()?.selectedTarget?.id;
          const uri = workspacePlacement?.uri;
          if (uri?.scheme !== 'file' || !samePath(uriFilePath(uri), name.root))
            return { dispatchRejected: 'native_window_project_ambiguous' };
        } else workspacePlacement = cursorProjectPlacement(name.root, false);
        if (!workspacePlacement)
          return { dispatchRejected: 'native_window_project_ambiguous' };
      }
      if (rendererUses(app, 'tabbed-session') && id && !samePath(devinSessionRecord(id)?.cwd, name.root))
        return { dispatchRejected: 'native_window_project_ambiguous' };
      const settings = name.model && dispatchNativeTarget(app, name);
      const confirmed = settings && settings.model === name.model && settings.effort === name.effort;
      if (!confirmed && name.requireModel)
        return { dispatchRejected: 'native_task_model_unavailable' };
      const created = await nativeSessionAction(app, id, 'create', { ...name, workspacePlacement,
        model: confirmed ? settings.model : undefined, effort: confirmed ? settings.effort : undefined });
      return confirmed ? created : { ...created, modelUnconfirmed: true };
    }
    if (action === 'send') {
      if (rendererUses(app, 'editor-service')) return submitCursorWindow(id, name);
      throw new Error('Codex 窗口发送需要已绑定的编辑器输入框');
    }
    if (action === 'stop') {
      if (!remoteContext && activeThread() !== id) throw new Error('原生会话已切换，未请求停止');

      return rendererUses(app, 'editor-service') ? cancelCursorWindow(id, name) : cancelDevinWindow(id, name);
    }
    if (action === 'effort') return pickEffort(name);
    if (rendererUses(app, 'editor-service')) {
      const services = editorSessionServices();
      if (action === 'open') { await services.composer.openComposer(id); return true; }
      if (action === 'model') {
        const props = editorPickerProps(true), model = props.models.find(model => [model.clientDisplayName, model.inputboxShortModelName, model.name].includes(name));
        if (!model && name !== 'Auto') return false;
        props.onSelectionChange([{ modelId: model?.name || 'default', parameters: [] }]);
        return true;
      }
      const handle = await services.data.getComposerHandleById(id);
      const session = handle?.data;
      if (!session) throw new Error('没有找到这个会话');
      if (action === 'rename') {
        if (session.createdFromBackgroundAgent?.bcId) await services.background.renameBackgroundComposer(session.createdFromBackgroundAgent.bcId, name);
        else {
          await services.composer.renameComposer(id, name, { throwOnFailure: true });
          if (typeof services.data.persistComposerWorkspacePlacement === 'function') {
            const [stored] = await services.data._storageService.collectionQuery('composerHeaders', { where: { composerId: id } });
            const workspaceIdentifier = stored ? JSON.parse(stored).workspaceIdentifier : session.workspaceIdentifier;
            await services.data.persistComposerWorkspacePlacement(id, { name, workspaceIdentifier });
          } else await services.data.saveComposers();
          await services.data.syncComposerHeadersFromCanonicalStorage();
        }
      } else if (action === 'delete') {
        await services.composer.deleteComposer(id);
      } else throw new Error('此会话不支持这个操作');
      const after = (await nativeSessionCatalog('cursor')).rows.find(c => c.id === id);
      const empty = services.data.getComposerDataIfLoaded(id)?.fullConversationHeadersOnly?.length === 0;
      const outcome = action === 'rename' ? 'rename' : after?.archived ? 'archive' : !after ? 'delete' : empty ? 'clear' : null;
      return { confirmed: action === 'rename' ? after?.title === name : !!outcome, action: outcome,
        ...(remoteContext && action === 'rename' ? { title: after?.title } : {}) };
    }
    const item = devinSessionMenu(id)?.actions.find(a => a.label.toLowerCase() === action && !a.disabled);
    if (!item) throw new Error('此会话没有对应的原生操作入口');
    await item.onClick(item.direct ? name : undefined);
    return { direct: !!item.direct };
  };
  const nativeConfirmedTitle = (app, id) => {
    if (activeThread() !== id) return '';
    if (rendererUses(app, 'editor-service')) {
      const name = editorSessionServices()?.data.allComposersData.allComposers.find(c => c.composerId === id)?.name;
      const tab = [...doc.querySelectorAll('.tab[data-resource-name]')].find(t => t.dataset.resourceName === id);
      const row = [...doc.querySelectorAll('[data-sidebar-item-key]')].find(t => t.getAttribute('data-sidebar-item-key') === 'row:' + id);
      const label = tab?.querySelector('.label-name')?.textContent || row?.querySelector('.ui-sidebar-menu-button-label')?.textContent;
      return name && label?.trim() === name ? name : '';
    }
    if (rendererUses(app, 'tabbed-session')) {
      const name = devinSessionRecord(id)?.title;
      const tab = devinTabEls().find(t => rendererFiberProps(t, 24).some(p => p.sessionId === id));
      const label = devinSessionMenu(id)?.row.querySelector('button[aria-label]')?.getAttribute('aria-label') || (tab?.querySelector('span') || tab)?.innerText;
      return name && label?.trim() === name ? name : '';
    }
    return '';
  };
