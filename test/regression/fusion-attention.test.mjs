import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fusionAgy } from '../../server/drivers/agy/fusion.mjs';
import { agy } from '../../server/drivers/agy/state.mjs';
import { agyBinding } from '../../server/drivers/agy/driver.mjs';
import { agyDesktop } from '../../server/drivers/agy/desktop/runtime.mjs';
import { agyOverview } from '../../server/drivers/agy/overview.mjs';
import { claudeOverviewHooks } from '../../server/drivers/claude/overview.mjs';
import { claudeCode } from '../../server/drivers/claude/state.mjs';
import { fusionState, fusionProject, newFusionRun } from '../../server/fusion/state.mjs';
import { readFusion, submitFusion, updateFusion } from '../../server/fusion/mcp-host.mjs';
import { fusionControllerView } from '../../server/fusion/presenter.mjs';
import { applyFusionControl } from '../../server/fusion/control.mjs';
import { FusionRunner } from '../../server/fusion/runner.mjs';
import { fusionTargets } from '../../server/project-windows.mjs';

assert.equal(os.homedir(), process.env.RA_MCP_TEST_ROOT);
const root = fs.mkdtempSync(path.join(os.homedir(), 'fusion-attention-'));
const project = fusionProject(root), thread = 'synthetic-agy-controller';
const noop = () => {};
fusionState.initialize();

function workspace(fields = {}, app = 'agy', threadId = thread) {
  const main = { app, windowId: app, model: 'default', effort: '' };
  const bindingId = randomUUID();
  const run = fusionState.create({ ...newFusionRun('fixture-owner', project, main),
    main: { ...main, bindingId }, bindings: [{ id: bindingId, role: 'main', app, threadId, windowId: app, project }],
    ...fields });
  const runner = new FusionRunner(run, { agent: { providerFor: () => fusionAgy } });
  runner.wake = noop;
  return { run, runner };
}

const agyRef = agyBinding('fusion:fixture-main', root, thread, 'fusion');
const context = { app: 'agy', native: { threadId: thread }, ref: agyRef };

test('agy unknown turns from a PWA device settle the exact Fusion attempt with the native error', async t => {
  const { run, runner } = workspace();
  runner.controller.context = context;
  const turn = { requestId: 'fixture-user-message', receiptTurnId: 'fixture-native-turn', accepted: true,
    binding: agyBinding('phone-fixture', root, thread, 'pwa'), pending: new Map(), state: 'running',
    user: 'synthetic prompt', output: '', acceptance: { resolve: noop }, completion: { resolve: noop } };
  agy.turns.set(turn.requestId, turn);
  agy.active.set(thread, turn);
  t.after(() => { agy.turns.delete(turn.requestId); agy.active.delete(thread); });
  await runner.controller.read(context);
  assert.equal(run.attempts[0].status, 'running');
  assert.equal(run.attempts[0].native.turnId, turn.receiptTurnId);
  assert.equal(fusionControllerView(run).overview.state, 'run');

  agy.finish(turn, 'unknown', 'agy_connection_closed');
  const receipt = await fusionAgy.readTurn(null, context, { id: turn.requestId, turnId: turn.receiptTurnId });
  assert.equal(receipt.ended, true);
  assert.equal(receipt.completed, false);
  assert.equal(receipt.state, 'unknown');
  assert.equal(receipt.error, 'agy_connection_closed');
  const wrongProject = { ...context, ref: { ...agyRef, projectPath: root + '/elsewhere' } };
  assert.equal((await fusionAgy.readTurn(null, wrongProject, { id: turn.requestId, turnId: turn.receiptTurnId })).ended, undefined);
  await runner.controller.read(context);
  assert.equal(run.attempts[0].status, 'failed');
  assert.equal(run.attempts[0].result.error, 'agy_connection_closed');
  assert.equal(fusionControllerView(run).overview.state, 'err');
});

