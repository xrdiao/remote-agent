registerSheetLifecycle('*', {
  render: (_, next) => { if (next !== 'agents') pendingProjectReveal = null; },
  leave: (_, next) => {
    if (!next) { pendingProjectReveal = null; agentActionTarget = null; }
  },
});
registerSheetLifecycle('windows', { leave: () => { delete $('sheet')._winSig; } });

/* Computer windows, Agent picker and session library */

let pendingAgentOpen = '';
const agentOpened = JSON.parse(store.get('agent-opened') || '{}');
const agentUsage = JSON.parse(store.get('agent-usage') || '{}');
const agentFavorites = JSON.parse(store.get('agent-favorites') || '{}');
const agentFilters = JSON.parse(store.get('agent-filters') || '{}');
let sharedAgentLibrary = { computer: '', records: {} };
let pendingAgentFavorite = null;
let agentActionRequest = 0;
let pendingAgentActions = null;
let agentActionTarget = null;
let agentBatch = null;
function batchActive() { return agentBatch?.key === agentListKey(); }
function receiveSessionBatch(m) {
  if (!agentBatch || m.requestId !== agentBatch.requestId) return;
  agentBatch.progress = m;
  agentBatch.running = !m.done;
  for (const row of m.results) if (row.ok) agentBatch.selected.delete(row.id);
  if (sheetKind === 'agents' && batchActive()) renderAgentList();
}
function interruptSessionBatch() {
  if (!agentBatch?.running) return;
  agentBatch.running = false;
  agentBatch.selected.clear();
  agentBatch.progress = { ...agentBatch.progress, results: agentBatch.progress?.results || [], total: agentBatch.progress?.total || 0, done: true };
  agentLists.delete(agentBatch.key);
  saveAgentLists();
  if (sheetKind === 'agents') closeSheet();
  status('批量操作已中断，请刷新列表确认已完成结果', false);
}
function showProjectWindows(m) {
  openSheet('project-windows', `<h3>项目窗口</h3>${m.reason ? `<p class="hint">${esc(m.reason)}</p>` : ''}<button class="opt" ${m.supported === false ? 'disabled' : ''} data-window-enabled="${m.enabled ? '0' : '1'}"><span class="lbl">自动关闭空闲窗口</span><span class="switch${m.enabled ? ' on' : ''}"></span></button><label class="pSec">空闲分钟数<input ${m.supported === false ? 'disabled' : ''} data-window-idle type="number" min="1" value="${m.idleMinutes}"></label>${m.windows.map(w => `<div class="pSec">${esc(({cursor:'Cursor',devin:'Devin',codex:'Codex'})[w.app] + ' · ' + w.title)}</div><div class="hint">${esc(w.root)}<br>${esc(w.reason || (w.owned ? '已纳入自动管理' : '未纳入自动管理'))}</div><button class="opt" ${m.supported === false ? 'disabled' : ''} data-window-key="${esc(w.key)}" data-window-owned="${w.owned ? '0' : '1'}">${w.owned ? '退出自动管理' : '纳入自动管理'}</button><button class="opt" ${m.supported === false ? 'disabled' : ''} data-window-key="${esc(w.key)}" data-window-keep="${w.keep ? '0' : '1'}">${w.keep ? '取消保留' : '始终保留此窗口'}</button>`).join('')}`);
  $('sheet').querySelector('[data-window-idle]').onchange = e => send({ t: 'projectWindowSet', change: { idleMinutes: Number(e.target.value) } });
}
const agyOrderingKey = (id, windowId = currentComputer()?.windowId) =>
  'transport:' + JSON.stringify([currentComputer()?.id || currentComputer()?.key || '', agentUi[currentApp]?.context?.orderingTransports?.[windowId] || agentUi[currentApp]?.context?.orderingTransports?.default, id]);
const agentOpenedKey = (thread, windowId) => agentFlag(currentApp, 'context', 'cachePerTransportProject') ? agyOrderingKey(thread, windowId)
  : `${currentComputer()?.id || ''}|${currentAppName}|${thread}`;
const agentUsageKey = (id, windowId) => agentFlag(currentApp, 'context', 'cachePerTransportProject') ? agyOrderingKey(id, windowId)
  : `${currentComputer()?.id || currentComputer()?.key || ''}|${currentApp || currentAppName}|${id}`;
