import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { h } from '../../app/vendor/preact.mjs';
import htm from '../../app/vendor/htm.mjs';

const renderText = node => Array.isArray(node) ? node.map(renderText).join('')
  : typeof node === 'object' && node ? renderText(node.props.children) : node === false || node == null ? '' : String(node);
const nodesOf = node => Array.isArray(node) ? node.flatMap(nodesOf)
  : typeof node === 'object' && node ? [node, ...nodesOf(node.props.children)] : [];


const core = fs.readFileSync(new URL('../../app/js/core.js', import.meta.url), 'utf8');
const catalog = fs.readFileSync(new URL('../../app/js/agent-catalog.js', import.meta.url), 'utf8');
const { agentNames, agentBrand, agentFlag, agentUi } = vm.runInNewContext(catalog + '\n' + core.slice(0, core.indexOf('const store =')) + '\n' + core.match(/const APP_VERSION = [^;]+;/)[0] + '\n({ agentNames, agentBrand, agentFlag, agentUi })');
const source = fs.readFileSync(new URL('../../app/js/overview.js', import.meta.url), 'utf8');
const uiHelpers = fs.readFileSync(new URL('../../app/js/ui-helpers.js', import.meta.url), 'utf8');
const chat = fs.readFileSync(new URL('../../app/js/chat.js', import.meta.url), 'utf8');
const sheets = fs.readFileSync(new URL('../../app/js/sheet-usage.js', import.meta.url), 'utf8');
const raCore = fs.readFileSync(new URL('../../app/js/ra-core-ui.js', import.meta.url), 'utf8');
const perfFormatters = sheets.slice(sheets.indexOf('function fmtDuration('), sheets.indexOf('function renderPerfChip('));
const quotaCacheStart = sheets.indexOf('const quotaCache =');
const quotaWidgets = [
  sheets.slice(sheets.indexOf('const quotaStates ='), sheets.indexOf('function renderContext(')),
  sheets.slice(quotaCacheStart, sheets.indexOf("document.addEventListener('composer-state'", quotaCacheStart)),
].join('\n');
const startup = source.indexOf('\novLayout();');
assert.ok(startup > 0);
const element = { addEventListener() {}, setAttribute() {}, querySelector: () => element };
const overview = vm.runInNewContext(uiHelpers + '\n' + source.slice(0, startup)
  + '\n' + chat.slice(chat.indexOf('function cleanShellCommand('), chat.indexOf('function renderTool('))
  + '\n' + quotaWidgets
  + '\n({ ovRecsOf, ovAggregate, ovContext, ovSessions, ovCompare, ovScopedRecs, ovBadge, ovFmt, ovTime, ovDone, ovSessTile, ovTarget, ovS, ovPlan, ovSt, ovExpanded, ovChangesRow, ovPreviews, ovCard, ovUsageHtml, quotaCache, quotaKey, meterValue, setComputers: entries => { ovList = entries; }, setOpening: value => { ovOpening = value; } })', {
  $: () => element,
  store: { get: () => null },
  document: element,
  addEventListener() {},
  agentNames: { cursor:'Grok Build', devin:'Devin', codex:'Codex', fusion:'Fusion', opencode:'OpenCode', claude:'Claude Code', agy:'Antigravity' },
  I18N: { lang: 'zh', tr: value => value },
  sameWinTarget: (left, right) => JSON.stringify(left) === JSON.stringify(right), modelEffortLabel: () => '',
  fusionAttentionCount: () => 0, fusionWorkbenchRecords: () => [],
  currentComputer: () => ({ id: 'first', key: 'paired' }),
  windowReady: false, viewSel: 'devin|local|other-thread',
  agentFlag,
  agentUi,
  agentBrand: (app, theme) => `logo-${app}-${theme}.svg`,
  agentSessionCommon: session => session.favorite,
  esc: String,
  RaBridge: { overviewViews: { html: htm.bind(h) } },
});

test('dormant and not-loaded sessions contribute to the same idle group', () => {
  const recs = overview.ovRecsOf({ id: 'computer', foreign: true }, {
    fetched: true, dataStatus: 'online', first: new Map(),
    data: { sessions: [
      { threadId: 'dormant', dormant: true, statusKnown: false, favorite: true },
      { threadId: 'unloaded', app: 'codex', statusKnown: false, statusUnloaded: true, favorite: true },
    ] },
  });
  assert.deepEqual(Array.from(recs, row => [row.threadId, row.state]), [
    ['dormant', 'idle'], ['unloaded', 'idle'],
  ]);
  assert.equal(overview.ovAggregate(recs).state, 'idle');
  assert.equal(overview.ovAggregate(recs).counts.idle, 2);
  const groupText = renderText(overview.ovSessions(recs, 'all'));
  assert.match(groupText, /空闲与历史会话 · 2/);
  assert.doesNotMatch(groupText, /运行状态未加载/);
});

