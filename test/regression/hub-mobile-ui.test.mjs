import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { buildOverviewGraph } from '../../app/js/overview-graph.js';

const read = name => fs.readFileSync(new URL('../../' + name, import.meta.url), 'utf8');

test('Hub directory shares each computer ID with direct connections and projects Hub only into graph', () => {
  const mobile = read('app/js/hub-mobile.js');
  const direct = { id: 'aaaaaaaaaaaaaaaa', key: 'direct', relay: 'https://direct.test' };
  const viaHub = { id: 'bbbbbbbbbbbbbbbb', hub: { id: 'hub1' }, key: 'proxy', name: 'B' };
  const context = vm.createContext({ store: { get: () => null }, direct, viaHub });
  vm.runInContext(mobile, context);
  const merged = vm.runInContext('mergeHubComputers([direct], [viaHub, { ...direct, key: "shadow" }, viaHub])', context);
  assert.deepEqual(Array.from(merged, row => row.key), ['direct', 'proxy']);
  assert(merged.every(row => /^[a-f0-9]{16}$/.test(row.id)));
  const model = buildOverviewGraph([{ ...direct, name: 'A', online: true, direct: true }], [], '', {
    id: 'hub1', name: 'Hub', url: 'https://hub.test', computers: [{ id: direct.id, name: 'A' }, viaHub],
    peerGrants: [{ source: direct.id, target: viaHub.id, scope: 'ra:read' }],
  });
  assert.equal(model.active, 0);
  assert.equal(model.nodes.filter(row => row.kind === 'hub').length, 1);
  assert.equal(model.nodes.filter(row => row.kind === 'computer').length, 2);
  const node = model.nodes.find(row => row.kind === 'hub');
  assert.equal(model.links.filter(edge => edge.source === node.id).length, 2);
  const grant = model.links.find(edge => edge.grant);
  assert.equal(grant.grant, 'ra:read');
  assert.equal(model.nodes.find(n => n.id === grant.source).comp, direct.id);
  assert.equal(model.nodes.find(n => n.id === grant.target).comp, viaHub.id);
  assert.equal(buildOverviewGraph([], []).nodes.length, 0);
});
