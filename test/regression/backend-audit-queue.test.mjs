import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPersistentPromptQueue } from '../../server/drivers/shared/persistent-prompt-queue.mjs';
import { dispatchCapacity, registerDispatchWaiters } from '../../server/core/dispatch-capacity.mjs';
import { grokQueue } from '../../server/drivers/cursor/acp/queue.mjs';
import { devinAcpQueue } from '../../server/drivers/devin/acp/queue.mjs';
import { agyQueue } from '../../server/drivers/agy/queue.mjs';
import { createGrokTask } from '../../server/drivers/cursor/acp/task.mjs';
import { createDevinAcpTask } from '../../server/drivers/devin/acp/task.mjs';
import { createAgyTaskAdapter } from '../../server/drivers/agy/task.mjs';
import { agentDefinitions } from '../../server/agents/definitions.mjs';
import { fusionProject, fusionState } from '../../server/fusion/state.mjs';

const root = os.homedir();
fusionState.initialize();
assert.equal(root, process.env.RA_MCP_TEST_ROOT);
const project = path.join(root, 'project');
const state = path.join(root, '.agent-remote');
fs.mkdirSync(project, { recursive: true });
fs.mkdirSync(state, { recursive: true });
fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ dispatchConcurrency: 1 }));
const context = { device: { id: 'audit-device' }, auth: { scope: 'ra:control' } };
const turn = (app, threadId, windowId) => ({
  app, deviceId: context.device.id, projectPath: project, threadId, windowId,
});
const deferred = () => Promise.withResolvers();
function queueFixture(app, source, file, runtime, extra = {}) {
  return createPersistentPromptQueue({
    app, source, file, runtime, resolveProject: async value => value, idValue: id => Boolean(id),
    reject: code => { throw Object.assign(Error(code), { code }); },
    unsupported: () => Error('unsupported'), interruptedReason: 'fixture_restart',
    paired: () => true, ...extra,
  });
}
test('one app seat serializes promotions across independent sessions', async t => {
  const app = 'cursor', source = 'audit-cursor-acp-queue';
  const entered = [], submissions = [], resolutions = new Map();
  const runtime = Object.assign(new EventEmitter(), { active: new Map(),
    async start(binding, { requestId, beforeSubmit }) {
      beforeSubmit();
      const completion = deferred();
      const active = { binding, requestId, pending: new Map(), accepted: true,
        startedAt: Date.now(), nativeObservedAt: Date.now(), completion, state: 'running' };
      runtime.active.set(binding.threadId, active);
      submissions.push({ id: requestId, inUse: dispatchCapacity(app).inUse });
      runtime.emit('change', binding, active);
      return active;
    },
  });
  const file = path.join(root, 'capacity.json');
  let synchronousEntries;
  const queue = queueFixture(app, source, file, runtime, { resolveProject(value) {
    const pending = deferred();
    const id = entered.length;
    entered.push({ id, inUse: dispatchCapacity(app).inUse });
    resolutions.set(id, () => pending.resolve(value));
    return pending.promise;
  } });
  queue.enqueue(turn(app, 'session-one', 'backend'), { requestId: 'old', text: 'first' });
  // Make ordering independent of Date.now millisecond ties.
  await new Promise(resolve => setTimeout(resolve, 5));
  queue.enqueue(turn(app, 'session-two', 'backend'), { requestId: 'new', text: 'second' });
  const stop = queue.start();
  try {
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
    synchronousEntries = structuredClone(entered);
    const firstSubmitted = once(runtime, 'change', { signal: AbortSignal.timeout(1000) });
    for (const release of resolutions.values()) release();
    await firstSubmitted;
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
    t.diagnostic(JSON.stringify({ configured: dispatchCapacity(app).limit, pendingPreflight: synchronousEntries, submissions }));
  } finally {
    for (const active of runtime.active.values()) {
      active.state = 'completed';
      active.completion.resolve();
    }
    runtime.active.clear();
    stop();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(synchronousEntries.length, 1, 'the first admitted preflight must reserve the seat');
  assert.equal(submissions.length, 1, 'only one native submission can be active at once');
});

test('a removed queue item remains readable as a receipt but cannot be removed twice', () => {
  const binding = turn('cursor', 'session', 'backend');
  const queue = queueFixture('cursor', 'audit-consumed', path.join(root, 'consumed.json'), new EventEmitter());
  queue.enqueue(binding, { requestId: 'old', text: 'first' });
  assert.equal(queue.action(binding, 'old', 'remove').state, 'CANCELLED');
  assert.deepEqual(queue.list(binding), []);
  assert.throws(() => queue.action(binding, 'old', 'remove'), { code: 'queue_item_not_found' });
  assert.equal(queue.action(binding, 'old', 'read').state, 'CANCELLED');
});

test('same-tick ACP queue insertions preserve user FIFO', async t => {
  const app = 'cursor', source = 'audit-fifo';
  const order = [];
  const runtime = Object.assign(new EventEmitter(), { active: new Map(), async start(_binding, { requestId, beforeSubmit }) {
    beforeSubmit();
    order.push(requestId);
    return { completion: { promise: Promise.resolve() }, state: 'completed' };
  } });
  const queue = queueFixture(app, source, path.join(root, 'fifo.json'), runtime);
  const binding = turn(app, 'fifo-session', 'backend');
  const realNow = Date.now;
  try {
    Date.now = () => 1775555555000;
    queue.enqueue(binding, { requestId: 'z-first', text: 'first' });
    queue.enqueue(binding, { requestId: 'a-second', text: 'second' });
  } finally { Date.now = realNow; }
  const stop = queue.start();
  try { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); }
  finally { stop(); }
  t.diagnostic(JSON.stringify({ enqueued: ['z-first', 'a-second'], submitted: order }));
  assert.deepEqual(order, ['z-first', 'a-second']);
});

