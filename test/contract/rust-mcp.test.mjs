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
  let server;
  try {
    const [{ listDevices, computerId }, { createRustMcpTaskPort }, { createMcpHttpServer }] = await Promise.all([
      import('../../lib/auth.mjs'), import('../../server/core/mcp.mjs'), import('../../server/integrations/ra-mcp/http-server.mjs'),
    ]);
    const device = listDevices()[0];
    const access = { device, client: 'rust-http-test', scope: 'ra:read ra:control' };
    let mcp;
    server = http.createServer((req, res) => mcp.handle(req, res, new URL(req.url, mcp.origin)));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    mcp = { ...createMcpHttpServer(origin, {
      diagnostics: false, taskPort: createRustMcpTaskPort({ request: fixture.call }, computerId),
      auth: { issuer: origin, resource: origin + '/mcp', clientKind: () => 'fixture',
        token: req => req.headers.authorization === 'Bearer isolated-token' ? access : undefined,
        canDispatch: owner => owner.device === device.id && owner.client === access.client },
    }), origin };
    let requestId = 0;
    async function call(name, action, params) {
      const reply = await fetch(origin + '/mcp', {
        method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json',
          authorization: 'Bearer isolated-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method: 'tools/call', params: { name, arguments: { action, params } } }),
      });
      assert.equal(reply.status, 200);
      const body = await reply.json();
      assert.ok(body.result, JSON.stringify(body));
      assert.ok(!body.result.isError, JSON.stringify(body.result));
      return toolPayload(body.result);
    }
    const input = { app: 'opencode', project_path: fixture.project, prompt: 'Read the temporary project only.',
      session_policy: 'new', client_request_id: 'rust-mcp-http-original' };
    const first = await call('ra_control', 'submit_task', input);
    assert.equal(first.state, 'ACKNOWLEDGED');
    assert.ok(first.task_id);
    assert.equal(first.operation, 'submit_task');
    const replay = await call('ra_control', 'submit_task', input);
    assert.equal(replay.operation_id, first.operation_id);
    const status = await call('ra_read', 'operation_status', { action: 'submit_task', client_request_id: input.client_request_id });
    assert.equal(status.operation_id, first.operation_id);
    assert.equal(status.current_task.task_id, first.task_id);
    const task = await call('ra_read', 'get_task', { task_id: first.task_id, detail: true, wait_ms: 1000 });
    assert.equal(task.state, 'COMPLETED');
    assert.equal(task.native_message_id, 'mcp-native-result');
    assert.equal(task.output_preview.preview, 'Rust MCP read-only result');
    const list = await call('ra_read', 'list_tasks', { state: 'COMPLETED', project_path: fixture.project });
    assert.ok(list.tasks.some(task => task.task_id === first.task_id));
    const output = await call('ra_read', 'read_task_output', { task_id: first.task_id });
    assert.equal(output.output, 'Rust MCP read-only result');
    assert.equal(sends, 1);
    assert.equal((await call('ra_read', 'read_task_output', { task_id: first.task_id, if_version: output.version })).unchanged, true);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await fixture.close();
  }
});
