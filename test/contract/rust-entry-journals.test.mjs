import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createFixture } from './rust-fixture.mjs';

test('Rust journals Fusion and signed PWA operations and exposes legacy Peer history read-only', { timeout: 15000 }, async () => {
  const fixture = await createFixture({ driverRequest({ method, params }) {
    assert.equal(method, 'driver_observe');
    const { task_id, operation_id, attempt_id, task } = params;
    return { task_id, operation_id, attempt_id, exact: true, thread_id: task.thread_id,
      native_request_id: task.native_request_id, native_message_id: task.native_message_id,
      state: 'COMPLETED', output: 'isolated signed PWA result' };
  } });
  const runtime = { request: fixture.call };
  const { rustPwaSendJournal } = await import('../../server/core/pwa-operations.mjs');
  const [{ listDevices, computerId }, { FusionStore, installRustFusionJournal }, { FusionState, newFusionRun, fusionProject }] = await Promise.all([
    import('../../lib/auth.mjs'), import('../../server/core/fusion-store.mjs'), import('../../server/fusion/state.mjs'),
  ]);
  const device = listDevices()[0].id, computer = computerId();
  const paired = (method, params) => fixture.call(method, params, 'pwa:' + device, 'paired-pwa');
  let stopFusion;
  try {
    for (const method of ['grant_activate','grant_reserve','grant_finish','operation_cas_external']) {
      await assert.rejects(fixture.call(method, { device, origin: 'a'.repeat(64), source: 'peer-native' }), /method_not_found/);
    }

    stopFusion = await installRustFusionJournal(runtime);
    const state = new FusionState({ store: new FusionStore() });
    state.initialize();
    const run = state.create(newFusionRun(device, fusionProject(fixture.project), { app: 'opencode', bindingId: '' }));
    await state.flush();
    state.commit(run, row => { row.title = 'Rust journal revision'; });
    await state.flush();
    const fusionId = run.id;

    state.commit(run, row => {
      row.agents.push({ id: 'worker', creations: [{ id: 'rust-fusion-native-creation',
        app: 'opencode', projectId: row.project.id, status: 'creating' }] });
    });
    await state.flush();
    // Fusion's worker holders contribute to their own pool and still lock the native session.
    const { capacity: [occupancy] } = await fixture.call('capacity_snapshot', { app: 'opencode', host_view: true });
    assert.equal(occupancy.inUse, 0);
    assert.equal(occupancy.fusionWorkers.inUse, 1);
    const claim = (request, thread) => fixture.call('dispatch_claim', { app: 'opencode', source: 'regular',
      action: 'reserve', waiter_id: request, client_request_id: request, native_ref: { thread_id: thread } });
    assert.equal((await claim('ordinary-allowed', 'independent-thread')).admitted, true);

    const revision = run.revision;
    const taskEventHead = await fixture.call('delivery_head');
    const pwaId = randomUUID(), taskId = randomUUID();
    const send = { device, pwa_id: pwaId, request_id: taskId, hash: 'd'.repeat(64), app: 'opencode' };
    const reserved = await rustPwaSendJournal(runtime).reserve(send);
    const task = { device, task_id: taskId, operation_id: reserved.id, execution_source: 'pwa', state: 'SUBMITTING',
      app: 'opencode', project: fixture.project, project_scope: fixture.project, thread_id: 'pwa-thread', window_id: '',
      transport: 'opencode:api', native_request_id: taskId, prompt: 'read only', when: 'idle' };
    const fence = { id: reserved.id, device, computer_id: computer, proof: { requestId: taskId }, task };
    assert.deepEqual(await rustPwaSendJournal(runtime).fence(fence), { recorded: true });
    await assert.rejects(rustPwaSendJournal(runtime).fence(fence), { retry: 'query_original' });
    const frame = { t: 'operation', id: pwaId, done: true, events: [] };
    await rustPwaSendJournal(runtime).finish({ id: reserved.id, device, frame,
      message: { t: 'sent', requestId: taskId, messageId: 'pwa-native-message' } });
    assert.equal((await paired('get_task', { task_id: taskId })).task.native_ref.native_message_id, 'pwa-native-message');
    const lifecycle = async () => (await fixture.call('delivery_list', { hub: true, after: taskEventHead })).events
      .filter(event => event.taskId === taskId);
    const beforeRestart = await lifecycle();
    assert.deepEqual(beforeRestart.slice(0, 2).map(event => event.name), ['task.submitting','task.acknowledged']);

    stopFusion(); stopFusion = null;
    await fixture.restart();
    assert.deepEqual((await lifecycle()).slice(0, beforeRestart.length), beforeRestart);
    assert.deepEqual(await rustPwaSendJournal(runtime).replay({ device, pwa_id: pwaId }), frame);
    assert.equal((await rustPwaSendJournal(runtime).reserve(send)).replay, true);
    const { loadRustFusionSnapshot } = await import('../../server/core/fusion-store.mjs');
    const fusion = (await loadRustFusionSnapshot(runtime)).owners[device].runs.find(candidate => candidate.id === fusionId);
    assert.equal(fusion.revision, revision);
    assert.equal(fusion.title, 'Rust journal revision');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(fixture.data, 'core.sqlite'), { readOnly: true });
    try {
      const key = createHash('sha256').update(JSON.stringify([device, fusionId])).digest('hex');
      assert.equal(db.prepare('SELECT payload FROM fusion_runs WHERE id=?').get(key), undefined);
      assert.equal(db.prepare("SELECT revision FROM documents WHERE collection='workbench-v2' AND key=?").get(key).revision, revision);
    } finally { db.close(); }
    assert.equal((await paired('get_task', { task_id: taskId })).task.native_ref.native_message_id, 'pwa-native-message');
    const status = await paired('operation_status', { action: 'send_message', client_request_id: pwaId, mcp_v3: true });
    assert.equal(status.operation.id, reserved.id);
    await assert.rejects(fixture.call('operation_status', { action: 'send_message', client_request_id: pwaId }),
      { code: 'operation_not_found' });
    const canonicalKey = randomUUID(), canonicalId = randomUUID();
    const digest = createHash('sha256').update(JSON.stringify([
      'remote-agent-mcp-operation-v2', 'pwa:' + device, device, 'send_message', canonicalKey,
    ])).digest('hex');
    await fixture.call('host_journal_binding', { id: digest, record: { id: canonicalId, fingerprint: 'f'.repeat(64) } });
    const collision = await rustPwaSendJournal(runtime).reserve({ ...send, pwa_id: canonicalKey });
    assert.deepEqual(collision, { id: canonicalId, conflict: true });
    assert.equal(await fixture.legacyUnchanged(), true);
    await fixture.restart();
    assert.deepEqual(await rustPwaSendJournal(runtime).replay({ device, pwa_id: pwaId }), frame);

  } finally {
    stopFusion?.();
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


test('Fusion transitions share the Core Outbox transaction and survive restart and retry', async () => {
  const fixture = await createFixture();
  try {
    const { taskEventId } = await import('../../server/core/task-events.mjs');
    const owner = 'fusion-fixture-owner', key = 'fusion-fixture-key', id = 'fusion-fixture-run';
    const project = { id: 'project', root: fixture.project };
    const document = { id, deviceId: owner, externalAuthority: { hub_event_owner: 'original-principal' },
      works: [{ id: 'work', project }], bindings: [{ id: 'binding', app: 'opencode', project, threadId: 'thread' }],
      attempts: [{ id: 'attempt', kind: 'task', taskId: 'task', workId: 'work', bindingId: 'binding',
        app: 'opencode', native: { threadId: 'thread', turnId: 'turn' } }] };
    const commit = (revision, saved, bindings = document.bindings) => fixture.call('document_commit', { collection: 'workbench-v2', key, owner,
      current: id, legacy_id: id, revision, identity: { id, deviceId: owner },
      document: { ...document, revision, bindings, attempts: [{ ...document.attempts[0], outboundEvent: saved }] } });
    const a = { type: 'approval_required', state: 'waiting_approval', occurrence: ['turn', 'approval'], at: 1000 };
    const b = { type: 'completed', state: 'completed', occurrence: 'turn', at: 2000, deliveries: {} };
    const head = await fixture.call('delivery_head');
    await commit(1, a);
    const first = await fixture.call('delivery_list', { hub: true, after: head });
    assert.equal(first.events.length, 1);
    assert.equal(first.events[0].hub_event_owner, 'original-principal');
    assert.equal(taskEventId(first.events[0]), taskEventId({ owner, source: 'fusion', taskId: 'task',
      runId: id, attemptId: 'attempt', name: 'task.approval_required', occurrence: a.occurrence }));
    await assert.rejects(commit(3, b), /document_revision_conflict/);
    assert.equal(await fixture.call('delivery_head'), first.cursor);
    await commit(2, b);
    await commit(2, b);
    await fixture.restart();
    const replay = await fixture.call('delivery_list', { hub: true, after: head });
    assert.deepEqual(replay.events.map(e => [e.name, e.hub_event_owner]), [
      ['task.approval_required', 'original-principal'], ['task.completed', 'original-principal'] ]);
    const resumed = await fixture.call('delivery_list', { hub: true, after: first.cursor });
    assert.equal(resumed.events.length, 1);
    assert.equal(resumed.events[0].name, 'task.completed');
    assert.equal((await fixture.call('delivery_list', { hub: true, after: replay.cursor })).events.length, 0);
    assert.equal((await fixture.call('delivery_list', { after: head })).events.length, 0);
    // A legacy remote binding is an object, not a boolean. The target's own
    // execution is authoritative: do not emit a second locally attributed event.
    await commit(3, { ...b, occurrence: 'remote', at: 3000 },
      [{ ...document.bindings[0], remote: { target: 'remote-node', workspace: 'old-workspace' } }]);
    assert.equal(await fixture.call('delivery_head'), replay.cursor);
  } finally { await fixture.close(); }
});

test('Fusion owner-scoped main terminal sends the matching delivery summary in the Hub outbox', async () => {
  const fixture = await createFixture();
  try {
    const id = 'channel-run', owner = 'channel-owner', attempt = 'channel-attempt';
    const project = { id: 'project', root: fixture.project };
    const native = { threadId: 'channel-thread', turnId: 'channel-turn', messageId: 'channel-message' };
    const document = { id, deviceId: owner, projectScoped: true, externalAuthority: { hub_event_owner: 'source-principal' },
      works: [{ id: 'work', project, deliveries: [
        { mainAttemptId: 'previous', summary: 'previous delivery' }, { mainAttemptId: attempt, summary: 'matching delivery' },
      ] }],
      bindings: [{ id: 'binding', role: 'main', app: 'codex', project, threadId: native.threadId }],
      attempts: [{ id: attempt, kind: 'main', workId: 'work', bindingId: 'binding', app: 'codex',
        externalRequestId: 'original-request', endedAt: Date.now(), native,
        nativeTerminal: { native, completed: true, stopped: false, error: '' }, result: { text: 'native completion text' } }],
    };
    await fixture.call('document_commit', { collection: 'workbench-v2', key: 'channel-key', owner,
      current: id, legacy_id: id, revision: 1, identity: { id, deviceId: owner }, document });
    const { events } = await fixture.call('delivery_list', { hub: true });
    const event = events.find(row => row.name === 'fusion.main_terminal');
    assert.equal(event.hub_event_owner, 'source-principal');
    assert.equal(event.channel_result, 'matching delivery');
  } finally { await fixture.close(); }
});

test('a batch review emits one owner-scoped main terminal even for a failed worker outcome', async () => {
  const fixture = await createFixture();
  try {
    const id = 'batch-run', owner = 'batch-owner', project = { id: 'project', root: fixture.project };
    const native = { threadId: 'main', turnId: 'review', messageId: 'message' };
    const data = { workId: 'work', taskId: 'task', attemptId: 'worker' };
    const result = { id: 'result:worker', type: 'task_result', deliveredTo: native.turnId, data };
    const worker = { id: data.attemptId, taskId: data.taskId, workId: data.workId, kind: 'task',
      status: 'failed', endedAt: Date.now(), batchId: 'batch' };
    const review = { id: 'review-attempt', kind: 'main', origin: 'events', workId: '', batchReview: true,
      eventIds: [result.id], bindingId: 'binding', app: 'codex', endedAt: Date.now(), native,
      nativeTerminal: { native, completed: true, stopped: false, error: '' }, result: { text: 'Reported solver failure' } };
    const receipt = { run_id: id, work_id: data.workId, batch_id: worker.batchId, attempts: [data] };
    const document = { id, deviceId: owner, projectScoped: true, externalAuthority: { hub_event_owner: 'source-principal' },
      works: [{ id: data.workId, project, initialBatch: { requestId: 'real-request', receipt } }, { id: 'other', project }],
      bindings: [{ id: 'binding', role: 'main', app: 'codex', project, threadId: native.threadId }],
      events: [result, { ...result, id: 'other-event', data: { ...data, workId: 'other' } }],
      attempts: [worker, review, { ...review, id: 'legacy', batchReview: undefined },
        { ...review, id: 'ambiguous', eventIds: [result.id, 'other-event'] },
        { ...review, id: 'mismatch', nativeTerminal: { ...review.nativeTerminal, native: { ...native, turnId: 'different' } } },
        { ...review, id: 'wrong-work', workExecutions: [{ workId: 'other' }] }],
    };
    const commit = revision => fixture.call('document_commit', { collection: 'workbench-v2', key: id, owner,
      current: id, legacy_id: id, revision, identity: { id, deviceId: owner }, document });
    const head = await fixture.call('delivery_head');
    receipt.batch_id = 'unrelated';
    await commit(1);
    assert.equal(await fixture.call('delivery_head'), head);
    receipt.batch_id = worker.batchId;
    await commit(2);
    await commit(3);
    const { events } = await fixture.call('delivery_list', { hub: true, after: head });
    assert.deepEqual(events.map(e => [e.name, e.hub_event_owner, e.taskId, e.runId, e.attemptId, e.state, e.channel_result]),
      [['fusion.main_terminal', 'source-principal', 'work', id, review.id, 'completed', 'Reported solver failure']]);
    assert.deepEqual((await fixture.call('delivery_list', { after: head })).events, []);
  } finally { await fixture.close(); }
});
