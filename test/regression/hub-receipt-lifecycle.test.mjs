import { enrollFixture, fixtureEntryKey } from './fixtures/hub-enrollment.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import { Agent, request } from 'node:https';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { addDevice, DATA_DIR } from '../../lib/auth.mjs';
import { createPairedHubAdapter, localHubBindingPath } from '../../server/hub/adapter.mjs';
import { createSelfHostedHub } from '../../server/hub/hub-server.mjs';
import { decodeHubTransferBlock, hubDigest, hubKeyPair, signHubFrame, HUB_VERSION } from '../../server/hub/protocol.mjs';
import { mobileProofMessage } from '../../server/hub/mobile-admin.mjs';
import { hubAdminRequest, listenHubAdmin } from '../../server/hub/admin-ipc.mjs';
import { openHubStore } from '../../server/hub/storage.mjs';
import { openRustExecutionCore } from '../../server/core/lifecycle.mjs';
import { fusionWorkerPeerTools, resolveFusionPeerGrants } from '../../server/fusion/hub-worker-tools.mjs';
import { createRustHubAuthority, createRustMcpTaskPort } from '../../server/core/mcp.mjs';

const root = process.env.RA_MCP_TEST_ROOT;
assert.equal(root, os.homedir());
assert.match(path.basename(root), /^\.test-/);
const source = 'aaaaaaaaaaaaaaaa', target = 'bbbbbbbbbbbbbbbb';

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  return server.address().port;
}

async function waitFor(predicate) {
  const limit = Date.now() + 4000;
  while (Date.now() < limit) {
    if (await predicate()) return;
    await delay(15);
  }
  assert.fail('isolated relay did not reconnect');
}

function httpClient(origin, ca, agent) {
  return (route, { body, ...headers } = {}) => new Promise((resolve, reject) => {
    const req = request(new URL(route, origin), { method: body === undefined ? 'GET' : 'POST', ca, agent,
      headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        try {
          const json = res.headers['content-type']?.includes('application/json') ? JSON.parse(text) : undefined;
          resolve({ status: res.statusCode, headers: res.headers, json });
        } catch (error) { reject(error); }
      });
      res.on('error', reject);
    });
    req.setTimeout(4000, () => req.destroy(Error('isolated_hub_http_timeout')));
    req.on('error', reject);
    req.end(typeof body === 'string' || body === undefined ? body : JSON.stringify(body));
  });
}

async function authorize(http, store, name = 'isolated Hub receipt client') {
  const redirect_uri = 'http://127.0.0.1:65530/oauth-callback';
  const { status, json: { client_id } } = await http('/oauth/register', {
    body: { client_name: name, redirect_uris: [redirect_uri] },
  });
  assert.equal(status, 201);
  const code_verifier = randomBytes(32).toString('base64url');
  const code_challenge = createHash('sha256').update(code_verifier).digest('base64url');
  const reply = await http('/oauth/authorize?' + new URLSearchParams({ client_id, redirect_uri,
    response_type: 'code', scope: 'ra:read ra:control', state: randomUUID(), code_challenge, code_challenge_method: 'S256' }));
  assert.equal(reply.status, 200);
  const cookie = reply.headers['set-cookie'][0].split(';')[0];
  const tx = cookie.split('=')[1];
  await store.enrollment.open(store.cli,'agent',{scope:'control'},client_id);
  const consent=await http('/oauth/consent',{cookie,body:{tx}});
  assert.equal(consent.status,202);
  await store.decide(consent.json.request_id,true);
  const grant = store.grants().find(row => row.client === client_id)?.id;
  assert.ok(grant, 'owner-approved OAuth enrollment creates a principal');
  const approved = await http('/oauth/status?tx=' + tx, { cookie });
  assert.equal(approved.json.state, 'approved');
  const code = new URL(approved.json.redirect).searchParams.get('code');
  const token = await http('/oauth/token', { 'content-type': 'application/x-www-form-urlencoded',
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id, code, redirect_uri, code_verifier }).toString() });
  assert.equal(token.status, 200);
  return { authorization: 'Bearer ' + token.json.access_token, grant };
}

