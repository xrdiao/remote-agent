import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createFixture } from './rust-fixture.mjs';

async function openRelay(t, fixture, events) {
  const [{ listDevices, computerId }, { createRustMcpTaskPort, createRustHubAuthority },
    { createRemoteMcpServer }, { installRustHostJournal }, { toolPayload }] = await Promise.all([
    import('../../lib/auth.mjs'), import('../../server/core/mcp.mjs'), import('../../server/integrations/ra-mcp/server.mjs'),
    import('../../server/core/rust-host-journal.mjs'), import('../../lib/mcp-tool-result.mjs'),
  ]);
  const device = listDevices()[0];
  const access = { device, client: 'maintenance', scope: 'ra:read ra:control' };
  const runtime = { request: fixture.call };
  const stopJournal = installRustHostJournal(runtime);
  const taskPort = createRustMcpTaskPort(runtime, computerId, createRustHubAuthority());
  let mcp;
  const server = http.createServer((req, res) => mcp.handle(req, res, new URL(req.url, origin)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const token = randomUUID();
  t.after(async () => {
    mcp?.close();
    stopJournal();
    await new Promise(resolve => server.close(resolve));
  });
  mcp = createRemoteMcpServer(origin, { taskPort, diagnostics: false, auth: {
    issuer: origin, resource: origin + '/mcp', clientKind: () => 'fixture',
    token: req => req.headers.authorization === 'Bearer ' + token ? access : undefined,
    canDispatch: owner => owner.device === device.id && owner.client === access.client,
  } });
  let seq = 0;
  return async (name, action, params) => {
    const response = await fetch(origin + '/mcp', { method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: { action, params } } }),
    });
    const { result } = await response.json();
    const receipt = toolPayload(result);
    assert.ok(receipt, JSON.stringify(result));
    if (result.isError && !(action === 'cancel_task' && receipt.state === 'UNKNOWN')) assert.fail(JSON.stringify(receipt));
    events.push({ action, receipt });
    return receipt;
  };
}

async function until(read, check) {
  const deadline = Date.now() + 10000;
  let last;
  do {
    last = await read();
    if (check(last)) return last;
    await sleep(80);
  } while (Date.now() < deadline);
  assert.fail('Missing expected receipt: ' + JSON.stringify(last));
}

