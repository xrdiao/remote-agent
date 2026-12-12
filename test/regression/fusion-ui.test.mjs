import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL('../../app/' + name, import.meta.url), 'utf8');

test('Fusion renders an Agent result and delivery as escaped, read-only content', () => {
  const source = read('js/fusion.js');
  const run = { title: 'workbench', project: { root: '/fixture' }, main: { app: 'codex' }, workflow: {
    works: [{ id: 'work-id', title: 'goal', goal: '<distinct-goal>', phase: 'delivered', delivery: { summary: '<verified>' } }],
    tasks: [{ work_id: 'work-id', app: 'codex', goal: 'worker task', status: 'accepted', result: '<actual>', worker_collaboration: 'next_turn_inbox' }],
    native_agents: [{ app: 'codex', work_ids: ['work-id'], status: 'observed', agents: [{ path: '<native-child>', status: 'completed' }] }],
    attention: [],
  } };
  const context = vm.createContext({ run, I18N: { tr: String }, OV_AGENT: { codex: 'Codex' },
    esc: value => String(value).replaceAll('<', '&lt;').replaceAll('>', '&gt;') });
  const html = vm.runInContext(source.slice(source.indexOf('const fusionStatus'), source.indexOf('function sendFusionRead'))
    + source.slice(source.indexOf('function fusionObservationHtml'), source.indexOf('function releaseFusionView'))
    + '\nfusionObservationHtml(run);', context);
  assert.match(html, /已交付/);
  assert.match(html, /待验收|已验收/);
  assert.match(html, /worker task/);
  assert.match(html, /续接收件箱/);
  assert.match(html, /原生子 Agent/);
  assert.match(html, /&lt;native-child&gt;/);
  assert.equal((html.match(/已验收/g) || []).length, 1);
  assert.match(html, /&lt;distinct-goal&gt;/);
  assert.doesNotMatch(html, /\bnull\b/);
  assert.match(html, /&lt;actual&gt;/);
  assert.match(html, /&lt;verified&gt;/);
  assert.doesNotMatch(html, /<(?:button|input|form)\b/);
});

test('only the matching live session or explicit read action clears a failed turn from attention', async () => {
  const source = read('js/overview.js');
  const data = new Map(), effects = [], handlers = new Map();
  const element = { addEventListener: (type, handler) => handlers.set(type, handler), setAttribute() {}, querySelector: () => element };
  const noop = () => {};
  const run = { status: 'error', id: 'failure-1', completedAt: 1000 };
  const native = { win: 'claude', windowId: 'main', threadId: 'thread', projectId: 'project', app: 'claude', statusKnown: true, run };
  const context = vm.createContext({
    $: () => element, window: { addEventListener: noop }, document: { addEventListener: noop, visibilityState: 'visible', body: { classList: {
      contains: key => context.visible && key === 'conv', add: () => { context.visible = true; },
    } } }, navigator: {}, mode: 'chat', visible: false, history: { pushState: noop }, autosize: noop, ovVisible: noop,
    authed: true, windowReady: true, selectedConversation: { navigation: null },
    currentComputer: () => ({ id: 'local', windowId: 'main', threadId: 'thread' }),
    store: { get: key => data.get(key) || null, set: (key, value) => data.set(key, value) },
    addEventListener: noop, agentNames: { claude: 'Claude' }, I18N: { lang: 'zh', tr: text => text }, agentSessionCommon: () => true,
    resumeComputerConnections: noop, suspendComputerConnections: noop,
    sheetKind: 'agent-actions', closeSheet: noop, currentApp: 'claude', projectEntry: null, native,
    paint: () => effects.push('render'), noop,
  });
  vm.runInContext(read('js/ui-helpers.js') + '\n' + source.slice(0, source.indexOf('\novLayout();')) + `
    const entry = { id: 'local', foreign: true };
    ovList = [entry];
    ovSt.set(entry.id, { fetched: true, dataStatus: 'online', first: new Map(), data: { sessions: [native] } });
    ovRender = paint; ovSaveHistory = noop; ovReleaseComposer = noop;
    ovOpen = (target, diff, read) => { ovOpening = { target, diff, read, phase: 'opening' }; };`, context);
  vm.runInContext(read('js/notify.js'), context);
  const row = () => vm.runInContext('ovRecs()[0]', context);
  const readClick = async () => {
    context.agentActionTarget = row();
    await handlers.get('click')({ target: { closest: () => ({ dataset: { agentAction: 'read' } }) } });
  };
  assert.equal(row().state, 'err');
  const open = () => vm.runInContext('ovOpenSession(ovRecs()[0].key, ovTarget(ovRecs()[0]))', context);
  open();
  assert.equal(row().state, 'err');
  vm.runInContext("ovNavigationChanged({ target: ovOpening.target }, 'error', 'offline')", context);
  assert.equal(row().state, 'err');
  assert.equal(data.has('ov-stopped-seen'), false);
  assert.deepEqual(effects.splice(0), ['render']);
  open();
  native.run = { ...run, id: 'arrived-while-opening' };
  vm.runInContext('ovShowConversation()', context);
  assert.equal(row().state, 'err');
  assert.equal(data.has('ov-stopped-seen'), false);
  context.visible = false;
  native.run = run;
  open();
  vm.runInContext('ovShowConversation()', context);
  assert.equal(context.visible, true);
  assert.equal(row().state, 'idle');
  assert.equal(JSON.parse(data.get('ov-stopped-seen'))[row().key], 'failure-1');

  native.run = { ...run, id: 'failure-2' };
  assert.equal(row().state, 'err');
  await readClick();
  assert.equal(row().state, 'idle');
  assert.deepEqual(effects.splice(0), ['render']);

  native.run = { status: 'error', completedAt: 2000 };
  assert.equal(row().state, 'err');
  await readClick();
  assert.equal(row().state, 'idle');
  native.run = { ...native.run, completedAt: 3000 };
  assert.equal(row().state, 'err');

  native.run = { status: 'stopped', id: 'previously-dismissed' };
  vm.runInContext("ovStoppedSeen[ovRecs()[0].key] = 'previously-dismissed'", context);
  assert.equal(row().state, 'idle');
});

