import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { addDevice, computerId } from '../../lib/auth.mjs';
import { toolPayload, toolResult } from '../../lib/mcp-tool-result.mjs';
import { hubUnknown } from '../../server/hub/protocol.mjs';
import { fusionWorkerPeerTools, resolveFusionPeerGrants, fusionLocalTransferPath } from '../../server/fusion/hub-worker-tools.mjs';

assert.equal(os.homedir(), process.env.RA_MCP_TEST_ROOT);
const direct = '532b52ca61b868b5', hub = '4e2d673fa8976eeb', other = '0000000000000000';
const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const { device } = addDevice('Fusion isolated test', { origin: 'http://127.0.0.1:3939',
  publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });

function fixture(access, local, bothWrite = false, select = grants => grants, refreshAuthority) {
  const calls = [], audit = [];
  const devices = [
    { computer_id: direct, name: 'direct', peer_access: 'control', route: 'paired_direct' },
    { computer_id: hub, name: 'hub', peer_access: bothWrite ? 'control' : 'read' },
    { computer_id: other, name: 'ungranted', peer_access: 'none' },
  ];
  let active = true;
  const transport = { describe: () => ({ devices }),
    invokePeer(owner, input, { scope }) {
      assert.equal(owner.id, device.id);
      calls.push({ input, scope });
      if (input.action === 'list_nodes') return toolResult({ nodes: devices.filter(row => input.params.targets.includes(row.computer_id))
        .map(row => ({ computer_id: row.computer_id, alias: row.name, online: true,
          ...(input.params.model && {capability_state:'observed',applications:[{app:'opencode',ready:true,
            can_create_task:true, available:1, inference:{state:'succeeded', model:'p/verified', at:Date.now()}}]}),
          effective_access: scope === 'ra:read' ? 'read' : row.peer_access, peer_targets: [hub, other] })) });
      if (input.tool === 'ra_control') return hubUnknown(undefined, input);
      return toolResult({ state: 'SUCCEEDED', operation_id: 'original-receipt' });
    } };
  const grants = resolveFusionPeerGrants({ [direct]: 'write', [hub]: bothWrite ? 'write' : 'read' }, transport, device);
  const tether = fusionWorkerPeerTools({ grants: select(grants), access, transport, deviceId: device.id, clientId: 'a'.repeat(43),
    local, refreshAuthority, authorized: () => active, audit: entry => audit.push(entry) });
  const invoke = async (tool, args) => toolPayload(await tether.invoke({ tool, arguments: args }));
  return { calls, audit, devices, transport, invoke, revoke() { active = false; } };
}

test('unconfirmed Hub checks do not send, and explicit denial is never retried', async () => {
  let checks = 0;
  const f = fixture('write', undefined, true, undefined, report => {
    if (++checks <= 3) report('verification_no_reply');
    return false;
  });
  const result = await f.invoke('rd_control', { action: 'create_file', target: direct,
    params: { client_request_id: 'original', path: 'proof.txt', content: 'fixture' } });
  assert.equal(result.error, 'fusion_peer_authorization_unconfirmed');
  assert.equal(result.retryable, true);
  assert.equal(result.submission, 'not_submitted');
  assert.equal(result.diagnostic.checks, 3);
  assert.equal(f.audit[0].client_request_id, 'original');
  assert.equal(f.audit[0].computer_id, direct);
  const denied = await f.invoke('rd_read', { action: 'list_nodes' });
  assert.equal(denied.error, 'fusion_peer_not_authorized');
  assert.equal(denied.retryable, false);
  assert.equal(checks, 4);
  assert.equal(f.calls.length, 0);
});

test('Fusion Worker peer permission is the intersection of caller, task and current target grant', async () => {
  const f = fixture('read');
  const listed = await f.invoke('rd_read', {action:'list_nodes'});
  assert.deepEqual(listed.nodes.map(({ computer_id, effective_access }) => [computer_id, effective_access]), [[direct, 'read'], [hub, 'read']]);
  assert.deepEqual(listed.nodes[0].peer_targets, [hub]);
  const args = { target: direct, action: 'create_file', params: { client_request_id: 'test-original', path: 'proof.txt', content: 'fixture' } };
  assert.equal((await f.invoke('rd_control', args)).error, 'fusion_peer_read_only');
  assert.equal((await f.invoke('rd_read', { target: other, action: 'list_files' })).error, 'fusion_peer_not_authorized');
  assert.equal((await f.invoke('rd_read', { target: hub, action: 'list_files' })).state, 'SUCCEEDED');
  assert.equal(f.calls[0].scope, 'ra:read');
  assert.match(f.calls[0].input.local_actor,/^[a-f0-9]{64}$/);
  assert.equal(f.calls[0].input.principal_id,undefined);
  assert.equal(f.calls[0].input.task_scope, 'ra:read');
  f.revoke();
  assert.equal((await f.invoke('rd_read', { target: hub, action: 'list_files' })).error, 'fusion_peer_not_authorized');
  assert.deepEqual(f.calls.map(({ input }) => input.action), ['list_nodes', 'list_files']);
});

