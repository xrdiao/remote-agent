import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FusionRunner, FusionRuntime } from '../../../server/fusion/runner.mjs';
import { FusionState, fusionProject, newFusionRun, newFusionAttempt } from '../../../server/fusion/state.mjs';
import { FusionStore } from '../../../server/core/fusion-store.mjs';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
assert(path.basename(home).startsWith('.test-'));
const project = path.join(home, 'project');
fs.mkdirSync(project, { recursive: true });
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const manifest = path.join(home, 'restart.json');
const owner = { id: 'audit-restart-owner' };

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

const [stage] = process.argv.slice(2);
if (stage === 'seed') {
  seedFusion();
  process.channel.ref();
  process.send({ durable: true });
  await new Promise(() => {});
}
await restoreFusion();
