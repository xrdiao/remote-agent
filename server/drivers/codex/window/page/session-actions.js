
  const codexConnectedRpc = (host, scopes = codexHistoryScopes()) => {
    for (const scope of scopes) for (const bindings of scope.familyBindings.values()) {
      const connection = codexHistoryBinding(scope, bindings.get(host))?.get();
      if (connection?.status === 'ready' && connection.client?.hostId === host) return connection.client.rpc;
    }
    return null;
  };
  const codexRpcCall = (client, method, ...args) => doc.defaultView.Reflect.apply(client[method], client, nativeValue(args));
  const replyCodexWindow = (client, method, id, requestId, response) =>
    codexRpcCall(client, method, id, requestId, response);
  const updateCodexWindowSettings = (owner, id, settings, { expected, permission = false } = {}) => permission
    ? codexRpcCall(owner.requestClient, 'sendRequest', 'thread/settings/update', { threadId: id, ...settings })
    : codexRpcCall(owner.client, 'updateThreadSettingsForNextTurn', id, settings, ...(expected ? [expected] : []));

  const codexWindowSessionContext = async id => {
    const host = remoteContext?.app === 'codex' ? remoteContext.host || 'local' : codexChatRows(true).find(row => row.id === id)?.host || 'local';
    const scopes = codexHistoryScopes(), manager = codexConversationManager(id, scopes, host);
    const client = manager || codexConnectedRpc(host, scopes);
    if (!client) throw new Error('Codex 原生会话连接尚未就绪');
    const conversation = manager?.getConversation(id);
    const thread = conversation || (await codexRpcCall(client, 'readThread', id, { includeTurns: false })).thread;
    const workspace = manager?.getThreadWorkspaceState(id);
    const permissions = conversation?.currentPermissions || (!manager && codexThreadProjection(id, host, scopes)?.currentPermissions);
    const roots = workspace?.project?.projectSources || workspace?.applied?.projectSources || permissions?.runtimeWorkspaceRoots || [thread.cwd];
    return { app: 'codex', threadId: id, host: host === 'local' ? '' : host, cwd: host === 'local' ? localFilePath(thread.cwd) : thread.cwd,
      roots: roots.filter(Boolean).map(root => ({ root: host === 'local' ? localFilePath(root) : root, host: host === 'local' ? '' : host })) };
  };

  const codexUnhandled = Symbol('codexUnhandled');

  const codexWindowSessionInfo = (id, catalog, previous) => {
    const app = 'codex';
    if (catalog === 'dispatchClientId') return codexDispatchClientId(id, previous);
    if (catalog === 'firstSubmission') {
      const created = window.__remoteAgentCodexFirstSubmissions?.get(id);
      return created && codexVisibleThread() === created ? created : null;
    }
    if (catalog === 'permissionConfirmation') {
      return codexVisibleThread() === id && [...doc.querySelectorAll('[role=dialog]')].some(el =>
        vis(el) && codexFiberProps(el, 60).some(p => (p.conversationId || '') === id
          && typeof p.onConfirm === 'function' && typeof p.onClose === 'function')
        && !!el.querySelector('button[type=submit]'));
    }
    if (catalog === 'requestReceipt') return (async () => {
      if (!remoteContext || remoteContext.app !== app || remoteContext.threadId !== id) throw new Error('请求不属于这个任务 Binding');
      const scopes = codexHistoryScopes(), host = codexRequestHost();
      const client = codexNativeManager() || codexConnectedRpc(host, scopes);
      if (!client) return null;
      const conversation = await codexRpcCall(client, 'getConversation', id);
      const state = codexHistoryState(conversation, false, scopes, id);
      const entry = state.entries.find(entry => entry.turnId === previous?.turnId);
      const source = entry && codexTurnSource(entry, scopes);
      if (previous?.itemId) {
        if (codexNativeRequests().some(request => request.id === previous.requestId
            && request.params?.threadId === id && request.params?.turnId === previous.turnId)) return null;
        const commands = (source?.rawItems || []).filter(item => item?.type === 'commandExecution' && item.id === previous.itemId);
        if (commands.length !== 1) return null;
        const item = commands[0];
        return { type: item.type, id: item.id, status: item.status, exitCode: item.exitCode, turnId: entry.turnId };
      }
      const receipts = (source?.rawItems || []).filter(item => item?.type === 'userInputResponse'
        && item.requestId === previous?.requestId && item.turnId === previous?.turnId
        && item.id === 'user-input-response-' + previous.requestId && item.completed === true);
      if (receipts.length !== 1 || JSON.stringify(receipts[0]).length > 64000) return null;
      return receipts[0];
    })();
    if (catalog === 'pendingRequests') {
      if (!remoteContext || remoteContext.app !== app || remoteContext.threadId !== id) throw new Error('请求不属于这个任务 Binding');
      const client = codexNativeManager() || codexConnectedRpc(codexRequestHost());
      const requests = codexNativeRequests().map(request => ({ id: request.id, method: request.method, params: request.params }));
      if (requests.length > 20 || JSON.stringify(requests).length > 64000) throw new Error('Codex 原生请求过大，无法完整核验');
      return { thread: id, requests, methods: ['replyWithUserInputResponse', 'replyWithCommandExecutionApprovalDecision']
        .filter(method => typeof client?.[method] === 'function') };
    }
    if (['creationReady', 'cancelReady'].includes(catalog)) {
      const host = remoteContext?.host || 'local', scopes = codexHistoryScopes();
      const manager = codexConversationManager(id, scopes, host), client = manager || codexConnectedRpc(host, scopes);
      return catalog === 'creationReady'
        ? typeof client?.startConversation === 'function' && typeof client?.prepareThreadStart === 'function'
        : manager ? typeof manager.interruptConversation === 'function' : typeof client?.interruptConversationWithOutcome === 'function';
    }
    if (catalog === 'goal') return (async () => {
      const host = remoteContext?.app === 'codex' ? remoteContext.host || 'local' : codexChatRows(true).find(row => row.id === id)?.host || 'local';
      const scopes = codexHistoryScopes(), manager = codexConversationManager(id, scopes, host);
      const client = manager || codexConnectedRpc(host, scopes);
      if (!client) throw new Error('Codex 原生会话尚未就绪');
      if (previous.method === 'thread/goal/set' && previous.params.status === 'active') {
        const mode = (await codexRpcCall(client, 'getConversation', id))?.latestCollaborationMode;
        const settings = mode?.mode === 'plan' ? { collaborationMode: { ...mode, mode: 'default' } } : undefined;
        const goal = previous.params.objective
          ? await codexRpcCall(client, 'setThreadGoal', id, { objective: previous.params.objective, ...(settings ? { threadSettings: settings } : {}) })
          : await codexRpcCall(client, 'setThreadGoalStatus', id, { status: 'active', ...(settings ? { threadSettings: settings } : {}) });
        return { goal };
      }
      return manager ? manager.requestClient.sendRequest(previous.method, nativeValue(previous.params))
        : codexRpcCall(client, 'sendRequest', previous.method, previous.params);
    })();
    if (catalog === 'toolDetails') {
      const scopes = codexHistoryScopes(), manager = codexConversationManager(id, scopes);
      const state = codexHistoryState(manager?.getConversation(id) || null, false, scopes, id), tools = new Set(previous);
      return state.entries.flatMap(entry => {
        const turn = codexStoredTurn(entry, scopes);
        return codexTurnItems(null, { ...entry, turn }, 0, tools, id).filter(item => tools.has(item.i));
      });
    }
    if (catalog === 'refreshCatalog') return (async () => {
      const manager = codexConversationManager(null, codexHistoryScopes(), 'local');
      const queries = codexQueryClient();
      if (!queries) throw new Error('Codex 原生会话目录尚未就绪');
      if (manager) await manager.refreshRecentConversations({ afterCurrent: true });
      await queries.refetchQueries({ queryKey: ['recent-conversations-meta'], type: 'all' }, { throwOnError: true, cancelRefetch: false });
      if (id && manager) await manager.threadStore.hydrateThreads([id], {
        addToRecentConversations: true, notifyAnyCallbacks: true, shouldThrowOnReadError: true,
      });
      return true;
    })();
    // Ranking evidence only: no assertion about loaded threads or write authority.
    if (catalog === 'connectionHint') {
      const scopes = codexHistoryScopes(), manager = codexConversationManager(id, scopes, 'local');
      const client = manager || codexConnectedRpc('local', scopes);
      return client ? { role: manager?.getStreamRole(id)?.role || '', visible: codexVisibleThread() === id } : null;
    }
    if (catalog === 'connection') return (async () => {
      const scopes = codexHistoryScopes(), manager = codexConversationManager(id, scopes, 'local');
      const client = manager || codexConnectedRpc('local', scopes);
      if (!client) return null;
      const role = manager?.getStreamRole(id)?.role;
      const loaded = await codexRpcCall(client, 'sendRequest', 'thread/loaded/list', {});
      const local = loaded.data.includes(id);
      if (!local && role !== 'owner' && role !== 'follower') return null;
      const conversation = manager?.getConversation(id) || (await codexRpcCall(client, 'readThread', id, { includeTurns: false })).thread;
      return { cwd: localFilePath(conversation.cwd), role, loaded: local, visible: codexVisibleThread() === id };
    })();
    if (catalog === 'owner') {
      const manager = codexConversationManager(id, codexHistoryScopes(), 'local');
      return manager?.getStreamRole(id)?.role === 'owner' ? { cwd: localFilePath(manager.getConversation(id).cwd) } : null;
    }
    if (catalog === 'settings') return (async () => {
      const { conversation: value } = await codexModelOwner(id);
      const settings = value.latestThreadSettings || {};
      return { model: settings.model || value.latestModel, effort: settings.effort ?? value.latestReasoningEffort ?? '', family: settings.model || value.latestModel,
        usage: value.latestTokenUsageInfo || null, usageBasis: '原生会话用量资料；不等于单任务账单' };
    })();
    if (catalog === 'permissionSettings') return (async () => {
      const owner = await codexModelOwner(id);
      return codexPermissionLabel(codexConversationPermissions(owner.conversation));
    })();
    if (['modelSettings', 'modelPage', 'speedRequirements'].includes(catalog)) return (async () => {
      const owner = await codexModelOwner(id), client = owner.client;
      if (catalog === 'modelPage') return codexRpcCall(owner.requestClient, 'sendRequest', 'model/list', previous);
      if (catalog === 'speedRequirements') return codexRpcCall(owner.requestClient, 'sendRequest', 'configRequirements/read', {});
      const conversation = owner.conversation;
      const settings = conversation.latestThreadSettings || {};
      const model = settings.model || conversation.latestModel;
      const picker = codexVisibleThread() === id ? codexSpeedPicker() : null;
      const pickerModel = picker?.model || (picker && codexPickerProps()?.model);
      const speed = picker && !picker.serviceTierOptionsLoading && (!pickerModel || pickerModel === model)
        ? { selected: picker.selectedServiceTier, options: picker.serviceTierOptions.filter(option => !option.disabled).map(option => ({
          id: option.value,
          label: (typeof option.label === 'string' ? option.label : option.label?.defaultMessage)
            || option.tier?.name || option.value || 'Standard',
          description: (typeof option.description === 'string' ? option.description : option.description?.defaultMessage) || '',
          icon: option.iconKind,
        })) } : null;
      return { model, effort: settings.effort ?? conversation.latestReasoningEffort,
        serviceTier: settings.serviceTier ?? null, modelProvider: settings.modelProvider || conversation.modelProvider,
        speed,
        ...(previous === true ? { account: await codexRpcCall(owner.requestClient, 'sendRequest', 'account/read', { refreshToken: false }) } : {}) };
    })();
    if (catalog === 'toolReceipt') return fusionNativeTools.receipt(app, id, previous);
    if (catalog === 'fusionCall') return fusionNativeTools.identify(app, id, previous);
    if (catalog === 'draft') return previous && typeof previous === 'object'
      ? codexConversationDraft(id, previous.text, previous.expected, previous.format) : codexConversationDraft(id, previous === null ? undefined : previous);
    if (catalog === 'clearDraft') return codexConversationDraft(id, '', previous);
    if (catalog === 'composer') return (async () => {
      const value = await codexComposerScope(id, false);
      if (!value) return null;
      const { scope, composer } = value;
      const draftEditedAt = doc.defaultView.__remoteAgentDraftEdits?.get(id) || 0;
      if (previous === 'draft') return codexConversationDraft(id, undefined, undefined, 'snapshot');
      const state = scope.get(composer.state);
      const ide = state.isAutoContextOn && codexQueryClient()?.getQueryData(['ide-context', null]);
      const activePath = ide?.activeFile?.path || '';
      const host = remoteContext?.host || '';
      let roots = remoteContext?.threadId === id && remoteContext.cwd ? [remoteContext.cwd] : [];
      if (activePath && codexConversationManager(id, codexHistoryScopes(), host || 'local')) {
        roots = (await nativeSessionContext(app, id)).roots.map(row => row.root);
      }
      return { ...state, draftEditedAt, ideContext: activePath && roots.some(root =>
        pathKey(activePath, !host).startsWith(pathKey(root, !host).replace(/\/$/, '') + '/')) ? ide : null };
    })();
    return codexUnhandled;
  };

  const nativeCodexCreation = async (id, spec, prepare) => {
    const scopes = codexHistoryScopes();
    const host = remoteContext?.app === 'codex' ? remoteContext.host || 'local' : codexChatRows(true).find(row => row.id === id)?.host || 'local';
    const manager = codexConversationManager(id, scopes, host), client = manager || codexConnectedRpc(host, scopes);
    if (typeof client?.startConversation !== 'function' || typeof client?.prepareThreadStart !== 'function')
      throw new Error('当前 Codex 面板未提供原生会话创建接口');
    const parent = id ? await codexRpcCall(client, 'getConversation', id) : null;
    const { scope } = await codexComposerScope(codexVisibleThread() || '');
    const createInputs = await codexNativeModule('creation');
    const reader = createInputs(scope, host);
    const root = host === 'local' ? localFilePath(spec.root || parent?.cwd) : spec.root || parent?.cwd;
    if (!root) throw new Error('新建原生会话前需要明确项目目录');
    const options = { input: [], cwd: root, workspaceRoots: [root], initialTitle: spec.title,
      ...(samePath(root, parent?.cwd, host === 'local') ? { permissionsConfig: parent.currentPermissions } : { useAppServerPermissionDefault: true }),
      collaborationMode: spec.model ? { mode: 'default', settings: { model: spec.model, reasoning_effort: spec.effort || null, developer_instructions: null } } : parent?.latestCollaborationMode,
      additionalDeveloperInstructions: spec.instructions,
      ...(spec.mcp ? { config: { ['mcp_servers.' + spec.mcp.name]: { url: spec.mcp.url } } } : {}) };
    if (spec.mcp && (host !== 'local' || spec.role !== 'main' || spec.mcp.name !== 'ra-fusion'))
      throw new Error('Codex 会话级 Fusion MCP 仅用于 RA 创建的本机主控会话');
    const read = async (params, history) => {
      const inputs = await reader.readCreationInputs(params, history);
      if (spec.instructions) inputs.hasDeveloperInstructions = true;
      if (spec.tools?.length && !spec.mcp) {
        const original = inputs.readDynamicTools;
        inputs.hasDeveloperInstructions = true;
        inputs.readDynamicTools = async value => [...await original(value), ...nativeValue(spec.tools)];
      }
      return inputs;
    };
    if (prepare || spec.mcp) {
      const request = await client.prepareThreadStart(nativeValue(options), (params, history) => read(params, history));
      if (spec.mcp && (request.config?.['mcp_servers.' + spec.mcp.name]?.url !== spec.mcp.url
          || request.dynamicTools?.some(tool => tool.name === 'ra_fusion')))
        throw new Error('Codex 原生创建参数未保留会话级 Fusion MCP 配置');
      if (prepare) return { ...(spec.mcp ? { mcp: { name: spec.mcp.name, configured: true, transport: 'http' } } : {}),
        model: request.model, approvalPolicy: request.approvalPolicy, approvalsReviewer: request.approvalsReviewer,
        tools: request.dynamicTools?.map(tool => ({ name: tool.name, type: tool.type, namespace: tool.namespace || '',
          fields: Object.keys(tool), tools: tool.tools?.map(value => ({ name: value.name, type: value.type, fields: Object.keys(value) })) })),
        handlerWritable: manager ? Object.getOwnPropertyDescriptor(manager.threadExecution, 'executeDynamicToolCall')?.writable : false };
    }
    // Keep native input callbacks intact: JSON cloning would silently drop them.
    const record = window.__remoteAgentNativeCreations?.get(spec.requestId);
    const created = await client.startConversation(nativeValue(options), { readThreadCreationInputs: read,
      afterConversationCreated: conversationId => { if (record) record.nativeThreadId = conversationId; } });
    if (created.status !== 'created') throw new Error('原生新会话结果待核对，不能重新创建');
    if (typeof created.conversationId !== 'string' || !created.conversationId || created.conversationId === id
        || record?.nativeThreadId && record.nativeThreadId !== created.conversationId)
      throw new Error('Codex 原生创建身份不一致，不能重新创建');
    if (record) record.nativeThreadId = created.conversationId;
    const context = await nativeSessionContext('codex', created.conversationId);
    if ((context.host || 'local') !== host || !samePath(context.cwd, root, host === 'local')
        || context.roots.length !== 1 || (context.roots[0].host || 'local') !== host
        || !samePath(context.roots[0].root, root, host === 'local'))
      throw new Error('Codex 新会话项目不一致，不能重新创建');
    // An acknowledged empty native thread has no rollout to resume yet. Reuse
    // only this exact created profile in the same native document/client.
    if (spec.mcp) (doc.defaultView.__remoteAgentFusionCodexMcp ||= new Map()).set(
      JSON.stringify([context.host || '', context.threadId]), {
        client, document: doc, profile: JSON.stringify({ instructions: spec.instructions, mcp: spec.mcp }),
        project: JSON.stringify({ host: context.host || '', cwd: context.cwd, roots: context.roots }),
      });
    return context;
  };

  const codexWindowSessionAction = (id, action, name) => {
    const app = 'codex';
    if ((action === 'question' || action === 'permission') && name?.requestKey) return (async () => {
      if (!remoteContext || remoteContext.app !== app || remoteContext.threadId !== id) throw new Error('请求不属于这个任务 Binding');
      if (!['once', 'reject'].includes(name.decision)) throw new Error('仅支持单次原生请求决定');
      const context = await nativeSessionContext(app, id);
      const turn = await codexFusionTurn(name.receipt);
      if (context.host || context.roots.length !== 1 || !samePath(context.cwd, name.project)
          || context.roots.some(root => root.host || !samePath(root.root, name.project))
          || !turn?.current || turn.threadId !== id || turn.id !== name.messageId || turn.turnId !== name.turnId
          || turn.lastUserId !== turn.id || typeof name.nativeInputKey !== 'string'
          || !name.nativeInputKey || codexInputKey(turn.nativeInput) !== name.nativeInputKey
          || !Array.isArray(turn.nativeIds) || !turn.nativeIds.length
          || ![turn.id, id + ':user-message:' + turn.id, ...turn.nativeIds].includes(name.receipt))
        throw new Error('Codex 原生请求不属于该任务的当前轮次');
      const requests = codexNativeRequests().filter(request => request.params?.threadId === id && request.params?.turnId === name.turnId);
      const request = requests[0];
      if (requests.length !== 1 || request.id !== name.requestId || request.method !== name.method
          || JSON.stringify({ id: request.id, method: request.method, params: request.params }) !== name.requestKey)
        throw new Error('这个 Codex 原生请求已更新');
      const client = codexNativeManager() || codexConnectedRpc(codexRequestHost()), params = request.params;
      let method, response;
      if (action === 'question' && request.method === 'item/tool/requestUserInput') {
        method = 'replyWithUserInputResponse';
        if (!Array.isArray(params.questions) || !params.questions.length || params.questions.length > 20
            || new Set(params.questions.map(question => question.id)).size !== params.questions.length)
          throw new Error('原生问题格式无效');
        if (name.decision === 'once' && (!Array.isArray(name.answers) || name.answers.length !== params.questions.length))
          throw new Error('回答数量与原生问题不匹配');
        response = { answers: Object.fromEntries(params.questions.map((question, index) => {
          const values = name.decision === 'reject' ? [] : name.answers[index], options = question.options || [];
          if (name.decision === 'once' && (!Array.isArray(values) || values.length !== 1
              || typeof values[0] !== 'string' || !values[0].trim() || values[0].length > 4000 || values[0].includes('\0')
              || options.filter(option => option.label === values[0]).length > 1
              || options.length && question.isOther !== true && !options.some(option => option.label === values[0])))
            throw new Error('原生问题不接受这个回答');
          return [question.id, { answers: values }];
        })) };
      } else if (action === 'permission' && request.method === 'item/commandExecution/requestApproval') {
        method = 'replyWithCommandExecutionApprovalDecision';
        const decisions = params.availableDecisions ?? ['accept', 'acceptForSession', 'decline', 'cancel'];
        if (!Array.isArray(decisions)) throw new Error('原生命令决定列表无效');
        response = name.decision === 'once' ? 'accept' : decisions.includes('decline') ? 'decline' : 'cancel';
        if (turn.ended || !decisions.includes(response)
            || !params.itemId || params.additionalPermissions != null || params.networkApprovalContext != null)
          throw new Error('这条原生命令请求不支持此单次决定');
      } else throw new Error('这个原生请求没有已验证的回复接口');
      if (typeof client?.[method] !== 'function') throw new Error('Codex 原生请求接口尚未就绪');
      const ack = await replyCodexWindow(client, method, id, request.id, response);
      if (ack === false || ack?.error || ack?.ok === false || ack?.accepted === false) return false;
      // Command RPC completion only records an attempt. It carries no native decision receipt.
      if (action === 'permission') return 'UNCONFIRMED';
      // The RPC can return void for a missing request after a concurrent UI reply.
      // Require the native completed receipt and exact answers, never absence alone.
      for (let i = 0; i < 9; i++) {
        const now = await codexFusionTurn(name.receipt);
        if (!now?.current || now.threadId !== id || now.id !== name.messageId || now.turnId !== name.turnId
            || now.lastUserId !== name.messageId || codexInputKey(now.nativeInput) !== name.nativeInputKey) return false;
        if (!codexNativeRequests().some(item => item.id === request.id && item.params?.threadId === id
            && item.params?.turnId === name.turnId)) {
          const receipt = await nativeSessionInfo('codex', id, 'requestReceipt', { turnId: name.turnId, requestId: request.id });
          const expectedQuestions = params.questions.map(question => ({ id: question.id, header: question.header,
            options: (question.options || []).map(option => ({ description: option.description, label: option.label })), question: question.question }));
          if (!receipt || receipt.type !== 'userInputResponse' || receipt.requestId !== request.id
              || receipt.turnId !== name.turnId || receipt.completed !== true
              || JSON.stringify(receipt.questions) !== JSON.stringify(expectedQuestions)
              || !receipt.answers || Object.keys(receipt.answers).length !== params.questions.length
              || params.questions.some(question => JSON.stringify(receipt.answers[question.id]) !== JSON.stringify(response.answers[question.id].answers)))
            return false;
          return true;
        }
        if (i < 8) await new Promise(resolve => setTimeout(resolve, 35));
      }
      return false;
    })();
    if (action === 'modelSettings') return (async () => {
      const owner = await codexModelOwner(id);
      owner.check();
      const accepted = await updateCodexWindowSettings(owner, id, name);
      if (accepted === false) throw new Error('Codex 原生设置未接受');
      await owner.read();
      return nativeSessionInfo(app, id, 'modelSettings');
    })();
    if (action === 'permissionSettings') return (async () => {
      const owner = await codexModelOwner(id);
      const before = codexConversationPermissions(owner.conversation);
      const label = typeof name === 'string' ? name : name?.label;
      if (!['Ask for approval', 'Approve for me', 'Full access'].includes(label)) throw new Error('无效的 Codex 权限模式');
      // A remote client must explicitly confirm the powerful permission mode.
      // Native desktop selection continues to use the extension's own dialog.
      if (label === 'Full access' && name?.confirmedByUser !== true)
        return codexPermissionLabel(before) === label ? label : { confirmation: true };
      if (typeof owner.requestClient.sendRequest !== 'function') return null;
      if (!before) throw new Error('Codex 原生权限设置尚未就绪');
      const sandboxPolicy = label === 'Full access' ? { type: 'dangerFullAccess' }
        : before.sandboxPolicy?.type === 'workspaceWrite' ? before.sandboxPolicy : {
          type: 'workspaceWrite', writableRoots: owner.context.roots.map(row => row.root), networkAccess: false,
          excludeTmpdirEnvVar: false, excludeSlashTmp: false,
        };
      const approvalPolicy = label === 'Full access' ? 'never' : 'on-request';
      const approvalsReviewer = label === 'Approve for me' ? (IS_WIN ? 'guardian_subagent' : 'auto_review') : 'user';
      owner.check();
      try {
        await updateCodexWindowSettings(owner, id, { approvalPolicy, approvalsReviewer, sandboxPolicy }, { permission: true });
      } catch (error) {
        if (error.code === -32601) return null;
        throw error;
      }
      const deadline = performance.now() + taskTiming.codex_window_setting;
      do {
        const conversation = await owner.read(), settings = conversation.latestThreadSettings;
        if (settings?.approvalPolicy === approvalPolicy && settings.approvalsReviewer === approvalsReviewer
            && settings.sandboxPolicy?.type === sandboxPolicy.type) {
          const scopes = codexHistoryScopes();
          const manager = codexConversationManager(id, scopes, owner.context.host || 'local');
          const run = agentRun('codex', id, scopes, manager);
          if (run?.status === 'running') {
            owner.check();
            const result = await codexRpcCall(owner.requestClient, 'sendRequest', 'turn/settings/update',
              { threadId: id, turnId: run.id, approvalsReviewer });
            owner.check();
            if (result?.status !== 'applied') {
              const current = agentRun('codex', id, scopes, manager);
              if (result?.status !== 'targetUnavailable' || current?.id !== run.id
                  || !['completed', 'stopped', 'error'].includes(current.status))
                throw new Error('下轮权限已保存，当前轮次的审批方式未获确认');
            }
          }
          return label;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (performance.now() < deadline);
      throw new Error('Codex 尚未确认权限设置，请重新读取');
    })();
    if (action === 'rename' && remoteContext) return (async () => {
      if (remoteContext.app !== app || remoteContext.threadId !== id) throw new Error('请求不属于这个任务 Binding');
      const client = codexNativeManager() || codexConnectedRpc(remoteContext.host || 'local');
      if (!client) throw new Error('Codex 原生会话连接尚未就绪');
      await codexRpcCall(client, 'setThreadTitle', id, name, { requireAcknowledgement: true });
      const { thread } = await codexRpcCall(client, 'readThread', id, { includeTurns: false });
      return { action: 'rename', confirmed: thread.name === name, title: thread.name };
    })();
    if (action === 'prepare') return nativeCodexCreation(id, name, true);
    if (action === 'createNative') return nativeCodexCreation(id, name, false);
    if (action === 'capacityTarget') return (async () => {
      const scopes = codexHistoryScopes(), manager = codexNativeManager();
      if (agentRun(app, id, scopes, manager)?.id !== name || codexVisibleThread() !== id) return null;
      const capacity = codexCapacityItem();
      return capacity?.b?.length ? codexPoint(capacity._retry) : null;
    })();
    if (action === 'model') return codexSetNativeModel(id, { model: name });
    if (action === 'effort') return codexSetNativeModel(id, { effort: name });
    return codexUnhandled;
  };

  const submitCodexWindowFollowUp = async (id, name) => {
    const host = remoteContext?.host || 'local';
    const client = codexConversationManager(id, codexHistoryScopes(), host) || codexConnectedRpc(host);
    if (!client) throw new Error('Codex 原生会话连接尚未就绪');
    const conversation = await codexRpcCall(client, 'getConversation', id);
    if (!conversation) throw new Error('Codex 原生会话尚未就绪');
    const settings = conversation.latestThreadSettings || {};
    return codexRpcCall(client, 'sendFollowUpMessage', id, { prompt: name.text, model: settings.model || conversation.latestModel,
      reasoningEffort: settings.effort ?? conversation.latestReasoningEffort, attachmentContext: name.composer });
  };

  const cancelCodexWindow = async (id, name) => {
    const app = 'codex';
    if (remoteContext && (remoteContext.app !== app || remoteContext.threadId !== id)) throw new Error('请求不属于这个任务 Binding');
    const host = remoteContext?.app === 'codex' ? remoteContext.host || 'local' : codexChatRows(true).find(row => row.id === id)?.host || 'local';
    const scopes = codexHistoryScopes(), manager = codexConversationManager(id, scopes, host);
    const client = manager || codexConnectedRpc(host, scopes);
    if (!client) throw new Error('Codex 原生停止接口尚未就绪');
    const context = await nativeSessionContext(app, id);
    const turn = await codexFusionTurn(name?.messageId || '');
    if (!turn?.id || !turn.current || turn.ended || !turn.turnId || turn.threadId !== id
        || (context.host || 'local') !== host
        || name && !name.cancelKey && (remoteContext?.fusionController !== true
          || name.threadId !== id || name.turnId !== turn.turnId || name.messageId !== turn.id)
        || name?.cancelKey && (context.roots.length !== 1 || context.host
          || !samePath(context.cwd, name.project) || context.roots.some(root => root.host || !samePath(root.root, name.project))
          || typeof name.nativeInputKey !== 'string' || !name.nativeInputKey
          || codexInputKey(turn.nativeInput) !== name.nativeInputKey || turn.turnId !== name.turnId
          || JSON.stringify({ threadId: turn.threadId, id: turn.id, turnId: turn.turnId,
            nativeInputKey: codexInputKey(turn.nativeInput), nativeIds: turn.nativeIds, lastUserId: turn.lastUserId }) !== name.cancelKey)
        || (codexConversationManager(id, codexHistoryScopes(), host) || codexConnectedRpc(host)) !== client)
      throw new Error('Codex 原生已不在该任务的精确轮次');
    // Native RPC checks the expected turn again; never interrupt whichever turn is latest later.
    if (!manager) {
      if (typeof client.interruptConversationWithOutcome !== 'function') throw new Error('Codex 原生停止回执接口尚未就绪');
      const ack = await codexRpcCall(client, 'interruptConversationWithOutcome', id, turn.turnId);
      return ack?.status === 'accepted' && ack.interruptedTurnId === turn.turnId;
    }
    return await manager.interruptConversation(id, 'user-stop', turn.turnId) === turn.turnId;
  };

  const bindCodexWindow = async (id, context) => {
    const host = context.host || 'local', scopes = codexHistoryScopes(), manager = codexConversationManager(id, scopes, host);
    const client = manager || codexConnectedRpc(host, scopes);
    if (!client) throw new Error('Codex 原生会话连接尚未就绪');
    const conversation = await codexRpcCall(client, 'getConversation', id);
    if (!conversation || (manager ? manager.needsResume(id) : conversation.resumeState !== 'resumed')) {
      const state = await codexRpcCall(client, 'resumeConversation', { conversationId: id, model: null, reasoningEffort: null,
        workspaceRoots: context.roots.map(row => row.root), collaborationMode: conversation?.latestCollaborationMode || null });
      if (state.status === 'not-ready') throw new Error('Codex 原生会话尚未就绪');
    }
  };

  const inspectCodexWindowArchive = async id => {
    const host = remoteContext?.host || 'local', scopes = codexHistoryScopes();
    const client = codexConversationManager(id, scopes, host) || codexConnectedRpc(host, scopes);
    if (!client) throw new Error('Codex 原生会话连接尚未就绪');
    let thread;
    try { ({ thread } = await codexRpcCall(client, 'readThread', id, { includeTurns: false })); }
    catch (error) {
      if (/thread.*not found|no rollout found|thread.*does not exist/i.test(String(error))) return { exists: false };
      throw error;
    }
    return { exists: true, title: thread.name || '', archived: /[\\/]archived_sessions[\\/]/.test(thread.path || ''), running: thread.status?.type === 'active',
      context: { cwd: host === 'local' ? localFilePath(thread.cwd) : thread.cwd, host: host === 'local' ? '' : host } };
  };

  const archiveCodexWindow = async id => {
    const host = remoteContext.host || 'local', scopes = codexHistoryScopes();
    const client = codexConversationManager(id, scopes, host) || codexConnectedRpc(host, scopes);
    if (!client) throw new Error('Codex 原生会话连接尚未就绪');
    await codexRpcCall(client, 'archiveConversation', id, { useAppServerPins: false });
  };
