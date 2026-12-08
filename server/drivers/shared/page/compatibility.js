  const pageMethod = (owner, method) => owner == null
    ? { status: 'degraded', reason: 'native_interface_not_observed' }
    : typeof owner[method] === 'function' ? { status: 'supported', reason: 'native_interface_present' }
      : { status: 'unsupported', reason: 'native_interface_missing', interface: method };
  const degradedRendererActions = reason => Object.fromEntries([
    'list_sessions', 'read_history', 'create_session', 'send', 'cancel', 'approve', 'question',
    'read_settings', 'write_settings', 'queue', 'steer', 'manage_session',
  ].map(action => [action, { status: 'degraded', reason }]));
  const rendererCompatibility = {
    ...(typeof inspectCursorCompatibility === 'function' && { cursor: inspectCursorCompatibility }),
    ...(typeof inspectDevinCompatibility === 'function' && { devin: inspectDevinCompatibility }),
  };
  // Read-only metadata: no menu opening, composer reveal, focus or native actions.
  const agentCompatibility = app => {
    const p = window.vscode?.context?.configuration?.()?.product;
    const versions = {
      application: rendererUses(app, 'tabbed-session') ? p?.windsurfVersion || null : rendererUses(app, 'editor-service') ? p?.cursorVersion || p?.version || null : p?.version || null,
      base: rendererUses(app, 'tabbed-session') || p?.cursorVersion ? p?.version || null : null,
      extension: null,
    };

    const input = [...doc.querySelectorAll('[contenteditable="true"]')].some(el => vis(el) && !el.closest(`.monaco-editor, ${ITEM_SEL}`));
    let options, rows = [], actions;
    try {
      const models = rendererUses(app, 'tabbed-session') ? devinPickerProps(true) : editorPickerProps(true);
      options = rendererUses(app, 'tabbed-session') ? models?.visibleModelConfigs : models?.models;
      rows = agentList();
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