test('an idle agy driver can settle only the exact accepted attempt whose turn was lost', async () => {
  const { run, runner } = workspace({ status: 'running' });
  runner.controller.context = context;
  const native = { threadId: thread, turnId: 'lost-turn', messageId: 'lost-message' };
  runner.commit(next => next.attempts.push({ id: 'lost-attempt', app: 'agy', bindingId: next.main.bindingId, kind: 'main',
    origin: 'user', status: 'running', native, acceptedAt: Date.now(), submission: 'accepted' }));
  const unrelated = { binding: agyRef, requestId: 'new-message', receiptTurnId: 'new-turn', state: 'running', accepted: true };
  agy.active.set(thread, unrelated);
  try {
    const result = await fusionAgy.readTurn(null, context, { id: native.messageId, turnId: native.turnId });
    assert.equal(result.ended, undefined);
  } finally { agy.active.delete(thread); }
  await runner.controller.read(context);
  assert.equal(run.attempts[0].status, 'failed');
  assert.equal(run.attempts[0].result.error, 'agy_native_turn_not_retained');
  assert.equal(run.attempts[0].native.messageId, native.messageId);
});

test('agy and Claude ordinary overview exclude Fusion sessions and keep their main explicitly addressable', async t => {
  const claudeThread = 'synthetic-claude-controller', agyWorker = 'synthetic-agy-worker';
  const { runner } = workspace();
  runner.commit(next => next.bindings.push({ id: randomUUID(), role: 'worker', app: 'agy', project, threadId: agyWorker }));
  workspace({}, 'claude', claudeThread);
  t.mock.method(agy, 'list', async () => [thread, agyWorker, 'agy-normal'].map(sessionId => ({ cwd: root, sessionId })));
  t.mock.method(agyDesktop, 'run', async () => ({ projects: [], rows: [] }));
  t.mock.method(claudeCode, 'catalog', async () => [claudeThread, 'claude-normal'].map(sessionId => ({ cwd: root, sessionId,
    lastModified: Date.now(), fileSize: 20 * 1024 * 1024 })));
  await Promise.all([agyOverview.refresh(), claudeOverviewHooks.refresh()]);
  const excluded = fusionTargets();
  for (const [driver, normal, main] of [[agyOverview, 'agy-normal', thread], [claudeOverviewHooks, 'claude-normal', claudeThread]]) {
    const api = { windows: [], sessions: [] };
    driver.collect({ headless: true, excluded, api });
    assert.deepEqual(api.sessions.map(row => row.threadId), [normal]);
    api.sessions.length = 0;
    driver.collect({ headless: true, excluded, selectedThread: main, api });
    assert.deepEqual(api.sessions.map(row => row.threadId), [main]);
  }
});

const work = id => ({ id, title: 'Work ' + id, project, status: 'awaiting_user', planId: id + '-plan',
  plans: [{ id: id + '-plan', confirmed: false, requiresConfirmation: true }], deliveries: [] });
const question = id => ({ id: id + '-question', workId: id, text: 'Continue?', taskId: '' });

test('stopped and inactive Fusion work ignores legacy pending plans and questions', () => {
  const { run, runner } = workspace({ status: 'running', works: ['stopping','stopped','done','completed','cancelled','failed']
    .map(status => ({ ...work(status), status })), questions: ['stopping','stopped','done','completed','cancelled','failed'].map(question) });
  assert.deepEqual(fusionControllerView(run).overview.attention, []);
  runner.commit(next => { next.works[0].status = 'awaiting_user'; next.status = 'stopped'; });
  const view = fusionControllerView(run);
  assert.equal(view.overview.state, 'err');
  assert.deepEqual(view.overview.attention, []);
});

test('Fusion confirmation or rejection resumes only after the last pending plan is resolved', () => {
  const { run, runner } = workspace({ status: 'awaiting_user', works: [work('one'), work('two')] });
  assert.equal(fusionControllerView(run).overview.state, 'wait');
  runner.confirm('one-plan');
  assert.equal(run.works[0].status, 'running');
  assert.equal(run.status, 'awaiting_user');
  runner.confirm('two-plan', 'reject');
  assert.equal(run.works[1].plans[0].decision, 'reject');
  assert.equal(run.status, 'running');
  assert.notEqual(fusionControllerView(run).overview.state, 'wait');
});

test('stopping one work keeps other prompts, and stopping the whole Fusion workspace closes the remaining prompts', async () => {
  const { run, runner } = workspace({ status: 'awaiting_user', works: [work('one'), work('two')],
    questions: [question('one'), question('two'), { ...question('history'), answeredAt: 1 }] });
  await runner.stop({ workId: 'one' });
  assert.equal(run.works[0].status, 'stopped');
  assert.equal(run.works[0].planId, '');
  assert.deepEqual(fusionControllerView(run).overview.attention.map(row => row.workId), ['two','two']);
  await runner.stop();
  assert.equal(run.status, 'stopped');
  assert.equal(run.works[1].planId, '');
  assert.deepEqual(run.questions.map(row => row.id), ['history-question']);
  assert.equal(fusionControllerView(run).overview.state, 'err');
});