const agentFilterKey = () => `${currentComputer()?.id || currentComputer()?.key || ''}|${currentApp || currentAppName}`;
const agentFilterLabels = { all: '全部', common: '常用' };
function currentAgentFilters() {
  const saved = agentFilters[agentFilterKey()] || {};
  return { session: saved.session === 'common' ? 'common' : 'all' };
}
function setAgentFilter(value) {
  if (!agentFilterLabels[value]) return;
  agentFilters[agentFilterKey()] = { session: value };
  store.set('agent-filters', JSON.stringify(agentFilters));
}
function agentThreadKey(a, app = currentApp) {
  if (a.threadId) return a.threadId;
  return RemoteAgentRules.parseSessionRef(agentUi[app]?.window, a.id);
}
function legacyAgentLibrary() {
  const entries = new Map();
  const prefixes = [currentComputer()?.id, currentComputer()?.key].filter(Boolean).map(id => id + '|');
  for (const key of new Set([...Object.keys(agentFavorites), ...Object.keys(agentUsage)])) {
    const prefix = prefixes.find(prefix => key.startsWith(prefix));
    if (!prefix) continue;
    const [appName, ...parts] = key.slice(prefix.length).split('|');
    const app = appName.toLowerCase();
    const id = RemoteAgentRules.parseSessionRef(agentUi[app]?.window, parts.join('|'));
    if (!executionAppIds.includes(app) || !id || /^(?:pick|new|win|window|project-new):/.test(id)) continue;
    const entry = entries.get(app + '|' + id) || { app, id };
    if (agentFavorites[key]) entry.favorite = true;
    entry.lastMessageAt = Math.max(entry.lastMessageAt || 0, Number(agentUsage[key]?.lastMessageAt) || 0);
    entries.set(app + '|' + id, entry);
  }
  return [...entries.values()];
}
function agentLibraryKey(row, app = currentApp) {
  return row.libraryKey ?? agentThreadKey(row, app);
}
function sharedAgentRecord(row, app = currentApp) {
  return sharedAgentLibrary.computer === currentComputer()?.id
    ? sharedAgentLibrary.records[app]?.[agentLibraryKey(row, app)] || {} : {};
}
function agentSessionAvailable(row, app = currentApp) {
  const state = sharedAgentRecord(row, app);
  return row.ui || !state.archived && !state.deleted;
}
function receiveSessionLibrary(message) {
  if (message.computer !== currentComputer()?.id) return;
  sharedAgentLibrary = { ...message, receivedAt: performance.now() };
  for (const app of executionAppIds) {
    const prefix = currentComputer().key + ':' + app;
    for (const [key, list] of [...agentLists]) {
      if (key !== prefix && !key.startsWith(prefix + ':')) continue;
      const available = list.filter(row => agentSessionAvailable(row, app));
      if (available.length !== list.length) setAgentList(key, available);
    }
  }
  if (pendingAgentFavorite && message.records[pendingAgentFavorite.app]?.[pendingAgentFavorite.key]?.favorite === pendingAgentFavorite.on) {
    status(pendingAgentFavorite.on ? '已设为常用' : '已取消常用');
    pendingAgentFavorite = null;
  }
  if (sheetKind === 'agents') renderAgentList();
  const here = currentComputer();
  if (windowReady && !selectedConversation.navigation && !agentSessionAvailable((agentLists.get(agentListKey()) || []).find(row => agentThreadKey(row) === here.threadId) || { id: here.threadId }))
    send({ t: 'attach', id: here.win, windowId: here.windowId, threadId: '' });
}
function receiveSessionChange(message) {
  if (message.computer !== currentComputer()?.id) return;
  const here = currentComputer();
  const current = (agentLists.get(agentListKey()) || []).find(row => agentThreadKey(row) === here.threadId);
  const prefix = here.key + ':' + message.app;
  for (const [key, list] of [...agentLists]) {
    if (key !== prefix && !key.startsWith(prefix + ':')) continue;
    setAgentList(key, list.flatMap(a => agentLibraryKey(a, message.app) !== (message.libraryKey || message.id) ? [a]
      : message.action === 'rename' ? [{ ...a, title: message.title }] : []));
  }
  if (sheetKind === 'agents' && currentApp === message.app) renderAgentList();
  if (message.action !== 'rename' && currentApp === message.app && here.threadId === message.id
      && (!message.libraryKey || current?.libraryKey === message.libraryKey)) {
    const root = linkForComputerKey(here.key)?.binding?.projectRoot;
    send({ t: 'attach', id: here.win, windowId: here.windowId, threadId: '', ...(root && { project: { root } }) });
  }
}
function agentSessionCommon(record, now) {
  const at = record.lastMessageAt;
  return record.favorite === true || Number.isFinite(at) && at > 0 && at <= now && now - at <= 7 * 86400000;
}
function agentUsageInfo(a) {
  const thread = agentThreadKey(a);
  const saved = { ...(agentUsage[agentUsageKey(thread)] || {}), ...(agentUsage[agentUsageKey(a.id)] || {}) };
  const opened = agentOpened[agentOpenedKey(thread)] || 0;
  const lastUsed = Math.max(Number(a.lastUsed) || 0, Number(saved.last) || 0, opened);
  const shared = sharedAgentRecord(a);
  const favorite = shared.favorite === true;
  const lastStatusAt = a.libraryKey ? Math.max(0, ...Object.values(shared.statuses || {}).map(row => row.lastActivityAt || 0))
    : shared.statuses?.[a.host || '']?.lastActivityAt || 0;
  const lastMessageAt = Math.max(shared.lastMessageAt || 0, lastStatusAt);
  const now = Number.isFinite(sharedAgentLibrary.now) ? sharedAgentLibrary.now + performance.now() - sharedAgentLibrary.receivedAt
    : ovSt.get(currentComputer()?.id)?.data?.now ?? Date.now();
  return { ...a, ...(shared.title && !a.ui ? { title: shared.title } : {}), lastUsed, favorite,
    common: a.running === true || !!a.waiting || agentSessionCommon({ favorite, lastMessageAt }, now) };
}
function agentFavoriteState(id) {
  const row = (agentLists.get(agentListKey()) || []).find(row => row.id === id) || { id };
  return sharedAgentRecord(row).favorite === true;
}
function setAgentFavorite(id, on) {
  const row = (agentLists.get(agentListKey()) || []).find(row => row.id === id) || { id };
  pendingAgentFavorite = { key: agentLibraryKey(row), on, app: currentApp };
  if (!send({ t: 'sessionFavorite', app: currentApp, id: agentThreadKey(row),
    windowId: currentComputer()?.windowId, favorite: on })) pendingAgentFavorite = null;
}
function rememberAgentMessageTime(thread, at) {
  const timestamp = Number(at);
  if (!thread || !Number.isFinite(timestamp) || timestamp <= 0) return;
  const key = agentUsageKey(thread), previous = agentUsage[key] || {};
  if (timestamp <= (Number(previous.lastMessageAt) || 0)) return;
  agentUsage[key] = { ...previous, lastMessageAt: timestamp };
  store.set('agent-usage', JSON.stringify(agentUsage));
}
function rememberChatMessageTime(chat) {
  const latest = (chat?.items || []).reduce((at, item) => item.k === 'human' && Number.isFinite(item.sentAt) ? Math.max(at, item.sentAt) : at, 0);
  rememberAgentMessageTime(chat?.thread, latest);
}
function rememberAgentOpen(m) {
  const target = /^(?:thread|win|new):([^:]+)(?::(.+))?$/.exec(pendingAgentOpen);
  const matched = pendingAgentOpen.startsWith('thread:')
    ? agentThreadKey({ id: pendingAgentOpen }, m.app) === m.threadId
    : agentFlag(m.app, 'window', 'compositeThreadKey') ? target && m.windowId === target[1] && (!target[2] || m.threadId === target[2]) : pendingAgentOpen === m.threadId;
  if (!m.closed && pendingAgentOpen && matched && m.threadId) {
    const now = Date.now(), openedKey = agentOpenedKey(m.threadId, m.windowId), usageKey = agentUsageKey(m.threadId, m.windowId);
    agentOpened[openedKey] = now;
    const previous = agentUsage[usageKey] || {};
    agentUsage[usageKey] = { ...previous, count: (Number(previous.count) || 0) + 1, last: now };
    store.set('agent-opened', JSON.stringify(agentOpened));
    store.set('agent-usage', JSON.stringify(agentUsage));
    pendingAgentOpen = '';
  }
}
const KIND_TAG = { agents: 'Agents', ssh: 'SSH', local: '本地' };