test('the session menu offers read for an identifiable failed run', () => {
  const source = read('js/sheet-agents.js');
  const header = source.slice(source.indexOf('function showAgentActions('), source.indexOf('  if (codexThread && !target?.off)'));
  let html;
  const context = vm.createContext({
    agentActionTarget: null, esc: String, I18N: { tr: text => text },
    ovCompName: () => 'fixture', ovAgName: () => 'Claude', ovFailureMarker: run => run?.id,
    openSheet: (_kind, value) => { html = value; },
  });
  const core = read('js/core.js');
  const catalog = read('js/agent-catalog.js') + '\n' + core.slice(core.indexOf('const agentNames'), core.indexOf('const store'));
  vm.runInContext(catalog + '\n' + header + "\n}\nshowAgentActions('thread', 'Fixture', [], { app: 'claude', state: 'err', run: { status: 'error', id: 'failed-turn' } });", context);
  assert.match(html, /data-agent-action="read"/);
});

test('the thinking title wraps while its disclosure stays fixed and notices are bounded', () => {
  const css = read('css/chat.css');
  const declaration = selector => css.split(selector + ' {')[1]?.split('}')[0] || '';
  assert.match(declaration('.thinking .thbtn'), /align-items: flex-start/);
  assert.match(declaration('.thinking .thbtn'), /white-space: normal/);
  assert.match(declaration('.thinking .thbtn'), /max-width: 100%/);
  assert.match(declaration('.thinking .tht'), /overflow-wrap: anywhere/);
  assert.match(declaration('.thinking .tht'), /min-width: 0/);
  assert.match(declaration('.thinking .tha'), /flex: none/);
  assert.match(declaration('.thinking .tha'), /white-space: nowrap/);
  assert.match(declaration('.msg.notice'), /width: fit-content; max-width: 100%/);
});

test('Fusion uses recent summaries on cold start and never resurrects removed or empty workspace runs', () => {
  const computer = { id: 'local', key: 'link' };
  const entry = { id: computer.id, c: computer };
  const run = { id: 'r', status: 'awaiting_user' };
  const context = vm.createContext({ ovList: [entry], updateFusionSession() {}, ovS: {}, sheetKind: '', entry, run, computer, Event, document: new EventTarget(),
    ovSt: new Map([[computer.id, { data: { fusion: [run] } }]]), I18N: { tr: String } });
  vm.runInContext(read('js/fusion.js'), context);
  const count = () => vm.runInContext('fusionAttentionCount()', context);
  const send = message => context.receiveFusion({ computer: computer.id, ...message }, { authed: true, computer });
  assert.equal(count(), 1);
  send({ t: 'fusionUpdate', run: { ...run, removedAt: 123 } });
  assert.equal(count(), 0);
  send({ t: 'fusionUpdate', run: { ...run, overview: { state: 'wait' } } });
  assert.equal(count(), 1);
  send({ t: 'fusionWorkspace', runs: [] });
  assert.equal(count(), 0);
});