test('lost authority after dispatch withholds the result and points to the original receipt', async () => {
  const f = fixture('write');
  let writes = 0;
  f.transport.invokePeer = () => {
    writes++;
    f.revoke();
    return toolResult({ state: 'SUCCEEDED', result: { content: 'withheld' } });
  };
  const result = await f.invoke('rd_control', { target: direct, action: 'create_file',
    params: { path: 'fixture', content: 'fixture', client_request_id: 'after-send' } });
  assert.equal(writes, 1);
  assert.equal(result.state, 'UNKNOWN');
  assert.equal(result.result, undefined);
  assert.equal(result.diagnostic.stage, 'after_dispatch');
  assert.deepEqual(result.next_call.arguments, { target: direct, action: 'operation_status',
    params: { action: 'create_file', client_request_id: 'after-send' } });
});

test('Fusion Worker preserves UNKNOWN and the exact Peer request identity without replay', async () => {
  const f = fixture('write');
  const args = { target: direct, action: 'create_file', params: { client_request_id: 'test-original', path: 'proof.txt', content: 'fixture' } };
  assert.equal((await f.invoke('rd_control', { ...args, params: {} })).error, 'client_request_id_required');
  assert.equal((await f.invoke('rd_control', { ...args, action: 'transfer_file', params: {
    ...args.params, source_computer_id: other,
  } })).error, 'fusion_peer_not_authorized');
  const unknown = await f.invoke('rd_control', args);
  assert.equal(unknown.state, 'UNKNOWN');
  assert.equal(unknown.next_call.arguments.target, direct);
  assert.equal(unknown.next_call.arguments.params.client_request_id, 'test-original');
  await f.invoke('rd_read', { target: direct, action: 'operation_status', params: { client_request_id: args.params.client_request_id, action: args.action } });
  const routedId = createHash('sha256').update(JSON.stringify([
    'ra-mcp-paired-peer', device.id, 'a'.repeat(43), 'test-original',
  ])).digest('hex');
  assert.deepEqual(f.calls.map(({ input }) => [input.action, input.params.client_request_id]),
    [['create_file', routedId], ['operation_status', routedId]]);
  assert(f.calls.every(({ input }) => input.local_actor === f.calls[0].input.local_actor && input.principal_id === undefined));
  assert(f.calls.every(({ input }) => input.task_scope === 'ra:read ra:control'));
  assert.equal(f.audit.at(-2).state, 'UNKNOWN');
  f.devices[0].peer_access = 'read';
  assert.equal((await f.invoke('rd_control', args)).error, 'fusion_peer_read_only');
  assert.throws(() => resolveFusionPeerGrants({ [hub]: 'write' }, f.transport, device), error =>
    error.message === 'fusion_peer_not_authorized' && error.peerGrantDenial.cause === 'effective_peer_read_only');
  assert.throws(() => resolveFusionPeerGrants({ [other]: 'write' }, f.transport, device), error =>
    error.message === 'fusion_peer_not_authorized' && error.peerGrantDenial.cause === 'target_not_delegated_to_source');
});


test('Fusion peer channel exposes file and terminal actions without native Agent management', async () => {
  const { invoke } = fixture('write');
  for (const action of ['fusion_submit', 'fusion_update', 'submit_task', 'send_message', 'queue_action', 'retry_task']) {
    const result = await invoke('ra_control', { target: direct, action, params: { client_request_id: 'denied-' + action } });
    assert.equal(result.error, 'invalid_peer_invocation');
  }
});

