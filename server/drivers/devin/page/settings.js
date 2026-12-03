  const devinShellSettings = () => {
    const shell = doc.querySelector('.desktop-shell-root');
    if (!shell || !onScreen(shell) || getComputedStyle(shell).visibility === 'hidden') return null;
    const mount = shell.querySelector('.windsurf-devin-app-mount');
    const route = mount?.querySelector('a[aria-current="page"][href$="/settings/local"]');
    return route && mount.querySelector('section[aria-label="general"] > div > h2') ? mount : null;
  };
  const devinShellSections = root => [...root.querySelectorAll('section[aria-label]')]
    .map(group => ({ group, heading: group.querySelector(':scope > div > h2') })).filter(row => row.heading && vis(row.heading));
  const DEVIN_SETTINGS_NAV = ['General', 'Plan information', 'Extensions', 'Agents', 'Configuration', 'Customizations', 'User interface', 'Devin Tab', 'Shortcuts', 'Advanced'];
  const devinSettingsRoot = () => [...doc.querySelectorAll('.editor-instance')].find(e => vis(e) && (IS_WIN
    ? e.querySelector('section[aria-label=general]')
    : [...e.querySelectorAll('button')].some(b => nativeLabel(b.textContent.trim(), 'Plan information'))));
  const devinSettingsNav = () => IS_WIN
    ? [...(devinSettingsRoot()?.querySelectorAll('section > div > h2') || [])].map(e => e.textContent.trim())
    : [...doc.querySelectorAll('button')].filter(e => onScreen(e) && DEVIN_SETTINGS_NAV.some(label => nativeLabel((e.innerText || '').trim(), label))).map(e => (e.innerText || '').trim());
  const devinSettingsClick = name => {
    const b = [...doc.querySelectorAll('button')].find(e => onScreen(e) && (e.innerText || '').trim() === name);
    if (!b) return false;
    b.click();
    return true;
  };
  const devinSettingsCards = () => {
    const root = IS_WIN ? devinSettingsRoot() : [...doc.querySelectorAll('.editor-instance')].find(e => onScreen(e) && [...e.querySelectorAll('button')].some(b => nativeLabel(b.textContent.trim(), 'Plan information')));
    if (!root) return [];
    const seen = new Set();
    const items = [];
    for (const e of root.querySelectorAll('div')) {
      const cls = (e.className || '').toString();
      if (!cls.includes('rounded-[10px]') || !onScreen(e)) continue;
      if ([...e.querySelectorAll('div')].some(c => (c.className || '').toString().includes('rounded-[10px]') && onScreen(c))) continue;
      const lines = (e.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
      const label = (lines[0] || '').slice(0, 80);
      if (label.length < 3 || seen.has(label)) continue;
      seen.add(label);
      items.push({ label, detail: lines.slice(1, 3).join(' · ').slice(0, 140), toggle: false });
    }
    return items;
  };
