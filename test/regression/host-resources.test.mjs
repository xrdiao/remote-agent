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
import { hubPacket, hubKeyPair } from '../../server/hub/protocol.mjs';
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
    observed_at: 123, sessions: { active: id === 'owner' ? 1 : 0, waiting: 0 },
    occupancy: { ordinary: { occupied: 0, complete: true }, fusion_main: { occupied: 1, complete: true },
      fusion_workers: { occupied: 0, complete: false }, historical: { stale_held: 2, expired_unconfirmed: 1 } } }));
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
  assert.deepEqual(brief.dispatch_activity, {
    scope: 'local_host', observed_at: 123, ordinary: { occupied: 0, complete: true },
    fusion_main: { occupied: 1, complete: true }, fusion_workers: { occupied: 0, complete: false },
    historical: { stale_held: 2, expired_unconfirmed: 1, source: 'cached_task_ledger', verification_required: true },
    partial: true,
  });
  const withCore = await read({ id: 'owner' }, {}, { dispatchSlots: () => [{ app: 'codex', in_use: 1, complete: true,
    fusion_workers: { in_use: 3, complete: true } }] });
  assert.equal(withCore.dispatch_activity.ordinary.occupied, 1);
  assert.equal(withCore.dispatch_activity.fusion_main.occupied, 1);
  assert.equal(withCore.dispatch_activity.fusion_workers.occupied, 3);
  assert.equal((await read({ id: 'owner' })).dispatch_activity.ordinary.occupied, 0);
  assert.equal((await read({ id: 'other' }, {})).sessions.active, 0);
  assert.equal(applications.mock.callCount(), 2);
});

test('Hub v2 discovery is snapshot-only by default and probes selected authorized nodes', async t => {
  const nodes = ['a'.repeat(16), 'b'.repeat(16), 'c'.repeat(16), 'd'.repeat(16)];
  const [fast, offline, slow, blocked] = nodes;
  const hubKeys = hubKeyPair();
  const rows = nodes.map((id, i) => ({ id, public: hubKeyPair().publicKey, computer_id: id, alias: 'node-' + i, tags: [], inbound: id === blocked ? 'off' : 'control' }));
  let aborted = false;
  const getResources = t.mock.fn(async frame => {
    assert.equal(frame.arguments.action, 'get_host_resources');
    return { result: hubPacket({ computer_id: fast, hardware: { gpu: [], memory: { total_bytes: 12 }, disk: {} },
      observed_at: 123, agents: [{ app: 'codex', ready: true, dispatchable: false, available: 0 }] }) };
  });
  const peers = new Map([
    [fast, { request: getResources, capabilities: { ra_read: ['get_host_resources'], ra_control: [] }, busy: () => false }],
    [slow, { async request(_frame, _actor, _purpose, signal) {
      signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      await delay(5000, null, { signal }).catch(error => { if (error.name !== 'AbortError') throw error; });
      return null;
    }, capabilities: { ra_read: ['get_host_resources'], ra_control: [] }, busy: () => false }],
    [blocked, { request: () => assert.fail('disabled target was probed'), capabilities: { ra_read: ['get_host_resources'] }, busy: () => false }],
  ]);
  const resolve = id => rows.find(row => row.id === id || row.alias === id);
  const store = { key:()=>({public:hubKeys.publicKey,private:hubKeys.privateKey}), computers: () => rows, computer: resolve, resolve,
    principal: id => ({ id, role: 'agent', scope: 'read', targets: ['*'] }) };
  const router = createHubRouter(store, id => peers.get(id));
  const auth = { device: { id: 'fixture' }, scope: 'ra:read' };
  const call = (params, target, authorized = () => true) => router.dispatch(auth, 'ra_read',
    { action: 'list_nodes', params, ...(target && { target }) }, { authorized }).then(toolPayload);
  assert.equal((await call({}, undefined, () => false)).error, 'authentication_required');
  const listed = new Map((await call({})).nodes.map(row => [row.computer_id, row]));
  assert.equal(listed.get(fast).effective_access, 'read');
  assert.equal(listed.get(offline).blocked_reason, 'target_offline');
  assert.equal(listed.get(blocked).blocked_reason, 'node_inbound_disabled');
  peers.get(fast).snapshot = { observed_at:Date.now(), hardware:{cpu:{utilization_pct:0,logical_cores:4},
    memory:{available_bytes:12},disk:{available_bytes:24}}, agents:[] };
  const [health] = (await call({view:'resources', targets:[fast]})).nodes;
  assert.deepEqual(health.resources,{cpu_pct:0,cores:4,memory_available_bytes:12,disk_available_bytes:24});
  assert.equal(health.supports_list_tasks,false);
  assert.equal(health.supported_actions,undefined);
  assert.equal(health.effective_access,'read');
  assert.equal(getResources.mock.callCount(), 0);
  assert.equal((await call({ fresh: true })).error, 'target_required');
  const result = new Map((await call({ fresh: true, targets: nodes })).nodes.map(row => [row.computer_id, row]));
  assert.equal(result.get(fast).observed_at, 123);
  assert.equal(result.get(fast).probe, undefined);
  assert.deepEqual(result.get(fast).hardware, { gpus: [], memory: { total_bytes: 12 }, disk: {} });
  assert.equal(result.get(offline).probe, undefined);
  assert.equal(result.get(blocked).probe, undefined);
  assert.equal(getResources.mock.callCount(), 1);
  assert.deepEqual(getResources.mock.calls[0].arguments[0].arguments.params, { detail: false });
  assert(aborted);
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

test('the PWA connection probe and explicit launcher requests use enabled drivers', () => {
  const routes = new URL('../../server/routes.mjs', import.meta.url);
  for (const selection of ['', 'codex', 'claude']) {
    const output = execFileSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', `
      import { ROUTES } from ${JSON.stringify(routes.href)};
      const packets = [];
      const catalog = Promise.withResolvers(), launched = Promise.withResolvers();
      const session = { emit(packet) {
        packets.push(packet);
        if (packet.t === 'agentCatalog') catalog.resolve();
        if (packet.t === 'launchResult') launched.resolve();
      } };
      await ROUTES.connAgents.pre(session);
      await catalog.promise;
      await ROUTES.launchAgents.fastRun(session, { apps: ['opencode', 'agy'] });
      await launched.promise;
      console.log(JSON.stringify(packets));
    `], {
      env: { ...process.env, RA_DRIVERS: selection, CODEX_BIN: path.join(home, 'missing-codex') },
      encoding: 'utf8', timeout: 5000,
    });
    const packets = JSON.parse(output);
    const expected = selection ? [selection] : [];
    assert.deepEqual(packets.find(packet => packet.t === 'agentCatalog').agents.map(agent => agent.app), expected);
    assert(packets.some(packet => packet.t === 'connAgents' && packet.complete));
    assert(packets.filter(packet => packet.t === 'connAgents').every(packet => packet.agents.every(agent => expected.includes(agent.app))));
    assert.deepEqual(packets.find(packet => packet.t === 'launchResult').results, []);
  }
});