// Cursor titles look like "file.py — Folder [SSH: host]"; the window is identified by folder (+ host), not the open file.
function cleanWindowTitle(title) {
  return RemoteAgentRules.cleanWindowTitle(title);
}
function winLabel(title) {
  const { name, file, host } = RemoteAgentRules.parseWindowTitle(title);
  return { name: host ? `${name} · ${host}` : name, file };
}

function windowEntries() {
  const saved = currentComputer()?.selections || {};
  const entries = windows.filter(w => executionAppIds.includes(w.app)).map(w => {
    const selected = saved[w.app]?.id;
    return { ...w, id: selected && (w.windowIds || [w.id]).includes(selected) ? selected : w.id };
  });
  const missingAgents = (agentCatalog() || []).filter(a => !usesServiceEntry(a.app) && a.launchSupported
    && a.installed === true && !a.running && !entries.some(w => w.app === a.app)).map(a => a.app);
  return { entries, missingAgents };
}
// Same action whether a window row is tapped in the sheet or in the tablet rail.
function switchToWindow(id) {
  closeSheet();
  const entry = windowEntries().entries.find(w => w.id === id);
  send({ t: 'attach', id, windowId: entry?.windowId, restore: entry?.app !== 'fusion' });
}
function windowEntryCurrent(entry, entries) {
  if (entry.app !== currentApp) return false;
  const currentId = currentComputer()?.windowId;
  if (entry.windowId) return entry.windowId === currentId;
  return !entries.some(row => row.app === entry.app && row.windowId && row.windowId === currentId);
}
function showWindows(anchor) {
  const { entries, missingAgents } = windowEntries();
  entries.sort((a, b) => a.app.localeCompare(b.app));
  // A re-render replaces every row; if a windows/plans emit lands mid-press it swallows the
  // click. Row content only depends on this signature — skip the rebuild when nothing changed
  // (latency values paint in place via paintLatency).
  const sig = JSON.stringify([currentApp, I18N.lang, entries.map(w => [w.id, w.app, w.transportLabel, windowEntryCurrent(w, entries), appPlans[w.app] || '']), missingAgents]);
  if (sheetKind === 'windows' && $('sheet')._winSig === sig) return measureLatency(entries.filter(w => !w.windowId).map(w => w.id));
  $('sheet')._winSig = sig;
  const rows = entries.map(w => {
    const software = w.transportLabel || agentNames[w.app] || w.app;
    const plan = !w.transportLabel && appPlans[w.app] ? `<span class="winPlan">${esc(appPlans[w.app])}</span>` : '';
    return `<button class="opt ${windowEntryCurrent(w, entries) ? 'cur' : ''}" data-win="${esc(w.id)}"><span class="optLogo" data-logo="${esc(w.app)}"></span><span class="lbl">${esc(software)}${plan}</span>${w.windowId ? '' : `<span data-latency="${esc(w.id)}">${latencyMarkup(w.id)}</span>`}</button>`;
  }).join('');
  const launchRow = missingAgents.length ? `<button class="opt" data-launch-missing="${missingAgents.join(',')}"><span class="lbl">${I18N.tr('启动未打开的 Agent')}<span class="sub">${esc(missingAgents.map(a => agentNames[a]).join(I18N.lang === 'en' ? ', ' : '、'))}</span></span><span>›</span></button>` : '';
  openSheet('windows', `<h3>切换 Agent</h3>${rows || `<div class="hint">${I18N.tr('暂无可用 Agent')}</div>`}${launchRow}`,
    anchor ? { anchor, placement: 'popover' } : undefined);
  measureLatency(entries.filter(w => !w.windowId).map(w => w.id));
}

/* Split-layout rail (.split = wide screen with a wide-enough viewport, not visual mode):
   the same window list the switcher sheet builds, plus navigation rows. Collapses to an
   icon strip via body.railCollapsed; signature-skipped like the sheet so a refresh never
   swallows a tap. */