test('the PWA session subtitle displays the current native transport', () => {
  const projection = { projectId: 'isolated', project: 'QA', threadId: 'same-thread', app: 'codex', statusKnown: true };
  const records = (transportLabel, transport, app = projection.app) => overview.ovRecsOf({ id: 'computer', foreign: true }, {
    fetched: true, dataStatus: 'online', first: new Map(), data: { sessions: [{ ...projection, app, transportLabel, transport }] },
  });
  assert.equal(overview.ovContext(records('VS Code')[0]), 'QA · Codex · VS Code');
  assert.equal(overview.ovContext(records('App Server')[0]), 'QA · Codex · App Server');
  assert.equal(overview.ovContext(records()[0]), 'QA · Codex');
  assert.equal(overview.ovContext(records('Desktop', 'agy:desktop', 'agy')[0]), 'QA · Antigravity · 桌面同步');
  assert.equal(overview.ovContext(records('App Server', 'codex:app-server')[0]), 'QA · Codex · 后台');
  assert.equal(records('VS Code')[0].key, records('App Server')[0].key);
});

test('overview duration starts at one second and scales to minutes and hours', () => {
  assert.deepEqual([0, 883, 17_550, 59_999, 60_000, 3_660_000].map(overview.ovFmt),
    ['1s', '1s', '17s', '59s', '1m', '1h 1m']);
});

test('session cards show elapsed time and never substitute a network latency', () => {
  const now = Date.now(), start = now - 10_000;
  assert.match(overview.ovTime({ state: 'run', start, latencyMs: 883 }), /^\d+s$/);
  assert.equal(overview.ovTime({ state: 'run', latencyMs: 883 }), '');
  assert.match(overview.ovTime({ state: 'wait', start: now - 120_000, waitSince: start }), /^\d+s$/);
  assert.equal(overview.ovTime({ state: 'done', ended: now - 883 }), '刚刚');
});

test('conversation details show a one-second minimum for short turns', () => {
  const el = {}, panel = {}, start = Date.now();
  vm.runInNewContext(chat.slice(chat.indexOf('function paintGenerationTime('), chat.indexOf('function updateGenerationTime('))
    + '\npaintGenerationTime()', {
    $: () => el, generationClocks: new Map([['turn', { start, end: start + 30 }]]), activeGeneration: 'turn',
    mode: 'chat', lastChat: {}, generationKey: () => 'turn', I18N: { tr: value => value },
  });
  assert.equal(el.textContent, '耗时 00:01');

  const buildPerfPanel = vm.runInNewContext(perfFormatters + '\nbuildPerfPanel', { esc: String, agentFlag });
  buildPerfPanel(panel, { label: '速度', speed: '1 tok/s', durationMs: 30, interval: true, intervalMs: 25 });
  assert.match(panel.innerHTML, /耗时<\/span><span class="perf-val">1s</);
  assert.match(panel.innerHTML, /统计区间<\/span><span class="perf-val">1s</);
});

test('execution receipts share the seconds formatter, including the minute boundary', () => {
  const { receipt, fmtDuration } = vm.runInNewContext(perfFormatters
    + raCore.slice(raCore.indexOf('  function receipt(row, result)'), raCore.indexOf('  function operation(id)'))
    + '\n({ receipt, fmtDuration })', {
    summary: () => '', stateBadge: String, labels: { SUCCEEDED: '完成' },
    detailField: (label, value) => `${label} ${value}\n`, ref: () => '', nodeName: String, displayTime: String, receiptOutput: () => '',
  });
  assert.deepEqual([0, 883, 1_700, 59_800, null].map(fmtDuration), ['1s', '1s', '2s', '1m0s', '—']);
  const run = { state: 'SUCCEEDED', origin: {}, startedAt: 1000 };
  assert.match(receipt({ ...run, finishedAt: 1883 }), /执行耗时 1s\n/);
  assert.match(receipt({ ...run, finishedAt: 2800 }), /执行耗时 2s\n/);
  assert.doesNotMatch(receipt(run), /执行耗时/);
});

