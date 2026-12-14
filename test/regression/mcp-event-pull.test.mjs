import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { addDevice } from '../../lib/auth.mjs';
import { publishTaskEvent } from '../../server/core/task-events.mjs';
import { createMcpEvents } from '../../server/integrations/ra-mcp/events.mjs';
import { createRemoteMcpServer } from '../../server/integrations/ra-mcp/server.mjs';
import { createWebhookDelivery } from '../../server/integrations/ra-mcp/webhook.mjs';

const target = 'fixture-relay';
const reader = { device: { id: 'fixture-owner' }, client: 'fixture-client-R', scope: 'ra:read' };
const controller = { device: reader.device, client: 'fixture-client-C', scope: 'ra:control' };
const secretKey = Buffer.alloc(24, 17);
const webhook = { mode: 'webhook', url: 'https://callback.example.test/events', secret: 'whsec_' + secretKey.toString('base64') };
const pull = { mode: 'pull' };
const taskKinds = ['integration_finished', 'completed', 'failed', 'cancelled', 'question_required', 'approval_required', 'blocked'];

function fixture(t, post) {
  assert(tmpdir().startsWith(import.meta.dirname + '/.test-'));
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'event-'));
  const project = name => {
    const root = path.join(directory, name);
    fs.mkdirSync(root, { recursive: true });
    return root;
  };
  const root = project('checkout');
  fs.mkdirSync(path.join(root, '.git'));
  const tasks = new Map(), durable = new Map(), posts = [], grants = new Set(), continuations = [];
  const tokenMap = new Map([['fixture-read', reader], ['fixture-control', controller],
    ['fixture-invalid-scope', { ...reader, scope: 'ra:metadata' }]]);
  const ownerKey = (device, client) => JSON.stringify([device, client]);
  const allow = access => grants.add(ownerKey(access.device.id, access.client));
  allow(reader);
  allow(controller);
  const auth = {
    issuer: 'http://fixture.local',
    token: req => tokenMap.get(req.headers.authorization?.slice(7)),
    canSubscribe: ({ device, client }) => grants.has(ownerKey(device, client)),
  };
  let events;
  const options = {
    auth, targetId: () => target,
    file: path.join(directory, 'events.json'), retry: [1],
    taskScopes: (owner, id) => tasks.has(id) && tasks.get(id).owner === owner ? [tasks.get(id)] : [],
    pendingEvents: () => Array.from(durable.values()), continuations: () => continuations, fusionRuns: () => [],
    recordOutbound: async (_owner, taskId, _event, id, result) => {
      durable.get(taskId).deliveries[id] = result;
    },
    delivery: createWebhookDelivery(async input => {
      const body = JSON.parse(input.body);
      posts.push({ ...input, body });
      return post?.(input, body) ?? (input.verify ? { status: 200, body: JSON.stringify({ challenge: body.challenge }) } : { status: 202 });
    }),
  };
  const restart = () => { events?.close(); events = createMcpEvents(options); };
  const call = (action, params, access = reader, signal) =>
    events.handle('events/' + action, params, access, () => true, undefined, signal);
  const spec = (kind = 'completed', filters = {}, delivery = pull) =>
    ({ name: kind === 'work.wakeup' ? kind : 'task.' + kind, arguments: { target, project_path: root, ...filters }, delivery });
  const emit = (kind, suffix, extra = {}, publish = true) => {
    const taskId = 'synthetic-' + suffix;
    const task = { owner: reader.device.id, source: 'mcp', app: 'codex', taskId, threadId: 'thread-' + suffix,
      project: root, name: 'task.' + kind, state: kind, occurrence: suffix, at: Date.now(),
      nativeMessageId: 'message-' + suffix, nativeTurnId: 'turn-' + suffix, ...extra };
    tasks.set(taskId, task);
    if (task.deliveries) durable.set(taskId, task);
    if (publish) publishTaskEvent(task);
    return task;
  };
  restart();
  t.after(() => events.close());
  return { auth, allow, register(token, access) { tokenMap.set(token, access); allow(access); }, revoke: access => grants.delete(ownerKey(access.device.id, access.client)), call,
    get events() { return events; }, posts, durable, continuations, spec, emit, restart, project, root, directory };
}

function ackParams(id, event) {
  const { name, timestamp, computer_id, project, native_message_id, native_turn_id } = event;
  const { task_id, thread_id } = event.data;
  return { id, event_id: event.event_id, verification: { name, timestamp, computer_id, project, task_id,
    thread_id, native_message_id, native_turn_id, evidence: 'synthetic fixture verified original event and task' } };
}