test('legacy same-tick queue preserves original insertion order on reload', async () => {
  const app = 'cursor';
  const binding = turn(app, 'legacy-fifo-session', 'backend');
  const file = path.join(root, 'legacy-fifo.json');
  const expected = ['z-original', 'a-later'];
  fs.writeFileSync(file, JSON.stringify(expected.map(id => ({
    id, binding, input: id, text: id, state: 'QUEUED', order: 1,
  }))));
  const submitted = [];
  const runtime = Object.assign(new EventEmitter(), { active: new Map(), async start(_binding, { requestId, beforeSubmit }) {
    beforeSubmit();
    submitted.push(requestId);
    return { completion: { promise: Promise.resolve() }, state: 'completed' };
  } });
  const stop = queueFixture(app, 'audit-legacy-fifo', file, runtime).start();
  try { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); }
  finally { stop(); }
  assert.deepEqual(submitted, expected);
});

test('Grok ACP holder identifies the backend transport used for session deduplication', async t => {
  const app = 'cursor', source = 'audit-transport';
  const runtime = Object.assign(new EventEmitter(), { active: new Map() });
  const binding = { ...turn(app, 'transport-session', 'backend'), transportId: 'cursor:acp', origin: source };
  runtime.active.set(binding.threadId, { binding, requestId: 'active', accepted: true, pending: new Map(),
    startedAt: Date.now(), nativeObservedAt: Date.now() });
  const queue = queueFixture(app, source, path.join(root, 'transport.json'), runtime);
  const stopQueue = queue.start();
  // The collector's second record is a duplicate view of this native ACP session.
  const { registerDispatchActivity, otherDispatchHolder } = await import('../../server/core/dispatch-capacity.mjs');
  try {
    const exact = otherDispatchHolder(binding);
    registerDispatchActivity('mcp', () => [{ ...binding, id: 'same-session-view', nativeObservedAt: Date.now() }]);
    const seen = dispatchCapacity(app, { details: true });
    t.diagnostic(JSON.stringify({ exact, inUse: seen.inUse, holders: seen.holders.map(rows => rows.map(({source, windowId}) => ({source, windowId}))) }));
    assert.equal(exact, true, 'look up the real queue holder using a valid backend session address');
    assert.equal(seen.inUse, 1, 'exact views of one native conversation occupy one seat');
  } finally {
    stopQueue();
    registerDispatchActivity('mcp', () => []);
  }
});

