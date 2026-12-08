import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createFixture } from './rust-fixture.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';

test('Rust drives local MCP v3 over HTTP with the original task and receipt', { timeout: 12000 }, async () => {
  let sends = 0;
  const fixture = await createFixture({ driverRequest({ method, params }) {
    const { task_id, operation_id, attempt_id, task } = params;
    if (method === 'driver_execute') sends++;
    return { task_id, operation_id, attempt_id, exact: true, app: task.app, project_path: task.project,
      thread_id: 'rust-mcp-thread', transport: 'opencode:api', window_id: '', native_request_id: task_id,
      native_message_id: 'mcp-native-result',
      state: method === 'driver_execute' ? 'ACKNOWLEDGED' : 'COMPLETED', output: 'Rust MCP read-only result' };
  } });
  let server, stopJournal, taskEvents, mcp;
  try {
    const [{ listDevices, computerId, DATA_DIR }, { createRustMcpTaskPort }, { createRemoteMcpServer }, { createReceiptTickets },
      { createRustTaskEvents }, { installRustHostJournal }, { dispatchHubFrame }] = await Promise.all([
      import('../../lib/auth.mjs'), import('../../server/core/mcp.mjs'), import('../../server/integrations/ra-mcp/server.mjs'),
      import('../../server/integrations/ra-mcp/receipt-tickets.mjs'),
      import('../../server/core/rust-events.mjs'), import('../../server/core/rust-host-journal.mjs'),
      import('../../server/integrations/ra-mcp/hub-adapter.mjs'),
    ]);
    const device = listDevices()[0];
    const access = { device, client: 'rust-http-test', scope: 'ra:read ra:control' };
    server = http.createServer((req, res) => mcp.handle(req, res, new URL(req.url, mcp.origin)));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const delegate = { ...access, client: 'rust-http-delegate' };
    const canDispatch = owner => owner.device === device.id && [access.client, delegate.client].includes(owner.client);
    const runtime = { request: fixture.call };
    taskEvents = await createRustTaskEvents(runtime);
    stopJournal = installRustHostJournal(runtime);
    const taskPort = createRustMcpTaskPort(runtime, computerId);
    const receiptTickets = createReceiptTickets({ storeDir: DATA_DIR, issuer: origin, canDispatch });
    mcp = { ...createRemoteMcpServer(origin, {
      taskEventPort: taskEvents,
      diagnostics: false, taskPort,
      auth: { issuer: origin, resource: origin + '/mcp', clientKind: () => 'fixture',
        token: req => req.headers.authorization === 'Bearer isolated-token' ? access
          : req.headers.authorization === 'Bearer delegated-token' ? delegate : undefined,
        canSubscribe: canDispatch, canDispatch, receiptTickets },
    }), origin };
    let requestId = 0;
    async function rpc(method, params, token = 'isolated-token') {
      const reply = await fetch(origin + '/mcp', {
        method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json',
          authorization: 'Bearer ' + token },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
      });
      assert.equal(reply.status, 200);
      const body = await reply.json();
      assert.ok(body.result, JSON.stringify(body));
      return body.result;
    }
    async function call(name, action, params, token) {
      const result = await rpc('tools/call', { name, arguments: { action, params } }, token);
      assert.ok(!result.isError, JSON.stringify(result));
      return toolPayload(result);
    }
    const input = { app: 'opencode', project_path: fixture.project, prompt: 'Read the temporary project only.',
      session_policy: 'new', client_request_id: 'rust-mcp-http-original' };
    const { client_request_id, ...prepared } = input;
    const tickets = await call('ra_read', 'operation_status', { action: 'submit_task', client_request_id,
      prepare_write: prepared });
    const first = await call('ra_control', 'submit_task', { ...input, write_ticket: tickets.write_ticket }, 'delegated-token');
    assert.equal(first.state, 'ACKNOWLEDGED');
    assert.ok(first.task_id);
    assert.equal(first.operation, 'submit_task');
    const replay = await call('ra_control', 'submit_task', input);
    assert.equal(replay.operation_id, first.operation_id);
    const status = await call('ra_read', 'operation_status', { action: 'submit_task', client_request_id: input.client_request_id });
    assert.equal(status.operation_id, first.operation_id);
    assert.equal(status.current_task.task_id, first.task_id);
    const recovered = await call('ra_read', 'operation_status', { receipt_ticket: tickets.receipt_ticket,
      receipt_request: input }, 'delegated-token');
    assert.equal(recovered.operation_id, first.operation_id);
    assert.equal(recovered.current_task.task_id, first.task_id);
    assert.ok(recovered.write_ref);
    const hub = await dispatchHubFrame({ type: 'call', request_id: 'rust-receipt-on-another-entry', tool: 'ra_read',
      arguments: { action: 'operation_status', params: { receipt_ticket: tickets.receipt_ticket, receipt_request: input } } },
    { access: delegate, authorized: () => true, receiptTickets, taskPort, pairedAuthority: true });
    assert.equal(hub.result.isError, false);
    assert.equal(toolPayload(hub.result).operation_id, first.operation_id);

    const task = await call('ra_read', 'get_task', { task_id: first.task_id, detail: true, wait_ms: 1000 });
    assert.equal(task.state, 'COMPLETED');
    assert.equal(task.native_message_id, 'mcp-native-result');
    assert.equal(task.output_preview.preview, 'Rust MCP read-only result');
    const list = await call('ra_read', 'list_tasks', { state: 'COMPLETED', project_path: fixture.project });
    assert.ok(list.tasks.some(task => task.task_id === first.task_id));
    const output = await call('ra_read', 'read_task_output', { task_id: first.task_id });
    assert.equal(output.output, 'Rust MCP read-only result');
    const sub = await rpc('events/subscribe', { name: 'task.completed', arguments: {
      target: computerId(), task_id: first.task_id, project_path: fixture.project, app: 'opencode',
    }, delivery: { mode: 'pull' } });
    const pulled = await rpc('events/pull', { id: sub.id, wait_ms: 1000 });
    assert.equal(pulled.events.length, 1);
    const event = pulled.events[0];
    assert.equal(event.task_id, first.task_id);
    assert.equal(event.native_message_id, 'mcp-native-result');
    const { name, timestamp, computer_id, project, native_message_id, native_turn_id } = event;
    const ack = await rpc('events/ack', { id: sub.id, event_id: event.event_id,
      verification: { name, timestamp, computer_id, project, task_id: event.data.task_id,
        thread_id: event.data.thread_id, native_message_id, native_turn_id, evidence: 'Verified original native ID.' } });
    assert.equal(ack.delivery, 'handled');
    const stored = (await fixture.call('delivery_list')).events.find(row => row.taskId === first.task_id);
    assert.equal(stored.deliveries[sub.id].state, 'handled');
    const command = { cwd: fixture.project, command: 'printf rust-host-journal', client_request_id: 'host-command' };
    const host = await call('ra_control', 'run_command', command);
    assert.equal(host.state, 'SUCCEEDED');
    assert.equal((await call('ra_control', 'run_command', command)).operation_id, host.operation_id);
    assert.equal((await call('ra_read', 'operation_status', { action: 'run_command',
      client_request_id: command.client_request_id })).operation_id, host.operation_id);
    await fixture.restart();
    assert.equal((await call('ra_read', 'operation_status', { operation_id: host.operation_id })).state, 'SUCCEEDED');
    assert.equal((await rpc('events/pull', { id: sub.id, cursor: '0' })).events.length, 0);
    assert.equal(sends, 1);
    assert.equal((await call('ra_read', 'read_task_output', { task_id: first.task_id, if_version: output.version })).unchanged, true);
  } finally {
    mcp?.close();
    taskEvents?.close();
    stopJournal?.();
    if (server) await new Promise(resolve => server.close(resolve));
    await fixture.close();
  }
});
