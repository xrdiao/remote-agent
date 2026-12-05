  const cursorProjectPicker = () => {
    let el = [...doc.querySelectorAll('.aislash-editor-input[contenteditable="true"], .ui-prompt-input-editor__input[contenteditable="true"]')].find(vis);
    while (el && !Object.keys(el).some(k => k.startsWith('__reactFiber'))) el = el.parentElement;
    return el ? codexFiberProps(el, 40).find(p => p.projectSelectorProps)?.projectSelectorProps : null;
  };

  const cursorSelectProject = (root, host = '', newWorkspace = false) => {
    if (newWorkspace) return cursorSessionServices().nativeHost.openWindow([
      { workspaceUri: { $mid: 1, ...localFileUri(root), query: '', fragment: '' } },
    ], { forceNewWindow: true, cursorForceNewWindow: true });
    const picker = cursorProjectPicker();
    const row = picker?.recentProjects?.find(p => {
      const uri = p.workspaceIdentifier?.uri;
      return samePath(uri?.scheme === 'file' ? uriFilePath(uri) : uri?.path, root, !host) && (uri.scheme === 'file' ? '' : uri.authority.replace(/^ssh-remote\+/, '')) === host;
    });
    if (!row) return false;
    picker.onSelectTarget({ type: 'workspace', id: row.workspaceIdentifier, displayName: row.name, repoUrls: row.repoUrls });
    return true;
  };

  const cursorWorkspace = id => {
    const el = [...doc.querySelectorAll('[data-glass-agent-id]')].find(e => !id || e.getAttribute('data-glass-agent-id') === id);
    const props = el && codexFiberProps(el, 24).find(p => p.agentWorkspace);
    const uri = props?.agentWorkspace.workspaceIdentifier?.uri || (!id && cursorProjectPicker()?.selectedTarget?.id?.uri);
    return uri ? { root: uri.scheme === 'file' ? uriFilePath(uri) : uri.path, host: uri.scheme === 'file' ? '' : uri.authority.replace(/^ssh-remote\+/, '') } : null;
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
    return uri ? { workspace: uri.scheme === 'file' ? uriFilePath(uri) : uri.path,
      host: uri.scheme === 'file' ? '' : uri.authority.replace(/^ssh-remote\+/, '') } : null;
  };

  const cursorChatReady = id => {
    if (activeThread() !== id) return false;
    const data = cursorSessionServices()?.data.getComposerDataIfLoaded(id);
    const panel = findPanel();
    return !!data?.hasLoaded && (!data.fullConversationHeadersOnly?.length || !!panel && topItems(panel).length > 0);
  };
