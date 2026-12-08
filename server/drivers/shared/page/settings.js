  const onScreen = e => {
    const b = e.getBoundingClientRect();
    return b.width > 2 && b.height > 2 && b.bottom > 0 && b.right > 0 && b.top < innerHeight && b.left < innerWidth;
  };
  const settingsOpen = (shell = false) => {
    if (shell && devinShellSettings()) return true;
    if ([...doc.querySelectorAll('.cursor-settings-pane-outer-wrapper')].some(vis)) return true;
    if ([...doc.querySelectorAll('button, a, [role=button]')].some(e => onScreen(e) && e.getAttribute('aria-label') === 'Close Settings')) return true;
    if ([...doc.querySelectorAll('input')].some(e => onScreen(e) && /search settings/i.test(e.getAttribute('aria-label') || ''))) return true;
    return [...doc.querySelectorAll('.tab.active')].some(tab => onScreen(tab) && /settings/i.test(tab.getAttribute('aria-label') || tab.innerText || ''));
  };
  const clickSettingsButton = (shell = false) => {
    if (shell || IS_WIN && tabbedSurface()) {
      const api = rendererFiberProps(document.querySelector('#chat'), Infinity).find(props => props.vscodeAPI?.executeCommand)?.vscodeAPI;
      return api ? api.executeCommand('workbench.action.openWindsurfSettings').then(() => true) : false;
    }
    const b = [...doc.querySelectorAll('button, a, [role=button]')].find(e => onScreen(e) && /^(Settings|Open Cursor Settings|Devin Settings)$/.test(e.getAttribute('aria-label') || ''));
    if (!b) return false;
    b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    b.click();
    return true;
  };
  const clickCloseSettings = (devinThread = '') => {
    if (devinThread && devinShellSettings()) {
      if (devinLegacyState().focusedSessionId !== devinNativeId(devinThread))
        throw new Error('Devin 设置已不属于原会话');
      const api = rendererFiberProps(doc.querySelector('#chat'), Infinity).find(props => props.vscodeAPI?.executeCommand)?.vscodeAPI;
      if (!api) throw new Error('Devin 原生设置无法返回编辑器');
      return api.executeCommand('devin.agentWindow.switchToEditorMode').then(() => 'button');
    }
    const b = [...doc.querySelectorAll('button, a, [role=button]')].find(e => onScreen(e) && e.getAttribute('aria-label') === 'Close Settings');
    if (b) { b.click(); return 'button'; }
    const tab = [...doc.querySelectorAll('.tab.active')].find(e => onScreen(e) && /settings/i.test(e.getAttribute('aria-label') || ''));
    const close = tab?.querySelector('[aria-label^="Close"]');
    if (close) { close.click(); return 'button'; }
    if (tab) return 'tab';
    return '';
  };
  // Cursor 3.22's compact settings rail exposes labels via textContent; innerText comes back empty.
  const fullText = e => (e.innerText || e.textContent || '');
  const cellText = e => (e.innerText || '').trim() || (e.textContent || '').replace(/\s+/g, ' ').trim();
  const desktopSettingsLayouts = {
    __proto__: null,
    ...(typeof settingsPanel === 'function' && { cursor: { panel: settingsPanel, selector: '.cursor-settings-sidebar-nav-cell' } }),
    ...(typeof devinSettingsRoot === 'function' && { devin: { panel: devinSettingsRoot, shell: devinShellSettings, selector: 'button', scrollSections: IS_WIN } }),
  };
  const desktopSettingsData = (section = '', app = '') => {
    const layout = desktopSettingsLayouts[app];
    const cursor = layout?.shell ? null : typeof settingsPanel === 'function' ? settingsPanel() : null;
    const shell = layout?.shell?.();
    const root = cursor || shell || (typeof devinSettingsRoot === 'function' ? devinSettingsRoot() : null);
    if (!root) return { sections: [], nav: [], current: '', choices: [] };
    const mark = el => { el.dataset.remoteSetting ||= crypto.randomUUID(); return el.dataset.remoteSetting; };
    const shellRows = shell && devinShellSections(shell);
    const nav = cursor ? [...root.querySelectorAll('.cursor-settings-sidebar-nav-cell')].map(e => e.textContent.trim()).filter(name => name !== 'VS Code Settings')
      : shellRows ? shellRows.map(row => row.heading.textContent.trim()) : devinSettingsNav();
    const heading = root.querySelector('h1');
    const visible = shellRows?.filter(row => onScreen(row.heading));
    const selected = section ? visible?.find(row => row.heading.textContent.trim() === section) : visible?.[0];
    const current = cursor ? heading?.textContent.trim() || section || nav[0]
      : shellRows ? selected?.heading.textContent.trim() || '' : section || nav[0];
    const groups = cursor ? [...root.querySelectorAll('.ui-section')]
      : shellRows ? selected ? [selected.group] : [] : [...root.querySelectorAll('section')].filter(e => e.querySelector('h2')?.textContent.trim() === current);
    const selector = '[role=switch], [role=combobox], button, [role=button], input:not([type=hidden]):not([type=password]), textarea, select';
    const sections = groups.map(group => {
      const items = [];
      const controls = [...group.querySelectorAll(selector)].filter(vis).filter(e => !e.closest('[aria-hidden=true]') && (!cursor || e.closest('.ui-section') === group) && (!e.closest('[role=combobox]') || e.getAttribute('role') === 'combobox'));
      for (const el of controls) {
        if (el.type === 'checkbox' && el.parentElement.querySelector('[role=switch]')) continue;
        let row = el.closest('.ui-field-group__entry');
        if (!row) {
          row = el.parentElement;
          while (row.parentElement && row !== group && !row.innerText.trim()) row = row.parentElement;
          if (row !== group && row.innerText.trim() === el.innerText?.trim()) row = row.parentElement;
        }
        const lines = (row.innerText || '').split('\n').map(t => t.trim()).filter(Boolean);
        const label = (el.getAttribute('aria-label') || lines[0] || el.textContent.trim() || el.placeholder || '').slice(0,140);
        if (!label) continue;
        const id = mark(el), disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
        const sw = el.getAttribute('role') === 'switch' || el.type === 'checkbox';
        const field = !sw && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
        items.push({ id, label, detail: lines.filter(t => t !== label).slice(0,2).join(' · ').slice(0,180), disabled,
          ...(sw ? { on: el.checked ?? el.getAttribute('aria-checked') === 'true' } : field ? { type: el.tagName === 'SELECT' ? 'select' : el.tagName === 'TEXTAREA' ? 'textarea' : el.type || 'text', value: el.value, options: el.options ? [...el.options].map(o => ({label:o.text,value:o.value})) : [] } : { action: true, value: el.textContent.trim() }) });
      }
      const summary = group.cloneNode(true); summary.querySelectorAll(selector).forEach(e => e.remove());
      return { title: group.querySelector('h2,h3')?.textContent.trim() || current, items, summary: items.length ? '' : summary.textContent.trim().slice(0,2000) };
    });
    const choices = [...(shell || doc).querySelectorAll('[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox]')].filter(el => onScreen(el) && !el.closest('[role=menubar]')).map(el => ({ id:mark(el),label:(el.textContent||el.getAttribute('aria-label')||'').trim(),on:el.getAttribute('aria-selected')==='true'||el.getAttribute('aria-checked')==='true' })).filter(c=>c.label);
    return { sections, nav, current, choices };
  };
  const desktopSettingsNav = (section, app = '') => {
    const layout = desktopSettingsLayouts[app] || desktopSettingsLayouts.cursor;
    const shell = layout.shell?.();
    if (shell) {
      const row = devinShellSections(shell).find(({ heading }) => heading.textContent.trim() === section);
      if (!row) return false;
      row.group.scrollIntoView({ block: 'start', behavior: 'instant' });
      return true;
    }
    const root = layout.panel();
    if (layout.scrollSections) {
      const group = [...(root?.querySelectorAll('section') || [])].find(e => e.querySelector('h2')?.textContent.trim() === section);
      if (!group) return false;
      group.scrollIntoView({ block: 'start' });
      return true;
    }
    const button = root && [...root.querySelectorAll(layout.selector)].find(e => e.textContent.trim() === section);
    if (!button) return false;
    button.scrollIntoView({block:'nearest'}); button.click(); return true;
  };
  const desktopSettingValue = (id, value) => {
    const el = [...doc.querySelectorAll('[data-remote-setting]')].find(e => e.dataset.remoteSetting === id);
    if (!el || el.disabled) throw new Error('设置项已变化，请重新读取');
    const proto = el.tagName === 'SELECT' ? doc.defaultView.HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? doc.defaultView.HTMLTextAreaElement.prototype : doc.defaultView.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto,'value').set.call(el,value);
    el.dispatchEvent(new doc.defaultView.Event('input',{bubbles:true})); el.dispatchEvent(new doc.defaultView.Event('change',{bubbles:true}));
  };
  const settingsReaders = {
    __proto__: null,
    open: { read: settingsOpen, ready: data => data },
    ...(typeof readSettings === 'function' && { cursor: { read: readSettings, ready: data => data?.length } }),
    ...(typeof devinSettingsCards === 'function' && { devin: { read: devinSettingsCards, ready: data => data?.length } }),

  };
  const waitSettings = (kind, before = '', timeout = 1200, shell = false) => new Promise(resolve => {
    const started = Date.now();
    const read = () => {
      const reader = settingsReaders[kind];
      const data = reader?.read(shell), ready = settingsReaders[kind]?.ready(data) ?? data?.length;
      if ((ready && (!before || JSON.stringify(data) !== before)) || Date.now() - started >= timeout) return resolve(data);
      setTimeout(read, 30);
    };
    read();
  });
  const usageLabels = ['Plan & Usage', '套餐与用量', '计划与用量', '计划和用量'];
  const usageNavTarget = () => {
    const root = settingsPanel();
    if (!root) return null;
    const e = [...root.querySelectorAll('button, [role=button], .cursor-settings-sidebar-nav-cell')]
      .find(el => vis(el) && [cellText(el), el.getAttribute('aria-label')].some(text => usageLabels.includes(text)));
    return e ? center(e) : null;
  };
  const readUsage = () => {
    const root = settingsPanel();
    if (!root) return null;
    const nav = new Set(['Back', 'General', 'Profile', 'Appearance', ...usageLabels, 'Agents', 'Cloud Agents', 'Models', 'Git & PRs', 'Worktrees', 'Browser & Network', 'Tab', 'Code Intelligence', 'Beta', 'Docs', 'Getting Started']);
    const candidates = [...root.querySelectorAll('div, section')].filter(e => /CURRENT PLAN|当前套餐|当前计划/.test(fullText(e)));
    candidates.sort((a, b) => fullText(a).length - fullText(b).length);
    const best = candidates.find(e => {
      const lines = fullText(e).split('\n').map(line => line.trim()).filter(Boolean);
      const heading = lines.findIndex(line => /^(CURRENT PLAN|当前套餐|当前计划)$/.test(line));
      return heading >= 0 && heading + 1 < lines.length;
    });
    const rawBars = [...root.querySelectorAll('[role=progressbar]')].filter(vis);
    const loading = rawBars.some(e => /^(loading\b|加载中|正在加载)/i.test((e.getAttribute('aria-label') || '').trim()));
    const limits = rawBars.map(e => {
      const value = String(e.getAttribute('aria-valuenow') ?? '').trim();
      if (!value) return null;
      const now = Number(value);
      const min = Number(e.getAttribute('aria-valuemin') ?? 0), max = Number(e.getAttribute('aria-valuemax') ?? 100);
      const label = (e.getAttribute('aria-label') || '').trim();
      if (!label || /^(loading\b|加载中|正在加载)/i.test(label) || !Number.isFinite(now) || !(max > min)) return null;
      const pct = Math.max(0, Math.min(100, (now - min) / (max - min) * 100));
      let node = e;
      let basis, reset;
      for (let i = 0; i < 8 && node; i++) {
        if (node !== e && node.querySelectorAll('[role=progressbar]').length > 1) break;
        const around = (node.getAttribute('aria-valuetext') || fullText(node)).replace(/\s+/g, ' ');
        if (around.length < 500) {
          reset ||= fullText(node).split('\n').map(line => line.trim()).find(line => /reset|重置/i.test(line));
          if (!basis && /\d+(?:\.\d+)?\s*%\s*(?:left|remaining|剩余)|(?:剩余|剩下)\s*\d+(?:\.\d+)?\s*%/i.test(around)) basis = 'remaining';
          if (!basis && /\d+(?:\.\d+)?\s*%\s*(?:used|已用)|(?:已用|已使用|已消耗)\s*\d+(?:\.\d+)?\s*%/i.test(around)) basis = 'used';
          if (basis && reset) break;
        }
        node = node.parentElement;
      }
      return { label: label.slice(0, 40), kind: 'limit', basis: basis || 'used', pct, reset };
    }).filter(Boolean);
    const lines = fullText(best || root).split('\n').map(s => s.trim()).filter(s => s && !nav.has(s)).slice(0, 32);
    const resets = lines.filter(l => /reset|重置/i.test(l));
    const planIdx = lines.findIndex(l => /^(CURRENT PLAN|当前套餐|当前计划)$/.test(l));
    const plan = planIdx >= 0 && lines[planIdx + 1] ? lines[planIdx + 1] : '';
    return { lines: lines.map(l => l.slice(0, 180)), quota: [], plan, limits: limits.map(b => ({ ...b, reset: b.reset || (resets.length === 1 ? resets[0] : '') })), loading, missing: !limits.length && !loading };
  };



  // Full xterm buffer, including scrollback still held by the terminal (not the canvas pixels).
  // Colors are packed as 0 = default, 1–256 = palette index + 1, negative = -(rgb + 1).