const railCollapsed = () => document.body.classList.contains('railCollapsed');
window.addEventListener('resize', () => paintRail());
function paintRail() {
  const rail = $('rail');
  if (!rail) return;
  const { entries, missingAgents } = windowEntries();
  entries.sort((a, b) => a.app.localeCompare(b.app));
  const collapsed = railCollapsed();
  const fusion = !!currentFusionRun();
  const sig = JSON.stringify([currentApp, fusion, mode, I18N.lang, currentComputer()?.name || '', $('dot').className, collapsed,
    entries.map(w => [w.id, w.app, w.transportLabel, windowEntryCurrent(w, entries), appPlans[w.app] || '']), missingAgents]);
  // Latency probes only make sense where the badges render.
  const railOn = document.body.matches('.split');
  if (rail._sig === sig) { if (railOn) measureLatency(entries.filter(w => !w.windowId).map(w => w.id)); return; }
  rail._sig = sig;
  const names = agentNames;
  const agentRows = entries.map(w => {
    const plan = !w.transportLabel && appPlans[w.app] ? `<span class="tag">${esc(appPlans[w.app])}</span>` : '';
    const label = w.transportLabel || names[w.app] || w.app;
    return `<button class="railRow ${!fusion && windowEntryCurrent(w, entries) ? 'cur' : ''}" data-win="${esc(w.id)}" title="${esc(label)}"><span class="railLogo" data-logo="${esc(w.app)}"></span><span class="lbl">${esc(label)}</span>${plan}${w.windowId ? '' : `<span class="latency muted" data-latency="${esc(w.id)}">${latencyMarkup(w.id)}</span>`}</button>`;
  }).join('')
    + (missingAgents.length ? `<button class="railRow" data-rail="windows" title="${esc(I18N.tr('启动未打开的 Agent'))}"><span class="railIc"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg></span><span class="lbl">${I18N.tr('启动未打开的 Agent')}</span></button>` : '');
  const row = (act, label, svg, cur) => `<button class="railRow${cur ? ' cur' : ''}" data-rail="${act}" title="${esc(I18N.tr(label))}"><span class="railIc">${svg}</span><span class="lbl">${I18N.tr(label)}</span></button>`;
  const ic = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const icChat = ic('<path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-6 4v-4H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"/>');
  const icTerm = ic('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3m6 0h4"/>');
  const icFolder = ic('<path d="M4 4h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"/>');
  const icEdit = ic('<path d="M10 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v2"/><path d="m18 13 3 3-6 6h-3v-3Z"/>');
  const icTransfer = ic('<path d="M7 16V4m0 0L3 8m4-4 4 4M17 8v12m0 0 4-4m-4 4-4-4"/>');
  const icScreen = ic('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8m-4-4v4"/>');
  const icGear = ic('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.08a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55h.08a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.08a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1Z"/>');
  const icDots = '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/></svg>';
  const icRail = ic('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M15 4v16"/>');
  const toggleLabel = collapsed ? '展开侧栏' : '收起侧栏';
  rail.innerHTML = `
    <div class="railComputer"><img src="logo.png" alt=""><button class="railComputerName" data-rail="computers" title="${esc(I18N.tr('切换电脑'))}">${esc(currentComputer()?.name || 'Remote Agent')}</button><span class="railDot${$('dot').classList.contains('ok') ? ' ok' : ''}"></span><button class="railToggle" data-rail="toggle" title="${I18N.tr(toggleLabel)}" aria-label="${I18N.tr(toggleLabel)}">${icRail}</button></div>
    <div class="pSec">Agent</div>
    ${agentRows}
    <button class="railRow${fusion ? ' cur' : ''}" data-rail="fusion" title="Fusion"><span class="railLogo" data-logo="fusion"></span><span class="lbl">Fusion</span></button>
    <div class="pSec">${I18N.tr('工作区')}</div>
    ${row('agents', '项目/会话', icFolder)}
    ${supportsCapability('editor', agentFlag(currentApp, 'window', 'desktopEditorFallback')) ? row('editor', 'Editor', icEdit) : ''}
    ${row('mode-chat', '对话', icChat, mode === 'chat')}
    ${row('mode-terminal', '终端', icTerm, mode === 'terminal')}
    <div class="pSec">${I18N.tr('工具')}</div>
    ${row('transfer', '文件传输', icTransfer)}
    ${row('screen', '画面', icScreen)}
    ${row('settings', '设置', icGear)}
    ${row('menu', '更多', icDots).replace('class="railRow', 'class="railRow railMore')}
  `;
  if (railOn) measureLatency(entries.filter(w => !w.windowId).map(w => w.id));
}
$('rail')?.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.win) return switchToWindow(b.dataset.win);
  const act = b.dataset.rail;
  if (act === 'fusion') {
    if (currentFusionRun()) { fusionPanelOpen = true; fusionPanelCollapsed = false; readFusionView(currentFusionRun().computer, currentFusionRun().id, 'tasks'); }
    else { ovBackToBoard(); ovMove({ level: 'fusion', proj: null, open: null }); }
  }
  else if (act === 'windows') { send({ t: 'windows' }); showWindows(b); }
  else if (act === 'computers') showComputers();
  else if (act === 'agents') openAgentList();
  else if (act === 'editor') startEditor();
  else if (act === 'mode-chat') setMode('chat');
  else if (act === 'mode-terminal') setMode('terminal');
  else if (act === 'transfer') openTransfer();
  else if (act === 'screen') setMode('screen');
  else if (act === 'settings') openSettings();
  else if (act === 'menu') showMainMenu();
  else if (act === 'toggle') {
    store.set('rail', railCollapsed() ? 'expanded' : 'collapsed');
    fitRail();
    paintRail();
  }
});

