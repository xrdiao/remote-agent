import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL('../../app/' + name, import.meta.url), 'utf8');

test('Fusion renders an Agent result and delivery as escaped, read-only content', () => {
  const source = read('js/fusion.js');
  const run = { title: 'workbench', project: { root: '/fixture' }, main: { app: 'codex' }, workflow: {
    works: [{ id: 'work-id', title: 'goal', goal: '<distinct-goal>', phase: 'delivered', delivery: { summary: '<verified>' } }],
    tasks: [{ work_id: 'work-id', app: 'codex', goal: 'worker task', status: 'accepted', result: '<actual>' }],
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
  assert.match(html, /&lt;distinct-goal&gt;/);
  assert.doesNotMatch(html, /\bnull\b/);
  assert.match(html, /&lt;actual&gt;/);
  assert.match(html, /&lt;verified&gt;/);
  assert.doesNotMatch(html, /<(?:button|input|form)\b/);
});

test('opening a failed session or using its read action clears only that turn from attention', async () => {
  const source = read('js/overview.js');
  const data = new Map(), effects = [], handlers = new Map();
  const element = { addEventListener: (type, handler) => handlers.set(type, handler), setAttribute() {}, querySelector: () => element };
  const noop = () => {};
  const run = { status: 'error', id: 'failure-1', completedAt: 1000 };
  const native = { threadId: 'thread', projectId: 'project', app: 'claude', statusKnown: true, run };
  const context = vm.createContext({
    $: () => element, window: { addEventListener: noop }, document: { addEventListener: noop }, navigator: {},
    store: { get: key => data.get(key) || null, set: (key, value) => data.set(key, value) },
    addEventListener: noop, agentNames: { claude: 'Claude' }, I18N: { lang: 'zh', tr: text => text }, agentSessionCommon: () => true,
    resumeComputerConnections: noop, suspendComputerConnections: noop,
    sheetKind: 'agent-actions', closeSheet: noop, currentApp: 'claude', projectEntry: null, native,
    paint: () => effects.push('render'), open: target => effects.push(target),
  });
  vm.runInContext(read('js/ui-helpers.js') + '\n' + source.slice(0, source.indexOf('\novLayout();')) + `
    const entry = { id: 'local', foreign: true };
    ovList = [entry];
    ovSt.set(entry.id, { fetched: true, dataStatus: 'online', first: new Map(), data: { sessions: [native] } });
    ovRender = paint; ovOpen = open;`, context);
  vm.runInContext(read('js/notify.js'), context);
  const row = () => vm.runInContext('ovRecs()[0]', context);
  const readClick = async () => {
    context.agentActionTarget = row();
    await handlers.get('click')({ target: { closest: () => ({ dataset: { agentAction: 'read' } }) } });
  };
  assert.equal(row().state, 'err');
  vm.runInContext("ovOpenSession(ovRecs()[0].key, 'opened')", context);
  assert.equal(row().state, 'idle');
  assert.deepEqual(effects.splice(0), ['render', 'opened']);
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
