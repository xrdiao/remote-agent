  const pageMethod = (owner, method) => owner == null
    ? { status: 'degraded', reason: 'native_interface_not_observed' }
    : typeof owner[method] === 'function' ? { status: 'supported', reason: 'native_interface_present' }
      : { status: 'unsupported', reason: 'native_interface_missing', interface: method };
  const degradedRendererActions = reason => Object.fromEntries([
    'list_sessions', 'read_history', 'create_session', 'send', 'cancel', 'approve', 'question',
    'read_settings', 'write_settings', 'queue', 'steer', 'manage_session',
  ].map(action => [action, { status: 'degraded', reason }]));
  const rendererCompatibility = {
    cursor: inspectCursorCompatibility, devin: inspectDevinCompatibility, codex: inspectCodexCompatibility,
  };
  // Read-only metadata: no menu opening, composer reveal, focus or native actions.
  const agentCompatibility = app => {
    const p = window.vscode?.context?.configuration?.()?.product;
    const versions = {
      application: app === 'devin' ? p?.windsurfVersion || null : app === 'cursor' ? p?.cursorVersion || p?.version || null : p?.version || null,
      base: app === 'devin' || p?.cursorVersion ? p?.version || null : null,
      extension: null,
    };
    if (app === 'codex') {
      for (const el of doc.querySelectorAll('script[src], link[href]')) {
        const address = el.src || el.href || '';
        let url;
        try { url = decodeURIComponent(address); } catch { continue; }
        const folder = /openai\.chatgpt-(\d+\.\d+\.\d+[^/\\]*)/.exec(url)?.[1];
        if (folder) { versions.extension = folder.replace(/-(?:win32|linux|darwin)-[\w-]+$/, ''); break; }
      }
    }
    const input = [...doc.querySelectorAll('[contenteditable="true"]')].some(el => vis(el) && !el.closest(`.monaco-editor, ${ITEM_SEL}`));
    let options, rows = [], actions;
    try {
      const models = app === 'devin' ? devinPickerProps(true) : app === 'codex' ? codexPickerProps() : cursorPickerProps(true);
      options = app === 'devin' ? models?.visibleModelConfigs : app === 'codex' ? models?.modelOptions : models?.models;
      rows = app === 'codex' ? codexChatRows(true) : agentList();
    } catch { /* A missing menu/catalog does not conceal a detected protocol change. */ }
    try { actions = rendererCompatibility[app]?.(); }
    catch { actions = degradedRendererActions('native_interface_changed'); }
    const valid = rows.filter(row => typeof row.id === 'string' && row.id.length);
    const features = {
      input: { state: input ? 'identified' : 'pending' },
      models: { state: options?.length ? 'identified' : input ? 'unknown' : 'pending' },
      sessions: { state: rows.length ? valid.length === rows.length ? 'identified' : 'unknown' : 'pending' },
    };
    return { versions, state: 'checked', features, actions };
  };