async function rpcFixture(t, f) {
  const mcp = createRemoteMcpServer(f.auth.issuer, { auth: f.auth, events: f.events, diagnostics: false });
  const socketPath = path.join(f.directory, 'rpc-' + randomUUID().slice(0, 8) + '.sock');
  const http = createServer((req, res) => void mcp.handle(req, res, new URL(req.url, f.auth.issuer)));
  await new Promise((resolve, reject) => { http.once('error', reject); http.listen(socketPath, resolve); });
  t.after(() => { mcp.close(); return new Promise(resolve => http.close(resolve)); });
  let id = 0;
  return (method, params, token = 'fixture-read') => new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method: method.includes('/') ? method : 'events/' + method, params });
    const headers = { host: 'fixture.local', accept: 'application/json, text/event-stream',
      'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) };
    const req = request({ socketPath, path: '/mcp', method: 'POST', headers }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        try { assert.equal(res.statusCode, 200); resolve(JSON.parse(text)); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('JSON-RPC pull subscriptions deliver all task events in cursor order and ACK by exact evidence without webhook requests', async t => {
  const f = fixture(t);
  const rpc = await rpcFixture(t, f);
  async function ok(...args) {
    const response = await rpc(...args);
    assert(!response.error, JSON.stringify(response.error));
    return response.result;
  }
  assert.equal((await rpc('list', {}, '')).error.code, -32024);
  assert.equal((await rpc('list', {}, 'fixture-invalid-scope')).error.code, -32024);
  const discovered = await ok('list', {});
  assert.deepEqual(discovered.events.map(x => x.name), [...taskKinds.map(kind => 'task.' + kind), 'feedback.resolved', 'work.wakeup']);
  for (const definition of discovered.events) assert.deepEqual(definition.delivery, ['webhook', 'pull']);
  const evidence = [];
  for (const kind of taskKinds) {
    const spec = f.spec(kind);
    const subscription = await ok('subscribe', spec);
    assert.equal(subscription.callback_available, false);
    assert.equal(subscription.callback_reason, 'pull_only');
    assert.equal(subscription.next_call.arguments.params.id, subscription.id);
    const { id } = subscription;
    f.emit(kind, kind + '-1');
    f.emit(kind, kind + '-2');
    f.emit(kind, kind + '-foreign', { project: f.project('different-checkout') });
    const page = await ok('pull', { id, cursor: '0' });
    assert.equal(page.cursor, '2');
    assert.deepEqual(page.events.map(event => event.cursor), ['1', '2']);
    assert.deepEqual(page.events.map(event => event.task_id), ['synthetic-' + kind + '-1', 'synthetic-' + kind + '-2']);
    for (const event of page.events) {
      assert.equal(event.name, 'task.' + kind);
      assert.equal(event.reason, 'pull_pending');
      assert.equal(event.data.state, kind);
    }
    assert.deepEqual((await ok('pull', { id, cursor: '1' })).events, [page.events[1]]);
    assert.equal((await rpc('pull', { id }, 'fixture-control')).error.code, -32024);
    const first = ackParams(id, page.events[0]);
    assert.equal((await rpc('ack', { ...first, verification: { ...first.verification, native_turn_id: 'wrong-turn' } })).error.code, -32024);
    const firstAck = await ok('ack', first);
    assert.equal(firstAck.delivery, 'handled');
    assert.deepEqual(await ok('ack', first), firstAck);
    assert.equal((await rpc('ack', { ...first, verification: { ...first.verification, evidence: 'different receipt' } })).error.code, -32602);
    assert.deepEqual((await ok('pull', { id, cursor: '0' })).events, [page.events[1]]);
    const secondAck = await ok('ack', ackParams(id, page.events[1]));
    assert.equal(secondAck.handled, true);
    const replay = await ok('pull', { id, cursor: '0' });
    const status = await ok('status', { id });
    assert.deepEqual(replay.events, []);
    assert.deepEqual([status.cursor, status.queue, status.held, status.handled, status.accepted, status.lastFailure],
      ['2', 0, 0, 2, 0, null]);
    const renewed = await ok('subscribe', { ...spec, ttlMs: 60000 });
    assert.equal(renewed.id, id);
    const unsubscribed = await ok('unsubscribe', spec);
    const statusAfterUnsubscribe = await rpc('status', { id });
    assert.equal(statusAfterUnsubscribe.error.code, -32024);
    evidence.push({ name: spec.name, subscribe: subscription, pull: page, acknowledgements: [firstAck, secondAck],
      pull_after_ack: replay, status_after_ack: status, renew: renewed, unsubscribe: unsubscribed,
      status_after_unsubscribe: statusAfterUnsubscribe.error });
  }
  const { id } = await ok('subscribe', f.spec('completed'), 'fixture-control');
  assert.equal((await ok('status', { id }, 'fixture-control')).mode, 'pull');
  assert.equal(f.posts.length, 0);
  console.log(JSON.stringify({ discovery: discovered.events.map(({ name, delivery }) => ({ name, delivery })),
    synthetic_pull_receipts: evidence, outbound_requests: f.posts.length }));
});

test('pull without wait_ms or with zero returns the same immediate result', { timeout: 2000 }, async t => {
  const f = fixture(t);
  const { id } = await f.call('subscribe', f.spec());
  const empty = await f.call('pull', { id });
  assert.deepEqual(empty, { id, cursor: '0', events: [], continuations: [], truncated: false });
  assert.deepEqual(await f.call('pull', { id, wait_ms: 0 }), empty);
  f.emit('completed', 'immediate');
  const ready = await f.call('pull', { id, cursor: '0' });
  assert.equal(ready.events[0].task_id, 'synthetic-immediate');
  assert.deepEqual(await f.call('pull', { id, cursor: '0', wait_ms: 0 }), ready);
  assert.deepEqual(await f.call('pull', { id, cursor: '0', wait_ms: 25000 }), ready);
});

test('JSON-RPC long pull wakes early for a matching event, preserves ACK and returns the current cursor on timeout', { timeout: 3000 }, async t => {
  const f = fixture(t);
  const rpc = await rpcFixture(t, f);
  const spec = f.spec('completed', { app: 'codex' });
  const subscribe = await rpc('subscribe', spec);
  const { id } = subscribe.result;
  const immediate = await rpc('pull', { id, cursor: '0' });
  assert.deepEqual(immediate.result.events, []);
  const start = performance.now();
  let returned = false;
  const waiting = rpc('pull', { id, cursor: '0', wait_ms: 25000 }).finally(() => { returned = true; });
  await delay(25);
  f.emit('completed', 'long-poll-wrong-app', { app: 'claude' });
  f.emit('failed', 'long-poll-wrong-kind');
  await delay(25);
  assert.equal(returned, false);
  f.emit('completed', 'long-poll-match');
  const early = await waiting;
  const earlyMs = Math.round(performance.now() - start);
  assert.equal(early.result.cursor, '1');
  assert.deepEqual(early.result.events.map(event => [event.cursor, event.task_id]), [['1', 'synthetic-long-poll-match']]);
  const ack = await rpc('ack', ackParams(id, early.result.events[0]));
  assert.equal(ack.result.delivery, 'handled');
  const timeoutStart = performance.now();
  const timeout = await rpc('pull', { id, cursor: '0', wait_ms: 40 });
  const timeoutMs = Math.round(performance.now() - timeoutStart);
  assert(timeoutMs >= 40);
  assert.deepEqual(timeout.result, { ...immediate.result, cursor: '1' });
  const invalidWait = await rpc('pull', { id, wait_ms: 25001 });
  assert.equal(invalidWait.error.data.reason, 'invalid_wait_ms');
  const removed = rpc('pull', { id, cursor: '1', wait_ms: 25000 });
  await delay(25);
  const unsubscribe = await rpc('unsubscribe', spec);
  assert.deepEqual(unsubscribe.result, {});
  const afterUnsubscribe = await removed;
  assert.equal(afterUnsubscribe.error.code, -32024);
  assert.equal(f.posts.length, 0);
  console.log(JSON.stringify({ synthetic_long_poll_receipts: { subscribe, immediate, early, earlyMs, ack, timeout,
    timeoutMs, invalidWait, unsubscribe, afterUnsubscribe }, outbound_requests: f.posts.length }));
});

test('pull rejects invalid wait_ms and other event methods reject the new field', async t => {
  const f = fixture(t);
  const { id } = await f.call('subscribe', f.spec());
  for (const wait_ms of [null, -1, 1.5, 25001, '100', true]) {
    await assert.rejects(f.call('pull', { id, wait_ms }), { code: -32602, data: { reason: 'invalid_wait_ms' } });
  }
  await assert.rejects(f.call('status', { id, wait_ms: 0 }), { code: -32602 });
  await assert.rejects(f.call('pull', { id, wait_ms: 25000 }, controller), { code: -32024 });
});

test('unsubscribe promptly ends all outstanding pulls for that subscription', { timeout: 2000 }, async t => {
  const f = fixture(t);
  const spec = f.spec();
  const { id } = await f.call('subscribe', spec);
  const checks = [1, 2].map(() => assert.rejects(f.call('pull', { id, wait_ms: 25000 }), { code: -32024 }));
  await f.call('unsubscribe', spec);
  await Promise.all(checks);
});

test('concurrent pulls all wake for a matching cursor without consuming retention', { timeout: 2000 }, async t => {
  const f = fixture(t);
  const { id } = await f.call('subscribe', f.spec());
  const pulls = Array.from({ length: 3 }, () => f.call('pull', { id, wait_ms: 25000 }));
  let laterReturned = false;
  const later = f.call('pull', { id, cursor: '1', wait_ms: 25000 }).finally(() => { laterReturned = true; });
  const before = await f.call('status', { id });
  assert.deepEqual([before.queue, before.held, before.overflow], [0, 0, 0]);
  f.emit('completed', 'concurrent-first');
  const results = await Promise.all(pulls);
  assert.deepEqual(results, Array(3).fill(results[0]));
  assert.deepEqual(results[0].events.map(event => event.cursor), ['1']);
  assert.equal(laterReturned, false);
  f.emit('completed', 'concurrent-second');
  assert.deepEqual((await later).events.map(event => event.cursor), ['2']);
  assert.equal((await f.call('status', { id })).held, 2);
});

test('long pull ends when its subscription expires', { timeout: 2000 }, async t => {
  const f = fixture(t);
  const { id } = await f.call('subscribe', { ...f.spec(), ttlMs: 50 });
  await assert.rejects(f.call('pull', { id, wait_ms: 25000 }), { code: -32024 });
});

test('long pull observes a shortened expiry after subscription renewal', { timeout: 2000 }, async t => {
  const f = fixture(t);
  const spec = f.spec();
  const { id } = await f.call('subscribe', spec);
  const waiting = assert.rejects(f.call('pull', { id, wait_ms: 25000 }), { code: -32024 });
  assert.equal((await f.call('subscribe', { ...spec, ttlMs: 50 })).id, id);
  await waiting;
});

test('long pulls end on request cancellation and service shutdown', { timeout: 2000 }, async t => {
  const f = fixture(t);
  const { id } = await f.call('subscribe', f.spec());
  const { id: otherId } = await f.call('subscribe', f.spec('failed'));
  const abort = new AbortController();
  const cancelled = assert.rejects(f.call('pull', { id, wait_ms: 25000 }, reader, abort.signal), { code: -32024 });
  const closing = [id, otherId].map(subscriptionId =>
    assert.rejects(f.call('pull', { id: subscriptionId, wait_ms: 25000 }), { code: -32024 }));
  abort.abort();
  await cancelled;
  f.events.close();
  await Promise.all(closing);
});

test('manual work wakeups are visible to an outstanding pull', { timeout: 2000 }, async t => {
  const f = fixture(t);
  const { id } = await f.call('subscribe', f.spec('work.wakeup'));
  const waiting = f.call('pull', { id, wait_ms: 25000 });
  const receipt = f.events.manualWakeup({ action: 'wake', request_id: 'synthetic-long-work-wakeup',
    subscription_id: id, project_path: f.root }, 1000);
  assert.equal(receipt.state, 'queued');
  assert.deepEqual((await waiting).events.map(event => [event.event_id, event.data.request_id]),
    [[receipt.event_id, receipt.request_id]]);
  assert.equal(f.posts.length, 0);
});

test('opt-in long pull reads the existing webhook fallback without changing webhook delivery', { timeout: 2000 }, async t => {
  const f = fixture(t, input => input.verify ? undefined : { status: 400 });
  const { id } = await f.call('subscribe', f.spec('completed', {}, webhook));
  const waiting = f.call('pull', { id, wait_ms: 25000 });
  f.emit('completed', 'long-poll-webhook-fallback');
  const fallback = await waiting;
  assert.deepEqual(fallback.events.map(event => [event.reason, event.task_id]),
    [['delivery_failed', 'synthetic-long-poll-webhook-fallback']]);
  assert.deepEqual(await f.call('pull', { id }), fallback);
  assert.deepEqual(f.posts.map(post => Boolean(post.verify)), [true, false]);
});

test('pull subscription backfill only retains matching events for the new pull subscription', async t => {
  const f = fixture(t);
  const { id: webId } = await f.call('subscribe', f.spec('completed', {}, webhook));
  f.emit('completed', 'historical-backfill', { deliveries: {} }, false);
  const { id } = await f.call('subscribe', f.spec());
  const page = await f.call('pull', { id });
  assert.deepEqual(page.events.map(row => row.task_id), ['synthetic-historical-backfill']);
  assert.equal((await f.call('status', { id: webId })).queue, 0);
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].verify, true);
});

test('pull overflow retains ACK evidence, preserves cursor order across freed slots and survives store reload', async t => {
  const f = fixture(t);
  const { id } = await f.call('subscribe', f.spec());
  for (let i = 1; i <= 130; i++) f.emit('completed', String(i), { deliveries: {} });
  const status = await f.call('status', { id });
  assert.deepEqual([status.held, status.overflow, status.cursor], [128, 2, '130']);
  const page = await f.call('pull', { id });
  const first = ackParams(id, page.events[0]);
  const overflow = ackParams(id, page.events[128]);
  const firstAck = await f.call('ack', first);
  assert.equal((await f.call('ack', overflow)).handled, true);
  assert.equal(f.durable.get(overflow.verification.task_id).deliveries[id].state, 'handled');
  f.emit('completed', '131');
  f.restart();
  const replay = await f.call('pull', { id, cursor: '0' });
  assert.deepEqual(replay.events.map(event => Number(event.cursor)), [
    ...Array.from({ length: 127 }, (_, i) => i + 2), 130, 131,
  ]);
  assert.deepEqual(await f.call('ack', first), firstAck);
  assert.equal((await f.call('status', { id })).lastFailure, null);
  assert.equal(f.posts.length, 0);
});

test('pull persists retention exhaustion without advancing the cursor and accepts new events after ACK', async t => {
  const f = fixture(t);
  const { id } = await f.call('subscribe', f.spec());
  f.emit('completed', 'capacity-base');
  const filename = path.join(f.directory, 'events.json');
  const [row] = JSON.parse(fs.readFileSync(filename, 'utf8'));
  const [template] = row.held;
  const seed = Array.from({ length: 1152 }, (_, i) => ({ ...template, cursor: String(i + 1),
    event: { ...template.event, eventId: 'evt_synthetic_capacity_' + (i + 1) } }));
  Object.assign(row, { held: seed.slice(0, 128), overflow: seed.slice(128), cursorAt: 1152 });
  fs.writeFileSync(filename, JSON.stringify([row]));
  f.restart();
  f.emit('completed', 'capacity-missed');
  f.restart();
  const saturated = await f.call('status', { id });
  assert.deepEqual([saturated.held, saturated.overflow, saturated.cursor], [128, 1024, '1152']);
  assert.equal(saturated.retentionExhausted.reason, 'pull_pending');
  assert.deepEqual(await f.call('pull', { id, cursor: '1152' }), {
    id, cursor: '1152', events: [], continuations: [], truncated: true,
  });
  const compact = params => f.events.callTool('pull_events', { id, ...params }, reader, () => true);
  const compactPage = await compact({ limit: 100 });
  assert.equal(compactPage.events.length, 100);
  assert.equal(compactPage.cursor, '100');
  assert.equal(compactPage.has_more, true);
  assert.equal(compactPage.truncated, true);
  assert.equal((await compact({ cursor: '1152', wait_ms: 500 })).truncated, true);
  const { events: [overflow] } = await f.call('pull', { id, cursor: '1151' });
  await f.call('ack', ackParams(id, overflow));
  f.emit('completed', 'capacity-new');
  const next = await f.call('pull', { id, cursor: '1152' });
  assert.deepEqual(next.events.map(event => [event.task_id, event.cursor]), [['synthetic-capacity-new', '1153']]);
  assert.equal(next.truncated, true);
  assert.equal(f.posts.length, 0);
});

test('pull and webhook share scope, project checks, owner quota and expiry', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = fixture(t);
  const nested = path.join(f.root, 'src');
  fs.mkdirSync(nested);
  const spec = f.spec();
  const both = await Promise.all([f.call('subscribe', { ...spec, ttlMs: 30000 }),
    f.call('subscribe', { ...spec, delivery: webhook, ttlMs: 30000 })]);
  const [pullId, webId] = both.map(row => row.id);
  assert.notEqual(pullId, webId);
  assert.equal(both[0].refreshBefore, both[1].refreshBefore);
  const oldWebhookId = 'sub_' + createHash('sha256').update(JSON.stringify([
    { device: reader.device.id, client: reader.client }, webhook.url, spec.name, spec.arguments,
  ])).digest('hex');
  assert.equal(webId, oldWebhookId);
  assert.equal((await f.call('subscribe', { ...f.spec('completed', { project_path: nested }), ttlMs: 30000 })).id, pullId);
  await assert.rejects(f.call('subscribe', { ...spec, delivery: { ...pull, url: webhook.url } }), { code: -32602 });
  await assert.rejects(f.call('subscribe', { ...spec, ttlMs: 0 }), { code: -32602 });
  await assert.rejects(f.call('subscribe', f.spec('completed', { task_id: 'not-owned' })), { code: -32024 });
  await assert.rejects(f.call('subscribe', f.spec('completed', { target: 'other-host' })), { code: -32024 });
  for (let i = 0; i < 14; i++) await f.call('subscribe', f.spec('completed', { project_path: f.project('quota-' + i) }));
  const excess = f.spec('completed', { project_path: f.project('excess') });
  await assert.rejects(f.call('subscribe', excess), { code: -32025 });
  await assert.rejects(f.call('subscribe', { ...excess, delivery: webhook }), { code: -32025 });
  for (const id of [pullId, webId]) assert.equal((await f.call('status', { id })).expiresAt, new Date(now + 30000).toISOString());
  await f.call('unsubscribe', f.spec('completed', { project_path: nested }));
  assert.equal((await f.call('status', { id: webId })).id, webId);
  const { id } = await f.call('subscribe', { ...excess, ttlMs: 8 * 86400000 }, controller);
  assert.equal((await f.call('status', { id }, controller)).expiresAt, new Date(now + 7 * 86400000).toISOString());
  f.revoke(controller);
  await assert.rejects(f.call('pull', { id }, controller), { code: -32024 });
  now += 30001;
  for (const id of [pullId, webId]) await assert.rejects(f.call('status', { id }), { code: -32024 });
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].verify, true);
});

