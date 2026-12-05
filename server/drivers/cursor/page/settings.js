  const settingsPanel = () => {
    const native = [...doc.querySelectorAll('.cursor-settings-pane-outer-wrapper')].find(vis);
    if (native) return native;
    const close = [...doc.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Close Settings');
    if (close && vis(close)) {
      let p = close;
      for (let i = 0; i < 16 && p; i++) {
        const box = p.getBoundingClientRect();
        if (fullText(p).includes('Plan & Usage') && box.width > 300 && box.height > 200) return p;
        p = p.parentElement;
      }
    }
    const nav = [...doc.querySelectorAll('button, [role=button], .cursor-settings-sidebar-nav-cell')].find(e => vis(e) && cellText(e) === 'Plan & Usage');
    let p = nav;
    for (let i = 0; i < 16 && p; i++) {
      const box = p.getBoundingClientRect();
      if (p.querySelector('h1, h2, .ui-section') && box.width > 300 && box.height > 200) return p;
      p = p.parentElement;
    }
    return null;
  };
  const readSettings = () => {
    const root = settingsPanel();
    if (!root) return null;
    const sections = [];
    for (const sec of root.querySelectorAll('.ui-section')) {
      const title = (sec.querySelector('h1, h2, h3')?.innerText || '').trim();
      const items = [];
      for (const entry of sec.querySelectorAll('.ui-field-group__entry')) {
        const sw = entry.querySelector('[role=switch]');
        if (!sw) continue;
        const lines = (entry.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
        if (!lines[0]) continue;
        items.push({ label: lines[0].slice(0, 80), detail: (lines[1] || '').slice(0, 140), on: sw.getAttribute('aria-checked') === 'true' });
      }
      if (title && items.length) sections.push({ title, items });
    }
    return sections;
  };
  const settingTarget = label => {
    const control = [...doc.querySelectorAll('[data-remote-setting]')].find(e => e.dataset.remoteSetting === label);
    if (control) { control.scrollIntoView({block:'center'}); return center(control); }
    const root = settingsPanel();
    if (!root) return null;
    for (const entry of root.querySelectorAll('.ui-field-group__entry')) {
      const first = (entry.innerText || '').split('\n').map(s => s.trim()).filter(Boolean)[0];
      if (first !== label) continue;
      const sw = entry.querySelector('[role=switch]');
      return sw && vis(sw) ? center(sw) : null;
    }
    return null;
  };
