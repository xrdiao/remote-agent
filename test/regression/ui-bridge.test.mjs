import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = file => fs.readFileSync(new URL('../../app/js/' + file, import.meta.url), 'utf8');

function fixture() {
  const actions = [], sheet = {};
  const context = vm.createContext({
    document: new EventTarget(), EventTarget, Event, queueMicrotask,
    ovS: { view: 'list' }, ovSt: new Map(), lastChat: { thread: 'fixture' }, chatStale: false,
    RaCoreUI: { readSnapshot: () => ({ connected: true }) }, fusionWorkspaces: new Map(),
    ovRender: () => actions.push('render'), ovPatch: (...args) => actions.push(['patch', ...args]),
    ovT: value => `translated ${value}`, esc: value => `escaped ${value}`,
    store: new Map(), $: () => sheet,
    openSheet: (...args) => actions.push(['open', ...args]), closeSheet: () => actions.push('close'),
  });
  vm.runInContext(read('ui-bridge.js'), context);
  return { context, bridge: context.RaBridge, actions, sheet };
}

test('UI snapshots are frozen copies and keep the existing coalesced update order', async () => {
  const { context } = fixture();
  const source = read('ui-store.js');
  const { getSnapshot, subscribe } = vm.runInContext(source.slice(0, source.indexOf('export {')) + '\n({ getSnapshot, subscribe })', context);
  const before = getSnapshot();
  assert.ok(Object.isFrozen(before) && Object.isFrozen(before.overview.navigation));
  const seen = [], stop = subscribe(snapshot => seen.push(snapshot));
  context.ovS.view = 'graph';
  context.lastChat.thread = 'next';
  context.document.dispatchEvent(new Event('ra-ui:overview'));
  context.document.dispatchEvent(new Event('ra-ui:chat'));
  assert.equal(before.overview.navigation.view, 'list');
  assert.equal(before.chat.data.thread, 'fixture');
  assert.equal(seen.length, 0);
  await Promise.resolve();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].overview.navigation.view, 'graph');
  assert.equal(seen[0].chat.data.thread, 'next');
  assert.equal(seen[0].fusion, before.fusion);
  context.document.dispatchEvent(new Event('ra-ui:fusion'));
  await Promise.resolve();
  assert.equal(seen.length, 1);
  stop();
});

test('UI modules register their public capabilities and use the same sheet, storage and redraw hooks', () => {
  const { context, bridge, actions, sheet } = fixture();
  const views = {}, graph = {};
  bridge.registerOverviewViews(views);
  bridge.registerOverviewGraph(graph);
  assert.deepEqual(actions, ['render']);
  context.ovS.view = 'graph';
  bridge.registerOverviewGraph(graph);
  assert.equal(bridge.overviewViews, views);
  assert.equal(bridge.overviewGraph, graph);
  assert.ok(Object.isFrozen(bridge) && Object.isFrozen(bridge.overviewGraph));
  bridge.writeGraphPins('fixture-pins');
  assert.equal(bridge.readGraphPins(), 'fixture-pins');
  assert.equal(context.store.get('overview-graph-pins'), 'fixture-pins');
  assert.equal(bridge.openGraphDetails('fixture details'), sheet);
  bridge.patchOverviewCard(sheet, 'fixture card');
  bridge.closeGraphDetails();
  assert.deepEqual(actions, ['render', 'render', ['open', 'ov-graph-detail', 'fixture details'],
    ['patch', sheet, 'fixture card'], 'close']);
});

test('Fusion and overview changes share one live paint even with no snapshot readers', () => {
  const { context, actions } = fixture();
  const frames = [];
  context.requestAnimationFrame = fn => frames.push(fn);
  const source = read('ui-store.js');
  vm.runInContext(source.slice(0, source.indexOf('export {')), context);
  for (const name of ['ra-ui:fusion', 'ra-ui:fusion', 'ra-ui:overview-dirty'])
    context.document.dispatchEvent(new Event(name));
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.deepEqual(actions, ['render']);
  context.document.dispatchEvent(new Event('ra-ui:overview'));
  assert.equal(frames.length, 0);
});