test('work.wakeup coexists with the original signed webhook challenge and acknowledgement contract', async t => {
  const f = fixture(t);
  const pullSpec = f.spec('work.wakeup');
  const webSpec = f.spec('work.wakeup', {}, webhook);
  const { id: pullId } = await f.call('subscribe', pullSpec);
  const { id: webId } = await f.call('subscribe', webSpec);
  function wake(subscription_id, request_id) {
    return f.events.manualWakeup({ action: 'wake', project_path: f.root, subscription_id, request_id }, 1000);
  }
  const wakeupStatus = request_id => f.events.manualWakeup({ action: 'status', request_id });
  const p = wake(pullId, 'synthetic-pull-wakeup');
  assert.deepEqual(wake(pullId, p.request_id), p);
  const { events: [event] } = await f.call('pull', { id: pullId });
  assert.equal(event.data.request_id, p.request_id);
  assert.equal((await f.call('ack', ackParams(pullId, event))).platform_wake, 'not_observable');
  assert.equal(wakeupStatus(p.request_id).state, 'handled');
  assert.equal((await f.call('pull', { id: pullId })).events.length, 0);
  const w = wake(webId, 'synthetic-webhook-wakeup');
  for (let i = 0; wakeupStatus(w.request_id).state !== 'accepted' && i < 100; i++) await delay(5);
  assert.equal(wakeupStatus(w.request_id).reason, 'http_accepted');
  assert.equal(wakeupStatus(w.request_id).platform_wake, 'not_observable');
  assert.equal(f.posts.length, 2);
  assert.deepEqual(f.posts.map(post => post.headers['X-MCP-Subscription-Id']), [webId, webId]);
  for (const post of f.posts) {
    const { headers, body } = post;
    assert.equal(headers['webhook-signature'], 'v1,' + createHmac('sha256', secretKey)
      .update(headers['webhook-id'] + '.' + headers['webhook-timestamp'] + '.').update(JSON.stringify(body)).digest('base64'));
  }
  assert.equal(f.posts[0].body.type, 'verification');
  assert.equal(f.posts[1].body.data.request_id, w.request_id);
  const pending = wake(pullId, 'synthetic-cancelled-wakeup');
  await f.call('unsubscribe', pullSpec);
  assert.equal(wakeupStatus(pending.request_id).state, 'cancelled');
  assert.equal(wakeupStatus(p.request_id).state, 'handled');
});

