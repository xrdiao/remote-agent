import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { seedExistingLedger } from '../contract/sqlite-fixture.mjs';
import { enrollFixture } from './fixtures/hub-enrollment.mjs';
import { addDevice, computerId, DATA_DIR } from '../../lib/auth.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { installRustHostJournal } from '../../server/core/rust-host-journal.mjs';
import { createRustMcpTaskPort } from '../../server/core/rust-mcp.mjs';
import { startRustExecutionCore } from '../../server/core/rust-runtime.mjs';
import { readAgentTransferSource } from '../../server/http/transfer.mjs';
import { runningPeerTransfer } from '../../server/http/transfer/peer.mjs';
import { hubKeyPair } from '../../server/hub/protocol.mjs';
import { createHubRouter } from '../../server/hub/router.mjs';
import { openHubStore } from '../../server/hub/storage.mjs';
import { dispatchCompact } from '../../server/integrations/ra-mcp/compact.mjs';
import { withPeerWorkspace } from '../../server/integrations/ra-mcp/workspace.mjs';

const home = homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
assert(path.basename(home).startsWith('.test-'));
const root = fs.mkdtempSync(path.join(home, 'af627-file-'));
const publicKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
const { device } = addDevice('AF627 file fixture', { publicKey });
const sha = data => createHash('sha256').update(data).digest('hex');
const access = { device, scope: 'ra:read ra:control', client: 'af627-files' };
const call = async (tool, action, params, options, actor = access) => toolPayload(
  await dispatchCompact(actor, tool, { action, params }, options));
const write = (action, params, options, actor) => call('ra_control', action, { client_request_id: randomUUID(), ...params }, options, actor);
const read = (action, params, options) => call('ra_read', action, params, options);

test('Hub errors identify the source or destination before transfer dispatch', async t => {
  const directory = path.join(root, 'hub');
  fs.mkdirSync(directory, { mode: 0o700 });
  const store = openHubStore(directory, { initialize: true });
  t.after(() => store.close());
  const source = 'aaaaaaaaaaaaaaaa', target = 'bbbbbbbbbbbbbbbb';
  await enrollFixture(store, 'node', source, { alias: 'origin', inbound: 'off' }, { key: hubKeyPair().publicKey, label: source });
  await enrollFixture(store, 'node', target, { alias: 'receiver', inbound: 'read' }, { key: hubKeyPair().publicKey, label: target });
  const grant = await enrollFixture(store, 'agent', 'file-router', { scope: 'control', targets: ['*'] }, { label: 'file-router', scope: access.scope });
  const peer = { capabilities: {}, request() { assert.fail('A denied transfer must not reach the Relay'); } };
  const router = createHubRouter(store, id => id === source || id === target ? peer : undefined);
  const transfer = (source_computer_id, target) => router.dispatch({ ...access, device: { id: grant.id }, client: 'file-router' },
    'ra_control', { action: 'transfer_file', target, params: { source_computer_id, source_path: 'file.bin',
      destination_path: 'copy.bin', client_request_id: randomUUID() } }, { authorized: () => true }).then(toolPayload);
  const check = (result, error, endpoint) => {
    assert.equal(result.error, error, JSON.stringify(result));
    assert.equal(result.diagnostic.endpoint, endpoint);
  };
  check(await transfer('origin', 'absent'), 'unknown_target', 'destination');
  check(await transfer('absent', 'receiver'), 'unknown_target', 'source');
  check(await transfer('origin', 'receiver'), 'node_inbound_disabled', 'source');
  await store.setNode(source, { inbound: 'read' });
  check(await transfer('origin', 'receiver'), 'node_inbound_read_only', 'destination');
});