test('RA Core monitors an approval, escalates once, preserves UNKNOWN on explicit abandon', { timeout: 30000 }, async t => {
  const previous = process.env.RA_HEALTH_CONFIG;
  t.after(() => {
    if (previous === undefined) delete process.env.RA_HEALTH_CONFIG;
    else process.env.RA_HEALTH_CONFIG = previous;
  });
  const policy = { idle_timeout: 30, stuck_timeout: 1, stuck_patterns: ['confirm access'], max_nudges: 1,
    nudge: 'Report the blocker to the dispatcher.' };
  process.env.RA_HEALTH_CONFIG = JSON.stringify({ codex: policy });
  const events = [];
  let submits = 0, nudges = 0, dispatch, stopping = false;
  const fixture = await createFixture({ capacity: 1, cancelConfirmationMs: 250, transport: 'stdio',
    async driverRequest({ method, params }) {
      const { task_id, operation_id, attempt_id, task } = params;
      const identity = { task_id, operation_id, attempt_id, thread_id: 'health-thread', native_request_id: task_id,
        native_message_id: 'health-message', native_turn_id: 'health-turn' };
      if (method === 'driver_execute') {
        if (params.action === 'cancel_task') {
          stopping = true;
          return { ...identity, acknowledged: false };
        }
        assert.equal(params.action, 'submit_task');
        submits++;
        dispatch = attempt_id;
        return { ...identity, app: task.app, project_path: task.project, window_id: 'backend',
          transport: 'codex:app-server', state: 'ACKNOWLEDGED' };
      }
      if (method === 'driver_nudge') {
        nudges++;
        assert.equal(params.message, policy.nudge);
        const { sendHealthNudge } = await import('../../server/core/rust-health.mjs');
        const adapter = {
          async readTaskNativeProgress() {
            return { nativeTurnId: 'health-turn', lastUserMessageId: 'health-message', pending: { native: true } };
          },
          async sendNativeMessage(device, request, auth) {
            auth.beforeSubmit();
            events.push({ action: 'nudge', request });
            return { request_id: request.operation_id, thread_id: request.thread_id, state: 'ACKNOWLEDGED' };
          },
        };
        return sendHealthNudge(params, adapter, { id: task.device }, task.project, () => {}, () => true);
      }
      assert.equal(method, 'driver_observe');
      if (stopping) return { ...identity, exact: false };
      return { ...identity, exact: true, occupancy: 'active', state: 'WAITING',
        pending: { id: 'health-approval', kind: 'permission', native: true }, output: 'Confirm access' };
    },
  });
  t.after(() => fixture.close());
  const call = (action, args) => fixture.call(action, args, 'maintenance', 'mcp-oauth');
  const mcp = await openRelay(t, fixture, events);
  const { task_id } = await mcp('ra_control', 'submit_task', { app: 'codex', project_path: fixture.project,
    prompt: 'Health fixture', session_policy: 'new', client_request_id: 'monitor-1' });
  const status = async () => (await call('get_task', { task_id, mcp_v3: true, observe: false })).task;
  const capacity = async () => (await call('capacity_snapshot', { app: 'codex' })).capacity[0];
  const reading = await until(status, x => x.worker_health?.phase === 'nudged' && x.worker_health.delivery === 'ACKNOWLEDGED');
  assert.equal(reading.worker_health.reason, 'stuck');
  assert.equal(reading.state, 'WAITING');
  events.push({ worker_health: reading.worker_health, capacity: await capacity() });
  assert.equal(events.at(-1).capacity.inUse, 1);
  const projected = await mcp('ra_read', 'get_task', { task_id });
  assert.equal(projected.worker_health.nudge_id, reading.worker_health.nudge_id);
  const escalation = await mcp('ra_read', 'mail_wait', { wait_ms: 5000 });
  assert.equal(escalation.messages[0]?.kind, 'escalation', JSON.stringify(escalation));
  assert.equal(JSON.parse(escalation.messages[0].body).dispatch_id, dispatch);
  await t.test('Task Mailbox previews without advancing, claims one batch and acknowledges exact IDs', async () => {
    const mailbox = 'task:' + task_id;
    for (const body of ['one','two','three']) {
      const sent = await mcp('rd_control', 'mail_send', { to: mailbox, kind: 'note', body, client_request_id: 'send-' + body });
      assert.equal(sent.state, 'SUCCEEDED');
      assert.equal(sent.next_call, undefined);
    }
    const page = await mcp('rd_read', 'mail_peek', { mailbox, limit: 2 });
    assert.equal(page.unread_count, 3);
    assert.deepEqual(page.messages.map(m => m.body), ['one','two']);
    const { name, arguments: next } = page.next_call;
    const tail = await mcp(name, next.action, next.params);
    assert.deepEqual(tail.messages.map(m => m.body), ['three']);
    const request = { mailbox, limit: 2, client_request_id: 'batch-read' };
    const read = await mcp('rd_control', 'mail_read', request);
    assert.deepEqual(read.result.messages.map(m => m.body), ['one','two']);
    assert.equal(read.unread_count, 1);
    assert.equal(read.result.unread_count, undefined);
    assert.equal(read.id, undefined);
    assert.deepEqual(await mcp('rd_read', 'operation_status', { operation_id: read.operation_id }), read);
    assert.equal(read.next_call, undefined);
    assert.deepEqual(await mcp('rd_control', 'mail_read', request), read);
    assert.equal(read.state, 'SUCCEEDED');
    assert.deepEqual(await mcp('rd_read', 'mail_status', { write_action:'mail_read', client_request_id:request.client_request_id }), read);
    const ack = await mcp('rd_control', 'mail_ack', {
      mailbox, message_ids: page.messages.map(m => m.message_id), client_request_id: 'batch-ack',
    });
    assert.equal(ack.unread_count, 1);
    assert.equal(ack.next_call, undefined);
    const last = await mcp('rd_read', 'mail_wait', { mailbox, limit: 1, wait_ms: 500 });
    assert.equal(last.messages[0].body, 'three');
  });
  const stop = await mcp('ra_control', 'cancel_task', { task_id, client_request_id: 'stop-1' });
  assert.equal(stop.error, 'stop_unknown');
  const unknown = await until(status, x => x.state === 'UNKNOWN');
  assert.equal(unknown.error, 'stop_unknown');
  events.push({ action: 'stop', state: unknown.state, error: unknown.error, capacity: await capacity() });
  assert.equal(events.at(-1).capacity.inUse, 1);
  const args = { task_id, dispatch_id: dispatch, client_request_id: 'abandon-1' };
  const abandon = await mcp('ra_control', 'task_abandon', args);
  assert.ok(abandon.operation_id);
  assert.equal(abandon.result.abandoned, true);
  assert.equal((await mcp('ra_control', 'task_abandon', args)).operation_id, abandon.operation_id);
  const original = await mcp('ra_read', 'operation_status', { action: 'task_abandon', client_request_id: args.client_request_id });
  assert.equal(original.operation_id, abandon.operation_id);
  const history = await status();
  assert.equal(history.state, 'UNKNOWN');
  assert.ok(history.worker_abandoned_at);
  const last = await mcp('ra_read', 'get_task', { task_id });
  assert.equal(last.state, 'UNKNOWN');
  assert.equal(last.worker_abandoned_at, history.worker_abandoned_at);
  assert.equal((await capacity()).inUse, 0);
  assert.equal(history.worker_health.phase, 'escalated');
  assert.equal((await call('mail_peek', {})).message.message_id, escalation.messages[0].message_id);
  assert.equal(nudges, 1);
  assert.equal(submits, 1);
  events.push({ action: 'abandon', receipt: abandon, task_id, worker_abandoned_at: history.worker_abandoned_at,
    state: history.state, worker_health: history.worker_health, capacity: await capacity(), submits, nudges });
  console.log(JSON.stringify(events));
});

