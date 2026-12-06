import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startDispatchRecovery } from '../../../server/agent/dispatch-capacity.mjs';
import { openCode } from '../../../server/drivers/opencode/state.mjs';
import { FusionRunner, FusionRuntime } from '../../../server/fusion/runner.mjs';
import { FusionState, fusionState, fusionProject, newFusionRun, newFusionAttempt } from '../../../server/fusion/state.mjs';
import { FusionStore } from '../../../server/fusion/store.mjs';
import { createTask, getStoredTask, startTask, watchQueuedTaskDispatch } from '../../../server/integrations/ra-mcp/tasks.mjs';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
assert(path.basename(home).startsWith('.test-'));
const project = path.join(home, 'project');
fs.mkdirSync(project, { recursive: true });
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const manifest = path.join(home, 'restart.json');
const owner = { id: 'audit-restart-owner' };
const ledger = id => path.join(home, '.agent-remote', 'ra-mcp-tasks-v1', id + '.json');
const writes = path.join(home, 'write-counts.json');

function fusionFixture() {
  const store = new FusionStore(path.join(home, 'fusion-test'));
  const state = new FusionState({ store });
  state.initialize();
  return state;
}

function seedFusion() {
  const state = fusionFixture(), root = fusionProject(project);
  const records = {};
  for (const [name, terminal] of Object.entries({
    completed: { completed: true, text: 'already complete' },
    failed: { completed: false, error: 'exact native failure' },
    cancelled: { completed: false, stopped: true, confirmedCancellation: true },
  })) {
    const main = { app: 'codex', windowId: 'backend', model: 'fixture', effort: '' };
    const run = newFusionRun(owner.id, root, main);
    const binding = { id: 'binding', app: 'codex', threadId: name + '-thread', windowId: 'backend', role: 'worker', project: root };
    run.main.bindingId = 'main-binding';
    run.bindings.push({ ...binding, id: run.main.bindingId, role: 'main', threadId: name + '-main-thread' }, binding);
    Object.assign(run, { status: 'stopping', stopRequested: true });
    const task = { id: name + '-task', workId: 'work', executor: 'worker', attemptIds: [], dependsOn: [],
      inputs: [], reviews: [], assignmentIds: [], scope: [], acceptance: [] };
    run.works.push({ id: 'work', project: root, status: 'stopping', plans: [], deliveries: [] });
    run.tasks.push(task);
    const attempt = newFusionAttempt(run, task, { app: 'codex' });
    const native = { threadId: binding.threadId, turnId: name + '-turn', messageId: name + '-message' };
    Object.assign(attempt, { status: 'stopping', submission: 'accepted', native, stopRequested: true,
      bindingId: binding.id, nativeTerminal: { ...terminal, text: terminal.text || '', native, endedAt: Date.now() } });
    task.status = 'stopping';
    state.create(run);
    records[name] = run.id;
  }
  write(manifest, records);
}

async function restoreFusion() {
  const state = fusionFixture();
  let reads = 0;
  const agent = { execute: () => assert.fail('persisted terminal attempted a new execution'),
    openBinding: async () => { reads++; return {}; }, close: async () => {},
    providerFor: () => ({ routingStatus: async () => ({ busy: false }) }) };
  const runtime = new FusionRuntime({ state, createRunner: (run, options) =>
    new FusionRunner(run, { ...options, agent, controller: { start: () => assert.fail('native controller started') } }) });
  try {
    await Promise.all(runtime.initialize());
    assert.equal(reads, 0);
    for (const [outcome, runId] of Object.entries(read(manifest))) {
      const run = state.find(runId), attempt = run.attempts[0];
      const expected = { completed: 'awaiting_review', failed: 'failed', cancelled: 'stopped' }[outcome];
      assert.equal(run.status, 'stopped');
      assert.equal(attempt.status, expected);
      assert.equal(run.tasks[0].status, expected);
      assert.equal(attempt.native.turnId, outcome + '-turn');
      assert(attempt.endedAt);
      assert.match(attempt.outboundEvent.eventId, /^evt_[a-f0-9]{64}$/);
      assert.equal(attempt.outboundEvent.type, outcome);
      console.log(JSON.stringify({ outcome, run: run.id, attempt: attempt.id, state: attempt.status,
        turn: attempt.native.turnId, event: attempt.outboundEvent.eventId }));
    }
  } finally { runtime.stopReconciliation(); }
}

