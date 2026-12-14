import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash, createHmac } from 'node:crypto';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { FusionAgent } from '../../server/fusion/agent.mjs';
import { FusionRunner, batchReviewReady, fusionWakePrompt } from '../../server/fusion/runner.mjs';
import { collaborateWithActiveTurns, collaborationInbox, communicate, mainCollaborationActor, workerCollaborationTools } from '../../server/fusion/collaboration.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { applyFusionControl, fusionDeliveryIssue, readFusionSnapshot } from '../../server/fusion/control.mjs';
import { fusionWorkflowView } from '../../server/fusion/presenter.mjs';
import { fusionInteractionCalls, resolveFusionResponse } from '../../server/fusion/mcp-host.mjs';
import { normalizeFusionRead, validateFusionAction, waitsInlineForFusionControl } from '../../server/fusion/contract.mjs';
import { FusionState, fusionProject, newFusionAttempt, newFusionRun } from '../../server/fusion/state.mjs';
import { FusionStore } from '../../server/core/fusion-store.mjs';
import { createMcpEvents } from '../../server/integrations/ra-mcp/events.mjs';
import { createWebhookDelivery } from '../../server/integrations/ra-mcp/webhook.mjs';

const scope = os.homedir();
assert.equal(scope, process.env.RA_MCP_TEST_ROOT);
const dir = path.join(scope, 'project');
fs.mkdirSync(dir, { recursive: true });
const project = fusionProject(dir);
const owner = 'audit-owner', target = 'audit-relay';
const access = { device: { id: owner }, client: 'audit-client', scope: 'ra:read' };
const main = { app: 'codex', windowId: 'backend', model: 'fixture', effort: '' };
const worker = { id: 'worker-binding', role: 'worker', app: 'codex', windowId: 'backend', threadId: 'worker-thread', project };
const native = { threadId: worker.threadId, messageId: 'worker-message', turnId: 'worker-turn', generationId: 'worker-turn' };
const exactTerminal = fields => ({ native, text: '', completed: false, stopped: false, error: '', endedAt: Date.now(), ...fields });

function workspace(name, fields = {}) {
  const store = new FusionStore(path.join(scope, name + '.json'));
  const state = new FusionState({ store, logger: () => {} });
  state.initialize();
  const newRun = newFusionRun(owner, project, main);
  newRun.main.bindingId = 'main-binding';
  newRun.bindings.push({ id: 'main-binding', role: 'main', app: 'codex', windowId: 'backend', threadId: 'main-thread', project }, worker);
  newRun.status = fields.status || 'running';
  newRun.stopRequested = fields.stopRequested || false;
  newRun.works.push({ id: 'work-id', status: 'running', project, plans: [], deliveries: [] });
  const task = { id: 'task-id', workId: 'work-id', executor: 'worker', inputs: [], reviews: [],
    attemptIds: [], dependsOn: [], assignmentIds: [], scope: [], acceptance: [] };
  newRun.tasks.push(task);
  const assignment = { id: 'assignment', app: 'codex', taskId: task.id, agentId: 'worker-id' };
  task.workerId = assignment.agentId;
  newRun.assignments.push(assignment);
  const attempt = newFusionAttempt(newRun, task, assignment);
  Object.assign(attempt, { bindingId: worker.id, native, status: 'running', submission: 'accepted',
    acceptedAt: Date.now(), ...fields.attempt });
  task.status = attempt.status;
  return { run: state.create(newRun), store, attemptId: attempt.id, taskId: task.id };
}

function silentRunner(run, agent) {
  const runner = new FusionRunner(run, { agent });
  runner.wake = () => {};
  return runner;
}
function eventService(file, runs, delivery = {
  verify: () => assert.fail('pull subscriptions require no network'),
  send: () => assert.fail('pull subscriptions require no network'),
}) {
  const events = createMcpEvents({ file, targetId: () => target, auth: {
    canSubscribe: ({ device, client }) => device === owner && client === access.client,
  }, delivery, fusionRuns: runs, pendingEvents: () => [], continuations: () => [],
  taskScopes: (_owner, taskId, identity) => {
    const run = runs().find(row => !identity || row.id === identity.runId);
    if (!run || !run.tasks.some(task => task.id === taskId) || _owner !== owner) return [];
    return [{ owner, source: 'fusion', app: 'codex', project: dir, taskId,
      threadId: worker.threadId, runId: run.id, attemptId: run.attempts[0].id }];
  } });
  return { close: () => events.close(),
    subscribeTool: taskId => events.callTool('update_event_subscription', { action: 'subscribe',
      project_path: dir, task_id: taskId }, { ...access, scope: 'ra:control' }, () => true),
    pullTool: id => events.callTool('pull_events', { id, limit: 1, include_continuations: true }, access, () => true),
    ack(id, event) {
      const { name, timestamp, project, native_message_id, native_turn_id } = event;
      const { computer_id, task_id, thread_id } = event.data;
      return events.handle('events/ack', { id, event_id: event.event_id, verification: {
        name, timestamp, project, computer_id, task_id, thread_id, native_message_id, native_turn_id, evidence: 'verified original fixture turn',
      } }, access, () => true);
    },
    subscribe: (kind, taskId, mode = { mode: 'pull' }) => events.handle('events/subscribe', { name: 'task.' + kind,
      arguments: { target, project_path: dir, task_id: taskId }, delivery: mode }, access, () => true),
    pull: id => events.handle('events/pull', { id }, access, () => true, undefined, undefined),
  };
}