test('a session opening notice has one owner in both collapsed and expanded cards', () => {
  const row = { key: 'opening-session', comp: 'test-pc', app: 'codex', win: 'codex', windowId: 'backend',
    threadId: 'opening-session', state: 'idle', title: 'Fixture', dormant: true, workspace: '/synthetic/project' };
  const message = '正在等待会话内容…';
  const original = overview.ovS.open;
  overview.setOpening({ target: overview.ovTarget(row), phase: 'opening', message });
  try {
    overview.ovS.open = null;
    const collapsed = overview.ovSessTile(row);
    assert.equal(nodesOf(collapsed).filter(node => node.props.class === 'ov-opening').length, 1);
    assert.match(renderText(collapsed), /正在等待会话内容…/);

    overview.ovS.open = row.key;
    const expanded = nodesOf(overview.ovSessTile(row));
    assert.equal(expanded.some(node => node.props.class === 'ov-opening'), false);
    const content = expanded.find(node => typeof node.props.content === 'string' && node.props.content.includes('ov-tool-status')).props.content;
    assert.equal(content.split(message).length - 1, 1);
  } finally {
    overview.ovS.open = original;
    overview.setOpening(null);
  }
});

test('expanded card keeps its preview and omits context text from the card body', () => {
  const row = { key: 'preview-session', app: 'codex', state: 'idle' };
  const preview = { available: true, last: '回复', text: '最近一轮回复', context: { pct: 56.08252631578947, used: 5608, limit: 10000 } };
  overview.ovPreviews.set(row.key, { value: preview });
  try {
    const body = overview.ovCard(row);
    assert.match(body, /最近一轮回复/);
    assert.doesNotMatch(body, /上下文|56\.082526/);
  } finally {
    overview.ovPreviews.delete(row.key);
  }
});

test('an unbound overview card renders quota rings only from the target computer, app and window', () => {
  const row = { key: 'cached-usage', comp: 'second', app: 'codex', windowId: 'backend', threadId: 'known-thread', state: 'idle' };
  const value = { state: 'available', expiresAt: Date.now() + 60_000, buckets: [{ label: '每周', pct: 44.5, basis: 'remaining' }, { label: '5h', pct: 72.4 }] };
  const display = markup => Array.from(markup.matchAll(/<(text|b)\b[^>]*>([^<]*)<\/\1>/g), match => match[2]);
  const open = overview.ovS.open;
  overview.ovS.open = row.key;
  overview.ovPreviews.set(row.key, { value: { context: { pct: 56.08252631578947 } } });
  try {
    const holder = nodesOf(overview.ovSessTile(row)).find(node => node.props.class === 'ov-usage');
    const scope = holder.props['data-ov-quota-key'];
    assert.equal(scope, 'second|codex|backend|known-thread');
    const paint = () => overview.ovUsageHtml(row.key, scope);
    overview.quotaCache.set(overview.quotaKey(), value);
    overview.quotaCache.set(overview.quotaKey('second', 'devin|backend|other-app'), value);
    overview.quotaCache.set(overview.quotaKey('second', 'codex|editor|other-window'), value);
    overview.quotaCache.set(overview.quotaKey('first', 'codex|backend|other-computer'), value);
    assert.deepEqual(display(paint()), ['56']);

    overview.quotaCache.set(overview.quotaKey('second', 'codex|backend|known-thread'), value);
    const cached = paint();
    assert.deepEqual(display(cached), ['56', '28', '45']);
    assert.match(cached, /5h · 剩余 27.6%/);
    assert.match(cached, /每周 · 剩余 44.5%/);

    overview.quotaCache.set(scope, { ...value, buckets: [{ label: '5h', pct: 0, basis: 'remaining' }] });
    assert.deepEqual(display(paint()), ['56', '0']);
    assert.match(paint(), /class="ov-meter-quota hot"/);
    overview.ovPreviews.set(row.key, { value: { context: { pct: 25, basis: 'remaining' } } });
    overview.quotaCache.set(scope, { ...value, buckets: [{ label: '5h', pct: 25, basis: 'remaining' }] });
    assert.match(paint(), /class="ov-meter-context warm"/);
    assert.match(paint(), /class="ov-meter-quota warm"/);
    overview.ovPreviews.set(row.key, { value: { context: { pct: 90, basis: 'used' } } });
    assert.match(paint(), /class="ov-meter-context hot"/);
    overview.ovPreviews.set(row.key, { value: { context: { pct: 56.08252631578947 } } });
    overview.quotaCache.delete(scope);
    assert.deepEqual(display(paint()), ['56']);
  } finally {
    overview.ovS.open = open;
    overview.ovPreviews.delete(row.key);
    overview.quotaCache.clear();
  }
});