test('receive-only target cannot be used for local writes or unauthorized pulls', async () => {
  const root = fs.mkdtempSync(path.join(os.homedir(), 'fusion-receive-'));
  const local = { id: 'qa-task', root, scope: ['analysis'] };
  const f = fixture('read', local);
  const id = computerId();
  const localTarget = (await f.invoke('rd_read', {action:'list_nodes'})).nodes.at(-1);
  assert.equal(localTarget.access, 'receive_only');
  assert.match(localTarget.receive_scope[0], /^\.ra-fusion-analysis-[a-f0-9]{24}$/);
  assert.equal((await f.invoke('rd_control', { target: id, action: 'create_file', params: { client_request_id: 'a' } })).error, 'fusion_local_receive_only');
  const pull = { target: id, action: 'transfer_file', params: { source_computer_id: direct, source_path: 'binary.npz', destination_path: 'elsewhere.npz', client_request_id: 'pull' } };
  assert.equal((await f.invoke('rd_control', pull)).error, 'fusion_local_transfer_scope_denied');
  assert.equal((await f.invoke('rd_control', { ...pull, params: { ...pull.params, source_computer_id: other, destination_path: localTarget.receive_scope[0] + '/a.npz' } })).error, 'fusion_peer_not_authorized');
  assert.equal((await f.invoke('rd_control', { ...pull, target: direct })).error, 'fusion_peer_read_only');
  assert.equal((await f.invoke('rd_read', { target: id, action: 'operation_status', params: { action: 'create_file', client_request_id: 'a' } })).error, 'fusion_local_receive_only');
  assert.equal((await f.invoke('rd_control', { ...pull, params: { ...pull.params, destination_path: 'analysis/a.npz' } })).error, 'fusion_local_transfer_scope_denied');
  assert.deepEqual(f.calls.map(({ input }) => input.action), ['list_nodes']);
  assert.equal(fusionLocalTransferPath(local, 'analysis/a.npz').resolved, path.join(root, 'analysis/a.npz'));
  assert.throws(() => fusionLocalTransferPath(local, 'analysis/../outside'), /relative_path_required/);
});

test('permission update peer grants cannot exceed original work grants', async () => {
  const { boundedFusionPeerGrants } = await import('../../server/fusion/control.mjs');
  const work = { peerGrants: [{ computer_id: direct, access: 'write' }, { computer_id: hub, access: 'read' }] };
  assert.deepEqual(boundedFusionPeerGrants(work, { [direct]: 'read' }), [{ computer_id: direct, access: 'read' }]);
  assert.deepEqual(boundedFusionPeerGrants(work, {}), []);
  assert.throws(() => boundedFusionPeerGrants(work, { [hub]: 'write' }), /fusion_peer_not_authorized/);
  assert.throws(() => boundedFusionPeerGrants(work, { [other]: 'read' }), /fusion_peer_not_authorized/);
});

test('Codex native profile disables inherited RA aliases without touching other MCP servers', async () => {
  const { fusionWorkerNativeProfile } = await import('../../server/drivers/codex/fusion/app-server.mjs');
  const config = { mcp_servers: { ra_peer: { command: 'node' }, rd_mcp: { command: 'node' }, alias: { args: ['/tmp/cli/peer-mcp.mjs'] }, other: { command: 'other' } } };
  const read = fusionWorkerNativeProfile(config, 'ra-peer', { command: 'node' }, {}, { access: 'read' }, 'auto');
  assert.deepEqual(read.aliases, ['ra_peer', 'rd_mcp', 'alias']);
  assert.equal(read.profile.config['mcp_servers.ra_peer.enabled'], false);
  assert.equal(read.profile.config['features.apps'], false);
  assert.equal(read.profile.sandbox, 'read-only');
  assert.equal(read.profile.approvalPolicy, 'never');
  assert.equal(fusionWorkerNativeProfile(config, 'ra-peer', {}, {}, { access: 'write' }, 'ask').profile.sandbox, 'workspace-write');
  assert.equal(config.mcp_servers.ra_peer.enabled, undefined);
});


test('Worker discovery uses the same two tools and target-independent request namespace', async () => {
  const f=fixture('write',undefined,true);
  const listed=await f.invoke('rd_read',{action:'list_nodes',params:{effective_access:'control'}});
  assert.deepEqual(listed.nodes.map(row=>row.computer_id),[direct,hub]);
  const guide=await f.invoke('rd_read',{action:'describe',params:{action:'list_nodes',detail:true}});
  assert.deepEqual(Object.keys(guide.inputSchema.properties).sort(),['app','capability','detail','dispatchable','effective_access','model','online','targets','verified_only','view']);
  const brief=await f.invoke('rd_read',{action:'list_nodes',params:{view:'resources'}});
  assert.ok(brief.nodes.length);
  assert.ok(brief.nodes.every(row=>!('root' in row)));
  assert.equal((await f.invoke('rd_read',{action:'list_nodes',params:{targets:['x'.repeat(81)]}})).error,'invalid_args');
  assert.equal((await f.invoke('rd_read',{action:'list_nodes',params:{fresh:true}})).error,'invalid_args');
  const transfer=await f.invoke('rd_read',{action:'describe',params:{action:'transfer_file',detail:true}});
  assert(transfer.inputSchema.properties.source_computer_id);
  assert.equal(transfer.inputSchema.properties.from_target,undefined);
  const params={client_request_id:'stable-cross-target',path:'proof.txt',content:'fixture'};
  await f.invoke('rd_control',{action:'create_file',target:direct,params});
  await f.invoke('rd_control',{action:'create_file',target:hub,params});
  const writes = f.calls.filter(({ input }) => input.action === 'create_file');
  assert.equal(writes[0].input.params.client_request_id,writes[1].input.params.client_request_id);
  assert.equal(writes[0].input.local_actor,writes[1].input.local_actor);
  assert.equal((await f.invoke('rd_control',{action:'create_file',computer_id:direct,params})).error,'invalid_peer_invocation');
});