test('delivery settles work before the main turn closes without concealing concurrent work', async () => {
  for (const status of ['completed','failed']) {
    const id = randomUUID(), attempt = randomUUID(), other = randomUUID();
    const { run, runner } = workspace({ projectScoped: true, status: 'running',
      works: [{ id, status, title: id, plans: [], deliveries: [{ mainAttemptId: attempt, summary: 'verified',
        ...(status === 'failed' && { outcome: 'failed' }) }] }],
      attempts: [{ id: attempt, kind: 'main', app: 'agy', workId: id, status: 'running', submission: 'accepted' }],
    }, 'agy', randomUUID());
    const read = work_id => readFusion({ id: 'fixture-owner' }, { run_id: run.id, work_id });
    const delivered = await read(id);
    assert.equal(delivered.status, status);
    assert.equal(delivered.run_status, 'waiting');
    assert.equal((await read()).status, 'waiting');
    assert.deepEqual(delivered.main_activity, []);
    assert.deepEqual(delivered.native_finishing, [attempt]);
    assert.equal(delivered.next_call, undefined);
    assert.equal(run.attempts[0].status, 'running');
    runner.commit(next => {
      next.works.push({ id: other, title: other, plans: [], deliveries: [], status: 'running' });
      next.attempts[0].workExecutions = [{ workId: other }];
    });
    assert.equal((await read(id)).run_status, 'running');
    assert.equal((await read(other)).main_activity[0].attempt_id, attempt);
  }
});

test('a different main attempt in the same run cannot turn a delivered work into a reconcile request', async () => {
  const a = randomUUID(), b = randomUUID(), c = randomUUID(), attempt = randomUUID();
  const { run } = workspace({ projectScoped: true, status: 'waiting',
    works: [a, b, c].map(id => ({ id, status: id === a ? 'completed' : 'running', title: id, plans: [], deliveries: [] })),
    attempts: [{ id: attempt, kind: 'main', app: 'agy', workId: b, workExecutions: [{ workId: c }],
      status: 'unknown', submission: 'accepted', native: { turnId: 'other-work' } }],
  }, 'agy', randomUUID());
  const read = work_id => readFusion({ id: 'fixture-owner' }, { run_id: run.id, work_id });
  const delivered = await read(a);
  assert.equal(delivered.run_status, 'waiting');
  assert.equal(delivered.work_id, a);
  assert.equal(delivered.work_status, 'completed');
  assert.equal(delivered.work_phase, 'delivered');
  assert.deepEqual(delivered.main_activity, []);
  assert.equal(delivered.next_call, undefined);
  for (const id of [b, c]) {
    const pending = await read(id);
    assert.equal(pending.work_phase, 'blocked');
    assert.equal(pending.main_activity[0].attempt_id, attempt);
    assert.equal(pending.main_activity[0].work_id, id);
    assert.equal(pending.next_call.arguments.params.op, 'reconcile');
  }
});

test('a pre-submission authorization failure identifies the same work and expires after a new attempt', async () => {
  const reason = 'durable_dispatch_not_authorized';
  const eligible = { ...work('auth-blocked'), status: 'running' };
  const other = { ...work('other'), status: 'running' };
  const { run, runner } = workspace({ projectScoped: true, status: 'blocked', blockedReason: reason,
    works: [eligible, other] }, 'agy', 'auth-fixture-controller');
  runner.commit(next => next.attempts.push({ id: 'pre-submit', kind: 'main', app: 'agy', status: 'failed',
    submission: 'not_submitted', endedAt: Date.now(), error: reason, workId: eligible.id,
    bindingId: next.main.bindingId }));
  const observe = work_id => readFusion({ id: 'fixture-owner' }, { run_id: run.id, work_id });
  const blocked = await observe(eligible.id);
  assert.equal(blocked.recovery.work_id, eligible.id);
  assert.equal(blocked.recovery.attempt_id, 'pre-submit');
  assert.equal(blocked.recovery.action, 'fusion_submit');
  assert.equal(blocked.recovery.requires_new_authorized_request, true);
  assert.equal(blocked.next_call, undefined);
  assert.equal((await observe(other.id)).recovery, undefined);
  runner.commit(next => next.attempts.push({ id: 'later', kind: 'main', app: 'agy', status: 'queued',
    submission: 'not_submitted', workId: eligible.id, bindingId: next.main.bindingId }));
  assert.equal((await observe(eligible.id)).recovery, undefined);
});