const thread = name => 'ses_audit_' + name;
const route = row => ({ window_id: project, thread_id: thread(row.prompt), transport: 'opencode:api',
  sessionRoute: 'reused', reason: 'exact_tuple_idle' });
const createNative = () => assert.fail('ordinary restart fixture uses the original session');
function noteWrite(row, beforeSubmit) {
  beforeSubmit({ threadId: row.thread_id, requestId: row.task_id, method: 'prompt_async', messageId: row.task_id });
  write(writes, [...read(writes), row.task_id]);
}
function authorizeDispatch(intent) { assert.equal(intent.client, 'audit-client'); }

async function seedTasks() {
  fusionState.initialize();
  const records = {}, entered = [];
  write(writes, []);
  for (const name of ['before', 'after', 'nointent']) {
    const operation = randomUUID();
    const automatic = name !== 'nointent';
    const binding = automatic ? {} : { window_id: project, thread_id: thread(name) };
    const { task_id: id } = createTask(owner, { app: 'opencode', project_path: project,
      prompt: name, when: 'idle', ...binding }, {
      automatic, ...(automatic && { policy: 'reuse', dispatchIntent: { client: 'audit-client', operation_id: operation } }),
    });
    records[name] = { id, operation };
    const fence = Promise.withResolvers();
    entered.push(fence.promise);
    void startTask(owner, id, (row, _approval, _commit, beforeSubmit) => {
      if (name === 'after') noteWrite(row, beforeSubmit);
      fence.resolve();
      return new Promise(() => {});
    }, createNative, { compact: true, routeNative: route, authorizeDispatch }).catch(fence.reject);
  }
  await Promise.all(entered);
  for (const [name, { id }] of Object.entries(records)) {
    const row = read(ledger(id));
    assert.equal(row.state, 'SUBMITTING');
    assert.equal(row.dispatch_boundary.phase, name === 'after' ? 'submitting' : 'submit_preflight');
    assert.equal(row.native_creation, undefined);
    assert.equal(row.native_message_id, '');
  }
  assert.deepEqual(read(writes), [records.after.id]);
  write(manifest, records);
}

async function restoreTasks() {
  fusionState.initialize();
  openCode.connected = true;
  openCode.client.request = async (url, options) => {
    assert.equal(options?.method ?? 'GET', 'GET');
    if (url === '/session/status') return {};
    if (url.endsWith('/message') || ['/permission', '/question'].includes(url)) return [];
    assert.match(url, /^\/session\/ses_audit_(before|after|nointent)$/);
    return { id: url.slice('/session/'.length), directory: project, time: {} };
  };
  const records = read(manifest);
  const stored = name => getStoredTask(owner, records[name].id);
  await startDispatchRecovery(['opencode']);
  assert.equal(stored('before').state, 'QUEUED');
  assert.equal(stored('after').state, 'UNKNOWN');
  assert.equal(stored('nointent').state, 'UNKNOWN');
  const watcher = watchQueuedTaskDispatch((device, id) =>
    startTask(device, id, (row, _approval, _commit, beforeSubmit) => {
      noteWrite(row, beforeSubmit);
      return { state: 'ACKNOWLEDGED', request_id: id, native_message_id: id };
    }, createNative, { compact: true, routeNative: route, authorizeDispatch, durableOnly: true }));
  try {
    for (let i = 0; i < 50 && stored('before').state !== 'ACKNOWLEDGED'; i++) await delay(10);
    assert.equal(stored('before').state, 'ACKNOWLEDGED');
    assert.equal(stored('before').thread_id, thread('before'));
    assert.equal(read(ledger(records.before.id)).dispatch_intent.operation_id, records.before.operation);
    assert.deepEqual(read(writes), [records.after.id, records.before.id]);
    console.log(JSON.stringify({ before: stored('before').state, after: stored('after').state,
      nointent: stored('nointent').state, originalWrites: read(writes) }));
  } finally { watcher.close(); }
}

const [kind, stage] = process.argv.slice(2);
if (stage === 'seed') {
  if (kind === 'fusion') seedFusion();
  else await seedTasks();
  process.channel.ref();
  process.send({ durable: true });
  await new Promise(() => {});
}
if (kind === 'fusion') await restoreFusion();
else await restoreTasks();