test('file operations distinguish missing parents, replay concurrent writes and keep conflicting content intact', async t => {
  const directory = path.join(root, 'operations');
  fs.mkdirSync(directory);
  const hash = sha('original');
  const params = { path: 'missing/child.txt', content: 'original' };
  await withPeerWorkspace(directory, async () => {
    const missing = await write('create_file', params);
    assert.equal(missing.error, 'parent_not_found');
    assert.equal((await write('save_file', { ...params, expected_sha256: hash })).error, 'parent_not_found');
    const create = missing.next_call.arguments.params;
    const results = await Promise.all(Array.from({ length: 8 }, () => write('create_file', create)));
    assert(results.every(result => result.operation_id === results[0].operation_id &&
      ['SUCCEEDED', 'UNKNOWN'].includes(result.state)), JSON.stringify(results));
    const receipt = await read('operation_status', { operation_id: results[0].operation_id });
    assert.equal(receipt.state, 'SUCCEEDED');
    assert.equal((await write('create_file', { ...create, content: 'conflict' })).error, 'operation_id_conflict');
    assert.equal((await read('read_file', { path: 'missing/absent.txt' })).error, 'path_not_found');
    assert.equal((await write('create_file', { path: params.path + '/bad', content: 'bad' })).error, 'path_not_directory');
    assert.equal(fs.readFileSync(path.join(directory, params.path), 'utf8'), 'original');
    t.diagnostic(JSON.stringify({ operation_id: receipt.operation_id, concurrent: results.length,
      states: results.map(result => result.state), sha256: hash }));
  });
});

test('Core releases the original lease after its parent disappears and replays concurrent release receipts', async t => {
  const ledger = path.join(root, 'core');
  const project = path.join(root, 'project');
  fs.mkdirSync(ledger, { mode: 0o700 });
  fs.mkdirSync(project);
  seedExistingLedger(ledger, () => {});
  const oldLedger = new DatabaseSync(path.join(ledger, 'core.sqlite'));
  oldLedger.exec('CREATE TABLE workspace_file_leases(path TEXT PRIMARY KEY, lease_id TEXT NOT NULL, owner TEXT NOT NULL, expires INTEGER NOT NULL)');
  oldLedger.close();
  fs.chmodSync(path.join(ledger, 'core.sqlite'), 0o600);
  const core = await startRustExecutionCore(ledger, { binary: process.env.RA_RUST_CORE_BIN,
    transport: 'stdio', authorizeDispatch: () => true });
  t.after(() => core.close());
  const taskPort = createRustMcpTaskPort(core, computerId);
  const options = { taskPort };
  const project_path = project;
  const leasedPath = 'parent/file.txt';
  const missingRequest = { project_path, path: leasedPath, client_request_id: randomUUID() };
  const missing = await write('lease_file', missingRequest, options);
  assert.equal(missing.error, 'parent_not_found');
  assert.ok(missing.operation_id);
  fs.mkdirSync(path.join(project, 'parent'));
  const repeated = await write('lease_file', missingRequest, options);
  assert.equal(repeated.operation_id, missing.operation_id);
  assert.equal(repeated.error, 'parent_not_found');
  const original = await write('lease_file', { project_path, path: leasedPath }, options);
  assert.ok(original.result?.lease_id, JSON.stringify(original));
  assert.equal(original.state, 'SUCCEEDED');
  assert.equal((await read('operation_status', { operation_id: original.operation_id }, options)).state, 'SUCCEEDED');
  assert.equal((await read('operation_status', { operation_id: original.operation_id },
    { ...options, pairedAuthority: true })).state, 'SUCCEEDED');
  fs.renameSync(path.join(project, 'parent'), path.join(project, 'moved'));
  const release = { project_path, path: leasedPath, lease_id: original.result.lease_id };
  assert.equal((await write('release_file', release, options, { ...access, client: 'other' })).error, 'file_lease_not_found');
  assert.equal((await write('release_file', { ...release, path: 'wrong/file.txt' }, options)).error, 'file_lease_not_found');
  const request = { ...release, client_request_id: randomUUID() };
  const results = await Promise.all([write('release_file', request, options), write('release_file', request, options)]);
  assert.equal(results[0].operation_id, results[1].operation_id);
  assert(results.every(result => result.result?.released === true), JSON.stringify(results));
  fs.mkdirSync(path.join(project, 'parent'));
  const newLease = await write('lease_file', { project_path, path: leasedPath }, options);
  assert.ok(newLease.result.lease_id);
  assert.notEqual(newLease.result.lease_id, release.lease_id);
  assert.equal((await write('release_file', release, options)).error, 'file_lease_not_found');
  assert.equal((await write('lease_file', { project_path, path: leasedPath }, options)).error, 'file_lease_held');
  const idOnly = { lease_id: newLease.result.lease_id };
  assert.equal((await write('release_file', idOnly, options, { ...access, client: 'other' })).error, 'file_lease_not_found');
  const unlock = { ...idOnly, client_request_id: randomUUID() };
  const done = await write('release_file', unlock, options);
  assert.equal(done.state, 'SUCCEEDED');
  assert.equal(done.result.released, true);
  assert.equal((await write('release_file', unlock, options)).operation_id, done.operation_id);
  assert.equal((await write('release_file', idOnly, options)).error, 'file_lease_not_found');
  t.diagnostic(JSON.stringify({ release_operation_id: results[0].operation_id, released_after_rename: true }));

  const uninstall = installRustHostJournal(core);
  try {
    // Stdio forces asynchronous ledger reads, allowing both callers to reach the same exclusive fence.
    const input = { path: path.relative(home, path.join(project, 'fenced.txt')), content: 'one write', client_request_id: randomUUID() };
    const concurrent = await Promise.all(Array.from({ length: 6 }, () => write('create_file', input, options)));
    assert(concurrent.every(row => row.operation_id === concurrent[0].operation_id &&
      ['SUCCEEDED', 'UNKNOWN'].includes(row.state)), JSON.stringify(concurrent));
    assert.equal((await read('operation_status', { operation_id: concurrent[0].operation_id }, options)).state, 'SUCCEEDED');
    assert.equal(fs.readFileSync(path.join(project, 'fenced.txt'), 'utf8'), 'one write');
    t.diagnostic(JSON.stringify({ core_concurrent_receipt: concurrent[0].operation_id, states: concurrent.map(row => row.state) }));
  } finally { uninstall(); }
});

