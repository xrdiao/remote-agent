import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createFixture } from './rust-fixture.mjs';

test('Rust is the durable journal for workspace, Fusion, Peer and signed PWA operations', { timeout: 15000 }, async () => {
  const fixture = await createFixture({ driverRequest({ method, params }) {
    assert.equal(method, 'driver_observe');
    const { task_id, operation_id, attempt_id, task } = params;
    return { task_id, operation_id, attempt_id, exact: true, thread_id: task.thread_id,
      native_request_id: task.native_request_id, native_message_id: task.native_message_id,
      state: 'COMPLETED', output: 'isolated signed PWA result' };
  } });
  const runtime = { request: fixture.call };
  const { rustPwaSendJournal } = await import('../../server/core/pwa-operations.mjs');
  const [{ listDevices, computerId }, { RustWorkspaceJournal }, { createRaCoreService },
    { FusionStore, installRustFusionJournal }, { FusionState, newFusionRun, fusionProject },
    { installRustPeerJournal, persistPeerNativeJournal, readPeerNativeJournal }] = await Promise.all([
    import('../../lib/auth.mjs'), import('../../server/core/rust-workspace.mjs'), import('../../server/core/workspace-service.mjs'),
    import('../../server/core/fusion-store.mjs'), import('../../server/fusion/state.mjs'), import('../../server/core/peer-ledger.mjs'),
  ]);
  const device = listDevices()[0].id, computer = computerId();
  const originId = 'a'.repeat(64), nodeId = 'b'.repeat(16), workspaceId = randomUUID();
  const binding = { id: originId, deviceId: device, computerId: computer, app: 'opencode', threadId: 'origin-thread' };
  let reads = 0, stopFusion, stopPeer;
  const journal = new RustWorkspaceJournal(runtime);
  const workspace = createRaCoreService({
    journal,
    origins: { require() {}, list: () => [binding], verify: async () => binding },
    nodes: { list: () => [], workspace: () => ({ key: 'c'.repeat(64), async request(action) {
      if (action === 'inspect') return { status: 200, result: { root: fixture.project } };
      assert.equal(action, 'read-file');
      reads++;
      return { status: 200, result: { text: 'rust workspace receipt', size: 22, truncated: false } };
    } }) },
  });
  try {
    const scope = { originId, nodeId, workspaceId };
    const activation = await workspace.activate(device, { ...scope, actions: ['read-file'], ttlSeconds: 60, maxUses: 2 }, () => true);
    const operationId = Date.now() + '-' + randomUUID();
    const intent = { ...scope, activationId: activation.id, operationId, action: 'read-file', args: { path: 'README.md' } };
    const first = await workspace.invoke(device, intent, () => true);
    assert.equal(first.body.operation.state, 'SUCCEEDED');
    assert.equal(first.body.result.text, 'rust workspace receipt');
    const replay = await workspace.invoke(device, intent, () => true);
    assert.equal(replay.body.replayed, true);
    assert.equal(reads, 1);
    assert.equal((await workspace.snapshot(device, originId)).activations[0].uses, 1);

    stopFusion = await installRustFusionJournal(runtime);
    const state = new FusionState({ store: new FusionStore() });
    state.initialize();
    const run = state.create(newFusionRun(device, fusionProject(fixture.project), { app: 'opencode', bindingId: '' }));
    await state.flush();
    state.commit(run, row => { row.title = 'Rust journal revision'; });
    await state.flush();
    const fusionId = run.id;

    stopPeer = await installRustPeerJournal(runtime);
    const jobId = randomUUID(), grant = randomUUID(), peerKey = grant + ':' + jobId;
    await persistPeerNativeJournal({ [peerKey]: { id: jobId, grant, phase: 'open', threadId: 'peer-native-thread' } });
    assert.equal(readPeerNativeJournal()[peerKey].threadId, 'peer-native-thread');
    state.commit(run, row => {
      row.agents.push({ id: 'worker', creations: [{ id: 'rust-fusion-native-creation',
        app: 'opencode', projectId: row.project.id, status: 'creating' }] });
    });
    await state.flush();
    // Fusion's worker holders contribute to their own pool and still lock the native session.
    const { capacity: [occupancy] } = await fixture.call('capacity_snapshot', { app: 'opencode', host_view: true });
    assert.equal(occupancy.inUse, 0);
    assert.equal(occupancy.fusionWorkers.inUse, 2);
    const claim = (request, thread) => fixture.call('dispatch_claim', { app: 'opencode', source: 'regular',
      action: 'reserve', waiter_id: request, client_request_id: request, native_ref: { thread_id: thread } });
    assert.equal((await claim('cross-pool-blocked', 'peer-native-thread')).reason, 'session_busy_or_waiting');
    assert.equal((await claim('ordinary-allowed', 'independent-thread')).admitted, true);

    const revision = run.revision;
    const pwaId = randomUUID(), taskId = randomUUID();
    const send = { device, pwa_id: pwaId, request_id: taskId, hash: 'd'.repeat(64), app: 'opencode' };
    const reserved = await rustPwaSendJournal(runtime).reserve(send);
    const task = { device, task_id: taskId, operation_id: reserved.id, execution_source: 'pwa', state: 'SUBMITTING',
      app: 'opencode', project: fixture.project, project_scope: fixture.project, thread_id: 'pwa-thread', window_id: '',
      transport: 'opencode:api', native_request_id: taskId, prompt: 'read only', when: 'idle' };
    const fence = { id: reserved.id, device, computer_id: computer, proof: { requestId: taskId }, task };
    await assert.rejects(rustPwaSendJournal(runtime).fence({ ...fence,
      task: { ...task, thread_id: 'peer-native-thread' } }), { code: 'native_session_claimed' });
    assert.deepEqual(await rustPwaSendJournal(runtime).fence(fence), { recorded: true });
    await assert.rejects(rustPwaSendJournal(runtime).fence(fence), { retry: 'query_original' });
    const frame = { t: 'operation', id: pwaId, done: true, events: [] };
    await rustPwaSendJournal(runtime).finish({ id: reserved.id, device, frame,
      message: { t: 'sent', requestId: taskId, messageId: 'pwa-native-message' } });
    assert.equal((await fixture.call('get_task', { task_id: taskId })).task.native_ref.native_message_id, 'pwa-native-message');

    stopFusion(); stopFusion = null;
    stopPeer(); stopPeer = null;
    await fixture.restart();
    const recovered = await workspace.invoke(device, intent, () => true);
    assert.equal(recovered.body.operation.id, operationId);
    assert.equal(recovered.body.replayed, true);
    assert.equal(reads, 1);
    assert.deepEqual(await rustPwaSendJournal(runtime).replay({ device, pwa_id: pwaId }), frame);
    assert.equal((await rustPwaSendJournal(runtime).reserve(send)).replay, true);
    const { loadRustFusionSnapshot } = await import('../../server/core/fusion-store.mjs');
    const fusion = (await loadRustFusionSnapshot(runtime)).owners[device].runs.find(candidate => candidate.id === fusionId);
    assert.equal(fusion.revision, revision);
    assert.equal(fusion.title, 'Rust journal revision');
    const { loadRustPeerJobs } = await import('../../server/core/peer-ledger.mjs');
    assert.equal((await loadRustPeerJobs(runtime))[peerKey].threadId, 'peer-native-thread');
    assert.equal((await workspace.revoke(device, { originId, activationId: activation.id }, () => true)).activation.state, 'revoked');
    await fixture.restart();
    const restored = await workspace.snapshot(device, originId);
    assert.equal(restored.activations.find(row => row.id === activation.id).state, 'revoked');
    assert.equal((await loadRustFusionSnapshot(runtime)).owners[device].runs.find(candidate => candidate.id === fusionId).revision, revision);
    assert.equal((await loadRustPeerJobs(runtime))[peerKey].threadId, 'peer-native-thread');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(fixture.data, 'core.sqlite'), { readOnly: true });
    try {
      const key = createHash('sha256').update(JSON.stringify([device, fusionId])).digest('hex');
      assert.equal(db.prepare('SELECT payload FROM fusion_runs WHERE id=?').get(key), undefined);
      assert.equal(db.prepare("SELECT revision FROM documents WHERE collection='workbench-v2' AND key=?").get(key).revision, revision);
    } finally { db.close(); }
    assert.equal((await fixture.call('get_task', { task_id: taskId })).task.native_ref.native_message_id, 'pwa-native-message');
    assert.equal(await fixture.legacyUnchanged(), true);
    await fixture.restart();
    assert.deepEqual(await rustPwaSendJournal(runtime).replay({ device, pwa_id: pwaId }), frame);

  } finally {
    stopFusion?.();
    stopPeer?.();
    await fixture.close();
  }
});