test('webhook retry and failed-retention ACK keep their existing wire behavior', async t => {
  const f = fixture(t, input => input.verify ? undefined : { status: 503 });
  const { id } = await f.call('subscribe', f.spec('completed', {}, webhook));
  f.emit('completed', 'webhook-failed');
  let status;
  for (let i = 0; i < 100; i++) {
    status = await f.call('status', { id });
    if (status.held) break;
    await delay(5);
  }
  assert.equal(status.lastFailure.reason, 'retry_exhausted');
  assert.equal(f.posts.length, 3);
  const page = await f.call('pull', { id });
  const [event] = page.events;
  assert.equal(event.data, undefined);
  const ack = ackParams(id, { ...event, data: { task_id: event.task_id, thread_id: event.thread_id } });
  assert.equal((await f.call('ack', ack)).delivery, 'pending_or_unconfirmed');
  assert.equal((await f.call('pull', { id })).events[0].handled, true);
});


test('MCP tool pull coalesces kinds and preserves cursors, handling proofs and owner isolation across reconnects', async t => {
  const f = fixture(t);
  const { device } = addDevice('MCP tool event owner', { publicKey: 'offline-fixture-key' });
  const owner = { device, client: 'fixture-tool', scope: 'ra:read ra:control' };
  f.register('tool-owner', owner);
  f.register('tool-read-only', { ...owner, scope: 'ra:read' });
  f.register('tool-other-client', { ...owner, client: 'another-client' });
  let rpc = await rpcFixture(t, f);
  const call = async (name, action, params = {}, token = 'tool-owner') => {
    if (name === 'ra_control' && params.client_request_id === undefined && params.operation_id === undefined)
      params = { ...params, client_request_id: randomUUID() };
    const response = await rpc('tools/call', { name, arguments: { action, params } }, token);
    assert(!response.error, JSON.stringify(response.error));
    const packet = response.result;
    assert.equal(Object.hasOwn(packet, 'structuredContent'), false);
    return packet;
  };
  const read = async (...args) => {
    const packet = await call('ra_read', ...args);
    return toolPayload(packet);
  };
  const control = (...args) => call('ra_control', 'update_event_subscription', ...args);
  const discovery = (await rpc('tools/list', {}, 'tool-read-only')).result.tools;
  assert.deepEqual(discovery.map(tool => tool.name), ['rd_read']);
  assert(discovery[0].inputSchema.properties.action.enum.includes('pull_events'));
  assert.equal((await read('describe', { action: 'pull_events', detail: true })).inputSchema.properties.limit.default, 50);
  const selector = { action: 'subscribe', project_path: f.root, client_request_id: 'fixture-task-events' };
  assert((await control(selector, 'tool-read-only')).isError);
  const created = toolPayload(await control(selector));
  assert.equal(created.state, 'SUCCEEDED');
  const { id } = created.result;
  assert.equal(toolPayload(await control(selector)).operation_id, created.operation_id);
  assert.equal(toolPayload(await control({ ...selector, app: 'codex' })).error, 'operation_id_conflict');
  assert.equal((await read('operation_status', { operation_id: created.operation_id }, 'tool-other-client')).error, 'operation_not_found');
  assert.equal((await read('operation_status', { operation_id: created.operation_id }, 'tool-read-only')).result.id, id);
  const lookup = { action: 'update_event_subscription', client_request_id: selector.client_request_id };
  assert.equal((await read('operation_status', lookup, 'tool-read-only')).operation_id, created.operation_id);
  assert.equal((await read('operation_status', lookup, 'tool-other-client')).error, 'operation_not_found');
  assert.deepEqual((await read('list_event_subscriptions', {}, 'tool-other-client')).subscriptions, []);
  assert.equal((await read('pull_events', { id }, 'tool-other-client')).error, 'event_access_denied');

  const blocked = f.project('other-project');
  fs.mkdirSync(path.join(blocked, '.git'));
  const continuation = { owner: device.id, source: 'mcp', app: 'codex', task_id: 'uncertain-task',
    taskId: 'uncertain-task', project: f.root, thread_id: 'uncertain-thread', waiting_reason: 'native_receipt_pending', next_action: 'get_task', at: Date.now() };
  f.continuations.push(continuation, { ...continuation, task_id: 'other-project', project: blocked },
    { ...continuation, task_id: 'other-owner', owner: 'another-device' });
  const emit = (kind, suffix, extra) => f.emit(kind, suffix, { owner: device.id, ...extra });
  emit('completed', 'exact-task', { project: blocked });
  const taskSelector = { op: 'subscribe', task_id: 'synthetic-exact-task', client_request_id: 'exact-task-events' };
  const invalid = { ...taskSelector, client_request_id: 'invalid-task-replay', replay: true };
  const rejected = toolPayload(await control(invalid));
  assert.equal(rejected.error, 'invalid_replay');
  assert.deepEqual(rejected.field_rules.replay.enum, ['retained', 'from_now']);
  assert.match(rejected.hint, /from_now/);
  for (const params of [{ operation_id: rejected.operation_id }, { action: lookup.action, client_request_id: invalid.client_request_id }]) {
    const receipt = await read('operation_status', params);
    assert.equal(receipt.operation_id, rejected.operation_id);
    assert.equal(receipt.error, 'invalid_replay');
    assert.equal(receipt.state, 'FAILED');
  }
  assert.equal(toolPayload(await control(invalid)).operation_id, rejected.operation_id);
  assert.equal(toolPayload(await control({ ...invalid, replay: 'retained' })).error, 'operation_id_conflict');
  const exact = toolPayload(await control({ ...taskSelector, replay: 'retained' }));
  assert.equal(exact.state, 'SUCCEEDED');
  assert.equal(toolPayload(await control({ ...taskSelector, op: undefined, action: 'subscribe', replay: 'retained' })).operation_id, exact.operation_id);
  assert.equal(toolPayload(await control({ op: 'unsubscribe', id: exact.result.id })).state, 'SUCCEEDED');

  const pending = read('pull_events', { id, cursor: '0', wait_ms: 1000 }, 'tool-read-only');
  await delay(25);
  emit('approval_required', 'first');
  const early = await pending;
  assert.equal(early.events[0].name, 'task.approval_required');
  emit('completed', 'second');
  emit('failed', 'excluded', { project: blocked });
  f.emit('failed', 'excluded-owner');
  const index = (await read('list_event_subscriptions', {}, 'tool-read-only')).subscriptions;
  assert.equal(index.length, 1);
  assert.equal(index[0].name, 'task.*');
  assert.equal(index[0].pending, 2);
  assert.equal(index[0].latest_cursor, '2');
  assert.equal((await read('pull_events', { id, cursor: '3' })).error, 'invalid_event_parameters');
  const page = await read('pull_events', { id, limit: 1 });
  assert.equal(page.has_more, true);
  assert.equal(page.cursor, '1');
  assert.equal(page.events[0].event_id, early.events[0].event_id);
  assert.equal(page.continuations, undefined);
  const recovery = await read('pull_events', { id, limit: 1, include_continuations: true });
  assert.equal(recovery.cursor, page.cursor);
  assert.deepEqual(recovery.events, page.events);
  assert.deepEqual(recovery.continuations.map(row => row.task_id), [continuation.task_id]);
  const later = await read('pull_events', { id, cursor: page.cursor });
  assert.equal(later.cursor, '2');
  assert.equal(later.has_more, false);
  assert.equal(later.events[0].name, 'task.completed');
  assert.equal(later.continuations, undefined);
  const quiet = await read('pull_events', { id, cursor: later.cursor, wait_ms: 1, include_continuations: true });
  assert.deepEqual(quiet.events, []);
  assert.deepEqual(quiet.continuations, recovery.continuations);
  const raw = await rpc('pull', { id }, 'tool-owner');
  assert.equal(raw.result.events.length, 2);
  assert.equal(raw.result.events[0].event_id, page.events[0].event_id);

  const first = page.events[0];
  const fullProof = ackParams(id, first);
  fullProof.verification.computer_id = first.data.computer_id;
  assert.equal((await rpc('ack', { ...fullProof, verification: { ...fullProof.verification, native_turn_id: 'incorrect' } }, 'tool-owner')).error.code, -32024);
  assert.equal(toolPayload(await control({ action: 'ack', ...fullProof })).error, 'invalid_event_parameters');
  const proof = { action: 'ack', id, event_id: first.event_id,
    verification: { ack_ref: first.ack_ref, evidence: fullProof.verification.evidence } };
  assert.equal(toolPayload(await control({ ...proof, client_request_id: 'fixture-ack' })).result.handled, true);
  const reordered = Object.fromEntries(Object.entries(proof.verification).reverse());
  assert.equal(toolPayload(await control({ ...proof, verification: reordered, client_request_id: 'fixture-ack' })).result.handled, true);
  assert.equal(toolPayload(await control({ ...proof, verification: { ...proof.verification, evidence: 'different evidence' } })).error, 'event_receipt_conflict');

  f.restart();
  rpc = await rpcFixture(t, f);
  assert.equal((await read('list_event_subscriptions')).subscriptions[0].id, id);
  const replay = await read('pull_events', { id });
  assert.deepEqual(replay.events.map(event => event.event_id), [later.events[0].event_id]);
  assert.equal((await read('pull_events', { id, cursor: replay.cursor })).events.length, 0);
  assert.equal(toolPayload(await control({ action: 'subscribe', project_path: f.root })).result.id, id);
  const event = replay.events[0];
  assert.equal(event.ack_ref, later.events[0].ack_ref, 'ACK reference survives persisted subscription recovery');
  const evidence = 'verified exact completion in fixture';
  const short = { action: 'ack', id, event_id: event.event_id, verification: { ack_ref: event.ack_ref, evidence } };
  assert.match(event.ack_ref, /^[a-f0-9]{32}$/);
  assert.equal(toolPayload(await control(short, 'tool-other-client')).error, 'event_access_denied');
  assert((await control(short, 'tool-read-only')).isError);
  assert.equal(toolPayload(await control({ ...short, verification: { ...short.verification, ack_ref: page.events[0].ack_ref } })).error, 'event_access_denied');
  assert.equal(toolPayload(await control({ ...short, verification: { ack_ref: event.ack_ref } })).error, 'invalid_event_parameters');
  const nativeProof = ackParams(id, event);
  Object.assign(nativeProof.verification, { computer_id: event.data.computer_id, evidence });
  const shortPacket = await control(short);
  assert.equal(toolPayload(shortPacket).result.handled, true);
  assert.equal(toolPayload(shortPacket).result.verification, undefined);
  assert.deepEqual(toolPayload(await control(short)).result, toolPayload(shortPacket).result);
  const persisted = (await rpc('ack', nativeProof, 'tool-owner')).result;
  assert.equal(persisted.verification.native_turn_id, event.native_turn_id);
  assert.equal(persisted.verification.evidence, evidence);
  assert.equal(persisted.handledAt, toolPayload(shortPacket).result.handledAt);
  assert.deepEqual((await read('pull_events', { id })).events, []);
  const unsubscribe = { action: 'unsubscribe', id, client_request_id: 'fixture-unsubscribe' };
  const removed = toolPayload(await control(unsubscribe));
  assert.equal(removed.result.unsubscribed, true);
  assert.equal(toolPayload(await control(unsubscribe)).operation_id, removed.operation_id);
  assert.equal((await read('pull_events', { id })).error, 'event_access_denied');
});

