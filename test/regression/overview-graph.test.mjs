import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { OverviewGraph, buildOverviewGraph, clippedGraphEdge, parseGraphPins } from '../../app/js/overview-graph.js';
import { forceCollide, forceSimulation, forceX, forceY } from '../../app/vendor/d3-overview.mjs?v=592';

const computer = (id, peers = [], online = true) => Object.freeze({ id, name: id, peers, online });
const session = (id, state, extra = {}) => Object.freeze({ key: id, comp: 'left', app: 'codex', state, title: id, ...extra });
const pathNumbers = path => path.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi).map(Number);

test('graph detail text limits the viewport to five lines plus padding and scrolls independently', () => {
  const css = fs.readFileSync(new URL('../../app/css/graph.css', import.meta.url), 'utf8');
  const rule = css.match(/\.ov-graph-detail-text\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(rule, /line-height:\s*1\.5;/);
  assert.match(rule, /max-height:\s*calc\(5 \* 1\.5em \+ 20px\);/);
  assert.match(rule, /overflow-y:\s*auto;/);
  assert.match(rule, /overscroll-behavior:\s*contain;/);
});

test('graph contains only current active sessions and their entry, host and Agent', () => {
  const rows = Object.freeze([
    session('waiting', 'wait'), session('running', 'run'), session('failed', 'err'), session('unread', 'done'),
    session('idle', 'idle'), session('unknown', 'unknown'), session('cached', 'run', { cachedStatusAt: 1 }),
    session('dormant', 'run', { dormant: true }), session('offline', 'run', { comp: 'right' }),
    session('fusion', 'wait', { fusion: true }), session('running', 'run'),
  ]);
  const model = buildOverviewGraph([computer('left'), computer('right', [], false)], rows);
  assert.equal(model.active, 4);
  assert.deepEqual(model.nodes.map(n => n.kind), ['entry', 'computer', 'agent', 'session', 'session', 'session', 'session']);
  assert.deepEqual(model.nodes[0].targets.map(n => n.key), ['waiting', 'running', 'failed', 'unread']);
  assert.equal(model.links.length, 6);
  assert.equal(rows[0].x, undefined);
});

test('recently completed sessions have green-state nodes even when no turns are running', () => {
  const model = buildOverviewGraph([computer('left')], [session('recent', 'recent'),
    session('recent-flag', 'idle', { recentDone: true }), session('old', 'idle'),
    session('unknown', 'unknown', { recentDone: true })]);
  assert.equal(model.active, 2);
  assert.deepEqual(model.nodes.filter(node => node.kind === 'session').map(node => [node.title, node.state]),
    [['recent', 'recent'], ['recent-flag', 'recent']]);
  assert.equal(model.links.filter(link => link.state === 'recent').length, 2);
});

test('only online peers declaring each other get one dashed connection', () => {
  const computers = [computer('left', ['right', 'right', 'unilateral', 'offline']),
    computer('right', ['left']), computer('unilateral'), computer('offline', ['left'], false)];
  const graph = buildOverviewGraph(computers, [session('active', 'run')]);
  assert.deepEqual(graph.links.filter(link => link.peer).map(link => link.id), ['["peer","left","right"]']);
  const scoped = buildOverviewGraph(computers, [session('in left', 'run'), session('in right', 'run', { comp: 'right' })], 'right');
  assert.equal(scoped.active, 1);
  assert.deepEqual(scoped.nodes.filter(n => n.kind === 'computer').map(n => n.comp), ['right']);
  assert.equal(scoped.links.some(link => link.peer), false);
});

test('persisted position data ignores invalid coordinates or malformed JSON', () => {
  const pins = parseGraphPins(JSON.stringify([
    ['exact', { fx: 12.25, fy: 400 }], ['outside', { fx: -1, fy: 10 }], ['missing', { fx: 50 }],
    ['overflow', { fx: 1e7, fy: 10 }],
  ]));
  assert.deepEqual([...pins], [['exact', { fx: 12.25, fy: 400 }]]);
  assert.equal(parseGraphPins('not JSON').size, 0);
  assert.equal(parseGraphPins('{"invalid":true}').size, 0);
});

test('graph uses the owning computer’s advertised entry and latency metadata', () => {
  const model = buildOverviewGraph([
    { ...computer('left'), latencyMs: 128, entries: [{ id: 'mcp', name: 'MCP' }, { id: 'MCP' }, { id: 'api', name: 'Automation API' }] },
    { ...computer('right'), latencyMs: null },
  ], [session('left session', 'run'), session('right session', 'run', { comp: 'right' })]);
  const mcp = model.nodes.find(node => node.title === 'MCP');
  assert.deepEqual(mcp.targets.map(row => row.key), ['left session']);
  assert.equal(model.links.filter(link => link.source === mcp.id).length, 1);
  assert.deepEqual(model.nodes.filter(node => node.kind === 'entry').map(node => node.title), ['Automation API', 'MCP', 'PWA']);
  assert.deepEqual(model.nodes.filter(node => node.kind === 'computer').map(node => node.latency), [128, null]);
});

test('zero active sessions do not leave a root or a peer edge on the canvas', () => {
  const model = buildOverviewGraph([computer('left', ['right']), computer('right', ['left'])], [session('idle', 'idle')]);
  assert.equal(model.active, 0);
  assert.deepEqual(model.nodes, []);
  assert.deepEqual(model.links, []);
});

test('fingerprints separate visible state changes from layout and ignore repeated polls and unordered input', () => {
  const hosts = [computer('left'), computer('right')];
  const rows = [session('one', 'run'), session('two', 'done')];
  const before = buildOverviewGraph(hosts, rows);
  const poll = buildOverviewGraph(hosts.toReversed(), rows.toReversed().map(row => ({ ...row, last: 'updated detail' })));
  assert.equal(before.fingerprint, poll.fingerprint);
  const state = buildOverviewGraph(hosts, [session('one', 'wait'), rows[1]]);
  assert.equal(before.layout, state.layout);
  assert.notEqual(before.fingerprint, state.fingerprint);
  const peer = buildOverviewGraph([computer('left', ['right']), computer('right', ['left'])], rows);
  assert.notEqual(before.layout, peer.layout);
  assert.notEqual(before.layout, buildOverviewGraph(hosts, [rows[0]]).layout);
});

test('curved and peer paths leave a uniform visible gap at both circle rims', () => {
  for (const [a, b, peer] of [
    [{ x: 70, y: 70, kind: 'entry' }, { x: 230, y: 185, kind: 'computer' }, false],
    [{ x: 230, y: 185, kind: 'computer', labelWidth: 120 }, { x: 90, y: 300, kind: 'agent' }, false],
    [{ x: 230, y: 185, kind: 'computer' }, { x: 320, y: 215, kind: 'computer' }, true],
  ]) {
    for (const scale of [.5, 1, 2]) {
      const numbers = pathNumbers(clippedGraphEdge(a, b, peer, scale));
      const [sx, sy] = numbers, [ex, ey] = numbers.slice(-2);
      const radius = { entry: 20, computer: 27, agent: 21 };
      assert.ok(Math.abs((Math.hypot(sx - a.x, sy - a.y) - radius[a.kind]) * scale - 3) < 1e-7);
      assert.ok(Math.abs((Math.hypot(ex - b.x, ey - b.y) - radius[b.kind]) * scale - 3) < 1e-7);
    }
  }
  const node = { x: 0, y: 0, kind: 'entry' };
  assert.equal(clippedGraphEdge(node, node, false), null);
});

test('hierarchy links remain continuous near the old curve cutoff and through reverse drag', () => {
  const parent = { x: 80, y: 120, kind: 'agent' }, child = { x: 150, kind: 'session' };
  for (const threshold of [0, 47]) {
    const before = clippedGraphEdge(parent, { ...child, y: parent.y + threshold - .01 }, false);
    const after = clippedGraphEdge(parent, { ...child, y: parent.y + threshold + .01 }, false);
    assert.match(before, /C/);
    assert.match(after, /C/);
    const points = pathNumbers(before), next = pathNumbers(after);
    assert.ok(points.every((value, index) => Math.abs(value - next[index]) < .05));
  }
  const reverse = clippedGraphEdge(parent, { ...child, y: 60 }, false);
  assert.match(reverse, /C/);
  const [sx, sy, , , , , ex, ey] = pathNumbers(reverse);
  assert.ok(Math.abs(Math.hypot(sx - 80, sy - 120) - 24) < 1e-7);
  assert.ok(Math.abs(Math.hypot(ex - 150, ey - 60) - 23) < 1e-7);
});

function layoutFixture(nodes, pins = new Map()) {
  const graph = new OverviewGraph({ model: { active: nodes.length, layout: 'fixture', fingerprint: 'fixture' }, language: 'zh' });
  const w = 500, h = 460, attributes = new Map();
  let restarts = 0;
  graph.canvas = { getBoundingClientRect: () => ({ width: w, height: h }) };
  graph.pins = pins;
  graph.svg = { attr() {} };
  graph.circles = { classed() {} };
  graph.behavior = { extent() { return this; }, translateExtent() { return this; }, scaleExtent() { return this; } };
  graph.nodeSelection = {
    data: () => nodes,
    select: () => ({ text() { return this; },
      each: measure => nodes.forEach(node => measure.call({ getComputedTextLength: () => node.textWidth ?? 64 }, node)) }),
    attr: (name, fn) => attributes.set(name, nodes.map(node => typeof fn === 'function' ? fn(node) : fn)),
  };
  graph.simulation = forceSimulation().stop().alphaDecay(.13).velocityDecay(.49)
    .force('x', forceX(node => node.anchorX).strength(.34)).force('y', forceY(node => node.anchorY).strength(.8))
    .force('collision', forceCollide(node => node.collisionRadius).iterations(2));
  graph.simulation.restart = () => { restarts++; return graph.simulation; };
  graph.fitGraph = () => {};
  graph.savePins = () => {};
  graph.fingerprint = graph.props.model.fingerprint;
  graph.language = graph.props.language;
  graph.updateGraph();
  return { graph, attributes, restarts: () => restarts };
}

test('repeated real drags move neighboring nodes and release saved soft anchors each time', () => {
  const a = { id: 'a', kind: 'session', depth: 3 }, b = { id: 'b', kind: 'session', depth: 3 };
  const { graph, attributes, restarts } = layoutFixture([a, b]);
  graph.camera = { k: .5 };
  a.dragPoint = [a.x, a.y];
  graph.dragNode({ x: a.x + 8, y: a.y }, a);
  assert.equal(a.fx, null);
  assert.equal(restarts(), 0);

  for (const [node, neighbor] of [[a, b], [b, a], [a, b]]) {
    node.dragPoint = [node.x, node.y];
    const before = [neighbor.x, neighbor.y];
    graph.dragNode({ x: neighbor.x - 24, y: neighbor.y + 12 }, node);
    const drop = [node.fx, node.fy];
    assert.equal(graph.simulation.alphaTarget(), .28);
    assert.ok(node.moving && node.fx != null);
    assert.equal(neighbor.fx, null);
    graph.simulation.tick(12);
    assert.ok(Math.hypot(neighbor.x - before[0], neighbor.y - before[1]) > 1);

    graph.finishDrag(node);
    assert.deepEqual([node.anchorX, node.anchorY], drop);
    assert.deepEqual(graph.pins.get(node.id), { fx: drop[0], fy: drop[1] });
    assert.deepEqual([node.fx, node.fy], [null, null]);
    assert.equal(graph.simulation.alphaTarget(), 0);
    assert.equal(graph.simulation.alpha(), .25);
  }
  assert.equal(restarts(), 6);
  assert.deepEqual(attributes.get('data-pinned'), ['true', 'true']);
});

test('layout restores stored coordinates without fixing nodes and reset restores the default bands', () => {
  const a = { id: 'a', kind: 'session', depth: 3, textWidth: 150 }, b = { id: 'b', kind: 'session', depth: 3 };
  const pins = parseGraphPins(JSON.stringify([['a', { fx: 380, fy: 300 }]]));
  const { graph, attributes, restarts } = layoutFixture([a, b], pins);
  assert.deepEqual([a.x, a.y, a.anchorX, a.anchorY, a.fx, a.fy], [380, 300, 380, 300, null, null]);
  assert.equal(a.collisionRadius, 60);
  assert.ok(a.layoutWidth > 2 * a.collisionRadius);
  assert.equal(restarts(), 1);

  graph.resetGraph();
  assert.equal(graph.pins.size, 0);
  assert.deepEqual(attributes.get('data-pinned'), [null, null]);
  assert.equal(a.y, b.y);
  assert.notEqual(a.anchorY, 300);
  assert.ok(b.x - a.x >= (a.textWidth + 64) / 2);
  assert.deepEqual([a.fx, a.fy, b.fx, b.fy], [null, null, null, null]);
});

test('vertical and diagonal hierarchy edges use one curve with vertical tangents on both ends', () => {
  const parent = { x: 120, y: 80, kind: 'agent' };
  for (const x of [120, 230, 25]) {
    const path = clippedGraphEdge(parent, { x, y: 180, kind: 'session' }, false);
    assert.equal(path, `M120,104C120,130.5 ${x},130.5 ${x},157`);
  }
});

test('Hub mailbox agents are linked to devices and exact native sessions, with directed message details', () => {
  const active = session('open thread', 'run', { threadId: 'native', windowId: 'owned', workspace: '/actual' });
  const otherWindow = session('same thread on another window', 'run', { threadId: 'native', windowId: 'other', workspace: '/actual' });
  const otherWorkspace = session('same thread on another project', 'run', { threadId: 'native', windowId: 'owned', workspace: '/other' });
  const hub = { id: 'hub', name: 'Hub', computers: [computer('left'), computer('right', [], false)],
    mailbox: {
      agents: [
        { agent_id: 'alice', computer_id: 'left', app: 'codex', name: 'Alice', native_thread_id: 'native', native_window_id: 'owned', native_workspace: '/actual' },
        { agent_id: 'bob', computer_id: 'right', app: 'claude', name: 'Bob' },
      ],
      messages: [
        { message_id: 'reply', from_agent_id: 'bob', to_agent_id: 'alice', state: 'stored', reply_to_message_id: 'first' },
        { message_id: 'first', from_agent_id: 'alice', to_agent_id: 'bob', state: 'read' },
        { message_id: 'earlier', from_agent_id: 'alice', to_agent_id: 'bob', state: 'delivered' },
      ],
    } };
  const model = buildOverviewGraph([], [active, otherWindow, otherWorkspace], '', hub);
  const alice = model.nodes.find(node => node.mailbox?.agent_id === 'alice');
  const bob = model.nodes.find(node => node.mailbox?.agent_id === 'bob');
  const offline = model.nodes.find(node => node.kind === 'computer' && node.comp === 'right');
  assert.equal(offline.online, false);
  assert.deepEqual(alice.targets, [active]);
  assert.equal(bob.targets.length, 0);
  assert(model.links.some(link => link.source === offline.id && link.target === bob.id));
  assert(model.links.some(link => link.source === alice.id && link.target === JSON.stringify(['session', active.key])));
  assert.deepEqual(model.links.filter(link => link.message).map(link => [link.source, link.target]),
    [[alice.id, bob.id], [bob.id, alice.id]]);
  assert.deepEqual(alice.messages.map(row => [row.from, row.to, row.state, row.reply_to_message_id]),
    [['Bob', 'Alice', 'stored', 'first'], ['Alice', 'Bob', 'read', undefined], ['Alice', 'Bob', 'delivered', undefined]]);
  const scoped = buildOverviewGraph([], [active, otherWindow, otherWorkspace], 'left', hub);
  assert.equal(scoped.links.filter(link => link.message).length, 0);
  assert.equal(scoped.nodes.find(node => node.id === alice.id).messages.length, 3);
});