test('usage labels retain precise percentages and keep the fallback value for missing data', () => {
  assert.equal(overview.meterValue({ pct: 56.08252631578947 }), '已用 56.0825%');
  assert.equal(overview.meterValue({ pct: '90.7', basis: 'remaining' }), '剩余 90.7%');
  assert.equal(overview.meterValue({ pct: 0 }), '已用 0%');
  assert.equal(overview.meterValue({ pct: null, value: '不可用' }), '不可用');
  assert.equal(overview.meterValue({ pct: NaN }), '未获取');
});

test('attention leads the board and unknown follows recent, idle and infrequent work', () => {
  const rows = [
    { state: 'unknown', key: 'unknown', used: 1000 },
    { state: 'idle', key: 'idle', used: 200 },
    { state: 'idle', common: false, key: 'infrequent', used: 900 },
    { state: 'inactive', key: 'inactive', used: 800 },
    { state: 'recent', key: 'recent', used: 700 },
    { state: 'done', key: 'done', used: 300 },
    { state: 'wait', key: 'recent-wait', start: 20 },
    { state: 'err', key: 'err', used: 400 },
    { state: 'run', key: 'run', used: 10 },
    { state: 'wait', key: 'earlier-wait', start: 5 },
  ];
  const sorted = rows.slice().sort(overview.ovCompare);
  assert.deepEqual(sorted.map(row => row.key), ['earlier-wait', 'recent-wait', 'err', 'run', 'done', 'recent', 'idle', 'infrequent', 'inactive', 'unknown']);
  assert.deepEqual(Array.from(overview.ovScopedRecs(sorted, 'wait'), row => row.key), ['earlier-wait', 'recent-wait', 'err']);
});

test('unknown stays off the situation home and folds after history on the all-session board and drilldowns', () => {
  const first = { id: 'first', name: 'First', foreign: true }, second = { id: 'second', name: 'Second', foreign: true };
  const session = (title, options = {}) => ({ title, threadId: title, projectId: 'qa', project: 'QA', app: 'codex', statusKnown: true, favorite: true, ...options });
  const fixture = (sessions, windows = []) => ({ fetched: true, dataStatus: 'online', first: new Map(), offset: 0,
    data: { ready: true, sessions, windows } });
  const state = { ...overview.ovS };
  overview.setComputers([first, second]);
  overview.ovSt.set(first.id, fixture([session('Unreadable', { statusKnown: false }), session('Old', { favorite: false })],
    [{ projectId: 'unknown-project', project: 'Unknown project', app: 'codex' }]));
  overview.ovSt.get(first.id).data.sessions.push(session('Other unreadable', { projectId: 'unknown-project', statusKnown: false }));
  overview.ovSt.set(second.id, fixture([session('Idle elsewhere')]));
  const group = node => nodesOf(node).find(child => child.props['data-ov'] === 'group' && child.props['data-id'].endsWith('|unknown'));
  const board = () => overview.ovPlan().board;
  try {
    const home = renderText(board());
    assert.match(home, /全部会话 \(4\) \/ 空闲历史 \(2\)/);
    assert.doesNotMatch(home, /状态待确认|Unreadable/);
    assert.equal(group(board()), undefined);

    overview.ovS.allSessions = true;
    const listing = board();
    assert.match(renderText(listing), /不常用 · 1.*空闲与历史会话 · 1.*状态待确认 · 2/);
    assert.equal(group(listing).props['aria-expanded'], false);
    assert.doesNotMatch(renderText(listing), /Unreadable/);
    overview.ovExpanded.add('|unknown');
    assert.equal(group(board()).props['aria-expanded'], true);
    assert.match(renderText(board().at(-1)), /Unreadable/);
    overview.ovExpanded.clear();

    Object.assign(overview.ovS, { level: 'projects', comp: first.id, proj: null });
    const projectTiles = nodesOf(board()).filter(child => child.props['data-ov'] === 'proj');
    assert.deepEqual(projectTiles.map(tile => tile.props['data-id']), ['first|qa', 'first|unknown-project']);
    Object.assign(overview.ovS, { proj: 'first|qa' });
    assert.match(renderText(board()), /不常用 · 1.*状态待确认 · 1/);
    assert.equal(group(board()).props['aria-expanded'], false);

    Object.assign(overview.ovS, { level: 'favorites', proj: null, comp: null });
    assert.match(renderText(board()), /Idle elsewhere.*状态待确认 · 2/);
    assert.equal(group(board()).props['aria-expanded'], false);
  } finally {
    Object.assign(overview.ovS, state);
    overview.setComputers([]);
    overview.ovSt.clear();
    overview.ovExpanded.clear();
  }
});