test('exact directory and replay boundary survive renewal and restart', async t => {
  const f = fixture(t);
  const left = f.project('checkout/left'), right = f.project('checkout/right');
  f.emit('completed', 'retained', { project: left, at: Date.now() - 60_000, deliveries: {} }, false);
  const wide = await f.call('subscribe', f.spec('completed', { project_path: left }));
  assert.deepEqual(wide.scope, { project: f.root, match: 'workspace', requested_project: left });
  assert.equal((await f.call('pull', { id: wide.id })).events.length, 1);
  const spec = f.spec('completed', { project_path: left, project_match: 'directory', replay: 'from_now' });
  const exact = await f.call('subscribe', spec);
  assert.notEqual(exact.id, wide.id);
  assert.deepEqual(exact.scope, { project: left, match: 'directory' });
  assert.equal(exact.replay.mode, 'from_now');
  assert.equal((await f.call('pull', { id: exact.id })).events.length, 0);
  f.emit('completed', 'left', { project: left, deliveries: {} });
  f.emit('completed', 'right', { project: right, deliveries: {} });
  f.restart();
  const renewed = await f.call('subscribe', spec);
  assert.equal(renewed.id, exact.id);
  assert.deepEqual(renewed.replay, exact.replay);
  const events = (await f.call('pull', { id: exact.id })).events;
  assert.deepEqual(events.map(event => event.data.task_id), ['synthetic-left']);
});