test('restart and work projection preserve a definitive unsent main refusal', async () => {
  const reason = 'durable_dispatch_not_authorized';
  const w = { ...work('restart-refusal'), status: 'running',
    plans: [{ id: 'restart-refusal-plan', confirmed: true, requiresConfirmation: false }] };
  const { run, runner } = workspace({ projectScoped: true, status: 'recovering', works: [w] }, 'agy', 'restart-auth-fixture');
  runner.controller.start = async () => {};
  runner.commit(next => next.attempts.push({ id: 'original-refusal', kind: 'main', app: 'agy', status: 'failed',
    submission: 'not_submitted', endedAt: Date.now(), error: reason, workId: w.id, bindingId: next.main.bindingId }));
  await runner.restore();
  assert.equal(run.status, 'blocked');
  assert.equal(run.blockedReason, reason);
  const read = () => readFusion({ id: 'fixture-owner' }, { run_id: run.id, work_id: w.id });
  runner.commit(next => Object.assign(next, { status: 'waiting', blockedReason: '' }));
  const legacy = await read();
  assert.equal(legacy.work_phase, 'blocked');
  assert.equal(legacy.work_blocked_reason, reason);
  assert.equal(legacy.recovery.attempt_id, 'original-refusal');
  runner.commit(next => next.attempts.push({ id: 'accepted-followup', kind: 'main', app: 'agy', status: 'running',
    submission: 'accepted', acceptedAt: Date.now(), workId: w.id, bindingId: next.main.bindingId }));
  assert.equal((await read()).recovery, undefined);
  assert.equal((await read()).work_blocked_reason, undefined);
});

test('batch rejects the exact peer grant before allocating a run', async () => {
  const device = { id: 'fixture-owner' };
  const before = fusionState.owner(device.id).runs.length;
  await assert.rejects(submitFusion(device, { project_path: root, prompt: 'fixture', operation_id: randomUUID(),
    batch: { tasks: [{ goal: 'fixture', peerGrants: { '9c2edc937b8afeb7': { access: 'write', paths: ['/tmp'] } } }] } },
  { fusionAuthority: () => ({ principal_id: 'fixture-controller' }) }), error =>
    error.message === 'fusion_invalid_peer_grant' && error.fusionReceipt.validation.field === 'batch.tasks[0].peerGrants');
  assert.equal(fusionState.owner(device.id).runs.length, before);
});

test('bound model mismatch and stop text report exact recovery without a mutation', async () => {
  const device = { id: 'fixture-owner' };
  const authority = { principal_id: 'fixture-controller' };
  const { run } = workspace({ projectScoped: true, externalAuthority: authority }, 'agy', 'model-contract-fixture');
  const revision = run.revision;
  await assert.rejects(submitFusion(device, { run_id: run.id, prompt: 'fixture', model: 'different-model' },
    { fusionAuthority: () => authority, authorized: () => true }), error =>
    error.message === 'fusion_target_conflict' && error.fusionReceipt.run_id === run.id
    && error.fusionReceipt.validation.expected.configured === run.main.model
    && error.fusionReceipt.next_call.arguments.params.thread_id === 'model-contract-fixture');
  await assert.rejects(updateFusion(device, { run_id: run.id, op: 'stop', text: 'wrong field' }, {}), error =>
    error.message === 'fusion_invalid_update' && error.fusionReceipt.validation.field === 'text'
    && error.fusionReceipt.next_call.arguments.params.run_id === run.id);
  assert.equal(run.revision, revision);
});