test('Fusion observes a native PWA turn while a new dispatch still cannot claim that session', async () => {
  const fixture = await createFixture();
  const { rustPwaSendJournal } = await import('../../server/core/pwa-operations.mjs');
  const { listDevices, computerId } = await import('../../lib/auth.mjs');
  const device = listDevices()[0].id;
  const threadId = 'fusion-main-bound-native-thread';
  const taskId = randomUUID(), pwaId = randomUUID();
  try {
    const { id } = await rustPwaSendJournal({ request: (...args) => fixture.call(...args) }).reserve({
      device, pwa_id: pwaId, request_id: taskId, hash: 'e'.repeat(64), app: 'codex',
    });
    await rustPwaSendJournal({ request: (...args) => fixture.call(...args) }).fence({
      id, device, computer_id: computerId(), proof: { requestId: taskId },
      task: { device, task_id: taskId, operation_id: id, execution_source: 'pwa', state: 'SUBMITTING',
        app: 'codex', project: fixture.project, project_scope: fixture.project, thread_id: threadId,
        window_id: 'backend', native_request_id: taskId, prompt: 'one native send', when: 'idle' },
    });

    const bindingId = 'fusion-main-binding';
    const run = { id: 'observe-pwa', deviceId: device, computer: computerId(), revision: 1, main: { bindingId },
      bindings: [{ id: bindingId, role: 'main', app: 'codex', threadId }] };
    const { commitRustFusionRun, loadRustFusionSnapshot } = await import('../../server/core/fusion-store.mjs');
    const runtime = { request: (...args) => fixture.call(...args) };
    const commit = (attempt, revision = 1) => commitRustFusionRun(runtime,
      { ...run, revision, attempts: [attempt] }, run.id,
      [{ id: attempt.id, app: 'codex', threadId, occupies: true }]);
    const observed = { id: 'observed', kind: 'main', bindingId, origin: 'user', submission: 'accepted', acceptedAt: Date.now(),
      native: { threadId, turnId: 'native-turn', messageId: 'native-message' } };
    await assert.rejects(commit({ ...observed, native: { threadId, turnId: 'native-turn' } }), { code: 'native_session_claimed' });
    await assert.rejects(commit({ ...observed, origin: 'events' }), { code: 'native_session_claimed' });
    await assert.rejects(commit({ ...observed, bindingId: 'other-binding' }), { code: 'native_session_claimed' });
    assert.deepEqual(await commit(observed), { recorded: true });
    const capacity = await fixture.call('capacity_snapshot', { app: 'codex' });
    assert.equal(capacity.capacity[0].inUse, 1);
    await assert.rejects(commit({ ...observed, id: 'unrelated', kind: 'task' }, 2), { code: 'native_session_claimed' });
    const loaded = await loadRustFusionSnapshot(runtime);
    assert.deepEqual(loaded.owners[device].runs[0].attempts, [observed]);
  } finally {
    await fixture.close();
  }
});
