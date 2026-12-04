/* ---------- overview: projects grouped by computer → sessions ---------- */
const OV_ROOT = { level: 'sessions', comp: null, proj: null, open: null, query: '', status: 'total' };
const ovLevel = level => ({ work: 'fusion', 'peer-tasks': 'devices', 'device-control': 'devices' })[level]
  || (['sessions', 'projects', 'favorites', 'fusion', 'devices'].includes(level) ? level : OV_ROOT.level);
const ovS = { ...OV_ROOT, level: ovLevel(store.get('ov-level')) };
const ovIsOverview = () => ['sessions', 'projects', 'favorites'].includes(ovS.level);
const OV_RANK = { done: 0, wait: 1, err: 1, run: 2, idle: 3, unknown: 4 };
const OV_AGENT = { cursor: 'Cursor', devin: 'Devin', codex: 'Codex', opencode: 'OpenCode', claude: 'Claude Code' };
const OV_EN = {
  '返回概览': 'Back to overview', '上一级': 'Up one level', '菜单': 'Menu', '全部': 'All', '在线': 'Online', '项目': 'Projects', '会话': 'Sessions',
  '工作台': 'Workbench', '文件': 'Files', 'RA 终端': 'Terminal', '待确认': 'Needs approval', '传输': 'Transfer', '新建': 'New',
  '未读取到有改动的会话': 'No sessions with reported changes', '查看改动的会话': 'Sessions with changes',
  '概览': 'Overview', '全部电脑': 'All computers', '电脑范围': 'Computer scope', '不常用': 'Infrequent', '打开对话': 'Open conversation', '进行中': 'In progress',
  '查找地址…': 'Finding address…', '连接电脑…': 'Connecting…', '正在读取项目与会话…': 'Loading projects and sessions…',
  '正在验证设备…': 'Verifying device…', '正在恢复连接…': 'Restoring connection…',
  '暂时无法连接，已暂停自动重试': 'Unavailable; automatic retries paused',
  '重新连接': 'Reconnect', '重新授权': 'Authorize again', '连接详情': 'Connection details', '等待连接…': 'Waiting to connect…',
  '正在读取最新消息…': 'Loading the latest message…', '暂无可读取的摘要': 'No readable preview available', '暂无文本消息': 'No text messages yet', '摘要读取失败': 'Could not load the preview',
  '需要你': 'Needs you', '运行中': 'Running', '正在工作': 'Working', '已停止': 'Stopped', '已完成': 'Done', '空闲': 'Idle', '不活跃': 'Inactive', '全部会话': 'All sessions', '离线': 'Offline', '问题': 'Question',
  '等你确认': 'Waiting for you', '执行': 'Executing', '小修': 'Fixing', '已结束': 'Finished', '还没有配对的电脑': 'No paired computers yet',
  '打开项目': 'Open project', '个文件': 'files', '连接中…': 'Connecting…', '尚未连接': 'Not connected yet', '已发送': 'Sent', '操作失败': 'Action failed',
  '收藏': 'Favorites', '收藏会话': 'Favorite sessions', '还没有收藏会话': 'No favorite sessions yet', '长按会话卡片可收藏': 'Hold a session card to add it to favorites',
  '项目未打开': 'Project closed', '项目窗口已关闭，点击打开对话后加载': 'Project closed. Open the conversation to load it.',
  '尚未读取到项目路径，请在电脑上打开项目后重试': 'Project path unavailable. Open the project on the computer and try again.',
  '全选当前范围': 'Select this scope', '批量收藏': 'Add favorites', '删除／归档': 'Delete / archive', '退出管理': 'Done', '停止剩余操作': 'Stop remaining',
  '模型未提供': 'Model unavailable', '未提供任务进度': 'No task progress provided', '正在读取运行状态…': 'Loading run status…', '任务进度': 'Task progress',
  '更多操作': 'More actions', '本次发送': 'Send this message', '输入工具': 'Input tools',
  '状态待确认': 'Status unavailable', '执行失败': 'Failed', '其余项目仍在读取…': 'Loading remaining projects…',
  '项目读取失败': 'Could not load projects',
};
const ovT = s => I18N.lang === 'en' && OV_EN[s] || s;
const OV_ICON = {
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  workbench: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M3 13h18m-10 0v2h2v-2"/></svg>',
  diff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M4 8h8m-4-4v8m4 4h8M5 20 19 4"/></svg>',
  terminal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3m6 0h4"/></svg>',
  sync: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 16V4m0 0-4 4m4-4 4 4m6 0v12m0 0-4-4m4 4 4-4"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="12" cy="19" r="1.5"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/></svg>',
  star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="m12 3 2.8 5.7 6.3.9-4.5 4.4 1.1 6.2-5.7-3-5.7 3 1.1-6.2L3 9.6l6.2-.9z"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
  fusion: '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="logo-fusion.svg#fusion"/></svg>',
  peers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4" width="7" height="6" rx="1.2"/><rect x="14.5" y="14" width="7" height="6" rx="1.2"/><path d="M6 10v2h12v2M4 12h4m8 10h4"/></svg>',
};
const ovSt = new Map(), ovBusy = new Set(), ovErr = new Map();
const ovCollapsed = new Set();
const ovExpanded = new Set();
const ovPreviews = new Map();
let ovPreviewOwner = null;
const ovMain = $('overview').querySelector('.ov-main');
const ovDone = (() => { try { return JSON.parse(store.get('ov-done') || '{}'); } catch { return {}; } })();
const ovStoppedSeen = JSON.parse(store.get('ov-stopped-seen') || '{}');
let ovEnterRequested = false;
let ovOpening = null;
let ovOpenRequest = 0;
let ovToolState = null;
const ovComposerControls = { mic: $('mic'), stop: $('stop'), attachments: $('attachments').parentElement };
let ovBatch = null;
let ovList = [], ovPaint = '', ovCrumbsPaint = '', ovBoardPaint = '', ovSig = [], ovScroll, ovEditing = null;
const ovTn = new Map();
const ovTname = k => { let n = ovTn.get(k); if (!n) ovTn.set(k, n = 'ov-t' + (ovTn.size + 1)); return n; };