test('session drawer groups explicit unknown state after idle and keeps running rows visible', () => {
  const pc = { id: 'test-pc' };
  let markup;
  const agents = fs.readFileSync(new URL('../../app/js/sheet-agents.js', import.meta.url), 'utf8');
  const excerpt = (start, end) => agents.slice(agents.indexOf(start), agents.indexOf(end, agents.indexOf(start)));
  const render = vm.runInNewContext([
    excerpt('function agentButton(', 'let pendingProjectReveal'),
    excerpt('function foldSection(', 'function showAgentActions('),
    excerpt('const agentStatusKey =', "$('sheet').addEventListener('click', async e => {"),
    '\nshowAgents',
  ].join('\n'), {
    ovList: [pc], ovSt: new Map([[pc.id, { data: {} }]]),
    ovRecsOf: () => [{ app: 'codex', threadId: 'observed', state: 'unknown' }, { app: 'devin', threadId: 'idle', state: 'unknown' }],
    ovCompare: overview.ovCompare, currentApp: 'codex', currentAppName: 'Codex', currentComputer: () => pc,
    esc: String, cleanWindowTitle: value => value || '', agentThreadKey: a => a.id || '', agentUsageInfo: row => row,
    agentFilterLabels: { all: '全部', common: '常用' }, currentAgentFilters: () => ({ session: 'all' }),
    batchActive: () => false, sheetKind: '', projectRevealRevision: 0,
    I18N: { tr: value => value }, appMessage: value => value, openSheet: (_kind, html) => { markup = html; },
  });
  render([
    { id: 'observed', title: 'Observed unknown', lastUsed: 100, window: 'Different project' },
    { id: 'idle', title: 'Known idle', lastUsed: 1, running: false },
    { id: 'direct', title: 'Explicit unknown', statusKnown: false, lastUsed: 200 },
    { id: 'active', title: 'Known active', lastUsed: 0, running: true, statusKnown: false },
  ]);
  assert.match(markup, /Known active.*Known idle.*aria-expanded="false"[^>]*><span class="lbl">状态待确认/);
  assert.match(markup, /class="foldBody" hidden.*Explicit unknown.*Observed unknown.*Different project/);
});

test('expanded session last tool uses the same command label as the transcript', () => {
  const key = 'last-tool';
  try {
    for (const label of ["/usr/bin/bash -lc 'git status --short'", '/bin/bash -lc "git status --short"', 'git status --short']) {
      overview.ovPreviews.set(key, { value: { tools: [{ label }] } });
      assert.match(overview.ovChangesRow({ key }), /上次工具 · git status --short<\/span>/);
    }
  } finally {
    overview.ovPreviews.delete(key);
  }
});

test('a live status read failure is still unknown and does not advertise stale activity', () => {
  const [row] = overview.ovRecsOf({ id: 'computer', foreign: true }, {
    fetched: true, dataStatus: 'online', first: new Map(),
    data: { sessions: [{ threadId: 'read-failed', statusKnown: false, busy: true, waiting: 'approval' }] },
  });
  assert.equal(row.state, 'unknown');
  assert.equal(row.busy, false);
  assert.equal(row.wait, '');
});

