import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const core = fs.readFileSync(new URL('../../app/js/core.js', import.meta.url), 'utf8');
const { agentNames, agentBrand } = vm.runInNewContext(core.slice(0, core.indexOf('const store =')) + '\n({ agentNames, agentBrand })');
const source = fs.readFileSync(new URL('../../app/js/overview.js', import.meta.url), 'utf8');
const startup = source.indexOf('\novLayout();');
assert.ok(startup > 0);
const element = { addEventListener() {}, setAttribute() {}, querySelector: () => element };
const overview = vm.runInNewContext(source.slice(0, startup) + '\n({ ovRecsOf, ovAggregate, ovContext, ovSessions })', {
  $: () => element,
  store: { get: () => null },
  document: element,
  addEventListener() {},
  agentNames: { cursor:'Cursor', devin:'Devin', codex:'Codex', fusion:'Fusion', opencode:'OpenCode', claude:'Claude Code', agy:'Antigravity' },
  I18N: { lang: 'zh' },
  agentBrand: (app, theme) => `logo-${app}-${theme}.svg`,
  agentSessionCommon: session => session.favorite,
  esc: String,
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
  assert.match(overview.ovSessions(recs, 'all'), /空闲 · 2/);
  assert.doesNotMatch(overview.ovSessions(recs, 'all'), /运行状态未加载/);
});

test('the PWA session subtitle displays the current native transport', () => {
  const projection = { projectId: 'isolated', project: 'QA', threadId: 'same-thread', app: 'codex', statusKnown: true };
  const records = transportLabel => overview.ovRecsOf({ id: 'computer', foreign: true }, {
    fetched: true, dataStatus: 'online', first: new Map(), data: { sessions: [{ ...projection, transportLabel }] },
  });
  assert.equal(overview.ovContext(records('VS Code')[0]), 'QA · Codex · VS Code');
  assert.equal(overview.ovContext(records('App Server')[0]), 'QA · Codex · App Server');
  assert.equal(overview.ovContext(records()[0]), 'QA · Codex');
  assert.equal(records('VS Code')[0].key, records('App Server')[0].key);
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


test('cold entry reopens the last conversation for the selected computer', () => {
  const current = { id: 'paired', win: 'cursor', windowId: 'window-a', threadId: 'thread-a' };
  const storage = new Map(), opened = [];
  const context = vm.createContext({
    $: () => element, document: element, agentNames, agentBrand, addEventListener() {}, I18N: { lang: 'zh' },
    store: { get: key => storage.get(key) }, currentComputer: () => current,
    openWin: raw => opened.push(JSON.parse(raw)), pendingNotice: '',
  });
  const restore = vm.runInContext(source.slice(0, startup) + '\novRestoreEntry', context);
  restore();
  assert.deepEqual(opened, []);
  storage.set('last-entry-view','conversation');
  restore();
  assert.deepEqual(opened, [{ computer: 'paired', win: 'cursor', windowId: 'window-a', threadId: 'thread-a' }]);
  storage.set('start-view','overview');
  restore();
  assert.equal(opened.length, 1);
  storage.delete('start-view');
  storage.set('last-entry-view','overview');
  restore();
  assert.equal(opened.length, 1);
  context.pendingNotice = 'notification';
  restore();
  assert.equal(opened.length, 1);
  assert.equal(vm.runInContext('ovEnterRequested', context), true);
});
