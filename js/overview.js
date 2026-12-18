/* ---------- overview: projects grouped by computer → sessions ---------- */
const OV_ROOT = { level: 'sessions', allSessions: false, view: 'list', comp: null, proj: null, open: null, reply: null, query: '', status: 'total' };
const ovLevel = level => ({ work: 'fusion', 'peer-tasks': 'devices', 'device-control': 'devices' })[level]
  || (['sessions', 'projects', 'favorites', 'fusion', 'devices'].includes(level) ? level : OV_ROOT.level);
const ovS = { ...OV_ROOT, level: ovLevel(store.get('ov-level')) };
const ovIsOverview = () => ['sessions', 'projects', 'favorites'].includes(ovS.level);
const OV_RANK = { wait: 0, err: 0, run: 1, done: 2, recent: 3, idle: 4, inactive: 5, unknown: 6 };
const OV_AGENT = agentNames;
const OV_EN = {
  '空闲内存': 'Free RAM', '可并行线程': 'CPU threads',
  '查看摘要': 'View summary',
  '动态': 'Activity', '工作空间': 'Workspace', '待处理': 'Pending', '新建会话': 'New session',
  '选择电脑': 'Choose a computer', '没有匹配的会话': 'No matching sessions', '暂无待处理事项': 'Nothing pending',
  '暂无进行中的会话': 'No running sessions', '暂无可用电脑': 'No computers available', '关闭工作空间': 'Close workspace',
  '态势': 'Overview', '需要我处理': 'Needs my attention', '活跃工作': 'Active work', '都处理完了': 'All caught up',
  '空闲历史': 'Idle history', '空闲与历史会话': 'Idle and historical sessions', '进入全部': 'View all', '展开': 'Expand',
  '需重试': 'Needs retry', '刚刚': 'Just now', '进入会话': 'Open conversation', '快速回复': 'Quick reply', '收起': 'Collapse',
  '最近完成': 'Recently completed', '上次工具': 'Last tool', '长按可批量管理': 'Hold to manage', '电脑操作': 'Computer actions',
  '返回概览': 'Back to overview', '上一级': 'Up one level', '菜单': 'Menu', '全部': 'All', '在线': 'Online', '项目': 'Projects', '会话': 'Sessions',
  '工作台': 'Workbench', '文件': 'Files', 'RD 终端': 'Terminal', '待确认': 'Needs approval', '传输': 'Transfer', '新建': 'New',
  '未读取到有改动的会话': 'No sessions with reported changes', '查看改动的会话': 'Sessions with changes',
  '概览': 'Overview', '全部电脑': 'All computers', '电脑范围': 'Computer scope', '不常用': 'Infrequent', '打开对话': 'Open conversation', '进行中': 'In progress',
  '查找地址…': 'Finding address…', '连接电脑…': 'Connecting…', '正在读取项目与会话…': 'Loading projects and sessions…',
  '正在验证设备…': 'Verifying device…', '正在恢复连接…': 'Restoring connection…',
  '暂时无法连接，已暂停自动重试': 'Unavailable; automatic retries paused',
  '重新连接': 'Reconnect', '重新授权': 'Authorize again', '连接详情': 'Connection details', '等待连接…': 'Waiting to connect…',
  '正在读取最新消息…': 'Loading the latest message…', '暂无可读取的摘要': 'No readable preview available', '暂无文本消息': 'No text messages yet', '摘要读取失败': 'Could not load the preview',
  '需要你': 'Needs you', '运行中': 'Running', '正在工作': 'Working', '已停止': 'Stopped', '已完成': 'Done', '空闲': 'Idle', '不活跃': 'Inactive', '全部会话': 'All sessions', '离线': 'Offline', '问题': 'Question',
  '等你确认': 'Waiting for you', '执行': 'Executing', '小修': 'Fixing', '已结束': 'Finished', '正在同步设备…': 'Syncing devices…', '还没有配对的电脑': 'No paired computers yet',
  '打开项目': 'Open project', '个文件': 'files', '连接中…': 'Connecting…', '尚未连接': 'Not connected yet', '已发送': 'Sent', '操作失败': 'Action failed',
  '收藏': 'Favorites', '收藏会话': 'Favorite sessions', '还没有收藏会话': 'No favorite sessions yet', '长按会话卡片可收藏': 'Hold a session card to add it to favorites',
  '项目未打开': 'Project closed', '项目窗口已关闭，点击打开对话后加载': 'Project closed. Open the conversation to load it.',
  '尚未读取到项目路径，请在电脑上打开项目后重试': 'Project path unavailable. Open the project on the computer and try again.',
  '全选当前范围': 'Select this scope', '批量收藏': 'Add favorites', '删除／归档': 'Delete / archive', '退出管理': 'Done', '停止剩余操作': 'Stop remaining',
  '模型未提供': 'Model unavailable', '未提供任务进度': 'No task progress provided', '正在读取运行状态…': 'Loading run status…', '任务进度': 'Task progress',
  '更多操作': 'More actions', '本次发送': 'Send this message', '输入工具': 'Input tools',
  '状态待确认': 'Status unavailable', '执行失败': 'Failed', '其余项目仍在读取…': 'Loading remaining projects…',
  '原生结果待确认': 'Native outcome unconfirmed', '概览同步失败': 'Overview refresh failed',
  '项目读取失败': 'Could not load projects', '列表': 'List', '图形': 'Graph', '图形视图 ↗': 'Graph view ↗',
  '概览视图': 'Overview view', '正在加载图形…': 'Loading graph…', '图形视图': 'Graph view',
  '在线电脑': 'Online computers', '打开 Hub 管理': 'Open Hub management', '只读': 'Read only', '可控': 'Can control',
  '近期通信': 'Recent messages', '暂无消息': 'No messages', '已存储': 'Stored', '已投递': 'Delivered', '已读': 'Read', '回复消息': 'In reply to',
  '活跃': 'Active', '查看通信历史': 'View message history', '更多历史': 'More history', '通信记录读取失败': 'Could not load message records',
  '更多通信关系': 'More communication links',
  '当前没有活跃会话': 'No active sessions', '没有正在运行的会话。空闲会话仍可在列表中查看。': 'No sessions are running. Idle conversations are still in the list.',
  '返回列表': 'Back to list', '空闲留列表': 'Idle sessions in list',
  '仅看活跃': 'Active only', '重置布局': 'Reset layout', '活跃会话图': 'Active session graph',
  '在列表中定位': 'Locate in list', '目标会话': 'Conversation', '活跃会话': 'active sessions', '入口': 'Entry', '电脑': 'Computer',
  '打开对话处理': 'Open conversation to respond', '后台': 'Background', '桌面同步': 'Desktop sync', '跨机已连': 'Peer connected', '最近完成 · 1小时内': 'Completed within 1h',
};
const ovT = s => I18N.lang === 'en' && OV_EN[s] || s;
const OV_ICON = {
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/></svg>',
  monitor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><rect x="2" y="3.5" width="20" height="14" rx="2"/><path d="M12 18v3m-5 0h10"/></svg>',
  ribbon: '<svg viewBox="0 0 44 32" aria-hidden="true"><defs><linearGradient id="raRibbon" x1="0" y1="0" x2=".85" y2="1"><stop stop-color="#d4c6ff"/><stop offset=".4" stop-color="#9981ff"/><stop offset=".7" stop-color="#758ef7"/><stop offset="1" stop-color="#b6eaff"/></linearGradient></defs><path d="M5 21C6 6 10 1 20 14S35 34 39 13C39 2 32 6 21 17S3 32 5 21Z" fill="none" stroke="url(#raRibbon)" stroke-width="6.5"/><path d="M9 8Q12 2 22 16T35 25" fill="none" stroke="url(#raRibbon)" stroke-width="7.5" stroke-linecap="round"/></svg>',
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
const OV_RECENT_DONE_MS = 60 * 60 * 1000;
const ovDone = readUiPreference('ov-done');
const ovStoppedSeen = readUiPreference('ov-stopped-seen');
function ovFailureMarker(run) {
  if (run?.status !== 'stopped' && run?.status !== 'error') return '';
  const at = run.failedAt || run.completedAt || run.finishedAt || run.startedAt;
  return run.id || (at ? 'at:' + at : '');
}
let ovEnterRequested = false;
let ovOpening = null;
let ovOpenRequest = 0;
let ovToolState = null;
const ovComposerControls = { mic: $('mic'), stop: $('stop'), attachments: $('attachments').parentElement };
let ovBatch = null;
let ovList = [], ovScroll, ovEditing = null;
const ovTn = new Map();
const ovTname = k => { let n = ovTn.get(k); if (!n) ovTn.set(k, n = 'ov-t' + (ovTn.size + 1)); return n; };

const ovFmt = ms => {
  const seconds = Math.max(1, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};
const ovAg = app => `<span class="ov-ag">${agentUi[app]?.brand
  ? `<img src="${agentBrand(app)}" alt="">`
  : `<img class="on-dark" src="${agentBrand(app, 'dark')}" alt=""><img class="on-light" src="${agentBrand(app, 'light')}" alt="">`}</span>`;
const ovLogo = (inner, cls = '') => `<span class="ov-logo${cls}">${inner}</span>`;
const ovText = (raw, ui) => raw ? `<span class="ovRaw">${esc(raw)}</span>` : ui ? `<span>${ovT(ui)}</span>` : '';
const ovRecLogo = (r, extra = '') => r.fusion ? ovLogo(ovAg(r.main.app) + extra) : ovLogo(ovAg(r.app) + extra);
const ovAgName = r => r.fusion ? `${I18N.tr('自主编排')} · ${OV_AGENT[r.main.app]}` : OV_AGENT[r.app] || r.app;
const ovTarget = x => ({ computer: x.comp, win: x.win, windowId: x.windowId, threadId: x.threadId || '',
  ...((x.dormant || x.projectAddressed) ? { project: { root: x.workspace, host: x.host } } : {}) });
const ovNativeKey = (comp, s) => `${comp}|${s.projectId}|${s.threadId || s.win}`;
const ovSessionState = r => r.state === 'idle' && r.common === false ? 'inactive' : r.state;
const ovRank = r => OV_RANK[ovSessionState(r)] ?? OV_RANK.unknown;
const ovRecency = r => Math.max(r.start || 0, r.ended || 0, r.used || 0);
const ovCount = recs => recs.reduce((k, r) => (k[ovSessionState(r)]++, k), { wait: 0, err: 0, run: 0, done: 0, recent: 0, idle: 0, inactive: 0, unknown: 0 });
const ovCompare = (a, b) => ovRank(a) - ovRank(b)
  || (ovNeedsYou(a.state) && ovNeedsYou(b.state) ? (ovAttentionSince(a) || Infinity) - (ovAttentionSince(b) || Infinity) : 0)
  || ovRecency(b) - ovRecency(a);
const ovAttentionSince = r => r.state === 'err' ? r.ended || r.used || r.start : r.waitSince || r.start || r.used;
const ovNeedsYou = state => state === 'wait' || state === 'err';
const ovAggregate = (recs, loading = false) => {
  const counts = ovCount(recs), state = loading ? 'unknown' : counts.wait ? 'wait' : counts.err ? 'err' : counts.run ? 'run'
    : counts.done ? 'done' : counts.recent ? 'recent' : counts.idle ? 'idle' : counts.inactive ? 'inactive' : counts.unknown ? 'unknown' : 'idle';
  return { counts, state, used: Math.max(0, ...recs.map(ovRecency)) };
};
const ovCompName = id => ovList.find(e => e.id === id)?.name || '';
const ovSessionIdentity = r => r.key;
const ovCanManage = r => !!r && !r.fusion && !r.off && !!r.threadId && !ovList.find(e => e.id === r.comp)?.c?.hubReadOnly;
const ovTransportStatus = id => /:(?:acp|app-server|agent-sdk|server|http)$/.test(id || '') ? ovT('后台')
  : /:desktop$/.test(id || '') ? ovT('桌面同步') : '';
const ovContext = r => [r.projName, ovAgName(r), ovTransportStatus(r.transport) || r.transportLabel].filter(Boolean).join(' · ');
const ovOn = e => ovComputerStatus(e) === 'online';

function ovComputerStatus(e, st = ovSt.get(e.id)) {
  const link = e.c && linkForComputerKey(e.c.key), status = st?.dataStatus || 'loading';
  if (e.foreign) return status;
  if (e.c?.hub && !e.c.hubOnline) return 'offline';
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
  const midnight = new Date().setHours(0, 0, 0, 0), now = Date.now();
  for (const k in ovDone) {
    const rec = ovDone[k];
    if (!rec || !(rec.at >= midnight) || (rec.seen && now - rec.at >= OV_RECENT_DONE_MS)) delete ovDone[k];
  }
}
let ovDirectoryReady = false, ovDirectoryRevision = 0;
const ovSameRoute = (a, b) => a?.key === b?.key && a?.token === b?.token
  && a?.device === b?.device && a?.relay === b?.relay && a?.hubReadOnly === b?.hubReadOnly;
async function ovSync() {
  const revision = ++ovDirectoryRevision;
  const list = [];
  for (const [index, c] of loadComputers().entries()) {
    list.push({ id: c.id || await computerIdFromKey(c.key), c, index, name: c.name || '电脑', foreign: !!c.discovery && new URL(c.discovery).origin !== location.origin });
  }
  if (revision !== ovDirectoryRevision) return false;
  for (const b of loadComputerBookmarks()) if (!list.some(e => e.id === b.id)) list.push({ id: b.id, name: b.name, foreign: true });
  const changed = list.length !== ovList.length || list.some((e, i) => {
    const old = ovList[i];
    return old.id !== e.id || old.name !== e.name || old.foreign !== e.foreign
      || !ovSameRoute(old.c, e.c) || old.c?.hubOnline !== e.c?.hubOnline;
  });
  if (changed) {
    for (const old of ovList) {
      const replacement = list.find(e => e.id === old.id);
      const same = replacement && ovSameRoute(old.c, replacement.c) && old.foreign === replacement.foreign;
      if (same && old.c?.hubOnline === replacement.c?.hubOnline) continue;
      ovSt.get(old.id)?.controller?.abort();
      if (same) continue;
      for (const key of ovPreviews.keys()) if (key.startsWith(old.id + '|')) ovPreviews.delete(key);
      if (ovPreviewOwner?.key.startsWith(old.id + '|')) {
        ovPreviewOwner.controller.abort();
        ovPreviewOwner = null;
      }
      ovSt.delete(old.id);
      fusionWorkspaces.delete(old.id);
      ovCollapsed.delete(old.id);
    }
  }
  ovList = list;
  ovDirectoryReady = true;
  return changed;
}
function ovDirty() {
  document.dispatchEvent(new Event('ra-ui:overview-dirty'));
}
const ovInvalidations = new Map();
function ovInvalidate(id, { tasks = false, hubOnly = false } = {}) {
  if (document.visibilityState !== 'visible') return;
  const previous = ovInvalidations.get(id);
  if (previous) {
    previous.tasks ||= tasks;
    previous.hubOnly &&= hubOnly;
    return;
  }
  const change = { tasks, hubOnly };
  ovInvalidations.set(id, change);
  setTimeout(() => {
    ovInvalidations.delete(id);
    const entry = ovList.find(row => row.id === id);
    if (!entry || document.visibilityState !== 'visible') return;
    ovFetch(entry, true);
    if (change.tasks) ovRefreshTasks(entry, true, change.hubOnly);
  }, 150);
}
function ovPoll(periodic = false) {
  if (document.visibilityState !== 'visible') return;
  if (mobileHub && mobileHubRefreshDue() && !mobileHubRead) void refreshMobileHub().catch(ovDirty);
  const chat = document.body.classList.contains('conv');
  if (chat && !periodic) return;
  ovSync().then(changed => {
    let clock = false;
    for (const e of ovList) {
      if (!e.c || e.foreign || e.c.hub && !e.c.hubOnline) continue;
      const st = ovSt.get(e.id);
      const active = st?.data?.sessions.some(row => row.busy || row.waiting);
      clock ||= active;
      ovRefreshTasks(e);
      const link = linkForComputerKey(e.c.key);
      const live = st?.data?.overviewEvents && link?.authed && link.socket?.readyState === 1;
      const quiet = !active && !st?.data?.partial && st?.data?.ready;
      if (periodic && st?.seen && st.dataStatus === 'online' && (quiet || chat || live && !st.data.partial)
          && Date.now() - st.seen < 30000) continue;
      ovFetch(e);
    }
    if (!chat) ovRefreshPreview();
    if (changed || !chat && clock) ovDirty();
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
      if (!controller.signal.aborted) preview.at = Date.now();
      preview.flight = null;
      if (ovPreviewOwner === owner) { ovPreviewOwner = null; ovRender(); }
    }
  })();
}
const ovSessionSummary = r => r.tasks?.current || r.last || r.waitText;
function ovPreviewHtml(r) {
  if (r.dormant) return `<div class="ov-hint">${ovT(r.workspace ? '项目窗口已关闭，点击打开对话后加载' : '尚未读取到项目路径，请在电脑上打开项目后重试')}</div>`;
  const summary = r.state !== 'wait' && ovSessionSummary(r);
  const scrollKey = `preview:${esc(r.key)}`;
  const fallback = summary ? `<div class="ov-last ov-now" data-ov-scroll="${scrollKey}">${ovText(summary)}</div>` : '';
  if (r.fusion || r.off) return fallback;
  const preview = ovPreviews.get(r.key);
  const hint = preview?.error ? ovT('摘要读取失败') + '：' + preview.error
    : !preview?.value ? ovT('正在读取最新消息…')
    : !preview.value.available ? ovT('暂无可读取的摘要')
    : !preview.value.last ? ovT('暂无文本消息') : '';
  return hint ? `<div class="ov-hint">${esc(hint)}</div>${fallback}`
    : `<div class="ov-last ov-now" data-ov-scroll="${scrollKey}">${ovText(preview.value.text)}</div>`;
}
function ovFetch(e, updated = false) {
  if (!e?.c || e.foreign || e.c.hub && !e.c.hubOnline) return Promise.resolve();
  const st = ovStOf(e.id);
  if (!computerRetryAllowed(e.c)) return Promise.resolve();
  if (st.flight) {
    st.refresh ||= updated || st.controller?.signal.aborted;
    return st.flight;
  }
  const previous = st.dataStatus, previousError = st.dataError;
  let changed = false;
  const controller = st.controller = new AbortController();
  st.flight = ovLoad(e, st, controller.signal).then(value => { changed = value; }).catch(error => { st.dataStatus = 'offline'; st.dataError = error.message; }).finally(() => {
    st.flight = st.controller = null;
    if (st.refresh) {
      st.refresh = false;
      if (ovSt.get(e.id) === st) ovFetch(ovList.find(row => row.id === e.id));
    }
    if (ovSt.get(e.id) === st && (changed || previous !== st.dataStatus || previousError !== st.dataError)) ovDirty();
  });
  return st.flight;
}
async function ovRead(c, relay, signal) {
  const res = await fetch(relay + '/api/overview', { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), headers: await entryHeaders(c, 'GET', '/api/overview') }).catch(() => null);
  if (!res) return { down: true };
  if (res.status === 401) return { auth: true };
  if (res.status === 404) return { old: true };
  if (!res.ok) return { down: true };
  return { data: await res.json() };
}
async function ovLoad(e, st, signal) {
  const c = e.c;
  const link = linkForComputerKey(c.key), socket = link?.socket, authorization = link?.auth;
  st.stage = c.relay ? 1 : 0;
  if (!c.relay) return;
  const r = await ovRead(c, c.relay, signal).catch(() => ({ down: true }));
  if (signal.aborted || ovSt.get(e.id) !== st || !loadComputers().some(row => ovSameRoute(row, c) && row.hubOnline === c.hubOnline)) return;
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
  ovRefreshTasks(e);
  const signature = JSON.stringify({ ...st.data, now: undefined }, (key, value) => key === 'observedAt' ? undefined : value);
  const changed = signature !== st.signature;
  st.signature = signature;
  return changed;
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
    next.set(r.key, { busy: r.busy, wait: r.wait, waitSince: r.waitSince, state: r.state, run });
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
  ovMarkVisibleRun(e.id);
}
function ovNotify(r, kind) {
  if (document.body.classList.contains('conv')) return;
  const label = kind === 'wait' ? ovBadge(r) : kind === 'done' ? ovT('已完成') : ovT('已停止');
  ovToast(`${ovRecLogo(r)}<span class="ovRaw">${esc(r.title)}</span><small>${label}</small>`, r.key);
}
function ovRecsOf(e, st) {
  const off = ovComputerStatus(e, st) !== 'online', out = [];
  for (const s of st.data.sessions) {
    const key = ovNativeKey(e.id, s);
    const doneEntry = ovDone[key] && (!s.run?.id || ovDone[key].runId === s.run.id) ? ovDone[key] : null;
    const completedAt = (s.run?.status === 'completed' && s.run.completedAt ? s.run.completedAt - st.offset : 0) || doneEntry?.at || 0;
    const terminalAt = s.run?.failedAt || s.run?.completedAt || s.run?.finishedAt;
    const recent = completedAt > 0 && Date.now() - completedAt < OV_RECENT_DONE_MS;
    const done = s.run?.status === 'completed' && (typeof s.seen === 'boolean'
      ? !s.seen && recent : doneEntry && !doneEntry.seen);
    const since = s.startedAt || s.run?.startedAt || st.first.get(key);
    const previous = st.prev?.get(key);
    const waitSince = s.waiting && previous?.wait === s.waiting && previous.run?.id === s.run?.id
      ? previous.waitSince : s.waiting ? (st.fetched && previous ? st.seen : since ? since - st.offset : st.seen) : 0;
    const idleWithoutStatus = (s.dormant && !s.cachedStatusAt) || (!off && st.fetched && s.statusUnloaded === true);
    const known = !idleWithoutStatus && st.fetched && !off && !st.dataError && s.statusKnown !== false;
    const busy = known && !!s.busy, wait = known ? s.waiting || '' : '';
    const failure = s.run?.status === 'error' || s.run?.status === 'stopped';
    const marker = ovFailureMarker(s.run);
    const unreadFailure = failure && (typeof s.seen === 'boolean' ? !s.seen : !marker || ovStoppedSeen[key] !== marker);
    const issue = !off && !st.dataError && !idleWithoutStatus && s.run?.status === 'unknown' ? '原生结果待确认' : '';
    const state = idleWithoutStatus ? 'idle' : wait ? 'wait' : issue ? 'err' : !known ? 'unknown'
      : busy ? 'run' : unreadFailure ? 'err' : done ? 'done' : 'idle';
    const recentDone = !failure && state === 'idle' && recent;
    const activity = s.lastActivityAt ?? s.lastMessageAt, used = Math.max(s.lastUsed || 0, activity || 0);
    const common = busy || !!wait || recentDone || agentSessionCommon({ favorite: s.favorite, lastMessageAt: activity }, st.data.now);
    out.push({ key, comp: e.id, off, issue, state: recentDone ? 'recent' : state, run: s.run, busy, wait, waitSince, cachedStatusAt: s.cachedStatusAt || 0,
      waitText: s.waitingText || '', interactionUnavailable: known && s.interactionUnavailable,
      last: s.last || '', tasks: s.tasks, actions: s.actions || [], devin: !!s.devin, changed: s.changed || 0, acceptAll: !!s.acceptAll,
      win: s.win, windowId: s.windowId, threadId: s.threadId || '', app: s.app, title: s.title || '', project: `${e.id}|${s.projectId}`, projName: s.project,
      start: since ? since - st.offset : 0, ended: terminalAt ? terminalAt - st.offset : completedAt, used: used ? used - st.offset : 0,
      changes: s.changes || null, projectAddressed: s.projectAddressed, favorite: s.favorite === true, common, transport: s.transport, transportLabel: s.transportLabel,
      dormant: !!s.dormant, workspace: s.workspace || '', host: s.host || '', workspaceMissing: s.workspaceMissing === true });
  }
  return out;
}
const ovRecs = () => ovList.flatMap(e => ovSt.get(e.id)?.data ? ovRecsOf(e, ovSt.get(e.id)) : []);
function ovMatches(query, ...values) {
  return !query || values.some(value => String(value || '').toLocaleLowerCase().includes(query));
}
function ovScopedRecs(all = ovRecs(), status = ovS.status) {
  const query = ovS.query.trim().toLocaleLowerCase();
  const scoped = all.filter(r => (!ovS.comp || r.comp === ovS.comp) && (!ovS.proj || r.project === ovS.proj)
    && (status === 'total' || ovEditing?.key === r.key && ovS.open === r.key || (status === 'wait' ? ovNeedsYou(r.state) : r.state === status || status === 'idle' && r.state === 'inactive'))
    && ovMatches(query, r.title, r.projName, ovAgName(r), ovCompName(r.comp)));
  if (ovS.level === 'favorites') return [...new Map(scoped.filter(r => r.favorite).map(r => [ovSessionIdentity(r), r])).values()];
  return scoped;
}
function ovProjects(all) {
  const map = new Map();
  for (const e of ovList) {
    const st = ovSt.get(e.id);
    if (!st?.data) continue;
    for (const w of st.data.windows) map.set(`${e.id}|${w.projectId}`, { key: `${e.id}|${w.projectId}`, comp: e.id, win: w.win, windowId: w.windowId, app: w.app, name: w.project, loading: w.loading, projectAddressed: w.projectAddressed, workspace: w.workspace, host: w.host });
  }
  for (const r of all) if (!r.fusion && !map.has(r.project)) map.set(r.project, { key: r.project, comp: r.comp, win: r.win, windowId: r.windowId, app: r.app, name: r.projName, projectAddressed: r.projectAddressed, workspace: r.workspace, host: r.host });
  return [...map.values()];
}
function ovBadge(r) {
  if (r.off) return ovT('离线');
  if (r.dormant && !r.cachedStatusAt) return ovT('项目未打开');
  if (r.interactionUnavailable) return ovT('当前端不可处理');
  if (r.issue) return ovT(r.issue);
  if (r.state === 'wait') return r.fusion ? ovT('等你确认') : r.wait.startsWith('q:') ? ovT('问题') : ovT('待确认');
  if (r.state === 'run') return r.fusion ? fusionStatus(r.status) : ovT(ovS.proj ? '正在工作' : '运行中');
  return { done: ovT('已完成'), recent: ovT('最近完成'), err: ovT(r.run?.status === 'error' ? '执行失败' : '已停止'), idle: ovT(!r.common ? '不常用' : '空闲'),
    inactive: ovT('不常用'), unknown: ovT('状态待确认') }[r.state];
}
function ovNowHtml(r) {
  if (r.interactionUnavailable) return ovText(interactionUnavailableText(r.interactionUnavailable));
  if (r.state === 'wait') return ovText(r.waitText, r.wait?.startsWith('q:') ? '问题' : '等你确认');
  if (r.state === 'run') return ovText(r.tasks?.current || r.last, '正在工作…');
  if (r.state === 'done') return r.last ? ovText(r.last) : r.changes?.count != null ? `<span>${r.changes.count} ${ovT('个文件')}</span>` : ovText('', '已完成');
  if (r.state === 'err') {
    const error = r.run?.error;
    return ovText((typeof error === 'string' ? error : error?.message) || r.last,
      r.issue || (r.run?.status === 'error' ? '执行失败' : '已停止'));
  }
  return ovText(r.last);
}
function ovProgress(r) {
  if (r.tasks?.total) return { done: r.tasks.done, total: r.tasks.total };
  return null;
}
function ovTime(r) {
  const timestamp = r.state === 'err' ? ovAttentionSince(r) : r.ended;
  if ((r.state === 'recent' || r.state === 'done' || r.state === 'err') && timestamp) {
    const elapsed = Date.now() - timestamp;
    if (elapsed < 60_000) return ovT('刚刚');
    if (I18N.lang === 'en') return `${ovFmt(elapsed)} ago`;
    return elapsed < OV_RECENT_DONE_MS ? `${Math.floor(elapsed / 60_000)} 分钟前` : `${ovFmt(elapsed)} 前`;
  }
  const since = r.state === 'wait' ? r.waitSince || r.start : r.start;
  if (!since || !r.fusion && r.state !== 'wait' && r.state !== 'run') return '';
  const elapsed = ovFmt(Date.now() - since);
  return r.fusion ? `${elapsed} 前` : elapsed;
}
function ovSeg(k) {
  const { html } = globalThis.RaBridge?.overviewViews;
  const parts = [['wait', '--status-wait-emphasis'], ['err', '--status-err'], ['run', '--status-run'],
    ['done', '--status-done'], ['recent', '--status-done'], ['idle', '--status-idle'], ['inactive', '--status-idle'], ['unknown', '--status-unknown']];
  return html`<span class="ov-seg">${parts.filter(([key]) => k[key]).map(([key, token]) => html`
    <i key=${key} style=${ { flex: k[key], background: 'var(' + token + ')' } }></i>`)}</span>`;
}
function ovAgg({ attrs, logo, title, sub, recs, badge, off, vt, loading }) {
  const { html, Markup } = globalThis.RaBridge?.overviewViews;
  const { counts: k, state } = ovAggregate(recs, loading), st = off || state === 'inactive' ? 'idle' : state;
  const label = badge || (k.wait ? `${k.wait} 个等你` : k.err ? `${k.err} 个已停止` : k.run ? `${k.run} 个运行中`
    : ({ done: ovT('已完成'), recent: ovT('最近完成'), inactive: ovT('不常用'), unknown: ovT('状态待确认') })[state] || ovT('空闲'));
  return html`<div key=${vt} class=${`ov-tile ov-agg ov-st-${st}${off ? ' ov-off' : ''}`}
    style=${`view-transition-name:${ovTname(vt)}`} ...${attrs}>
    <${Markup} class="ov-logo ov-stack" content=${logo}/><span class="ov-badge">${label}</span>
    <div class="ov-title ovRaw">${title}</div><div class="ov-now">${sub}</div>
    <div class="ov-foot">${ovSeg(k)}<span class="ov-num">${k.wait + k.run}<small>活跃</small></span></div>
  </div>`;
}
function ovComputerGroup(e, all, projs, single, { compact = false, toolsOnly = false } = {}) {
  const { html, Markup } = globalThis.RaBridge?.overviewViews;
  const st = ovSt.get(e.id), link = e.c && linkForComputerKey(e.c.key);
  const status = ovComputerStatus(e, st);
  if (status === 'online' && !st.loaded) {
    st.loaded = true;
    if (!st.folded) ovCollapsed.delete(e.id);
  }
  const projects = projs.filter(p => p.comp === e.id), recs = all.filter(r => r.comp === e.id);
  const collapsed = ovCollapsed.has(e.id), shortcutsOpen = compact ? ovExpanded.has('tools:' + e.id) : !collapsed;
  const loading = status === 'loading';
  let badge = e.c?.hubReadOnly ? '在线 · 只读' : ovT('在线'), action = null, detail = '';
  if (e.foreign) {
    badge = '在其入口中打开';
    action = e.c ? { 'data-ov': 'use', 'data-v': e.index } : { 'data-ov': 'ext', 'data-id': e.id };
  } else if (status === 'auth') { badge = ovT('重新授权'); action = { 'data-ov': 'auth', 'data-id': e.id }; }
  else if (status === 'old') { badge = '需要更新电脑端'; action = { 'data-ov': 'old', 'data-v': e.index }; }
  else if (status === 'offline') {
    badge = ovT('重新连接'); action = { 'data-ov': 'retry', 'data-id': e.id };
    detail = link?.phase === 'paused' ? ovT('暂时无法连接，已暂停自动重试') : st?.seen ? `离线 · 最后在线 ${ovFmt(Date.now() - st.seen)} 前` : ovT('尚未连接');
  } else if (!loading) detail = ovS.level === 'projects' ? `${projects.length} ${ovT('项目')}` : `${st.data.sessions.length} ${ovT('会话')}`;
  const resources = st?.data?.resources;
  if (status === 'online' && resources && Number.isFinite(resources.freeGiB) && resources.totalGiB > 0)
    detail += ' · ' + ovT('空闲内存') + ' ' + (resources.freeGiB || '<1') + '/' + resources.totalGiB
      + ' GiB · ' + ovT('可并行线程') + ' ' + resources.parallelism;
  if (status === 'online' && st.data.pendingWindows > 0) detail += ' · ' + ovT('其余项目仍在读取…');
  if (st?.dataError && status === 'online') detail += ' · ' + ovT('概览同步失败');
  if (status === 'online' && e.c?.key === currentComputer()?.key && conn.attachFailed) detail = I18N.tr('当前会话尚未就绪');
  if (status === 'online' && st.data.errors?.length) detail += ' · ' + ovT('项目读取失败') + ': '
    + st.data.errors.map(value => `${OV_AGENT[value.app]} · ${value.error}`).join('; ');
  const stage = link?.authed || link?.restoring ? 2 : link?.opened ? 1 : st?.stage || 0;
  if (loading) detail = ovT(link?.retry != null || link?.attempt && link?.socket?.readyState >= 2 || link?.restoring ? '正在恢复连接…' : link?.authed ? '正在读取项目与会话…' : link?.opened ? '正在验证设备…' : !link?.socket && st?.data ? '等待连接…' : stage ? '连接电脑…' : '查找地址…');
  const progress = loading && !e.foreign && html`<span class="ov-computer-progress" aria-hidden="true">
    ${[0, 1, 2].map(i => html`<i key=${i} class=${i < stage ? 'done' : i === stage ? 'current' : ''}></i>`)}
  </span>`;
  const body = !toolsOnly && (compact || !collapsed) && (st?.data || ovS.level === 'favorites') ? ovS.level === 'projects'
    ? ovProjectTiles(projects, all, false) : ovSessions(recs, e.id) : [];
  const empty = !toolsOnly && status === 'online' && st?.data?.ready && !st.data.sessions.length && ovEmpty(I18N.tr('这里还没有会话'));
  const id = e.id, online = status === 'online' && !e.foreign;
  const tools = link?.authed && !e.foreign && !e.c?.hubReadOnly ? [
    ['computer-editor', '文件', OV_ICON.folder, online], ['computer-diff', 'Diff', OV_ICON.diff, online],
    ['computer-terminal', 'RD 终端', OV_ICON.terminal, true], ['computer-transfer', '传输', OV_ICON.sync, true],
  ].filter(([, , , available]) => available) : [];
  const catalog = online ? link?.metadata.get('agentCatalog')?.agents || [] : [];
  const apps = [...new Set([...(st?.data?.windows || []).map(row => row.app), ...catalog.filter(a => a.installed || a.running).map(a => a.app)])].filter(app => OV_AGENT[app]);
  const info = !e.foreign && (status === 'offline' || loading && st?.failure || st?.link?.lastClose);
  return html`<section key=${id} class=${'ov-computer' + (single ? ' ov-computer-single' : '') + (compact ? ' ov-computer-compact' : '')}
    data-ov-node=${'computer:' + id} style=${'view-transition-name:' + ovTname('c:' + id)}>
    <div class="ov-computer-card">
      <div class=${'ov-computer-row ' + status}>
        <button type="button" class="ov-computer-toggle" data-ov=${compact ? "group" : "fold"} data-id=${compact ? "tools:" + id : id} aria-expanded=${shortcutsOpen}>
          <span class="ov-computer-dot" aria-hidden="true"></span>
          <span class="ov-computer-label"><span class="ov-computer-name ovRaw">${e.name}</span>
            ${detail && html`<span class="ov-computer-detail">${detail}</span>`}${progress}</span>
          ${online && html`<span class="ov-computer-online">${badge}</span>`}
          <${Markup} class="ov-computer-arrow" content=${OV_ICON.down}/>
        </button>
        ${action && html`<button type="button" class="ov-computer-action" ...${action}>${badge}</button>`}
        ${info && html`<button type="button" class="ov-computer-info" data-ov="details" data-id=${id} aria-label=${ovT('连接详情')}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 10v7m0-11v1"/></svg>
        </button>`}
      </div>
      ${online && shortcutsOpen && !e.c?.hubReadOnly && html`<div class="ov-computer-agents">
        ${apps.map(app => html`<button key=${app} type="button" data-ov="computer-projects" data-id=${id} data-v=${app}><${Markup} class="ov-inline-icon" content=${ovAg(app)}/>${OV_AGENT[app]}</button>`)}
        <button type="button" class="ov-computer-new" data-ov="computer-projects" data-id=${id} aria-label=${I18N.tr('打开项目／新建会话')}>＋ ${ovT('新建')}</button>
      </div>`}
      ${tools.length > 0 && (!compact || shortcutsOpen) && html`<div class="ov-computer-shortcuts">${tools.map(([event, label, icon]) => html`
        <button key=${event} type="button" class="ov-computer-tool" data-ov=${event} data-id=${id}><${Markup} class="ov-inline-icon" content=${icon}/><span>${ovT(label)}</span></button>`)}</div>`}
    </div>
    ${(body.length || empty && (compact || !collapsed)) && html`<div class="ov-board">${body.length ? body : empty}</div>`}
  </section>`;
}