test('situation cards surface fresh native questions and only offer verified Devin shortcuts', () => {
  const apps = ['codex', 'cursor', 'devin', 'opencode', 'agy'];
  const pc = { id: 'question-host', name: 'Fixture', foreign: true };
  const state = { ...overview.ovS };
  overview.setComputers([pc]);
  overview.ovSt.set(pc.id, { fetched: true, dataStatus: 'online', first: new Map(), offset: 0, data: { windows: [],
    sessions: apps.map(app => ({ app, threadId: app, projectId: 'QA', win: app, windowId: 'fixture', statusKnown: true,
      waiting: app === 'agy' ? 'approval' : 'q:', waitingText: `Native text ${app}`, devin: app === 'devin',
      actions: app === 'devin' ? [{ id: 'opt:0', label: 'One' }, { id: 'permission:other', label: 'Unverified' }] : [],
    })) } });
  try {
    let board = overview.ovPlan().board;
    assert.equal(nodesOf(board).filter(node => node.props.class?.includes('ov-attention-card')).length, apps.length);
    const markup = nodesOf(board).map(node => node.props.content || '').join(' ');
    for (const app of apps) assert.ok(markup.includes(`Native text ${app}`));
    assert.equal(nodesOf(board).filter(node => node.props['data-ov'] === 'full').length, apps.length);
    const key = `${pc.id}|QA|devin`;
    overview.ovS.open = key;
    const expanded = nodesOf(overview.ovPlan().board).map(node => node.props.content || '').join(' ');
    assert.match(expanded, /Native text devin/);
    assert.match(expanded, /data-ov="opt"[^>]*data-v="opt:0"/);
    assert.doesNotMatch(expanded, /Unverified/);
  } finally {
    Object.assign(overview.ovS, state);
    overview.setComputers([]);
    overview.ovSt.clear();
  }
});

test('Claude questions and approvals retain details and open the same conversation from both situation cards', () => {
  const pc = { id: 'claude-host', name: 'Fixture', foreign: true }, state = { ...overview.ovS };
  overview.setComputers([pc]);
  const rows = [
    { threadId: 'question', waiting: 'q:', waitingText: 'Choose files?\nRun a check?' },
    { threadId: 'approval', waiting: 'approval', waitingText: 'Bash\nprintf FIXTURE' },
  ];
  overview.ovSt.set(pc.id, { fetched: true, dataStatus: 'online', first: new Map(), offset: 0, data: { windows: [],
    sessions: rows.map(row => ({ ...row, app: 'claude', win: 'claude', projectId: 'QA', windowId: 'fixture', statusKnown: true })) } });
  try {
    const collapsed = nodesOf(overview.ovPlan().board);
    assert.equal(collapsed.filter(node => node.props.class?.includes('ov-attention-card')).length, 2);
    assert.equal(collapsed.filter(node => node.props['data-ov'] === 'full').length, 2);
    for (const { threadId, waitingText } of rows) {
      assert.ok(collapsed.some(node => node.props.content?.includes(waitingText)));
      overview.ovS.open = `${pc.id}|QA|${threadId}`;
      const expanded = nodesOf(overview.ovPlan().board).find(node => node.props.content?.includes('class="ov-card-actions"')).props.content;
      assert.ok(expanded.includes(waitingText));
      assert.match(expanded, new RegExp(`data-ov="full"[^>]*data-id="claude-host\\|QA\\|${threadId}"`));
    }
  } finally {
    Object.assign(overview.ovS, state);
    overview.setComputers([]);
    overview.ovSt.clear();
  }
});


test('cold entry reopens the selected computer mode and honors overview and notice entry', () => {
  const current = { id: 'paired', win: 'cursor', windowId: 'window-a', threadId: 'thread-a' };
  const storage = new Map(), opened = [], ready = [];
  const context = vm.createContext({
    $: () => element, document: { ...element, addEventListener(type, run) { if (type === 'DOMContentLoaded') ready.push(run); } },
    agentNames, agentBrand, addEventListener() {}, I18N: { lang: 'zh' },
    store: { get: key => storage.get(key) }, currentComputer: () => current,
    openWin: raw => opened.push(JSON.parse(raw)), pendingNotice: '', mode: 'chat',
  });
  const restore = vm.runInContext(uiHelpers + '\n' + source.slice(0, startup) + '\novRestoreEntry', context);
  restore();
  assert.deepEqual(opened, []);
  storage.set('last-entry-view','conversation');
  restore();
  assert.deepEqual(opened, [{ computer: 'paired', win: 'cursor', windowId: 'window-a', threadId: 'thread-a' }]);
  context.mode = 'terminal';
  vm.runInContext('ovShowConversation = () => openWin(JSON.stringify({mode}))', context);
  restore();
  assert.equal(opened.length, 1);
  assert.equal(ready.length, 1);
  ready.pop()();
  assert.deepEqual(opened[1], { mode: 'terminal' });
  storage.set('start-view','overview');
  restore();
  assert.equal(ready.length, 0);
  assert.equal(opened.length, 2);
  storage.delete('start-view');
  storage.set('last-entry-view','overview');
  restore();
  assert.equal(opened.length, 2);
  context.pendingNotice = 'notification';
  restore();
  assert.equal(opened.length, 2);
  assert.equal(vm.runInContext('ovEnterRequested', context), true);
});

