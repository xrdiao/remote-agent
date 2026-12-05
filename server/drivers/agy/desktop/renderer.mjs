import { desktopError } from './launcher.mjs';

// Evaluated in the Antigravity renderer. Keep all native selectors and React
// observations here. Reading the directory never opens a conversation.
function renderer(action, input) {
  const nodes = (selector, root = document) => [...root.querySelectorAll(selector)];
  const visible = el => Boolean(el?.getClientRects().length);
  const by = (id, root = document) => nodes('[data-testid="' + id + '"]', root).filter(visible);
  const one = (id, root) => { const matches = by(id, root); return matches.length === 1 ? matches[0] : null; };
  const text = el => el?.innerText?.trim() || '';
  const enabled = el => el && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const editor = () => {
    const matches = nodes('[data-lexical-editor="true"][contenteditable="true"]').filter(visible);
    return matches.length === 1 ? matches[0] : null;
  };
  function* fibers(el) {
    for (let f = el?.[Object.keys(el).find(key => key.startsWith('__reactFiber$'))]; f; f = f.return) yield f;
  }
  const nativeId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const routeId = () => {
    const url = new URL(location.href);
    const ids = [...new Set([url.searchParams.get('p'), ...url.pathname.split('/')].filter(id => nativeId.test(id || '')))];
    return ids.length === 1 ? ids[0] : '';
  };
  function provider() {
    let store, projects;
    for (const near of [one('project-selector-trigger'), editor(), by('project-selector-item')[0], by('conversation-row-sidebar')[0]]) {
      for (const f of fibers(near)) {
        const props = f.memoizedProps;
        projects ||= props?.projectManagementService;
        for (const value of [props?.value, props, f.dependencies?.firstContext?.memoizedValue]) {
          if (value?.store?.getState) store ||= value.store;
          projects ||= value?.core?.projectManagementService;
        }
        if (store && projects) return { store, projects };
      }
    }
    return { store, projects };
  }
  function directory() {
    const { projects } = provider();
    const map = new Map(), rows = [];
    for (const id of projects?.projectListStateProvider.getState().projectIds || []) {
      const project = projects.getProjectStateProvider(id).getState()?.project;
      const resources = project?.projectResources?.resources || [];
      const uris = [...new Set(resources.map(({ type }) => type?.value?.folderUri || type?.value?.uri)
        .filter(uri => typeof uri === 'string' && uri.startsWith('file:///')))];
      if (uris.length === 1) map.set(id, { projectId: id, uri: uris[0] });
    }
    for (const node of by('conversation-row-sidebar')) {
      const id = node.dataset.cascadeId;
      if (!nativeId.test(id || '')) continue;
      let metadata;
      for (const f of fibers(node)) {
        for (let hook = f.memoizedState; hook && typeof hook === 'object'; hook = hook.next) {
          const value = hook.memoizedState;
          if (value && typeof value.isArchived === 'boolean' && typeof value.isCloud === 'boolean' && 'projectId' in value) {
            metadata = value;
            break;
          }
        }
        if (metadata) break;
      }
      if (!metadata || metadata.isArchived || metadata.isCloud || !map.has(metadata.projectId)) continue;
      const title = text(node.querySelector('a')) || node.getAttribute('aria-label') || '';
      rows.push({ ...map.get(metadata.projectId), id, title: title.slice(0, 240), node });
    }
    return { projects: [...map.values()], rows };
  }
  const rowFor = (rows, id) => {
    const matches = rows.filter(row => row.id === id && row.uri === input.uri);
    return matches.length === 1 ? matches[0] : null;
  };
  const current = routeId();
  const { projects, rows } = directory();
  const compose = editor();
  const stop = one('input-cancel-button');
  const permission = one('interaction-takeover-card');
  const chrome = () => ({ renderer: Boolean(provider().projects), current, busy: Boolean(stop),
    waiting: Boolean(permission), waitingText: permission ? text(one('permission-target-editor', permission)).slice(0, 4000) : '',
    hasDraft: Boolean(text(compose)), composer: Boolean(compose),
    login: nodes('button').filter(visible).some(el => /^(Continue|Sign in) with Google$/i.test(text(el))),
    projects: projects.filter(project => !input.uri || project.uri === input.uri), rows: rows.filter(row => !input.uri || row.uri === input.uri).map(({ node, ...row }) => row) });
  const ready = requested => requested && current === requested && Boolean(rowFor(rows, requested));
  const blank = !current && compose && !stop && !permission;
  const localProject = () => {
    const { store } = provider();
    const state = store?.getState().newConvoResourceSelector;
    return text(one('location-selector-trigger')) === 'This Computer'
      && projects.some(project => project.uri === input.uri && project.projectId === state?.lastSelectedProjectId);
  };
  const safeBlank = () => blank && localProject();
  const send = one('send-button');

  if (action === 'catalog') return chrome();
  if (action === 'open') {
    if (ready(input.id)) return { ok: true };
    const row = rowFor(rows, input.id);
    const link = row?.node.querySelector('a[href]');
    if (stop || permission || text(compose) || !link) return { ok: false };
    link.click();
    return { ok: true };
  }
  if (action === 'new') {
    if (stop || permission || text(compose)) return { ok: false };
    if (safeBlank()) return { ok: true };
    if (!blank) {
      const button = nodes('button,a').filter(el => visible(el)
        && /^New Conversation(?:\s|$)/i.test(el.getAttribute('aria-label') || el.getAttribute('title') || ''));
      if (button.length !== 1 || !enabled(button[0])) return { ok: false };
      button[0].click();
      return { ok: true };
    }
    const matches = projects.filter(row => row.uri === input.uri);
    if (matches.length !== 1) return { ok: false };
    const options = by('project-selector-item');
    if (!options.length) {
      const trigger = one('project-selector-trigger');
      if (!enabled(trigger)) return { ok: false };
      trigger.click();
      return { ok: true };
    }
    const item = options.filter(el => [...fibers(el)].some(f =>
      f.memoizedProps?.id === matches[0].projectId && f.memoizedProps?.projectManagementService));
    if (item.length !== 1 || !enabled(item[0])) return { ok: false };
    item[0].click();
    return { ok: true };
  }
  const isExact = ready(input.id);
  const target = input.id ? isExact : safeBlank();
  if (action === 'focus') {
    if (!target || stop || permission || !compose || text(compose)) return { ok: false };
    compose.focus();
    return { ok: document.activeElement === compose };
  }
  if (action === 'commitStatus' || action === 'commit') {
    if (!target || stop || permission || !compose || text(compose) !== input.text)
      return { ok: false, reason: 'agy_desktop_draft_unconfirmed' };
    if (!enabled(send)) return { ok: false, reason: 'agy_desktop_send_disabled' };
    if (action === 'commit') send.click();
    return { ok: true };
  }
  if (action === 'materialized') {
    if (!current || input.previous.includes(current) || !ready(current)) return null;
    return { id: current };
  }
  if (!isExact) return null;
  function pending() {
    if (!permission) return null;
    const options = nodes('input[type=radio],[role=radio]', permission).filter(visible);
    const identify = item => item.value || item.getAttribute('value') || item.dataset.value;
    const label = item => text(item.closest('label') || item.labels?.[0] || item).replace(/^\d+\s*\n/, '');
    const once = options.find(item => identify(item) === '1' && /^Yes, allow this time$/i.test(label(item)));
    const reject = options.find(item => identify(item) === '__write_in__' && /^No$/i.test(label(item)));
    if (!once || !reject) return null;
    const command = text(one('permission-target-editor', permission)).slice(0, 4000);
    return { command, once, reject, signature: JSON.stringify([command, label(once), label(reject)]) };
  }
  const transcript = () => nodes('[data-testid="user-message-content"],[data-testid="planner-response-text"]').filter(visible)
    .map(el => ({ role: el.dataset.testid === 'user-message-content' ? 'user' : 'assistant',
      text: text(el), observedId: el.closest('[data-message-id]')?.dataset.messageId || '' })).filter(row => row.text);
  const exactTurn = () => {
    const expected = input.user;
    if (!expected) return false;
    const rows = transcript();
    const message = rows[expected.index];
    return message?.role === 'user' && message.text.replace(/\r\n/g, '\n').trim() === expected.text
      && (!expected.observedId || message.observedId === expected.observedId)
      && !rows.slice(expected.index + 1).some(row => row.role === 'user');
  };
  if (action === 'observe') {
    const turns = transcript();
    const request = pending();
    return { turns, busy: Boolean(stop), waiting: Boolean(permission), ...(request && {
      permission: { command: request.command, signature: request.signature },
    }) };
  }
  if (action === 'stop') {
    if (!exactTurn() || !enabled(stop)) return { ok: false };
    stop.click();
    return { ok: true };
  }
  if (action === 'approvalSelect' || action === 'approve') {
    if (!exactTurn()) return { ok: false };
    const request = pending();
    if (!request || request.signature !== input.signature) return { ok: false };
    const option = input.decision === 'once' ? request.once : input.decision === 'reject' ? request.reject : null;
    if (!enabled(option)) return { ok: false };
    if (action === 'approvalSelect') {
      option.click();
      return { ok: true };
    }
    const control = one('interaction-continue-button', permission);
    if (!enabled(control) || !(option.checked || option.getAttribute('aria-checked') === 'true')) return { ok: false };
    control.click();
    return { ok: true };
  }
  if (action === 'archive') {
    const row = rowFor(rows, input.id);
    const control = one('conversation-archive-button', row.node);
    if (stop || permission || text(compose) || !enabled(control)) return { ok: false };
    control.click();
    return { ok: true };
  }
  if (action === 'settings') {
    const model = one('model-selector-trigger')?.getAttribute('aria-label')?.match(/current:\s*(.+)$/i)?.[1];
    const permission = one('permissions-selector-trigger')?.getAttribute('aria-label')?.match(/current:\s*(.+)$/i)?.[1];
    return { model, permission };
  }
  if (action === 'permissionMenu' || action === 'permissionSelect') {
    if (stop || permission || text(compose)) return { ok: false };
    const control = one(action === 'permissionMenu' ? 'permissions-selector-trigger' : 'permissions-preset-option-' + input.value);
    if (!enabled(control)) return { ok: false };
    control.click();
    return { ok: true };
  }
  return null;
}

export function evaluateDesktop(client, session, action, input = {}) {
  const expression = '(' + renderer.toString() + ')(' + JSON.stringify(action) + ',' + JSON.stringify(input) + ')';
  return client.request('Runtime.evaluate', { expression, returnByValue: true }, session).then(result => {
    if (result.exceptionDetails) throw desktopError('agy_desktop_renderer_incompatible');
    return result.result?.value;
  });
}
