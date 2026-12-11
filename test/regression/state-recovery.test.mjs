import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

assert.equal(os.homedir(), process.env.RA_MCP_TEST_ROOT);
const { DATA_DIR } = await import('../../lib/auth.mjs');
const root = fs.mkdtempSync(path.join(os.homedir(), 'project-'));
const missingRoot = path.join(root, 'absent');
const cache = path.join(DATA_DIR, 'project-windows.json');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.writeFileSync(cache, JSON.stringify({ idleMinutes: 30, enabled: true,
  windows: { 'devin:closed': { app: 'devin', id: 'closed', root, closed: true } },
  sessions: {
    'devin:deleted': { id: 'deleted', workspace: root, ownerWindow: 'closed', running: true },
    'devin:missing': { id: 'missing', workspace: missingRoot, ownerWindow: 'closed', waiting: 'q:' },
    'devin:closed-ok': { id: 'closed-ok', workspace: root, ownerWindow: 'closed' },
  },
}));
const { FusionRuntime, FusionRunner } = await import('../../server/fusion/runner.mjs');
const { FusionState, fusionProject, newFusionRun } = await import('../../server/fusion/state.mjs');
const { FusionStore } = await import('../../server/core/fusion-store.mjs');
const { AGENT_REGISTRY } = await import('../../server/agents/registry.mjs');
const { overviewSnapshot } = await import('../../server/overview.mjs');
const { catalogSessions, reconcileSessionCatalog, storedProjectSession } = await import('../../server/project-windows.mjs');
const { rememberSessionStatuses, storedSessionStatus } = await import('../../lib/session-library.mjs');

const owner = 'state-recovery-fixture';
const workspace = fusionProject(root);

function persistRun(state, status, { project = workspace, pending = false } = {}) {
  const main = { app: 'agy', windowId: 'agy', model: 'fixture', effort: '' };
  const id = randomUUID();
  const run = newFusionRun(owner, project, main);
  run.main.bindingId = id;
  run.bindings = [{ id, role: 'main', app: 'agy', threadId: id, windowId: 'agy', project }];
  if (pending) run.attempts.push({ id: randomUUID(), app: 'agy', bindingId: id, kind: 'main', status: 'stopping',
    origin: 'user', submission: 'accepted', native: { threadId: id, turnId: 'native-turn', messageId: 'native-message' } });
  return state.create({ ...run, status });
}

function fixtureRuntime(state, observe) {
  return new FusionRuntime({ state, createRunner: (run, options) => new FusionRunner(run, {
    ...options, controller: { start: () => assert.fail('stale check must not start a controller') },
    agent: {
      async openBinding(_run, binding, args) {
        assert.equal(args.routingOnly, true);
        return { binding };
      },
      providerFor: () => ({ routingStatus: observe, cleanupState: () => assert.fail('no fallback for known routing status') }),
      async close() {},
    },
  }) });
}

test('Fusion reload settles idle waiting and stopping records without a native write', async t => {
  const store = new FusionStore(path.join(root, 'restart.json')), before = new FusionState({ store });
  before.initialize();
  const waiting = persistRun(before, 'waiting'), stopping = persistRun(before, 'stopping', { pending: true });
  const missing = persistRun(before, 'running', { project: fusionProject(missingRoot) });
  const after = new FusionState({ store }), reads = [];
  const runtime = fixtureRuntime(after, ({ binding }) => {
    reads.push(binding.threadId);
    return { busy: false, waiting: false };
  });
  t.after(() => runtime.stopReconciliation());
  await Promise.all(runtime.initialize());
  assert.deepEqual(reads.sort(), [waiting.main.bindingId, stopping.main.bindingId].sort());
  const disk = new FusionStore(store.file).load()[owner].runs;
  for (const run of [waiting, stopping, missing]) {
    const loaded = after.find(run.id);
    assert.equal(loaded.status, 'stopped');
    assert.equal(loaded.stopRequested, true);
    assert.equal(loaded.blockedReason, run === missing ? 'reconciled_workspace_missing' : 'reconciled_stale_after_restart');
    assert.equal(loaded.events.at(-1).type, 'status_reconciled');
    assert.equal(disk.find(row => row.id === run.id).status, 'stopped');
  }
  const [attempt] = after.find(stopping.id).attempts;
  assert.equal(attempt.status, 'unknown');
  assert.equal(attempt.native.turnId, 'native-turn');
});

