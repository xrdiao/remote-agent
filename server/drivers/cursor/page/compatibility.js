  const inspectCursorCompatibility = () => {
    let services;
    try { services = cursorSessionServices(); }
    catch { return degradedRendererActions('native_interface_changed'); }
    const composer = services?.composer, chat = composer?.composerChatService;
    const data = services?.data, thread = activeThread();
    const queue = thread && typeof data?.getComposerDataIfLoaded === 'function'
      ? cursorQueue(data.getComposerDataIfLoaded(thread)) : null;
    return {
      list_sessions: pageMethod(data, 'getComposerDataIfLoaded'),
      read_history: pageMethod(data?._composerMessageStorageService, 'retrieveMessagesBatch'),
      create_session: pageMethod(composer, 'createComposer'),
      send: pageMethod(composer && (chat || {}), 'submitChatMaybeAbortCurrent'),
      cancel: pageMethod(composer, 'cancelChat'),
      queue: pageMethod(queue, 'getQueueItems'),
      steer: pageMethod(queue, 'promoteQueueItemToSteer'),
      read_settings: pageMethod(chat?._modelConfigService, 'getSelectedModelsForComposer'),
      write_settings: pageMethod(chat?._modelConfigService, 'setModelConfigForComposer'),
    };
  };
