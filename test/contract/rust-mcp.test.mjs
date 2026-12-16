import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createFixture } from './rust-fixture.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';

function sessionDirectory() {
  let sessions = [];
  const server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
    if (pathname === '/global/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': fixture\n\n');
      return;
    }
    const secondPage = searchParams.has('cursor');
    const data = { '/global/health': { healthy: true }, '/experimental/session': secondPage ? sessions.slice(100) : sessions.slice(0, 100),
      '/config/providers': { providers: [] }, '/config': {}, '/session/status': {}, '/permission': [], '/question': [] }[pathname];
    if (!data) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json',
      ...(pathname === '/experimental/session' && !secondPage && { 'x-next-cursor': 'second' }) });
    res.end(JSON.stringify(data));
  });
  return { server, seed(directory) {
    sessions = Array.from({ length: 123 }, (_, index) => ({
      id: 'ses_' + String(index).padStart(16, '0'), directory, title: 'Fixture session ' + index,
      time: { created: 10000 + index, updated: 10000 + index },
    }));
  } };
}

test('Rust drives local MCP v3 over HTTP with the original task and receipt', { timeout: 20000 }, async t => {
  let sends = 0, peerAuthority, observeCompletion = false, dropCommandCommit = false;
  process.env.RA_DRIVERS = 'opencode';
  const directory = sessionDirectory();
  directory.server.listen(0, '127.0.0.1');
  await once(directory.server, 'listening');
  t.after(() => {
    directory.server.closeAllConnections();
    return new Promise(resolve => directory.server.close(resolve));
  });
  process.env.OPENCODE_URL = 'http://127.0.0.1:' + directory.server.address().port;
  const fixture = await createFixture({ historicalUnknown: true, driverRequest({ method, params }) {
    const { task_id, operation_id, attempt_id, task } = params;
    if (method === 'driver_execute') {
      sends++;
      if (params.authority.principal_id.startsWith('hub-')) peerAuthority = params.authority;
    }
    if (method === 'driver_observe' && !observeCompletion) return { task_id, exact: false };
    return { task_id, operation_id, attempt_id, exact: true, app: task.app, project_path: task.project,
      thread_id: 'rust-mcp-thread', transport: 'opencode:api', window_id: '', native_request_id: task_id,
      native_message_id: 'mcp-native-result',
      state: method === 'driver_execute' ? 'ACKNOWLEDGED' : 'COMPLETED', output: 'Rust MCP read-only result' };
  } });
  directory.seed(fixture.project);
  let server, stopJournal, taskEvents, mcp;
  try {
    const [{ listDevices, computerId, DATA_DIR }, { createRustMcpTaskPort, createRustHubAuthority }, { createRemoteMcpServer }, { createReceiptTickets },
      { createRustTaskEvents }, { installRustHostJournal }, { dispatchHubFrame }] = await Promise.all([
      import('../../lib/auth.mjs'), import('../../server/core/mcp.mjs'), import('../../server/integrations/ra-mcp/server.mjs'),
      import('../../server/integrations/ra-mcp/receipt-tickets.mjs'),
      import('../../server/core/rust-events.mjs'), import('../../server/core/rust-host-journal.mjs'),
      import('../../server/integrations/ra-mcp/hub-adapter.mjs'),
    ]);
    const device = listDevices()[0];
    const access = { device, client: 'rust-http-test', scope: 'ra:read ra:control' };
    const { handleApi } = await import('../../server/http/api.mjs');
    let peerPort;
    server = http.createServer((req, res) => req.url === '/api/peer-agent'
      ? handleApi(req, res, req.url, undefined, undefined, undefined, undefined, peerPort)
      : mcp.handle(req, res, new URL(req.url, mcp.origin)));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const delegate = { ...access, client: 'rust-http-delegate' };
    const canDispatch = owner => owner.device === device.id && [access.client, delegate.client].includes(owner.client);
    const runtime = { request(method, params) {
      if (dropCommandCommit && method === 'host_journal_operation'
          && params.record?.name === 'run_command' && params.record.state === 'SUCCEEDED') {
        dropCommandCommit = false;
        throw Error('injected_command_receipt_commit_loss');
      }
      return fixture.call(method, params);
    } };
    taskEvents = await createRustTaskEvents(runtime);
    stopJournal = installRustHostJournal(runtime);
    const authority = createRustHubAuthority();
    const taskPort = createRustMcpTaskPort(runtime, computerId, authority);
    peerPort = taskPort;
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

    const live = await call('ra_read', 'get_task', { task_id: first.task_id });
    assert.equal(live.state, 'ACKNOWLEDGED');
    assert.equal(live.fresh, false);
    assert.equal(live.freshness_reason, 'live_observation_unconfirmed');
    assert.equal(live.next_action, undefined);
    assert.equal(live.suggested_wait_ms, undefined);
    assert.deepEqual(live.next_call, { name: 'ra_read', arguments: {
      action: 'get_task', params: { task_id: first.task_id, if_version: live.version, wait_ms: 25000 },
    } });
    const liveDetail = await call('ra_read', 'get_task', { task_id: first.task_id, detail: true });
    assert.equal(liveDetail.next_action, 'await_task_update');
    assert.ok(liveDetail.suggested_wait_ms > 0);

    await fixture.call('capacity_report', { app: 'opencode', source: 'another-source', source_generation: 'one',
      revision: 1, observed_at: Date.now(), holders: [{ thread_id: 'other-device-thread', status: 'RUNNING' }],
      waiters: [], complete: true, authority: { action: 'capacity_report',
        device_id: 'another-device', principal_id: 'another-client', computer_id: computerId(), authorization_ref: 'fixture' } });
    const tasks = await call('ra_read', 'list_tasks', { app: 'opencode', include_capacity: true });
    const capabilities = await call('ra_read', 'list_app_capabilities', { app: 'opencode' });
    const cluster = await call('ra_read', 'list_cluster_overview', {});
    const appSlots = capabilities.apps.opencode.dispatch;
    const nodeSlots = cluster.nodes[0].agents.find(row => row.app === 'opencode');
    assert.equal(tasks.active, 1);
    assert.equal(tasks.capacity_scope, 'host_app');
    assert.deepEqual(tasks.capacity[0].seat_sources, { caller_tasks:1, claims_or_reports:1 });
    assert.equal(tasks.capacity[0].device_in_use, 1);
    for (const slots of [tasks.capacity[0], appSlots, nodeSlots]) {
      assert.equal(slots.in_use, 2);
      assert.equal(slots.caller_in_use, 1);
    }
    for (const slots of [tasks.capacity[0], appSlots]) {
      assert.equal(slots.limit_scope, 'device_app');
      assert.equal(slots.remaining_slots, 1);
    }
    assert.equal(nodeSlots.available, 1);
    assert.equal(cluster.nodes[0].agents.length, 1);
    assert.equal(cluster.nodes[0].unavailable_agent_count, 5);
    assert.equal(cluster.nodes[0].observed_at, undefined);
    assert.equal(capabilities.apps.opencode.available, true);
    assert.equal(capabilities.apps.opencode.can_create_task, undefined);
    assert.equal(capabilities.apps.opencode.runtime_availability.observed_at, undefined);

    const clusterDetail = await call('ra_read', 'list_cluster_overview', { detail: true });
    assert.equal(clusterDetail.nodes[0].agents.length, 6);
    assert(Number.isFinite(clusterDetail.nodes[0].observed_at));
    assert(Buffer.byteLength(JSON.stringify(cluster)) < Buffer.byteLength(JSON.stringify(clusterDetail)));
    const capsDetail = await call('ra_read', 'list_app_capabilities', { app: 'opencode', detail: true });
    assert.equal(capsDetail.apps.opencode.can_create_task, true);
    assert(Number.isFinite(capsDetail.apps.opencode.runtime_availability.observed_at));
    t.diagnostic(JSON.stringify({ list_tasks_bytes: Buffer.byteLength(JSON.stringify(tasks)),
      active: tasks.active, host_in_use: tasks.capacity[0].in_use, caller_in_use: tasks.capacity[0].caller_in_use }));

    const initialSessions = await call('ra_read', 'list_sessions');
    assert.equal(initialSessions.sessions.length, 10);
    assert.ok(initialSessions.next_cursor);
    const latest = initialSessions.sessions[0];
    assert.equal(latest.thread_id, 'ses_0000000000000122');
    assert.equal(latest.transport, undefined);
    const addressed = await call('ra_read', 'list_sessions', { limit: 1, detail: true });
    assert.equal(addressed.sessions[0].thread_id, latest.thread_id);
    assert.equal(addressed.sessions[0].window_id, latest.window_id);
    assert.equal(addressed.sessions[0].workspace, latest.workspace);
    const sessionPages = [...initialSessions.sessions];
    let sessionCursor = initialSessions.next_cursor;
    while (sessionCursor) {
      const page = await call('ra_read', 'list_sessions', { cursor: sessionCursor });
      sessionPages.push(...page.sessions);
      sessionCursor = page.next_cursor;
    }
    assert.equal(new Set(sessionPages.map(row => row.thread_id)).size, 123);
    t.diagnostic(JSON.stringify({ list_sessions_bytes: Buffer.byteLength(JSON.stringify(initialSessions)),
      first_page: initialSessions.sessions.length, total: sessionPages.length }));

    const seen = [];
    let cursor;
    do {
      const page = await call('ra_read', 'list_tasks', { limit: 1, ...(cursor && { cursor }) });
      seen.push(...page.tasks.map(row => row.task_id));
      cursor = page.next_cursor;
    } while (cursor);
    assert.ok(seen.includes(fixture.tasks.unknown));
    assert.ok(seen.includes(fixture.tasks.terminal));
    assert.ok(!seen.includes(fixture.tasks.historicalUnknown));
    assert.equal(new Set(seen).size, seen.length);
    const unknown = await call('ra_read', 'list_tasks', { state: 'UNKNOWN', detail: true });
    assert.ok(unknown.tasks.some(row => row.task_id === fixture.tasks.historicalUnknown && row.recovery.stale));
    const archived = await call('ra_read', 'get_task', { task_id: fixture.tasks.archived, detail: true });
    assert.equal(archived.archived, true);
    assert.equal(archived.state, 'UNKNOWN');

    const report = { task_id: first.task_id, dispatch_id: liveDetail.dispatch_id, status: 'succeeded',
      summary: 'Rust MCP read-only result', client_request_id: 'rust-mcp-worker-finished' };
    const reported = await call('ra_control', 'worker_result', report);
    assert.ok(reported.operation_id);
    assert.equal(reported.task_id, first.task_id);
    assert.equal(reported.result.dispatch_id, liveDetail.dispatch_id);
    assert.equal((await call('ra_control', 'worker_result', report)).operation_id, reported.operation_id);
    observeCompletion = true;
    const task = await call('ra_read', 'get_task', { task_id: first.task_id, detail: true, wait_ms: 1000 });
    assert.equal(task.state, 'COMPLETED');
    assert.equal(task.worker_result.source, 'worker');
    assert.equal(task.worker_result.status, 'succeeded');
    assert.equal(task.fresh, undefined);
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
    dropCommandCommit = true;
    const uncertainCommand = { cwd: fixture.project, command: 'printf once >> command-commit-loss',
      client_request_id: 'host-command-commit-loss' };
    const uncertain = toolPayload(await rpc('tools/call', { name: 'ra_control',
      arguments: { action: 'run_command', params: uncertainCommand } }));
    assert.equal(uncertain.state, 'UNKNOWN');
    assert.deepEqual(uncertain.next_call.arguments, { action: 'operation_status',
      params: { action: 'run_command', client_request_id: uncertainCommand.client_request_id } });
    const ambiguous = await call('ra_read', 'operation_status', { operation_id: uncertain.operation_id });
    assert.equal(ambiguous.state, 'UNKNOWN');
    assert.equal(ambiguous.next_action, 'review_unconfirmed_operation');
    const blockedReplay = toolPayload(await rpc('tools/call', { name: 'ra_control',
      arguments: { action: 'run_command', params: uncertainCommand } }));
    assert.equal(blockedReplay.operation_id, uncertain.operation_id);
    assert.equal(blockedReplay.state, 'UNKNOWN');
    assert.equal(await readFile(path.join(fixture.project, 'command-commit-loss'), 'utf8'), 'once');

    await fixture.restart();
    assert.equal((await call('ra_read', 'operation_status', { operation_id: host.operation_id })).state, 'SUCCEEDED');
    assert.equal((await rpc('events/pull', { id: sub.id, cursor: '0' })).events.length, 0);
    assert.equal(sends, 1);
    assert.equal((await call('ra_read', 'read_task_output', { task_id: first.task_id, if_version: output.version })).unchanged, true);

    // The former direct HTTP endpoint must stay retired. Exercise the signed
    // Hub authority at the actual Relay/Core dispatch boundary instead.
    const oldRoute = await fetch(origin + '/api/peer-agent', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(oldRoute.status, 401);
    assert.equal(sends, 1);
    const { hubKeyPair, hubDigest } = await import('../../server/hub/protocol.mjs');
    const { createHubAuthorityPolicy } = await import('../../server/hub/authority.mjs');
    const { withPeerWorkspace } = await import('../../server/agent/task-workspace.mjs');
    const source = computerId() === '0000000000000001' ? '0000000000000002' : '0000000000000001';
    const pair = hubKeyPair(), hubKeys = {public:pair.publicKey,private:pair.privateKey}, sourceKeys = hubKeyPair(), targetKeys = hubKeyPair();
    const nodes = new Map([
      [source,{id:source,computer_id:source,alias:'source',public:sourceKeys.publicKey,inbound:'control',tags:[],can_control_peers:true,peer_targets:['*']}],
      [computerId(),{id:computerId(),computer_id:computerId(),alias:'target',public:targetKeys.publicKey,inbound:'control',tags:[]}],
    ]);
    const subject = {kind:'principal',id:'original-hub-principal',client:'original-oauth-client',scope:access.scope};
    let allowed=true;
    const policy=createHubAuthorityPolicy({key:()=>hubKeys,computer:id=>nodes.get(id),
      principal:id=>allowed&&id===subject.id?{id,role:'agent',scope:'control',targets:['*']}:undefined},()=>true,
      {oauthAllowed:()=>allowed});
    const grant = policy.issue(subject,computerId(),access.scope,{source,sourceKey:hubDigest(sourceKeys.publicKey)});
    const eventOwner=subject.id;
    const client='hub-'+hubDigest(JSON.stringify([hubKeys.public,subject.id]));
    const authorized=()=>!policy.execution(grant,computerId(),'control');
    async function fromHub(tool, action, params) {
      const response=await withPeerWorkspace(fixture.project,()=>dispatchHubFrame({
        request_id:randomUUID(),type:'call',tool,arguments:{action,params}
      },{access:{device,client,scope:access.scope,hub_grant:grant,hub_event_owner:eventOwner},
        authorized,authorizeBackground:authorized,taskPort,pairedAuthority:true}));
      assert.equal(response.error,undefined,JSON.stringify(response));
      return toolPayload(response.result);
    }
    const peerInput = { ...input, client_request_id: 'signed-hub-rust-original' };
    const outside = await fromHub('ra_control', 'submit_task', { ...peerInput, project_path: path.dirname(fixture.project),
      client_request_id: 'signed-hub-outside' });
    assert.equal(outside.error, 'task_project_outside_paired_root');
    const peer = await fromHub('ra_control', 'submit_task', peerInput);
    assert.equal(peer.state, 'ACKNOWLEDGED');
    assert.equal((await fromHub('ra_control', 'submit_task', peerInput)).operation_id, peer.operation_id);
    const peerStatus = await fromHub('ra_read', 'operation_status', { operation_id: peer.operation_id });
    assert.equal(peerStatus.current_task.task_id, peer.task_id);
    assert.equal(sends, 2);
    assert.equal(peerAuthority?.authorization_ref, "paired-hub");
    assert.equal(peerAuthority?.workspace_scope, fixture.project);
    assert.equal(peerAuthority?.hub_grant,grant);
    assert.equal(peerAuthority?.hub_event_owner,eventOwner);
    allowed=false;
    const revoked=await dispatchHubFrame({type:'call',tool:'ra_control',arguments:{action:'submit_task',
      params:{...peerInput,client_request_id:'revoked'}}},
      {access:{device,client,scope:access.scope},authorized,taskPort,pairedAuthority:true});
    assert.equal(revoked.error,'authentication_required');
    assert.equal(sends,2);
  } finally {
    mcp?.close();
    taskEvents?.close();
    stopJournal?.();
    if (server) await new Promise(resolve => server.close(resolve));
    await fixture.close();
  }
});
