
  const codexModelOwner = async id => {
    if (remoteContext && (remoteContext.app !== 'codex' || remoteContext.threadId !== id))
      throw new Error('Codex 模型请求不属于当前会话 Binding');
    const context = await nativeSessionInfo('codex', id, 'context');
    const host = context.host || 'local', exactDocument = doc;
    const owner = () => codexConversationManager(id, codexHistoryScopes(), host) || codexConnectedRpc(host);
    const client = owner();
    if (!client) throw new Error('Codex 原生模型连接尚未就绪');
    const check = () => {
      if (doc !== exactDocument || exactDocument.defaultView.document !== exactDocument || owner() !== client)
        throw new Error('Codex 原生模型连接已变化');
    };
    const read = async () => {
      check();
      const value = await codexRpcCall(client, 'getConversation', id);
      check();
      if (value?.id !== id || value.hostId !== host || !samePath(value.cwd, context.cwd)
          || remoteContext?.host !== undefined && (context.host || '') !== (remoteContext.host || '')
          || remoteContext?.cwd !== undefined && !samePath(context.cwd, remoteContext.cwd)
          || remoteContext?.roots !== undefined && JSON.stringify(context.roots) !== JSON.stringify(remoteContext.roots))
        throw new Error('Codex 原生模型会话或项目与 Binding 不一致');
      return value;
    };
    return { client, requestClient: codexConversationManager(id, codexHistoryScopes(), host)?.requestClient || client, context, check, read, conversation: await read() };
  };
  const codexModelCatalog = async owner => {
    const provider = owner.conversation.latestThreadSettings?.modelProvider || owner.conversation.modelProvider || null;
    const models = [], seen = new Set();
    let cursor = null;
    do {
      owner.check();
      if (seen.has(cursor) || seen.size >= 8) throw new Error('Codex 原生模型目录分页未收敛');
      seen.add(cursor);
      const page = await codexRpcCall(owner.requestClient, 'sendRequest', 'model/list',
        { cursor, limit: 100, includeHidden: true, modelProvider: provider });
      owner.check();
      if (!Array.isArray(page?.data)) throw new Error('Codex 原生模型目录格式未知');
      models.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    const current = await owner.read();
    if ((current.latestThreadSettings?.modelProvider || current.modelProvider || null) !== provider)
      throw new Error('Codex 原生模型来源已变化，请重新读取');
    return models;
  };
  const codexSetNativeModel = async (id, selection) => {
    const owner = await codexModelOwner(id), models = await codexModelCatalog(owner);
    const before = await owner.read(), settings = before.latestThreadSettings || {};
    const currentModel = settings.model || before.latestModel, currentEffort = settings.effort ?? before.latestReasoningEffort;
    const modelId = selection.model || currentModel;
    const model = models.find(row => (row.model || row.id) === modelId && (!selection.model || !row.hidden));
    if (!model) throw new Error('模型不属于当前 Codex 原生候选');
    const effort = selection.effort ?? (model.supportedReasoningEfforts?.some(row => row.reasoningEffort === currentEffort)
      ? currentEffort : model.defaultReasoningEffort);
    if (!model.supportedReasoningEfforts?.some(row => row.reasoningEffort === effort))
      throw new Error('思考强度不属于当前 Codex 原生候选');
    owner.check();
    const accepted = await updateCodexWindowSettings(owner, id, { model: modelId, effort },
      { expected: { ifModelEquals: currentModel, ifEffortEquals: currentEffort } });
    if (accepted === false) throw new Error('Codex 原生模型设置已变化，未提交选择');
    const after = await owner.read(), actual = after.latestThreadSettings || {};
    if ((actual.model || after.latestModel) !== modelId || (actual.effort ?? after.latestReasoningEffort) !== effort)
      throw new Error('Codex 原生模型设置回执未确认');
    return true;
  };
