  const DEVIN_MODEL = /^(SWE|GPT|Claude|Gemini|GLM|Kimi|Fusion|Ultra|Normal|Lite|Fast)\b/;

  const devinCloudPickerProps = () => devinSurface() && codexFiberProps(devinModelButton(false), 40)
    .find(p => p.menu?.enabledModes && typeof p.onCapabilityChange === 'function');

  const devinCloudModels = p => [...p.menu.enabledModes].filter(id => id !== 'fast' && !p.menu.planLockedModes.has(id))
    .map(id => ({ id, label: id.startsWith('swe-2-') ? id.replace('swe-2-', 'SWE-2 ').split('-').join(' ').replace(/\b(medium|high|max|lightning)\b/g, word => word[0].toUpperCase() + word.slice(1)) : id[0].toUpperCase() + id.slice(1),
      checked: p.menu.selection.kind === 'mode' && p.menu.selection.mode === id }));

  const devinModelButton = (reveal = true) => {
    if (reveal) revealDevinComposer();
    const buttons = [...doc.querySelectorAll('button')].filter(e => vis(e) && !e.closest('.space-y-2'));
    const model = buttons.find(e => codexFiberProps(e, 40).some(p => p.visibleModelConfigs && typeof p.onModelSelect === 'function'));
    if (model) return model;
    return buttons.find(e => {
      // The compact picker exposes its model through aria-label instead of text.
      const text = (e.getAttribute('aria-label') || e.textContent || '').replace(/\s+/g, ' ').trim();
      if (!DEVIN_MODEL.test(text) || text.length >= 50) return false;
      return true;
    });
  };

  const devinModelMenu = () => [...doc.querySelectorAll('div')].find(e => {
    if (!vis(e) || (e.innerText || '').length >= 2500) return false;
    const lines = (e.innerText || '').split('\n').map(line => line.trim());
    return lines.some(line => nativeLabel(line, 'Recently Used') || line === 'Recommended') && lines.some(line => nativeLabel(line, 'See more'));
  });

  const devinAcpModelItems = (id = '') => {
    const options = session => session?.configOptions?.find(option => option.category === 'model')?.options;
    const models = id ? options(devinSessionRecord(id))
      : devinSessions().filter(session => session.providerId === 'devin-cli').map(options).find(rows => rows?.length);
    return models?.flatMap(group => group.options || [group]).map(option => ({
      id: option.value, label: option.name, efforts: [], source: '原生 ACP 会话模型选项；型号包含其原生强度，金额未知',
    }));
  };

  const pickDevinModel = async label => {
    const cloud = devinCloudPickerProps();
    if (cloud) {
      const row = devinCloudModels(cloud).find(row => row.label === label);
      if (!row) return false;
      await cloud.onCapabilityChange(row.id);
      return true;
    }
    const p = devinPickerProps();
    if (!p) return false;
    const c = devinModelChoices(p).get(label);
    if (!c) return false;
    await p.onModelSelect(c);
    return true;
  };

  const devinPickerProps = (readOnly = false) => {
    const button = devinSurface() && devinModelButton(!readOnly);
    const props = button ? codexFiberProps(button, 40).find(p => p.visibleModelConfigs && p.onModelSelect) : null;
    if (!props || remoteContext?.app !== 'devin' || !remoteContext.threadId) return props;
    const session = devinSessionRecord(remoteContext.threadId), model = session?.configOptions?.find(option => option.category === 'model');
    if (!model) return null;
    return { ...props, selectedModels: [model.currentValue], onModelSelect: async config => {
      return devinSend(session.providerId,
        { method: 'session/set_config_option', params: { sessionId: session.sessionId, configId: model.id, value: config.modelUid } });
    } };
  };

  const devinConfigs = (p, visibleOnly) => visibleOnly
    ? [...new Map((p?.visibleModelConfigs || []).map(c => [c.modelUid, c])).values()]
    : [...new Map([...(p?.visibleModelConfigs || []), ...(p?.modelSorts || []).flatMap(s => (s.groups || []).flatMap(g => g.options || []))].map(c => [c.modelUid, c])).values()];

  const devinModelChoices = p => {
    const choices = new Map();
    for (const c of devinConfigs(p, true)) {
      if (c.disabled || !c.label) continue;
      const fusion = c.familyUid === 'fusion';
      const label = fusion ? 'Fusion' : c.familyLabel || c.label;
      if (!fusion && (!DEVIN_MODEL.test(c.label) || !c.isDefaultModelInFamily && c.displayOption !== 'model-router')) continue;
      if (!choices.has(label) || fusion && c.isDefaultModelInFamily) choices.set(label, c);
    }
    return choices;
  };

  const devinSelectedModel = p => devinConfigs(p).find(c => p.selectedModels?.includes(c.modelUid));

  const devinPricing = (config = devinSelectedModel(devinPickerProps()), picker = devinPickerProps()) => {
    if (!config) return null;
    const tag = picker?.getCostTag?.(config);
    const costs = (config.costs || []).map(({ label, value, denominator, info, unit, fuzzy }) => ({ label, value, denominator, info, unit, fuzzy }));
    if (!costs.length && !tag?.label) return null;
    return { costs, tag: tag?.label || '', tooltip: typeof tag?.tooltip === 'string' ? tag.tooltip : '',
      ...(config.modelCost?.type === 'credit' && /^[\d.]+x\s*$/.test(tag?.label || '') ? { creditMultiplier: config.modelCost.multiplier } : {}) };
  };

  const devinVariants = (part, includePricing = false, p = devinPickerProps()) => {
    const current = devinSelectedModel(p);
    if (!current) return [];
    const key = part === 'lead' ? 'Lead' : part === 'sidekick' ? 'Sidekick' : part === 'fast' ? 'Fast Mode' : current.familyMetadata?.['Reasoning Effort'] ? 'Reasoning Effort' : 'Effort';
    return devinConfigs(p).filter(c => !c.disabled && c.familyUid === current.familyUid && c.familyMetadata?.[key] && Object.entries(current.familyMetadata || {}).every(([k, v]) => k === key || (c.familyMetadata?.[k]?.name === v.name && c.familyMetadata?.[k]?.order === v.order))).map(c => ({ config: c, label: c.familyMetadata[key].name, checked: c.modelUid === current.modelUid, order: c.familyMetadata[key].order, ...(includePricing ? { pricing: devinPricing(c, p) } : {}) }));
  };

  const devinLegacyFast = id => {
    if (!id || !devinLegacy()) return null;
    const session = devinSessionRecord(id);
    if (session?.providerId !== 'devin-cli') return null;
    if (activeThread() !== id) throw new Error('Devin 会话已切换，请重新读取 Fast 设置');
    const configs = session.configOptions.filter(option => option.category === 'model');
    if (configs.length !== 1) return { rows: [] };
    const config = configs[0];
    const options = new Set(config.options.flatMap(group => group.options || [group]).map(option => option.value));
    const picker = { ...devinPickerProps(true), selectedModels: [config.currentValue] };
    const rows = devinVariants('fast', false, picker).filter(row => options.has(row.config.modelUid));
    return { session, config, rows };
  };