function ovProjTile(p, recs, showComputer) {
  const { html } = globalThis.RaBridge?.overviewViews;
  const fusion = p.app === 'fusion';
  const apps = fusion ? [...new Set(recs.map(r => r.main.app))].filter(Boolean) : [p.app];
  const attrs = fusion && !recs.length ? { 'data-ov': 'open', 'data-t': JSON.stringify(ovTarget(p)) } : { 'data-ov': 'proj', 'data-id': p.key };
  const sub = html`${showComputer && html`<span class="ovRaw">${ovCompName(p.comp)} · </span>`}<span>${recs.length} 个会话</span>`;
  return ovAgg({ attrs, logo: apps.map(ovAg).join(''), title: p.name, sub, recs,
    badge: p.loading ? ovT('正在读取项目与会话…') : '', loading: p.loading, vt: 'p:' + p.key });
}
function ovProjectTiles(projects, all, showComputer = !ovS.comp) {
  const grouped = new Map(projects.map(p => [p.key, []]));
  for (const r of all) grouped.get(r.project)?.push(r);
  return projects.map(p => ({ ...p, ...ovAggregate(grouped.get(p.key), p.loading) }))
    .sort(ovCompare).map(p => ovProjTile(p, grouped.get(p.key), showComputer));
}
function ovSessTile(r, attention = false) {
  const { html, CardBody, Markup } = globalThis.RaBridge?.overviewViews;
  const open = !ovBatch && ovS.open === r.key;
  const selected = !!ovBatch?.selected.has(ovSessionIdentity(r));
  const needsAttention = attention && ovNeedsYou(r.state);
  const readOnly = needsAttention && ovList.find(e => e.id === r.comp)?.c?.hubReadOnly;
  const cls = ['ov-tile', 'ov-session', 'ov-compact', `ov-st-${r.state}`, needsAttention && 'ov-attention-card',
    open && 'ov-open', r.off && 'ov-off', ovBatch && 'ov-selecting', selected && 'ov-selected'].filter(Boolean).join(' ');
  const target = ovTarget(r), opening = ovOpenState(target), context = ovContext(r);
  const action = open ? {} : { 'data-ov': 'sess', 'data-id': r.key, tabindex: 0,
    role: ovBatch ? 'checkbox' : needsAttention && r.state === 'wait' ? 'group' : 'button',
    ...(ovBatch ? { 'aria-checked': selected, 'aria-disabled': !ovCanManage(r) || ovBatch.running } : needsAttention && r.state === 'wait' ? {} : { 'aria-expanded': false }) };
  const label = ovBadge(r);
  return html`<div key=${r.key} class=${cls} data-ov-session=${r.key} style=${'view-transition-name:' + ovTname(r.key)} ...${action}>
    ${!open && !ovBatch && opening && html`<small class=${'ov-opening' + (opening.phase === 'error' ? ' ov-opening-error' : '')} role="status">${opening.message}</small>`}
    ${ovBatch && ovCanManage(r) && html`<span class="ov-check" aria-hidden="true">${selected ? '✓' : ''}</span>`}
    <span class="ov-logo"><${Markup} class="ov-inline-icon" content=${ovAg(r.app)}/></span>
    ${open && html`<span class="ov-usage" data-ov-preserve="" data-ov-quota-key=${quotaKey(r.comp, `${r.app}|${target.windowId || r.windowId || ''}|${target.threadId || ''}`)}></span>`}
    ${!open && html`<span class="ov-card-surface" aria-hidden="true"></span>`}
    <div class="ov-state"><span class="ov-badge">${label}</span><span class="ov-time">${ovTime(r)}</span></div>
    <div class="ov-title ovRaw" title=${r.title}>${needsAttention && !open ? ovAgName(r) : r.title || ovAgName(r)}</div>
    <div class="ov-context ovRaw" title=${[r.title, context].filter(Boolean).join(' · ')}>${r.projName || r.title}</div>
    ${!open && needsAttention && r.state === 'wait' && html`<button type="button" class="ov-attention-open" data-ov="full" data-id=${r.key} data-t=${JSON.stringify(target)}><span>${ovT(readOnly ? '查看摘要' : '进入会话')}</span></button>`}
    ${open ? html`<div class="ov-card-controls">
      <${Markup} as="button" type="button" class="ov-session-more" data-ov="session-menu" data-id=${r.key} aria-label=${ovT('更多操作')} content=${OV_ICON.more}/>
      <${Markup} as="button" type="button" class="ov-close" data-ov="close" aria-label=${ovT('收起')} content=${OV_ICON.x}/>
      </div><${CardBody} content=${ovCard(r)}/>` : needsAttention && html`<${Markup} as="div" class="ov-attention-text" content=${ovNowHtml(r)}/>`}
  </div>`;
}
function ovOpenLink(r) {
  const target = ovTarget(r);
  const unavailable = r.workspaceMissing || r.dormant && !r.workspace;
  return `<button class="ov-link" data-ov="full" data-id="${esc(r.key)}" data-t="${esc(JSON.stringify(target))}"${unavailable ? ' disabled' : ''}>${r.workspaceMissing ? ovT('项目目录已不存在') : ovOpenLabel(target, '进入会话')}</button>`;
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
    if (!ovOpening.diff && !ovOpening.read) ovOpening = null;
  } else Object.assign(ovOpening, { phase, message });
  if (phase === 'error') ovEnterRequested = false;
  ovRender();
}
function ovUsageHtml(key, scope) {
  const { context, quota } = ovComposerReady(key) ? currentUsageMeters()
    : { context: ovPreviews.get(key)?.value?.context, quota: cachedQuotaSnapshot(scope) };
  const contextPct = meterPercent(context?.pct);
  const used = contextPct === null ? null
    : meterPercent(context.basis === 'remaining' ? 100 - Number(context.pct) : Number(context.pct));
  const meters = [...(used != null ? [{ label: '上下文', pct: used, basis: 'used', tone: meterFill(contextPct, context.basis) }] : []),
    ...headlineQuota(quotaMeterData(liveQuota(quota)).filter(item => item.pct != null))];
  return meters.map(item => {
    const pct = Math.round(item.pct);
    const tone = item.tone ?? meterFill(pct, item.basis);
    const label = esc(`${I18N.tr(item.label)} · ${meterValue(item)}`);
    return `<svg viewBox="0 0 32 32" role="img" aria-label="${label}"><title>${label}</title>
      <circle class="ov-meter-track" cx="16" cy="16" r="13" />
      <circle class="ov-meter-${item.label === '上下文' ? 'context' : 'quota'}${tone ? ' ' + tone : ''}" cx="16" cy="16" r="13"
        pathLength="100" stroke-dasharray="${pct} ${100 - pct}" transform="rotate(-90 16 16)" />
      <text x="16" y="16" dy=".35em" text-anchor="middle">${pct}</text></svg>`;
  }).join('');
}
function ovUpdateUsage() {
  if (document.body.classList.contains('conv')) return;
  const holder = $('ovBoard').querySelector('.ov-open > .ov-usage');
  if (!holder) return;
  const html = ovUsageHtml(holder.closest('[data-ov-session]').dataset.ovSession, holder.dataset.ovQuotaKey);
  if (holder.innerHTML !== html) holder.innerHTML = html;
}
document.addEventListener('usage-state', ovUpdateUsage);
function ovChangesRow(r) {
  const preview = ovPreviews.get(r.key)?.value;
  const c = preview?.changes || r.changes;
  const tool = preview?.tools?.at(-1);
  if (!c?.count && !tool) return '';
  const n = tool ? `<span class="ov-last-tool">${ovT('上次工具')} · ${esc(cleanShellCommand(tool.label))}</span>`
    : `<span>${c.count} ${ovT('个文件')}</span>`;
  const a = c?.count && c.add != null ? `<span class="ov-add">+${c.add}</span>` : '';
  const d = c?.count && c.del != null ? `<span class="ov-del">−${c.del}</span>` : '';
  return n || a || d ? `<div class="ov-meta">${n}${a}${d}</div>` : '';
}
function ovRunHtml(r) {
  const value = ovPreviews.get(r.key)?.value, tasks = value?.tasks || r.tasks;
  const progress = tasks?.total > 0 ? tasks : null;
  const count = progress ? `${ovT('已完成')} ${progress.done}/${progress.total}` : '';
  return progress ? `<div class="ov-run-meta"><span class="ov-run-count">${esc(count)}</span></div>
    <div class="ov-progress" role="progressbar" aria-label="${ovT('任务进度')}" aria-valuemin="0" aria-valuemax="${progress.total}" aria-valuenow="${progress.done}" title="${esc(progress.current || '')}"><i style="width:${Math.round(progress.done / progress.total * 100)}%"></i></div>` : '';
}
function ovCard(r) {
  const online = !r.off, dis = ovBusy.has(r.key) ? ' disabled' : '', key = esc(r.key);
  const preview = ovPreviews.get(r.key)?.value;
  const model = [preview?.model, modelEffortLabel(preview?.model || '', preview?.effort)].filter(Boolean).join(' · ');
  const status = `<div class="ov-status"><div class="ov-state"><span class="ov-badge">${esc(ovBadge(r))}</span><span class="ov-time">${esc(ovTime(r))}</span></div>${model ? `<span class="ov-run-model ovRaw" title="${esc(model)}">${esc(model)}</span>`
    : `<span class="ovRaw" title="${esc(ovContext(r))}">${esc(ovContext(r))}</span>`}</div>`;
  if (ovList.find(e => e.id === r.comp)?.c?.hubReadOnly)
    return status + ovPreviewHtml(r) + '<div class="ov-hint">只读节点 · 仅查看会话摘要</div><div class="ov-card-actions"><button type="button" data-ov="close">' + ovT('收起') + '</button></div>';
  const canReply = !r.fusion && !r.dormant && !r.workspaceMissing && online;
  const replyOpen = ovS.reply === r.key;
  const ready = ovComposerReady(r.key), replyDis = !ready || $('send').disabled ? ' disabled' : '';
  const tool = (id, disabled = dis) => `<button data-ov="tool" data-id="${key}" data-v="${id}" title="${esc($(id).title)}" aria-label="${esc($(id).ariaLabel)}"${disabled}>${$(id).innerHTML}</button>`;
  const composer = canReply ? `<div class="ov-attachments" data-ov-node="attachments:${key}" data-ov-control="attachments" data-ov-preserve></div><div class="ov-mentions" data-ov-preserve hidden></div><div class="ov-composer" data-ov-node="reply:${key}"><div class="ov-input-history">${['inputPrev', 'inputNext'].map(id => tool(id)).join('')}</div><textarea data-ov-input="${key}" rows="1" enterkeyhint="send" placeholder="${r.state === 'wait' ? '输入回复…' : `告诉 ${OV_AGENT[r.app]} 下一步…`}"${!ready ? ' disabled' : ''}></textarea><button class="ov-send" data-ov="send" data-id="${key}" aria-label="${esc($('send').textContent)}" title="${esc($('send').textContent)}"${replyDis}>${OV_ICON.arrow}</button></div>` : '';
  let body;
  if (r.state === 'wait') {
    body = `<div class="ov-q ov-now" data-ov-scroll="question:${key}">${ovNowHtml(r)}</div>
      <div class="ov-hint">${ovT('打开对话处理')}</div>` + ovPreviewHtml(r) + ovChangesRow(r);
  } else {
    const p = r.tasks && ovProgress(r);
    body = (r.state === 'run' && !r.fusion ? ovRunHtml(r) : p ? `<div class="ov-progress"><i style="width:${Math.round(p.done / p.total * 100)}%"></i></div><div class="ov-pmeta"><span><b>${p.done}</b><em>/${p.total} 项任务</em></span></div>${r.tasks.current ? `<div class="ov-cur ov-now" data-ov-scroll="current:${key}">${ovText(r.tasks.current)}</div>` : ''}` : '')
      + ovPreviewHtml(r)
      + ovChangesRow(r)
      + (r.state === 'err' ? `<div class="ov-now">${ovNowHtml(r)}</div>` : '')
      + (r.fusion ? `<div class="ov-meta"><span>主 Agent · ${esc(OV_AGENT[r.main.app])}</span><span>${esc(r.main.model || '')}</span></div>` : '');
  }
  const opening = ovOpenState(ovTarget(r)), errorMessage = ovErr.get(r.key);
  const err = ovErr.has(r.key) && (!opening || errorMessage !== opening.message) ? `<div class="ov-errbox">${esc(errorMessage)}</div>` : '';
  const off = r.off ? '<div class="ov-hint">电脑离线</div>' : '';
  const queueCount = ready ? queuedMessages().count : 0;
  const queue = queueCount ? `<button class="ov-queue" data-ov="queue" data-id="${key}" aria-haspopup="dialog">${I18N.tr('排队')} ${queueCount} ▾</button>` : '';
  const tools = canReply ? `<div class="ov-tools">${['add', 'img', 'uploadDoc'].map(id => tool(id)).join('')}<span data-ov-node="mic:${key}" data-ov-control="mic" data-ov-preserve></span><span data-ov-node="stop:${key}" data-ov-control="stop" data-ov-preserve></span>${tool('insertNewline')}${queue}</div>` : '';
  const message = opening ? opening.message : ready && $('msg').className !== 'quiet' ? $('msg').textContent : '';
  const messageClass = opening ? opening.phase === 'error' ? 'err' : '' : $('msg').className;
  const toolStatus = message ? `<div class="ov-tool-status ${messageClass}" role="status">${esc(message)}</div>` : '';
  return status + body + off + err + `<div class="ov-card-actions">${ovOpenLink(r)}${canReply ? `<button type="button" data-ov="quick-reply" data-id="${key}">${ovT('快速回复')}</button>` : ''}<button type="button" data-ov="close">${ovT('收起')}</button></div><div class="ov-reply-body" ${replyOpen ? '' : 'hidden'}>${composer}${tools}</div>` + toolStatus;
}
function ovSessionGroup(label, recs, id) {
  if (!recs.length) return null;
  const { html } = globalThis.RaBridge?.overviewViews;
  const expanded = ovExpanded.has(id);
  return html`<section key=${id} class="ov-inactive" data-ov-node=${'group:' + id}>
    <button type="button" class="ov-inactive-toggle" data-ov="group" data-id=${id} aria-expanded=${expanded}>
      <span>${ovT(label)} · ${recs.length}</span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 5 7 7-7 7"/></svg>
    </button>
    ${expanded && html`<div class="ov-inactive-grid">${recs.map(ovScopedTile)}</div>`}
  </section>`;
}
const ovBucket = r => ovNeedsYou(r.state) ? 'wait' : ['run', 'done', 'recent'].includes(r.state) ? 'active' : ovSessionState(r);
function ovSessionGroups(recs) {
  const groups = { wait: [], active: [], idle: [], inactive: [], unknown: [] };
  // Keep the focused composer in place across polling updates.
  for (const r of recs.slice().sort(ovCompare)) {
    const current = ovBucket(r);
    const bucket = current !== 'unknown' && ovEditing?.key === r.key && ovEditing.bucket !== 'unknown' ? ovEditing.bucket : current;
    groups[bucket].push(r);
  }
  return groups;
}
function ovSessions(recs, scope) {
  const { html, SectionHeading } = globalThis.RaBridge?.overviewViews;
  const { wait, active, idle, inactive, unknown } = ovSessionGroups(recs);
  const directIdle = ovS.query || ovS.status === 'idle' || ovBatch || ovS.level === 'favorites';
  const live = [...wait, ...active];
  return [
    live.length > 0 && html`<${SectionHeading} key="active" label=${ovT('活跃工作')} count=${live.length} detail=${ovT('长按可批量管理')}/>`,
    ...live.map(ovScopedTile),
    ...(directIdle ? idle.map(ovScopedTile) : [ovSessionGroup('空闲与历史会话', idle, scope + '|idle')]),
    ...(directIdle ? inactive.map(ovScopedTile) : [ovSessionGroup('不常用', inactive, scope + '|inactive')]),
    ovSessionGroup('状态待确认', unknown, scope + '|unknown'),
  ].filter(Boolean);
}
function ovSituation(scoped, projs, all) {
  const { html, SectionHeading } = globalThis.RaBridge?.overviewViews;
  const { wait, active, unknown, idle, inactive } = ovSessionGroups(scoped);
  const filtered = ovS.status === 'wait' || ovS.status === 'run';
  const history = filtered ? ovSessionGroups(all) : { idle, inactive };
  const computers = ovList.filter(entry => !ovS.comp || entry.id === ovS.comp).sort((a, b) => ovOn(b) - ovOn(a));
  const taskRows = typeof ovTaskEntries === 'function' ? ovTaskEntries() : [];
  const taskBoard = taskRows.length ? ovTaskBoard(taskRows) : [];
  const taskIssues = typeof ovTaskIssues === 'function' ? ovTaskIssues(computers) : [];
  return [
    wait.length > 0 && html`<${SectionHeading} key="wait" tone="wait" label=${ovT('需要我处理')} count=${wait.length}/>`,
    ...wait.map(row => ovSessTile(row, true)),
    ...taskBoard,
    ...taskIssues,
    !filtered && ovSessionGroup('状态待确认', unknown, (ovS.comp || '') + '|overview-unknown'),
    active.length > 0 && html`<${SectionHeading} key="active" label=${ovT(filtered ? '进行中' : '活跃工作')} detail=${!filtered && ovT('最近完成 · 1小时内')}/>`,
    ...active.map(row => ovSessTile(row)),
    filtered && !scoped.length && !taskBoard.length && !taskIssues.length && ovEmpty(ovT(ovS.status === 'wait' ? '暂无待处理事项' : '暂无进行中的会话')),
    html`<button key="all-sessions" type="button" class="ov-inactive-toggle ov-all-entry" data-ov="all-sessions">
      <span>${ovT('全部会话')} (${all.length}) / ${ovT('空闲历史')} (${history.idle.length + history.inactive.length})</span><span>${ovT('进入全部')} ▸</span>
    </button>`,
    !filtered && !wait.length && !taskIssues.length && !taskRows.some(({ gate, task }) => gate || task.state !== 'COMPLETED' && task.state !== 'CANCELLED')
      && !active.some(row => row.state === 'run') && !unknown.length && computers.length > 0
      && computers.every(ovOn) && html`<div key="caught-up" class="ov-caught-up">✓ ${ovT('都处理完了')}</div>`,
    ...computers.map(entry => ovComputerGroup(entry, all, projs, false, { compact: true, toolsOnly: true })),
    !computers.length && ovEmpty(ovT(loadComputers().length ? '正在同步设备…' : '还没有配对的电脑')),
  ].filter(Boolean);
}
function ovEmpty(text, detail = '') {
  const { html } = globalThis.RaBridge?.overviewViews;
  return html`<div class="ov-empty">${text}${detail && html`<small>${detail}</small>`}</div>`;
}
function ovScopedTile(row) {
  return ovSessTile(row);
}
function ovBoard(all, projs, scoped, inScope) {
  const { html } = globalThis.RaBridge?.overviewViews;
  if (ovS.level === 'fusion') return [fusionBoard(), RaCoreUI.work()];
  if (ovS.level === 'devices') return RaCoreUI.devices(ovList);
  if (ovS.view === 'graph') {
    const graph = globalThis.RaBridge?.overviewGraph;
    if (!graph) return ovEmpty(ovT('正在加载图形…'));
    const computers = ovList.map(entry => {
      const data = ovSt.get(entry.id)?.data;
      return { id: entry.id, name: entry.name, online: !!entry.c && !entry.foreign && ovOn(entry), direct: !!entry.c && !entry.c.hub,
        peers: data?.pairedPeers, latencyMs: data?.latencyMs, entries: data?.entries };
    });
    const sessions = all.filter(row => !ovS.proj || row.project === ovS.proj).sort(ovCompare)
      .map(row => ({ ...row, agentName: ovAgName(row), computerName: ovCompName(row.comp),
        transportText: ovTransportStatus(row.transport) || row.transportLabel }));
    return html`<${graph.View} model=${graph.build(computers, sessions, ovS.comp, globalThis.RaBridge.readHubGraph())} language=${I18N.lang} open=${ovGraphOpen} locate=${ovGraphLocate}/>`;
  }
  if (!ovS.allSessions && !ovS.proj && ovS.level === 'sessions') return ovSituation(scoped, projs, inScope);
  const query = ovS.query.trim().toLocaleLowerCase(), isFavorites = ovS.level === 'favorites', filtered = ovS.status !== 'total';
  const noMatches = () => ovEmpty(I18N.tr('没有匹配的项目或会话'));
  if (!ovS.proj) {
    const projectsWithMatches = (query || filtered) && new Set(scoped.map(row => row.project));
    const matchedProjects = filtered ? projs.filter(p => projectsWithMatches.has(p.key))
      : query ? projs.filter(p => projectsWithMatches.has(p.key) || ovMatches(query, p.name, OV_AGENT[p.app], ovCompName(p.comp))) : projs;
    const groups = new Set((ovS.level === 'projects' ? matchedProjects : scoped).map(row => row.comp));
    const list = ovList.filter(e => (!ovS.comp || e.id === ovS.comp) && (!(query || isFavorites || filtered) || groups.has(e.id)))
      .sort((a, b) => ovOn(b) - ovOn(a));
    if (list.length) {
      const projects = ovS.level === 'projects';
      const rows = projects ? (filtered ? scoped : all) : scoped.filter(r => r.state !== 'unknown');
      const board = list.map(e => ovComputerGroup(e, rows, matchedProjects, ovList.length === 1 && ovOn(e), { compact: ovS.level === 'sessions' }));
      if (!projects) {
        const unknown = scoped.filter(r => r.state === 'unknown').sort(ovCompare);
        if (unknown.length) board.push(ovSessionGroup('状态待确认', unknown, (ovS.comp || '') + '|unknown'));
      }
      return board;
    }
    return query || filtered ? noMatches() : isFavorites ? ovEmpty(ovT('还没有收藏会话'), ovT('长按会话卡片可收藏')) : ovEmpty(ovT(loadComputers().length ? '正在同步设备…' : '还没有配对的电脑'));
  }
  const items = ovSessions(scoped, ovS.proj);
  if (items.length) return items;
  if (query || filtered) return noMatches();
  const p = projs.find(x => x.key === ovS.proj);
  return p && p.app !== 'fusion'
    ? html`<div class="ov-empty"><button class="ov-btn ov-pri" data-ov="open" data-t=${JSON.stringify(ovTarget(p))}>${ovT('打开项目')}</button></div>`
    : ovEmpty(I18N.tr('这里还没有会话'));
}
function ovPlan(all = ovRecs()) {
  const { html, Markup, StatusPills, OverviewTabs, OverviewFilters, ViewSwitch } = globalThis.RaBridge?.overviewViews;
  const overview = ovIsOverview(), listing = overview && ovS.view === 'list';
  const drilldown = overview && (ovS.allSessions || ovS.level !== 'sessions' || !!ovS.proj);
  const projs = overview ? ovProjects(all) : [];
  const scoped = ovScopedRecs(overview ? all : []);
  ovPruneBatch(scoped);
  const inScope = ovS.status === 'total' ? scoped : ovScopedRecs(overview ? all : [], 'total');
  const k = { ...ovCount(inScope), total: inScope.length };
  const up = !!(ovS.open || ovS.comp || ovS.proj || overview && drilldown);
  const crumbs = html`<button type="button" class="ov-scope ovRaw" data-ov="scope" data-ov-computer=""
    aria-haspopup="dialog" aria-label=${ovT('电脑范围')}>
    <span>${ovCompName(ovS.comp) || ovT(overview ? '态势' : '全部电脑')}</span><${Markup} class="ov-inline-icon" content=${OV_ICON.down}/>
  </button>
    ${!up && !ovBatch && html`<${Markup} as="button" type="button" class="ov-shortcut" data-ov="workspace"
      aria-label=${ovT('工作空间')} aria-haspopup="dialog" content=${OV_ICON.ribbon}/>`}
    ${listing && !drilldown && !ovBatch && html`<${Markup} as="button" type="button" class="ov-shortcut" data-ov="workspace-search"
      aria-label=${I18N.tr('搜索项目或会话')} aria-haspopup="dialog" content=${OV_ICON.search}/>`}
    ${overview && drilldown && html`<i>›</i><strong>${ovT('全部会话')}</strong>`}${ovS.proj && html`<i>›</i><button data-ov="crumb" data-v="proj"><span class="ovRaw">${projs.find(p => p.key === ovS.proj)?.name || ''}</span></button>`}`;
  const fusionWait = fusionAttentionCount();
  const attention = all.filter(r => (!ovS.comp || r.comp === ovS.comp) && !r.fusion && ovNeedsYou(r.state)).length;
  const tabs = [['sessions', ovT('态势'), OV_ICON.grid, attention], ['fusion', ovT('工作台'), OV_ICON.workbench, fusionWait],
    ['devices', I18N.tr('设备'), OV_ICON.peers, 0]].map(([id, label, icon, count]) => ({ id, label, icon, count }));
  const levels = html`<${OverviewTabs} active=${overview ? 'sessions' : ovS.level} tabs=${tabs}/>`;
  const filterItems = [['sessions', 'all', '全部', ''], ['projects', 'projects', '项目', OV_ICON.folder], ['favorites', 'favorites', '收藏', OV_ICON.star]]
    .map(([id, value, label, icon]) => ({ id, value, name: ovT(label), icon }));
  const filters = listing && drilldown && html`<${OverviewFilters} items=${filterItems} active=${ovS.level} query=${ovS.query}
    label=${I18N.tr('概览筛选')} search=${I18N.tr('搜索项目或会话')}/>`;
  const summaryItems = [['total', ovS.level === 'favorites' ? '收藏会话' : '全部', 'var(--fg-3)', k.total],
    ['wait', '待确认', 'var(--status-wait-text)', k.wait + k.err], ['run', '运行中', 'var(--accent-text)', k.run], ['idle', '空闲', 'var(--status-idle)', k.idle + k.inactive]]
    .map(([value, label, color, count]) => ({ value, label: ovT(label), color, count }));
  const summary = listing && (drilldown || !ovBatch && ovS.status !== 'total') &&
    html`<${StatusPills} items=${drilldown ? summaryItems : summaryItems.slice(0, 3)} selected=${ovS.status}/>`;
  const lane = !listing || ovS.level !== 'projects' || ovS.proj ? '' : scoped.filter(r => r.state === 'wait').sort(ovCompare)
    .map(r => `<div class="ov-lane-item" data-ov="lane" data-id="${esc(r.key)}">${ovRecLogo(r)}<span class="ovRaw">${esc(r.title)}</span><small>${esc(ovBadge(r))}</small></div>`).join('');
  const viewSwitch = overview && html`<${ViewSwitch} view=${ovS.view} list=${ovT('列表')} graph=${ovT('图形')}/>`;
  return { up, drilldown, crumbs, levels, filters, summary, lane, viewSwitch,
    board: ovBoard(all, projs, scoped, inScope), batch: listing ? ovBatchHtml() : '' };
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
    const children = matchUiChildren([...parent.childNodes], [...next.childNodes], key, (node, wanted) => {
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
    syncChildren(parent, children, { anchor, beforeRemove(removed) {
      if (ovToolState && removed.some(node => node.contains(mentionInput))) {
        mentionHide(mentionInput);
        mentionInput = text;
      }
    } });
  };
  patch(container, template.content);
  for (const input of container.querySelectorAll('[data-ov-input]')) ovPaintComposerInput(input);
}
let ovLanePaint = '';
function ovCommit(p) {
  if (ovToolState && ovToolState.key !== ovS.open) { ovReleaseComposer(); ovVisible(); }
  const { render } = globalThis.RaBridge?.overviewViews;
  $('overview').classList.toggle('ov-project', !!ovS.proj);
  $('overview').dataset.level = ovS.level;
  $('overview').dataset.allSessions = String(p.drilldown);
  $('overview').dataset.view = ovIsOverview() ? ovS.view : 'list';
  $('ovUp').classList.toggle('ov-hide', !p.up);
  render(p.crumbs, $('ovCrumbs'));
  render(p.levels, $('ovTabs'));
  const create = $('ovNew');
  create.hidden = !!ovBatch || !ovIsOverview() || ovS.view !== 'list' || !ovWorkspaceTargets().length;
  create.setAttribute('aria-label', I18N.tr('打开项目／新建会话'));
  const view = $('ovView');
  render(p.viewSwitch || null, view);
  view.hidden = !p.viewSwitch;
  view.setAttribute('aria-label', ovT('概览视图'));
  const filters = $('ovFilters');
  render(p.filters || null, filters);
  filters.hidden = !p.filters;
  render(p.summary || null, $('ovSummary'));
  if (ovLanePaint !== p.lane) {
    ovPatch($('ovLane'), p.lane);
    ovLanePaint = p.lane;
  }
  $('ovLane').hidden = !p.lane;
  const board = $('ovBoard');
  const scrolls = new Map([...board.querySelectorAll('[data-ov-scroll]')].map(el => [el.dataset.ovScroll, { top: el.scrollTop, left: el.scrollLeft }]));
  render(p.board, board);
  for (const el of board.querySelectorAll('[data-ov-scroll]')) {
    const pos = scrolls.get(el.dataset.ovScroll);
    if (pos) { el.scrollTop = pos.top; el.scrollLeft = pos.left; }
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
  if (ovS.comp && (ovList.length || ovDirectoryReady) && !ovList.some(entry => entry.id === ovS.comp)) {
    ovCancelOpening();
    ovClearBatch();
    Object.assign(ovS, { comp: null, proj: null, open: null, reply: null });
    ovSaveHistory();
  }
  ovRefreshPreview();
  RaCoreUI.sync(ovS, ovList);
  document.dispatchEvent(new Event('ra-ui:overview'));
  if (document.body.classList.contains('conv') || !globalThis.RaBridge?.overviewViews) return;
  const all = ovRecs();
  if (sheetKind === 'ov-workspace') $('sheet').querySelector('.ws-shell')?.paintRows?.(all);
  if (scroll != null) ovScroll = scroll;
  const commit = next => {
    const top = ovScroll ?? ovMain.scrollTop;
    ovScroll = undefined;
    ovCommit(next);
    ovMain.scrollTop = top;
    if (locate) ovLocateCard();
  };
  const motion = document.startViewTransition && !matchMedia('(prefers-reduced-motion:reduce)').matches;
  if (motion && vt) document.startViewTransition(() => commit(ovPlan())).ready.catch(() => {});
  else commit(ovPlan(all));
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
  if (restoreOverviewNotice()) return;
  if (pendingNotice) ovConversationOpened();
  else if (ovEntryConversation()) {
    if (mode === 'terminal') {
      // Terminal entry uses the selected computer and does not wait for an Agent chat.
      const enter = () => {
        if (mode === 'terminal' && ovEntryConversation() && !pendingNotice) ovShowConversation();
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', enter, { once: true });
      else enter();
      return;
    }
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
  if (ovS.level === 'fusion') refreshFusionWorkspace();
  ovRender(true, st?.ovScroll || 0);
}
function ovMove(change, push = false) {
  ovCancelOpening();
  releaseFusionView();
  ovClearBatch();
  ovSaveHistory();
  const depth = history.state?.ovDepth || 0;
  const immediate = change.level !== undefined || change.view !== undefined || change.status !== undefined || change.comp !== undefined && !push;
  Object.assign(ovS, change);
  if (ovS.level === 'fusion') refreshFusionWorkspace();
  history[push ? 'pushState' : 'replaceState']({ ...ovHistory(0), ovDepth: depth + Number(push) }, '');
  // A ViewTransition callback may be delayed when the paired browser is not
  // foregrounded. Commit primary tab/filter changes synchronously so the DOM
  // always matches the selected RA view and its capability fetch lifecycle.
  ovRender(!immediate, 0);
}
function ovCloseCard() {
  ovCancelOpening();
  ovS.open = null; ovS.reply = null; ovSaveHistory(); return ovRender(true);
}
function ovUp() {
  if (ovS.open) return ovCloseCard();
  if (ovS.proj) {
    if ((history.state?.ovDepth || 0) > 0) return history.back();
    return ovMove({ proj: null, level: 'projects' });
  }
  if (ovIsOverview() && (ovS.allSessions || ovS.level !== 'sessions')) return (history.state?.ovDepth || 0) > 0 ? history.back()
    : ovMove({ level: 'sessions', allSessions: false, proj: null, query: '', status: 'total' });
  if (ovS.comp) ovMove({ comp: null });
}
function ovRevealSessionGroup(r) {
  const bucket = ovBucket(r);
  if (bucket !== 'wait' && bucket !== 'active') ovExpanded.add(r.comp + '|' + bucket);
}
function ovFocusSession(key) {
  const r = ovRecs().find(x => x.key === key);
  if (!r) return;
  ovCollapsed.delete(r.comp);
  ovRevealSessionGroup(r);
  ovMove({ level: 'sessions', view: 'list', allSessions: true, comp: r.comp, proj: null, open: key, query: '', status: 'total' });
}
function ovGraphLocate(key, computer) {
  const row = key && ovRecs().find(value => value.key === key && !value.dormant);
  const comp = row?.comp || computer || null;
  if (comp) {
    ovCollapsed.delete(comp);
    ovStOf(comp).folded = false;
  }
  if (row) ovRevealSessionGroup(row);
  ovMove({ level: 'sessions', view: 'list', allSessions: true, comp, proj: null, open: null, query: '', status: 'total' });
  const selector = row ? `[data-ov-session="${CSS.escape(row.key)}"]`
    : comp ? `[data-ov-node="computer:${CSS.escape(comp)}"]` : '';
  const target = selector ? $('ovBoard').querySelector(selector) : $('ovCrumbs').querySelector('[data-ov-computer]');
  if (!target) return;
  target.classList.add('ov-graph-located');
  target.scrollIntoView({ block: 'center' });
  (target.matches('[tabindex]') ? target : target.querySelector('button'))?.focus({ preventScroll: true });
  const timer = setTimeout(() => target.classList.remove('ov-graph-located'), 1800);
  target.addEventListener('animationend', () => { clearTimeout(timer); target.classList.remove('ov-graph-located'); }, { once: true });
}

function ovOpenSession(key, target) {
  const r = ovRecs().find(row => row.key === key);
  if (!r || !sameWinTarget(ovTarget(r), target)) return status(I18N.tr('当前会话尚未就绪'), false);
  if (ovList.find(e => e.id === r.comp)?.c?.hubReadOnly) {
    ovFocusSession(key);
    ovLocateCard();
    return;
  }
  return ovOpen(target, false, { key, comp: r.comp, run: r.run });
}

function ovGraphOpen(key) {
  const row = ovRecs().find(value => value.key === key);
  if (!row || row.off || row.dormant || row.workspaceMissing) return status(I18N.tr('当前会话尚未就绪'), false);
  return ovOpenSession(key, ovTarget(row));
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
async function ovSessionRequest(r, action, extra = {}) {
  const entry = ovList.find(e => e.id === r.comp), route = '/api/overview/session';
  if (r.workspace && r.threadId && !r.host && !r.dormant && ['rename', 'archive', 'delete', 'close'].includes(action)) {
    // Project-backed tabs use the workspace path as a UI key, not a native window ID.
    const params = { app: r.app, project_path: r.workspace, thread_id: r.threadId,
      ...(r.windowId && r.windowId !== r.workspace && { window_id: r.windowId }),
      action, ...(extra.name && { name: extra.name }) };
    const key = 'overview-command:' + JSON.stringify([r.comp, entry.c.device, params]);
    const original = sessionStorage.getItem(key);
    const client_request_id = original || crypto.randomUUID();
    sessionStorage.setItem(key, client_request_id);
    const lookup = () => requestRelayCommand(entry.c, 'operation_status', { action: 'manage_session', client_request_id }, { httpOnly: true });
    const result = original ? await lookup()
      : await requestRelayCommand(entry.c, 'manage_session', { ...params, client_request_id }).catch(lookup);
    if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(result.state)) sessionStorage.removeItem(key);
    if (result.state !== 'SUCCEEDED') throw new Error(result.error || 'operation_receipt_unconfirmed');
    return result.result || {};
  }
  if (['rename', 'archive', 'delete', 'remove', 'close'].includes(action)) {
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
    if (action === 'rename') await ovStOf(r.comp).flight;
    await ovFetch(ovList.find(e => e.id === r.comp));
    return value;
  } finally { ovBusy.delete(r.key); ovRender(); }
}
// These are shortcuts to the same computer picker and native sessions as the overview.
// Re-resolve keys at click time since connections can change while the sheet is open.
function ovWorkspaceTargets() {
  return ovList.filter(e => (!ovS.comp || e.id === ovS.comp) && e.c && !e.c.hubReadOnly && ovOn(e));
}
function ovWorkspaceNew(anchor) {
  const targets = ovWorkspaceTargets();
  if (targets.length === 1) return showComputerActions(targets[0].id);
  openSheet('ov-workspace-new', `<h3>${ovT('选择电脑')}</h3>${targets.map(e =>
    `<button type="button" class="opt" data-ws-target="${esc(e.id)}"><span class="lbl ovRaw">${esc(e.name)}</span><span class="ov-scope-state online"></span></button>`
  ).join('') || `<p class="hint">${ovT('暂无可用电脑')}</p>`}`, { anchor });
}
function ovWorkspaceRows(all, expanded, query) {
  const rows = all.filter(r => !ovS.comp || r.comp === ovS.comp).sort(ovCompare);
  const runs = ovList.filter(e => (!ovS.comp || e.id === ovS.comp) && e.c && ovOn(e)).flatMap(e =>
    fusionRunsFor(e).map(run => ({ comp: e.id, runId: run.id, app: 'fusion',
      title: run.title, projName: run.project?.name })));
  const groups = new Map();
  const stars = new Map();
  for (const row of rows) {
    if (row.favorite) stars.set(ovSessionIdentity(row), row);
    // Group display by location, but never dispatch on the folder label.
    const location = row.workspace ? JSON.stringify([row.comp, row.host, row.workspace]) : row.project;
    if (!groups.has(location)) groups.set(location, []);
    groups.get(location).push(row);
  }
  const title = r => [r.title, r.projName, ovAgName(r), ovCompName(r.comp)].join(' · ');
  const item = r => `<button type="button" class="ws-item ovRaw" aria-current="${!!r.key && r.key === ovS.open}"
    ${r.runId ? `data-ws-run="${esc(r.runId)}" data-ws-computer="${esc(r.comp)}"` : `data-ws-key="${esc(r.key)}"`}
    title="${esc(title(r))}">
    ${ovAg(r.app)}<span>${esc(r.title || ovAgName(r))}</span>
    <small>${OV_ICON.monitor}${esc(ovCompName(r.comp))}</small></button>`;
  let any = false;
  const group = (id, name, icon, entries, opened) => {
    // Search all records, but only mount the buttons that can be seen.
    const matches = query ? entries.filter(r => ovMatches(query, title(r))) : entries;
    if (!matches.length) return '';
    any = true;
    const open = query || (expanded.get(id) ?? opened);
    return `<details data-ws-group="${esc(id)}" class="${icon === OV_ICON.star ? 'ws-stars' : 'ws-project'}"${open ? ' open' : ''}>
      <summary>${OV_ICON.down}${icon}<span class="ovRaw">${esc(name)}</span><small>${entries.length}</small></summary>
      ${open ? matches.map(item).join('') : ''}</details>`;
  };
  return [
    stars.size ? group('stars', ovT('收藏'), OV_ICON.star, [...stars.values()], true) : '',
    ...[...groups].map(([id, entries], i) => group(id, entries[0].projName || ovCompName(entries[0].comp), OV_ICON.folder, entries, i < 3)),
    runs.length ? group('fusion', 'Fusion', OV_ICON.fusion, runs, !rows.length) : '',
    `<p class="hint"${any ? ' hidden' : ''}>${ovT('没有匹配的会话')}</p>`,
  ].join('');
}
function ovShowWorkspace(anchor, focusSearch) {
  const search = I18N.tr('搜索项目或会话');
  openSheet('ov-workspace', `<div class="ws-shell">
    <div class="ws-head"><h3>${ovT('工作空间')}</h3><button type="button" data-ws-close aria-label="${ovT('关闭工作空间')}">${OV_ICON.x}</button></div>
    <label class="ws-search">${OV_ICON.search}<input type="search" placeholder="${esc(search)}" aria-label="${esc(search)}" autocomplete="off"></label>
    <div class="ws-scroll"></div>
    <div class="ws-foot"><button type="button" data-ws-new${ovWorkspaceTargets().length ? '' : ' disabled'}>＋　${ovT('新建会话')}</button>
      <button type="button" data-ws-menu aria-label="${ovT('菜单')}">${OV_ICON.more}</button></div>
  </div>`, { anchor, placement: 'sheet' });
  const shell = $('sheet').querySelector('.ws-shell');
  const searchBox = shell.querySelector('input');
  const list = shell.querySelector('.ws-scroll');
  const expanded = new Map();
  let lastRows, records;
  list.addEventListener('toggle', event => {
    const section = event.target;
    if (!section.matches('details') || searchBox.value.trim()) return;
    expanded.set(section.dataset.wsGroup, section.open);
    // Initial open attributes also emit toggle. Avoid rebuilding those rows.
    if (section.open !== !!section.querySelector('.ws-item')) shell.paintRows(records);
  }, true);
  searchBox.addEventListener('input', () => { shell.paintRows(records); list.scrollTop = 0; });
  shell.paintRows = all => {
    records = all;
    shell.querySelector('[data-ws-new]').disabled = !ovWorkspaceTargets().length;
    const query = searchBox.value.trim().toLocaleLowerCase();
    const rows = ovWorkspaceRows(all, expanded, query);
    if (lastRows === rows) return;
    const scroll = list.scrollTop;
    const focused = document.activeElement?.closest('.ws-item,summary');
    const group = focused?.closest('details')?.dataset.wsGroup;
    const id = focused?.dataset.wsKey || focused?.dataset.wsRun;
    lastRows = rows;
    list.innerHTML = rows;
    if (!query) for (const section of list.querySelectorAll('details')) {
      expanded.set(section.dataset.wsGroup, section.open);
    }
    if (group) {
      const next = [...list.querySelectorAll('details')].find(s => s.dataset.wsGroup === group);
      const control = id ? [...next?.querySelectorAll('.ws-item') || []].find(b => (b.dataset.wsKey || b.dataset.wsRun) === id) : next?.querySelector('summary');
      (control || searchBox).focus({ preventScroll: true });
    }
    list.scrollTop = scroll;
  };
  shell.paintRows(ovRecs());
  if (focusSearch) searchBox.focus({ preventScroll: true });
}
$('sheet').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  const data = button.dataset;
  if (sheetKind === 'ov-workspace-new' && data.wsTarget) {
    const entry = ovWorkspaceTargets().find(e => e.id === data.wsTarget);
    return entry ? showComputerActions(entry.id) : ovWorkspaceNew(button);
  }
  if (sheetKind !== 'ov-workspace') return;
  if ('wsClose' in data) return closeSheet();
  if ('wsNew' in data) return ovWorkspaceNew(button);
  if ('wsMenu' in data) return showMainMenu();
  if (data.wsRun) {
    const entry = ovList.find(e => e.id === data.wsComputer);
    const run = entry && fusionRunsFor(entry).find(r => r.id === data.wsRun);
    closeSheet();
    if (!entry?.c || !ovOn(entry) || !run) return status(I18N.tr('当前会话尚未就绪'), false);
    return ovOpen(fusionWorkbenchTarget(entry, run));
  }
  if (data.wsKey) {
    const row = ovRecs().find(r => r.key === data.wsKey);
    closeSheet();
    if (!row) return status(I18N.tr('当前会话尚未就绪'), false);
    if (row.off || !ovList.find(e => e.id === row.comp)?.c || row.workspaceMissing || row.dormant && !row.workspace) return ovFocusSession(row.key);
    return ovOpenSession(row.key, ovTarget(row));
  }
});

function ovShowScope(anchor) {
  const entries = [{ id: '', name: ovT('全部电脑') }, ...ovList];
  const filters = ovS.level === 'sessions' && !ovS.allSessions && !ovS.proj && ovS.view === 'list' && !ovBatch
    ? `<h3>${I18N.tr('概览筛选')}</h3>${[['total', '全部'], ['wait', '待处理'], ['run', '进行中']].map(([value, label]) =>
      `<button type="button" class="opt" data-ov-filter="${value}" aria-pressed="${ovS.status === value}">${ovT(label)}</button>`).join('')}` : '';
  openSheet('ov-scope', `<h3>${ovT('电脑范围')}</h3>${entries.map(e => `<button type="button" class="opt${(ovS.comp || '') === e.id ? ' cur' : ''}" data-ov-scope-choice="${esc(e.id)}" aria-pressed="${(ovS.comp || '') === e.id}"><span class="lbl ovRaw">${esc(e.name)}</span>${e.id ? `<span class="ov-scope-state ${ovOn(e) ? 'online' : ''}" aria-label="${ovOn(e) ? ovT('在线') : ovComputerStatus(e) === 'offline' ? ovT('离线') : ''}"></span>` : ''}</button>`).join('')}${filters}`, { anchor, placement: 'popover' });
  $('sheet').querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
}
function ovShowComputerDiff(id) {
  const rows = ovRecs().filter(r => r.comp === id && !r.off && !r.fusion && r.changed && !r.workspaceMissing).sort(ovCompare);
  openSheet('ov-diff', `<h3>${ovT('查看改动的会话')}</h3>${rows.map(r => `<button type="button" class="opt" data-ov-diff="${esc(r.key)}"><span class="lbl ovRaw">${esc(r.title)}<span class="sub">${esc(ovContext(r))}</span></span><span class="tag">${r.changed} ${ovT('个文件')}</span></button>`).join('') || `<p class="hint">${ovT('未读取到有改动的会话')}</p>`}`);
}
$('sheet').addEventListener('click', e => {
  const filter = e.target.closest('[data-ov-filter]');
  if (filter) {
    closeSheet();
    return ovMove({ status: filter.dataset.ovFilter, open: null });
  }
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
function ovSessionMenu(key, anchor) {
  const r = ovRecs().find(r => r.key === key);
  if (!r) return;
  const id = agentFlag(r.app, 'window', 'compositeThreadKey') ? `thread:${r.windowId}:${r.threadId}` : r.threadId;
  showAgentActions(id, r.title, null, r, anchor);
}
const ovReadWrites = new Map();
async function ovMarkRead(key, run, explicit = true) {
  const entry = ovList.find(e => key.startsWith(e.id + '|'));
  const st = entry && ovSt.get(entry.id);
  const row = st?.data?.sessions.find(session => ovNativeKey(entry.id, session) === key);
  if (typeof row?.seen === 'boolean') {
    const marker = RemoteAgentRules.runReadMarker(run);
    if (!marker || row.seen || entry.c?.hubReadOnly || st.dataError || !entry.c?.relay
        || marker !== RemoteAgentRules.runReadMarker(row.run) || ovReadWrites.has(key)) return false;
    ovReadWrites.set(key, marker);
    try {
      const response = await post('/api/overview/seen',
        { win: row.win, windowId: row.windowId || '', threadId: row.threadId, marker }, { computer: entry.c });
      if (response.status === 409) { ovFetch(entry, true); return false; }
      const receipt = await response.json();
      if (!response.ok || receipt.seen !== true) throw Error(receipt.error || '已读状态同步失败');
      if (!ovSameRoute(loadComputers().find(c => c.id === entry.id), entry.c)) return false;
      const current = st.data.sessions.find(session => ovNativeKey(entry.id, session) === key);
      if (current && RemoteAgentRules.runReadMarker(current.run) === marker) current.seen = true;
      ovDirty();
      return true;
    } catch (error) {
      if (explicit) status(I18N.tr(error.message), false);
      return false;
    } finally { ovReadWrites.delete(key); }
  }
  const marker = ovFailureMarker(run);
  if (marker && ovStoppedSeen[key] !== marker) {
    ovStoppedSeen[key] = marker;
    store.set('ov-stopped-seen', JSON.stringify(ovStoppedSeen));
    return true;
  }
  if (!ovDone[key] || ovDone[key].seen || run?.id && ovDone[key].runId !== run.id) return false;
  ovDone[key] = { ...ovDone[key], seen: true };
  store.set('ov-done', JSON.stringify(ovDone));
  return true;
}
function ovMarkVisibleRun(id = currentComputer()?.id) {
  if (!id || !notifyConversationVisible() || !windowReady || selectedConversation.navigation) return;
  const computer = currentComputer();
  if (computer?.id !== id) return;
  const row = ovSt.get(id)?.data?.sessions.find(session => session.app === currentApp
    && session.windowId === computer.windowId && session.threadId === computer.threadId);
  // The legacy relay stores read markers through ovShowConversation.
  if (typeof row?.seen === 'boolean' && !chatStale && lastChat?.run && lastChat.thread === computer.threadId)
    void ovMarkRead(ovNativeKey(id, row), lastChat.run, false);
}
function ovStartBatch() {
  ovS.view = 'list';
  if (!ovIsOverview()) ovMove({ level: 'sessions', proj: null, open: null });
  ovS.allSessions = true;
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
  const input = $('ovBoard').querySelector('.ov-reply-body:not([hidden]) [data-ov-input]');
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
  const viewport = ovMain.getBoundingClientRect();
  const visibleTop = Math.max(viewport.top, $('overview').querySelector('.ov-top').getBoundingClientRect().bottom);
  const origin = viewport.top - ovMain.scrollTop;
  ovMain.scrollTop = Math.max(0, card.getBoundingClientRect().top - origin - (visibleTop - viewport.top),
    reply ? reply.getBoundingClientRect().bottom - viewport.bottom + ovMain.scrollTop : 0);
}
function ovLocateReply() {
  const input = document.activeElement;
  if (input?.dataset?.ovInput) ovLocateCard(input.closest('.ov-composer'));
}
async function ovOpen(target, diff = false, read = null) {
  if (ovList.find(e => e.id === target.computer)?.c?.hubReadOnly) return status('该 Hub 节点为只读，请查看会话摘要。', false);
  const request = ++ovOpenRequest;
  if (target.project && !target.project.root) return status(ovT('尚未读取到项目路径，请在电脑上打开项目后重试'), false);
  releaseFusionView();
  const pending = winTargetPending(target);
  ovOpening = { target, diff, read, phase: 'opening', navigationId: pending ? selectedConversation.navigation.id : undefined,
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
  const resume = mode === 'chat' && agentFlag(target.win.split(':')[0], 'window', 'resumeThreadSocket') && !e.foreign && resumableComputerSocket(e.c);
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
function notifyConversationVisible() { return mode === 'chat' && conversationVisible(); }
function ovShowConversation() {
  if (document.body.classList.contains('conv')) return;
  const opened = ovOpening?.phase === 'opening' && mode === 'chat' && winTargetReady(ovOpening.target);
  const diff = opened && ovOpening.diff;
  const read = opened && ovOpening.read;
  ovOpening = null;
  ovClearBatch();
  ovSaveHistory();
  history.pushState({ ...ovHistory(), ovConv: true, ovDepth: (history.state?.ovDepth || 0) + 1 }, '');
  ovReleaseComposer();
  document.body.classList.add('conv');
  // Only acknowledge the run that was requested, after its own live thread is visible.
  if (read && notifyConversationVisible()) {
    const current = ovSt.get(read.comp)?.data?.sessions.find(row => ovNativeKey(read.comp, row) === read.key);
    if (current && current.run?.id === read.run?.id && ovFailureMarker(current.run) === ovFailureMarker(read.run))
      void ovMarkRead(read.key, read.run, false);
  }
  ovMarkVisibleRun();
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
  ovPoll();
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
  if (!card || ovBatch || e.button !== 0 || e.target.closest('button, summary, input, textarea, a, [contenteditable], .ov-now, .ov-run-tools, .ov-attachments')) return;
  const key = card.dataset.ovSession || card.dataset.ovMenu;
  const anchor = { x: e.clientX, y: e.clientY };
  ovHold = { ...anchor, timer: setTimeout(() => {
    ovHeld = key; ovCancelHold();
    const row = ovRecs().find(r => r.key === key);
    if (ovS.allSessions && ovCanManage(row)) {
      ovStartBatch();
      ovSelectSession(row);
    } else ovSessionMenu(key, anchor);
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
      ovS.open = ovS.open === id ? null : id; ovS.reply = null; ovSaveHistory(); return ovRender(true, undefined, !!ovS.open);
    case 'close': return ovCloseCard();
    case 'all-sessions': return ovMove({ allSessions: true, level: 'sessions', open: null, query: '', status: 'total' }, true);
    case 'quick-reply': {
      const card = el.closest('.ov-card');
      ovS.reply = id;
      card.querySelector('.ov-reply-body').hidden = false;
      const input = card.querySelector('[data-ov-input]');
      if (input?.disabled) ovPrepareTools(id).ready.then(ready => { if (ready) card.querySelector('[data-ov-input]')?.focus(); });
      else input?.focus();
      return;
    }
    case 'session-menu': return ovSessionMenu(id, el);
    case 'workspace': case 'workspace-search': return ovShowWorkspace(el, a === 'workspace-search');
    case 'workspace-new': return ovWorkspaceNew(el);
    case 'scope': return ovShowScope(el);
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
      return ovMove({ level, allSessions: a === 'filter', proj: null, open: null, status: 'total', ...(a === 'level' && level === 'sessions' ? { query: '', view: 'list' } : {}) });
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
    case 'view':
      if (!ovIsOverview() || !['list', 'graph'].includes(v) || ovS.view === v) return;
      return ovMove({ view: v, open: null });
    case 'ra-graph':
      if (ovS.level !== 'devices') return;
      return ovMove({ level: 'sessions', view: 'graph', comp: id, proj: null, open: null, status: 'total', query: '' });
    case 'menu': return showMainMenu();
    case 'ra-phone':
      if (ovS.level !== 'devices' || id !== (ovS.comp || currentComputer()?.id)) return;
      return showPhoneControl(id);
    case 'ra-refresh': return RaCoreUI.refresh();
    case 'ra-device-detail': return RaCoreUI.deviceDetail(id);
    case 'ra-hub': return globalThis.RaBridge.openHubManagement();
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
    case 'full': return ovOpenSession(id, JSON.parse(el.dataset.t));
    case 'open': return ovOpen(JSON.parse(el.dataset.t));
    case 'task-notice': return openWin(el.dataset.t);
    case 'task-refresh': return ovInvalidate(id, { tasks: true });
    case 'send': if (ovToolInput()?.dataset.ovInput === id) sendComposer(); return;
    case 'queue': return showQueuedMessages();
    case 'tool':
      return ovUseTool(id, v);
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
    ovEditing = null; ovRender();
  });
});
$('overview').addEventListener('keydown', e => {
  if (['Enter', ' '].includes(e.key) && e.target.dataset.ov === 'sess') {
    e.preventDefault(); e.target.click();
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
  if (document.visibilityState === 'visible') { ovMarkVisibleRun(); ovPoll(); }
  else {
    ovPreviewOwner?.controller.abort();
    ovPreviewOwner = null;
    RaCoreUI.sync(ovS, ovList);
  }
});
for (const [id, t] of [['ovBack', '返回概览'], ['ovUp', '上一级'], ['ovMenu', '菜单']]) $(id).setAttribute('aria-label', ovT(t));
const ovLayout = () => $('overview').classList.toggle('ov-landscape', document.body.classList.contains('land'));
ovLayout();
addEventListener('ra-hub-update', event => {
  if (document.visibilityState !== 'visible') return;
  const update = event.detail.event;
  if (update) {
    if (['task_event', 'approval_needed'].includes(update.type) && update.computer_id) {
      ovInvalidate(update.computer_id, { tasks: true, hubOnly: true });
      if (['task.completed', 'task.failed', 'task.approval_required', 'task.question_required'].includes(update.data?.name)) {
        const { task_id: taskId, state } = update.data;
        ovTaskToast(update.computer_id, { taskId, viaHub: true }, ovTaskStates[String(state).toUpperCase()] || '待处理');
      }
    }
    return;
  }
  // HTTP and socket snapshots share the same directory update.
  void ovSync().then(changed => {
    if (pendingNotice) restoreOverviewNotice();
    const selected = currentComputer();
    if (selected?.hubOnline && !linkForComputerKey(selected.key)?.socket) void reconnectComputer(selected.id, 'auto');
    if (changed) void warmComputerSockets().catch(() => {});
    if (changed || ovS.level === 'devices' || ovS.view === 'graph') ovDirty();
  }).catch(ovDirty);
});
addEventListener('resize', () => { ovLayout(); ovRender(); });
addEventListener('resize', ovLocateReply);
window.visualViewport?.addEventListener('resize', ovLocateReply);
window.visualViewport?.addEventListener('scroll', ovLocateReply);
ovPrune();
history.replaceState({ ...ovHistory(0), ovDepth: 0 }, '');
document.addEventListener('DOMContentLoaded', () => {
  ovRestoreEntry();
  ovRender();
  ovPoll();
  setInterval(() => ovPoll(true), 4000);
}, { once: true });