test('a stop requested after native completion preserves worker completion', async t => {
  const { run, attemptId, taskId } = workspace('late-stop');
  let stopWrites = 0, unsubscribed = 0;
  const wireResult = { threadId: native.threadId, id: native.messageId, turnId: native.turnId,
    generationId: native.generationId, accepted: true, current: true, ended: true, completed: true, text: 'finished' };
  const provider = { readTurn: async () => wireResult, subscribe: () => () => { unsubscribed++; },
    stop: async () => { stopWrites++; } };
  const agent = new FusionAgent({ providerFor: () => provider });
  const runner = silentRunner(run, agent);
  const runtime = { run, attemptId, provider, context: { app: 'codex' }, binding: worker, abort: new AbortController(),
    current: () => run.attempts[0], update: edit => runner.commit(next => edit(next.attempts[0], next)),
    stopping: () => run.attempts[0].stopRequested === true };
  agent.active.set(attemptId, runtime);
  try {
    const observed = agent.observe(runtime, false);
    await runner.stop({ taskId });
    const terminal = await observed;
    await runner.completed(attemptId, terminal);
    t.diagnostic(JSON.stringify({ native: { completed: wireResult.completed, stopped: wireResult.stopped || false },
      stopWrites, unsubscribed, persistedTerminal: run.attempts[0].nativeTerminal,
      attemptStatus: run.attempts[0].status, taskStatus: run.tasks[0].status }));
    assert.equal(stopWrites, 0);
    assert.equal(unsubscribed, 1);
    assert.equal(run.attempts[0].status, 'awaiting_review');
    assert.equal(run.attempts[0].nativeTerminal.stopped, false);
  } finally { agent.active.delete(attemptId); runtime.abort.abort(); }
});

test('a confirmed Fusion worker native cancellation reaches an existing pull subscriber once', async t => {
  const terminal = exactTerminal({ stopped: true, confirmedCancellation: true });
  const { run, attemptId, taskId } = workspace('native-cancel-event', { attempt: { nativeTerminal: terminal, stopRequested: true, status: 'stopping' } });
  const runner = silentRunner(run);
  const relay = eventService(path.join(scope, 'cancel-pull.json'), () => [run]);
  try {
    const { id } = await relay.subscribe('cancelled', taskId);
    await runner.completed(attemptId, terminal);
    await runner.completed(attemptId, terminal);
    const after = await relay.pull(id);
    t.diagnostic(JSON.stringify({ nativeStopped: run.attempts[0].nativeTerminal.stopped, status: run.tasks[0].status,
      eventIds: after.events.map(row => row.event_id), continuation: after.continuations }));
    assert.equal(run.tasks[0].status, 'stopped');
    assert.equal(after.events.length, 1);
    assert.equal(after.events[0].name, 'task.cancelled');
  } finally { relay.close(); }
});

for (const [name, fields] of [
  ['completed', { completed: true, text: 'worker result' }],
  ['failed', { error: 'fixture native failure' }],
]) {
  test('Fusion ' + name + ' is recoverable after the event consumer was unavailable', async t => {
    const terminal = exactTerminal(fields);
    const { run, store, attemptId, taskId } = workspace('outbound-' + name, { attempt: { nativeTerminal: terminal } });
    const runner = silentRunner(run);
    const existing = eventService(path.join(scope, 'live-' + name + '.json'), () => [run]);
    let liveEvents;
    try {
      const { id } = await existing.subscribe(name, taskId);
      await runner.completed(attemptId, terminal);
      liveEvents = (await existing.pull(id)).events;
      assert.equal(liveEvents.length, 1, 'control: live delivery for the same terminal shape works');
    } finally { existing.close(); }
    const reloaded = new FusionState({ store: new FusionStore(store.file) });
    reloaded.initialize();
    const saved = reloaded.find(run.id).attempts[0];
    const relay = eventService(path.join(scope, 'recover-' + name + '.json'), () => reloaded.all());
    try {
      const { id } = await relay.subscribeTool(taskId);
      const actual = (await relay.pullTool(id)).events;
      t.diagnostic(JSON.stringify({ liveEventIds: liveEvents.map(row => row.event_id), reloadState: saved.status,
        terminalTurn: saved.nativeTerminal.native.turnId, savedOutbox: saved.outboundEvent ?? null,
        recoveredEventIds: actual.map(row => row.event_id) }));
      assert.equal(actual.length, 1);
      assert.equal(actual[0].event_id, liveEvents[0].event_id);
      const ack = await relay.ack(id, actual[0]);
      assert.equal(ack.handled, true);
      assert.equal(reloaded.find(run.id).attempts[0].outboundEvent.deliveries[id].state, 'handled');
      relay.close();
      const eventFile = path.join(scope, 'recover-' + name + '.json');
      // The subscription's bounded history may already have rotated.
      const subscriptions = JSON.parse(fs.readFileSync(eventFile, 'utf8'));
      for (const row of subscriptions) { row.pullHandled = []; row.seen = []; }
      fs.writeFileSync(eventFile, JSON.stringify(subscriptions));
      const afterAck = new FusionState({ store: new FusionStore(store.file) });
      afterAck.initialize();
      const reopened = eventService(eventFile, () => afterAck.all());
      try {
        assert.equal((await reopened.subscribeTool(taskId)).id, id);
        assert.deepEqual((await reopened.pullTool(id)).events, []);
      } finally { reopened.close(); }
    } finally { relay.close(); }
  });
}