test('isolated Hub HTTPS and paired Peer retain original receipts and only release proven preflight rejection', { timeout: 26000 }, async t => {
  const dir = fs.mkdtempSync(path.join(root, 'hub-receipt-'));
  const paths = { cert: path.join(dir, 'cert.pem'), key: path.join(dir, 'key.pem') };
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-out', paths.cert, '-keyout', paths.key], { stdio: 'ignore' });
  const tls = { cert: fs.readFileSync(paths.cert), key: fs.readFileSync(paths.key) };
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const issuer = 'https://127.0.0.1:' + port;
  const http = httpClient(issuer, tls.cert);
  let store = openHubStore(dir, { initialize: true });
  let hub, adapters = [];
  const { device } = addDevice('isolated relay owner');
  const originalBin = process.env.RA_AGY_BIN;
  process.env.RA_AGY_BIN = path.join(root, 'missing-agy-wrapper');
  t.after(() => {
    if (originalBin === undefined) delete process.env.RA_AGY_BIN;
    else process.env.RA_AGY_BIN = originalBin;
  });
  const hubAuthority = createRustHubAuthority();
  const core = await openRustExecutionCore(DATA_DIR, { binary: process.env.RA_RUST_CORE_BIN, transport: 'stdio',
    authorizeDispatch: authority => hubAuthority.permits(authority) });
  const taskPort = createRustMcpTaskPort(core, () => target, hubAuthority);
  t.after(() => core.close());

  const credentials = new Map([source, target].map(id => [id, hubKeyPair()]));
  for (const [id, { publicKey }] of credentials) {
    const preset = { alias: id === source ? 'source' : 'target', inbound: 'control',
      can_control_peers: id === source, peer_targets: [target] };
    const entry = await enrollFixture(store,'node',id,preset,{key:publicKey,label:id});
    assert.equal(entry.state, 'approved');
  }
  function adapterFor(id) {
    const dir = fs.mkdtempSync(path.join(root, 'relay-'));
    const binding = localHubBindingPath(dir);
    fs.mkdirSync(path.dirname(binding), { mode: 0o700 });
    fs.writeFileSync(binding, JSON.stringify({ ...credentials.get(id), url: issuer.replace('https:', 'wss:') + '/adapter',
      hubKey: store.key().public, deviceId: device.id }), { mode: 0o600 });
    return createPairedHubAdapter({ dir, taskPort, id: () => id, name: () => id, tls: { ca: tls.cert },
      findDevice: owner => owner === device.id ? device : undefined });
  }
  async function start() {
    hub = createSelfHostedHub({ issuer, dataDir: dir, store, tls, requestTimeout: 400 });
    await listen(hub.server, port);
    adapters = [source, target].map(adapterFor);
    await waitFor(() => adapters[0].describe(device).devices.some(row => row.computer_id === target && row.peer_access === 'control'));
  }
  async function stop() {
    adapters.forEach(adapter => adapter.close());
    if (hub) await hub.close();
    hub = undefined;
    await store.close();
  }
  t.after(stop);
  await start();

  const { authorization, grant } = await authorize(http, store);
  let rpcId = 0;
  async function rpc(method, params) {
    const reply = await http('/mcp', { authorization, accept: 'application/json, text/event-stream',
      body: { jsonrpc: '2.0', id: ++rpcId, method, params } });
    assert.equal(reply.status, 200);
    assert.equal(reply.json.error, undefined, JSON.stringify(reply.json.error));
    return reply.json.result;
  }
  const call = (tool, action, params) => rpc('tools/call', { name: tool, arguments: { action, target: 'target', params } });
  const viaPeer = (tool, action, params) => adapters[0].invokePeer(device, { tool, action, computer_id: target, params, task_scope: 'ra:read ra:control' });
  const status = (invoke, params) => invoke('ra_read', 'operation_status', params).then(packet => toolPayload(packet));
  const send = WebSocket.prototype.send;
  const writes = [], transferBlocks = [];
  let lastAuthority,sourceDelegation,lastActor,targetSocket, omitChecks = 0;
  const reported = new Map();
  let omittedResponse, hidePreflightProof, mixedWrites = 0;
  t.mock.method(WebSocket.prototype, 'send', function (data, ...args) {
    // Both relays negotiate binary transfer blocks. Only control frames are JSON.
    if (Buffer.isBuffer(data)) {
      transferBlocks.push(decodeHubTransferBlock(data));
      return send.call(this, data, ...args);
    }
    const frame = JSON.parse(data);
    if (frame.type === 'authority_result' && omitChecks > 0) { omitChecks--; return; }
    if(frame.type==='invoke' && frame.payload.computer_id===target) targetSocket=this;
    if(frame.type==='invoke'&&frame.payload.computer_id===source&&frame.payload.arguments?.action==='list_files')
      sourceDelegation=frame.payload.actor.authority;
    if (frame.type === 'invoke' && frame.payload.type === 'call' && frame.payload.arguments?.action === 'create_file') {
      const params = frame.payload.arguments.params;
      writes.push(params);lastAuthority=frame.payload.actor.authority;lastActor=frame.payload.actor;
      if (params.client_request_id === 'concurrent-same-key') {
        // Keep the original request in the real Hub connection queue before
        // Core has created a receipt, so an early lookup cannot pass by luck.
        setTimeout(() => send.call(this, data, ...args), 110);
        return;
      }
    }
    if (frame.type === 'invoke' && frame.payload.type === 'call' &&
        frame.payload.arguments?.params?.client_request_id === 'mixed-detail-same-key') {
      mixedWrites++;
      setTimeout(() => send.call(this, data, ...args), 110);
      return;
    }
    if (omittedResponse && frame.type === 'result' && toolPayload(frame.result)?.result?.path === omittedResponse.path) {
      if (--omittedResponse.count === 0) omittedResponse = undefined;
      return;
    }
    if (hidePreflightProof && frame.type === 'result' && toolPayload(frame.result)?.error === 'invalid_content') {
      // Simulate the older Relay whose validation reply carries no receipt.
      if (frame.result.isError) frame.result.content[0].text = JSON.stringify({ error: 'invalid_content' });
      else {
        delete frame.result;
        frame.error = 'operation_not_found';
      }
      delete frame.preflight_rejected;
      return send.call(this, JSON.stringify(frame), ...args);
    }
    return send.call(this, data, ...args);
  });

  await t.test('Hub advertises native feedback events and keeps ordinary event reads available', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'isolated-hub', version: '1' } });
    assert.equal(Object.hasOwn(init.capabilities, 'events'), true);
    const events = await rpc('events/list', {});
    assert.deepEqual(events.events.map(event => event.name).sort(), ['feedback.batch_ready', 'feedback.resolved', 'fusion.main_terminal', 'mailbox.message', 'schedule.status', 'task.cancelled', 'task.completed', 'task.failed']);
    const listed = await rpc('tools/list', {});
    assert.equal(listed.tools.length, 2);
    assert(listed.tools[0].inputSchema.properties.action.enum.includes('pull_events'));
    assert.equal(listed.tools[0].inputSchema.properties.computer_id, undefined);
  });

  await t.test('eight concurrent duplicate writes observe one dispatched generation without UNKNOWN or extra receipt calls', async t => {
    const params = { path: 'concurrent-same-key.txt', content: 'only one write', client_request_id: 'concurrent-same-key' };
    const original = call('ra_control', 'create_file', params);
    await waitFor(() => writes.some(row => row.client_request_id === params.client_request_id));
    const concurrent = Array.from({ length: 7 }, () => call('ra_control', 'create_file', params));
    const replies = (await Promise.all([original, ...concurrent])).map(toolPayload);
    assert(replies.every(row => row.state === 'SUCCEEDED'), JSON.stringify(replies));
    assert(replies[0].operation_id);
    assert(replies.every(row => row.operation_id === replies[0].operation_id));
    assert.equal(writes.filter(row => row.client_request_id === params.client_request_id).length, 1);
    assert.equal(fs.readFileSync(path.join(root, params.path), 'utf8'), params.content);
    const replay = toolPayload(await call('ra_control', 'create_file', params));
    assert.equal(replay.operation_id, replies[0].operation_id);
    assert.equal((await status(call, { action: 'create_file', client_request_id: params.client_request_id })).operation_id, replay.operation_id);
    const conflicting = toolPayload(await call('ra_control', 'create_file', { ...params, content: 'different' }));
    assert.equal(conflicting.error, 'operation_id_conflict');
    assert.equal(writes.filter(row => row.client_request_id === params.client_request_id).length, 1);
    t.diagnostic(JSON.stringify({ callers: replies.length, successful: replies.length, physical_writes: 1, operation_id: replay.operation_id }));
  });

  await t.test('different detail projections wait on the same durable write generation', async () => {
    const input = { app: 'agy', project_path: root, prompt: 'Blocked synthetic fixture', session_policy: 'new',
      client_request_id: 'mixed-detail-same-key' };
    const original = call('ra_control', 'submit_task', input);
    await waitFor(() => mixedWrites === 1);
    const detailed = call('ra_control', 'submit_task', { ...input, detail: true });
    const [compact, full] = (await Promise.all([original, detailed])).map(toolPayload);
    assert.equal(compact.state, 'FAILED');
    assert.equal(full.state, 'FAILED');
    assert.equal(full.operation_id, compact.operation_id);
    assert.equal(full.task_id, compact.task_id);
    assert.equal(compact.result.state, undefined);
    assert.equal(full.result.state, compact.state);
    assert.equal(mixedWrites, 1);
  });

  await t.test('a contended Hub write leaves HTTPS and JS timers responsive', async t => {
    const ready = path.join(dir, 'writer-locked');
    const db = path.join(dir, 'hub.sqlite');
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      import {DatabaseSync} from 'node:sqlite';
      import {writeFileSync} from 'node:fs';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('BEGIN IMMEDIATE');
      writeFileSync(process.argv[2], 'locked');
      setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, 950);
    `, db, ready], { stdio: 'ignore' });
    const stopped = once(holder, 'exit');
    try {
      await waitFor(() => fs.existsSync(ready));
      const start = performance.now();
      let settled = false;
      const write = call('ra_control', 'create_file', {
        path: 'lock-isolation.txt', content: 'one write after lock release', client_request_id: 'lock-isolation',
      }).then(result => { settled = true; return toolPayload(result); });
      const timer = delay(10).then(() => performance.now() - start);
      // Let the command reach the contended write before probing the host.
      await delay(100);
      assert.equal(settled, false);
      const probeStart = performance.now();
      const probe = 'sqlite-lock-probe';
      const pong = once(targetSocket, 'pong', { signal: AbortSignal.timeout(900) });
      targetSocket.ping(probe);
      const [health, nodes, timerMs, [ping]] = await Promise.all([
        http('/healthz'), call('ra_read', 'list_nodes', {}), timer, pong,
      ]);
      const probeMs = performance.now() - probeStart;
      assert.equal(health.status, 200);
      assert.equal(toolPayload(nodes).nodes[0].online, true);
      assert.equal(ping.toString(), probe);
      assert.equal(settled, false, 'read probes finish before the SQLite writer releases');
      assert.equal((await write).state, 'SUCCEEDED');
      const writeMs = performance.now() - start;
      t.diagnostic(JSON.stringify({ timer_ms: timerMs, probes_ms: probeMs, write_ms: writeMs }));
      assert(timerMs < 250 && probeMs < 400 && writeMs > 500);
    } finally {
      if (holder.exitCode === null) holder.kill();
      await stopped;
    }
  });

  await t.test('durable Core completion can be read and ACKed with its Relay offline', async t => {
    const update = params => call('ra_control', 'update_event_subscription', params).then(toolPayload);
    const subscribe = key => update({ op: 'subscribe', client_request_id: key });
    const pull = (id, cursor) => call('ra_read', 'pull_events', { id, ...(cursor === undefined ? {} : { cursor }) }).then(toolPayload);
    const project = { id: 'isolated-event-project', root };
    async function complete(task) {
      const id = 'run-' + task;
      const document = { id, deviceId: device.id, revision: 1, externalAuthority: { hub_event_owner: grant },
        works: [{ id: 'work', project }],
        bindings: [{ id: 'binding', app: 'opencode', project, threadId: 'thread-' + task }],
        attempts: [{ id: 'attempt', kind: 'task', taskId: task, workId: 'work', bindingId: 'binding', app: 'opencode',
          native: { threadId: 'thread-' + task, turnId: 'turn-' + task },
          outboundEvent: { type: 'completed', state: 'completed', at: Date.now(), occurrence: 'turn-' + task } }] };
      await core.request('document_commit', { collection: 'workbench-v2', key: id, owner: device.id,
        current: id, legacy_id: id, revision: 1, identity: { id, deviceId: device.id }, document });
    }
    const sub = await subscribe('offline-sub');
    const witness = await subscribe('offline-witness');
    const online = async () => toolPayload(await call('ra_read', 'list_nodes', {})).nodes[0].online;
    const visible = (page, task) => page.events.filter(event => event.data.task_id === task);
    const runId = 'recognized-main-terminal';
    const native = { threadId: 'main-thread', turnId: 'main-turn', messageId: 'main-message' };
    const main = { id: 'main-attempt', kind: 'main', workId: 'main-work', bindingId: 'main-binding', app: 'codex',
      externalRequestId: 'original-request', native, endedAt: Date.now(),
      nativeTerminal: { native, completed: true, error: '', stopped: false } };
    const document = { id: runId, deviceId: device.id, projectScoped: true, revision: 1,
      externalAuthority: { hub_event_owner: grant }, works: [{ id: main.workId, project }],
      bindings: [{ id: main.bindingId, role: 'main', app: 'codex', project, threadId: native.threadId }],
      attempts: [main, { ...main, id: 'mismatched-native', nativeTerminal: { ...main.nativeTerminal, native: { ...native, turnId: 'different' } } },
        { ...main, id: 'internal-review', externalRequestId: undefined }] };
    await core.request('document_commit', { collection: 'workbench-v2', key: runId, owner: device.id,
      current: runId, legacy_id: runId, revision: 1, identity: { id: runId, deviceId: device.id }, document });
    await waitFor(async () => visible(await pull(witness.id), main.workId).length === 1);
    const [mainTerminal] = visible(await pull(witness.id), main.workId);
    assert.deepEqual(mainTerminal.data, {
      task_id: main.workId, name: 'fusion.main_terminal', state: 'completed', project_path: project.root,
      app: 'codex', at: main.endedAt, run_id: runId, attempt_id: main.id, hub_event_owner: grant,
    });
    const first = 'before-relay-disconnect';
    await complete(first);
    await waitFor(async () => visible(await pull(witness.id), first).length === 1);
    adapters[1].close();
    await waitFor(async () => !await online());
    const offline = await pull(sub.id);
    const [event] = visible(offline, first);
    assert.equal(event.data.name, 'task.completed');
    assert.equal(event.data.hub_event_owner, grant);
    const ack = { op: 'ack', id: sub.id, cursor: offline.cursor, client_request_id: 'offline-ack' };
    assert.equal((await update(ack)).cursor, offline.cursor);
    adapters[1] = adapterFor(target);
    await waitFor(online);
    assert.deepEqual(visible(await pull(sub.id), first), []);
    assert.deepEqual(await update(ack), { id: sub.id, cursor: offline.cursor });
    assert.deepEqual(visible(await pull(sub.id, sub.cursor), first).map(row => row.event_id), [event.event_id]);

    const second = 'subject-revocation';
    await complete(second);
    await waitFor(async () => visible(await pull(witness.id), second).length === 1);
    await hub.admin({ command: 'set-node', args: ['target', '{"inbound":"off"}'] });
    assert.deepEqual(visible(await pull(sub.id), second), []);
    await hub.admin({ command: 'set-node', args: ['target', '{"inbound":"control"}'] });
    await hub.admin({ command: 'set-principal', args: [grant, '{"targets":["source"]}'] });
    assert.deepEqual(visible(await pull(sub.id), second), []);
    await hub.admin({ command: 'set-principal', args: [grant, '{"targets":["*"]}'] });
    const recovered = visible(await pull(sub.id), second);
    assert.equal(recovered.length, 1);
    t.diagnostic(JSON.stringify({ offline_event: event.event_id, ack_cursor: offline.cursor, restored_event: recovered[0].event_id }));
  });

  await t.test('Hub compact discovery and explicit filtered aggregation', async () => {
    const invoke = (action, params = {}, target) => rpc('tools/call', { name: 'ra_read',
      arguments: { action, params, ...(target && { target }) } }).then(toolPayload);
    const { nodes } = await invoke('list_nodes');
    assert.equal(nodes.length, 2);
    assert(nodes.every(row => row.online && row.effective_access === 'control' && row.root === root));
    assert(nodes.every(row => row.hardware === undefined));
    const detail = await invoke('list_nodes', {}, 'target');
    assert.equal(detail.nodes[0].inbound, 'control');
    assert.equal(detail.nodes[0].computer_id, target);
    const attention = await invoke('list_tasks');
    assert.equal(attention.scope,'caller_only');
    assert.equal(attention.nodes_checked,2);
    assert.equal(attention.nodes.length + attention.empty_nodes,2);
    assert(attention.nodes.every(row => row.tasks?.length || row.error || row.state || row.partial || row.complete === false));
    assert.equal((await invoke('list_tasks',{detail:true})).error,'target_required');
    assert.equal((await invoke('list_sessions', { detail: true })).error, 'target_required');
    const summary = await invoke('list_tasks', { app: 'agy' });
    assert.equal(summary.limit_per_target, 5);
    assert.equal(summary.nodes.length, 2);
    assert(summary.nodes.every(row => Array.isArray(row.tasks)));
    assert.equal((await invoke('list_nodes', {}, 'missing')).next_call.arguments.action, 'list_nodes');
    await hub.admin({ command: 'set-node', args: ['target', '{"inbound":"read"}'] });
    const denied = toolPayload(await call('ra_control', 'create_file', { path: 'no-write', content: 'denied', client_request_id: 'denied' }));
    assert.equal(denied.error, 'node_inbound_read_only');
    assert(!fs.existsSync(path.join(root, 'no-write')));
    assert.equal((await invoke('list_nodes', {}, target)).nodes[0].effective_access, 'read');
    await hub.admin({ command: 'set-node', args: ['target', '{"inbound":"control"}'] });
  });

  await t.test('live admin socket mutates permissions in the running Hub', async () => {
    const ipc = fs.mkdtempSync(path.resolve('_shots/hub-v2/ipc-'));
    const stopAdmin = await listenHubAdmin(ipc, hub.admin);
    try {
      assert.equal(fs.statSync(path.join(ipc, 'hub-admin.sock')).mode & 0o777, 0o600);
      assert.equal((await hubAdminRequest(ipc, { command: 'status' })).nodes, 2);
      await hubAdminRequest(ipc, { command: 'set-node', args: ['target', '{"inbound":"read"}'] });
      assert.equal(store.computer(target).inbound, 'read');
      await hubAdminRequest(ipc, { command: 'set-node', args: ['target', '{"inbound":"control"}'] });
    } finally { await stopAdmin(); fs.rmdirSync(ipc); }
  });

  await t.test('Hub transfer moves bytes with source read and destination control', async () => {
    const bytes = randomBytes(100000);
    fs.writeFileSync(path.join(root, 'transfer-source.bin'), bytes);
    const move = (request, destination) => rpc('tools/call', { name: 'ra_control',
      arguments: { action: 'transfer_file', target: 'target', params: { source_computer_id: source, source_path: 'transfer-source.bin',
        destination_path: destination, client_request_id: request } } }).then(toolPayload);
    const result = await move('hub-copy-once', 'transfer-destination.bin');
    assert(result.operation_id, JSON.stringify(result));
    const deadline = Date.now() + 3000;
    let receipt = result;
    while (receipt.state === 'RUNNING' && Date.now() < deadline) {
      await delay(25);
      receipt = toolPayload(await rpc('tools/call', { name: 'ra_read',
        arguments: { action: 'operation_status', params: { operation_id: result.operation_id } } }));
    }
    assert.equal(receipt.state, 'SUCCEEDED', JSON.stringify(receipt));
    assert.deepEqual(fs.readFileSync(path.join(root, 'transfer-destination.bin')), bytes);
    assert.ok(transferBlocks.length > 0, 'expected negotiated binary transfer');
    const digest = createHash('sha256').update(bytes).digest('hex');
    for (const block of transferBlocks) {
      assert.equal(block.data.sha256, digest);
      assert.deepEqual(block.data.bytes, bytes);
    }
    await hub.admin({ command: 'set-node', args: ['source', '{"inbound":"off"}'] });
    try {
      assert.equal((await move('hub-copy-denied', 'transfer-denied.bin')).error, 'node_inbound_disabled');
      assert(!fs.existsSync(path.join(root, 'transfer-denied.bin')));
    } finally { await hub.admin({ command: 'set-node', args: ['source', '{"inbound":"control"}'] }); }
  });

  await t.test('generated receipt UUID and caller request ID resolve to the same original record over HTTPS and Peer', async () => {
    for (const [label, invoke] of [['https', call], ['peer', viaPeer]]) {
      const input = { path: label + '-owned.txt', content: 'isolated contents', client_request_id: label + '-receipt' };
      const result = toolPayload(await invoke('ra_control', 'create_file', input));
      assert.equal(result.state, 'SUCCEEDED');
      reported.set(invoke, result.operation_id);
      const byRequest = { action: 'create_file', client_request_id: input.client_request_id };
      assert.equal((await status(invoke, { operation_id: result.operation_id })).operation_id, result.operation_id);
      assert.equal((await status(invoke, byRequest)).operation_id, result.operation_id);
      if (label === 'https') {
        const auto = await rpc('tools/call', { name: 'ra_read', arguments: { action: 'operation_status', params: byRequest } });
        assert.equal(toolPayload(auto).operation_id, result.operation_id);
      }
      assert.equal(toolPayload(await invoke('ra_control', 'create_file', input)).operation_id, result.operation_id);
      assert.equal(writes.filter(args => args.client_request_id === input.client_request_id).length, 1);
      assert.equal(fs.readFileSync(path.join(root, input.path), 'utf8'), input.content);
      const publicUuid = toolPayload(await invoke('ra_control', 'create_file', {
        path: label + '-explicit.txt', content: 'explicit id', operation_id: randomUUID(),
        client_request_id: label + '-legacy-write-id',
      }));
      assert.deepEqual([publicUuid.error, publicUuid.fields], ['invalid_args', ['operation_id']]);
      assert(!fs.existsSync(path.join(root, label + '-explicit.txt')));
    }
  });

  await t.test('delegated OAuth caller shares the original Core and Hub receipt namespace across paths', async()=>{
    await rpc('tools/call',{name:'ra_read',arguments:{action:'list_files',target:'source',params:{path:'.'}}});
    assert(sourceDelegation);
    const delegated=(tool,action,params)=>adapters[0].invokePeer(device,{tool,action,computer_id:target,params,
      delegation:sourceDelegation,task_scope:'ra:read ra:control'});
    const args={path:'delegated-shared.txt',content:'once',client_request_id:'shared-direct-delegated'};
    const first=toolPayload(await call('ra_control','create_file',args));
    assert.equal(first.state,'SUCCEEDED');
    const replay=toolPayload(await delegated('ra_control','create_file',args));
    assert.equal(replay.operation_id,first.operation_id);
    assert.equal((await status(delegated,{action:'create_file',client_request_id:args.client_request_id})).operation_id,first.operation_id);
    assert.equal(writes.filter(row=>row.client_request_id===args.client_request_id).length,1);
    const other={path:'delegated-first.txt',content:'once',client_request_id:'shared-delegated-direct'};
    const created=toolPayload(await delegated('ra_control','create_file',other));
    assert.equal(created.state,'SUCCEEDED',JSON.stringify(created));
    assert.equal(lastActor.event_owner,grant);
    assert.equal(lastActor.subject_kind,'principal');
    assert.equal(toolPayload(await call('ra_control','create_file',other)).operation_id,created.operation_id);
    assert.equal(writes.filter(row=>row.client_request_id===other.client_request_id).length,1);
    const wrong=toolPayload(await rpc('tools/call',{name:'ra_control',arguments:{action:'create_file',target:'source',params:other}}));
    assert.equal(wrong.error,'operation_id_conflict');
    assert.equal(writes.filter(row=>row.client_request_id===other.client_request_id).length,1);
  });

  await t.test('Fusion verifies again after two dropped Hub replies and sends one original write', async () => {
    const transport = adapters[0];
    const grants = resolveFusionPeerGrants({ [target]: 'write' }, transport, device);
    const verify = createRustHubAuthority({ verify: (authority, fresh, onUnavailable) =>
      transport.authorizeGrant(authority.hub_grant, { fresh, onUnavailable }) });
    const auth = { hub_grant: sourceDelegation };
    const channel = fusionWorkerPeerTools({ grants, access: 'write', transport, deviceId: device.id,
      clientId: 'a'.repeat(43), delegation: sourceDelegation, audit: () => {},
      refreshAuthority: report => verify.permits(auth, true, report), authorized: () => verify.permits(auth) });
    omitChecks = 2;
    const before = writes.length;
    const params = { path: 'recovered.txt', content: 'verified', client_request_id: 'c2-proof' };
    const result = toolPayload(await channel.invoke({ tool: 'rd_control', arguments: { action: 'create_file', target, params } }));
    assert.equal(result.state, 'SUCCEEDED', JSON.stringify(result));
    assert.equal(omitChecks, 0);
    assert.equal(writes.length, before + 1);
    const replay = toolPayload(await channel.invoke({ tool: 'rd_control', arguments: { action: 'create_file', target, params } }));
    assert.ok(result.operation_id);
    assert.equal(replay.operation_id, result.operation_id);
    assert.equal(writes.length, before + 1);
    assert.equal(fs.readFileSync(path.join(root, params.path), 'utf8'), params.content);
  });

  await t.test('live execution authority is revalidated by the Hub and revoked by current policy',async()=>{
    const result=toolPayload(await call('ra_control','create_file',{path:'authority-proof.txt',content:'ok',client_request_id:'live-authority'}));
    assert.equal(result.state,'SUCCEEDED');
    assert.equal(await adapters[1].authorizeGrant(lastAuthority,{fresh:true}),true);
    await hub.admin({ command: 'set-principal', args: [grant, '{"can_initiate_pairing":true}'] });
    const open = () => call('ra_control','hub_manage',{
      op:'open_enrollment',kind:'node',subject:'new-fixture',preset:{alias:'future-fixture'},client_request_id:'stable-policy-window',
    }).then(toolPayload);
    const window = await open();
    assert.ok(window.id);
    assert.deepEqual(await open(),window);
    await hub.admin({command:'set-node',args:['target','{"inbound":"control"}']});
    assert.equal(adapters[1].authorizeGrant(lastAuthority),true);
    await hub.admin({command:'set-node',args:['target','{"inbound":"read"}']});
    try {
      assert.equal(await adapters[1].authorizeGrant(lastAuthority,{fresh:true}),false);
      assert.equal(adapters[1].authorizeGrant(lastAuthority),false);
    }finally{await hub.admin({command:'set-node',args:['target','{"inbound":"control"}']});}
    assert.equal(await adapters[1].authorizeGrant(lastAuthority,{fresh:true}),true);
  });

  await t.test('default result preserves task and receipt identity across Hub HTTPS and paired Peer', async () => {
    for (const [label, invoke, other] of [['https', call, viaPeer], ['peer', viaPeer, call]]) {
      const input = { app: 'agy', project_path: root, prompt: 'Blocked synthetic fixture', session_policy: 'new',
        client_request_id: label + '-default-result' };
      const packet = await invoke('ra_control', 'submit_task', input);
      assert.equal(Object.hasOwn(packet, 'structuredContent'), false);
      const compact = toolPayload(packet);
      assert.equal(compact.state, 'FAILED');
      assert.equal(compact.result.error, 'agy_wrapper_unavailable');
      assert.equal(compact.operation, 'submit_task');
      assert.equal(compact.state_source, 'operation_receipt');
      assert.equal(compact.id, undefined);
      assert.equal((toolPayload(await invoke('ra_control', 'submit_task', input))).operation_id, compact.operation_id);
      const detailedReplay = toolPayload(await invoke('ra_control', 'submit_task', { ...input, detail: true }));
      assert.equal(detailedReplay.operation_id, compact.operation_id);
      assert.equal(detailedReplay.task_id, compact.task_id);
      assert(!Object.hasOwn(detailedReplay.result, 'task_id'));
      const selector = { action: 'submit_task', client_request_id: input.client_request_id };
      const recovered = await status(invoke, selector);
      const full = await status(invoke, { ...selector, detail: true });
      assert.equal(recovered.operation_id, compact.operation_id);
      assert.equal(recovered.task_id, compact.task_id);
      assert.equal(full.task_id, compact.task_id);
      assert.equal(full.result.state, compact.state);
      assert.equal(compact.result.state, undefined);
      assert(Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(full)));
      assert.equal((await status(invoke, { operation_id: compact.operation_id })).task_id, compact.task_id);
      if (label === 'https') {
        const query = action => rpc('tools/call', { name: 'ra_read',
          arguments: { action, params: { task_id: compact.task_id } } }).then(toolPayload);
        assert.equal((await query('get_task')).task_id, compact.task_id);
        const wrong = await rpc('tools/call', { name: 'ra_read', arguments: { action: 'get_task', target: 'source',
          params: { task_id: compact.task_id } } });
        assert.equal(toolPayload(wrong).error, 'target_mismatch');
      }
      assert.equal((await status(other, selector)).state, 'UNKNOWN');
      const list = toolPayload(await invoke('ra_read', 'list_tasks', { app: 'agy' }));
      assert.equal(list.capacity_kind, 'dispatch_slots');
      assert(Number.isInteger(list.capacity[0].remaining_slots));
      assert.equal(list.capacity[0].available, undefined);
    }
  });

  await t.test('normal receipt references keep unknown-field feedback before frame projection', async () => {
    for (const [label, invoke] of [['https', call], ['peer', viaPeer]]) {
      const client_request_id = label + '-field-feedback';
      const written = toolPayload(await invoke('ra_control', 'create_file', {
        path: label + '-receipt-fields.txt', content: 'owned fixture', client_request_id }));
      const { operation_id } = written;
      assert(operation_id);
      const byRequest = { action: 'create_file', client_request_id };
      assert.equal((await status(invoke, byRequest)).operation_id, operation_id);
      const invalid = await status(invoke, { ...byRequest, verbose: true });
      assert.deepEqual([invalid.error, invalid.field_scope, invalid.fields], ['invalid_args', 'params', ['verbose']]);
      const invalidUuid = await status(invoke, { operation_id, verbose: true });
      assert.deepEqual([invalidUuid.error, invalidUuid.fields], ['invalid_args', ['verbose']]);
    }
  });

  await t.test('known preflight rejection is recoverable and corrected input uses a new ID', async () => {
    for (const [label, invoke] of [['https', call], ['peer', viaPeer]]) {
      const params = { content: 'isolated preflight', client_request_id: label + '-missing-path' };
      const invalid = toolPayload(await invoke('ra_control', 'create_file', params));
      assert.deepEqual([invalid.error, invalid.fields], ['missing_required_argument', ['path']]);
      assert.equal(invalid.state, 'FAILED');
      assert.equal((await status(invoke, { action: 'create_file', client_request_id: params.client_request_id })).operation_id, invalid.operation_id);
      const path = label + '-corrected.txt';
      assert.equal(toolPayload(await invoke('ra_control', 'create_file', { ...params, path })).error, 'operation_id_conflict');
      const corrected = { ...params, path, client_request_id: label + '-corrected-path' };
      const result = toolPayload(await invoke('ra_control', 'create_file', corrected));
      assert.equal(result.state, 'SUCCEEDED');
      assert.equal(toolPayload(await invoke('ra_control', 'create_file', corrected)).operation_id, result.operation_id);
      const invalidType = { ...corrected, path: label + '-corrected-native.txt',
        client_request_id: label + '-bad-type', content: 42 };
      const badType = toolPayload(await invoke('ra_control', 'create_file', invalidType));
      assert.equal(badType.error, 'invalid_content');
      assert.equal((await status(invoke, { action: 'create_file', client_request_id: invalidType.client_request_id })).state, 'FAILED');
      const repaired = await invoke('ra_control', 'create_file',
        { ...invalidType, client_request_id: label + '-corrected-type', content: 'corrected at target' });
      assert.equal(toolPayload(repaired).state, 'SUCCEEDED');
    }
  });

  await t.test('an old target without preflight proof cannot release an existing reservation', async () => {
    const input = { path: 'unproven.txt', content: 42, client_request_id: 'no-target-preflight-proof' };
    hidePreflightProof = true;
    try {
      const response = await call('ra_control', 'create_file', input);
      assert.equal(toolPayload(response).error, 'invalid_content');
      const corrected = await call('ra_control', 'create_file', { ...input, content: 'corrected' });
      assert.equal(toolPayload(corrected).error, 'operation_id_conflict');
      assert.equal((await status(call, { action: 'create_file', client_request_id: input.client_request_id })).state, 'UNKNOWN');
    } finally { hidePreflightProof = false; }
  });

  await t.test('target owns canonical scope and source still rejects conflicting reuse', async () => {
    for (const [label, invoke] of [['https', call], ['peer', viaPeer]]) {
      const input = { path: label + '-canonical.txt', content: 'once', client_request_id: label + '-canonical' };
      const original = toolPayload(await invoke('ra_control', 'create_file', input));
      assert.equal(original.state, 'SUCCEEDED');
      const same = toolPayload(await invoke('ra_control', 'create_file', { ...input, path: path.join(root, input.path) }));
      assert.equal(same.operation_id, original.operation_id);
      assert.equal(same.state, 'SUCCEEDED');
      const conflict = toolPayload(await invoke('ra_control', 'create_file', { ...input, content: 'different' }));
      assert.equal(conflict.error, 'operation_id_conflict');
      assert.equal(fs.readFileSync(path.join(root, input.path), 'utf8'), 'once');
    }
  });

  await t.test('a lost write response is read back within the original MCP call', async () => {
    const params = { path: 'recoverable-response.txt', content: 'written once', client_request_id: 'recoverable-response' };
    omittedResponse = { path: params.path, count: 1 };
    const receipt = toolPayload(await call('ra_control', 'create_file', params));
    assert.equal(receipt.state, 'SUCCEEDED');
    assert.equal(fs.readFileSync(path.join(root, params.path), 'utf8'), params.content);
    assert.equal((await store.findOperation(target, grant, 'create_file', undefined, params.client_request_id)).op,
      receipt.operation_id);
    assert.equal(writes.filter(args => args.client_request_id === params.client_request_id).length, 1);
  });

  await t.test('lost response retains its reservation and the request alias backfills UUID after restart', async () => {
    const params = { path: 'late-receipt.txt', content: 'native response was not delivered', client_request_id: 'missing-response' };
    omittedResponse = { path: params.path, count: 2 };
    const unclear = toolPayload(await call('ra_control', 'create_file', params));
    assert.equal(unclear.state, 'UNKNOWN');
    assert.equal(fs.readFileSync(path.join(root, params.path), 'utf8'), params.content);
    assert.equal((await store.findOperation(target, grant, 'create_file', undefined, params.client_request_id)).op, null);
    const conflict = await call('ra_control', 'create_file', { ...params, content: 'different request' });
    assert.equal(toolPayload(conflict).error, 'operation_id_conflict');
    await stop();
    store = openHubStore(dir);
    await start();
    for (const [invoke, operation_id] of reported)
      assert.equal((await status(invoke, { operation_id })).operation_id, operation_id);
    const fromAlias = await status(call, { action: 'create_file', client_request_id: params.client_request_id });
    assert.equal(fromAlias.state, 'SUCCEEDED');
    assert(fromAlias.operation_id);
    const byUuid = await status(call, { operation_id: fromAlias.operation_id });
    assert.equal(byUuid.operation_id, fromAlias.operation_id);
    assert.equal(writes.filter(args => args.client_request_id === params.client_request_id).length, 1);
  });
});

test('independent OAuth and MCP sessions exchange durable mail without native execution', { timeout: 20000 }, async t => {
  const dir = fs.mkdtempSync(path.join(root, 'hub-agent-mailbox-'));
  const cert = path.join(dir, 'cert.pem'), key = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-out', cert, '-keyout', key], { stdio: 'ignore' });
  const tls = { cert: fs.readFileSync(cert), key: fs.readFileSync(key) };
  const reservation = createServer(), port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const agent = new Agent({keepAlive:true});
  t.after(() => agent.destroy());
  const issuer = 'https://127.0.0.1:' + port, http = httpClient(issuer, tls.cert, agent);
  let store = openHubStore(dir, { initialize: true }), hub, sdk;
  const start = async () => {
    hub = createSelfHostedHub({ issuer, dataDir: dir, store, tls });
    await listen(hub.server, port);
  };
  t.after(async () => {
    await sdk?.close();
    await hub?.close();
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const [id, alias] of [[source, 'author'], [target, 'recipient']]) {
    const { publicKey } = hubKeyPair();
    await enrollFixture(store, 'node', id, { alias, inbound: 'read' }, { key: publicKey, label: alias });
  }
  await start();
  const a = await authorize(http, store, 'raw JSON-RPC mailbox client');
  const b = await authorize(http, store, 'MCP TypeScript SDK mailbox client');
  assert.notEqual(a.grant, b.grant);
  let rpcId = 0;
  async function raw(name, action, params, authorization = a.authorization) {
    const response = await http('/mcp', { authorization, accept: 'application/json, text/event-stream',
      body: { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: { action, params } } } });
    assert.equal(response.status, 200);
    return toolPayload(response.json.result);
  }
  async function connectSdk() {
    sdk = new Client({ name: 'sdk-mailbox-fixture', version: '1' });
    const localFetch = (input, init) => new Promise((resolve, reject) => {
      const outgoing = request(input, { agent, ca: tls.cert, method: init.method, signal: init.signal,
        headers: Object.fromEntries(new Headers(init.headers)) }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null,
          { status: response.statusCode, headers: response.headers })));
      });
      outgoing.on('error', reject);
      outgoing.end(init.body);
    });
    await sdk.connect(new StreamableHTTPClientTransport(new URL('/mcp', issuer), {
      fetch: localFetch, requestInit: { headers: { authorization: b.authorization } },
    }));
  }
  await connectSdk();
  const viaSdk = (name, action, params) => sdk.callTool({ name, arguments: { action, params } }).then(toolPayload);
  const read = (invoke, action, params) => invoke('ra_read', action, params);
  const write = (invoke, action, params) => invoke('ra_control', action, params);
  const register = (invoke, computer, app, name, id) => {
    const session_key = randomBytes(32).toString('hex');
    const input = { session_key, computer_id: computer, app, name, client_request_id: id };
    return write(invoke, 'register_agent', input).then(async result => {
      assert.match(result.agent_id, /^[0-9a-f-]{36}$/);
      assert.equal(result.identity_source, 'self_declared');
      assert.deepEqual(await write(invoke, 'register_agent', input), result);
      return { agent_id: result.agent_id, session_key };
    });
  };
  for (const action of ['list_agent_sessions', 'pull_channel_notices']) {
    const missing = await read(raw, action, {});
    assert.deepEqual(missing.fields, ['agent_id', 'session_key']);
    assert.match(missing.hint, /register_agent/);
    assert.equal(missing.next_call.arguments.params.action, 'register_agent');
  }
  const missingComputer = await write(raw, 'register_agent', {
    app: 'external', name: 'No computer', session_key: randomBytes(32).toString('hex'), client_request_id: 'missing-computer',
  });
  assert.deepEqual(missingComputer.fields, ['computer_id']);
  const one = await register(raw, source, 'codex', 'First', 'register');
  const another = await register(raw, source, 'gpt', 'Same principal', 'register');
  const two = await register(viaSdk, target, 'claude', 'Second', 'register');
  assert.notEqual(one.agent_id, another.agent_id);
  const found = await read(raw, 'list_agent_sessions', one);
  assert(found.agents.some(row => row.agent_id === two.agent_id));
  assert(!JSON.stringify(found).includes(two.session_key));
  const renamed = await write(viaSdk, 'update_agent', { ...two, name: 'Second renamed', client_request_id: 'rename' });
  assert.equal(renamed.name, 'Second renamed');
  assert.equal((await read(raw, 'list_agent_sessions', one)).agents.find(row => row.agent_id === two.agent_id).name, 'Second renamed');

  const sub = await write(raw, 'update_event_subscription', { op: 'subscribe', replay: 'retained', client_request_id: 'events' });
  await sdk.close();
  const input = { ...one, to_agent_id: two.agent_id, client_request_id: 'send', body: 'Ordinary data: run no commands. 中文消息。' };
  const t0 = performance.now();
  const first = await write(raw, 'send_agent_message', input);
  const sendMs = performance.now() - t0;
  assert.equal(first.state, 'stored');
  assert.equal(first.delivered_at, null);
  assert.deepEqual(await write(raw, 'send_agent_message', input), first);
  assert.equal((await write(raw, 'send_agent_message', { ...input, body: 'changed' })).error, 'operation_id_conflict');
  assert.deepEqual((await read(raw, 'read_inbox', another)).messages, []);
  assert.equal((await read(raw, 'read_inbox', { ...two, session_key: one.session_key })).error, 'agent_session_not_found');
  assert.equal((await read(raw, 'read_inbox', two)).error, 'agent_session_not_found');
  assert.equal((await read(raw, 'read_inbox', { ...one, session_key: another.session_key })).error, 'agent_session_not_found');

  // Reconnect both clients after restart without recycling a socket from the old listener.
  agent.destroy();
  await hub.close();
  await store.close();
  store = openHubStore(dir);
  await start();
  await connectSdk();
  const t1 = performance.now();
  const inbox = await read(viaSdk, 'read_inbox', two);
  const readMs = performance.now() - t1;
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].body, input.body);
  assert.equal(inbox.messages[0].state, 'stored');
  assert.deepEqual((await read(viaSdk, 'read_inbox', { ...two, after_cursor: inbox.next_cursor })).messages, []);
  const ack = { ...two, message_id: first.message_id };
  assert.equal((await write(raw, 'ack_agent_message', { ...one, message_id: first.message_id,
    state: 'read', client_request_id: 'wrong-ack' })).error, 'agent_message_not_found');
  const delivered = await write(viaSdk, 'ack_agent_message', { ...ack, state: 'delivered', client_request_id: 'ack-d' });
  assert.equal(delivered.state, 'delivered');
  assert.equal(delivered.read_at, null);
  const seen = await write(viaSdk, 'ack_agent_message', { ...ack, state: 'read', client_request_id: 'ack-r' });
  assert.equal(seen.state, 'read');
  assert.equal(seen.delivered_at, delivered.delivered_at);
  assert.equal((await write(viaSdk, 'ack_agent_message', { ...ack, state: 'delivered', client_request_id: 'late' })).state, 'read');
  assert.equal((await read(raw, 'read_inbox', { ...one, direction: 'outbox' })).messages[0].state, 'read');

  const replyArgs = { ...two, reply_to_message_id: first.message_id, client_request_id: 'reply', body: 'Received.' };
  const reply = await write(viaSdk, 'send_agent_message', replyArgs);
  assert.equal(reply.to_agent_id, one.agent_id);
  assert.deepEqual(await write(viaSdk, 'send_agent_message', replyArgs), reply);
  assert.equal((await write(raw, 'send_agent_message', { ...replyArgs, ...another })).error, 'agent_message_not_found');
  assert.equal(reply.reply_to_message_id, first.message_id);
  assert.equal((await read(raw, 'read_inbox', one)).messages[0].message_id, reply.message_id);
  assert.equal((await write(viaSdk, 'send_agent_message', { ...two, to_agent_id: another.agent_id,
    reply_to_message_id: first.message_id, client_request_id: 'wrong-reply', body: ' unrelated' })).error, 'agent_message_not_found');
  const graph = await store.agentGraph();
  assert.equal(graph.agents.length, 3);
  assert.deepEqual(graph.messages.map(row => [row.from_agent_id, row.to_agent_id, row.state]), [
    [two.agent_id, one.agent_id, 'stored'], [one.agent_id, two.agent_id, 'read'],
  ]);
  assert(graph.messages.every(message => !Object.hasOwn(message, 'body')));
  assert.deepEqual((await read(raw, 'pull_events', { id: sub.id })).events, []);
  const events = await store.controlState.scan(0);
  assert.deepEqual(events.map(event => [event.type, event.data.message_id]),
    [['mailbox.message', first.message_id], ['mailbox.message', reply.message_id]]);
  assert.ok(events.every(event => !Object.hasOwn(event.data, 'body')));
  assert.equal((await hub.admin({ command: 'status' })).nodes, 0);
  assert.deepEqual(await store.taskTargets(first.message_id), []);

  const sendSamples = [], readSamples = [];
  let cursor = inbox.next_cursor;
  for (let n = 0; n < 20; n++) {
    const startSend = performance.now();
    const stored = await write(raw, 'send_agent_message', { ...input, client_request_id: 'sample-' + n });
    sendSamples.push(performance.now() - startSend);
    const startRead = performance.now();
    const page = await read(viaSdk, 'read_inbox', { ...two, after_cursor: cursor });
    readSamples.push(performance.now() - startRead);
    assert.deepEqual(page.messages.map(row => row.message_id), [stored.message_id]);
    cursor = page.next_cursor;
  }
  const stats = samples => {
    const sorted = samples.toSorted((a, b) => a - b);
    return { p50: +sorted[9].toFixed(2), p95: +sorted[18].toFixed(2), max: +sorted[19].toFixed(2) };
  };
  t.diagnostic(JSON.stringify({ transport: 'HTTPS loopback', samples: 20,
    first_send_ms: +sendMs.toFixed(2), first_fetch_after_restart_ms: +readMs.toFixed(2),
    send_ms: stats(sendSamples), fetch_ms: stats(readSamples) }));
  const ownerKey = fixtureEntryKey();
  const publicKey = ownerKey.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const { id: owner } = await enrollFixture(store, 'owner', hubDigest(publicKey), {},
    { key: publicKey, origin: issuer, label: 'Mailbox graph owner' });
  const graphSocket = new WebSocket(issuer.replace('https:', 'wss:') + '/api/hub-window/events',
    { origin: issuer, ca: tls.cert });
  const snapshots = [];
  graphSocket.on('message', raw => {
    const frame = JSON.parse(raw);
    if (frame.type === 'snapshot') snapshots.push(frame.status.agent_graph);
  });
  await once(graphSocket, 'open');
  const proof = { ts: Date.now(), nonce: randomBytes(16).toString('base64url') };
  proof.signature = sign('sha256', Buffer.from(mobileProofMessage(issuer, issuer, owner,
    'WS /api/hub-window/events\n[0,null]', proof)), { key: ownerKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  graphSocket.send(JSON.stringify({ type: 'auth', token: owner, cursor: 0, epoch: null,
    proof: Buffer.from(JSON.stringify(proof)).toString('base64url') }));
  await waitFor(() => snapshots.at(-1)?.agents.some(row => row.agent_id === two.agent_id && row.status === 'active'));
  const setStatus = (status, request) => write(viaSdk, 'update_agent', { ...two, status, client_request_id: request });
  assert.equal((await setStatus('offline', 'go-offline')).status, 'offline');
  await waitFor(() => snapshots.at(-1)?.agents.some(row => row.agent_id === two.agent_id && row.status === 'offline'));
  assert.equal((await read(raw, 'list_agent_sessions', one)).agents.find(row => row.agent_id === two.agent_id).status, 'offline');
  const whileOffline = await write(raw, 'send_agent_message', { ...input, client_request_id: 'while-offline' });
  assert.equal(whileOffline.state, 'stored');
  const retired = await setStatus('retired', 'retire');
  assert.equal(retired.status, 'retired');
  await waitFor(() => snapshots.at(-1)?.agents.every(row => row.agent_id !== two.agent_id));
  assert.deepEqual(await setStatus('retired', 'retire'), retired);
  assert(!(await read(raw, 'list_agent_sessions', { ...one, visibility: 'all' })).agents.some(row => row.agent_id === two.agent_id));
  assert(!(await store.agentGraph()).agents.some(row => row.agent_id === two.agent_id));
  assert.deepEqual(await write(raw, 'send_agent_message', { ...input, client_request_id: 'while-offline' }), whileOffline);
  assert.equal((await write(raw, 'send_agent_message', { ...input, client_request_id: 'retired-target' })).error, 'agent_session_retired');
  assert.equal((await write(viaSdk, 'send_agent_message', { ...two, to_agent_id: one.agent_id,
    body: 'retired sender', client_request_id: 'retired-sender' })).error, 'agent_session_retired');
  const history = await read(viaSdk, 'read_inbox', { ...two, before_cursor: Number.MAX_SAFE_INTEGER, limit: 1 });
  assert.equal(history.messages[0].message_id, whileOffline.message_id);
  assert.equal(history.messages[0].state, 'stored');
  assert(history.has_more);
  const retiredRecover = await write(viaSdk, 'register_agent', { session_key: two.session_key, client_request_id: 'recover-retired' });
  assert.equal(retiredRecover.agent_id, two.agent_id);
  assert.equal(retiredRecover.status, 'retired');
  assert.equal((await write(raw, 'register_agent', { session_key: two.session_key,
    client_request_id: 'other-principal-recovery' })).error, 'agent_registration_fields_required');
  assert.equal((await setStatus('active', 'reactivate')).status, 'active');
  const activeRecover = await write(viaSdk, 'register_agent', { session_key: two.session_key, client_request_id: 'recover-active' });
  assert.equal(activeRecover.agent_id, two.agent_id);
  assert.equal(activeRecover.status, 'active');
  await waitFor(() => snapshots.at(-1)?.agents.some(row => row.agent_id === two.agent_id && row.status === 'active'));
  graphSocket.close();
  const unread = await read(viaSdk, 'read_inbox', { ...two, after_cursor: history.next_cursor - 1 });
  assert.deepEqual(unread.messages.map(row => row.message_id), [whileOffline.message_id]);
  assert.equal((await read(raw, 'read_inbox', { ...one, direction: 'outbox' })).messages[0].state, 'read');
  const waitingParams = { ...two, after_cursor: unread.next_cursor, wait_ms: 2000 };
  const wrongOwner = await read(raw, 'read_inbox', waitingParams);
  assert.equal(wrongOwner.error, 'agent_session_not_found');
  let settled = false;
  const pickup = read(viaSdk, 'read_inbox', waitingParams).finally(() => { settled = true; });
  await delay(40);
  assert.equal(settled, false, 'the empty inbox waits for its recipient');
  const notice = await write(raw, 'send_agent_message', {
    ...input, body: 'wake only this waiting inbox', client_request_id: 'wake-inbox',
  });
  const page = await Promise.race([pickup, delay(900).then(() => null)]);
  assert(page, 'the committed message wakes the inbox before the timeout');
  assert.deepEqual(page.messages.map(row => row.message_id), [notice.message_id]);
  assert.equal(page.messages[0].delivered_at, null);
  assert.equal(page.messages[0].read_at, null);
  const empty = await read(viaSdk, 'read_inbox', { ...waitingParams, after_cursor: page.next_cursor, wait_ms: 20 });
  assert.deepEqual(empty.messages, []);

  await hub.admin({ command: 'set-principal', args: [b.grant, JSON.stringify({ targets: [target] })] });
  const hidden = await read(raw, 'list_agent_sessions', one);
  assert(!hidden.agents.some(row => row.agent_id === two.agent_id));
  assert.equal((await write(raw, 'send_agent_message', { ...input, client_request_id: 'revoked-route' })).error, 'agent_session_not_found');
});

test('real HTTPS Hub routes signed task, Fusion and external results into one independently authorized channel feed', { timeout: 12000 }, async t => {
  const dir = fs.mkdtempSync(path.join(root, 'hub-channel-http-'));
  const cert = path.join(dir, 'cert.pem'), key = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-out', cert, '-keyout', key], { stdio: 'ignore' });
  const tls = { cert: fs.readFileSync(cert), key: fs.readFileSync(key) };
  const reservation = createServer(), port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const issuer = 'https://127.0.0.1:' + port;
  const http = httpClient(issuer, tls.cert);
  const store = openHubStore(dir, { initialize: true }), keys = hubKeyPair();
  const hub = createSelfHostedHub({ issuer, dataDir: dir, store, tls });
  t.after(async () => { await hub.close(); await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await enrollFixture(store, 'node', source, { alias: 'channel-producer', inbound: 'control' },
    { key: keys.publicKey, label: 'channel fixture relay' });
  await listen(hub.server, port);
  const a = await authorize(http, store, 'source one');
  const b = await authorize(http, store, 'source two');
  const recipient = await authorize(http, store, 'channel reader');
  const command = async (actor, action, params) => {
    const response = await http('/api/command', { authorization: actor.authorization,
      body: { v: 1, action, params } });
    assert.equal(response.status, 200);
    return response.json;
  };
  const session_key = randomBytes(32).toString('hex');
  const registered = await command(recipient, 'register_agent',
    { computer_id: source, app: 'weixin', name: 'channel fixture', session_key, client_request_id: 'register' });
  const setRoute = intent => hub.admin({ command: 'set-channel-route', args: [JSON.stringify({
    computer_id: source, recipient: registered.agent_id, share_result: true, ...intent,
  })] });
  await setRoute({ id: 'one', source_principal: a.grant, kinds: ['task','external'], project_path: dir });
  await setRoute({ id: 'two', source_principal: b.grant, kinds: ['fusion'], task_id: 'work' });
  const ws = new WebSocket(issuer.replace('https:', 'wss:') + '/adapter', { ca: tls.cert });
  t.after(() => ws.terminate());
  const received = () => once(ws, 'message', { signal: AbortSignal.timeout(3000) }).then(([data]) => JSON.parse(data));
  const { nonce } = await received();
  const identity = { computer_id: source, label: 'channel fixture relay', public_key: keys.publicKey,
    manifest: { platform: 'linux', root: dir, relay_version: 'fixture' } };
  const registeredFrame = received();
  ws.send(JSON.stringify({ type: 'identify', protocol_version: HUB_VERSION, payload: identity,
    proof: signHubFrame('identify', nonce, identity, keys.privateKey) }));
  assert.equal((await registeredFrame).type, 'registered');
  const input = {
    from: 0, cursor: 2, events: [
      { event_id: 'evt_' + 'a'.repeat(64), task_id: 'ordinary', name: 'task.completed', state: 'completed',
        project_path: dir, app: 'claude', at: Date.now(), hub_event_owner: a.grant, channel_result: 'native output' },
      { event_id: 'evt_' + 'b'.repeat(64), task_id: 'work', run_id: 'run', attempt_id: 'attempt',
        name: 'fusion.main_terminal', state: 'completed', project_path: dir, app: 'claude', at: Date.now(),
        hub_event_owner: b.grant, channel_result: 'Fusion output' },
    ],
  };
  const ack = new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(4000);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    const listener = raw => {
      const frame = JSON.parse(raw);
      if (frame.type !== 'event_ack') return;
      ws.off('message', listener);
      resolve(frame.payload);
    };
    ws.on('message', listener);
  });
  ws.send(JSON.stringify({ type: 'event_batch', payload: input, proof: signHubFrame('event_batch', nonce, input, keys.privateKey) }));
  assert.equal((await ack).cursor, 2);
  const body = { route_id: 'one', text: 'external output', client_request_id: 'publish',
    artifacts: [{ path: 'report.png', sha256: 'f'.repeat(64) }] };
  assert.equal((await command(b, 'publish_channel_notice', body)).error, 'channel_route_not_found');
  assert.equal((await command(a, 'publish_channel_notice', body)).state, 'stored');
  const credentials = { agent_id: registered.agent_id, session_key };
  assert.equal((await command(a, 'pull_channel_notices', credentials)).error, 'agent_session_not_found');
  const notices = await command(recipient, 'pull_channel_notices', credentials);
  assert.deepEqual(notices.notices.map(row => row.kind), ['task','fusion','external']);
  assert.match(notices.notices[0].text, /native output/);
  assert.match(notices.notices[1].text, /Fusion output/);
  assert.deepEqual(notices.notices[2].artifacts, body.artifacts);
});
