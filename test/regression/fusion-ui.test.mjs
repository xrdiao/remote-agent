import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL('../../app/' + name, import.meta.url), 'utf8');

test('Fusion renders effort labels and submits their native values', () => {
  const source = read('js/fusion.js');
  const form = { querySelector: () => ({ disabled: false }) };
  const run = { id: 'run', computer: 'local', project: { name: 'fixture' },
    main: { app: 'cursor', model: 'fixture', effort: 'high' },
    capabilities: [{ app: 'cursor', models: [{ model: 'fixture', efforts: [
      { id: 'high', label: 'High' }, { id: 'extra-high', label: 'Extra High' }, 'low',
    ] }] }] };
  let html, message;
  const context = vm.createContext({ run, fusionSheetRun: '', fusionConfigDrafts: new Map(), fusionStateKey: () => 'run',
    I18N: { tr: String }, esc: String, ovCompName: String, fusionAppSelect: () => '', $: () => form,
    openSheet: (_kind, contents) => { html = contents; }, sendFusion: (_computer, value) => { message = value; } });
  vm.runInContext(source.slice(source.indexOf('function fusionTierSelect('), source.indexOf('function paintFusionRun('))
    + '\nshowFusionConfig(run);', context);
  assert.match(html, /<option value="high" selected>High<\/option>/);
  assert.match(html, /<option value="low"\s*>low<\/option>/);
  const extra = /<option value="([^"]*)"\s*>Extra High<\/option>/.exec(html)[1];
  form.onchange({ target: { name: 'effort', value: extra } });
  form.onsubmit({ preventDefault() {} });
  assert.equal(message.main.effort, 'extra-high');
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
  vm.runInContext(source.slice(0, source.indexOf('\novLayout();')) + `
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
