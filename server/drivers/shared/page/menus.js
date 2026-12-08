  const modelButton = (readOnly = false) => {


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
  const normKey = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  // Prop-based model list: no visible menu is opened. Returns null when only the DOM path can answer.
  const agentModelName = () => {
    if (rendererUses(remoteContext?.app, 'tabbed-session') || tabbedSurface() && activeThread()) return devinSessionModel()?.name || null;
    const cloud = devinCloudPickerProps();
    if (cloud) return devinCloudModels(cloud).find(row => row.checked)?.label || null;


    const cp = tabbedSurface() ? null : editorPickerProps();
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

      if (rendererUses(remoteContext?.app, 'tabbed-session')) {
        const models = devinAcpModelItems(remoteContext.threadId);
        if (models?.length) return models;
        if (remoteContext.threadId) throw new Error('该原生 Devin 会话尚未提供模型配置');
      }


      const cursor = !tabbedSurface() && editorPickerProps(true);
      if (cursor) return cursorModelRows(cursor).map(item => {
        const model = cursor.models.find(value => value.name === item.id);
        const values = model?.parameterDefinitions?.find(value => value.id === 'reasoning_effort')?.parameterType?.enumParameter?.values || [];
        return { id: item.id, label: item.label, checked: item.checked, pricing: item.pricing,
          efforts: values.filter(value => value.displayName).map(value => ({ label: value.displayName })) };
      });
      const devin = tabbedSurface() && devinPickerProps(true);
      if (devin) return devinConfigs(devin, true).filter(config => !config.disabled && (config.isDefaultModelInFamily || config.displayOption === 'model-router'))
        .map(config => ({ id: config.modelUid, family: config.familyUid, label: config.familyLabel || config.label, pricing: devinPricing(config),
          efforts: devinConfigs(devin).filter(value => !value.disabled && value.familyUid === config.familyUid)
            .flatMap(value => { const effort = value.familyMetadata?.['Reasoning Effort'] || value.familyMetadata?.Effort; return effort ? [{ label: effort.name, pricing: devinPricing(value) }] : []; }) }));
      if (rendererUses(remoteContext?.app, 'tabbed-session') || tabbedSurface()) return devinAcpModelItems();
    }
    if (rendererUses(remoteContext?.app, 'editor-service')) {
      const picker = editorPickerProps(true);
      return picker ? cursorModelRows(picker) : null;
    }

    if (tabbedSurface()) {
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
  const nativeSettingMenu = (app, id, kind) => {
    if (rendererUses(app, 'editor-service')) {
      const picker = cursorTaskPicker(id);
      if (!picker) return null;
      const { model, selections } = picker;
      const fast = model.parameterDefinitions?.some(row => row.id === 'fast')
        ? { on: selections[0].parameters?.some(row => row.id === 'fast' && row.value === 'true') } : null;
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
  const effortItems = (includePricing = false) => {


    const cp = tabbedSurface() ? null : editorPickerProps();
    const cursorRows = cursorEffortRows(cp);
    if (cursorRows.length) return cursorRows;
    return devinVariants('effort', includePricing).sort((a, b) => a.order - b.order).map(({ label, checked, pricing }) => ({ label, checked, ...(pricing ? { pricing } : {}) }));
  };
  const effortName = () => rendererUses(remoteContext?.app, 'tabbed-session') || tabbedSurface() && activeThread() ? null : effortItems().find(x => x.checked)?.label || (doc.querySelector('.vscode-model-picker__trigger') ? /\b(Low|Medium|High|Max|Extra High|Ultra)(?: Fast)?$/i.exec(normLabel(modelButton()?.innerText))?.[1] || 'Effort' : null);
  const pickEffort = label => {


    if (rendererUses(remoteContext?.app, 'editor-service')) {
      const props = editorPickerProps(true), selections = props.selections, selected = selections[0];
      const model = props.models.find(model => model.name === selected.modelId || model.id === selected.modelId);
      const value = model?.parameterDefinitions?.find(definition => definition.id === 'reasoning_effort')?.parameterType?.enumParameter?.values.find(value => value.displayName === label);
      if (!value) return false;
      const parameters = [...(selected.parameters || []).filter(parameter => parameter.id !== 'reasoning_effort'), { id: 'reasoning_effort', value: value.value }];
      props.onSelectionChange([{ ...selected, parameters }, ...selections.slice(1)]);
      return true;
    }
    const row = devinVariants('effort').find(x => x.label === label);
    if (!row) return false;
    const selected = setDevinWindowSetting({ picker: devinPickerProps() }, row.config);
    return rendererUses(remoteContext?.app, 'tabbed-session') ? Promise.resolve(selected).then(() => true) : true;
  };
  const effortTrigger = () => {
    const el = [...doc.querySelectorAll('[role=menuitem], .ui-menu__row')].find(e => vis(e) && /^Effort\b/.test(normLabel(e.innerText)));
    return el ? center(el) : null;
  };
  const closeModelMenu = () => {
    const el = modelButton();
    if (el?.getAttribute('aria-expanded') !== 'true') return false;
    el.click();
    return true;
  };
  const fastInfo = (id = '') => {
    const native = devinLegacyFast(id);
    if (native) {
      const current = native.rows.find(row => row.checked);
      return current && native.rows.some(row => (row.order === 1) !== (current.order === 1))
        ? { on: current.order === 1 } : null;
    }
    const cp = tabbedSurface() ? null : editorPickerProps();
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
    if (rendererUses(remoteContext?.app, 'editor-service')) {
      const props = editorPickerProps(true), selections = props?.selections, selected = selections?.[0];
      const model = props?.models.find(model => model.name === selected?.modelId || model.id === selected?.modelId);
      if (!model?.parameterDefinitions?.some(definition => definition.id === 'fast')) return false;
      const parameters = [...(selected.parameters || []).filter(parameter => parameter.id !== 'fast'), { id: 'fast', value: String(on) }];
      props.onSelectionChange([{ ...selected, parameters }, ...selections.slice(1)]);
      return true;
    }

    const row = devinVariants('fast').find(x => (x.order === 1) === on);
    if (!row) return false;
    const selected = setDevinWindowSetting({ picker: devinPickerProps() }, row.config);
    return rendererUses(remoteContext?.app, 'tabbed-session') ? Promise.resolve(selected).then(() => true) : true;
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
    if (rendererUses(remoteContext?.app, 'tabbed-session')) return null;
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