test('resuming a work stopped by restart keeps sibling work stopped and UNKNOWN native evidence', async () => {
  const state = new FusionState({ store: new FusionStore(path.join(root, 'scoped-resume.json')) });
  state.initialize();
  const run = persistRun(state, 'stopped', { pending: true });
  const runner = new FusionRunner(run, { agent: {}, controller: {} });
  const attemptId = run.attempts[0].id;
  runner.commit(next => {
    next.stopRequested = true;
    next.blockedReason = 'operator_stop';
    next.works.push(...['requested', 'sibling'].map(id => ({
      id, status: 'stopped', project: workspace, plans: [], deliveries: [],
    })));
    next.attempts[0].status = 'unknown';
  });
  runner.recover = async () => {};
  await assert.rejects(runner.resume({ workId: 'requested' }), /fusion_stopped/);
  runner.commit(next => { next.blockedReason = 'reconciled_stale_after_restart'; });
  let recovered = 0;
  runner.recover = async () => { recovered++; };
  await runner.resume({ workId: 'requested' });
  assert.equal(recovered, 1);
  assert.equal(run.stopRequested, false);
  assert.deepEqual(run.works.map(work => work.status), ['running', 'stopped']);
  assert.equal(run.attempts[0].id, attemptId);
  assert.equal(run.attempts[0].status, 'unknown');
  assert.equal(run.attempts[0].native.turnId, 'native-turn');
});

test('periodic Fusion check preserves unavailable or busy runs and settles a later idle read', async t => {
  const state = new FusionState({ store: new FusionStore(path.join(root, 'periodic.json')) });
  let observation = null;
  const runtime = fixtureRuntime(state, () => observation ?? Promise.reject(Error('native unavailable')));
  t.after(() => runtime.stopReconciliation());
  runtime.initialize();
  const run = persistRun(state, 'stopping');
  await runtime.reconcileStaleRuns();
  assert.equal(run.status, 'stopping');
  observation = { busy: true, waiting: false };
  await runtime.reconcileStaleRuns();
  assert.equal(run.status, 'stopping');
  observation = { busy: false, waiting: true };
  await runtime.reconcileStaleRuns();
  assert.equal(run.status, 'stopping');
  const guarded = persistRun(state, 'waiting');
  runtime.runner(guarded).controller.context = { live: true };
  observation.waiting = false;
  await runtime.reconcileStaleRuns();
  assert.equal(run.status, 'stopped');
  assert.equal(run.blockedReason, 'reconciled_native_idle');
  assert.equal(guarded.status, 'waiting');
});

test('confirmed native idle wins over running and waiting caches on all backend routes', t => {
  for (const [app, windowId, transport, statusTransport] of [
    ['codex', 'backend', 'codex:app-server'], ['devin', 'backend', 'devin:acp'],
    ['cursor', 'backend', 'cursor:acp', 'cursor:acp'], ['agy', root, 'agy:acp', 'agy:acp'],
    ['claude', 'claude', 'claude:agent-sdk'], ['opencode', root, 'opencode:api'],
  ]) {
    const threadId = 'fixture-' + app;
    const run = { status: 'running', startedAt: Date.now() - 1000 };
    const { overview } = AGENT_REGISTRY[app];
    rememberSessionStatuses([{ app, threadId, windowId, statusTransport, busy: true, waiting: 'q:', run }]);
    let nativeKnown = false;
    if (overview.dormant) t.mock.method(overview, 'dormant', () => !nativeKnown);
    t.mock.method(overview, 'collect', ({ api }) => api.sessions.push({
      app, win: app, windowId, transport, threadId, workspace: root, projectId: app, run: nativeKnown ? run : null,
      busy: false, waiting: '', statusKnown: nativeKnown,
    }));
    const projected = () => overviewSnapshot(owner, { win: app, windowId, threadId }).sessions[0];
    assert.equal(projected().busy, false, app);
    assert.equal(projected().waiting, '', app);
    assert.equal(projected().statusKnown, false, app);
    nativeKnown = true;
    assert.equal(projected().run, null, app);
    assert.equal(storedSessionStatus(app, threadId, '', statusTransport).busy, false, app);
  }
});

test('project cache removes proven deletions and missing workspaces and retains closed-window history', () => {
  reconcileSessionCatalog('devin', { rows: [], removed: ['deleted'] });
  assert.equal(storedProjectSession('devin', 'deleted'), null);
  assert.deepEqual(catalogSessions('devin', [], 'backend').map(row => row.id), ['closed-ok']);
  const persisted = JSON.parse(fs.readFileSync(cache, 'utf8')).sessions;
  assert.deepEqual(Object.keys(persisted), ['devin:closed-ok']);
});
