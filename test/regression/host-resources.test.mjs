import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHostResourceReader, listLocalSkills, readHardware } from '../../server/integrations/ra-mcp/host-resources.mjs';
import { createHubRouter } from '../../server/hub/router.mjs';
import { hubPacket } from '../../server/hub/protocol.mjs';
import { readPairedCluster } from '../../server/integrations/ra-mcp/cluster-overview.mjs';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
assert(path.basename(home).startsWith('.test-'));

test('hardware stays available without nvidia-smi and reports only an empty GPU list', async t => {
  const exec = t.mock.fn(async () => { throw Object.assign(Error('missing'), { code: 'ENOENT' }); });
  const hardware = await readHardware({ exec, root: () => home, statfs: async () => ({ bsize: 4096, blocks: 20, bavail: 5 }) });
  assert.deepEqual(hardware.gpu, []);
  assert(hardware.cpu.logical_cores > 0);
  assert(hardware.memory.total_bytes >= hardware.memory.available_bytes);
  assert.deepEqual(hardware.disk, { total_bytes: 81920, available_bytes: 20480 });
  assert.equal(exec.mock.calls[0].arguments[0], 'nvidia-smi');
  const withGpu = await readHardware({ exec: async () => ({ stdout: 'Fixture GPU, 4096, 1024, 25\nLow power GPU, 4096, [N/A], [N/A]' }),
    root: () => home, statfs: async () => { throw Error('unavailable'); } });
  assert.equal(withGpu.disk, null);
  assert.deepEqual(withGpu.gpu, [{ name: 'Fixture GPU', memory_total_mib: 4096, memory_used_mib: 1024, utilization_pct: 25 },
    { name: 'Low power GPU', memory_total_mib: 4096, memory_used_mib: null, utilization_pct: null }]);
});

test('resource reads share short-lived probes and expose bounded model and skill metadata', async t => {
  const root = await fs.mkdtemp(path.join(home, 'skills-'));
  const directory = path.join(root, 'fixture');
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: sample\ndescription: Short description\n---\n' + 'PRIVATE BODY '.repeat(1000));
  const skills = t.mock.fn(() => listLocalSkills({ skillDirectories: [root, directory, 'relative-not-configured'] }));
  const hardware = t.mock.fn(async () => ({ gpu: [] }));
  const applications = t.mock.fn(async id => ({ agents: [{ app: 'codex', ready: true, in_use: 1, active_tasks: 1 }],
    observed_at: 123, sessions: { active: id === 'owner' ? 1 : 0, waiting: 0 } }));
  const read = createHostResourceReader({ hardware, applications, skills, identity: () => ({ computer_id: 'machine' }),
    provider: app => app === 'codex' && { resourceModels: () => Array.from({ length: 20 }, (_, i) => ({ id: 'model-' + i, label: 'Fixture' })) } });
  const [first, again, brief] = await Promise.all([read({ id: 'owner' }, { detail: true }), read({ id: 'owner' }, { detail: true }), read({ id: 'owner' })]);
  assert.deepEqual(first, again);
  assert.deepEqual(first.skills, [{ name: 'sample', path: directory, description: 'Short description' }]);
  const catalog = first.models.find(row => row.app === 'codex');
  assert.equal(catalog.count, 20);
  assert.equal(catalog.items.length, 12);
  assert(!('models' in brief) && !('skills' in brief));
  assert.equal(hardware.mock.callCount(), 1);
  assert.equal(skills.mock.callCount(), 1);
  assert.equal(applications.mock.callCount(), 1);
  assert.equal((await read({ id: 'other' }, {})).sessions.active, 0);
  assert.equal(applications.mock.callCount(), 2);
});