async function negativeReview() {
  const w = work(randomUUID());
  w.status = 'running';
  w.plans[0].confirmed = true;
  const { run, runner } = workspace({ projectScoped: true, works: [w], status: 'waiting' }, 'agy', randomUUID());
  const native = { threadId: run.bindings[0].threadId, turnId: randomUUID(), requestId: randomUUID(), messageId: randomUUID() };
  const tid = randomUUID(), aid = randomUUID();
  runner.commit(next => {
    next.tasks.push({ id: tid, workId: w.id, workerId: 'w', attemptIds: [aid], assignmentIds: [], goal: 'fixture',
      required: true, status: 'retryable', inputs: [], reviews: [], dependsOn: [] });
    next.attempts.push({ id: aid, kind: 'task', taskId: tid, workId: w.id, app: 'agy', status: 'failed', endedAt: Date.now(),
      workerReport: { source: 'worker', dispatch_id: aid, task_id: tid, status: 'failed', summary: 'solver exit 2' },
      nativeTerminal: { completed: true, error: '', stopped: false }, result: { completed: false, text: 'fail', error: 'solver exit 2' } });
    next.events.push({ id: randomUUID(), type: 'task_result', data: { taskId: tid, workId: w.id, attemptId: aid },
      deliveredTo: '', at: Date.now() });
  });
  runner.controller.idle = async () => true;
  runner.schedule = noop;
  await runner.reviewResults();
  assert.equal(run.attempts.at(-1).batchReview, true);
  runner.commit(next => Object.assign(next.attempts.at(-1), { acceptedAt: Date.now(), native, submission: 'accepted', status: 'running' }));
  const scope = { run_id: run.id, work_id: w.id }, device = { id: 'fixture-owner' };
  const end = () => runner.mainEnded(run.attempts.at(-1).id, { completed: true, text: 'negative conclusion' });
  return { run, runner, scope, device, aid, native, end };
}

test('a negative worker report closes its reviewed work and wakes scoped readers without accepting the task', async () => {
  const { run, scope, device, end } = await negativeReview();
  const pending = readFusion(device, { ...scope, wait_ms: 25000 }, AbortSignal.timeout(1500));
  await end();
  const result = await pending;
  assert.equal(result.status, 'failed');
  assert.equal(result.work_phase, 'delivered');
  assert.equal(result.works[0].delivery.outcome, 'failed');
  assert.equal(result.next_call, undefined);
  assert.equal(run.tasks[0].status, 'failed');
  assert.equal(run.tasks[0].reviews.length, 0);
  assert.equal(run.works[0].deliveries[0].evidence[0].attemptId, run.attempts[0].id);
});

test('a new goal on the same work does not inherit a previously delivered failure', async () => {
  const { run, runner, scope, end } = await negativeReview();
  await end();
  assert.equal(run.works[0].deliveries[0].evidence[0].retryable, true);
  const next = await runner.submitGoal({ workId: scope.work_id, prompt: 'summarize the completed trial', requestId: randomUUID() });
  const native = { threadId: run.bindings[0].threadId, turnId: randomUUID(), messageId: randomUUID(), requestId: randomUUID() };
  runner.commit(state => Object.assign(state.attempts.at(-1), { native, acceptedAt: Date.now(), status: 'running' }));
  applyFusionControl(run, { action: 'deliver', workId: scope.work_id, summary: 'summary delivered' }, native);
  await runner.mainEnded(next.attempt_id, { completed: true, text: 'summary delivered' });
  assert.equal(run.works[0].status, 'completed');
  assert.equal(run.tasks[0].status, 'failed');
  assert.deepEqual(run.works[0].deliveries.map(row => row.outcome), ['failed', undefined]);
});

test('a pending question, mismatched report or unknown attempt prevents inferred closure', async () => {
  for (const mutate of [
    next => next.questions.push({ id: randomUUID(), workId: next.works[0].id, text: 'confirm?' }),
    next => { next.attempts[0].workerReport.dispatch_id = randomUUID(); },
    next => next.attempts.push({ id: randomUUID(), kind: 'task', workId: next.works[0].id, status: 'unknown' }),
    next => { next.attempts[0].nativeTerminal.stopped = true; },
  ]) {
    const { run, runner, end } = await negativeReview();
    runner.commit(mutate);
    await end();
    assert.equal(run.works[0].deliveries.length, 0);
  }
});

test('explicit negative delivery records a failure and never a successful review', async () => {
  const { run, scope, aid, native, end } = await negativeReview();
  applyFusionControl(run, { action: 'deliver', workId: scope.work_id, summary: 'negative conclusion',
    conclusions: [{ attemptId: aid, summary: 'solver exit 2' }] }, native);
  await end();
  assert.equal(run.works[0].deliveries.length, 1);
  assert.equal(run.works[0].status, 'failed');
  assert.equal(run.tasks[0].reviews.length, 0);
});