test('transfer identifies missing endpoints, resumes verified bytes and replays without reopening a removed source',
  { skip: process.platform !== 'linux' }, async t => {
    const source = path.join(root, 'source'), destination = path.join(root, 'receiver');
    for (const directory of [source, destination]) fs.mkdirSync(directory);
    const sourceId = '1234567890abcdef', destinationId = 'abcdef1234567890', actor = 'a'.repeat(64);
    const chunk = 8 * 1024 * 1024;
    const data = Buffer.alloc(chunk + 12345, 0xaf);
    const sourcePath = path.join(source, 'source.bin');
    fs.writeFileSync(sourcePath, data);
    let disconnected = false, block = false, refreshUnavailable = false;
    const offsets = [];
    const pairedHub = { async refreshTransferAuthority() {
      if (refreshUnavailable)
        throw Object.assign(Error('transfer_source_unavailable'), { transferCause: 'receiver_authority_unconfirmed' });
    }, async readAgentTransfer(_device, peer, request, { signal }) {
      assert.equal(peer, sourceId);
      if (block || disconnected && request.offset >= chunk)
        throw Object.assign(Error('transfer_source_unavailable'), { transferCause: 'source_connection_changed' });
      if (request.offset !== undefined) offsets.push(request.offset);
      return withPeerWorkspace(source, () => readAgentTransferSource(device.id, destinationId, actor, request,
        () => true, signal, { binary: true }));
    } };
    const options = { pairedHub };
    const params = { source_computer_id: sourceId, source_path: 'source.bin', destination_path: 'copy.bin' };
    await withPeerWorkspace(destination, async () => {
      for (const source_path of ['missing.bin', 'missing/file.bin']) {
        const missing = await write('transfer_file', { ...params, source_path }, options);
        assert.equal(missing.error, 'transfer_source_not_found', JSON.stringify(missing));
        assert.equal(missing.diagnostic.stage, 'source_probe');
      }
      const missing = await write('transfer_file', { ...params, destination_path: 'missing/copy.bin', create_parents:false }, options);
      assert.equal(missing.error, 'transfer_destination_parent_not_found', JSON.stringify(missing));
      assert.equal(missing.diagnostic.endpoint, 'destination');
      const failure = await read('operation_status', { operation_id: missing.operation_id }, options);
      assert.deepEqual(failure.diagnostic, missing.diagnostic);
      assert.equal(fs.existsSync(path.join(destination, 'missing')), false);

      disconnected = true;
      const request = { ...params, client_request_id: randomUUID() };
      block = true;
      const unavailable = await write('transfer_file', request, options);
      assert.equal(unavailable.error, 'transfer_source_unavailable');
      assert.equal(unavailable.operation_id, undefined);
      block = false;
      const transfers = await Promise.all([write('transfer_file', request, options), write('transfer_file', request, options)]);
      const accepted = transfers[0];
      assert.ok(accepted.operation_id, JSON.stringify(accepted));
      assert.equal(transfers[1].operation_id, accepted.operation_id, JSON.stringify(transfers));
      await runningPeerTransfer(device, accepted.operation_id)?.done;
      assert.equal(runningPeerTransfer(device, accepted.operation_id), undefined);
      const reference = { operation_id: accepted.operation_id };
      const paused = await read('operation_status', reference, options);
      assert.equal(paused.state, 'PAUSED', JSON.stringify(paused));
      assert.equal(paused.current_transfer.offset, chunk);
      assert.equal(paused.current_transfer.diagnostic.cause, 'source_connection_changed');
      assert.equal(fs.existsSync(path.join(destination, 'copy.bin')), false);
      const checkpoint = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'transfers', 'uploads', `${device.id}-${accepted.operation_id}.json`)));
      assert.equal(checkpoint.offset, chunk);
      assert.equal(sha(fs.readFileSync(path.join(destination, checkpoint.temporary))), sha(data.subarray(0, chunk)));
      const priorReads = offsets.length;
      disconnected = false;
      refreshUnavailable = true;
      const firstResume = paused.next_call.arguments.params;
      await write('manage_transfer', firstResume, options);
      await runningPeerTransfer(device, accepted.operation_id)?.done;
      const stillPaused = await read('operation_status', reference, options);
      assert.equal(stillPaused.state, 'PAUSED');
      assert.equal(stillPaused.current_transfer.offset, chunk);
      assert.equal(stillPaused.current_transfer.diagnostic.cause, 'receiver_authority_unconfirmed');
      const resume = stillPaused.next_call.arguments.params;
      assert.notEqual(resume.client_request_id, firstResume.client_request_id);
      assert.equal(resume.transfer_id, firstResume.transfer_id);
      refreshUnavailable = false;
      const resumed = await write('manage_transfer', resume, options);
      assert.equal(resumed.result.transfer_id, accepted.operation_id, JSON.stringify(resumed));
      await runningPeerTransfer(device, accepted.operation_id)?.done;
      const done = await read('operation_status', reference, options);
      assert.equal(done.state, 'SUCCEEDED');
      assert.equal(done.current_transfer.sha256, sha(data));
      assert.equal(offsets[priorReads], chunk);
      assert.deepEqual(fs.readFileSync(path.join(destination, 'copy.bin')), data);
      assert.deepEqual(fs.readdirSync(destination), ['copy.bin']);

      fs.unlinkSync(sourcePath);
      block = true;
      const replay = await write('transfer_file', { ...request, source_path: sourcePath,
        destination_path: path.join(destination, 'copy.bin') }, options);
      assert.equal(replay.operation_id, accepted.operation_id, JSON.stringify(replay));
      assert.equal(replay.current_transfer.sha256, sha(data));
      t.diagnostic(JSON.stringify({ transfer_id: accepted.operation_id, checkpoint: chunk,
        first_resumed_read: offsets[priorReads], size: data.length, sha256: done.current_transfer.sha256 }));
    });
  });
