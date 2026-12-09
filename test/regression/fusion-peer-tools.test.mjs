import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import os from 'node:os';
import test from 'node:test';
import { addDevice } from '../../lib/auth.mjs';
import { toolPayload, toolResult } from '../../lib/mcp-tool-result.mjs';
import { hubUnknown } from '../../server/hub/protocol.mjs';
import { fusionWorkerPeerTools, resolveFusionPeerGrants } from '../../server/fusion/peer-tools.mjs';

assert.equal(os.homedir(), process.env.RA_MCP_TEST_ROOT);
const direct = '532b52ca61b868b5', hub = '4e2d673fa8976eeb', other = '0000000000000000';
const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const { device } = addDevice('Fusion isolated test', { origin: 'http://127.0.0.1:3939',
  publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });

function fixture(access) {
  const calls = [], audit = [];
  const devices = [
    { computer_id: direct, name: 'direct', peer_access: 'control', route: 'paired_direct' },
    { computer_id: hub, name: 'hub', peer_access: 'read' },
    { computer_id: other, name: 'ungranted', peer_access: 'none' },
  ];
  let active = true;
  const transport = { describe: () => ({ devices }),
    invokePeer(owner, input, { scope }) {
      assert.equal(owner.id, device.id);
      calls.push({ input, scope });
      if (input.tool === 'ra_control') return hubUnknown(undefined, input);
      return toolResult({ state: 'SUCCEEDED', operation_id: 'original-receipt' });
    } };
  const grants = resolveFusionPeerGrants({ [direct]: 'write', [hub]: 'read' }, transport, device);
  const tether = fusionWorkerPeerTools({ grants, access, transport, deviceId: device.id, clientId: 'qa-original-client',
    authorized: () => active, audit: entry => audit.push(entry) });
  const invoke = async (tool, args) => toolPayload(await tether.invoke({ tool, arguments: args }));
  return { calls, audit, devices, transport, invoke, revoke() { active = false; } };
}

test('Fusion Worker peer permission is the intersection of caller, task and current target grant', async () => {
  const f = fixture('read');
  const listed = await f.invoke('list_peer_computers', {});
  assert.deepEqual(listed.computers.map(({ computer_id, access }) => [computer_id, access]), [[direct, 'read'], [hub, 'read']]);
  const args = { computer_id: direct, action: 'create_file', params: { client_request_id: 'test-original', path: 'proof.txt', content: 'fixture' } };
  assert.equal((await f.invoke('ra_control', args)).error, 'fusion_peer_read_only');
  assert.equal((await f.invoke('ra_read', { computer_id: other, action: 'list_files' })).error, 'fusion_peer_not_authorized');
  assert.equal((await f.invoke('ra_read', { computer_id: hub, action: 'list_files' })).state, 'SUCCEEDED');
  assert.equal(f.calls[0].scope, 'ra:read');
  f.revoke();
  assert.equal((await f.invoke('ra_read', { computer_id: hub, action: 'list_files' })).error, 'fusion_peer_not_authorized');
  assert.equal(f.calls.length, 1);
});

test('Fusion Worker preserves UNKNOWN and the exact Peer request identity without replay', async () => {
  const f = fixture('write');
  const args = { computer_id: direct, action: 'create_file', params: { client_request_id: 'test-original', path: 'proof.txt', content: 'fixture' } };
  assert.equal((await f.invoke('ra_control', { ...args, params: {} })).error, 'client_request_id_required');
  assert.equal((await f.invoke('ra_control', { ...args, action: 'transfer_file', params: {
    ...args.params, source_computer_id: other,
  } })).error, 'fusion_peer_not_authorized');
  const unknown = await f.invoke('ra_control', args);
  assert.equal(unknown.state, 'UNKNOWN');
  assert.equal(unknown.next_call.arguments.computer_id, direct);
  assert.equal(unknown.next_call.arguments.params.client_request_id, 'test-original');
  await f.invoke('ra_read', { computer_id: direct, action: 'operation_status', params: { client_request_id: args.params.client_request_id, action: args.action } });
  const routedId = createHash('sha256').update(JSON.stringify([
    'ra-mcp-paired-peer', device.id, 'qa-original-client', direct, 'test-original',
  ])).digest('hex');
  assert.deepEqual(f.calls.map(({ input }) => [input.action, input.params.client_request_id]),
    [['create_file', routedId], ['operation_status', routedId]]);
  assert.equal(f.audit.at(-2).state, 'UNKNOWN');
  f.devices[0].peer_access = 'read';
  assert.equal((await f.invoke('ra_control', args)).error, 'fusion_peer_read_only');
  assert.throws(() => resolveFusionPeerGrants({ [hub]: 'write' }, f.transport, device), /fusion_peer_not_authorized/);
});


test('Fusion peer channel exposes file and terminal actions without native Agent management', async () => {
  const { invoke } = fixture('write');
  for (const action of ['fusion_submit', 'fusion_update', 'submit_task', 'send_message', 'queue_action', 'retry_task']) {
    const result = await invoke('ra_control', { computer_id: direct, action, params: { client_request_id: 'denied-' + action } });
    assert.equal(result.error, 'invalid_peer_invocation');
  }
});