// Devin: which of its two surfaces the desktop shows (chat.surface). Cursor never sets it.
let currentSurface = null;
function paintSurface() {
  const bodyClasses = knownAgentCatalog.map(entry => entry.window?.bodyClass).filter(Boolean);
  for (const name of bodyClasses) document.body.classList.toggle(name, name === agentUi[currentApp]?.window?.bodyClass);
  $('pickEditor').hidden = !supportsCapability('editor', agentFlag(currentApp, 'window', 'desktopEditorFallback'));
  $('pickAgents').textContent = '项目/会话';
}
function startEditor() {
  const state = capabilityState('editor');
  if (!state.available) return status(state.reason, false);
  cancelAnimationFrame(menuRefreshFrame);
  return openComputerFiles(currentComputer().id, { current: true });
}
$('pickEditor').onclick = startEditor;
function showComputerActions(id, app = '') {
  const entry = ovList.find(e => e.id === id);
  const list = ovSt.get(id)?.data?.windows || [];
  if (!entry?.c) return;
  const metadata = linkForComputerKey(entry.c.key)?.metadata;
  const catalog = metadata?.get('agentCatalog')?.agents || [];
  app ||= list.find(w => w.windowId === entry.c.windowId)?.app || list[0]?.app || publicAgentCatalog.find(entry => entry.window?.preferredDesktop)?.app;
  const attr = `data-computer-id="${esc(id)}"`;
  const services = metadata?.get('windows')?.list || [];
  const agentRank = key => {
    const info = catalog.find(a => a.app === key);
    const ready = services.some(w => w.app === key) || list.some(w => w.app === key && (!usesServiceEntry(key) || w.projectAddressed));
    if (ready || info?.running) return 0;
    if (info?.installed === true) return 1;
    return 2;
  };
  const tabs = Object.keys(agentNames).sort((a, b) => agentRank(a) - agentRank(b)).map(key => {
    const name = agentNames[key];
    const rank = agentRank(key);
    const icon = ovAg(key);
    const stateCls = rank === 0 ? ' isReady' : rank === 2 ? ' isUnavailable' : '';
    return `<button type="button" class="paramBtn${stateCls}${key === app ? ' cur' : ''}" data-computer-app="${key}" ${attr} aria-pressed="${key === app}">${icon}<span class="agentTabLabel">${name}</span><span class="agentTabDot" aria-hidden="true"></span></button>`;
  }).join('');
  const projects = list.filter(w => w.app === app);
  const targetAttr = w => `data-computer-target="${esc(JSON.stringify(w.projectAddressed
    ? ovTarget({ ...w, comp: id }) : { computer: id, win: w.win, windowId: w.windowId }))}"`;
  const addressed = projects.filter(w => w.projectAddressed);
  const unscoped = projects.filter(w => !w.projectAddressed);
  const selected = unscoped.find(w => w.windowId === entry.c.windowId) || unscoped[0];
  const service = services.find(w => w.app === app);
  const target = usesServiceEntry(app) ? service && { win: service.id, windowId: selected?.windowId || '' }
    : selected || service && { win: service.id, windowId: '' };
  const choices = addressed.map(w => `<button class="opt" data-computer-action ${targetAttr(w)}><span class="lbl ovRaw">${esc(w.project)}<span class="sub">${esc(w.transportLabel)}</span></span></button>`).join('');
  const agent = catalog.find(a => a.app === app);
  const hint = agentAvailabilityNote(agent);
  const missing = `${hint ? `<p class="hint">${esc(hint)}</p>` : ''}${agent?.installed === true && !agent.running && agent.launchSupported ? `<button class="opt" data-computer-launch="${esc(app)}" ${attr}>${I18N.tr('启动')} ${esc(agentNames[app])}</button>` : ''}`;
  openSheet('computer-actions', `<h3>${I18N.tr('项目与会话')}</h3><p class="hint">${esc(entry.name)}</p><div class="pSec">${I18N.tr('选择 Agent')}</div><div class="computerAgentTabs">${tabs}</div>${target ? `<button class="opt" data-computer-action ${targetAttr(target)}>${I18N.tr('项目与会话')}</button>` : ''}${choices || (target ? '' : missing)}`);
}