test('historical Fusion terminal shards restore the original event and do not infer native cancellation', async () => {
  const outcomes = {
    completed: { completed: true, stopped: true },
    failed: { error: 'confirmed fixture failure' },
    ambiguous: { stopped: true },
  };
  for (const [type, terminal] of Object.entries(outcomes)) {
    const { run, store, taskId } = workspace('legacy-' + type, { attempt: {
      status: 'stopped', endedAt: Date.now(), stopRequested: true, nativeTerminal: exactTerminal(terminal),
    } });
    assert.equal(run.attempts[0].outboundEvent, undefined);
    const state = new FusionState({ store: new FusionStore(store.file) });
    state.initialize();
    const service = eventService(path.join(scope, 'legacy-pull-' + type), () => state.all());
    try {
      const { id } = await service.subscribeTool(taskId);
      const { events } = await service.pullTool(id);
      if (type === 'ambiguous') assert.deepEqual(events, []);
      else {
        assert.equal(events.length, 1);
        assert.equal(events[0].name, 'task.' + type);
        assert.equal(events[0].native_turn_id, native.turnId);
        const original = 'evt_' + createHash('sha256').update(JSON.stringify([
          run.deviceId, 'fusion', taskId, run.id, run.attempts[0].id, 'task.' + type, native.turnId,
        ])).digest('hex');
        assert.equal(events[0].event_id, original);
      }
    } finally { service.close(); }
  }
});

const webhookKey = Buffer.alloc(24, 17);
const webhookMode = { mode: 'webhook', url: 'https://callback.example.test/events',
  secret: 'whsec_' + webhookKey.toString('base64') };
function receiveWebhook(headers, body, deliveries) {
  const id = headers['webhook-id'];
  const expected = 'v1,' + createHmac('sha256', webhookKey)
    .update(id + '.' + headers['webhook-timestamp'] + '.').update(body).digest('base64');
  assert.equal(headers['webhook-signature'], expected);
  const payload = JSON.parse(body);
  if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) };
  deliveries.push(payload);
  return { status: 202 };
}

async function localReceiver(deliveries) {
  // AF_UNIX keeps this fixture entirely local and needs no network route.
  const socketPath = path.relative(process.cwd(), path.join(scope, 'fusion-event.sock'));
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const reply = receiveWebhook(req.headers, Buffer.concat(chunks), deliveries);
      res.writeHead(reply.status).end(reply.body);
    } catch { res.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  return {
    close: () => new Promise(resolve => server.close(resolve)),
    post: ({ headers, body, authorized, signal }) => new Promise((resolve, reject) => {
      assert(authorized());
      const rpc = request({ socketPath, method: 'POST', path: '/events', headers, signal }, res => {
        let content = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { content += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: content }));
        res.once('error', reject);
      });
      rpc.once('error', reject);
      rpc.end(body);
    }),
  };
}