test('health nudge checks authorization, native identity and the send acknowledgement', async () => {
  const { sendHealthNudge } = await import('../../server/core/rust-health.mjs');
  const task = { app: 'codex', window_id: 'backend', thread_id: 'original', native_turn_id: 'turn',
    native_message_id: 'message', native_generation_id: 'g1' };
  const input = { task, authority: { action: 'submit_task' }, message: 'report progress', nudge_id: 'nudge' };
  let sent = 0;
  const signal = { exactActive: true, nativeTurnId: 'turn', nativeGenerationId: 'g1', lastUserMessageId: 'message' };
  const send = (signal, authorize) => sendHealthNudge(input, {
    readTaskNativeProgress: async () => signal,
    sendNativeMessage: async (_device, _args, auth) => {
      auth.beforeSubmit();
      sent++;
      return { state: 'ACKNOWLEDGED', request_id: 'some-other-request', thread_id: task.thread_id };
    },
  }, { id: 'owner' }, '/tmp/test', () => {}, authorize);
  assert.equal((await send(signal, () => false)).delivery, 'REJECTED');
  assert.equal((await send({ ...signal, nativeGenerationId: 'g2' }, () => true)).delivery, 'REJECTED');
  assert.equal((await send({ ...signal, nativeTurnId: 'other' }, () => true)).delivery, 'REJECTED');
  assert.equal((await send({ ...signal, confirmedFailure: true }, () => true)).delivery, 'REJECTED');
  let checks = 0;
  await assert.rejects(send(signal, () => ++checks < 3), /durable_dispatch_not_authorized/);
  assert.equal(sent, 0);
  assert.equal((await send(signal, () => true)).delivery, 'UNKNOWN');
  assert.equal(sent, 1);
});