function agentButton(a, showProject = false) {
  const project = showProject && a.window ? `<span class="sub">${esc(a.window)}</span>` : '';
  const label = a.ui ? esc(a.title) : `<span class="lbl">${esc(a.title)}${project}</span>`;
  if (batchActive()) {
    if (a.ui) return '';
    const checked = agentBatch.selected.has(a.id);
    return `<button class="opt${checked ? ' cur' : ''}" data-agent-batch-id="${esc(a.id)}" role="checkbox" aria-checked="${checked}" ${a.running || agentBatch.running ? 'disabled' : ''}><span>${checked ? '☑' : '☐'}</span>${label}${a.running ? '<span class="tag">运行中</span>' : ''}</button>`;
  }
  if (a.loadWindow) return `<button class="opt" data-project-load="${esc(a.loadWindow)}">${esc(a.title)}</button>`;
  const tags = a.running ? '<span class="tag">运行中</span>' : '';
  const main = `<button class="opt ${a.current ? 'cur' : ''}" data-agent="${esc(a.id)}" data-agent-title="${esc(a.title)}">${label}${tags}</button>`;
  if (a.ui || (!String(a.id || '').startsWith('thread:') && !['Cursor', 'Devin'].includes(currentAppName))) return main;
  const favorite = !!a.favorite;
  return `<div class="optRow">${main}<button type="button" class="agentFavBtn${favorite ? ' on' : ''}" data-agent-favorite="${esc(a.id)}" data-agent-favorite-value="${favorite ? '0' : '1'}" title="${favorite ? '取消常用' : '设置为常用'}" aria-label="${favorite ? '取消常用' : '设置为常用'}">${favorite ? '★' : '☆'}</button><button type="button" class="agentMoreBtn" data-agent-menu="${esc(a.id)}" data-agent-menu-title="${esc(a.title)}" title="更多操作" aria-label="更多操作">…</button></div>`;
}
let pendingProjectReveal = null, projectRevealRevision = 0;
for (const event of ['touchstart', 'pointerdown', 'wheel', 'keydown']) $('sheet').addEventListener(event, () => {
  pendingProjectReveal = null;
  projectRevealRevision++;
}, { passive: true });
function revealProjectSessions(button) {
  const key = button.dataset.projectFold;
  if (!key) return;
  pendingProjectReveal = { key, owner: agentListKey() };
  const sheet = $('sheet');
  sheet.scrollTop += button.getBoundingClientRect().top - sheet.getBoundingClientRect().top - 16;
  if (!button.nextElementSibling?.querySelector('[data-project-load]')) pendingProjectReveal = null;
}
function foldSection(name, inner, open, count, key) {
  if (!name) return inner;
  return `<button type="button" class="fold" data-fold data-project-fold="${esc(key)}" aria-expanded="${open ? 'true' : 'false'}"><span class="lbl">${esc(name)}</span><span class="tag">${count}</span><span class="chev">${open ? '▾' : '▸'}</span></button><div class="foldBody"${open ? '' : ' hidden'}>${inner}</div>`;
}
function agentFilterSlider(filters) {
  return `<div class="agentSessionFilter${filters.session === 'common' ? ' common' : ''}" role="group" aria-label="会话筛选">${Object.entries(agentFilterLabels).map(([value, text]) => `<button type="button" aria-pressed="${filters.session === value}" data-agent-filter-value="${value}">${text}</button>`).join('')}</div>`;
}
function showAgentActions(id, title, actions = null, target = null, anchor) {
  agentActionTarget = target;
  const current = !target && (agentLists.get(agentListKey()) || []).find(a => a.id === id);
  const codexThread = agentFlag(target?.app || currentApp, 'window', 'compositeThreadKey') && String(id).startsWith('thread:');
  const favorite = target ? target.favorite : agentFavoriteState(id);
  const fusion = target?.fusion;
  const disabled = target?.off ? ' disabled' : '';
  const nativeDisabled = target?.off || target?.dormant ? ' disabled' : '';
  const rows = [
    current?.current ? '' : `<button class="opt" data-agent-action="open" data-agent-action-id="${esc(id)}" data-agent-action-title="${esc(title)}"${target?.dormant && !target.workspace ? ' disabled' : ''}><span class="lbl">${fusion ? I18N.tr('打开主对话') : '打开会话'}</span></button>`,
    (fusion ? target.resultKey && ['done', 'err'].includes(target.state)
      : target?.state === 'done' || target?.state === 'err' && ovFailureMarker(target.run))
      ? '<button class="opt" data-agent-action="read"><span class="lbl">已读</span></button>' : '',
    `<button class="opt" data-agent-action="favorite" data-agent-action-id="${esc(id)}"${disabled}><span class="lbl">${target ? favorite ? '取消收藏' : '收藏' : favorite ? '取消常用' : '设置为常用'}</span></button>`,
    codexThread ? `<button class="opt" data-agent-action="copyLink" disabled aria-busy="${!target?.off}"><span class="lbl">复制会话链接</span></button>` : '',
    ...(actions || (codexThread ? ['rename', 'archive'] : [])).map(action => `<button class="opt${['delete', 'archive', 'remove'].includes(action) ? ' danger' : ''}" data-agent-action="${action}" data-agent-action-id="${esc(id)}" data-agent-action-title="${esc(title)}"${nativeDisabled}><span class="lbl">${fusion ? I18N.tr(({ tasks: '查看任务', config: '工作台设置', rename: '重命名', stop: '停止工作台', remove: '删除工作台' })[action]) : ({ rename: '重命名', delete: '删除', fork: '分叉会话', close: '关闭会话' })[action] || (codexThread ? '删除／归档' : '归档')}</span></button>`),
    target?.off ? '<div class="hint">电脑离线，连接后可管理会话</div>' : target?.dormant ? '<div class="hint">项目窗口已关闭，打开对话后可重命名或归档／删除</div>' : actions === null && !codexThread ? '<div class="hint">正在读取会话操作…</div>' : '',
  ].filter(Boolean).join('');
  const owner = (target ? `<div class="hint">${esc(ovCompName(target.comp))} · ${esc(target.projName)} · ${esc(ovAgName(target))}</div>` : '')
    + (fusion && target.removal ? `<div class="hint">${I18N.tr('原生会话清理')} ${target.removal.done}/${target.removal.total}${target.removal.error ? `<br>${esc(target.removal.target.app)} · ${esc(target.removal.target.label || I18N.tr('主 Agent'))}：${esc(I18N.tr(target.removal.error))}` : ''}</div>` : '');
  openSheet('agent-actions', `<h3>${esc(title)}</h3>${owner}${rows || '<div class="hint">没有可用操作。</div>'}`,
    anchor ? { anchor, placement: 'popover' } : undefined);
  if (codexThread && !target?.off) {
    const requestId = ++agentActionRequest;
    const copyTarget = target || { comp: currentComputer().id, win: currentApp, windowId: id.split(':')[1], threadId: agentThreadKey({ id }, currentApp) };
    const active = () => sheetKind === 'agent-actions' && agentActionTarget === target && agentActionRequest === requestId;
    ovSessionRequest(copyTarget, 'copyLink').then(value => {
      if (!active()) return;
      const button = $('sheet').querySelector('[data-agent-action="copyLink"]');
      button.dataset.copyLink = value.text;
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }).catch(error => {
      if (!active()) return;
      $('sheet').querySelector('[data-agent-action="copyLink"]').removeAttribute('aria-busy');
      $('sheet').insertAdjacentHTML('beforeend', `<div class="hint">${esc(error.message)}</div>`);
    });
  }
  if (actions === null && !codexThread && !target?.off && !target?.dormant) {
    if (target) {
      const requestId = ++agentActionRequest;
      const active = () => sheetKind === 'agent-actions' && agentActionTarget === target && agentActionRequest === requestId;
      ovSessionRequest(target, 'actions').then(message => {
        if (active()) showAgentActions(id, title, message.actions, target);
      }).catch(error => {
        if (!active()) return;
        showAgentActions(id, title, [], target);
        $('sheet').insertAdjacentHTML('beforeend', `<div class="hint">${esc(error.message)}</div>`);
      });
      return;
    }
    pendingAgentActions = { id, title, requestId: ++agentActionRequest };
    send({ t: 'sessionActions', id, requestId: agentActionRequest });
  }
}
function receiveAgentActions(message) {
  if (agentActionTarget || sheetKind !== 'agent-actions' || message.app !== currentApp || message.requestId !== agentActionRequest) return;
  if (pendingAgentActions?.id === message.id) showAgentActions(message.id, pendingAgentActions.title, message.actions);
}
function renderAgentList() {
  const list = agentLists.get(agentListKey());
  if (list) showAgents(list);
  else openAgentList();
}
const agentStatusKey = (host, thread) => JSON.stringify([host || '', thread]);
function agentListSessionState(row, states) {
  if (row.waiting) return 'wait';
  if (row.running === true) return 'run';
  return states.get(agentStatusKey(row.host, agentThreadKey(row)))
    || (row.statusKnown === false || row.run?.status === 'unknown' ? 'unknown' : 'idle');
}
function showAgents(list) {
  const currentThread = agentThreadKey({ id: currentComputer()?.threadId });
  list = list.map(a => ({ ...a, current: a.ui ? a.current : !!currentThread && agentThreadKey(a) === currentThread,
    window: cleanWindowTitle(a.window), group: cleanWindowTitle(a.group), title: cleanWindowTitle(a.title) }));
  const keep = sheetKind === 'agents';
  const scroll = keep ? $('sheet').scrollTop : 0;
  const revision = projectRevealRevision;
  const opened = keep ? new Set([...$('sheet').querySelectorAll('button.fold[aria-expanded="true"]')].map(n => n.dataset.projectFold)) : null;
  const filters = currentAgentFilters();
  const computer = ovList.find(entry => entry.id === currentComputer()?.id);
  const source = computer && ovSt.get(computer.id);
  const states = new Map(source?.data ? ovRecsOf(computer, source).filter(row => row.app === currentApp)
    .map(row => [agentStatusKey(row.host, row.threadId), row.state]) : []);
  list = list.map(row => {
    const info = agentUsageInfo(row);
    return { ...info, state: agentListSessionState(info, states), used: info.lastUsed };
  }).sort(ovCompare);
  const visible = list.filter(a => a.ui || filters.session === 'all' || a.common === (filters.session === 'common'));
  const unknown = visible.filter(a => !a.ui && a.state === 'unknown');
  const byWindow = new Map();
  for (const a of visible) {
    if (!a.ui && a.state === 'unknown') continue;
    const win = a.window || '';
    if (!byWindow.has(win)) byWindow.set(win, []);
    byWindow.get(win).push(a);
  }
  const anyCurrent = visible.some(a => a.current && a.state !== 'unknown');
  let firstVisible = true;
  const rows = [...byWindow].map(([win, items]) => {
    if (filters.session !== 'all' && !items.some(a => !a.ui)) return '';
    const loose = [];
    const groups = [];
    for (const a of items) {
      if (!a.group) { loose.push(a); continue; }
      let g = groups.find(x => x.name === a.group);
      if (!g) groups.push(g = { name: a.group, items: [] });
      g.items.push(a);
    }
    loose.sort((a, b) => Number(!!b.ui) - Number(!!a.ui));
    const body = loose.map(a => agentButton(a)).join('') + groups.map(g => foldSection(
      g.name, g.items.map(a => agentButton(a)).join(''), opened ? opened.has(JSON.stringify([win, g.name])) : g.items.some(a => a.current), g.items.length, JSON.stringify([win, g.name]),
    )).join('');
    if (!win) return body;
    const key = JSON.stringify([win]);
    const open = opened ? opened.has(key) : items.some(a => a.current) || (!anyCurrent && firstVisible);
    firstVisible = false;
    return foldSection(win, body, open, items.length, key);
  }).join('') + (unknown.length ? foldSection(I18N.tr('状态待确认'), unknown.map(a => agentButton(a, true)).join(''),
    opened?.has('status:unknown'), unknown.length, 'status:unknown') : '');
  const batch = batchActive();
  const progress = batch && agentBatch.progress;
  const manage = batch ? `<button class="opt" data-agent-batch="select" ${agentBatch.running ? 'disabled' : ''}>全选当前筛选结果</button><button class="opt" data-agent-batch="remove" ${!agentBatch.selected.size || agentBatch.running ? 'disabled' : ''}>删除／归档所选会话（${agentBatch.selected.size}）</button><button class="opt" data-agent-batch="${agentBatch.running ? 'cancel' : 'exit'}">${agentBatch.running ? '取消剩余操作' : '完成管理'}</button>${progress ? `<div class="hint">已处理 ${progress.results.length}/${progress.total}${progress.cancelled ? ' · 已取消' : ''}${progress.results.filter(r => !r.ok).map(r => `<p>${esc((list.find(a => a.id === r.id)?.title || r.id) + '：' + r.error)}</p>`).join('')}</div>` : ''}` : '<button class="opt" data-agent-batch="start">批量管理会话</button>';
  const html = `<div class="agentSheetTitle"><h3>项目与会话</h3>${agentFilterSlider(filters)}</div>${batch ? '' : '<button class="opt" data-act="agentsRefresh">刷新项目与会话</button><button class="opt" data-act="projects"><span class="lbl">选择文件夹／新建项目</span></button><button class="opt" data-act="projectNewChat"><span class="lbl">在当前项目新建会话</span></button><button class="opt" data-project-windows>项目窗口</button>'}${manage}${rows || `<div class="hint">${esc(appMessage('没有找到 {app} 的 Agent。请在电脑上打开对应的会话窗口。'))}</div>`}`;
  if (keep) {
    const template = document.createElement('template');
    template.innerHTML = html;
    const old = [...$('sheet').children];
    syncChildren($('sheet'), [...template.content.children].map(node => old.find(el => el.outerHTML === node.outerHTML) || node));
  } else openSheet('agents', html);
  if (keep) requestAnimationFrame(() => {
    if (sheetKind !== 'agents' || revision !== projectRevealRevision) return;
    const target = pendingProjectReveal?.owner === agentListKey() && [...$('sheet').querySelectorAll('[data-project-fold]')].find(b => b.dataset.projectFold === pendingProjectReveal.key && b.getAttribute('aria-expanded') === 'true');
    if (target) revealProjectSessions(target);
    else { pendingProjectReveal = null; $('sheet').scrollTop = scroll; }
  });
}
$('sheet').addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (sheetKind === 'main' && b.dataset.startView) {
    store.set('start-view', b.dataset.startView);
    const slider = b.closest('.agentSessionFilter');
    slider.classList.toggle('common', b.dataset.startView === 'conversation');
    slider.querySelectorAll('[data-start-view]').forEach(option => option.setAttribute('aria-pressed', String(option === b)));
    return;
  }
  if (sheetKind === 'project-windows') {
    const change = { ...(b.dataset.windowKey ? { window: b.dataset.windowKey } : {}) };
    for (const field of ['enabled', 'owned', 'keep']) if (b.hasAttribute('data-window-' + field)) change[field] = b.getAttribute('data-window-' + field) === '1';
    return send({ t: 'projectWindowSet', change });
  }
  if (sheetKind !== 'agents') return;
  if (b.hasAttribute('data-project-windows')) return send({ t: 'projectWindows' });
  if (b.dataset.agentBatch) {
    const act = b.dataset.agentBatch;
    if (act === 'start') agentBatch = { key: agentListKey(), selected: new Set(), running: false };
    if (act === 'exit') agentBatch = null;
    if (act === 'select') {
      agentBatch.selected.clear();
      for (const row of (agentLists.get(agentListKey()) || []).map(agentUsageInfo))
        if (!row.ui && !row.running && (currentAgentFilters().session === 'all' || row.common)) agentBatch.selected.add(row.id);
    }
    if (act === 'cancel') send({ t: 'sessionBatchCancel', requestId: agentBatch.requestId });
    if (act === 'remove') {
      if (!await ask(`删除或归档所选 ${agentBatch.selected.size} 个会话？\n逐条执行桌面端支持的操作，成功后无法通过取消恢复。`, '继续')) return;
      agentBatch.requestId = String(Date.now());
      agentBatch.running = true;
      if (!send({ t: 'sessionBatch', ids: [...agentBatch.selected], requestId: agentBatch.requestId })) agentBatch.running = false;
    }
    return renderAgentList();
  }
  if (b.dataset.agentBatchId && batchActive() && !agentBatch.running) {
    const id = b.dataset.agentBatchId;
    if (agentBatch.selected.has(id)) agentBatch.selected.delete(id); else agentBatch.selected.add(id);
    return renderAgentList();
  }
  if (b.dataset.agentFavorite) {
    setAgentFavorite(b.dataset.agentFavorite, b.dataset.agentFavoriteValue === '1');
    return;
  }
  if (b.dataset.agentMenu) {
    showAgentActions(b.dataset.agentMenu, b.dataset.agentMenuTitle || '会话操作', null, null, b);
    return;
  }
  if (b.dataset.agentFilterValue) {
    setAgentFilter(b.dataset.agentFilterValue);
    return renderAgentList();
  }
});
$('title').onclick = () => {
  if (document.body.matches('.split')) return openAgentList();
  send({ t: 'windows' }); showWindows($('title'));
};