for (const transport of ['in-memory', 'unix-socket']) {
  test('Fusion webhook recovers a signed terminal receipt via ' + transport, async t => {
    const deliveries = [];
    let receiver;
    if (transport === 'unix-socket') {
      try { receiver = await localReceiver(deliveries); }
      catch (error) {
        if (!['EPERM', 'EACCES', 'ENAMETOOLONG'].includes(error.code)) throw error;
        t.skip('isolated Unix socket is unavailable: ' + error.code);
        return;
      }
    }
    const post = receiver ? receiver.post : async ({ headers, body, authorized }) => {
      assert(authorized());
      return receiveWebhook(headers, body, deliveries);
    };
    const terminal = exactTerminal({ completed: true });
    const { run, store, taskId, attemptId } = workspace('webhook-' + transport, { attempt: { nativeTerminal: terminal } });
    const file = path.join(scope, 'webhook-events-' + transport);
    const service = eventService(file, () => [run], createWebhookDelivery(post));
    try {
      const { id } = await service.subscribe('completed', taskId, webhookMode);
      service.close();
      await silentRunner(run).completed(attemptId, terminal);
      const persisted = new FusionState({ store: new FusionStore(store.file) });
      persisted.initialize();
      const loaded = persisted.find(run.id);
      const next = eventService(file, () => persisted.all(), createWebhookDelivery(post));
      try {
        // Timeout is independent of the production webhook backoff.
        for (let i = 0; i < 50 && loaded.attempts[0].outboundEvent.deliveries[id]?.state !== 'accepted'; i++) await delay(10);
        const saved = loaded.attempts[0].outboundEvent;
        assert.equal(saved.deliveries[id]?.state, 'accepted');
        assert.deepEqual(deliveries.map(item => item.eventId), [saved.eventId]);
      } finally { next.close(); }
      const last = eventService(file, () => persisted.all(), createWebhookDelivery(post));
      try {
        assert.equal((await last.subscribe('completed', taskId, webhookMode)).id, id);
        await delay(25);
        assert.equal(deliveries.length, 1);
      } finally { last.close(); }
    } finally {
      service.close();
      await receiver?.close();
    }
  });
}

test('single-call delivery is atomic, exact to the live controller turn and replay safe', () => {
  const { run, attemptId } = workspace('fast-atomic-delivery');
  const runner = silentRunner(run);
  const who = { threadId: 'main-thread', turnId: 'main-turn', requestId: 'deliver-1', decisionId: 'd1' };
  runner.commit(next => {
    next.projectScoped = true;
    const work = next.works[0];
    work.planId = 'plan-id';
    work.plans.push({ id: work.planId, confirmed: true, scope: ['.'], criteria: [] });
    const mainAttempt = newFusionAttempt(next, null, null, 'main');
    Object.assign(mainAttempt, { workId: work.id, bindingId: 'main-binding', native: who, status: 'running',
      submission: 'accepted', acceptedAt: Date.now() });
    const task = next.tasks[0];
    task.required = true;
    const child = next.attempts[0];
    Object.assign(child, { status: 'awaiting_review', endedAt: Date.now(), result: { text: 'actual result', completed: true } });
    task.status = 'awaiting_review';
    const other = { ...structuredClone(task), id: 'other', attemptIds: [], assignmentIds: [], status: 'queued' };
    next.tasks.push(other);
    newFusionAttempt(next, other, { id: 'other-binding', app: 'codex' });
  });
  const action = { action: 'deliver', workId: 'work-id', summary: 'Verified', conclusions: [{ attemptId, summary: 'Checked against source' }] };
  assert.throws(() => applyFusionControl(run, action, who), /未验收/);
  assert.equal(run.tasks[0].reviews.length, 0);
  assert.equal(run.tasks[0].status, 'awaiting_review');
  assert.equal(run.works[0].deliveries.length, 0);
  const otherId = run.tasks[1].attemptIds[0];
  runner.commit(next => {
    const task = next.tasks[1], row = next.attempts.find(item => item.id === otherId);
    Object.assign(row, { status: 'awaiting_review', endedAt: Date.now(), result: { completed: true, text: 'second' } });
    task.status = 'awaiting_review';
  });
  action.conclusions.push({ attemptId: otherId, summary: 'Checked independently' });
  const first = applyFusionControl(run, action, who);
  assert.deepEqual(applyFusionControl(run, action, who), first);
  assert.equal(run.works[0].status, 'completed');
  assert.equal(run.works[0].deliveries.length, 1);
  assert.deepEqual(run.tasks.map(row => row.status), ['accepted', 'accepted']);
  const projection = fusionWorkflowView(run, { workId: 'work-id' });
  assert.equal(projection.works[0].phase, 'delivered');
  assert.equal(projection.works[0].delivery.summary, 'Verified');
  assert.deepEqual(projection.tasks.map(task => [task.status, task.result]), [['accepted', 'actual result'], ['accepted', 'second']]);
  assert.equal(run.attempts.find(row => row.kind === 'main').status, 'running');
});

test('batch wake waits for independent members and breaks for dependencies and uncertainty', () => {
  const first = { id: 'alpha-try', taskId: 'alpha', batchId: 'batch', status: 'awaiting_review', endedAt: 10 };
  const second = { id: 'beta-try', taskId: 'beta', batchId: 'batch', status: 'running' };
  const run = { projectScoped: true, status: 'running', attempts: [first, second], works: [], tasks: [], questions: [] };
  const row = { attemptId: first.id, taskId: first.taskId, workId: 'work' };
  assert.equal(batchReviewReady(run, row), false);
  assert.equal(batchReviewReady(run, { ...row, outcome: 'failed' }), true);
  run.tasks.push({ workId: 'work', status: 'queued', dependsOn: ['alpha'] });
  assert.equal(batchReviewReady(run, row), true);
  run.tasks = [];
  second.status = 'unknown';
  assert.equal(batchReviewReady(run, row), true);
  second.status = 'awaiting_review'; second.endedAt = 15;
  assert.equal(batchReviewReady(run, row), true);
});

