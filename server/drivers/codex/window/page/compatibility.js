  const inspectCodexCompatibility = () => {
    const manager = codexNativeManager();
    const client = manager || codexConnectedRpc(codexRequestHost());
    const ui = [...doc.querySelectorAll('[contenteditable="true"]')].some(el => vis(el) && !inItem(el));
    return {
      list_sessions: pageMethod(client, 'sendRequest'),
      read_history: pageMethod(client, 'getConversation'),
      create_session: { status: 'degraded', reason: 'native_creation_module_not_probed' },
      send: typeof client?.sendFollowUpMessage === 'function'
        ? pageMethod(client, 'sendFollowUpMessage')
        : { status: 'degraded', reason: ui ? 'native_composer_interface_not_probed' : 'native_composer_not_observed' },
      cancel: typeof client?.interruptConversation === 'function'
        ? pageMethod(client, 'interruptConversation') : pageMethod(client, 'interruptConversationWithOutcome'),
      approve: pageMethod(client, 'replyWithCommandExecutionApprovalDecision'),
      question: pageMethod(client, 'replyWithUserInputResponse'),
      read_settings: pageMethod(client, 'sendRequest'),
      write_settings: pageMethod(client, 'updateThreadSettingsForNextTurn'),
      manage_session: pageMethod(client, 'setThreadTitle'),
    };
  };
