  const cursorProjectPicker = () => {
    let el = [...doc.querySelectorAll('.aislash-editor-input[contenteditable="true"], .ui-prompt-input-editor__input[contenteditable="true"]')].find(vis);
    while (el && !Object.keys(el).some(k => k.startsWith('__reactFiber'))) el = el.parentElement;
    return el ? rendererFiberProps(el, 40).find(p => p.projectSelectorProps)?.projectSelectorProps : null;
  };

  const cursorWorkspace = id => {
    const el = [...doc.querySelectorAll('[data-glass-agent-id]')].find(e => !id || e.getAttribute('data-glass-agent-id') === id);
    const props = el && rendererFiberProps(el, 24).find(p => p.agentWorkspace);
    const uri = props?.agentWorkspace.workspaceIdentifier?.uri || (!id && cursorProjectPicker()?.selectedTarget?.id?.uri);
    return uri?.scheme === 'file' ? { root: uriFilePath(uri), host: '' } : null;
  };

  const cursorSessionRunning = (thread, data = cursorSessionServices()?.data.getComposerDataIfLoaded(thread), fallback = false) => {
    // The provider's focused state is presentation state, not a stopped generation.
    if (data?.composerId === thread && ['generating', 'completed', 'aborted'].includes(data.status))
      return data.status === 'generating' && !cursorImageCompletionAt(thread, data);
    return !!window.__SSG_COMPOSER_PROVIDER__?.getStates?.().some(row => row.id === thread && row.state === 'generating') || fallback;
  };

  const cursorEmptyIdle = thread => {
    if (!thread) return null;
    const services = cursorSessionServices(), data = services?.data.getComposerDataIfLoaded(thread);
    if (data?.composerId !== thread || data.status !== 'none' || data.isArchived || data.chatGenerationUUID
        || !Array.isArray(data.fullConversationHeadersOnly) || data.fullConversationHeadersOnly.length !== 0) return null;
    const workspace = services.composer.composerChatService._workspaceContextService.getWorkspace();
    const uri = cursorSessionWorkspaceUris(data, null, workspace)?.[0];
    return uri?.scheme === 'file' ? { workspace: uriFilePath(uri), host: '' } : null;
  };

  const cursorChatReady = id => {
    if (activeThread() !== id) return false;
    const data = cursorSessionServices()?.data.getComposerDataIfLoaded(id);
    const panel = findPanel();
    return !!data?.hasLoaded && (!data.fullConversationHeadersOnly?.length || !!panel && topItems(panel).length > 0);
  };