test('historical negative reports reconcile once by identity, without resubmission or guessing from fallback', async () => {
  const { run, runner, scope, device, end } = await negativeReview();
  runner.commit(next => { next.attempts[0].workerReport.source = 'fallback'; });
  await end();
  const missing = await readFusion(device, scope);
  assert.equal(missing.work_phase, 'delivery_missing');
  assert.equal(missing.next_call, undefined);
  runner.commit(next => { next.attempts[0].workerReport.source = 'worker'; });
  const repair = await readFusion(device, scope);
  assert.equal(repair.recovery.reason, 'worker_failure_reported');
  for (let i = 0; i < 2; i++) {
    const checked = await updateFusion(device, repair.next_call.arguments.params, {});
    assert.equal(checked.work_phase, 'delivered');
    assert.equal(checked.status, 'failed');
  }
  assert.equal(run.attempts.length, 2);
  assert.equal(run.works[0].deliveries.length, 1);
});

test('native completion without deliver wakes a scoped reader and preserves the original result through reconcile', async () => {
  const w = { ...work(randomUUID()), status: 'running', plans: [], deliveries: [{ summary: 'old delivery' }] };
  const device = { id: 'fixture-owner' };
  const { run, runner } = workspace({ projectScoped: true, status: 'waiting', works: [w] }, 'agy', randomUUID());
  const scope = { run_id: run.id, work_id: w.id };
  const result = { completed: true, text: 'latest result' };
  runner.commit(next => next.attempts.push({ id: randomUUID(), kind: 'main', workId: w.id, app: 'agy', status: 'running' }));
  const pending = readFusion(device, { ...scope, wait_ms: 25000 }, AbortSignal.timeout(1500));
  runner.commit(next => Object.assign(next.attempts.at(-1), { result, endedAt: Date.now(), status: 'ended' }));
  const observed = await pending;
  assert.equal(observed.status, 'awaiting_delivery');
  assert.equal(observed.work_phase, 'delivery_missing');
  assert.equal(observed.run_status, 'waiting');
  assert.equal(observed.next_call, undefined);
  assert.equal(observed.works[0].main_result.output, result.text);
  assert.equal(observed.works[0].delivery, undefined);
  assert.equal(observed.works[0].previous_delivery.summary, 'old delivery');
  const checked = await updateFusion(device, { ...scope, op: 'reconcile' }, {});
  assert.equal(checked.recovery.reason, 'main_ended_without_delivery');
  assert.equal(checked.works[0].main_result.output, result.text);
  runner.commit(next => { next.attempts.at(-1).result.text = 'x'.repeat(2400); });
  const more = await readFusion(device, scope);
  assert.equal(more.works[0].main_result.truncated, true);
  assert.equal(more.next_call.arguments.params.detail, true);
  const full = await readFusion(device, more.next_call.arguments.params);
  assert.equal(full.works[0].main_result.output.length, 2400);
  assert.equal(full.next_call, undefined);
  const stopped = await updateFusion(device, { ...scope, op: 'stop' }, {});
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.run_status, 'waiting');
  assert.equal(stopped.next_call, undefined);
  assert.equal((await readFusion(device, scope)).status, 'stopped');
});

test('Fusion status distinguishes host worker occupancy from caller-visible runs without leaking other bindings', async () => {
  const device = { id: 'fixture-owner' };
  const w = { ...work(randomUUID()), status: 'running', plans: [] };
  const id = randomUUID(), taskId = randomUUID(), principal = randomUUID();
  const { run } = workspace({ projectScoped: true, status: 'waiting', externalAuthority: {principal_id:principal},
    works:[w], tasks:[{id:taskId, workId:w.id, status:'running', dependsOn:[], inputs:[], reviews:[], attemptIds:[id]}],
    attempts:[{id, taskId, app:'agy', workId:w.id, kind:'task', status:'running'}] }, 'agy', randomUUID());
  const slots = async () => [{ app:'agy', fusion_workers:{in_use:1,remaining_slots:2} }];
  const hidden = await readFusion(device, {}, undefined, randomUUID(), slots);
  assert.equal(hidden.runs.length, 0);
  assert.equal(hidden.worker_pools[0].host_in_use, 1);
  assert.equal(hidden.worker_pools[0].listed_in_use, 0);
  assert.ok(!JSON.stringify(hidden).includes(id));
  const visible = await readFusion(device, {}, undefined, principal, slots);
  assert.equal(visible.worker_pools[0].listed_in_use, 1);
  assert.equal(visible.runs[0].run_id,run.id);
  assert.equal(visible.runs[0].occupied_workers[0].work_id,w.id);
});