test('compact response recipes bind the original choice without exposing native addresses', () => {
  const pending = [{ kind: 'question', questionId: 'answer-id', workId: 'work-id' }, { kind: 'plan', planId: 'plan-id' }];
  const native = [{ app: 'codex', attemptId: 'attempt-id', bindingId: 'binding-id', workId: 'work-id', requests: [{
    id: 'native-id', text: 'Approve?', buttons: [{ label: 'accept', role: 'submit' }, { label: 'decline', role: 'decline' }],
  }], items: [] }];
  const [question, plan, approval] = fusionInteractionCalls('run-id', pending, native);
  assert.deepEqual(question.next_call.required_fields, ['text']);
  assert.deepEqual(plan.choices.map(row => row.decision), ['confirm', 'revise', 'reject']);
  const params = approval.choices.map(row => row.next_call.arguments.params);
  assert(params.every(row => row.op === 'answer' && row.work_id === 'work-id'
    && !Object.hasOwn(row, 'attempt_id') && !Object.hasOwn(row, 'native_action')));
  assert.notEqual(params[0].client_request_id, params[1].client_request_id);
  assert.deepEqual(fusionInteractionCalls('run-id', pending, native)[2], approval);
  for (const [n, input] of params.entries()) {
    assert.deepEqual(resolveFusionResponse('run-id', input, pending, native), {
      attempt_id: 'attempt-id', native_action: { kind: 'codexRequest', id: 'native-id', n, fields: [], bindingId: 'binding-id' },
    });
  }
  assert.throws(() => resolveFusionResponse('different-run', params[0], pending, native), /fusion_response_expired/);
  assert.throws(() => resolveFusionResponse('run-id', params[0], pending, []), /fusion_response_expired/);
  const supplied = { ...question.next_call.arguments.params, text: 'Proceed' };
  assert.deepEqual(resolveFusionResponse('run-id', supplied, pending, native), { question_id: 'answer-id', text: 'Proceed' });
  const revise = { ...plan.choices[1].next_call.arguments.params, text: 'Revise the scope' };
  assert.deepEqual(resolveFusionResponse('run-id', revise, pending, native), { plan_id: 'plan-id', decision: 'revise', text: 'Revise the scope' });
});

test('Fusion shows Peer approval paths with the original narrow response handle', () => {
  const native = [{ app: 'opencode', taskId: 'task-id', attemptId: 'attempt-id', bindingId: 'binding-id', requests: [], items: [],
    remoteWaiting: { kind: 'permission', id: 'peer-request-id', permission: 'edit', patterns: ['proof.txt'] } }];
  const [row] = fusionInteractionCalls('run-id', [], native);
  assert.deepEqual([row.text, row.paths], ['edit', ['proof.txt']]);
  assert.deepEqual(row.choices.map(choice => choice.label), ['once', 'reject']);
  const params = row.choices[0].next_call.arguments.params;
  assert.equal(params.native_action, undefined);
  assert.equal(resolveFusionResponse('run-id', params, [], native).native_action.id, 'peer-request-id');
});

test('Fusion maps answer lists to the pending native form', () => {
  const native = [{ app: 'opencode', attemptId: 'attempt-id',
    bindingId: 'binding-id', requests: [], items: [], openCodeQuestions: [{ requestID: 'question-id',
      questions: [{ question: 'Pick one', options: [{ label: 'First' }] }] }] },
  { app: 'codex', attemptId: 'codex-attempt', bindingId: 'codex-binding', items: [], requests: [{
    id: 'form-id', text: 'Two fields', fields: [{ n: 2, label: 'First' }, { n: 5, label: 'Second' }],
    buttons: [{ n: 4, label: 'submit', role: 'submit' }],
  }] }];
  const [row, form] = fusionInteractionCalls('run-id', [], native);
  assert.equal(row.questions[0].question, 'Pick one');
  const [submit, decline] = row.choices.map(choice => choice.next_call);
  assert.deepEqual(submit.required_fields, ['answers']);
  const args = submit.arguments.params;
  assert.throws(() => resolveFusionResponse('run-id', args, [], native), /fusion_invalid_update/);
  assert.deepEqual(resolveFusionResponse('run-id', { ...args, answers: [['First']] }, [], native), {
    attempt_id: 'attempt-id', native_action: { kind: 'opencodeQuestion', id: 'question-id',
      answers: [['First']], reject: false, bindingId: 'binding-id' },
  });
  assert.equal(resolveFusionResponse('run-id', decline.arguments.params, [], native).native_action.reject, true);
  const codex = form.choices[0].next_call.arguments.params;
  assert.throws(() => resolveFusionResponse('run-id', { ...codex, answers: [['x']] }, [], native), /fusion_invalid_update/);
  assert.deepEqual(resolveFusionResponse('run-id', { ...codex, answers: [['x'], ['y']] }, [], native).native_action.fields,
    [{ n: 2, value: 'x' }, { n: 5, value: 'y' }]);
});