test('AGY Desktop and ACP reserve independent seats for the same native ID', async () => {
  const { registerDispatchActivity } = await import('../../server/core/dispatch-capacity.mjs');
  const base = { ...turn('agy', 'shared-native-id', ''), nativeObservedAt: Date.now() };
  const reports = [
    { ...base, id: 'original-acp', transportId: 'agy:acp' },
    { ...base, id: 'duplicate-acp', transportId: 'agy:acp' },
    { ...base, id: 'desktop', windowId: 'desktop', transportId: 'agy:desktop' },
  ];
  registerDispatchActivity('mcp', () => reports);
  try { assert.equal(dispatchCapacity('agy').inUse, 2); }
  finally { registerDispatchActivity('mcp', () => []); }
});

const appTests = [
  ['cursor', 'backend', 'grok-acp-next-turn.json', grokQueue, stub => createGrokTask({ ...stub, allowWorkspace: () => true })],
  ['devin', 'backend', 'devin-acp-next-turn.json', devinAcpQueue, stub => createDevinAcpTask({ ...stub, allows: () => true })],
  ['agy', '', 'agy-next-turn.json', agyQueue, stub => createAgyTaskAdapter(agentDefinitions.agy, { ...stub, desktop: { list: async () => [] }, allowWorkspace: () => true })],
];
for (const [app, windowId, file, queue, makeAdapter] of appTests) {
  test(app + ' automatically reuses an idle session after a historical queue UNKNOWN', async t => {
    const binding = turn(app, 'idle-' + app, windowId);
    const pendingBinding = turn(app, 'pending-' + app, windowId);
    fs.writeFileSync(path.join(state, file), JSON.stringify([
      { id: 'pre-restart-' + app, binding, state: 'SUBMITTING', input: 'old prompt', text: 'old prompt', order: 1 },
      { id: 'queued-' + app, binding: pendingBinding, state: 'QUEUED', input: 'pending', text: 'pending', order: 2 },
    ]));
    assert.equal(queue.list(binding)[0].state, 'UNKNOWN');
    let native = binding;
    const runtime = { active: new Map(), fresh: new Map(), sessions: new Map() };
    const driver = {
      runtime: { probe: async () => ({ available: true }) },
      session: { listSessions: async () => [{ id: native.threadId, sessionId: native.threadId,
        cwd: project, busy: false, held: false, state: 'idle' }] },
    };
    const adapted = makeAdapter({ runtime, driver });
    const plain = await adapted.listSessions(context, { project_path: project });
    const actual = await adapted.listSessions(context, { routing: { app, project: fusionProject(project), when: 'idle' } });
    t.diagnostic(JSON.stringify({ plainCount: plain.sessions.length, reason: actual.route?.reason,
      reused: actual.route?.thread_id ?? null }));
    assert.equal(plain.sessions.length, 1);
    assert.equal(actual.route?.thread_id, binding.threadId, 'UNKNOWN is visible for review but does not impose dispatch ordering');
    native = pendingBinding;
    const pending = await adapted.listSessions(context, { routing: { app, project: fusionProject(project), when: 'idle' } });
    assert.equal(pending.route.reason, 'target_busy', 'an actual queued predecessor still owns its place');
  });
}

test('waiter lookup isolates an inaccessible source so ready siblings can be admitted', async t => {
  const app = 'cursor', source = 'audit-healthy-waiter';
  const unregisterBad = registerDispatchWaiters('audit-unavailable-waiter', () => {
    throw Object.assign(Error('fixture storage unavailable'), { code: 'EIO' });
  });
  const unregisterGood = registerDispatchWaiters(source, () => [{ id: 'known', order: 1 }]);
  try {
    const { nextDispatchWaiter } = await import('../../server/core/dispatch-capacity.mjs');
    let observed;
    try { observed = nextDispatchWaiter(app); } catch (error) { observed = { error: error.code }; }
    t.diagnostic(JSON.stringify({ observed }));
    assert.equal(observed?.source, source);
  } finally { unregisterBad(); unregisterGood(); }
});
