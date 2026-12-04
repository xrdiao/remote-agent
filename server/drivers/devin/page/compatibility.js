  const inspectDevinCompatibility = () => {
    const native = devinClient();
    const legacy = devinLegacy();
    const thread = native && activeThread();
    const session = thread && devinSessionRecord(thread);
    const legacyComposer = session && legacy && devinLegacySubmitControl(thread);
    const sharedComposer = session && !legacyComposer && devinNativeSubmission(thread, true, true);
    const control = thread && !legacy && devinSessionHandle(thread);
    const legacyTransport = legacy?.tryGetAcpSingleton?.('acpTransport');
    const requestMethod = typeof control?.respondToClientRequest === 'function'
      ? pageMethod(control, 'respondToClientRequest') : pageMethod(control?.connection, 'send');
    const send = legacyComposer?.props ? pageMethod(legacyComposer.props, 'handleSend')
      : sharedComposer?.props ? pageMethod(sharedComposer.props, 'onSubmit')
        : { status: 'degraded', reason: 'native_composer_not_observed' };
    return {
      list_sessions: legacy ? pageMethod(legacy.acpStore, 'getState') : pageMethod(native, 'listedSessions'),
      read_history: legacy ? pageMethod(legacy, 'getAllMessages') : pageMethod(native?.sharedAcpEngine, 'peekSession'),
      create_session: pageMethod(native, 'tryGetAcpSingleton'),
      send,
      queue: legacyComposer?.props ? pageMethod(legacyComposer.props, 'handleSend') : pageMethod(sharedComposer?.props, 'onEnqueue'),
      cancel: legacy ? (session?.providerId === 'devin-cli' && typeof devinLegacyCancelSender(legacy, session.providerId) === 'function'
        ? { status: 'supported', reason: 'native_interface_present' }
        : { status: 'degraded', reason: 'native_interface_not_observed' }) : pageMethod(control?.connection, 'send'),
      approve: legacy ? pageMethod(legacyTransport, 'respond') : requestMethod,
      question: legacy ? pageMethod(legacyTransport, 'respond') : requestMethod,
      read_settings: pageMethod(native, 'sessionConfigOptions'),
    };
  };