test('Hub cluster uses existing scope, skips offline nodes and releases the slow peer at the deadline', async t => {
  const nodes = ['a'.repeat(16), 'b'.repeat(16), 'c'.repeat(16), 'd'.repeat(16)];
  const [fast, offline, slow, legacy] = nodes;
  let aborted = false;
  const getResources = t.mock.fn(async frame => {
    assert.equal(frame.arguments.action, 'get_host_resources');
    return { result: hubPacket({ computer_id: fast, name: 'fixture-fast', hardware: { gpu: [], memory: { total_bytes: 12 }, disk: {} },
      observed_at: 123, agents: [
        { app: 'codex', ready: true, dispatchable: false, available: 0, in_use: 2, transport_status: [{ transport: 'codex:app-server' }] },
        { app: 'cursor', ready: false, transport_status: [{ transport: 'cursor:cdp' }], reason: 'native_interface_not_observed' },
      ], sessions: { active: 1, waiting: 1 }, skills: ['should not be forwarded'] }) };
  });
  const peers = new Map([
    [fast, { request: getResources, capabilities: { ra_read: ['get_host_resources'] }, busy: () => false }],
    [slow, { async request(_frame, _actor, _purpose, signal) {
      signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      await delay(5000, null, { signal }).catch(error => { if (error.name !== 'AbortError') throw error; });
      return null;
    }, capabilities: { ra_read: ['get_host_resources'] }, busy: () => false }],
    [legacy, { capabilities: { ra_read: ['list_devices'] }, busy: () => false }],
  ]);
  const store = { computers: () => nodes.map(id => ({ id, label: id })), computer: id => nodes.includes(id) };
  const router = createHubRouter(store, id => peers.get(id));
  const auth = { device: { id: 'fixture' }, scope: 'ra:read' };
  const params = { action: 'list_cluster_overview' };
  const rejected = await router.dispatch(auth, 'ra_read', params, { authorized: () => false });
  assert.equal(toolPayload(rejected).error, 'authentication_required');
  assert.equal(getResources.mock.callCount(), 0);
  const packet = await router.dispatch(auth, 'ra_read', params, { authorized: () => true });
  const rows = new Map(JSON.parse(packet.content[0].text).nodes.map(row => [row.computer_id, row]));
  assert.equal(rows.get(fast).state, 'online');
  assert.equal(rows.get(fast).name, 'fixture-fast');
  assert.equal(rows.get(offline).name, offline);
  assert.deepEqual(rows.get(fast).hardware, { gpu: [], memory: { total_bytes: 12 } });
  assert.equal(rows.get(fast).sessions.waiting, 1);
  assert.equal(rows.get(offline).state, 'offline');
  assert.equal(rows.get(slow).state, 'timeout');
  assert.equal(rows.get(legacy).state, 'unavailable');
  assert.equal(getResources.mock.callCount(), 1);
  assert.deepEqual(getResources.mock.calls[0].arguments[0].arguments.params, {});
  assert(aborted);
  assert.deepEqual(rows.get(fast).agents, [{ app: 'codex', state: 'ready', dispatchable: false, in_use: 2, available: 0 }]);
  assert.equal(rows.get(fast).unavailable_agent_count, 1);
  assert.equal(rows.get(fast).observed_at, undefined);

  const oneNode = createHubRouter({ ...store, computers: () => [{ id: fast, label: 'fast' }] }, id => peers.get(id));
  const detailed = await oneNode.dispatch(auth, 'ra_read', { ...params, params: { detail: true } }, { authorized: () => true });
  const [detailedNode] = toolPayload(detailed).nodes;
  assert.deepEqual(getResources.mock.calls[1].arguments[0].arguments.params, { detail: true });
  assert.equal(detailedNode.agents[1].transport_status[0].transport, 'cursor:cdp');
  assert.equal(detailedNode.agents[1].reason, 'native_interface_not_observed');
  assert.equal(detailedNode.observed_at, 123);
});

test('local cluster shows itself and only targets covered by its outgoing read grant', async t => {
  const local = { computer_id: 'local', name: 'Fixture Relay', online: true, local: true };
  const readLocal = t.mock.fn(async () => ({ computer_id: 'local', hardware: { gpu: [] } }));
  const invokePeer = t.mock.fn(async (_device, request) => hubPacket({ computer_id: request.computer_id, name: 'fixture-peer', hardware: { gpu: [] } }));
  const pairedHub = { describe: device => ({ devices: device.id === 'owner' ? [local,
    { computer_id: 'other', online: true }, { computer_id: 'readable', peer_scope: 'ra:read', online: true },
    { computer_id: 'offline', peer_scope: 'ra:read ra:control', online: false }] : [] }), invokePeer };
  const rows = await readPairedCluster({ id: 'owner' }, local, readLocal, { pairedHub });
  assert.deepEqual(rows.map(row => [row.computer_id, row.state]), [['local', 'online'], ['readable', 'online'], ['offline', 'offline']]);
  assert.equal(rows[0].local, true);
  assert.equal(rows[0].name, 'Fixture Relay');
  assert.equal(rows[1].name, 'fixture-peer');
  assert.equal(rows[2].name, 'offline');
  assert.deepEqual(invokePeer.mock.calls[0].arguments[1], { computer_id: 'readable', tool: 'ra_read',
    action: 'get_host_resources', params: {} });
  assert.equal(invokePeer.mock.callCount(), 1);
  assert.deepEqual((await readPairedCluster({ id: 'other' }, local, readLocal, { pairedHub })).map(row => row.computer_id), ['local']);
});

test('the PWA and MCP overview collector skips disabled drivers', () => {
  const source = new URL('../../server/overview.mjs', import.meta.url);
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e',
    'import { overviewSnapshot } from ' + JSON.stringify(source.href) + ';'
    + 'console.log(JSON.stringify(overviewSnapshot("overview-regression")));'
  ], { env: { ...process.env, RA_DRIVERS: 'codex' }, encoding: 'utf8', timeout: 5000 });
  const snapshot = JSON.parse(stdout);
  assert.equal(snapshot.ready, true);
  assert(snapshot.sessions.every(row => row.app === 'codex'));
});