function showAgentManager(refresh = false) {
  if (refresh) {
    send({ t: 'connAgents' });
    for (const app of CONN_AGENTS) requestCompatibility(app.app, true);
  }
  const catalog = agentCatalog(), selected = startupAgents();
  const rows = (catalog || []).map(a => ({ ...CONN_AGENTS.find(r => r.app === a.app), ...a }));
  const known = rows.filter(a => a.installed === true), unknown = rows.filter(a => a.installed === null), missing = rows.filter(a => a.installed === false);
  const row = a => {
    const ready = agentReports.get(agentComputerKey())?.find(r => r.app === a.app)?.windows;
    if (agentFlag(a.app, 'window', 'manualServerEndpoint')) {
      const note = connLaunchNote(a) || (ready || a.running ? '已连接' : a.reason || '未启动 · 点击启动后在后台运行');
      return `<label class="opt agentManageRow"><span class="optLogo" data-logo="${esc(a.app)}"></span><span class="lbl">${esc(a.name)}<span class="sub">${esc(I18N.tr(note))}</span></span>${a.installed === true ? `<input type="checkbox" data-agent-start="${esc(a.app)}" aria-label="${esc(a.name)}" ${selected.includes(a.app) ? 'checked' : ''}>` : ''}</label>`;
    }
    if (a.onDemand) {
      const note = ready ? '已连接' : agentAvailabilityNote(a) || (a.installed ? '按需运行，无需启动' : '未安装');
      return `<label class="opt agentManageRow"><span class="optLogo" data-logo="${esc(a.app)}"></span><span class="lbl">${esc(a.name)}<span class="sub">${esc(I18N.tr(note))}</span></span></label>`;
    }
    const note = ready ? '已连接' : connLaunchNote(a) || agentAvailabilityNote(a) || (a.installed === null ? '安装状态待确认' : '');
    return `<label class="opt agentManageRow"><span class="cTile cBrand agentManageLogo"><img class="on-dark" src="${esc(agentBrand(a.app, 'dark'))}" alt=""><img class="on-light" src="${esc(agentBrand(a.app, 'light'))}" alt=""></span><span class="lbl">${esc(a.name)}${note ? `<span class="sub">${esc(I18N.tr(note))}</span>` : ''}</span>${a.installed === true ? `<input type="checkbox" data-agent-start="${a.app}" aria-label="${esc(a.name)}" ${selected.includes(a.app) ? 'checked' : ''}>` : ''}</label><details data-compatibility-app="${a.app}" ${compatibilityOpen.has(compatibilityKey(a.app)) ? 'open' : ''}><summary>${esc(I18N.tr('版本与适配'))}</summary><pre class="hint">${esc(compatibilityText(a.app))}</pre><button class="opt" data-compatibility-refresh="${a.app}">${esc(I18N.tr('重新检查适配'))}</button></details>`;
  };
  openSheet('agent-manager', `<h3>Agent 管理</h3><p class="hint">${esc(currentComputer()?.name || I18N.tr('当前电脑'))} · ${I18N.tr('选择仅记录启动偏好，不会关闭正在运行的 Agent。')}</p>
    <div class="optRow"><button class="opt" data-act="agentRefresh">重新检测</button><button class="opt" data-act="agentBack">返回菜单</button></div>
    ${!catalog ? '<p class="hint">正在检测已安装的 Agent…</p>' : ''}
    ${catalog ? `<section class="agentManageSection"><div class="pSec">已安装</div>${known.map(row).join('') || '<p class="hint">未检测到已安装的 Agent</p>'}
    <button class="opt" data-act="agentStart" ${selectedLaunchAgents().length ? '' : 'disabled'}>启动所选 Agent</button></section>
    ${unknown.length ? `<section class="agentManageSection"><div class="pSec">待确认</div>${unknown.map(row).join('')}</section>` : ''}
    <section class="agentManageSection"><div class="pSec">未安装</div>${missing.map(a => `<button class="opt" data-act="agentInstall" data-agent="${a.app}"><span class="lbl">${a.name}<span class="sub">查看安装与启动指引</span></span><span class="tag">›</span></button>`).join('') || '<p class="hint">没有未安装的 Agent</p>'}</section>` : ''}
    <p class="hint">${I18N.tr('Codex 需要 VS Code 和 Codex 扩展；调试端口未开启不代表没有安装。')}</p>`);
}

function bindAgentManagementSheetEvents() {
  $('sheet').addEventListener('click', e => {
    const app = e.target.closest('[data-compatibility-refresh]')?.dataset.compatibilityRefresh;
    if (app) { requestCompatibility(app, true); showAgentManager(); }
  });
  $('sheet').addEventListener('change', e => {
    const app = e.target.dataset.agentStart;
    if (!app) return;
    const selected = new Set(startupAgents());
    e.target.checked ? selected.add(app) : selected.delete(app);
    store.set('agent-start:' + agentComputerKey(), JSON.stringify([...selected]));
    showAgentManager();
  });
}