test('Fusion reads use object queries after normalizing the legacy input', () => {
  const query = { view: 'worker', id: 'worker-id' };
  assert.deepEqual(validateFusionAction(normalizeFusionRead({ action: 'read_workspace', input: JSON.stringify(query) })), query);
  assert.deepEqual(validateFusionAction(normalizeFusionRead({ action: 'read_workspace', query, input: 'invalid' })), query);
  assert.throws(() => validateFusionAction({ action: 'read_workspace', query: JSON.stringify(query) }), /query 对象/);
  assert.throws(() => validateFusionAction({ action: 'read_task', taskId: 'task', query: [] }), /query 对象/);
});

test('only explicit inline dispatch or continuation waits in the tool call', () => {
  const tasks = [{ id: 'alpha', goal: 'read', scope: ['alpha.txt'] }];
  const run = { projectScoped: true, tasks };
  assert(!waitsInlineForFusionControl(run, { action: 'continue_task', taskId: 'alpha' }));
  assert(waitsInlineForFusionControl(run, { action: 'continue_task', taskId: 'alpha', wake: 'inline' }));
  assert(!waitsInlineForFusionControl(run, { action: 'continue_task', taskId: 'alpha', wake: 'batch' }));
  assert(!waitsInlineForFusionControl({ ...run, projectScoped: false }, { action: 'dispatch', tasks }));
  assert(!waitsInlineForFusionControl(run, { action: 'dispatch', tasks }));
  assert(waitsInlineForFusionControl(run, { action: 'dispatch', tasks, wake: 'inline' }));
  assert(!waitsInlineForFusionControl(run, { action: 'dispatch', tasks, wake: 'batch' }));
  assert(!waitsInlineForFusionControl(run, { action: 'dispatch', tasks: [{ ...tasks[0], target: 'peer' }] }));
  assert(!waitsInlineForFusionControl(run, { action: 'dispatch', tasks: [{ ...tasks[0], access: 'write' }] }));
});


test('worker collaboration uses the bound native attempt and journals unique messages in the same workbench', async () => {
  const { run, attemptId } = workspace('collaboration');
  const runner = silentRunner(run, {});
  runner.commit(next => {
    const mainAttempt = newFusionAttempt(next, null, null, 'main');
    Object.assign(mainAttempt, { status: 'running', bindingId: 'main-binding', workId: 'work-id',
      native: { threadId: 'main-thread', turnId: 'main-turn' } });
  });
  const main = mainCollaborationActor(run, { threadId: 'main-thread', turnId: 'main-turn' });
  assert.throws(() => mainCollaborationActor(run, { threadId: 'main-thread', turnId: 'main-turn' }, 'foreign'),
    /actor_out_of_scope/);
  const channel = workerCollaborationTools({ run, binding: worker, attemptId, active: () => true });
  const call = async (tool, args, identity = native) => toolPayload(await channel.invoke({ ...identity, tool, arguments: args }));
  const tool = channel.tools[0].name;
  assert.equal((await call('rd_fusion', { action: 'dispatch' })).error, 'fusion_collaboration_actor_out_of_scope');
  assert.equal((await call(tool, { op: 'read' }, { ...native, threadId: 'other-thread' })).error,
    'fusion_collaboration_actor_out_of_scope');
  const message = { op: 'send', text: 'need sample', references: ['sample.txt'], clientRequestId: 'stable-send' };
  const { message: receipt } = await call(tool, message);
  assert.equal(receipt.state, 'queued');
  assert.equal(receipt.receipt.state, 'stored');
  assert.deepEqual((await call(tool, message)).message, receipt);
  assert.equal((await call(tool, { ...message, text: 'different' })).error, 'fusion_collaboration_request_conflict');
  assert.equal(collaborationInbox(run, 'different-work', 'main').length, 0);
  runner.commit(next => {
    next.projectScoped = true;
    next.attempts.find(row => row.kind === 'main').eventIds = [receipt.id];
  });
  runner.controller.context = { native: { threadId: 'main-thread' } };
  runner.agent.providerFor = () => assert.fail('an event reserved in this native turn must not be steered again');
  collaborateWithActiveTurns(runner);
  assert.deepEqual(runner.pendingEvents(), []);
  const { message: reply } = await communicate(run, main, {
    op: 'send', to: 'worker-id', text: 'sample is 31', clientRequestId: 'stable-reply', ack: [receipt.id],
  });
  assert.equal(reply.state, 'queued');
  assert.equal(collaborationInbox(run, 'work-id', 'main').length, 0);
  assert.equal((await call(tool, { op: 'read' })).inbox[0].text, 'sample is 31');
  await call(tool, { op: 'read', ack: [reply.id] });
  assert.equal(run.events.find(row => row.id === reply.id).deliveredTo, native.turnId);
  const read = fusionWorkflowView(run).messages.find(row => row.id === reply.id);
  assert.equal(read.receipt_source, 'tool_ack');
  assert.equal(read.receipt.state, 'read');
  assert.equal(read.receipt.delivered_at, read.receipt.read_at);
  assert.equal((await call(tool, { op: 'read' })).inbox.length, 0);
  assert.deepEqual(runner.pendingEvents(), []);
});

