  const desktopActionUnhandled = Symbol('desktopActionUnhandled');
  const nativeValue = value => doc.defaultView.JSON.parse(JSON.stringify(value));
  const nativeSessionContext = async (app, id) => {
    if (app === 'codex') return codexWindowSessionContext(id);
    if (app === 'cursor') {
      const services = cursorSessionServices();
      if (!services) throw new Error('Cursor 原生会话管理器尚未就绪');
      const handle = await services.data.getComposerHandleById(id);
      if (!handle) throw new Error('Cursor 原生目录中没有这个会话');
      const data = handle.data, workspace = services.composer.composerChatService._workspaceContextService.getWorkspace();
      const headers = (await services.data._storageService.collectionQuery('composerHeaders')).map(row => JSON.parse(row));
      const uris = cursorSessionWorkspaceUris(data, headers.find(row => row.composerId === id), workspace);
      const roots = (uris || []).map(uri => ({ root: uri.scheme === 'file' ? uriFilePath(uri) : uri.path, host: uri.scheme === 'file' ? '' : uri.authority.replace(/^ssh-remote\+/, '') }));
      const agentWorkspace = !roots.length && cursorWorkspace(id);
      if (agentWorkspace) roots.push(agentWorkspace);
      return { app, threadId: id, host: roots[0]?.host || '', cwd: roots[0]?.root || '', roots, projectless: !roots.length && uris?.length === 0 };
    }
    let session = devinSessionRecord(id);
    if (devinCliSession(id) && (IS_WIN ? !session?.cwd : !devinDirectoryRow(id))) {
      if (!IS_WIN) await nativeSessionCatalog('devin', [id]);
      else {
        const budget = 3500, deadline = performance.now() + budget;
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
    if (app === 'cursor') {
      const services = cursorSessionServices(), service = services?.data;
      if (!service) return { ready: false };
      await service.whenInitialComposerDataLoaded();
      const rows = (await service._storageService.collectionQuery('composerHeaders')).map(row => JSON.parse(row));
      const loaded = new Map(service.allComposersData.allComposers.map(row => [row.composerId, row]));
      const workspace = services.composer.composerChatService._workspaceContextService.getWorkspace();
      return { ready: true, complete: true, rows: rows.map(row => {
        const current = loaded.get(row.composerId) || row;
        const uris = cursorSessionWorkspaceUris(current, row, workspace), uri = uris?.[0];
        return { id: row.composerId, archived: !!row.isArchived, title: current.name || row.name || '',
          workspace: uri?.scheme === 'file' ? uriFilePath(uri) : uri?.path || '', host: uri && uri.scheme !== 'file' ? uri.authority.replace(/^ssh-remote\+/, '') : '',
          workspaceId: (row.workspaceIdentifier || current.workspaceIdentifier)?.id || '', projectless: uris?.length === 0,
          workspaceConfirmed: !!uri,
          lastUsed: current.lastUpdatedAt || row.createdAt || 0, running: cursorSessionRunning(row.composerId) };
      }) };
    }
    if (app === 'devin') {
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
    const scopes = codexHistoryScopes();
    const client = codexConversationManager(null, scopes, 'local')?.requestClient || codexConnectedRpc('local', scopes);
    if (typeof client?.sendRequest !== 'function') return { ready: false };
    const requestCatalog = (method, params) => codexRpcCall(client, 'sendRequest', method, params, { priority: 'background', source: 'thread_list' });
    const rows = [], active = new Set();
    const catalogRow = (row, archived) => ({ id: row.id, archived, path: row.path, title: row.name || '',
      workspace: localFilePath(row.cwd || ''), host: '', running: row.status?.type === 'active',
      nativeStatus: row.status?.type,
      waiting: row.status?.activeFlags?.includes('waitingOnUserInput') ? 'q:' : row.status?.activeFlags?.includes('waitingOnApproval') ? 'approval' : '',
      statusKnown: ['active', 'idle', 'systemError'].includes(row.status?.type), lastUsed: (row.updatedAt || 0) * 1000 });
    const request = Array.isArray(ids) ? { ids } : ids;
    let nextCursor = null;
    if (!request.threads) {
      const page = await requestCatalog('thread/list', { archived: false, cursor: request.cursor || null, limit: 100, modelProviders: null, sourceKinds: null, sortKey: 'updated_at', useStateDbOnly: true });
      for (const row of page.data) { active.add(row.id); rows.push(catalogRow(row, false)); }
      nextCursor = page.nextCursor;
    }
    const removed = [], unknown = [];
    await Promise.all((request.ids || []).filter(id => !active.has(id)).map(async id => {
      try {
        const { thread } = await requestCatalog('thread/read', { threadId: id, includeTurns: false });
        rows.push({ ...catalogRow(thread, /[\\/]archived_sessions[\\/]/.test(thread.path || '')), id });
      } catch (error) {
        const message = String(error);
        if (/thread.*not found|no rollout found|thread.*does not exist/i.test(message)) removed.push(id);
        // A zero-length rollout cannot supply metadata. Verify its archive state from its native path.
        else if (/(?:AppServerRequestError\(-32600\): |^Error: )thread not loaded:|failed to read session metadata .*: rollout at .* is empty$/i.test(message)) unknown.push(id);
        else throw error;
      }
    }));
    return { ready: true, complete: false, rows, removed, unknown, nextCursor };
  };
  const nativePreviewActivity = (tools, model, effort = '', tasks = null) => {
    const states = { completed: 'done', complete: 'done', in_progress: 'run', inProgress: 'run', running: 'run', failed: 'error', error: 'error', declined: 'error' };
    return { model: model || '', effort: effort || '', tasks, tools: [...new Map(tools.map(tool => [tool.id, tool])).values()].slice(-3).map(tool => ({
      id: tool.id, label: String(tool.label || '').replace(/\s+/g, ' ').trim().slice(0, 240), state: states[tool.status] || '',
    })).filter(tool => tool.label) };
  };
  const nativeSessionPreview = async (app, id, previous) => {
    const status = (scopes = [], manager = null, host = '') => {
      const run = agentRun(app, id, scopes, manager), waiting = nativeWaiting(app, id, manager);
      return { threadId: id, host, run, busy: run?.status === 'running', ...waiting, statusKnown: !!run || !!waiting };
    };
    const summary = value => {
      const text = String(value || '').replace(/\s+/g, ' ').trim();
      return { available: true, last: text.slice(-600), text };
    };
    if (app === 'cursor') {
      const service = cursorSessionServices()?.data;
      const peek = await service.composerDataHandleManager.peekComposerData(id);
      const data = peek?.source === 'memory' ? peek.handle.data : peek?.data;
      if (!data) return { available: false };
      const headers = (data.fullConversationHeadersOnly || []).slice(-12);
      const messages = await cursorMessages(id, data, headers);
      const selected = data.modelConfig?.selectedModels?.[0], model = cursorPickerProps(true)?.models.find(m => m.name === selected?.modelId || m.id === selected?.modelId);
      const todos = data.todos || [], tasks = todos.length ? { done: todos.filter(t => t.status === 'completed').length, total: todos.length, current: todos.find(t => t.status === 'in_progress')?.content || '' } : null;
      const tools = messages.slice(messages.findLastIndex(m => m?.type === 1) + 1).filter(m => m?.toolFormerData).map(m => {
        const tool = m.toolFormerData;
        return { id: tool.toolCallId || m.bubbleId, label: tool.toolCall?.tool?.value?.description || tool.params?.commandDescription || tool.name, status: tool.error ? 'error' : tool.status };
      });
      return { ...summary(messages.findLast(m => m?.text?.trim())?.text), status: status(), ...nativePreviewActivity(tools, model?.clientDisplayName || model?.inputboxShortModelName || selected?.modelId || data.modelConfig?.modelName, '', tasks) };
    }
    if (app === 'devin') {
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
    const scopes = codexHistoryScopes();
    const catalogRow = codexChatRows(true).find(row => row.id === id);
    const host = catalogRow?.host || 'local';
    const manager = codexConversationManager(id, scopes, host);
    const conversation = manager?.getConversation(id), history = conversation?.turnHistory?.history;
    const sourceOfTurn = turn => ({ metadata: turn, rawItems: turn.items || [], nativeComplete: true, ids: (turn.items || []).map(i => i.id), positions: new Map((turn.items || []).map((item, n) => [item.id, n])) });
    let sources = history ? history.islands.flatMap(island => island.entries).slice(-2).map(({ key }) => {
      const turn = history.entitiesByKey[key];
      return codexTurnSource({ historyEntityKey: key, turnId: turn.turnId, nativeTurn: turn }, scopes);
    }).filter(Boolean) : (conversation?.turns || []).slice(-2).map(sourceOfTurn);
    let items = sources.flatMap(source => source.rawItems).filter(Boolean);
    let historical = false;
    if (!items.some(item => ['agentMessage', 'userMessage'].includes(item.type))) {
      if (previous?.historical) return { ...previous, status: status(scopes, manager, host === 'local' ? '' : host) };
      if (host !== 'local') return { available: false };
      let thread;
      if (manager) {
        if (manager.hostId !== 'local') return { available: false };
        ({ thread } = await manager.requestClient.sendRequest('thread/read', { threadId: id, includeTurns: true }, { priority: 'background', source: 'thread_list' }));
      } else {
        // Modern desktop projections may expose only the connected RPC client.
        // Read the exact catalogued local thread, never acquire a writer or
        // switch the visible conversation just to populate a preview.
        const client = codexConnectedRpc(host, scopes);
        if (!client || !catalogRow?.workspace) return { available: false };
        ({ thread } = await codexRpcCall(client, 'readThread', id, { includeTurns: true }));
        if (thread?.id !== id || !thread.cwd || !samePath(localFilePath(thread.cwd), localFilePath(catalogRow.workspace)))
          throw new Error('Codex 摘要会话或项目归属不一致');
      }
      items = (thread.turns || []).flatMap(turn => turn.items || []);
      sources = (thread.turns || []).slice(-1).map(sourceOfTurn);
      historical = true;
    }
    const text = item => item.type === 'agentMessage' ? item.text : item.type === 'userMessage' ? codexUserText(item.content || []) : '';
    const source = sources.at(-1), turn = source && codexStoredTurn({ turnId: source.metadata.turnId || '' }, scopes, false, source);
    const rows = turn ? codexTurnItems(null, { conversationId: id, turn }) : [];
    const task = rows.findLast(row => row.k === 'tasks');
    const tasks = task ? { done: task.done, total: task.total, current: task.items?.find(t => t.status === 'in_progress')?.t || '' } : null;
    const tools = rows.filter(row => row.k === 'tool').slice(-3).map(row => {
      const item = source.rawItems.find(item => item && row.i.endsWith(':' + item.id));
      return { id: item?.id || row.i, label: row.t, status: item?.status };
    });
    return { ...summary(text(items.findLast(item => text(item)?.trim()) || {})), historical, status: status(scopes, manager, host === 'local' ? '' : host),
      ...nativePreviewActivity(tools, conversation?.latestModel, conversation?.latestThreadSettings?.effort, tasks) };
  };
  const nativeSessionCleanup = async (app, id, perform = false) => {
    const releaseDevinTurnCache = () => {
      const owned = window.__remoteAgentDevinTurns?.get(id);
      owned?.stop?.(); window.__remoteAgentDevinTurns?.delete(id);
    };
    const inspect = async () => {
      if (app === 'codex') return inspectCodexWindowArchive(id);
      const catalog = await nativeSessionCatalog(app, [id]);
      if (!catalog.ready || catalog.unknown?.includes(id) || catalog.missing?.includes(id) && !catalog.removed?.includes(id)) throw new Error('原生会话清理状态尚未确认');
      const row = catalog.rows.find(row => row.id === id);
      if (!row && !catalog.complete && !catalog.removed?.includes(id)) throw new Error('原生会话清理状态尚未确认');
      return { exists: !!row, title: row?.title || '', archived: !!row?.archived, running: !!row?.running,
        ...(app === 'cursor' ? { deletionBlocked: cursorSessionServices().data.allComposersData.allComposers.length <= 1 } : {}),
        context: row ? row.workspace ? { cwd: row.workspace, host: row.host || '' } : await nativeSessionContext(app, id) : null };
    };
    const before = await inspect();
    if (!perform) return before;
    if (!remoteContext || remoteContext.app !== app || remoteContext.threadId !== id) throw new Error('清理请求不属于这个原生 Binding');
    if (!before.exists || before.archived) {
      if (app === 'devin') releaseDevinTurnCache();
      return { confirmed: true, action: before.archived ? 'archive' : 'delete', already: true };
    }
    if (before.running) throw new Error('原生会话仍在运行，请先停止并核对');
    if (app === 'codex') {
      await archiveCodexWindow(id);
    } else if (app === 'cursor') {
      if (cursorSessionServices().data.allComposersData.allComposers.length <= 1) throw new Error('Cursor 当前只有一个原生会话，清空不能代替删除或归档');
      await nativeSessionAction(app, id, 'delete');
    } else {
      const native = await import('@exa/chat-client'), session = devinSessionRecord(id);
      const connector = native.tryGetAcpSingleton('connectorService').getConnectorById(session.providerId);
      if (!connector?.capabilities?.sessionCapabilities?.delete) throw new Error('Devin 未提供该会话的后台删除能力');
      await devinSend(session.providerId,
        { method: 'session/delete', params: { sessionId: id } });
    }
    const after = await inspect();
    if (after.exists && !after.archived) throw new Error('桌面端尚未确认删除或归档完成');
    if (app === 'devin') releaseDevinTurnCache();
    return { confirmed: true, action: after.archived ? 'archive' : 'delete', already: false };
  };
  const dispatchKey = value => String(value || '').trim().toLowerCase().replace(/[‐‑–—]/g, '-');
  const dispatchNativeTarget = (app, requested) => {
    if (app === 'cursor') {
      const picker = cursorPickerProps(true);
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
    if (app === 'cursor') {
      const services = cursorSessionServices(), manager = services?.data.composerDataHandleManager;
      const peek = await manager?.peekComposerData(id);
      const data = peek?.source === 'memory' ? peek.handle?.data : peek?.data;
      if (data?.composerId !== id || data.isArchived || data.modelConfig?.selectedModels?.length !== 1) return null;
      const [selected] = data.modelConfig.selectedModels;
      const model = cursorPickerProps(true)?.models.find(row => row.id === selected.modelId || row.name === selected.modelId)?.name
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
        && !!devinLegacySubmitControl(id) && nativeSessionInfo('devin', id, 'connection') === 'success'
        && devinLegacy().tryGetAcpSingleton('connectorService')?.getConnectorById(record.providerId)?.status === 'connected';
      return { model, effort: '', busy, waiting, statusKnown, completedOwner };
    };
    return devinSessionData(id) || !devinCliSession(id) ? read() : devinReadSession(id, read);
  };
  const desktopDispatchWindow = (app, id) => {
    const surface = app === 'cursor' ? document.title === 'Cursor Agents' ? 'agent' : 'editor' : devinSurface();
    if (!surface || activeThread() !== id || workspaceTrustState().required) return null;
    const state = agentState();
    if (!state || state.thread !== id) return null;
    const launch = app === 'devin' && id ? devinDesktopDispatchStatus(id) : null;
    const nativeInput = app === 'devin' && id && (devinLegacy() ? devinLegacySubmitControl(id) : devinNativeSubmission(id, true));
    const panel = app === 'devin' && findPanel(), log = app === 'devin' && devinLog();
    const unscoped = launch?.statusKnown && !launch.waiting && !launch.busy && nativeInput && !devinQnBand()
      && panel && log && state.waiting?.startsWith('g:') && buttonsIn(panel, true)
        .filter(({ el, label }) => !inItem(el) && !inQn(el) && WAIT.test(label))
        .every(({ el }) => !log.contains(el) && !el.closest('[role=dialog], [role=alertdialog], [data-band-item], [data-composer-body], .ui-prompt-input'));
    const placement = app === 'cursor' && surface === 'agent' ? cursorProjectPicker()?.selectedTarget?.id?.uri : null;
    const agentRoot = app === 'cursor' && surface === 'agent'
      ? id && !/^(?:empty-state-draft$|draft-)/.test(id) ? cursorWorkspace(id)
        : placement?.scheme === 'file' ? { root: uriFilePath(placement), host: '' } : null
      : null;
    return { surface, threadId: id, busy: !!state.busy || !!launch?.busy,
      waiting: !!launch?.waiting || !!state.waiting && !unscoped,
      draft: !!composerDraft() || !!attachmentRows().length || !!(nativeInput?.input && !nativeInput.props.isInputEmpty),
      agentRoot, ready: app === 'cursor' || (id ? !!nativeInput && !!launch?.statusKnown : surface === 'editor') };
  };
  const nativeSessionInfo = (app, id, catalog = false, previous = null) => {
    if (app === 'cursor' || app === 'devin') {
      const dispatch = app === 'cursor' ? cursorSessionInfo : devinSessionInfo;
      const result = dispatch(id, catalog, previous);
      if (result !== desktopActionUnhandled) return result;
    }
    if (app === 'codex') {
      const value = codexWindowSessionInfo(id, catalog, previous);
      if (value !== codexUnhandled) return value;
    }
    if (catalog === 'fusionState') {
      const scopes = app === 'codex' ? codexHistoryScopes() : [];
      const manager = app === 'codex' ? codexNativeManager() : null;
      const questions = app === 'cursor' ? cursorNativeQuestions() : app === 'devin' ? devinQuestions(id)
        : { codex: true, requests: codexRequestData() };
      const waiting = nativeWaiting(app, id, manager) || {};
      if (questions?.requests?.length) Object.assign(waiting, {
        waiting: JSON.stringify([id, ...questions.requests.map(request => request.id)]),
        waitingText: questions.requests.map(request => request.text).join('\n'),
      });
      const items = app === 'cursor' ? (waiting.waitingToolIds || []).filter(approvalId => approvalId !== questions?.id)
        .map(approvalId => {
          const { capability, terminal } = cursorPendingTool(id);
          const tool = terminal?.toolCallId === approvalId ? terminal.tool : capability.getBubbleDataByToolCallId(approvalId);
          const scope = JSON.stringify(tool?.params || {}), permissionKey = JSON.stringify({ name: tool?.name, params: tool?.params || {} });
          return { i: approvalId, approvalId, permission: tool?.name || '', scope: scope.slice(0, 2000),
            permissionKey: permissionKey.length <= 64000 ? permissionKey : null, b: ['Run', 'Skip'],
            actions: [approvalId + ':accept', approvalId + ':reject'] };
        }) : [];
      let requestBinding = null;
      if (app === 'cursor' && waiting.waitingToolIds?.length === 1) {
        const { data, capability, decisions, terminal } = cursorPendingTool(id);
        const requestId = waiting.waitingToolIds[0];
        const bubbleId = terminal?.toolCallId === requestId ? terminal.bubbleId : capability.getPendingDecisionBubbleIdForToolCall(requestId);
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
        ...(app === 'devin' ? { permissions: devinNativePermissionState(id) } : {}) };
    }
    if (catalog === 'history' && (app === 'cursor' || app === 'devin')) return (async () => {
      const context = await nativeSessionContext(app, id);
      return nativeConversationChat(true, 160, previous, context);
    })();
    if (catalog === 'cleanup' || catalog === 'name') return nativeSessionCleanup(app, id);
    if (catalog === 'dispatchTarget') return dispatchNativeTarget(app, previous);
    if (catalog === 'dispatchSettings') return desktopDispatchSettings(app, id);
    if (catalog === 'dispatchWindow') return desktopDispatchWindow(app, id);
    if (catalog === 'routingDefaults') {
      const threadId = activeThread() || '';
      if (app === 'cursor') {
        const picker = cursorPickerProps(true);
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
      if (app === 'devin' && devinSurface()) {
        const sessionModel = threadId && devinSessionModel(threadId)?.value;
        const picker = devinPickerProps(true), selected = picker?.selectedModels;
        const model = sessionModel || (selected?.length === 1 ? devinSelectedModel(picker)?.modelUid : undefined);
        return model ? { threadId, model, effort: '' } : null;
      }
      return null;
    }
    if (catalog === 'settings') {
      if (app === 'cursor') return cursorFusionSettings(id);
      const config = devinSessionRecord(id)?.configOptions.find(row => row.category === 'model');
      return { model: config?.currentValue || '', family: '', effort: '', usage: null,
        usageBasis: '原生 ACP 会话未提供可归因的任务账单；模型 ID 包含原生强度' };
    }
    if (catalog === 'creation') {
      const value = window.__remoteAgentNativeCreations?.get(previous);
      return value ? { status: value.status, context: value.context, nativeThreadId: value.nativeThreadId, error: value.error } : null;
    }
    if (catalog === 'actions') return nativeSessionInfo(app, id);
    if (catalog === 'tools') return fusionNativeTools.requests(app, id);
    if (catalog === 'sendError') return window.__remoteAgentNativeSubmissions?.get(previous) || null;
    if (catalog === 'bind') return (async () => {
      if (app === 'devin') return devinReadSession(id, () => nativeSessionContext(app, id));
      const context = await nativeSessionContext(app, id);
      if (app === 'cursor') {
        const handles = window.__remoteAgentNativeHandles ||= new Map();
        const key = JSON.stringify([id, previous]);
        if (!handles.has(key)) handles.set(key, await cursorSessionServices().data.getComposerHandleById(id));
      } else if (app === 'codex') await bindCodexWindow(id, context);
      return context;
    })();
    if ((app === 'cursor' || app === 'devin') && catalog === 'settingsMenu') return (async () => {
      const context = await nativeSessionContext(app, id);
      const menu = nativeSettingMenu(app, id, previous);
      const setting = context.provider === 'devin-cli' && previous === 'model' && devinAcpModelSetting(id, menu);
      return { context, menu, ...(setting && { snapshot: setting.snapshot }) };
    })();
    if (catalog === 'context') return nativeSessionContext(app, id);
    if (catalog === 'preview') return nativeSessionPreview(app, id, previous);
    if (catalog) return nativeSessionCatalog(app, id);
    if (app === 'cursor') {
      const services = cursorSessionServices();
      const session = services?.data.allComposersData.allComposers.find(c => c.composerId === id);
      return session ? { title: session.name || 'New Agent', archived: !!session.isArchived, running: cursorSessionRunning(id, undefined, activeThread() === id && isBusy()), actions: ['rename', 'delete'] } : null;
    }
    const session = devinSessionRecord(id);
    if (!session) return null;
    const actions = devinSessionMenu(id)?.actions || [];
    return { title: session.title || '', archived: session._meta?.['cognition.ai/isArchived'] === true, running: ['active', 'pending', 'canceling'].includes(session.status),
      actions: ['rename', 'archive', 'delete'].filter(name => actions.some(a => a.label.toLowerCase() === name && !a.disabled)) };
  };
  const nativeSessionAction = async (app, id, action, name) => {
    if (app === 'cursor' || app === 'devin') {
      const dispatch = app === 'cursor' ? cursorSessionAction : devinSessionAction;
      const result = dispatch(id, action, name);
      if (result !== desktopActionUnhandled) return result;
    }
    if (app === 'codex') {
      const result = codexWindowSessionAction(id, action, name);
      if (result !== codexUnhandled) return result;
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
    if (action === 'bindTools') return fusionNativeTools.bind(app, id, name);
    if (action === 'cleanup') return nativeSessionCleanup(app, id, true);
    if (action === 'unbindTools') return fusionNativeTools.unbind(app, id, name);
    if (action === 'toolReply') return fusionNativeTools.reply(app, id, name);
    if (action === 'createDispatch') {
      const windowState = desktopDispatchWindow(app, id);
      if (!windowState?.ready || windowState.waiting || windowState.draft)
        return { dispatchRejected: 'native_window_busy_waiting_or_draft' };
      let workspacePlacement;
      if (app === 'cursor') {
        if (windowState.surface === 'agent') {
          const props = [...doc.querySelectorAll('[data-glass-agent-id]')]
            .filter(el => id && el.getAttribute('data-glass-agent-id') === id)
            .flatMap(el => codexFiberProps(el, 24)).find(p => p.agentWorkspace);
          workspacePlacement = props?.agentWorkspace?.workspaceIdentifier
            || cursorProjectPicker()?.selectedTarget?.id;
          const uri = workspacePlacement?.uri;
          if (uri?.scheme !== 'file' || !samePath(uriFilePath(uri), name.root))
            return { dispatchRejected: 'native_window_project_ambiguous' };
        } else workspacePlacement = cursorProjectPlacement(name.root, false);
        if (!workspacePlacement)
          return { dispatchRejected: 'native_window_project_ambiguous' };
      }
      if (app === 'devin' && id && !samePath(devinSessionRecord(id)?.cwd, name.root))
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
      let steerQueue;
      if (app === 'cursor' && name.requireActive) {
        if (name.steerGenerationId && activeThread() !== id) return { dispatchRejected: 'native_window_context_changed' };
        if (activeThread() !== id) throw new Error('会话已切换，消息未发送');
        const loaded = cursorSessionServices().data.getComposerDataIfLoaded(id);
        if (name.steerGenerationId && (loaded?.composerId !== id || loaded.status !== 'generating'
            || loaded.chatGenerationUUID !== name.steerGenerationId))
          return { dispatchRejected: 'native_turn_changed' };
        if (name.steerGenerationId) {
          steerQueue = cursorQueue(loaded);
          if (name.when !== 'queue' || loaded.editingQueueItemId || typeof steerQueue?.getQueueItems !== 'function'
              || typeof steerQueue.toComposerQueueItem !== 'function'
              || typeof steerQueue.isSteeringAvailable !== 'function')
            return { dispatchRejected: 'native_steer_queue_unavailable' };
        }
        if (name.when === 'idle' && (cursorSessionRunning(id, loaded) || cursorPendingTool(id).decisions.length))
          return { dispatchRejected:'session_busy_or_waiting' };
        if (name.settings) {
          const models = loaded?.composerId === id && loaded.modelConfig?.selectedModels;
          const selected = models?.length === 1 ? models[0] : null;
          const effort = selected?.parameters?.find(row => row.id === 'reasoning_effort')?.value || '';
          const model = selected?.modelId === name.settings.model ? selected?.modelId : cursorTaskPicker(id)?.model.name;
          if (!selected || name.settings.model && model !== name.settings.model
              || name.settings.effort != null && effort !== name.settings.effort)
            return { dispatchRejected: 'native_settings_receipt_unconfirmed' };
        }
      }
      const submissions = window.__remoteAgentNativeSubmissions ||= new Map();
      if (submissions.has(name.requestId)) return true;
      const record = { threadId: id, status: 'submitting', at: Date.now() };
      submissions.set(name.requestId, record);
      const queueBefore = steerQueue && new Set(steerQueue.getQueueItems().map(item => item.id));
      let submitted;
      if (app === 'codex') {
        submitted = submitCodexWindowFollowUp(id, name);
      } else if (app === 'cursor') {
        if (remoteContext && !name.requireActive) Object.assign(record, { settings: cursorFusionSettings(id) });
        submitted = cursorSessionServices().composer.composerChatService.submitChatMaybeAbortCurrent(id, name.text,
          { ...(remoteContext ? { skipClearInput: true, skipFocusAfterSubmission: true, _internalPreserveDraft: true } : {}), ignoreQueuing: name.when === 'now' });
      } else {
        const session = devinSessionRecord(id);
        fusionDevinState(id);
        submitted = devinSend(session.providerId,
          { method: 'session/prompt', params: { sessionId: id, prompt: [{ type: 'text', text: name.text }],
            _meta: { 'cognition.ai/clientMessageId': name.requestId } } }, name.requestId);
      }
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
    }
    if (action === 'stop') {
      if (!remoteContext && activeThread() !== id) throw new Error('原生会话已切换，未请求停止');
      if (app === 'codex') return cancelCodexWindow(id, name);
      const legacy = app === 'devin' && devinLegacy();
      if (app === 'devin' && (!name || name.cancelKey || name.phoneTurnId != null)) {
        if ((!remoteContext && name?.cancelKey) || (remoteContext && (name?.phoneTurnId != null || remoteContext.app !== app || remoteContext.threadId !== id)))
          throw new Error('请求不属于这个任务 Binding');
        const context = name?.cancelKey && await nativeSessionContext(app, id);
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
        const ack = await handle.connection.send({ method: 'session/cancel', params: { sessionId: devinNativeId(id) } });
        return ack === true || !!ack && !ack.error && (ack.accepted === true || ack.ok === true || ack.cancelled === true);
      }
      if (app === 'devin' && /^acp\d+$/.test(name?.messageId || '')) throw new Error('Devin ACP 取消缺少任务轮次证明');
      if (name?.turnId) {
        const turn = await codexFusionTurn(name.messageId, '', [], name.generationId || '');
        if (turn.ended || !turn.current || turn.turnId !== name.turnId
            || name.generationId && turn.generationId !== name.generationId
            || name.expectedPrompt !== undefined && turn.user !== name.expectedPrompt) throw new Error('原生已不在该任务轮次');
        if (app === 'cursor') {
          const live = cursorSessionServices().data.getComposerDataIfLoaded(id);
          if (turn.threadId !== id || turn.id !== name.messageId || !turn.generationId || live?.chatGenerationUUID !== turn.generationId
              || live.fullConversationHeadersOnly?.findLast(header => header.type === 1)?.bubbleId !== name.messageId)
            throw new Error('Cursor 原生已不在该任务轮次');
        }
      }
      if (app === 'cursor') {
        const api = cursorSessionServices(), live = api.data.getComposerDataIfLoaded(id);
        const signal = live?.conversationActionManager?.signal;
        if (live?.composerId !== id || signal?.aborted
            || (live.status !== 'generating' && !live.conversationActionManager)
            || name?.generationId && name.generationId !== live.chatGenerationUUID) return false;
        await api.composer.cancelChat(id);
        const stopped = api.data.getComposerDataIfLoaded(id);
        return signal?.aborted === true || (stopped?.composerId === id
          && stopped.status === 'aborted' && stopped.abortReason === 'user' && !stopped.chatGenerationUUID);
      } else {
        const session = devinSessionRecord(id);
        if (!session) throw new Error('Devin 原生会话不可用');
        const ack = await devinSend(session.providerId,
          { method: 'session/cancel', params: { sessionId: id } });
        return ack === true || !!ack && !ack.error && (ack.accepted === true || ack.ok === true || ack.cancelled === true);
      }
    }
    if (action === 'effort') return pickEffort(name);
    if (app === 'cursor') {
      const services = cursorSessionServices();
      if (action === 'open') { await services.composer.openComposer(id); return true; }
      if (action === 'model') {
        const props = cursorPickerProps(true), model = props.models.find(model => [model.clientDisplayName, model.inputboxShortModelName, model.name].includes(name));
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
  const nativeSessionRenameInput = id => {
    const input = devinSessionMenu(id)?.row.querySelector('input');
    if (!input) return false;
    input.focus(); input.select(); return true;
  };
  const nativeSessionConfirm = action => {
    const dialog = [...doc.querySelectorAll('[role="dialog"], [role="alertdialog"]')].find(e => vis(e) && /(?:delete|archive).*session/i.test(e.innerText || ''));
    const button = dialog && [...dialog.querySelectorAll('button')].find(b => vis(b) && (b.innerText || '').trim().toLowerCase() === action);
    return button ? center(button) : null;
  };
  const nativeConfirmedTitle = (app, id) => {
    if (activeThread() !== id) return '';
    if (app === 'cursor') {
      const name = cursorSessionServices()?.data.allComposersData.allComposers.find(c => c.composerId === id)?.name;
      const tab = [...doc.querySelectorAll('.tab[data-resource-name]')].find(t => t.dataset.resourceName === id);
      const row = [...doc.querySelectorAll('[data-sidebar-item-key]')].find(t => t.getAttribute('data-sidebar-item-key') === 'row:' + id);
      const label = tab?.querySelector('.label-name')?.textContent || row?.querySelector('.ui-sidebar-menu-button-label')?.textContent;
      return name && label?.trim() === name ? name : '';
    }
    if (app === 'devin') {
      const name = devinSessionRecord(id)?.title;
      const tab = devinTabEls().find(t => codexFiberProps(t, 24).some(p => p.sessionId === id));
      const label = devinSessionMenu(id)?.row.querySelector('button[aria-label]')?.getAttribute('aria-label') || (tab?.querySelector('span') || tab)?.innerText;
      return name && label?.trim() === name ? name : '';
    }
    const query = codexQueryClient()?.getQueryState(['recent-conversations-meta', 'updated_at', '[]', 'live']);
    const row = query?.data?.find(t => t.conversationId === id);
    return row ? { title: row.title, at: query.dataUpdatedAt } : '';
  };
