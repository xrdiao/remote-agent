  const codexModelButton = () => [...doc.querySelectorAll('[data-composer-navigation-target="reasoning"]')].find(vis);
  const codexModelName = () => {
    const cp = codexPickerProps();
    if (cp) {
      const sel = (cp.modelOptions || []).find(o => o.model?.id === cp.model)?.model;
      const eff = cp.reasoningEffort;
      const pretty = eff ? eff[0].toUpperCase() + eff.slice(1) : '';
      if (sel) {
        const base = String(sel.displayName || sel.id).replace(/-/g, ' ');
        return pretty ? `${base} · ${pretty}` : base;
      }
    }
    const name = [...doc.querySelectorAll('[class*="ModelPickerTriggerModelText"]')].find(vis)?.textContent?.trim();
    if (!name) return null;
    const effort = [...doc.querySelectorAll('[data-selected-reasoning-effort]')].find(vis)?.getAttribute('data-selected-reasoning-effort') || '';
    const pretty = effort.split(/[\s-]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
    return pretty ? `${name} · ${pretty}` : name;
  };
  const modelButton = (readOnly = false) => {
    const codex = codexModelButton();
    if (codex && vis(codex)) return codex;
    const composer = pickComposer([...doc.querySelectorAll(COMPOSER)].filter(e => vis(e) && !e.closest(ITEM_SEL)));
    const toolbar = composer?.closest('.ai-input-full-input-box') || composer?.parentElement?.closest('.ui-prompt-input');
    const known = [...(toolbar || doc).querySelectorAll('.ui-model-picker__trigger, .vscode-model-picker__trigger, .composer-unified-dropdown-model')].filter(vis).at(-1);
    if (known) return known;
    // Model sits in the prompt toolbar, on the opposite side from voice / send.
    // Status chips such as "commit" live outside that toolbar and must not match.
    const bar = toolbar?.querySelector('.ui-prompt-input-toolbar') || doc.querySelector('.ui-prompt-input-toolbar');
    if (!bar) return devinModelButton(!readOnly);
    const right = bar.querySelector('.ui-prompt-input-toolbar__right');
    const STATUS = /^(commit|committing|generating|applying|reading|searching|running|planning|thinking|working|editing|indexing)\b/i;
    const cand = [...bar.querySelectorAll('button, [role=button]')].filter(e => {
      if (!vis(e) || (right && right.contains(e))) return false;
      const text = (e.innerText || '').replace(/\s+/g, ' ').trim();
      return text && !STATUS.test(text);
    });
    return cand.find(e => e.getAttribute('aria-haspopup') === 'menu') || cand[0] || devinModelButton(!readOnly);
  };
  const powerProps = () => codexModelButton()
    ? codexFiberProps(modelButton(), 96).find(p => p.powerSelections && typeof p.onSelectPower === 'function' && typeof p.onCommitPower === 'function')
    : null;
  // Current Codex exposes an asynchronous, host-scoped RPC client. Keep model
  // management on that client and verify the exact native conversation again
  // after every read or write; UI picker props alone do not own background tabs.
  const codexPickerProps = () => {
    const trg = codexModelButton();
    const props = trg ? codexFiberProps(trg, 70).find(p => p.modelOptions && p.onSelectModelOption) : null;
    if (remoteContext?.app !== 'codex' || !remoteContext.threadId) return props;
    const host = remoteContext.host || 'local', thread = remoteContext.threadId;
    const manager = codexNativeManager(), projection = codexThreadProjection(thread, host);
    const conversation = manager?.getConversation(thread);
    if (!conversation && (projection?.summary?.conversationId !== thread || projection.summary.hostId !== host)) return null;
    const settings = conversation?.latestThreadSettings || projection?.latestThreadSettings || {};
    const modelId = settings.model || conversation?.latestModel;
    const visible = codexVisibleThread() === thread ? props : null;
    const models = codexQueryClient()?.getQueryCache().getAll().find(query => query.queryKey[0] === 'models' && query.queryKey[2] === host)?.state.data?.data || [];
    const model = models.find(model => (model.model || model.id) === modelId);
    return { ...visible, modelOptions: models.map(model => ({ model })), model: modelId,
      reasoningEffort: settings.effort ?? conversation?.latestReasoningEffort ?? model?.defaultReasoningEffort,
      onSelectModel: (model, effort) => codexSetNativeModel(thread, { model, effort }),
      onSelectComplete: undefined,
      selectionMode: visible?.selectionMode || 'custom' };
  };
  const normKey = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  // Prop-based model list: no visible menu is opened. Returns null when only the DOM path can answer.
  const agentModelName = () => {
    if (remoteContext?.app === 'devin' || devinSurface() && activeThread()) return devinSessionModel()?.name || null;
    const cloud = devinCloudPickerProps();
    if (cloud) return devinCloudModels(cloud).find(row => row.checked)?.label || null;
    const codex = codexModelName();
    if (codex) return codex;
    const cp = devinSurface() ? null : cursorPickerProps();
    if (cp) {
      const sel = (cp.selections || cp.initialSelections || [])[0];
      const model = cp.models.find(m => m.name === sel?.modelId || m.id === sel?.modelId);
      if (model) return model.clientDisplayName || model.inputboxShortModelName || model.name;
    }
    const dp = devinPickerProps();
    const selected = dp && devinConfigs(dp).find(c => dp.selectedModels?.includes(c.modelUid));
    if (selected) return fusionConfig() ? 'Fusion' : selected.familyLabel || selected.label;
    return normLabel(modelButton()?.innerText || '').split('\n')[0].slice(0, 60) || null;
  };
  const modelItemsFast = (capabilities = false) => {
    if (capabilities) {
      if (remoteContext?.app === 'codex' && remoteContext.threadId) return (async () => {
        const owner = await codexModelOwner(remoteContext.threadId);
        const models = await codexModelCatalog(owner);
        return models.filter(model => !model.hidden).map(model => ({
          id: model.model || model.id, label: (model.displayName || model.model || model.id).replace(/-/g, ' '),
          efforts: (model.supportedReasoningEfforts || []).map(effort => ({ label: effort.reasoningEffort, description: effort.description || '' })),
        }));
      })();
      if (remoteContext?.app === 'devin') {
        const models = devinAcpModelItems(remoteContext.threadId);
        if (models?.length) return models;
        if (remoteContext.threadId) throw new Error('该原生 Devin 会话尚未提供模型配置');
      }
      const codex = codexPickerProps();
      if (codex) return (codex.modelOptions || []).filter(option => !option.disabled && !option.model?.hidden).map(option => ({
        id: option.model.id, label: (option.model.displayName || option.model.id).replace(/-/g, ' '),
        efforts: (option.model.supportedReasoningEfforts || []).map(effort => ({ label: effort.reasoningEffort, description: effort.description || '' })),
      }));
      const cursor = !devinSurface() && cursorPickerProps(true);
      if (cursor) return cursorModelRows(cursor).map(item => {
        const model = cursor.models.find(value => value.name === item.id);
        const values = model?.parameterDefinitions?.find(value => value.id === 'reasoning_effort')?.parameterType?.enumParameter?.values || [];
        return { id: item.id, label: item.label, checked: item.checked, pricing: item.pricing,
          efforts: values.filter(value => value.displayName).map(value => ({ label: value.displayName })) };
      });
      const devin = devinSurface() && devinPickerProps(true);
      if (devin) return devinConfigs(devin, true).filter(config => !config.disabled && (config.isDefaultModelInFamily || config.displayOption === 'model-router'))
        .map(config => ({ id: config.modelUid, family: config.familyUid, label: config.familyLabel || config.label, pricing: devinPricing(config),
          efforts: devinConfigs(devin).filter(value => !value.disabled && value.familyUid === config.familyUid)
            .flatMap(value => { const effort = value.familyMetadata?.['Reasoning Effort'] || value.familyMetadata?.Effort; return effort ? [{ label: effort.name, pricing: devinPricing(value) }] : []; }) }));
      if (remoteContext?.app === 'devin' || devinSurface()) return devinAcpModelItems();
    }
    if (remoteContext?.app === 'cursor') {
      const picker = cursorPickerProps(true);
      return picker ? cursorModelRows(picker) : null;
    }
    if (remoteContext?.app === 'codex' || codexModelButton()) {
      const items = MENU_ITEMS.model();
      return items.length ? items : null;
    }
    if (devinSurface()) {
      const cloud = devinCloudPickerProps();
      if (cloud) return devinCloudModels(cloud);
      const p = devinPickerProps();
      if (!p) return null;
      const selected = devinSelectedModel(p);
      const rows = [...devinModelChoices(p)].map(([label, c]) => ({ label,
        checked: !!selected && (selected.modelUid === c.modelUid || !!c.familyUid && selected.familyUid === c.familyUid) }));
      return rows.length ? rows : null;
    }
    return null;
  };
  const pickCodexModel = label => {
    const p = codexPickerProps();
    if (!p) return false;
    const want = normKey(label);
    const opt = (p.modelOptions || []).find(o => !o.disabled && normKey(o.model?.displayName || o.model?.id) === want);
    if (!opt) {
      if (/^default/.test(want)) {
        if (p.onSelectDefault) { p.onSelectDefault(); p.onSelectComplete?.(); return true; }
        try { p.onSelectModel?.('default'); return true; } catch { return false; }
      }
      return false;
    }
    const effort = opt.model.supportedReasoningEfforts.find(x => x.reasoningEffort === p.reasoningEffort)?.reasoningEffort || opt.model.defaultReasoningEffort;
    const selected = p.onSelectModel(opt.model?.id || opt.model?.model || opt.model?.displayName, effort);
    p.onSelectComplete?.();
    return remoteContext?.app === 'codex' ? Promise.resolve(selected).then(() => true) : true;
  };
  const nativeSettingMenu = (app, id, kind) => {
    if (app === 'cursor') {
      const picker = cursorTaskPicker(id);
      if (!picker) return null;
      const { model, selections } = picker;
      const fast = model.parameterDefinitions?.some(row => row.id === 'fast')
        ? { on: selections[0].parameters?.some(row => row.id === 'fast' && row.value === 'true') || false } : null;
      return { model: model.clientDisplayName || model.inputboxShortModelName || model.name, modelId: model.name, fast,
        items: kind === 'model' ? cursorTaskModelRows(picker) : cursorEffortRows(picker) };
    }

    const session = devinSessionRecord(id), config = session?.configOptions?.find(row => row.category === 'model');
    const models = devinAcpModelItems(id), provider = devinSessionRecord(activeThread())?.providerId;
    const catalog = provider && provider === session?.providerId ? devinPickerProps(true) : null;
    const selected = models?.find(row => row.id === config?.currentValue);
    if (!selected) return null;
    // The workspace picker supplies metadata only. ACP owns the selected variant.
    const picker = { ...catalog, selectedModels: [selected.id] };
    const native = new Map(devinConfigs(picker).map(row => [row.modelUid, row]));
    const fastRows = devinVariants('fast', false, picker);
    const fast = fastRows.length > 1 ? { on: fastRows.find(row => row.checked)?.order === 1 } : null;
    const items = kind === 'model'
      ? models.map(row => {
        const option = native.get(row.id), pricing = catalog && option && devinPricing(option, catalog);
        return { id: row.id, label: row.label, checked: row.id === selected.id,
          ...(option?.disabled ? { disabled: true } : {}), ...(pricing ? { pricing } : {}) };
      })
      : devinVariants('effort', true, picker).sort((a, b) => a.order - b.order)
        .map(({ label, checked, pricing }) => ({ label, checked, ...(pricing ? { pricing } : {}) }));
    if (kind === 'effort' && !items.some(row => row.checked)) return null;
    return { model: selected.label, fast, items };
  };
  const effortItems = (includePricing = false, includeHidden = false) => {
    const codex = codexPickerProps();
    if (codex) {
      const visible = codex.modelOptions.find(o => o.model.id === codex.model)?.model.supportedReasoningEfforts || [];
      const host = codexCurrentProject().host || 'local';
      const models = includeHidden ? codexQueryClient()?.getQueryCache().getAll().find(q => q.queryKey[0] === 'models' && q.queryKey[2] === host)?.state.data?.data || [] : [];
      const supported = models.find(m => m.id === codex.model)?.supportedReasoningEfforts || [];
      const choices = [...visible];
      if (supported.some(x => x.reasoningEffort === 'max') && !choices.some(x => x.reasoningEffort === 'max')) choices.push({ reasoningEffort: 'max' });
      return choices
        .map(x => ({ label: x.reasoningEffort, checked: x.reasoningEffort === codex.reasoningEffort }));
    }
    const p = powerProps();
    if (p) return p.powerSelections.filter(x => !x.isLocked).map(x => ({ label: x.reasoningEffort, checked: x.reasoningEffort === p.selectedPowerSelection?.reasoningEffort }));
    const cp = devinSurface() ? null : cursorPickerProps();
    const cursorRows = cursorEffortRows(cp);
    if (cursorRows.length) return cursorRows;
    return devinVariants('effort', includePricing).sort((a, b) => a.order - b.order).map(({ label, checked, pricing }) => ({ label, checked, ...(pricing ? { pricing } : {}) }));
  };
  const effortName = () => remoteContext?.app === 'devin' || devinSurface() && activeThread() ? null : effortItems().find(x => x.checked)?.label || (doc.querySelector('.vscode-model-picker__trigger') ? /\b(Low|Medium|High|Max|Extra High|Ultra)(?: Fast)?$/i.exec(normLabel(modelButton()?.innerText))?.[1] || 'Effort' : null);
  const pickEffort = label => {
    const codex = codexPickerProps();
    if (codex) {
      const model = codex.modelOptions.find(o => o.model.id === codex.model)?.model;
      if (!model?.supportedReasoningEfforts.some(x => x.reasoningEffort === label)
        && !(label === 'max' && effortItems(false, true).some(x => x.label === label))) return false;
      const selected = codex.onSelectModel(codex.model, label);
      codex.onSelectComplete?.();
      return remoteContext?.app === 'codex' ? Promise.resolve(selected).then(() => true) : true;
    }
    if (remoteContext?.app === 'cursor') {
      const props = cursorPickerProps(true), selections = props.selections, selected = selections[0];
      const model = props.models.find(model => model.name === selected.modelId || model.id === selected.modelId);
      const value = model?.parameterDefinitions?.find(definition => definition.id === 'reasoning_effort')?.parameterType?.enumParameter?.values.find(value => value.displayName === label);
      if (!value) return false;
      const parameters = [...(selected.parameters || []).filter(parameter => parameter.id !== 'reasoning_effort'), { id: 'reasoning_effort', value: value.value }];
      props.onSelectionChange([{ ...selected, parameters }, ...selections.slice(1)]);
      return true;
    }
    const p = powerProps();
    if (p) {
      const item = p.powerSelections.find(x => !x.isLocked && x.reasoningEffort === label);
      if (!item) return false;
      const previous = p.selectedPowerSelection;
      p.onSelectPower(item);
      p.onCommitPower(item, previous);
      p.onSelectComplete?.();
      return true;
    }
    const row = devinVariants('effort').find(x => x.label === label);
    if (!row) return false;
    const selected = setDevinWindowSetting({ picker: devinPickerProps() }, row.config);
    return remoteContext?.app === 'devin' ? Promise.resolve(selected).then(() => true) : true;
  };
  const effortTrigger = () => {
    const el = [...doc.querySelectorAll('[role=menuitem], .ui-menu__row')].find(e => vis(e) && /^Effort\b/.test(normLabel(e.innerText)));
    return el ? center(el) : null;
  };
  const closeCodexMenu = () => {
    if (codexRecentPoint()?.open) { codexRecentPoint(false); return true; }
    const el = [...doc.querySelectorAll('button[aria-expanded=true][aria-haspopup=menu]')].find(vis);
    if (el) {
      el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse', ctrlKey: false }));
      if (el.getAttribute('aria-expanded') === 'true') el.click();
    }
    return !!el;
  };
  const closeModelMenu = () => {
    const el = modelButton();
    if (el?.getAttribute('aria-expanded') !== 'true') return false;
    el.click();
    return true;
  };
  const codexSpeedPicker = () => {
    const button = codexModelButton();
    return button ? codexFiberProps(button, 96).find(p => Array.isArray(p.serviceTierOptions) && typeof p.onSelectServiceTier === 'function') : null;
  };
  const fastProps = () => {
    const props = codexSpeedPicker();
    if (remoteContext?.app !== 'codex') return props;
    const thread = remoteContext.threadId, host = remoteContext.host || 'local';
    const manager = codexNativeManager(), projection = codexThreadProjection(thread, host);
    const conversation = manager?.getConversation(thread);
    if (!conversation && (projection?.summary?.conversationId !== thread || projection.summary.hostId !== host)) return null;
    const settings = conversation?.latestThreadSettings || projection?.latestThreadSettings || {};
    const picker = codexPickerProps(), model = picker?.modelOptions.find(option => option.model.id === picker.model)?.model;
    return { ...(codexVisibleThread() === thread ? props : null), serviceTierOptions: [{ value: null }, ...(model?.serviceTiers || []).map(tier => ({ value: tier.id, iconKind: tier.id === 'priority' ? 'fast' : '', description: { defaultMessage: tier.description } }))],
      selectedServiceTier: settings.serviceTier === 'default' ? null : settings.serviceTier ?? null,
      onSelectServiceTier: async serviceTier => {
        const result = await nativeSessionAction('codex', thread, 'modelSettings', { serviceTier });
        if ((result.serviceTier === 'default' ? null : result.serviceTier ?? null) !== serviceTier)
          throw new Error('Codex 原生速度设置回执未确认');
        return true;
      } };
  };
  const fastInfo = (id = '') => {
    const native = devinLegacyFast(id);
    if (native) {
      const current = native.rows.find(row => row.checked);
      return current && native.rows.some(row => (row.order === 1) !== (current.order === 1))
        ? { on: current.order === 1 } : null;
    }
    const p = fastProps();
    if (p) {
      const fast = p.serviceTierOptions.find(x => x.iconKind === 'fast');
      return fast ? { on: p.selectedServiceTier === fast.value, description: fast.description?.defaultMessage || '' } : null;
    }
    const cp = devinSurface() ? null : cursorPickerProps();
    if (cp) {
      const sel = (cp.selections || cp.initialSelections || [])[0];
      const model = cp.models.find(m => m.name === sel?.modelId || m.id === sel?.modelId);
      if (model?.parameterDefinitions?.some(d => d.id === 'fast')) return { on: sel.parameters?.find(p => p.id === 'fast')?.value === 'true' };
    }
    const rows = devinVariants('fast');
    if (rows.length > 1) return { on: rows.find(x => x.checked)?.order === 1 };
    const el = cursorFastRow();
    return el ? { on: el.getAttribute('aria-checked') === 'true' } : null;
  };
  const pickFast = (on, id = '') => {
    const native = devinLegacyFast(id);
    if (native) {
      const { session, config, rows } = native;
      const target = rows.filter(row => (row.order === 1) === on);
      if (!rows.some(row => row.checked) || target.length !== 1)
        throw new Error('当前 Devin 会话没有对应的原生 Fast 设置');
      if (target[0].checked) return true;
      return changeDevinModelOption(session.providerId, id, config.id, target[0].config.modelUid).then(() => true);
    }
    if (remoteContext?.app === 'cursor') {
      const props = cursorPickerProps(true), selections = props?.selections, selected = selections?.[0];
      const model = props?.models.find(model => model.name === selected?.modelId || model.id === selected?.modelId);
      if (!model?.parameterDefinitions?.some(definition => definition.id === 'fast')) return false;
      const parameters = [...(selected.parameters || []).filter(parameter => parameter.id !== 'fast'), { id: 'fast', value: String(on) }];
      props.onSelectionChange([{ ...selected, parameters }, ...selections.slice(1)]);
      return true;
    }

    const p = fastProps();
    if (p) {
      const option = p.serviceTierOptions.find(x => on ? x.iconKind === 'fast' : x.value == null);
      if (!option) return false;
      const selected = p.onSelectServiceTier(option.value);
      return remoteContext?.app === 'codex' ? Promise.resolve(selected).then(() => true) : true;
    }
    const row = devinVariants('fast').find(x => (x.order === 1) === on);
    if (!row) return false;
    const selected = setDevinWindowSetting({ picker: devinPickerProps() }, row.config);
    return remoteContext?.app === 'devin' ? Promise.resolve(selected).then(() => true) : true;
  };
  const normLabel = s => (s || '').replace(/[\u200b\u200c\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  // Fusion is a lead + sidekick pairing. The detail panel only exists while that model menu is open.
  const fusionPanel = () => [...doc.querySelectorAll('div')].find(e => {
    if (!vis(e)) return false;
    const t = e.innerText || '';
    const b = e.getBoundingClientRect();
    return b.width > 200 && b.width < 520 && t.includes('Lead') && t.includes('Sidekick') && t.includes('Fast Mode') && t.length < 900;
  });
  const fusionLine = el => normLabel((el?.innerText || '').split('\n')[0]).slice(0, 60);
  const fusionConfig = (includePricing = false) => {
    const current = devinSelectedModel(devinPickerProps());
    if (current?.familyUid === 'fusion') {
      const m = current.familyMetadata;
      return { lead: m.Lead.name, effort: m.Effort.name, sidekick: m.Sidekick.name, fast: m['Fast Mode']?.order === 1, fastSupported: devinVariants('fast').some(x => x.order === 1), ...(includePricing ? { pricing: devinPricing(current) } : {}) };
    }
    if (remoteContext?.app === 'devin') return null;
    const panel = fusionPanel();
    if (!panel) return null;
    const boxes = [...panel.querySelectorAll('[role=combobox]')].filter(vis);
    if (boxes.length < 3) return null;
    const sw = panel.querySelector('[role=switch]');
    return { lead: fusionLine(boxes[0]), effort: fusionLine(boxes[1]), sidekick: fusionLine(boxes[2]), fast: sw?.getAttribute('aria-checked') === 'true', fastSupported: !!sw && sw.getAttribute('aria-disabled') !== 'true' && !sw.disabled };
  };
  const clickFusionCombo = part => {
    const panel = fusionPanel();
    const boxes = panel ? [...panel.querySelectorAll('[role=combobox]')].filter(vis) : [];
    const i = part === 'lead' ? 0 : part === 'effort' ? 1 : part === 'sidekick' ? 2 : -1;
    const el = boxes[i];
    if (!el) return false;
    el.click();
    return true;
  };
  const clickFusionFast = () => {
    const sw = fusionPanel()?.querySelector('[role=switch]');
    if (!sw) return false;
    sw.click();
    return true;
  };
  const fusionOptionItems = () => {
    const seen = new Set();
    const items = [];
    for (const el of doc.querySelectorAll('[role=option]')) {
      if (!vis(el)) continue;
      const label = fusionLine(el);
      if (!label || label.length > 60 || seen.has(label)) continue;
      seen.add(label);
      items.push({ label, checked: el.getAttribute('aria-selected') === 'true' });
    }
    return items;
  };
  const fusionOptionTarget = label => {
    const want = normLabel(label);
    const el = [...doc.querySelectorAll('[role=option]')].find(e => vis(e) && fusionLine(e) === want);
    if (!el) return null;
    el.scrollIntoView({ block: 'nearest' });
    return center(el);
  };