test('optional exploration releases project-scoped delivery only with settled native execution', () => {
  const { run, attemptId, taskId } = workspace('exploration');
  const runner = silentRunner(run, {});
  runner.commit(next => {
    next.projectScoped = true;
    next.works[0].plans.push({ id: 'plan', scope: ['.'], criteria: [], confirmed: true });
    next.works[0].planId = 'plan';
    next.tasks.find(row => row.id === taskId).required = false;
  });
  assert.match(fusionDeliveryIssue(run, run.works[0]), /原生执行/);
  runner.commit(next => {
    const attempt = next.attempts.find(row => row.id === attemptId);
    Object.assign(attempt, { status: 'unknown' });
  });
  assert.match(fusionDeliveryIssue(run, run.works[0]), /原生执行/);
  runner.commit(next => {
    const attempt = next.attempts.find(row => row.id === attemptId);
    Object.assign(attempt, { status: 'awaiting_review', endedAt: Date.now() });
  });
  assert.equal(fusionDeliveryIssue(run, run.works[0]), '');
});


test('a Worker reply wakes the active native binding and keeps the original turn identity', async () => {
  const { run, attemptId } = workspace('worker-native-steer');
  const context = { native: { threadId: native.threadId } };
  const provider = {
    async steerCollaboration(actual, target, [message], pending) {
      assert.equal(actual, context);
      assert.equal(target.turnId, native.turnId);
      assert.equal(message.text, 'use result');
      assert.ok(pending());
      return { thread: native.threadId, turnId: native.turnId, messageId: message.id };
    },
  };
  const runner = silentRunner(run, { active: new Map([[attemptId, { context }]]), providerFor: () => provider });
  const sender = { id: 'main', attemptId: 'main-id', turnId: 'main-turn', workId: 'work-id' };
  const { message } = await communicate(run, sender, { op: 'send', to: 'worker-id', text: 'use result',
    clientRequestId: 'reply-to-active' }, () => collaborateWithActiveTurns(runner));
  for (let i = 0; i < 100 && collaborationInbox(run, 'work-id', 'worker-id').length; i++) await delay(10);
  assert.equal(collaborationInbox(run, 'work-id', 'worker-id').length, 0);
  assert.equal(run.events.find(row => row.id === message.id).deliveredTo, native.turnId);
  assert.equal(run.effects.filter(row => row.kind === 'collaboration-steer').length, 1);
  assert.equal(fusionWorkflowView(run).messages.find(row => row.id === message.id).receipt_source, 'native_steer');
});


test('work roster and wake preserve teammate identities without repeating the original goal', async () => {
  const { run, attemptId } = workspace('open-collaboration-wake');
  const runner = silentRunner(run, {});
  runner.commit(next => {
    next.works[0].goal = 'ORIGINAL GOAL '.repeat(100);
    next.works[0].title = 'A short title';
    next.tasks[0].goal = 'inspect sample';
    next.tasks[0].status = 'awaiting_review';
  });
  const sender = { id: 'worker-id', attemptId, turnId: native.turnId, workId: 'work-id' };
  const receipt = await communicate(run, sender, { op: 'send', kind: 'proposal', text: 'try a different sample', clientRequestId: 'proposal-id' });
  assert.deepEqual(receipt.work.tasks[0], { id: 'task-id', taskId: 'task-id', workerId: 'worker-id',
    status: 'awaiting_review', goal: 'inspect sample', app: 'codex', host: 'local', worker_collaboration: 'unknown' });
  await assert.rejects(communicate(run, sender, { op: 'send', kind: 'help', text: 'try a different sample',
    clientRequestId: 'proposal-id' }), /request_conflict/);
  const prompt = fusionWakePrompt(run, [], run.events.filter(event => event.data.kind === 'proposal'), []);
  assert.match(prompt, /本次新事件.*协作消息.*proposal.*inspect sample.*当前工作项与任务.*reported/s);
  assert.doesNotMatch(prompt, /ORIGINAL GOAL|本次输入|awaiting_review/);
});

