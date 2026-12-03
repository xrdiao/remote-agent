  const cursorPickerProps = (readOnly = false) => {
    const btn = modelButton(readOnly);
    if (!btn) return null;
    const props = codexFiberProps(btn, 90).find(p => Array.isArray(p.models) && p.models.some(model => typeof model?.name === 'string')
      && Array.isArray(p.selections || p.initialSelections) && typeof p.onSelectionChange === 'function') || null;
    if (!props || remoteContext?.app !== 'cursor') return props;
    const services = cursorSessionServices(), handle = services?.data.getHandleIfLoaded(remoteContext.threadId), service = services?.composer.composerChatService._modelConfigService;
    if (!handle || !service) return null;
    return { ...props, selections: service.getSelectedModelsForComposer(handle),
      onSelectionChange: selectedModels => service.setModelConfigForComposer(handle, nativeValue({ selectedModels })) };
  };

  const cursorModelRows = picker => {
    const selected = picker.selections || picker.initialSelections || [];
    const visible = new Set([...(picker.defaultVisibleModelIds || picker.models.filter(model => model.defaultOn).map(model => model.name)),
      ...(picker.additionalVisibleModelIds || []), ...selected.map(selection => selection.modelId)]);
    return picker.models.filter(model => visible.has(model.name) || model.id && visible.has(model.id)).map(model => ({ id: model.name,
      label: model.clientDisplayName || model.inputboxShortModelName || model.name,
      checked: selected.some(selection => selection.modelId === model.name || model.id && selection.modelId === model.id),
      params: !!model.parameterDefinitions?.length }));
  };

  const cursorEffortRows = picker => {
    if (!picker) return [];
    const selected = (picker.selections || picker.initialSelections || [])[0];
    const model = picker.models.find(row => row.name === selected?.modelId || row.id === selected?.modelId);
    const definition = model?.parameterDefinitions?.find(row => row.id === 'reasoning_effort');
    const value = selected?.parameters?.find(row => row.id === 'reasoning_effort')?.value;
    return (definition?.parameterType?.enumParameter?.values || []).filter(row => typeof row.value === 'string' && row.value)
      .map(row => ({ id: row.value, label: row.displayName || row.value, checked: row.value === value,
        ...(row.disabled === true && { disabled: true }) }));
  };

  const cursorTaskModelRows = picker => cursorModelRows(picker).map(row => {
    const model = picker.models.find(model => model.name === row.id);
    return { ...row, ...(model.id && model.id !== row.id && { nativeId: model.id }),
      ...(model.inputboxShortModelName && { shortLabel: model.inputboxShortModelName }),
      ...(model.disabled === true && { disabled: true }) };
  });

  const cursorSettingChoice = (items, value, normalize) => {
    if (!value) return null;
    const matching = (keys, keyOf) => items.filter(row => keys.some(key => row[key] && keyOf(row[key]) === keyOf(value)));
    const ids = keyOf => matching(['id', 'nativeId'], keyOf);
    const labels = keyOf => matching(['label', 'shortLabel'], keyOf);
    const exact = input => input;
    const byId = ids(exact), byLabel = labels(exact);
    const candidates = byId.length ? byId : byLabel.length || !normalize ? byLabel : [...new Set([...ids(normalize), ...labels(normalize)])];
    return candidates.length === 1 && !candidates[0].disabled ? candidates[0] : null;
  };

  const cursorTaskPicker = id => {
    const catalog = cursorPickerProps(true), services = cursorSessionServices();
    const handle = services?.data.getHandleIfLoaded(id);
    if (!catalog || handle?.data?.composerId !== id) return null;
    const service = services.composer.composerChatService._modelConfigService;
    const selections = service?.getSelectedModelsForComposer?.(handle) ?? handle.data.modelConfig?.selectedModels;
    const model = selections?.length === 1 && catalog.models.find(row => row.name === selections[0].modelId || row.id === selections[0].modelId);
    return model ? { ...catalog, selections, model, handle, service } : null;
  };

  const cursorFastRow = () => [...doc.querySelectorAll('[role=menuitemcheckbox], [role=switch]')].find(e => vis(e) && /^Fast(?: Mode)?$/i.test(normLabel(e.innerText)));

  const fastTarget = () => { const el = cursorFastRow(); return el ? center(el) : null; };

  const clickCursorFast = () => cursorFastRow().click();
