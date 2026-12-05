  const writeCursorWindowSetting = (service, handle, kind, value) => kind === 'mode'
    ? service.setComposerUnifiedMode(handle, value)
    : service.setModelConfigForComposer(handle, nativeValue({ selectedModels: value }));
  const replyCursorWindow = (capability, id, accept, ...args) => {
    if (!capability) return args[0].click();
    return accept ? capability.acceptToolCall(id, ...args) : capability.rejectToolCall(id, ...args);
  };

  const cursorSessionInstantiation = () => {
    const props = [...doc.querySelectorAll('.ui-agent-status-dot, .vscode-model-picker__trigger')].flatMap(el => codexFiberProps(el, Infinity))
      .find(p => p.services?.workspace?.instantiationService);
    return props?.services.workspace.instantiationService;
  };

  const cursorSessionServices = (modeService = false) => {
    if (modeService && window.__remoteAgentCursorModes) return window.__remoteAgentCursorModes;
    if (!modeService && window.__remoteAgentCursorServices) return window.__remoteAgentCursorServices;
    const inst = cursorSessionInstantiation();
    if (!inst) return null;
    const ids = new Map();
    for (let scope = inst; scope; scope = scope._parent)
      for (const [id] of scope._services._entries) if (!ids.has(String(id))) ids.set(String(id), id);
    if (modeService) return window.__remoteAgentCursorModes = inst.invokeFunction(accessor => accessor.get(ids.get('composerModesService')));
    return window.__remoteAgentCursorServices = inst.invokeFunction(accessor => ({
      composer: accessor.get(ids.get('composerService')),
      data: accessor.get(ids.get('composerDataService')),
      background: accessor.get(ids.get('backgroundComposerService')),
      nativeHost: accessor.get(ids.get('nativeHostService')),
      get codeBlocks() { return inst.invokeFunction(scope => scope.get(ids.get('composerCodeBlockService'))); },
    }));
  };

  const cursorSessionWorkspaceUris = (current, header, workspace) => {
    const selected = header?.workspaceIdentifier || current.workspaceIdentifier;
    if (selected?.id === 'empty-window') return [];
    if (selected?.uri) return [selected.uri];
    if (current.workspaceIdentifier?.uri && selected?.id === current.workspaceIdentifier.id) return [current.workspaceIdentifier.uri];
    return selected?.id && selected.id === workspace.id
      ? workspace.folders.map(folder => folder.uri) : null;
  };

  const cursorMessages = async (id, data, headers) => {
    const missing = headers.filter(header => !data.conversationMap[header.bubbleId] || data.conversationMap[header.bubbleId].isPlaceholder);
    const service = cursorSessionServices().data;
    const stored = missing.length ? await service._composerMessageStorageService.retrieveMessagesBatch(id, missing.map(header => header.bubbleId)) : new Map();
    return headers.map(header => stored.get(header.bubbleId) || data.conversationMap[header.bubbleId]).filter(Boolean);
  };

  const cursorProjectPlacement = (root, includeRecent = true) => {
    const services = cursorSessionServices();
    const workbench = doc.defaultView.vscode?.context?.configuration?.()?.workspace;
    const folders = services?.composer.composerChatService._workspaceContextService.getWorkspace().folders || [];
    const matches = uri => uri?.scheme === 'file' && samePath(uriFilePath(uri), root);
    return workbench?.id && (matches(workbench.uri) || matches(folders[0]?.uri))
      ? workbench : includeRecent ? cursorProjectPicker()?.recentProjects?.find(row => matches(row.workspaceIdentifier?.uri))?.workspaceIdentifier || null : null;
  };

  const createCursorComposer = async (services, partialState, placement = partialState, onCreated) => {
    const { composerId } = await services.composer.createComposer(nativeValue({
      skipSelect: true, skipShowAndFocus: true, partialState,
    }));
    onCreated?.(composerId);
    // Some Cursor versions persist the placement in createComposer itself.
    await services.data.persistComposerWorkspacePlacement?.(composerId, placement);
    await services.data.syncComposerHeadersFromCanonicalStorage();
    return composerId;
  };

  const cursorFusionSettings = id => {
    const services = cursorSessionServices();
    const handle = services?.data.getHandleIfLoaded(id);
    const modelConfig = services?.composer.composerChatService._modelConfigService;
    const selected = handle && modelConfig?.getSelectedModelsForComposer(handle)[0];
    const model = selected?.modelId || '';
    const effort = selected?.parameters?.find(row => row.id === 'reasoning_effort')?.value || '';
    return { model, effort, family: model, usage: null };
  };

  const cursorSteerButton = row => {
    const buttons = [...row.querySelectorAll('button, [role="button"], [data-queue-action="steer"]')].filter(button => {
      if (!vis(button) || button.closest(QUEUE_ROW) !== row || button.closest('[disabled], [aria-disabled="true"]')) return false;
      const labels = [button.getAttribute('aria-label'), button.getAttribute('title'), button.textContent];
      if (labels.some(label => /^Interrupt\b/i.test(label?.trim() || ''))) return false;
      return button.getAttribute('data-queue-action') === 'steer'
        || labels.some(label => /^Steer(?:\s*[⏎↵])?$/.test(label?.trim() || ''));
    });
    return buttons.length === 1 ? buttons[0] : null;
  };

  const cursorSessionInfo = (id, catalog, previous) => {
    const app = 'cursor';
    if (catalog === 'projectCreationEntry')
      return agentStartupState(app) ? 'mounted' : control('newChat') ? 'toolbar' : '';
    if (catalog === 'projectCreationDraft')
      return agentStartupState(app) && hasComposer() ? { thread: activeThread() } : null;
    if (catalog === 'projectPlacement') return cursorProjectPlacement(previous);
    if (catalog === 'projectThread') return (async () => {
      const thread = agentStartupState(app, true)?.thread;
      if (!thread || !cursorChatReady(thread)) return null;
      const context = await nativeSessionContext(app, thread);
      return context.roots.some(root => !root.host && samePath(root.root, previous)) ? thread : null;
    })();
    if (catalog === 'imageReceipt') return cursorImageReceipt(id);
    if (catalog === 'connection') {
      const data = cursorSessionServices()?.data.getComposerDataIfLoaded(id);
      return data ? { updatedAt: Math.max(Number(data.lastUpdatedAt) || 0, Number(data.conversationCheckpointLastUpdatedAt) || 0) } : null;
    }
    if (catalog === 'mode') {
      const modes = cursorSessionServices(true), current = modes.getComposerUnifiedMode(id);
      return { items: modes.getAllModes().map(mode => ({ label: mode.name, id: mode.id,
        desc: mode.description || '', checked: mode.id === current })) };
    }
    if (['actions', 'list'].includes(catalog)) return (async () => {
      const value = await nativeSessionCatalog(app, [id]);
      if (!value.ready) {
        if (catalog === 'list') return null;
        throw new Error('Cursor 会话目录正在读取，请稍后重试');
      }
      if (catalog === 'actions') {
        const row = value.rows.find(row => row.id === id);
        return row ? { ...row, actions: ['rename', 'delete'] } : null;
      }
      const displayed = new Map(agentList().map(row => [row.id, row]));
      return value.rows.filter(row => !row.archived).map(row => ({ ...displayed.get(row.id), ...row,
        title: row.title || '新会话', current: row.id === activeThread(), titleNative: true }));
    })();
    return desktopActionUnhandled;
  };

  const cursorSessionAction = (id, action, name) => {
    const app = 'cursor';
    if (['queueSend', 'queueSteer'].includes(action)) return (async () => {
      const tracking = action === 'queueSteer' && !!name.requestId;
      const unconfirmed = (reason, message, native = {}) => {
        if (tracking) return { reason, ...native };
        throw new Error(message);
      };
      if (activeThread() !== id)
        return unconfirmed('native_window_context_changed', '会话已切换，排队消息未发送');
      const services = cursorSessionServices(), handle = services.data.getHandleIfLoaded(id);
      const queue = cursorQueue(handle?.data);
      const findItem = () => {
        const rows = queue?.getQueueItems().filter(row => row.id === name.id);
        return rows?.length === 1 ? rows[0] : null;
      };
      const item = findItem();
      if (!item || item.delivery || handle.data.editingQueueItemId === item.id)
        return unconfirmed('native_steer_queue_item_unavailable', '这条排队消息已无法发送');
      if (action === 'queueSend') {
        let failed;
        const submitted = queue.submitQueueItem(queue.toComposerQueueItem(item)).catch(error => { failed = error; });
        for (let i = 0; i < taskTiming.cursor_queue_send_attempts && findItem()?.delivery?.kind === 'dispatching' && !failed; i++)
          await Promise.race([submitted, new Promise(resolve => setTimeout(resolve, taskTiming.cursor_submit_yield))]);
        if (failed) throw failed;
        if (findItem()) throw new Error('Cursor 尚未确认立即发送，请核对队列');
        return true;
      }
      const record = tracking ? window.__remoteAgentNativeSubmissions?.get(name.requestId) : null;
      if (tracking && (remoteContext?.app !== app || remoteContext.threadId !== id || handle.data.composerId !== id
          || record?.threadId !== id || record.status !== 'handler_finished' || record.queueId !== item.id
          || record.steerGenerationId !== name.runId || record.steerAttempted
          || queue.toComposerQueueItem(item)?.query !== name.text))
        return { reason: 'native_steer_queue_binding_unconfirmed' };
      if (!name.runId || handle.data.chatGenerationUUID !== name.runId
          || (tracking && handle.data.status !== 'generating') || !queue.isSteeringAvailable())
        return unconfirmed('native_turn_changed', 'Cursor 当前轮次已无法接收追加消息', { stillQueued: true });
      let pending, previousMessages;
      const unconfirmedDelivery = delivery => unconfirmed('native_steer_receipt_unconfirmed',
        'Cursor 尚未确认追加到当前轮，请核对原生消息和队列',
        { messageId: pending?.messageId, stillQueued: !!findItem(), ...(delivery && { threadId: id, queueId: item.id, delivery }) });
      if (tracking) {
        const rows = queueRows().filter(row => row.dataset.queueItemId === item.id);
        if (rows.length !== 1)
          return { reason: 'native_steer_control_unavailable', stillQueued: true };
        const [row] = rows;
        if (name.phase === 'hover') {
          row.scrollIntoView({ block: 'nearest' });
          return { hover: center(row) };
        }
        const button = cursorSteerButton(row);
        if (!button?.isConnected) return { reason: 'native_steer_control_unavailable', stillQueued: true };
        if (name.phase === 'ready') return { ready: true };
        // The toolbar action drives native delivery. Invoking only the queue
        // capability can leave an optimistic bubble and an unconsumed item.
        if (!Array.isArray(handle.data.fullConversationHeadersOnly))
          return { reason: 'native_steer_receipt_unconfirmed', stillQueued: true };
        previousMessages = new Set(handle.data.fullConversationHeadersOnly.map(header => header.bubbleId));
        record.steerAttempted = true;
        button.click();
      } else {
        const promotion = queue.promoteQueueItemToSteer(item.id);
        pending = findItem()?.delivery;
        if (!await promotion || pending?.expectedRunId !== name.runId || !pending.messageId)
          return unconfirmed('native_steer_receipt_unconfirmed', 'Cursor 未接受追加，请核对队列');
      }
      for (let i = 0; i < taskTiming.cursor_submit_attempts; i++) {
        const queued = queue.getQueueItems();
        const matches = queued.filter(value => value.id === item.id);
        if (tracking && matches.length > 1)
          return { reason: 'native_steer_receipt_unconfirmed', messageId: pending?.messageId, stillQueued: true };
        const row = matches.length === 1 ? matches[0] : null;
        const delivery = row?.delivery;
        if (tracking && delivery?.messageId) {
          const { kind, expectedRunId, injectionId, messageId } = delivery;
          if ((kind !== 'promoting_to_steer' && !(pending && kind === 'steer'))
              || expectedRunId !== name.runId || injectionId !== item.id
              || typeof messageId !== 'string' || previousMessages.has(messageId)
              || (pending && pending.messageId !== messageId)
              || queued.some(value => value.id !== item.id && value.delivery?.messageId === messageId)) return unconfirmedDelivery();
          // Cursor may mark delivery as steer before removing the same queue item.
          pending ||= { kind, expectedRunId, injectionId, messageId };
        }
        const { chatGenerationUUID, latestChatGenerationUUID } = handle.data;
        if ((chatGenerationUUID || latestChatGenerationUUID) !== name.runId || (tracking && activeThread() !== id)) break;
        const bubble = pending && services.data.getComposerBubbleUntracked(handle, pending.messageId);
        const headers = tracking && pending && handle.data.fullConversationHeadersOnly?.filter(header => header.bubbleId === pending.messageId);
        // Check absence by ID, including an ambiguous duplicate from the native queue reader.
        if (!queued.some(value => value.id === item.id || tracking && pending && value.delivery?.messageId === pending.messageId)
            && bubble?.isSteer === true && bubble.isOptimistic === false
            && (!tracking || (bubble.bubbleId === pending.messageId && (bubble.requestId === '' || bubble.requestId === name.runId)
              && bubble.type === 1 && bubble.text === name.text && !bubble.isPlaceholder && !bubble.isSimulatedMsg && !bubble.isDisplayOnly
              && headers?.length === 1 && headers[0].type === 1))) {
          if (!tracking) return { generationId: name.runId, messageId: pending.messageId };
          watchCursorSteeredTurn(services.data, id, name.turnId, name.runId);
          return { threadId: id, queueId: item.id, generationId: name.runId, messageId: pending.messageId,
            messageRequestId: bubble.requestId, delivery: pending };
        }
        if (pending && row && !row.delivery) return unconfirmedDelivery();
        if (!pending && !row) break;
        await new Promise(resolve => setTimeout(resolve, taskTiming.cursor_submit_poll));
      }
      return unconfirmedDelivery(pending);
    })();
    if (action === 'project') return (async () => {
      const services = cursorSessionServices();
      if (!services) return false;
      await services.nativeHost.openWindow([{ folderUri: { $mid: 1, ...localFileUri(name), query: '', fragment: '' } }], { forceReuseWindow: true });
      return true;
    })();
    if (action === 'createProjectChat') return (async () => {
      const services = cursorSessionServices();
      if (!services) throw new Error('Cursor 原生会话管理器尚未就绪');
      const workspace = cursorProjectPlacement(name);
      if (!workspace) throw new Error('Cursor 原生窗口尚未确认所选项目');
      const placement = nativeValue({ workspaceIdentifier: workspace });
      const composerId = await createCursorComposer(services, placement);
      await services.composer.openComposer(composerId);
      return composerId;
    })();
    if (action === 'release') return (async () => {
      const handles = window.__remoteAgentNativeHandles;
      const key = JSON.stringify([id, name]);
      handles?.delete(key);
      return true;
    })();
    if (action === 'createNative') return (async () => {
      const services = cursorSessionServices();
      const loaded = id && services.data.getComposerDataIfLoaded(id);
      const owner = loaded && await nativeSessionContext(app, id);
      const host = remoteContext?.host || '';
      const parent = owner && owner.host === host && samePath(owner.cwd, name.root, !host) ? loaded : null;
      if (!parent && !name.workspacePlacement) throw new Error('主会话尚未在这个 Cursor 窗口就绪');
      const placement = { name: name.title, ...(name.workspacePlacement ? { workspaceIdentifier: name.workspacePlacement } : {}) };
      const partialState = { composerId: name.threadId, ...placement, unifiedMode: 'agent',
        modelConfig: (name.role === 'main' || !parent) && name.model ? { ...parent?.modelConfig,
          selectedModels: [{ modelId: name.model,
            parameters: name.effort ? [{ id: 'reasoning_effort', value: name.effort }] : [] }] } : parent?.modelConfig,
        ...(name.role === 'main' || !parent ? {} : { subagentInfo: { parentComposerId: id, subagentTypeName: 'side-chat' } }) };
      const composerId = await createCursorComposer(services, partialState, placement, nativeId => {
        window.__remoteAgentNativeCreations.get(name.requestId).nativeThreadId = nativeId;
      });
      return nativeSessionContext(app, composerId);
    })();
    if (action === 'mode') return (async () => {
      const modes = cursorSessionServices(true), option = modes.getAllModes().find(mode => mode.name === name);
      if (!option) throw new Error('模式不属于该 Cursor 会话的原生候选');
      const handle = await cursorSessionServices().data.getComposerHandleById(id);
      writeCursorWindowSetting(modes, handle, 'mode', option.id);
      return modes.getComposerUnifiedMode(id) === option.id;
    })();
    if (action === 'taskSetting') return (async () => {
      if (!['model', 'effort'].includes(name.kind)) return { rejected: 'native_operation_unsupported' };
      const context = await nativeSessionContext(app, id);
      if (remoteContext?.app !== app || remoteContext.threadId !== id || activeThread() !== id
          || context.threadId !== id || context.host || (name.project
            ? context.roots.length !== 1 || context.roots[0].host || !samePath(context.cwd, name.project)
            : context.projectless !== true)) return { rejected: 'native_window_context_changed' };
      const picker = cursorTaskPicker(id);
      if (!picker || typeof picker.service?.setModelConfigForComposer !== 'function')
        return { rejected: 'native_settings_receipt_unconfirmed' };
      const model = name.kind === 'model';
      const choice = cursorSettingChoice(model ? cursorTaskModelRows(picker) : cursorEffortRows(picker), name.value, dispatchKey);
      if (!choice) return { rejected: 'native_setting_not_available' };
      if (!choice.checked) {
        const selected = picker.selections[0];
        const next = model ? { modelId: choice.id, parameters: [] } : { ...selected,
          parameters: [...(selected.parameters || []).filter(row => row.id !== 'reasoning_effort'),
            { id: 'reasoning_effort', value: choice.id }] };
        await writeCursorWindowSetting(picker.service, picker.handle, 'model', [next]);
      }
      if (activeThread() !== id) return null;
      const menu = nativeSettingMenu(app, id, name.kind);
      return menu?.items.some(item => item.id === choice.id && item.checked && !item.disabled) ? { menu } : null;
    })();
    if (action === 'terminalPermission') return (async () => {
      const { terminal } = cursorPendingTool(id);
      if (!terminal || terminal.bubbleId !== name?.item || !name.actionId) return false;
      const button = name.label === 'Run' ? terminal.accept : name.label === 'Skip' ? terminal.reject : null;
      const suffix = name.label === 'Run' ? ':accept' : ':reject';
      if (!button || name.actionId !== button.dataset.remoteAction && name.actionId !== terminal.toolCallId + suffix) return false;
      replyCursorWindow(null, null, false, button);
      return true;
    })();
    const recheckPendingBinding = async () => {
      if (remoteContext.app !== app || remoteContext.threadId !== id) throw new Error('请求不属于这个任务 Binding');
      // MCP supplies an exact task turn. Recheck inside the native action after
      // asynchronous context/turn reads, before touching selections or submitting.
      if (name && typeof name === 'object' && name.messageId) {
        const context = await nativeSessionContext(app, id);
        const turn = await codexFusionTurn(name.messageId, '', [], name.generationId);
        const { data: live, capability, decisions, terminal } = cursorPendingTool(id);
        const headers = live?.fullConversationHeadersOnly || [];
        const bubbleId = terminal?.toolCallId === name.id ? terminal.bubbleId
          : action === 'question' && capability ? cursorQuestionBubbleId(capability, name.id)
          : capability?.getPendingDecisionBubbleIdForToolCall(name.id);
        const at = headers.findIndex(header => header.bubbleId === bubbleId);
        if (context.host || context.roots.length !== 1 || !samePath(context.cwd, name.project)
            || context.roots.some(root => root.host || !samePath(root.root, name.project))
            // ended alone does not finish Cursor's pending ask_question. The
            // unique live question and its exact raw ID/key are verified below.
            || action === 'permission' && turn.ended
            || !turn.current || turn.threadId !== id || turn.id !== name.messageId
            || turn.turnId !== name.turnId || !name.generationId || turn.generationId !== name.generationId
            || live?.chatGenerationUUID !== name.generationId
            || !live.conversationActionManager || live.conversationActionManager.signal.aborted
            || headers.findLast(header => header.type === 1)?.bubbleId !== name.messageId
            || bubbleId !== name.bubbleId || (at >= 0
              ? headers.slice(0, at).findLast(header => header.type === 1)?.bubbleId !== name.messageId
              : capability?.getBubbleDataByToolCallId(name.id)?.name !== 'ask_question'))
          throw new Error('Cursor 原生请求不属于该任务的当前轮次');
        if (decisions.length !== 1 || decisions[0].toolCallId !== name.id) throw new Error('Cursor 原生请求不唯一');
      }
    };
    if (action === 'question' && remoteContext) return (async () => {
      await recheckPendingBinding();
      const { data, capability, decisions } = cursorPendingTool(id);
      const questions = cursorNativeQuestions(id, !name.messageId);
      if (!questions || name.id !== questions.id || (name.messageId || name.questionKey) && name.questionKey !== JSON.stringify(questions))
        throw new Error('这个问题已更新，请重新查看');
      const bubbleId = cursorQuestionBubbleId(capability, questions.id);
      const pending = decisions.find(row => row.toolCallId === questions.id);
      if (!pending || !bubbleId) throw new Error('这个问题已不再等待回答');
      const bubble = capability.getBubbleDataByToolCallId(questions.id);
      const userId = name.messageId || data.fullConversationHeadersOnly?.findLast(header => header.type === 1)?.bubbleId;
      const confirmed = async (ack, requestId, expected = null) => {
        if (ack === false || !!ack && (ack.error || ack.accepted === false
            || ack.ok === false || ack.submitted === false)) return false;
        // These native methods synchronously consume the exact pending decision.
        // There is no await between the final native check and invoking them.
        // Absence alone is not an ACK: retain the exact bubble's recorded choice.
        for (let i = 0; i <= taskTiming.cursor_control_retries; i++) {
          const now = cursorPendingTool(id), headers = now?.data?.fullConversationHeadersOnly || [];
          if (!userId || headers.findLast(header => header.type === 1)?.bubbleId !== userId) return false;
          if (!now.decisions?.some(decision => decision.toolCallId === requestId)) {
            const consumed = now.capability?.getBubbleData(name.bubbleId || bubbleId);
            if (!consumed || consumed.userDecision !== (name.part === 'skip' ? 'rejected' : 'accepted')
                || JSON.stringify(consumed.params?.questions) !== JSON.stringify(bubble.params.questions)) return false;
            if (expected && Object.keys(expected.currentSelections).some(key =>
              JSON.stringify(consumed.additionalData?.currentSelections?.[key]) !== JSON.stringify(expected.currentSelections[key])
              || expected.currentSelections[key].includes('__freeform_other__')
                && consumed.additionalData?.freeformTexts?.[key] !== expected.freeformTexts[key])) return false;
            return true;
          }
          if (i < taskTiming.cursor_control_retries) await new Promise(resolve => setTimeout(resolve, taskTiming.cursor_control_poll));
        }
        return false;
      };
      if (name.part === 'skip') {
        const ack = await replyCursorWindow(capability, questions.id, false, nativeValue({ skipReason: 'user' }));
        return await confirmed(ack, questions.id);
      }
      if (name.part === 'answer' && name.messageId) {
        if (!Array.isArray(name.answers) || name.answers.length !== questions.list.length
            || bubble.params.questions.length !== questions.list.length) throw new Error('回答数量与原生问题不匹配');
        const currentSelections = Object.create(null), freeformTexts = Object.create(null);
        for (const [index, item] of questions.list.entries()) {
          const question = bubble.params.questions[index], values = name.answers[index];
          if (!question?.id || item.id !== question.id || !Array.isArray(values) || !values.length || values.length > 20
              || !item.multi && values.length !== 1 || new Set(values).size !== values.length)
            throw new Error('原生问题的回答格式不匹配');
          const selected = [];
          for (const value of values) {
            if (typeof value !== 'string' || !value.trim() || value.length > 4000 || value.includes('\0')) throw new Error('回答无效');
            const matches = question.options.filter(option => option.label === value);
            if (matches.length > 1) throw new Error('原生问题有重名选项');
            if (matches.length === 1) {
              if (typeof matches[0].id !== 'string' || !matches[0].id || matches[0].id === '__freeform_other__')
                throw new Error('原生问题选项标识无效');
              selected.push(matches[0].id);
            } else {
              if (!item.options.some(option => option.free) || selected.includes('__freeform_other__')) throw new Error('原生问题不接受这个回答');
              selected.push('__freeform_other__'); freeformTexts[question.id] = value;
            }
          }
          currentSelections[question.id] = selected;
        }
        capability.setBubbleDataOrThrow(bubbleId, nativeValue({ additionalData: { currentSelections, freeformTexts } }));
        const selected = cursorNativeQuestions();
        if (selected?.id !== questions.id || !selected.canSubmit || selected.list.some((item, index) =>
          item.id !== questions.list[index].id || item.options.some(option => option.sel !==
            currentSelections[item.id].includes(option.free ? '__freeform_other__' : option.id))
          || item.options.some(option => option.free && option.sel && option.value !== freeformTexts[item.id])))
          throw new Error('原生问题回答未确认');
        capability.setBubbleDataOrThrow(bubbleId, nativeValue({ status: 'completed', additionalData: { status: 'submitted' } }));
        return await confirmed(await replyCursorWindow(capability, questions.id, true), questions.id, { currentSelections, freeformTexts });
      }
      if (name.part === 'submit') {
        if (!questions.canSubmit) throw new Error('请完成所有问题后再提交');
        const { currentSelections = {}, freeformTexts = {} } = bubble.additionalData || {};
        capability.setBubbleDataOrThrow(bubbleId, nativeValue({ status: 'completed', additionalData: { status: 'submitted' } }));
        const ack = await replyCursorWindow(capability, questions.id, true);
        return await confirmed(ack, questions.id, { currentSelections, freeformTexts });
      }
      if (name.part !== 'option') throw new Error('这个问题没有对应的操作');
      const choices = name.questionId === undefined ? [] : questions.list.map((item, index) => item.id === name.questionId ? index : -1).filter(index => index >= 0);
      const qi = name.questionId === undefined ? name.qi : choices.length === 1 ? choices[0] : -1;
      const item = questions.list[qi];
      const options = name.optionId === undefined ? [] : item?.options.filter(option =>
        (option.free ? '__freeform_other__' : option.id) === name.optionId) || [];
      const option = name.optionId === undefined ? item?.options[name.oi] : options.length === 1 ? options[0] : null;
      const question = bubble.params.questions[qi];
      if (!question || !option) throw new Error('问题选项已更新');
      const currentSelections = { ...bubble.additionalData?.currentSelections }, freeformTexts = { ...bubble.additionalData?.freeformTexts };
      const value = option.free ? '__freeform_other__' : option.id, selected = currentSelections[question.id] || [];
      if (!value) throw new Error('问题缺少原生选项标识');
      currentSelections[question.id] = question.allowMultiple
        ? value === '__freeform_other__' ? [...new Set([...selected, value])]
          : selected.includes(value) ? selected.filter(item => item !== value) : [...selected, value] : [value];
      if (value === '__freeform_other__') freeformTexts[question.id] = String(name.text || '');
      capability.setBubbleDataOrThrow(bubbleId, nativeValue({ additionalData: { currentSelections, freeformTexts } }));
      const after = capability.getBubbleDataByToolCallId(questions.id)?.additionalData;
      return JSON.stringify(after?.currentSelections?.[question.id]) === JSON.stringify(currentSelections[question.id])
        && (value !== '__freeform_other__' || after?.freeformTexts?.[question.id] === freeformTexts[question.id]);
    })();
    if (action === 'permission' && remoteContext) return (async () => {
      await recheckPendingBinding();
      if (name && typeof name === 'object' && name.messageId) {
        if (!['once', 'reject'].includes(name.decision)) throw new Error('仅支持单次原生权限决定');
        const { capability, decisions, terminal } = cursorPendingTool(id);
        const bubble = terminal?.toolCallId === name.id ? terminal.tool : capability.getBubbleDataByToolCallId(name.id);
        if (decisions.length !== 1 || decisions[0].toolCallId !== name.id || !bubble || bubble.name === 'ask_question'
            || JSON.stringify({ name: bubble.name, params: bubble.params || {} }) !== name.permissionKey)
          throw new Error('这个原生权限请求已更新');
        if (terminal) {
          if (terminal.bubbleId !== name.bubbleId) throw new Error('这个原生权限请求已更新');
          (name.decision === 'once' ? terminal.accept : terminal.reject).click();
          for (let i = 0; i <= taskTiming.cursor_control_retries; i++) {
            const { data } = cursorPendingTool(id);
            if (data?.fullConversationHeadersOnly.findLast(header => header.type === 1)?.bubbleId !== name.messageId) return false;
            const consumed = data.conversationMap[name.bubbleId]?.toolFormerData;
            if (consumed?.toolCallId === name.id && consumed.result?.rejected === (name.decision === 'reject')
                && JSON.stringify({ name: consumed.name, params: consumed.params || {} }) === name.permissionKey) return true;
            if (i < taskTiming.cursor_control_retries) await new Promise(resolve => setTimeout(resolve, taskTiming.cursor_queue_poll));
          }
          return false;
        }
        const ack = await replyCursorWindow(capability, name.id, name.decision === 'once');
        if (ack === false || ack?.error || ack?.ok === false || ack?.accepted === false) return false;
        for (let i = 0; i <= taskTiming.cursor_control_retries; i++) {
          const now = cursorPendingTool(id), headers = now?.data?.fullConversationHeadersOnly || [];
          if (headers.findLast(header => header.type === 1)?.bubbleId !== name.messageId) return false;
          if (!now.decisions.some(decision => decision.toolCallId === name.id)) {
            const consumed = now.capability.getBubbleData(name.bubbleId);
            return !!consumed && consumed.userDecision === (name.decision === 'once' ? 'accepted' : 'rejected')
              && JSON.stringify({ name: consumed.name, params: consumed.params || {} }) === name.permissionKey;
          }
          if (i < taskTiming.cursor_control_retries) await new Promise(resolve => setTimeout(resolve, taskTiming.cursor_control_poll));
        }
        return false;
      }
      const { capability, decisions, terminal } = cursorPendingTool();
      const accept = name.endsWith(':accept'), reject = name.endsWith(':reject');
      if (!accept && !reject) throw new Error('未知的原生权限决定');
      const toolCallId = name.slice(0, -7);
      if (terminal?.toolCallId === toolCallId) {
        (accept ? terminal.accept : terminal.reject).click();
        return true;
      }
      const pending = decisions.find(decision => decision.toolCallId === toolCallId);
      if (!pending || capability.getBubbleDataByToolCallId(toolCallId)?.name === 'ask_question') throw new Error('这个原生权限请求已更新');
      await replyCursorWindow(capability, toolCallId, accept);
      return true;
    })();
    return desktopActionUnhandled;
  };

  const submitCursorWindow = async (id, name) => {
    let steerQueue;
    if (name.requireActive) {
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
    return recordDesktopSubmission(id, name, record => {
      if (remoteContext && !name.requireActive) Object.assign(record, { settings: cursorFusionSettings(id) });
      return cursorSessionServices().composer.composerChatService.submitChatMaybeAbortCurrent(id, name.text,
        { ...(remoteContext ? { skipClearInput: true, skipFocusAfterSubmission: true, _internalPreserveDraft: true } : {}), ignoreQueuing: name.when === 'now' });
    }, steerQueue);
  };

  const cancelCursorWindow = async (id, name) => {
    if (name?.turnId) {
      const turn = await desktopExpectedStopTurn(name);
      const live = cursorSessionServices().data.getComposerDataIfLoaded(id);
      if (turn.threadId !== id || turn.id !== name.messageId || !turn.generationId || live?.chatGenerationUUID !== turn.generationId
          || live.fullConversationHeadersOnly?.findLast(header => header.type === 1)?.bubbleId !== name.messageId)
        throw new Error('Cursor 原生已不在该任务轮次');
    }
    const api = cursorSessionServices(), live = api.data.getComposerDataIfLoaded(id);
    const signal = live?.conversationActionManager?.signal;
    if (live?.composerId !== id || signal?.aborted
        || (live.status !== 'generating' && !live.conversationActionManager)
        || name?.generationId && name.generationId !== live.chatGenerationUUID) return false;
    await api.composer.cancelChat(id);
    const stopped = api.data.getComposerDataIfLoaded(id);
    return signal?.aborted === true || (stopped?.composerId === id
      && stopped.status === 'aborted' && stopped.abortReason === 'user' && !stopped.chatGenerationUUID);
  };