const ovFmt = ms => { const m = Math.max(1, Math.round(ms / 60000)); return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h ' + (m % 60) + 'm'; };
const ovAg = app => `<span class="ov-ag"><img class="on-dark" src="logo-${app}-dark.svg" alt=""><img class="on-light" src="logo-${app}-light.svg" alt=""></span>`;
const ovLogo = (inner, cls = '') => `<span class="ov-logo${cls}">${inner}</span>`;
const ovText = (raw, ui) => raw ? `<span class="ovRaw">${esc(raw)}</span>` : ui ? `<span>${ovT(ui)}</span>` : '';
const ovRecLogo = (r, extra = '') => r.fusion ? ovLogo(ovAg(r.main.app) + extra) : ovLogo(ovAg(r.app) + extra);
const ovAgName = r => r.fusion ? `${I18N.tr('自主编排')} · ${OV_AGENT[r.main.app]}` : OV_AGENT[r.app] || r.app;
const ovTarget = x => ({ computer: x.comp, win: x.win, windowId: x.windowId, threadId: x.threadId || '',
  ...(x.dormant ? { project: { root: x.workspace, host: x.host } } : {}) });
const ovNativeKey = (comp, s) => `${comp}|${s.projectId}|${s.threadId || s.win}`;
const ovRank = r => OV_RANK[r.state];
const ovRecency = r => Math.max(r.start || 0, r.ended || 0, r.used || 0);
const ovCount = recs => recs.reduce((k, r) => (k[r.state]++, k), { wait: 0, run: 0, err: 0, done: 0, idle: 0, unknown: 0 });
const ovCompare = (a, b) => ovRank(a) - ovRank(b) || ovRecency(b) - ovRecency(a);
const ovAggregate = (recs, loading = false) => {
  const counts = ovCount(recs), state = loading ? 'unknown' : counts.wait ? 'wait' : counts.err ? 'err' : counts.run ? 'run'
    : counts.unknown ? 'unknown' : counts.done ? 'done' : 'idle';
  return { counts, state, used: Math.max(0, ...recs.map(ovRecency)) };
};
const ovCompName = id => ovList.find(e => e.id === id)?.name || '';
const ovSessionIdentity = r => r.key;
const ovCanManage = r => !!r && !r.fusion && !r.off && !!r.threadId;
const ovContext = r => `${r.projName} · ${ovAgName(r)}`;
const ovOn = e => ovComputerStatus(e) === 'online';

function ovComputerStatus(e, st = ovSt.get(e.id)) {
  const link = e.c && linkForComputerKey(e.c.key), status = st?.dataStatus || 'loading';
  if (e.foreign) return status;
  if (link?.phase === 'identity') return 'offline';
  if (link?.rejected) return 'auth';
  if (status === 'old') return status;
  if (navigator.onLine === false || link?.phase === 'paused') return 'offline';
  if (link?.socket?.readyState < 2) {
    return link.authed && (st?.data?.ready || st?.data?.partial || st?.data?.errors?.length) ? 'online' : 'loading';
  }
  if (link?.retry != null || link?.attempt) return 'loading';
  if (link?.socket?.readyState >= 2) return 'offline';
  return status === 'online' ? 'loading' : status;
}

function ovStOf(id) {
  let st = ovSt.get(id);
  if (!st) {
    ovSt.set(id, st = { dataStatus: 'loading', stage: 0, data: null, offset: 0, seen: 0, fetched: false, prev: new Map(), first: new Map(), flight: null,
      get failure() { return this.link?.failure; } });
    ovCollapsed.add(id);
  }
  return st;
}
function ovPrune() {
  const midnight = new Date().setHours(0, 0, 0, 0);
  for (const k in ovDone) if (!(ovDone[k].at >= midnight)) delete ovDone[k];
}
async function ovSync() {
  const list = [];
  for (const [index, c] of loadComputers().entries()) {
    list.push({ id: c.id || await computerIdFromKey(c.key), c, index, name: c.name || '电脑', foreign: !!c.discovery && new URL(c.discovery).origin !== location.origin });
  }
  for (const b of loadComputerBookmarks()) if (!list.some(e => e.id === b.id)) list.push({ id: b.id, name: b.name, foreign: true });
  ovList = list;
}
function ovPoll() {
  if (document.visibilityState !== 'visible') return;
  ovSync().then(() => {
    for (const e of ovList) if (e.c && !e.foreign) ovFetch(e);
    ovRefreshPreview();
    ovRender();
  });
}
function ovRefreshPreview() {
  const r = ovS.open && !document.body.classList.contains('conv') && ovRecs().find(r => r.key === ovS.open && !r.fusion && !r.off && !r.dormant);
  if (ovPreviewOwner && ovPreviewOwner.key !== r?.key) {
    ovPreviewOwner.controller.abort();
    ovPreviewOwner = null;
  }
  if (!r || document.visibilityState !== 'visible') return;
  let preview = ovPreviews.get(r.key);
  if (preview?.flight || preview?.at && Date.now() - preview.at < 3500) return;
  if (!preview) {
    ovPreviews.set(r.key, preview = {});
    if (ovPreviews.size > 12) ovPreviews.delete(ovPreviews.keys().next().value);
  }
  const entry = ovList.find(e => e.id === r.comp), controller = new AbortController();
  const owner = ovPreviewOwner = { key: r.key, controller };
  const route = '/api/overview/preview?' + new URLSearchParams({ win: r.win, windowId: r.windowId, threadId: r.threadId });
  preview.flight = (async () => {
    try {
      const headers = await entryHeaders(entry.c, 'GET', route);
      const res = await fetch(entry.c.relay + route, { cache: 'no-store', headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
      const value = await res.json();
      if (ovPreviewOwner !== owner || ovS.open !== r.key || controller.signal.aborted) return;
      if (!res.ok) throw new Error(value.error || ovT('摘要读取失败'));
      if (value.computer !== r.comp || value.win !== r.win || value.windowId !== r.windowId || value.threadId !== r.threadId) throw new Error(ovT('摘要读取失败'));
      preview.value = value;
      preview.error = '';
    } catch (error) {
      if (controller.signal.aborted) return;
      preview.error = error.message;
    } finally {
      preview.at = Date.now();
      preview.flight = null;
      if (ovPreviewOwner === owner) { ovPreviewOwner = null; ovRender(); }
    }
  })();
}
function ovPreviewHtml(r) {
  if (r.dormant) return `<div class="ov-hint">${ovT(r.workspace ? '项目窗口已关闭，点击打开对话后加载' : '尚未读取到项目路径，请在电脑上打开项目后重试')}</div>`;
  if (r.fusion || r.off) return r.last ? `<div class="ov-last">${ovText(r.last)}</div>` : '';
  const preview = ovPreviews.get(r.key);
  const hint = preview?.error ? ovT('摘要读取失败') + '：' + preview.error
    : !preview?.value ? ovT('正在读取最新消息…')
    : !preview.value.available ? ovT('暂无可读取的摘要')
    : !preview.value.last ? ovT('暂无文本消息') : '';
  return (hint ? `<div class="ov-hint">${esc(hint)}</div>` : `<div class="ov-last" data-ov-scroll="preview:${esc(r.key)}">${ovText(preview.value.text)}</div>`)
    + ovContextMeta(r, preview?.value);
}
// Model, latest tool and context usage of the last turn, for agents that report context here.
function ovContextMeta(r, value) {
  if (!value?.context) return '';
  const { pct, used, limit } = value.context, tool = r.state !== 'run' && value.tools?.at(-1);
  const usage = pct == null ? I18N.tr('尚未统计') : `${pct}%` + (used == null || !limit ? '' : ` · ${fmtTok(used)} / ${fmtTok(limit)}`);
  return '<div class="ov-meta">' + (r.state !== 'run' && value.model ? `<span class="ovRaw">${esc(value.model)}</span>` : '')
    + (tool ? `<span class="ovRaw">${tool.state === 'done' ? '✓' : tool.state === 'error' ? '!' : '◌'} ${esc(tool.label.slice(0, 80))}</span>` : '')
    + `<span>${I18N.tr('上下文')} ${esc(usage)}</span></div>`;
}
function ovFetch(e, updated = false) {
  const st = ovStOf(e.id);
  if (!computerRetryAllowed(e.c)) return Promise.resolve();
  if (st.flight) {
    st.refresh ||= updated;
    return st.flight;
  }
  st.flight = ovLoad(e, st).catch(error => { st.dataStatus = 'offline'; st.dataError = error.message; }).finally(() => {
    st.flight = null;
    if (st.refresh) {
      st.refresh = false;
      ovFetch(e);
    }
    ovRender();
  });
  return st.flight;
}
async function ovRead(c, relay) {
  const res = await fetch(relay + '/api/overview', { cache: 'no-store', signal: AbortSignal.timeout(8000), headers: await entryHeaders(c, 'GET', '/api/overview') }).catch(() => null);
  if (!res) return { down: true };
  if (res.status === 401) return { auth: true };
  if (res.status === 404) return { old: true };
  if (!res.ok) return { down: true };
  return { data: await res.json() };
}
async function ovLoad(e, st) {
  const c = e.c;
  const link = linkForComputerKey(c.key), socket = link?.socket, authorization = link?.auth;
  st.stage = c.relay ? 1 : 0;
  if (!c.relay) return;
  const r = await ovRead(c, c.relay);
  if (!loadComputers().some(row => row.key === c.key && row.token === c.token)) return;
  if (!computerRetryAllowed(c)) return;
  const current = linkForComputerKey(c.key);
  if (current?.socket !== socket || current?.auth !== authorization) return;
  if (r.down) throw new Error('down');
  if (r.auth) { rejectComputerConnection(c, 'auth'); return; }
  if (r.old) { st.dataStatus = 'old'; return; }
  if (r.data.id !== e.id) { rejectComputerConnection(c, 'identity'); return; }
  if (st.fetched && r.data.now < st.data.now) return;
  st.offset = r.data.now - Date.now(); st.seen = Date.now(); st.dataStatus = 'online'; st.dataError = '';
  ovApply(e, st, r.data);
}
function ovApply(e, st, data) {
  const prev = st.prev, first = !st.fetched && !prev.size, next = new Map();
  const previousRows = new Map((st.data?.sessions || []).map(row => [ovNativeKey(e.id, row), row]));
  const sessions = data.sessions.map(row => {
    const key = ovNativeKey(e.id, row), earlier = previousRows.get(key);
    const oldRun = prev.get(key)?.run, run = row.run;
    if (!earlier) return row;
    if (row.observedAt > 0 && earlier.observedAt > row.observedAt) return earlier;
    if (row.statusKnown === false || run?.status === 'unknown') return row;
    if (!oldRun || !run) return row;
    const olderTurn = run.startedAt > 0 && oldRun.startedAt > run.startedAt;
    const earlierPhase = run.id === oldRun.id && oldRun.completedAt > 0 && run.status === 'running';
    return olderTurn || earlierPhase ? earlier : row;
  });
  st.fetched = true; st.data = { ...data, sessions };
  const link = linkForComputerKey(e.c.key);
  if (link?.authed) saveComputerResume(link);
  for (const s of sessions) {
    const key = ovNativeKey(e.id, s);
    if (s.statusKnown !== false && s.busy && !st.first.has(key)) st.first.set(key, data.now);
    else if (!s.busy) st.first.delete(key);
  }
  let dirty = false;
  for (const r of ovRecsOf(e, st)) {
    const p = prev.get(r.key);
    if (r.run?.startedAt > 0 && p?.run?.startedAt > r.run.startedAt) {
      next.set(r.key, p);
      continue;
    }
    let run = r.run;
    if (!run || run.status === 'unknown') run = p?.run;
    next.set(r.key, { busy: r.busy, wait: !!r.wait, state: r.state, run });
    if ((r.busy || r.wait) && ovDone[r.key]) { delete ovDone[r.key]; dirty = true; }
    if (!p || first) continue;
    if (r.wait && !p.wait) ovNotify(r, 'wait');
    if (!r.busy && !r.wait && r.run?.status === 'completed' && ovDone[r.key]?.runId !== r.run.id
      && (p.run?.id === r.run.id ? p.run.status === 'running'
        : p.run?.startedAt > 0 && r.run.startedAt > p.run.startedAt)) {
      ovDone[r.key] = { runId: r.run.id, at: r.run.completedAt ? r.run.completedAt - st.offset : Date.now() };
      dirty = true; ovNotify(r, 'done');
    }
    if (r.fusion && p.state !== r.state && (r.state === 'done' || r.state === 'err')) ovNotify(r, r.state);
  }
  st.prev = next;
  if (dirty) { ovPrune(); store.set('ov-done', JSON.stringify(ovDone)); }
}
function ovNotify(r, kind) {
  if (document.body.classList.contains('conv')) return;
  const label = kind === 'wait' ? ovBadge(r) : kind === 'done' ? ovT('已完成') : ovT('已停止');
  ovToast(`${ovRecLogo(r)}<span class="ovRaw">${esc(r.title)}</span><small>${label}</small>`, r.key);
}
function ovRecsOf(e, st) {
  const off = ovComputerStatus(e, st) !== 'online', out = [];
  for (const s of st.data.sessions) {
    const key = ovNativeKey(e.id, s), done = s.run?.status === 'completed' && ovDone[key] && ovDone[key].runId === s.run.id ? ovDone[key].at : 0;
    const since = s.startedAt || st.first.get(key);
    const idleWithoutStatus = (s.dormant && !s.cachedStatusAt) || (!off && st.fetched && s.statusUnloaded === true);
    const known = !idleWithoutStatus && st.fetched && !off && s.statusKnown !== false;
    const busy = known && !!s.busy, wait = known ? s.waiting || '' : '';
    const stopped = s.run?.status === 'stopped' && ovStoppedSeen[key] !== s.run.id;
    const state = idleWithoutStatus ? 'idle' : !known ? 'unknown'
      : wait ? 'wait' : busy ? 'run' : s.run?.status === 'unknown' ? 'unknown'
      : s.run?.status === 'error' || stopped ? 'err' : done ? 'done' : 'idle';
    const activity = s.lastActivityAt ?? s.lastMessageAt, used = Math.max(s.lastUsed || 0, activity || 0);
    const common = busy || !!wait || agentSessionCommon({ favorite: s.favorite, lastMessageAt: activity }, st.data.now);
    out.push({ key, comp: e.id, off, state, run: s.run, busy, wait, cachedStatusAt: s.cachedStatusAt || 0,
      waitText: s.waitingText || '', last: s.last || '', tasks: s.tasks, actions: s.actions || [], devin: !!s.devin, changed: s.changed || 0, acceptAll: !!s.acceptAll,
      win: s.win, windowId: s.windowId, threadId: s.threadId || '', app: s.app, title: s.title || '', project: `${e.id}|${s.projectId}`, projName: s.project,
      start: since ? since - st.offset : 0, ended: done || 0, used: used ? used - st.offset : 0,
      changes: s.changes || null, favorite: s.favorite === true, common,
      dormant: !!s.dormant, workspace: s.workspace || '', host: s.host || '', workspaceMissing: s.workspaceMissing === true });
  }
  return out;
}
const ovRecs = () => [...ovList.flatMap(e => ovSt.get(e.id)?.data ? ovRecsOf(e, ovSt.get(e.id)) : []),
  ...(ovS.level === 'favorites' ? fusionWorkbenchRecords().filter(row => row.favorite) : [])];
function ovMatches(query, ...values) {
  return !query || values.some(value => String(value || '').toLocaleLowerCase().includes(query));
}
function ovScopedRecs(all = ovRecs(), status = ovS.status) {
  const query = ovS.query.trim().toLocaleLowerCase();
  const scoped = all.filter(r => (!ovS.comp || r.comp === ovS.comp) && (!ovS.proj || r.project === ovS.proj)
    && (status === 'total' || r.state === status)
    && ovMatches(query, r.title, r.projName, ovAgName(r), ovCompName(r.comp)));
  if (ovS.level === 'favorites') return [...new Map(scoped.filter(r => r.favorite).map(r => [ovSessionIdentity(r), r])).values()];
  return scoped.filter(r => !r.dormant);
}
function ovProjects(all) {
  const map = new Map();
  for (const e of ovList) {
    const st = ovSt.get(e.id);
    if (!st?.data) continue;
    for (const w of st.data.windows) map.set(`${e.id}|${w.projectId}`, { key: `${e.id}|${w.projectId}`, comp: e.id, win: w.win, windowId: w.windowId, app: w.app, name: w.project, loading: w.loading });
  }
  for (const r of all) if (!r.fusion && !map.has(r.project)) map.set(r.project, { key: r.project, comp: r.comp, win: r.win, windowId: r.windowId, app: r.app, name: r.projName });
  return [...map.values()];
}
function ovBadge(r) {
  if (r.off) return ovT('离线');
  if (r.dormant && !r.cachedStatusAt) return ovT('项目未打开');
  if (r.state === 'wait') return r.fusion ? ovT('等你确认') : r.wait.startsWith('q:') ? ovT('问题') : ovT('待确认');
  if (r.state === 'run') return r.fusion ? fusionStatus(r.status) : ovT(ovS.proj ? '正在工作' : '运行中');
  return { done: ovT('已完成'), err: ovT(r.run?.status === 'error' ? '执行失败' : '已停止'), idle: ovT(!r.common ? '不常用' : '空闲'),
    unknown: ovT('状态待确认') }[r.state];
}
function ovNowHtml(r) {
  if (r.state === 'wait') return r.fusion ? ovText(r.waitText, '等你确认') : ovText(r.waitText, '等你确认');
  if (r.state === 'run') return ovText(r.tasks?.current || r.last, '正在工作…');
  if (r.state === 'done') return r.last ? ovText(r.last) : r.changes?.count != null ? `<span>${r.changes.count} ${ovT('个文件')}</span>` : ovText('', '已完成');
  if (r.state === 'err') return ovText('', '已停止');
  return ovText(r.last);
}
function ovProgress(r) {
  if (r.tasks?.total) return { done: r.tasks.done, total: r.tasks.total };
  return null;
}
function ovTime(r) {
  if (!r.start) return '';
  if (r.fusion) return `${ovFmt(Date.now() - r.start)} 前`;
  if (r.state === 'run' || r.state === 'wait') return ovFmt(Date.now() - r.start);
  if (r.state === 'done' && r.ended) return `${ovFmt(Date.now() - r.ended)} 前`;
  return '';
}
function ovSeg(k) {
  const parts = [['wait', 'var(--ov-amber)'], ['err', 'var(--err)'], ['run', 'var(--accent)'], ['done', 'var(--ok)'], ['idle', 'var(--fg-4)']].filter(([n]) => k[n]);
  return `<span class="ov-seg">${parts.map(([n, c]) => `<i style="flex:${k[n]};background:${c}"></i>`).join('')}</span>`;
}
function ovAgg({ attrs, logo, title, sub, recs, badge, off, vt, loading }) {
  const aggregate = ovAggregate(recs, loading), k = aggregate.counts, st = off ? 'idle' : aggregate.state;
  const label = badge || (k.wait ? `${k.wait} 个等你` : k.err ? `${k.err} 个已停止` : k.run ? `${k.run} 个运行中`
    : k.unknown ? ovT('状态待确认') : k.done ? ovT('已完成') : ovT('空闲'));
  ovSig.push(`${vt}:${st}:${off}`);
  return `<div class="ov-tile ov-agg ov-st-${st}${off ? ' ov-off' : ''}" style="view-transition-name:${ovTname(vt)}" ${attrs}>${logo}<span class="ov-badge">${label}</span>
    <div class="ov-title ovRaw">${esc(title)}</div><div class="ov-now">${sub}</div>
    <div class="ov-foot">${ovSeg(k)}<span class="ov-num">${k.wait + k.run}<small>活跃</small></span></div></div>`;
}
function ovComputerGroup(e, all, projs, single) {
  const st = ovSt.get(e.id), link = e.c && linkForComputerKey(e.c.key);
  const status = ovComputerStatus(e, st);
  if (status === 'online' && !st.loaded) {
    st.loaded = true;
    if (!st.folded) ovCollapsed.delete(e.id);
  }
  const projects = projs.filter(p => p.comp === e.id), recs = all.filter(r => r.comp === e.id);
  const collapsed = ovCollapsed.has(e.id), loading = status === 'loading';
  let badge = ovT('在线'), action = '', detail = '';
  if (e.foreign) {
    badge = '在其入口中打开';
    action = e.c ? `data-ov="use" data-v="${e.index}"` : `data-ov="ext" data-id="${esc(e.id)}"`;
  } else if (status === 'auth') { badge = ovT('重新授权'); action = `data-ov="auth" data-id="${esc(e.id)}"`; }
  else if (status === 'old') { badge = '需要更新电脑端'; action = `data-ov="old" data-v="${e.index}"`; }
  else if (status === 'offline') {
    badge = ovT('重新连接'); action = `data-ov="retry" data-id="${esc(e.id)}"`;
    detail = link?.phase === 'paused' ? ovT('暂时无法连接，已暂停自动重试') : st?.seen ? `离线 · 最后在线 ${ovFmt(Date.now() - st.seen)} 前` : ovT('尚未连接');
  } else if (!loading) detail = ovS.level === 'projects' ? `${projects.length} ${ovT('项目')}` : `${st.data.sessions.length} ${ovT('会话')}`;
  if (status === 'online' && st.data.pendingWindows > 0) detail += ' · ' + ovT('其余项目仍在读取…');
  if (status === 'online' && e.c?.key === currentComputer()?.key && conn.attachFailed) detail = I18N.tr('当前会话尚未就绪');
  if (status === 'online' && st.data.errors?.length) detail += ' · ' + ovT('项目读取失败') + ': '
    + st.data.errors.map(value => `${OV_AGENT[value.app]} · ${value.error}`).join('; ');
  const stage = link?.authed || link?.restoring ? 2 : link?.opened ? 1 : st?.stage || 0;
  if (loading) detail = ovT(link?.retry != null || link?.attempt && link?.socket?.readyState >= 2 || link?.restoring ? '正在恢复连接…' : link?.authed ? '正在读取项目与会话…' : link?.opened ? '正在验证设备…' : !link?.socket && st?.data ? '等待连接…' : stage ? '连接电脑…' : '查找地址…');
  const progress = loading && !e.foreign ? `<span class="ov-computer-progress" aria-hidden="true">${[0, 1, 2].map(i => `<i class="${i < stage ? 'done' : i === stage ? 'current' : ''}"></i>`).join('')}</span>` : '';
  ovSig.push(`c:${e.id}:${status}:${loading ? stage : ''}:${collapsed}`);
  const body = !collapsed && (st?.data || ovS.level === 'favorites') ? ovS.level === 'projects'
    ? ovProjectTiles(projects, all, false) : ovS.level === 'favorites'
      ? recs.slice().sort(ovCompare).map(ovScopedTile).join('') : ovSessions(recs, e.id) : '';
  const empty = status === 'online' && st?.data?.ready ? ovEmpty('这里还没有会话') : '';
  const id = esc(e.id);
  const online = status === 'online' && !e.foreign;
  const tools = link?.authed && !e.foreign ? [
    ['computer-editor', '文件', OV_ICON.folder, online], ['computer-diff', 'Diff', OV_ICON.diff, online],
    ['computer-terminal', 'RA 终端', OV_ICON.terminal, true], ['computer-transfer', '传输', OV_ICON.sync, true],
  ].filter(([, , , available]) => available).map(([event, label, icon]) => `<button type="button" class="ov-computer-tool" data-ov="${event}" data-id="${id}">${icon}<span>${ovT(label)}</span></button>`).join('') : '';
  const catalog = online ? link?.metadata.get('agentCatalog')?.agents || [] : [];
  const apps = [...new Set([...(st?.data?.windows || []).map(row => row.app), ...catalog.filter(a => a.installed || a.running).map(a => a.app)])].filter(app => OV_AGENT[app]);
  const agents = online && !collapsed ? `<div class="ov-computer-agents">${apps.map(app => `<button type="button" data-ov="computer-projects" data-id="${id}" data-v="${app}">${ovAg(app)}${OV_AGENT[app]}</button>`).join('')}<button type="button" class="ov-computer-new" data-ov="computer-projects" data-id="${id}" aria-label="${I18N.tr('打开项目／新建会话')}">＋ ${ovT('新建')}</button></div>` : '';
  const info = !e.foreign && (status === 'offline' || loading && st?.failure || st?.link?.lastClose)
    ? `<button type="button" class="ov-computer-info" data-ov="details" data-id="${id}" aria-label="${ovT('连接详情')}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 10v7m0-11v1"/></svg></button>` : '';
  return `<section class="ov-computer${single ? ' ov-computer-single' : ''}" data-ov-node="computer:${id}" style="view-transition-name:${ovTname('c:' + e.id)}">
    <div class="ov-computer-card">
      <div class="ov-computer-row ${status}"><button type="button" class="ov-computer-toggle" data-ov="fold" data-id="${id}" aria-expanded="${!collapsed}">
        <span class="ov-computer-dot" aria-hidden="true"></span><span class="ov-computer-label"><span class="ov-computer-name ovRaw">${esc(e.name)}</span>${detail ? `<span class="ov-computer-detail">${esc(detail)}</span>` : ''}${progress}</span>
        ${online ? `<span class="ov-computer-online">${badge}</span>` : ''}<span class="ov-computer-arrow">${OV_ICON.down}</span>
      </button>${action ? `<button type="button" class="ov-computer-action" ${action}>${badge}</button>` : ''}${info}</div>
      ${agents}${tools ? `<div class="ov-computer-shortcuts">${tools}</div>` : ''}
    </div>${body || empty && !collapsed ? `<div class="ov-board">${body || empty}</div>` : ''}</section>`;

}
function ovProjTile(p, all, showComputer = !ovS.comp) {
  const recs = all.filter(r => r.project === p.key), fusion = p.app === 'fusion';
  const apps = fusion ? [...new Set(recs.map(r => r.main.app))].filter(Boolean) : [p.app];
  const attrs = fusion && !recs.length ? `data-ov="open" data-t="${esc(JSON.stringify(ovTarget(p)))}"` : `data-ov="proj" data-id="${esc(p.key)}"`;
  const sub = `${showComputer ? `<span class="ovRaw">${esc(ovCompName(p.comp))} · </span>` : ''}<span>${recs.length} 个会话</span>`;
  return ovAgg({ attrs, logo: ovLogo(apps.map(ovAg).join(''), ' ov-stack'), title: p.name, sub, recs,
    badge: p.loading ? ovT('正在读取项目与会话…') : '', loading: p.loading, vt: 'p:' + p.key });
}
function ovProjectTiles(projects, all, showComputer = !ovS.comp) {
  const grouped = new Map(projects.map(p => [p.key, []]));
  for (const r of all) grouped.get(r.project)?.push(r);
  return projects.map(p => ({ ...p, ...ovAggregate(grouped.get(p.key), p.loading) }))
    .sort(ovCompare).map(p => ovProjTile(p, grouped.get(p.key), showComputer)).join('');
}
function ovSessTile(r) {
  const open = !ovBatch && ovS.open === r.key, p = ovProgress(r), fill = p ? Math.round(p.done / p.total * 100) : 0;
  const now = r.state === 'wait' ? ovNowHtml(r) : ovText(r.tasks?.current || r.last);
  const more = !ovBatch ? `<button type="button" class="ov-session-more" data-ov="session-menu" data-id="${esc(r.key)}" aria-label="${ovT('更多操作')}">${OV_ICON.more}</button>` : '';
  const selected = !!ovBatch?.selected.has(ovSessionIdentity(r));
  const cls = ['ov-tile', 'ov-session', 'ov-compact', `ov-st-${r.state}`, open && 'ov-open', r.off && 'ov-off', ovBatch && 'ov-selecting', selected && 'ov-selected'].filter(Boolean).join(' ');
  ovSig.push(`${r.key}:${cls}`);
  return `<div class="${cls}" data-ov-session="${esc(r.key)}" style="--p:${fill}%;view-transition-name:${ovTname(r.key)}"${open ? '' : ` data-ov="sess" data-id="${esc(r.key)}"`}${ovBatch ? ` role="checkbox" aria-checked="${selected}" aria-disabled="${!ovCanManage(r) || ovBatch.running}" tabindex="0"` : ''}>
    <span class="ov-card-surface" aria-hidden="true"></span>${!open && !ovBatch ? ovOpenFeedback(ovTarget(r)) : ''}
    ${ovBatch && ovCanManage(r) ? `<span class="ov-check" aria-hidden="true">${selected ? '✓' : ''}</span>` : ''}
    ${ovRecLogo(r, open ? '<span class="ov-usage" data-ov-preserve></span>' : '')}<div class="ov-state"><span class="ov-badge">${esc(ovBadge(r))}</span><span class="ov-time">${esc(ovTime(r))}</span></div>
    <div class="ov-title ovRaw">${esc(r.title)}</div>
    <div class="ov-context ovRaw" title="${esc(ovContext(r))}">${esc(ovContext(r))}</div>
    <div class="ov-now">${now}</div>
    <div class="ov-foot"><span class="ov-num">${p ? `${p.done}<small>/${p.total}</small>` : ''}</span></div>
    ${open ? `<button class="ov-close" data-ov="close" aria-label="关闭">${OV_ICON.x}</button><div class="ov-card">${ovCard(r)}</div>` : `<div class="ov-actions">${ovBatch ? '' : ovOpenLink(r, ' ov-direct')}${more}</div>`}
  </div>`;
}
function ovOpenLink(r, cls = '') {
  const target = ovTarget(r);
  const unavailable = r.workspaceMissing || r.dormant && !r.workspace;
  return `<button class="ov-link${cls}" data-ov="full" data-id="${esc(r.key)}" data-t="${esc(JSON.stringify(target))}"${unavailable ? ' disabled' : ''}>${r.workspaceMissing ? ovT('项目目录已不存在') : ovOpenLabel(target)}</button>`;
}
function ovOpenState(target) {
  return sameWinTarget(ovOpening?.target, target) ? ovOpening : null;
}
function ovOpenLabel(target, label = '打开对话') {
  const opening = ovOpenState(target);
  return ovT(opening ? opening.phase === 'error' ? '重试打开' : '正在打开…' : label);
}
function ovOpenFeedback(target) {
  const opening = ovOpenState(target);
  return opening ? `<small class="ov-opening ${opening.phase === 'error' ? 'ov-opening-error' : ''}" role="status">${esc(opening.message)}</small>` : '';
}
function ovCancelOpening() {
  ovOpenRequest++;
  ovEnterRequested = false;
  if (ovOpening && !sameWinTarget(winBinding?.target, ovOpening.target)) cancelNavigation(ovOpening.target);
  ovOpening = null;
}
function ovNavigationChanged(navigation, phase, message) {
  if (!sameWinTarget(ovOpening?.target, navigation?.target)) return;
  if (phase === 'opening') ovOpening.navigationId = navigation.id;
  else if (ovOpening.navigationId !== navigation.id) return;
  if (phase === 'ready') {
    if (!ovOpening.diff) ovOpening = null;
  } else Object.assign(ovOpening, { phase, message });
  if (phase === 'error') ovEnterRequested = false;
  ovRender();
}
function ovUsageHtml(key) {
  const data = ovComposerReady(key) ? currentUsageMeters() : { context: null, quota: [] };
  const context = data.context, used = context?.pct == null ? null : context.basis === 'remaining' ? 100 - context.pct : context.pct;
  const quota = data.quota.length ? data.quota : [{ label: '额度', pct: null }];
  const meters = [{ label: '上下文', pct: used, basis: 'used', kind: 'context' }, ...quota.map(item => ({
    label: item.label, pct: item.pct == null ? null : item.basis === 'used' ? 100 - item.pct : item.pct, basis: 'remaining', kind: 'quota',
  }))];
  const part = 100 / meters.length, gap = 3, span = part - gap;
  const circle = (cls, length, offset) => `<circle class="${cls}" cx="20" cy="20" r="18.5" pathLength="100" stroke-dasharray="${length} ${100 - length}" stroke-dashoffset="${offset}" transform="rotate(${180 - 180 / meters.length} 20 20)"></circle>`;
  const label = [];
  let rings = '';
  for (const [i, item] of meters.entries()) {
    label.push(`${item.label} ${item.pct == null ? '未获取' : `${item.basis === 'used' ? '已用' : '剩余'} ${item.pct}%`}`);
    const offset = -i * part - gap / 2;
    rings += circle('ov-meter-track', span, offset)
      + circle(`ov-meter-${item.kind} ${item.kind === 'quota' ? meterFill(item.pct, item.basis) : ''}`, span * (item.pct ?? 0) / 100, offset);
  }
  return `<svg viewBox="0 0 40 40" role="img" aria-label="${esc(label.join('；'))}"><title>${esc(label.join('；'))}</title>${rings}</svg>`;
}
function ovUpdateUsage() {
  if (document.body.classList.contains('conv')) return;
  const holder = $('ovBoard').querySelector('.ov-open > .ov-logo > .ov-usage');
  if (!holder) return;
  const html = ovUsageHtml(holder.closest('[data-ov-session]').dataset.ovSession);
  if (holder.innerHTML !== html) holder.innerHTML = html;
}
document.addEventListener('usage-state', ovUpdateUsage);
function ovChangesRow(r) {
  const c = r.changes;
  if (!c) return '';
  const n = c.count != null ? `<span>${c.count} ${ovT('个文件')}</span>` : '';
  const a = c.add != null ? `<span class="ov-add">+${c.add}</span>` : '';
  const d = c.del != null ? `<span class="ov-del">−${c.del}</span>` : '';
  return n || a || d ? `<div class="ov-meta">${n}${a}${d}</div>` : '';
}
function ovRunHtml(r) {
  const value = ovPreviews.get(r.key)?.value, tasks = value?.tasks || r.tasks;
  const model = [value?.model, modelEffortLabel(value?.model || '', value?.effort)].filter(Boolean).join(' · ');
  const progress = tasks?.total > 0 ? tasks : null;
  const count = progress ? `${ovT('已完成')} ${progress.done}/${progress.total}` : ovT(value ? '未提供任务进度' : '正在读取运行状态…');
  const tools = value?.tools || [];
  return `<div class="ov-run-meta"><span class="ov-run-model ovRaw" title="${esc(model)}">${esc(model || ovT('模型未提供'))}</span><span class="ov-run-count">${esc(count)}</span></div>`
    + (progress ? `<div class="ov-progress" role="progressbar" aria-label="${ovT('任务进度')}" aria-valuemin="0" aria-valuemax="${progress.total}" aria-valuenow="${progress.done}" title="${esc(progress.current || '')}"><i style="width:${Math.round(progress.done / progress.total * 100)}%"></i></div>` : '')
    + (tools.length ? `<div class="ov-run-tools" data-ov-scroll="tools:${esc(r.key)}" tabindex="0" aria-label="${I18N.tr('工具调用')}">${tools.map(tool => `<div class="ov-run-tool ${tool.state}" title="${esc(tool.label)}"><span class="ov-run-mark" aria-hidden="true">${tool.state === 'done' ? '✓' : tool.state === 'error' ? '!' : tool.state === 'run' ? '◌' : '·'}</span><span class="ovRaw">${esc(tool.label)}</span></div>`).join('')}</div>` : '');
}
function ovCard(r) {
  const online = !r.off, dis = ovBusy.has(r.key) ? ' disabled' : '', key = esc(r.key);
  const status = `<div class="ov-status"><div class="ov-state"><span class="ov-badge">${esc(ovBadge(r))}</span><span class="ov-time">${esc(ovTime(r))}</span></div><span class="ovRaw" title="${esc(ovContext(r))}">${esc(ovContext(r))}</span></div>`;
  const canReply = !r.fusion && !r.dormant && !r.workspaceMissing && online;
  const ready = ovComposerReady(r.key), replyDis = !ready || $('send').disabled ? ' disabled' : '';
  const tool = (id, disabled = dis) => `<button data-ov="tool" data-id="${key}" data-v="${id}" title="${esc($(id).title)}" aria-label="${esc($(id).ariaLabel)}"${disabled}>${$(id).innerHTML}</button>`;
  const composer = canReply ? `<div class="ov-attachments" data-ov-node="attachments:${key}" data-ov-control="attachments" data-ov-preserve></div><div class="ov-mentions" data-ov-preserve hidden></div><div class="ov-composer" data-ov-node="reply:${key}"><div class="ov-input-history">${['inputPrev', 'inputNext'].map(id => tool(id)).join('')}</div><textarea data-ov-input="${key}" rows="1" enterkeyhint="send" placeholder="${r.state === 'wait' ? '输入回复…' : `告诉 ${OV_AGENT[r.app]} 下一步…`}"${!ready ? ' disabled' : ''}></textarea><button class="ov-send" data-ov="send" data-id="${key}" aria-label="${esc($('send').textContent)}" title="${esc($('send').textContent)}"${replyDis}>${OV_ICON.arrow}</button></div>` : '';
  let body;
  if (r.state === 'wait') {
    body = `<div class="ov-q">${ovNowHtml(r)}</div>` + (r.devin
      ? (r.actions.length ? `<div class="ov-opts">${r.actions.map(a => `<button class="ov-opt" data-ov="opt" data-id="${key}" data-v="${esc(a.id)}"${dis}>${ovText(a.label)}</button>`).join('')}</div>` : '')
      : '<div class="ov-hint">请在对话中处理</div>') + ovPreviewHtml(r) + composer;
  } else {
    const p = r.tasks && ovProgress(r);
    body = (r.state === 'run' && !r.fusion ? ovRunHtml(r) : p ? `<div class="ov-progress"><i style="width:${Math.round(p.done / p.total * 100)}%"></i></div><div class="ov-pmeta"><span><b>${p.done}</b><em>/${p.total} 项任务</em></span></div>${r.tasks.current ? `<div class="ov-cur">${ovText(r.tasks.current)}</div>` : ''}` : '')
      + ovPreviewHtml(r)
      + ovChangesRow(r)
      + (r.fusion ? `<div class="ov-meta"><span>主 Agent · ${esc(OV_AGENT[r.main.app])}</span><span>${esc(r.main.model || '')}</span></div>` : '')
      + composer
      + (r.devin && r.state === 'done' && r.acceptAll ? `<button class="ov-btn ov-pri" data-ov="accept" data-id="${key}"${dis}>接受改动</button>` : '');
  }
  const opening = ovOpenState(ovTarget(r)), errorMessage = ovErr.get(r.key);
  const err = ovErr.has(r.key) && (!opening || errorMessage !== opening.message) ? `<div class="ov-errbox">${esc(errorMessage)}</div>` : '';
  const off = r.off ? '<div class="ov-hint">电脑离线</div>' : '';
  const queueCount = ready ? queuedMessages().count : 0;
  const queue = queueCount ? `<button class="ov-queue" data-ov="queue" data-id="${key}" aria-haspopup="dialog">${I18N.tr('排队')} ${queueCount} ▾</button>` : '';
  const tools = canReply ? `<div class="ov-tools">${['add', 'img', 'uploadDoc'].map(id => tool(id)).join('')}<span data-ov-node="mic:${key}" data-ov-control="mic" data-ov-preserve></span><span data-ov-node="stop:${key}" data-ov-control="stop" data-ov-preserve></span>${tool('insertNewline')}${queue}</div>` : '';
  const message = opening ? opening.message : ready && $('msg').className !== 'quiet' ? $('msg').textContent : '';
  const messageClass = opening ? opening.phase === 'error' ? 'err' : '' : $('msg').className;
  const toolStatus = tools || opening ? `<div class="ov-tool-status ${messageClass}" role="status">${esc(message)}</div>` : '';
  const access = canReply && !r.host && r.threadId
    ? `<button class="ra-control ra-card-access" data-ov="ra-access" data-id="${key}"${ready ? '' : ' disabled'}>${I18N.tr('跨设备操作')}</button>` : '';
  return status + body + off + err + `<div class="ov-cfoot">${tools}${ovOpenLink(r)}<button type="button" class="ov-session-more" data-ov="session-menu" data-id="${key}" aria-label="${ovT('更多操作')}">${OV_ICON.more}</button></div>` + toolStatus + access;
}
function ovSessionGroup(label, recs, id) {
  if (!recs.length) return '';
  const expanded = ovExpanded.has(id);
  ovSig.push(`${id}:${expanded}`);
  return `<section class="ov-inactive" data-ov-node="group:${esc(id)}"><button class="ov-inactive-toggle" data-ov="group" data-id="${esc(id)}" aria-expanded="${expanded}"><span>${ovT(label)} · ${recs.length}</span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 5 7 7-7 7"/></svg></button>${expanded ? `<div class="ov-inactive-grid">${recs.map(ovSessTile).join('')}</div>` : ''}</section>`;
}
const ovBucket = r => r.state === 'idle' ? r.common ? 'idle' : 'inactive' : r.state === 'err' ? 'wait' : r.state;
function ovSessions(recs, scope) {
  const list = recs.slice().sort(ovCompare);
  const groups = { done: [], wait: [], run: [], idle: [], inactive: [], unknown: [] };
  // Keep the editing card in its current group while its live badge and content continue updating.
  for (const r of list) groups[ovEditing?.key === r.key ? ovEditing.bucket : ovBucket(r)].push(r);
  const { done, wait, run, idle, inactive, unknown } = groups;
  const sections = [['已完成', done], ['需要你', wait], ['进行中', run], ['状态待确认', unknown]];
  return sections.map(([label, rows]) => rows.length ? `<div class="ov-div">${ovT(label)} · ${rows.length}</div>${rows.map(ovSessTile).join('')}` : '').join('')
    + ovSessionGroup('空闲', idle, scope + '|idle')
    + ovSessionGroup('不常用', inactive, scope + '|inactive');
}
function ovEmpty(text) { return `<div class="ov-empty">${text}</div>`; }
function ovScopedTile(row) {
  return row.fusion ? fusionWorkbenchTile(ovList.find(entry => entry.id === row.comp),
    fusionWorkspaces.get(row.comp).runs.find(run => run.id === row.threadId)) : ovSessTile(row);
}
function ovBoard(all, projs, scoped) {
  if (ovS.level === 'fusion') return fusionAttention() + fusionBoard() + RaCoreUI.work();
  if (ovS.level === 'devices') return RaCoreUI.devices(ovList);
  const query = ovS.query.trim().toLocaleLowerCase(), isFavorites = ovS.level === 'favorites', filtered = ovS.status !== 'total';
  const noMatches = () => ovEmpty(I18N.tr('没有匹配的项目或会话'));
  if (!ovS.proj) {
    const projectsWithMatches = query && new Set(scoped.map(row => row.project));
    const matchedProjects = filtered ? projs.filter(p => scoped.some(r => r.project === p.key))
      : query ? projs.filter(p => projectsWithMatches.has(p.key) || ovMatches(query, p.name, OV_AGENT[p.app], ovCompName(p.comp))) : projs;
    const groups = new Set((ovS.level === 'projects' ? matchedProjects : scoped).map(row => row.comp));
    const list = ovList.filter(e => (!ovS.comp || e.id === ovS.comp) && (!(query || isFavorites || filtered) || groups.has(e.id)))
      .sort((a, b) => ovOn(b) - ovOn(a));
    return list.map(e => ovComputerGroup(e, ovS.level === 'projects' && !filtered ? all : scoped, matchedProjects, ovList.length === 1 && ovOn(e))).join('')
      || (query || filtered ? noMatches() : isFavorites ? ovEmpty(`${ovT('还没有收藏会话')}<small>${ovT('长按会话卡片可收藏')}</small>`) : ovEmpty(ovT('还没有配对的电脑')));
  }
  const p = ovS.proj && projs.find(x => x.key === ovS.proj);
  return ovSessions(scoped, ovS.proj) || (query || filtered ? noMatches() : p && p.app !== 'fusion'
    ? `<div class="ov-empty"><button class="ov-btn ov-pri" data-ov="open" data-t="${esc(JSON.stringify(ovTarget(p)))}">${ovT('打开项目')}</button></div>`
    : ovEmpty('这里还没有会话'));
}
function ovPlan() {
  const overview = ovIsOverview();
  const all = overview ? ovRecs().filter(r => ovS.level === 'favorites' || !r.dormant) : [];
  const projs = overview ? ovProjects(all) : [];
  ovSig = [];
  const scoped = ovScopedRecs(all);
  ovPruneBatch(scoped);
  const inScope = ovS.status === 'total' ? scoped : ovScopedRecs(all, 'total');
  const k = { ...ovCount(inScope), total: inScope.length };
  const crumbs = [`<button type="button" class="ov-scope ovRaw" data-ov="scope" data-ov-computer aria-haspopup="dialog" aria-label="${ovT('电脑范围')}"><span>${esc(ovCompName(ovS.comp) || ovT('全部电脑'))}</span>${OV_ICON.down}</button>`];
  if (ovS.proj) crumbs.push(`<i>›</i><button data-ov="crumb" data-v="proj"><span class="ovRaw">${esc(projs.find(p => p.key === ovS.proj)?.name || '')}</span></button>`);
  const tab = overview ? 'sessions' : ovS.level;
  const anyWait = !overview && [...ovSt.values()].some(st => [...st.prev.values()].some(r => r.wait));
  const levels = [['sessions', ovT('概览'), OV_ICON.grid], ['fusion', ovT('工作台'), OV_ICON.workbench], ['devices', I18N.tr('设备'), OV_ICON.peers]]
    .map(([v, l, ic]) => `<button type="button" class="ov-lv${tab === v ? ' on' : ''}" data-ov="level" data-v="${v}"${tab === v ? ' aria-current="page"' : ''}><i>${ic}${v === 'sessions' && anyWait ? '<span class="ov-dot"></span>' : ''}</i><span>${l}</span></button>`).join('');
  const filters = overview ? `<div class="ov-filter-buttons" role="group" aria-label="${I18N.tr('概览筛选')}">${[['sessions', '全部', ''], ['projects', '项目', OV_ICON.folder], ['favorites', '收藏', OV_ICON.star]]
    .map(([v, label, icon]) => `<button type="button" data-ov="filter" data-v="${v === 'sessions' ? 'all' : v}" aria-pressed="${ovS.level === v}">${icon}${ovT(label)}</button>`).join('')}</div><input data-ov-search type="search" aria-label="${I18N.tr('搜索项目或会话')}" placeholder="${I18N.tr('搜索项目或会话')}" autocomplete="off">` : '';
  const summary = overview ? [['total', ovT(ovS.level === 'favorites' ? '收藏会话' : '全部会话'), 'var(--fg-3)'],
    ['wait', ovT('需要你'), 'var(--warn)'], ['run', ovT('运行中'), 'var(--accent)']]
    .map(([n, label, color]) => `<button type="button" data-ov="status" data-v="${n}" aria-pressed="${ovS.status === n}" style="--stat-color:${color}"><i class="ov-d" aria-hidden="true"></i><b>${k[n]}</b><em>${label}</em></button>`).join('') : '';
  const lane = ovS.level !== 'projects' || ovS.proj ? '' : scoped.filter(r => r.state === 'wait').sort((a, b) => ovRecency(b) - ovRecency(a))
    .map(r => `<div class="ov-lane-item" data-ov="lane" data-id="${esc(r.key)}">${ovRecLogo(r)}<span class="ovRaw">${esc(r.title)}</span><small>${esc(ovBadge(r))}</small></div>`).join('');
  const board = ovBoard(all, projs, scoped);
  const batch = ovBatchHtml();
  const layout = [ovS.level, ovS.comp, ovS.proj, ovS.open, ovSig.join('|')].join('\u0001');
  const paint = [layout, crumbs.join(''), levels, filters, summary, lane, board, batch, ovS.query].join('\u0001');
  return { up: !!(ovS.open || ovS.comp || ovS.proj), crumbs: crumbs.join(''), levels, filters, summary, lane, board, batch, layout, paint };
}
function ovPatch(container, html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const active = document.activeElement;
  const anchor = ovComposerControls.mic.classList.contains('on') ? ovComposerControls.mic : active;
  const key = node => node.nodeType === 1 ? [node.nodeName, node.getAttribute('data-ov') || '',
    node.getAttribute('data-ov-session') || node.getAttribute('data-ov-menu') || node.getAttribute('data-ov-node') || node.getAttribute('data-ov-input') || node.getAttribute('data-ov-scroll')
      || node.getAttribute('data-id') || node.getAttribute('data-v') || node.getAttribute('class')?.split(' ')[0] || ''].join('|') : node.nodeName;
  const patch = (parent, next) => {
    const previous = [...parent.childNodes], pool = new Map();
    for (const node of previous) { const k = key(node); if (!pool.has(k)) pool.set(k, []); pool.get(k).push(node); }
    const children = [...next.childNodes].map(wanted => {
      const node = pool.get(key(wanted))?.shift();
      if (!node) return wanted;
      if (node.nodeType === 1 && node.hasAttribute('data-ov-preserve')) return node;
      if (node === active && node.hasAttribute('data-ov-input') && composing) return node;
      if (node.isEqualNode(wanted)) return node;
      if (node.nodeType !== 1) node.nodeValue = wanted.nodeValue;
      else {
        for (const attribute of [...node.attributes]) if (!wanted.hasAttribute(attribute.name)) node.removeAttribute(attribute.name);
        for (const attribute of wanted.attributes) if (node.getAttribute(attribute.name) !== attribute.value) node.setAttribute(attribute.name, attribute.value);
        patch(node, wanted);
      }
      return node;
    });
    // Moving a focused editor or held microphone would cancel IME input or pointer capture.
    const pinned = children.findIndex(node => node.contains(anchor));
    let before = pinned >= 0 ? children[pinned] : parent.firstChild;
    for (let i = pinned - 1; i >= 0; i--) { if (children[i].nextSibling !== before) parent.insertBefore(children[i], before); before = children[i]; }
    before = pinned >= 0 ? children[pinned].nextSibling : parent.firstChild;
    for (let i = pinned + 1; i < children.length; i++) { if (children[i] !== before) parent.insertBefore(children[i], before); before = children[i].nextSibling; }
    const kept = new Set(children);
    if (ovToolState && previous.some(node => !kept.has(node) && node.contains(mentionInput))) {
      mentionHide(mentionInput); mentionInput = text;
    }
    for (const node of previous) if (!kept.has(node)) node.remove();
  };
  patch(container, template.content);
  for (const input of container.querySelectorAll('[data-ov-input]')) ovPaintComposerInput(input);
}
function ovCommit(p) {
  if (ovToolState && ovToolState.key !== ovS.open) { ovReleaseComposer(); ovVisible(); }
  const boardChanged = !ovPaint || ovBoardPaint !== p.board;
  ovPaint = p.paint;
  $('overview').classList.toggle('ov-project', !!ovS.proj);
  $('overview').dataset.level = ovS.level;
  $('ovUp').classList.toggle('ov-hide', !p.up);
  if (ovCrumbsPaint !== p.crumbs) {
    ovPatch($('ovCrumbs'), p.crumbs);
    ovCrumbsPaint = p.crumbs;
  }
  ovPatch($('ovTabs'), p.levels);
  const filters = $('ovFilters');
  ovPatch(filters, p.filters);
  filters.hidden = !p.filters;
  const query = filters.querySelector('[data-ov-search]');
  if (query && query.value !== ovS.query) query.value = ovS.query;
  ovPatch($('ovSummary'), p.summary);
  ovPatch($('ovLane'), p.lane);
  $('ovLane').hidden = !p.lane;
  if (boardChanged) {
    const board = $('ovBoard');
    const scrolls = new Map([...board.querySelectorAll('[data-ov-scroll]')].map(el => [el.dataset.ovScroll, { top: el.scrollTop, left: el.scrollLeft }]));
    ovPatch(board, p.board);
    ovBoardPaint = p.board;
    const origin = board.querySelector('[data-ra-origin]');
    if (origin) origin.value = origin.querySelector('option[selected]')?.value || '';
    for (const el of board.querySelectorAll('[data-ov-scroll]')) {
      const pos = scrolls.get(el.dataset.ovScroll);
      if (pos) { el.scrollTop = pos.top; el.scrollLeft = pos.left; }
    }
  }
  ovPatch($('ovBatch'), p.batch);
  $('ovBatch').hidden = !p.batch;
  ovPrepareVisibleComposer();
  ovMountComposerControls();
  ovUpdateUsage();
}
function ovRender(vt, scroll, locate = false) {
  if (winBinding && ovToolState) {
    const entry = ovList.find(e => e.id === winBinding.target.computer), state = entry && ovComputerStatus(entry);
    const failed = currentComputer()?.id === winBinding.target.computer && conn.attachFailed;
    if (failed || ['offline', 'auth', 'old'].includes(state)) {
      finishWinBinding(new Error(failed ? conn.failedTargets.get(winBinding.target.win) || '目标会话读取失败' : state === 'auth' ? '设备授权已失效，请重新授权' : '电脑尚未连接，请先重新连接'));
    }
  }
  ovRefreshPreview();
  RaCoreUI.sync(ovS, ovList);
  if (document.body.classList.contains('conv')) return;
  const p = ovPlan();
  if (scroll != null) ovScroll = scroll;
  if (p.paint === ovPaint) {
    if (scroll != null) {
      ovMain.scrollTop = ovScroll;
      ovScroll = undefined;
    }
    ovPrepareVisibleComposer();
    ovUpdateUsage();
    return;
  }
  const commit = (next = p) => {
    const top = ovScroll ?? ovMain.scrollTop;
    ovScroll = undefined;
    ovCommit(next);
    ovMain.scrollTop = top;
    if (locate) ovLocateCard();
  };
  const motion = document.startViewTransition && !matchMedia('(prefers-reduced-motion:reduce)').matches;
  if (motion && vt) document.startViewTransition(() => commit(ovPlan())).ready.catch(() => {});
  else commit();
}
function ovHistory(scroll = ovMain.scrollTop) {
  return { ov: { ...ovS }, ovCollapsed: [...ovCollapsed], ovExpanded: [...ovExpanded], ovScroll: scroll };
}
function ovSaveHistory() {
  history.replaceState({ ...history.state, ...ovHistory() }, '');
  saveComputerResumes();
}
function ovEntryConversation() {
  return (store.get('start-view') || store.get('last-entry-view')) === 'conversation';
}
function ovRestoreEntry() {
  if (pendingNotice) ovConversationOpened();
  else if (ovEntryConversation()) {
    const c = currentComputer();
    if (c?.win) openWin(JSON.stringify({ computer: c.id, win: c.win, windowId: c.windowId || '', threadId: c.threadId || '' }));
    else ovConversationOpened();
  }
}
function ovRestoreComputers(saved) {
  for (const [id, value] of saved.entries) {
    const st = ovStOf(id);
    st.folded = value.folded;
    if (st.data || !value.overview) continue;
    st.data = value.overview;
    st.offset = value.offset;
    st.prev = new Map(value.overview.sessions.filter(row => row.statusKnown !== false && row.run?.status !== 'unknown')
      .map(row => [ovNativeKey(id, row), { busy: !!row.busy, wait: !!row.waiting, run: row.run }]));
  }
  if (!pendingNotice && !ovEntryConversation()) {
    const sameLevel = ovLevel(saved.view.ov.level) === ovS.level;
    if (sameLevel) Object.assign(ovS, OV_ROOT, saved.view.ov);
    ovS.level = ovLevel(ovS.level);
    ovCollapsed.clear();
    for (const id of saved.view.ovCollapsed) ovCollapsed.add(id);
    ovExpanded.clear();
    for (const id of saved.view.ovExpanded) ovExpanded.add(id);
    ovRender(false, sameLevel ? saved.view.ovScroll : 0);
  }
}
function ovRestore(st) {
  ovClearBatch();
  Object.assign(ovS, OV_ROOT, st?.ov);
  ovS.level = ovLevel(ovS.level);
  ovCollapsed.clear();
  for (const id of st?.ovCollapsed || []) ovCollapsed.add(id);
  ovExpanded.clear();
  for (const id of st?.ovExpanded || []) ovExpanded.add(id);
  if (['fusion', 'favorites'].includes(ovS.level)) refreshFusionWorkspace();
  ovRender(true, st?.ovScroll || 0);
}
function ovMove(change, push = false) {
  ovCancelOpening();
  releaseFusionView();
  ovClearBatch();
  ovSaveHistory();
  const depth = history.state?.ovDepth || 0;
  const immediate = change.level !== undefined || change.status !== undefined || change.comp !== undefined && !push;
  Object.assign(ovS, change);
  if (['fusion', 'favorites'].includes(ovS.level)) refreshFusionWorkspace();
  history[push ? 'pushState' : 'replaceState']({ ...ovHistory(0), ovDepth: depth + Number(push) }, '');
  // A ViewTransition callback may be delayed when the paired browser is not
  // foregrounded. Commit primary tab/filter changes synchronously so the DOM
  // always matches the selected RA view and its capability fetch lifecycle.
  ovRender(!immediate, 0);
}
function ovCloseCard() {
  ovCancelOpening();
  ovS.open = null; ovSaveHistory(); return ovRender(true);
}
function ovUp() {
  if (ovS.open) return ovCloseCard();
  if (ovS.proj) {
    if ((history.state?.ovDepth || 0) > 0) return history.back();
    return ovMove({ proj: null, level: 'projects' });
  }
  if (ovS.comp) ovMove({ comp: null });
}
function ovFocusSession(key) {
  const r = ovRecs().find(x => x.key === key);
  if (!r) return;
  ovCollapsed.delete(r.comp);
  if (r.state === 'idle') ovExpanded.add(r.comp + (r.common ? '|idle' : '|inactive'));
  ovMove({ level: 'sessions', comp: r.comp, proj: null, open: key, query: '', status: 'total' });
}
function ovToast(html, key, pending = false) {
  const t = document.createElement('div');
  t.className = 'ov-toast';
  t.innerHTML = html;
  if (key) { t.dataset.ov = 'jump'; t.dataset.id = key; }
  $('ovToasts').append(t);
  if (!pending) {
    setTimeout(() => t.classList.add('out'), 3400);
    setTimeout(() => t.remove(), 3800);
  }
  return t;
}
async function ovSend(key, act, extra, ok) {
  const r = ovRecs().find(x => x.key === key);
  if (!r) return;
  const e = ovList.find(x => x.id === r.comp);
  const route = '/api/act';
  ovBusy.add(key); ovErr.delete(key); ovRender();
  try {
    const body = JSON.stringify({ win: r.win, threadId: r.threadId, act, ...(act === 'acceptAll' ? {} : { question: r.wait }), ...extra });
    const res = await fetch(e.c.relay + route, { method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', ...await entryHeaders(e.c, 'POST', route, body) }, body });
    const result = await res.json();
    if (!res.ok) ovErr.set(key, I18N.tr(result.error || ovT('操作失败')));
    else { ovToast(`<span>${ovT(ok)}</span>`); ovFetch(e); }
  } catch { ovErr.set(key, I18N.tr('连接电脑失败，请重试')); }
  ovBusy.delete(key);
  ovRender();
}
async function ovSessionRequest(r, action, extra = {}) {
  const entry = ovList.find(e => e.id === r.comp), route = '/api/overview/session';
  if (r.fusion || ['rename', 'archive', 'delete', 'remove'].includes(action)) {
    const link = linkForComputerKey(entry.c.key), device = link?.auth?.device;
    const target = { ...ovTarget(r), action, ...extra }, identity = JSON.stringify([device, target]);
    const existing = desktopOperations.find(request => request.overview === identity);
    if (existing) return existing.promise;
    if (!link?.authed || link.socket.readyState !== 1) throw new Error(ovT('电脑尚未连接，请先重新连接'));
    const request = { overview: identity, device, resultType: 'overviewManaged', message: { t: 'overviewManage', ...target, sel: [r.app, r.windowId, r.threadId].join('|') } };
    request.promise = new Promise((resolve, reject) => {
      request.complete = result => result.ok ? resolve(result.value) : reject(new Error(result.error));
    });
    sendDesktopOperation(request.message, r.comp, link.socket, request);
    return request.promise;
  }
  const body = JSON.stringify({ ...ovTarget(r), action, ...extra });
  const res = await fetch(entry.c.relay + route, { method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(60000),
    headers: { 'content-type': 'application/json', ...await entryHeaders(entry.c, 'POST', route, body) }, body });
  const value = await res.json();
  if (!res.ok) throw new Error(value.error || ovT('操作失败'));
  return value;
}
async function ovManageSession(r, action, extra = {}) {
  ovBusy.add(r.key); ovRender();
  try {
    const value = await ovSessionRequest(r, action, extra);
    if (r.fusion) fusionUpdateWorkspace(r.comp, value.run);
    else {
      if (action === 'rename') await ovStOf(r.comp).flight;
      await ovFetch(ovList.find(e => e.id === r.comp));
    }
    return value;
  } finally { ovBusy.delete(r.key); ovRender(); }
}
function ovShowScope() {
  const entries = [{ id: '', name: ovT('全部电脑') }, ...ovList];
  openSheet('ov-scope', `<h3>${ovT('电脑范围')}</h3>${entries.map(e => `<button type="button" class="opt${(ovS.comp || '') === e.id ? ' cur' : ''}" data-ov-scope-choice="${esc(e.id)}" aria-pressed="${(ovS.comp || '') === e.id}"><span class="lbl ovRaw">${esc(e.name)}</span>${e.id ? `<span class="ov-scope-state ${ovOn(e) ? 'online' : ''}" aria-label="${ovOn(e) ? ovT('在线') : ovComputerStatus(e) === 'offline' ? ovT('离线') : ''}"></span>` : ''}</button>`).join('')}`);
  $('sheet').querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
}
function ovShowComputerDiff(id) {
  const rows = ovRecs().filter(r => r.comp === id && !r.off && !r.fusion && r.changed && !r.workspaceMissing).sort(ovCompare);
  openSheet('ov-diff', `<h3>${ovT('查看改动的会话')}</h3>${rows.map(r => `<button type="button" class="opt" data-ov-diff="${esc(r.key)}"><span class="lbl ovRaw">${esc(r.title)}<span class="sub">${esc(ovContext(r))}</span></span><span class="tag">${r.changed} ${ovT('个文件')}</span></button>`).join('') || `<p class="hint">${ovT('未读取到有改动的会话')}</p>`}`);
}
$('sheet').addEventListener('click', e => {
  const scope = e.target.closest('[data-ov-scope-choice]');
  if (scope) {
    closeSheet();
    ovMove({ comp: scope.dataset.ovScopeChoice || null, proj: null, open: null });
    $('ovCrumbs').querySelector('[data-ov-computer]').focus({ preventScroll: true });
  }
  const diff = e.target.closest('[data-ov-diff]');
  if (diff) {
    const row = ovRecs().find(r => r.key === diff.dataset.ovDiff);
    closeSheet();
    if (row) ovOpen(ovTarget(row), true);
  }
});
function ovSessionMenu(key) {
  const r = ovRecs().find(r => r.key === key) || fusionWorkbenchRecords().find(r => r.key === key);
  if (!r) return;
  if (r.fusion) return showAgentActions(r.threadId, r.title, ['tasks', 'config', 'rename', 'stop', 'remove'], r);
  const id = r.app === 'codex' ? `thread:${r.windowId}:${r.threadId}` : r.threadId;
  showAgentActions(id, r.title, null, r);
}
function ovMarkRead(key) {
  if (!ovDone[key]) return false;
  delete ovDone[key];
  store.set('ov-done', JSON.stringify(ovDone));
  return true;
}
function ovStartBatch() {
  if (!ovIsOverview()) ovMove({ level: 'sessions', proj: null, open: null });
  ovBatch ||= { selected: new Map(), running: false, cancelled: false, results: [], total: 0 };
  ovS.open = null;
  if (document.activeElement?.dataset?.ovInput) document.activeElement.blur();
  ovSaveHistory();
  ovRender();
}
function ovClearBatch() {
  if (ovBatch) ovBatch.cancelled = true;
  ovBatch = null;
}
function ovPruneBatch(scoped) {
  const batch = ovBatch;
  if (!batch?.selected.size) return;
  const eligible = new Map(scoped.filter(ovCanManage).map(r => [ovSessionIdentity(r), r]));
  for (const [id, selected] of batch.selected) {
    if (id === batch.activeKey) continue;
    const row = eligible.get(id);
    if (row && row.app === selected.app) batch.selected.set(id, row);
    else {
      batch.selected.delete(id);
      batch.pruned = true;
    }
  }
}
function ovSelectSession(r) {
  if (!ovCanManage(r) || ovBatch.running) return;
  const id = ovSessionIdentity(r);
  if (ovBatch.selected.has(id)) ovBatch.selected.delete(id); else ovBatch.selected.set(id, r);
  ovBatch.pruned = false;
  ovRender();
}
function ovBatchHtml() {
  if (!ovBatch) return '';
  const b = ovBatch, disabled = !b.selected.size || b.running ? ' disabled' : '';
  const failed = b.results.filter(r => !r.ok);
  const report = b.total ? `<div class="ov-batch-report" role="status">${esc(I18N.tr(`已处理 ${b.results.length}/${b.total}，成功 ${b.results.length - failed.length}，失败 ${failed.length}`))}${failed.length ? `<details><summary>${esc(I18N.tr('失败详情'))}</summary>${failed.map(r => `<p>${esc(r.title)}：${esc(r.error)}</p>`).join('')}</details>` : ''}</div>` : '';
  const notice = b.pruned ? `<div class="ov-batch-report" role="status" data-ov-batch-pruned>${esc(I18N.tr('已取消选择当前范围之外或已不可管理的会话。'))}</div>` : '';
  return `<div class="ov-batch-head"><span>${esc(I18N.tr(`已选 ${b.selected.size} 个会话`))}</span><button data-ov="batch-all"${b.running ? ' disabled' : ''}>${ovT('全选当前范围')}</button></div>`
    + `<div class="ov-batch-actions"><button data-ov="batch-favorite"${disabled}>${ovT('批量收藏')}</button><button class="ov-danger" data-ov="batch-remove"${disabled}>${ovT('删除／归档')}</button><button data-ov="batch-exit">${ovT(b.running ? '停止剩余操作' : '退出管理')}</button></div>${notice}${report}`;
}
async function ovRunBatch(action) {
  const batch = ovBatch;
  if (!batch || batch.running || batch.confirming) return;
  ovPruneBatch(ovScopedRecs());
  if (!batch.selected.size) return ovRender();
  const targets = [...batch.selected.values()].sort((a, b) => a.comp.localeCompare(b.comp) || a.app.localeCompare(b.app));
  if (action === 'remove') {
    const identities = targets.map(r => `${r.title || r.threadId}\n${ovCompName(r.comp)} · ${r.comp} · ${ovAgName(r)} · ${r.threadId}`);
    batch.confirming = true;
    const confirmed = await ask([I18N.tr(`删除或归档所选 ${targets.length} 个会话？`),
      I18N.tr('逐条执行桌面端支持的操作，成功后无法通过取消恢复。'), ...identities].join('\n\n'), I18N.tr('继续'));
    batch.confirming = false;
    if (!confirmed || ovBatch !== batch) return;
    ovPruneBatch(ovScopedRecs());
    if (batch.selected.size !== targets.length || targets.some(r => !batch.selected.has(ovSessionIdentity(r)))) return ovRender();
  }
  if (ovBatch !== batch) return;
  batch.running = true; batch.cancelled = false; batch.results = []; batch.total = targets.length;
  ovRender();
  try {
    for (const target of targets) {
      if (batch.cancelled) break;
      const id = ovSessionIdentity(target), r = batch.selected.get(id);
      if (!r) continue;
      batch.activeKey = id;
      try {
        await ovManageSession(r, action, action === 'favorite' ? { favorite: true } : {});
        batch.results.push({ title: `${ovCompName(r.comp)} · ${r.title}`, ok: true });
        batch.selected.delete(id);
      } catch (error) { batch.results.push({ title: `${ovCompName(r.comp)} · ${r.title}`, ok: false, error: error.message }); }
      batch.activeKey = null;
      ovRender();
    }
  } finally { batch.running = false; ovRender(); }
}
function ovComposerReady(key = ovS.open) {
  return ovToolState?.key === key && ovToolState.phase === 'ready' && mode === 'chat'
    && winTargetReady(ovToolState.target) && ovToolState.sel === viewSel;
}
function ovToolInput() {
  if (!ovComposerReady() || document.body.classList.contains('conv')) return null;
  return document.querySelector('[data-ov-input="' + CSS.escape(ovToolState.key) + '"]');
}
function ovPaintComposerInput(input) {
  if (input === document.activeElement && composing) return;
  const value = ovComposerReady(input.dataset.ovInput) ? text.value : '';
  if (input.value !== value) {
    input.value = value;
    input.setSelectionRange(text.selectionStart, text.selectionEnd, text.selectionDirection);
  }
}
function ovReflectComposer() {
  if (!ovToolState || document.body.classList.contains('conv')) return;
  const reading = ovComposerReady();
  if (ovToolState.reading !== reading) { ovToolState.reading = reading; ovVisible(); }
  const input = ovToolInput();
  if (input) ovPaintComposerInput(input);
  ovRender();
}
document.addEventListener('composer-state', ovReflectComposer);
function ovReleaseComposer() {
  if (!ovToolState) return;
  const input = document.querySelector('[data-ov-input="' + CSS.escape(ovToolState.key) + '"]');
  ovToolState = null;
  if (voiceSession?.input === input) cancelVoice();
  if (input) mentionHide(input);
  mentionInput = text;
  ovMountComposerControls();
  finishWinBinding(new Error('目标会话已切换'));
}
function ovMountComposerControls() {
  let moved = false;
  const input = ovToolInput();
  for (const [id, node] of Object.entries(ovComposerControls)) {
    const parent = input ? $('ovBoard').querySelector(`[data-ov-control="${id}"]`)
      : id === 'attachments' ? document.querySelector('footer') : text.closest('.composerField');
    if (node.parentElement !== parent) {
      if (id === 'attachments' && !input) parent.prepend(node); else parent.append(node);
      if (id !== 'attachments') moved = true;
    }
  }
  if (moved) updateVoiceButton();
}
function ovPrepareVisibleComposer() {
  const input = $('ovBoard').querySelector('[data-ov-input]');
  if (ovOpening && input && !sameWinTarget(ovOpening.target, ovTarget(ovRecs().find(r => r.key === input.dataset.ovInput)))) return;
  if (input && ovToolState?.key !== input.dataset.ovInput) ovPrepareTools(input.dataset.ovInput);
}
function ovPrepareTools(key) {
  if (ovToolState?.key === key && (ovToolState.phase === 'binding' || ovComposerReady(key))) return ovToolState;
  const r = ovRecs().find(r => r.key === key);
  const state = ovToolState = { key, target: ovTarget(r), phase: 'binding' };
  const refresh = winTargetReady(state.target);
  ovErr.delete(key);
  mentionHide();
  state.ready = bindWin(state.target).then(target => {
    if (ovToolState !== state || ovS.open !== key || document.body.classList.contains('conv')) return false;
    state.target = target; state.phase = 'ready'; state.sel = viewSel;
    if (refresh) send({ t: 'attachments' });
    ovReflectComposer();
    return true;
  }, error => {
    if (ovToolState === state) { state.phase = 'error'; ovErr.set(key, error.message); ovRender(); }
    return false;
  });
  return state;
}
async function ovUseTool(key, tool) {
  const state = ovPrepareTools(key);
  if (tool === 'uploadDoc') return openDocumentPicker(state);
  if (!await state.ready || ovToolState !== state) return;
  const input = ovToolInput();
  if (tool === 'insertNewline') { endInputRecall(); insertComposerText('\n', input); }
  else if (tool === 'img') openImagePicker(state);
  else if (tool === 'add') openComposerAdd(input);
  else recallInput(tool === 'inputPrev' ? -1 : 1, input);
}
function ovLocateCard(reply = null) {
  const card = $('ovBoard').querySelector('.ov-open');
  if (!card) return;
  const origin = ovMain.getBoundingClientRect().top - ovMain.scrollTop;
  ovMain.scrollTop = Math.max(card.getBoundingClientRect().top - origin,
    reply ? reply.getBoundingClientRect().bottom - origin - ovMain.clientHeight : 0);
}
function ovLocateReply() {
  const input = document.activeElement;
  if (input?.dataset?.ovInput) ovLocateCard(input.closest('.ov-composer'));
}
async function ovOpen(target, diff = false) {
  const request = ++ovOpenRequest;
  if (target.project && !target.project.root) return status(ovT('尚未读取到项目路径，请在电脑上打开项目后重试'), false);
  releaseFusionView();
  const pending = winTargetPending(target);
  ovOpening = { target, diff, phase: 'opening', navigationId: pending ? selectedConversation.navigation.id : undefined,
    message: ovT(pending ? '正在等待会话内容…' : '正在连接并打开会话…') };
  if (mode !== 'chat') setMode('chat', false);
  const state = ovToolState;
  if (state && winBinding?.target === state.target && selectedConversation.navigation && !target.project
    && sameWinTarget(state.target, target)) {
    ovOpening.navigationId = selectedConversation.navigation.id;
    ovRender();
    ovEnterRequested = false;
    if (await state.ready && request === ovOpenRequest && ovToolState === state && ovComposerReady(state.key)) ovShowConversation();
    return;
  }
  if (state && !sameWinTarget(state.target, target)) ovReleaseComposer();
  if (target.win === 'fusion' && ovS.level !== 'favorites') { ovS.level = 'fusion'; ovS.proj = null; ovSaveHistory(); }
  const json = JSON.stringify(target), e = ovList.find(x => x.id === target.computer);
  if (e.c.key === currentComputer()?.key) return openWin(json);
  const resume = mode === 'chat' && target.win.split(':')[0] === 'codex' && !e.foreign && resumableComputerSocket(e.c);
  if (resume && computerBindingReady(resume)) {
    ovEnterRequested = false;
    const changing = useComputer(e.index), generation = connGen;
    await changing;
    if (request === ovOpenRequest && generation === connGen && currentComputer()?.key === e.c.key) return openWin(json);
    return;
  }
  const here = rememberNotice(json);
  if (!here) return;
  if (target.project || !resumableComputerSocket(here)) pendingNotice = json;
  useComputer(loadComputers().findIndex(c => c.key === here.key));
}
function conversationVisible() { return document.visibilityState === 'visible' && document.body.classList.contains('conv'); }
function ovShowConversation() {
  if (document.body.classList.contains('conv')) return;
  const diff = ovOpening?.diff && winTargetReady(ovOpening.target);
  ovOpening = null;
  ovClearBatch();
  ovSaveHistory();
  history.pushState({ ...ovHistory(), ovConv: true, ovDepth: (history.state?.ovDepth || 0) + 1 }, '');
  ovReleaseComposer();
  document.body.classList.add('conv');
  store.set('last-entry-view', 'conversation');
  autosize(); ovVisible();
  if (diff) requestSessionChanges();
}
function ovConversationOpened(enter = true, target) {
  if (enter || !sameWinTarget(ovOpening?.target, target)) ovEnterRequested = enter;
}
function ovEnterReady() {
  if (!ovEnterRequested || !authed || !windowReady || selectedConversation.navigation) return;
  ovEnterRequested = false;
  ovShowConversation();
}
function ovLeave(st = history.state) {
  ovCancelOpening();
  document.body.classList.remove('conv');
  store.set('last-entry-view', 'overview');
  ovVisible();
  ovRestore(st);
}
function ovBackToBoard() {
  if (history.state?.ovConv && history.state.ovDepth > 0) return history.back();
  ovLeave();
  history.replaceState({ ...ovHistory(), ovDepth: 0 }, '');
}

let ovHold = null, ovHeld = '';
function ovCancelHold() { clearTimeout(ovHold?.timer); ovHold = null; }
$('overview').addEventListener('pointerdown', e => {
  if (e.target.closest('.ov-input-history, [data-ov="tool"][data-v="insertNewline"], .ov-mentions') && e.pointerType === 'mouse') e.preventDefault();
  ovCancelHold(); ovHeld = '';
  const card = e.target.closest('[data-ov-session], [data-ov-menu]');
  if (!card || ovBatch || e.button !== 0 || e.target.closest('button, summary, input, textarea, a, [contenteditable], .ov-last, .ov-run-tools, .ov-attachments')) return;
  const key = card.dataset.ovSession || card.dataset.ovMenu;
  ovHold = { x: e.clientX, y: e.clientY, timer: setTimeout(() => {
    ovHeld = key; ovCancelHold(); ovSessionMenu(key);
  }, 500) };
});
$('overview').addEventListener('pointermove', e => {
  if (ovHold && Math.hypot(e.clientX - ovHold.x, e.clientY - ovHold.y) > 10) ovCancelHold();
});
document.addEventListener('touchend', e => {
  const card = e.target.closest?.('[data-ov-session], [data-ov-menu]');
  if (!ovHeld || (card?.dataset.ovSession || card?.dataset.ovMenu) !== ovHeld) return;
  // The held card has already opened a sheet. Its release cannot dismiss it.
  ovHeld = '';
  e.preventDefault();
}, { capture: true, passive: false });
for (const event of ['pointerup', 'pointercancel']) addEventListener(event, ovCancelHold);
ovMain.addEventListener('scroll', ovCancelHold, { passive: true });
$('overview').addEventListener('click', e => {
  if (e.target.closest('[data-ov-control]')) return;
  if (e.target.closest('.ov-mentions')) return pickMention(e);
  if (e.target.dataset.ovInput) return ovLocateReply();
  const heldCard = e.target.closest('[data-ov-session], [data-ov-menu]');
  if (ovHeld && (heldCard?.dataset.ovSession || heldCard?.dataset.ovMenu) === ovHeld) { ovHeld = ''; e.preventDefault(); return; }
  const el = e.target.closest('[data-ov]');
  if (!el) {
    if (ovS.open && e.target.closest('.ov-main') && !e.target.closest('[data-ov-session], button, a, input, textarea, select, summary, [contenteditable]')) return ovCloseCard();
    return;
  }
  const a = el.dataset.ov, id = el.dataset.id, v = el.dataset.v;
  switch (a) {
    case 'sess':
      if (ovBatch) return ovSelectSession(ovRecs().find(r => r.key === id));
      ovCancelOpening();
      ovS.open = ovS.open === id ? null : id; ovSaveHistory(); return ovRender(true, undefined, !!ovS.open);
    case 'close': return ovCloseCard();
    case 'session-menu': return ovSessionMenu(id);
    case 'scope': return ovShowScope();
    case 'status': return ovMove({ status: v, open: null });
    case 'lane': case 'jump': return ovFocusSession(id);
    case 'fold':
      if (ovCollapsed.has(id)) ovCollapsed.delete(id); else ovCollapsed.add(id);
      ovStOf(id).folded = ovCollapsed.has(id);
      ovSaveHistory();
      return ovRender(true);
    case 'group':
      if (ovExpanded.has(id)) ovExpanded.delete(id); else ovExpanded.add(id);
      ovSaveHistory();
      return ovRender(true);
    case 'proj': return ovMove({ comp: id.split('|')[0], proj: id, level: 'projects', open: null }, true);
    case 'level': case 'filter': {
      const level = ovLevel(v);
      return ovMove({ level, proj: null, open: null, status: 'total', ...(a === 'level' && level === 'sessions' ? { query: '' } : {}) });
    }
    case 'batch-all':
      if (!ovBatch || ovBatch.running) return;
      ovBatch.selected.clear();
      ovBatch.pruned = false;
      for (const r of ovScopedRecs().filter(ovCanManage)) ovBatch.selected.set(ovSessionIdentity(r), r);
      return ovRender();
    case 'batch-favorite': return ovRunBatch('favorite');
    case 'batch-remove': return ovRunBatch('remove');
    case 'batch-exit':
      if (ovBatch.running) ovBatch.cancelled = true; else ovBatch = null;
      return ovRender();
    case 'crumb':
      return ovMove({ open: null });
    case 'up': return ovUp();
    case 'menu': return showMainMenu();
    case 'peer-tasks': return showDeviceControl();
    case 'ra-peer': case 'ra-phone':
      if (ovS.level !== 'devices' || id !== (ovS.comp || currentComputer()?.id)) return;
      return a === 'ra-peer' ? showPeerTasks(id) : showPhoneControl(id);
    case 'ra-access': {
      const row = ovRecs().find(r => r.key === id);
      if (row && ovComposerReady(id)) return RaCoreUI.open(row, ovToolState.target);
      return;
    }
    case 'ra-refresh': return RaCoreUI.refresh();
    case 'ra-device-detail': return RaCoreUI.deviceDetail(id);
    case 'ra-operation': return RaCoreUI.operation(id);
    case 'computer-projects': return showComputerActions(id, v);
    case 'computer-diff': return ovShowComputerDiff(id);
    case 'computer-editor': return openComputerFiles(id);
    case 'computer-terminal': return openComputerTerminal(id);
    case 'computer-transfer': return openTransfer(id);
    case 'retry': return reconnectComputer(id);
    case 'auth': return authorizeComputer(id);
    case 'details': showConnectionDetails(id); return checkComputerConnection(id);
    case 'use': return useComputer(Number(v));
    case 'old': if (loadComputers()[Number(v)]?.key !== currentComputer()?.key) useComputer(Number(v)); return ovShowConversation();
    case 'ext': { const b = loadComputerBookmarks().find(x => x.id === id); return openComputerEntry(new URL('./', b.discovery).href, b.id); }
    case 'full': {
      const r = ovRecs().find(r => r.key === id);
      const stopped = r?.state === 'err' && r.run?.status === 'stopped', done = ovMarkRead(id);
      if (stopped) {
        ovStoppedSeen[id] = r.run.id;
        store.set('ov-stopped-seen', JSON.stringify(ovStoppedSeen));
      }
      if (stopped || done) ovRender();
      return ovOpen(JSON.parse(el.dataset.t));
    }
    case 'open': return ovOpen(JSON.parse(el.dataset.t));
    case 'opt': return ovSend(id, 'opt', { index: Number(v.split(':')[1]) }, '已发送');
    case 'send': if (ovToolInput()?.dataset.ovInput === id) sendComposer(); return;
    case 'queue': return showQueuedMessages();
    case 'tool':
      return ovUseTool(id, v);
    case 'accept': return ovSend(id, 'acceptAll', {}, '已接受改动');
  }
});
$('overview').addEventListener('change', e => {
  if (e.target.matches('[data-ra-origin]')) RaCoreUI.selectOrigin(e.target.value);
});
$('ovFilters').addEventListener('input', e => {
  if (!e.target.matches('[data-ov-search]')) return;
  ovCancelOpening();
  ovS.query = e.target.value; ovS.open = null;
  ovSaveHistory();
  ovRender(false, 0);
});
$('overview').addEventListener('focusin', e => {
  const r = e.target.dataset.ovInput && ovRecs().find(r => r.key === e.target.dataset.ovInput);
  if (r) { ovEditing = { key: r.key, bucket: ovBucket(r) }; ovLocateReply(); }
});
$('overview').addEventListener('focusout', e => {
  const key = e.target.dataset.ovInput;
  if (!key) return;
  queueMicrotask(() => {
    if (ovEditing?.key !== key || document.activeElement?.dataset?.ovInput === key) return;
    ovEditing = null; ovPaint = ''; ovRender();
  });
});
$('overview').addEventListener('keydown', e => {
  if (ovBatch && ['Enter', ' '].includes(e.key) && e.target.dataset.ovSession) {
    e.preventDefault(); ovSelectSession(ovRecs().find(r => r.key === e.target.dataset.ovSession));
  }
});
for (const event of ['input', 'select', 'focusin', 'focusout', 'keydown', 'keyup', 'beforeinput', 'compositionstart', 'compositionend']) {
  $('overview').addEventListener(event, e => { if (e.target.dataset.ovInput) composerInputEvent(e); });
}
$('overview').addEventListener('paste', e => { if (e.target === ovToolInput()) pasteComposerFiles(e); });
$('ovBack').addEventListener('click', ovBackToBoard);
addEventListener('popstate', () => {
  const st = history.state;
  if (st?.viewer || st?.transfer) return;
  if (st?.ovConv) {
    store.set('last-entry-view', 'conversation');
    if (!document.body.classList.contains('conv')) { document.body.classList.add('conv'); ovMountComposerControls(); ovVisible(); }
    return;
  }
  if (document.body.classList.contains('conv')) return ovLeave(st);
  ovRestore(st);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') ovPoll();
  else RaCoreUI.sync(ovS, ovList);
});
for (const [id, t] of [['ovBack', '返回概览'], ['ovUp', '上一级'], ['ovMenu', '菜单']]) $(id).setAttribute('aria-label', ovT(t));
const ovLayout = () => $('overview').classList.toggle('ov-landscape', document.body.classList.contains('land'));
ovLayout();
addEventListener('resize', () => { ovLayout(); ovRender(); });
addEventListener('resize', ovLocateReply);
window.visualViewport?.addEventListener('resize', ovLocateReply);
window.visualViewport?.addEventListener('scroll', ovLocateReply);
ovPrune();
history.replaceState({ ...ovHistory(0), ovDepth: 0 }, '');
ovRestoreEntry();
ovRender();
ovPoll();
setInterval(ovPoll, 4000);