test('pending native tool delays one wake, then collaboration messages are steered in one batch', async () => {
  const { run, attemptId } = workspace('collaboration-batch');
  const context = { native: { threadId: 'main-thread' } };
  let deliveries = 0, recheck;
  const provider = {
    async steerCollaboration(_context, native, messages, pending) {
      deliveries++;
      assert.equal(native.turnId, 'main-turn');
      assert.ok(pending());
      assert.deepEqual(messages.map(m => m.kind), ['help', 'proposal']);
      return { thread: native.threadId, turnId: native.turnId };
    },
  };
  const runner = silentRunner(run, { providerFor: () => provider });
  runner.commit(next => {
    const main = newFusionAttempt(next, null, null, 'main');
    Object.assign(main, { status: 'running', bindingId: next.main.bindingId, workId: 'work-id',
      native: { threadId: 'main-thread', turnId: 'main-turn' } });
  });
  runner.controller.context = context;
  runner.controller.pending.set('tool', {});
  runner.rescanCollaboration = delayMs => { recheck = delayMs; };
  const actor = { id: 'worker-id', attemptId, turnId: native.turnId, workId: 'work-id' };
  await communicate(run, actor, { op: 'send', kind: 'help', text: 'need assistance', clientRequestId: 'help' });
  await communicate(run, actor, { op: 'send', kind: 'proposal', text: 'try again', clientRequestId: 'proposal' });
  collaborateWithActiveTurns(runner);
  assert.equal(recheck, 250);
  assert.equal(deliveries, 0);
  runner.controller.pending.clear();
  collaborateWithActiveTurns(runner);
  for (let i = 0; i < 100 && collaborationInbox(run, 'work-id', 'main').length; i++) await delay(10);
  assert.equal(deliveries, 1);
  assert.equal(collaborationInbox(run, 'work-id', 'main').length, 0);
  assert.equal(run.effects.find(row => row.kind === 'collaboration-steer').data.messageIds.length, 2);
});

test('continue_task refuses a native permission change for a non-Codex driver without creating an attempt', () => {
  const { run, attemptId, taskId } = workspace('permission-unsupported');
  const runner = silentRunner(run);
  runner.commit(next => {
    next.projectScoped = true;
    next.externalAuthority = { principal_id: 'fixture-owner', authorization_ref: 'mcp-oauth' };
    const work = next.works[0];
    work.planId = 'plan-permissions';
    work.plans.push({ id: work.planId, confirmed: true, scope: ['.'], criteria: [] });
    const task = next.tasks[0];
    Object.assign(task, { access: 'read', scope: ['.'], status: 'awaiting_review' });
    Object.assign(next.assignments[0], { app: 'opencode', model: 'fixture/model', effort: '' });
    Object.assign(next.attempts.find(row => row.id === attemptId), { app: 'opencode', model: 'fixture/model', effort: '',
      status: 'awaiting_review', endedAt: Date.now(), result: { text: 'finished', completed: true } });
    next.bindings.find(row => row.id === 'worker-binding').app = 'opencode';
  });
  const before = run.attempts.length;
  assert.throws(() => applyFusionControl(run, { action: 'continue_task', taskId, access: 'write', prompt: 'Update permissions' },
    { threadId: 'main-thread', turnId: 'main-turn', requestId: 'permission-unsupported' }),
    /fusion_native_dynamic_permissions_unsupported/);
  assert.equal(run.attempts.length, before);
  assert.equal(run.tasks[0].access, 'read');
});

test('Fusion permission discovery preserves the requested scope and native state of each attempt', () => {
  const { run, attemptId, taskId } = workspace('permission-discovery');
  const runner = silentRunner(run);
  runner.commit(next => {
    const work = next.works[0];
    work.planId = 'permission-plan';
    work.plans.push({ id: work.planId, confirmed: true, scope: ['.'], criteria: [] });
    work.peerGrants = [{ computer_id: 'sysu', access: 'write' }];
    const task = next.tasks[0];
    next.assignments[0].input = '';
    Object.assign(next.attempts[0], {
      permissions: { access: 'read', scope: ['old'], peerGrants: [] },
      nativePermissions: { state: 'confirmed', sandbox: 'readOnly' },
    });
    Object.assign(task, { access: 'write', scope: ['new'], peerGrants: work.peerGrants });
    newFusionAttempt(next, task, next.assignments[0]);
  });
  const read = fields => readFusionSnapshot(run, { action: 'read_task', taskId, ...fields },
    { threadId: 'main-thread', turnId: 'main-turn', requestId: 'read-permissions' }).permissions;
  assert.deepEqual(read({ attemptId }), {
    access: 'read', scope: ['old'], peerGrants: [], state: 'confirmed',
    native: { state: 'confirmed', sandbox: 'readOnly' },
    limits: { scope: ['.'], peerGrants: [{ computer_id: 'sysu', access: 'write' }] },
  });
  assert.deepEqual(read({}), {
    access: 'write', scope: ['new'], peerGrants: [{ computer_id: 'sysu', access: 'write' }],
    state: 'pending_native_confirmation',
    limits: { scope: ['.'], peerGrants: [{ computer_id: 'sysu', access: 'write' }] },
  });
});