test('scoped peer files use their own absolute path while the local Worker can develop', async () => {
  const { boundedFusionPeerGrants } = await import('../../server/fusion/control.mjs');
  const f = fixture('write', undefined, false, peerGrants => boundedFusionPeerGrants({ peerGrants },
    { [hub]: { access: 'read', paths: ['/srv/authorized/input'] } }));
  const discovery = await f.invoke('rd_read', { action: 'list_nodes' });
  assert.deepEqual(discovery.nodes[0].paths, ['/srv/authorized/input']);
  assert.equal(discovery.nodes[0].effective_access, 'read');
  const read = file => f.invoke('rd_read', { target: hub, action: 'read_file', params: { path: file } });
  assert.equal((await read('/srv/authorized/input/proof.txt')).state, 'SUCCEEDED');
  assert.equal((await read('/srv/authorized/input-neighbor/proof.txt')).error, 'fusion_peer_path_denied');
  assert.equal((await read('/srv/authorized/input/../proof.txt')).error, 'fusion_peer_path_denied');
  assert.equal((await read('proof.txt')).error, 'fusion_peer_path_denied');
  assert.equal((await f.invoke('rd_read', { target: hub, action: 'read_task_output' })).error, 'fusion_peer_scoped_files_only');
  assert.equal((await f.invoke('rd_control', { target: hub, action: 'run_command' })).error, 'fusion_peer_scoped_files_only');
  assert.deepEqual(f.calls.map(({input}) => input.action), ['list_nodes', 'read_file']);
});

test('an explicit peer grant is independent from native local read access', async () => {
  const { boundedFusionPeerGrants } = await import('../../server/fusion/control.mjs');
  const f = fixture('read', undefined, false, peerGrants => boundedFusionPeerGrants({ peerGrants },
    { [direct]: { access: 'write' } }));
  const granted = await f.invoke('rd_control', { target: direct, action: 'create_file',
    params: { client_request_id: 'independent-write', path: 'peer.txt', content: 'fixture' } });
  assert.equal(granted.state, 'UNKNOWN');
  assert.equal(f.calls[0].scope, 'ra:read ra:control');
  const work = { peerGrants: [{ computer_id: hub, access: 'read' }] };
  assert.throws(() => boundedFusionPeerGrants(work, { [hub]: { access: 'write' } }), /fusion_peer_not_authorized/);
  assert.throws(() => boundedFusionPeerGrants(work, { [hub]: { access: 'read', paths: ['../neighbor'] } }), /无效/);
});

test('peer validation identifies the tool envelope or missing target without dispatching', async () => {
  const f = fixture('write');
  for (const [args, field, cause] of [
    [{ action: 'list_files' }, 'arguments.target', 'target_required'],
    [{ action: 'list_files', computer_id: direct }, 'arguments.target', 'use_target'],
    [{ action: 'list_files', target: direct, path: '.' }, 'arguments.params', 'unexpected_argument'],
    [{ action: 'list_files', target: direct, params: '.' }, 'arguments.params', 'object_required'],
    [{ action: 'help', target: direct }, 'arguments.action', 'unsupported_action'],
  ]) {
    const result = await f.invoke('rd_read', args);
    assert.equal(result.error, 'invalid_peer_invocation');
    assert.deepEqual(result.diagnostic, { field, cause });
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await f.invoke('rd_read', { action: 'list_files', target: 'direct', params: { path: '.' } })).state, 'SUCCEEDED');
});

test('Fusion preserves strict model selection through the last work grant', async () => {
  const worker = fixture('write');
  const select = (f,model) => f.invoke('rd_read',{action:'list_nodes',params:{app:'opencode',model,verified_only:true}});
  assert.deepEqual((await select(worker,'p/verified')).nodes.map(row=>row.computer_id),[direct]);
  assert.equal(worker.calls[0].input.params.verified_only, true);
  assert.equal(worker.calls[0].input.params.model, 'p/verified');
  assert.deepEqual((await select(worker,'p/other')).nodes,[]);
  assert.deepEqual((await select(fixture('read'),'p/verified')).nodes,[]);
});