test('opening a completion keeps its green recent state until one hour, then moves it to idle', () => {
  const now = Date.now(), id = 'recent-host', key = id + '|project|thread';
  const row = { threadId: 'thread', title: 'QA', projectId: 'project', app: 'codex', statusKnown: true,
    run: { id: 'run', status: 'completed', startedAt: now - 10 * 60_000, completedAt: now - 5 * 60_000 } };
  const st = { fetched: true, dataStatus: 'online', first: new Map(), offset: 0, data: { sessions: [row] } };
  const read = () => overview.ovRecsOf({ id, foreign: true }, st)[0];
  overview.ovDone[key] = { runId: 'run', at: row.run.completedAt };
  assert.equal(read().state, 'done');
  overview.ovDone[key].seen = true;
  const recent = read();
  assert.equal(recent.state, 'recent');
  assert.equal(overview.ovBadge(recent), '最近完成');
  assert.match(overview.ovTime(recent), /分钟前/);
  const tile = overview.ovSessTile(recent);
  assert.match(tile.props.class, /ov-st-recent/);
  assert.doesNotMatch(tile.props.class, /ov-st-idle/);
  assert.doesNotMatch(JSON.stringify(tile.props.children), /打开对话|data-ov="full"/);
  row.run.completedAt = now - 60 * 60_000 - 1000;
  assert.equal(read().state, 'idle');
  delete overview.ovDone[key];
});

test('all sessions controls appear only in the same-board drill-down', () => {
  const situation = overview.ovPlan();
  assert.equal(situation.filters, false);
  assert.equal(situation.summary, false);
  assert.match(renderText(situation.board), /全部会话/);
  overview.ovS.allSessions = true;
  try {
    const listing = overview.ovPlan();
    assert.ok(listing.filters);
    assert.deepEqual(Array.from(listing.summary.props.items, item => item.value), ['total', 'wait', 'run', 'idle']);
    assert.match(renderText(listing.crumbs), /态势.*全部会话/);
  } finally {
    overview.ovS.allSessions = false;
  }
});

test('overview filters narrow the feed without changing history totals or native session targets', () => {
  const saved = { ...overview.ovS };
  const pc = { id: 'desk', name: 'Desk', foreign: true };
  const common = { app: 'codex', projectId: 'qa', title: 'Repeated title', windowId: 'editor', win: 'codex', statusKnown: true };
  overview.setComputers([pc]);
  overview.ovSt.set(pc.id, { fetched: true, dataStatus: 'online', first: new Map(), offset: 0, data: { windows: [], sessions: [
    { ...common, threadId: 'a', waiting: 'approval' }, { ...common, threadId: 'b', busy: true },
    { ...common, threadId: 'c' }, { ...common, threadId: 'd', statusKnown: false },
  ] } });
  try {
    for (const [status, sessions] of [['total', ['a', 'b']], ['wait', ['a']], ['run', ['b']]]) {
      overview.ovS.status = status;
      const { board, crumbs, filters, summary } = overview.ovPlan();
      assert.equal(filters, false);
      assert.match(renderText(crumbs), /态势/);
      assert.ok(nodesOf(crumbs).some(n => n.props['data-ov'] === 'workspace-search'));
      if (status === 'total') assert.equal(summary, false);
      else {
        assert.equal(summary.props.selected, status);
        assert.deepEqual(Array.from(summary.props.items, item => item.value), ['total', 'wait', 'run']);
      }
      assert.deepEqual(Array.from(nodesOf(board), n => n.props['data-ov-session']).filter(Boolean),
        sessions.map(id => 'desk|qa|' + id));
      assert.match(renderText(board), /全部会话 \(4\).*空闲历史 \(1\)/);
      const action = nodesOf(board).find(n => n.props['data-ov'] === 'full');
      if (status === 'run') assert.equal(action, undefined);
      else assert.deepEqual(JSON.parse(action.props['data-t']), { computer: 'desk', windowId: 'editor', win: 'codex', threadId: 'a' });
    }
  } finally {
    Object.assign(overview.ovS, saved);
    overview.setComputers([]);
    overview.ovSt.delete(pc.id);
  }
});
