import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { request } from 'node:https';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { addDevice, DATA_DIR } from '../../lib/auth.mjs';
import { createPairedHubAdapter, localHubBindingPath } from '../../server/hub/adapter.mjs';
import { createSelfHostedHub } from '../../server/hub/hub-server.mjs';
import { hubKeyPair } from '../../server/hub/protocol.mjs';
import { openHubStore } from '../../server/hub/storage.mjs';
import { openRustExecutionCore } from '../../server/core/lifecycle.mjs';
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
    if (predicate()) return;
    await delay(15);
  }
  assert.fail('isolated relay did not reconnect');
}

function httpClient(origin, ca) {
  return (route, { body, ...headers } = {}) => new Promise((resolve, reject) => {
    const req = request(new URL(route, origin), { method: body === undefined ? 'GET' : 'POST', ca,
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

async function authorize(http, store) {
  const redirect_uri = 'http://127.0.0.1:65530/oauth-callback';
  const { status, json: { client_id } } = await http('/oauth/register', {
    body: { client_name: 'isolated Hub receipt client', redirect_uris: [redirect_uri] },
  });
  assert.equal(status, 201);
  const code_verifier = randomBytes(32).toString('base64url');
  const code_challenge = createHash('sha256').update(code_verifier).digest('base64url');
  const reply = await http('/oauth/authorize?' + new URLSearchParams({ client_id, redirect_uri,
    response_type: 'code', scope: 'ra:read ra:control', state: randomUUID(), code_challenge, code_challenge_method: 'S256' }));
  assert.equal(reply.status, 200);
  const cookie = reply.headers['set-cookie'][0].split(';')[0];
  const tx = cookie.split('=')[1];
  assert.equal((await http('/oauth/pair', { cookie, body: { tx, code: store.createInvite('oauth') } })).status, 202);
  const [{ id: grant }] = store.pending();
  store.decide(grant, true);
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
  const hubAuthority = createRustHubAuthority();
  const core = await openRustExecutionCore(DATA_DIR, { binary: process.env.RA_RUST_CORE_BIN, transport: 'stdio',
    authorizeDispatch: authority => hubAuthority.permits(authority) });
  const taskPort = createRustMcpTaskPort(core, () => target, hubAuthority);
  t.after(() => core.close());

  const credentials = new Map([source, target].map(id => [id, hubKeyPair()]));
  for (const [id, { publicKey }] of credentials) {
    const entry = store.request('device', id, { code: store.createInvite('device'), key: publicKey, label: id });
    store.decide(entry.id, true);
  }
  store.grantPeer(source, target, 'ra:read ra:control');
  function adaptersForStore() {
    return [source, target].map(id => {
      const dir = fs.mkdtempSync(path.join(root, 'relay-'));
      const binding = localHubBindingPath(dir);
      fs.mkdirSync(path.dirname(binding), { mode: 0o700 });
      fs.writeFileSync(binding, JSON.stringify({ ...credentials.get(id), url: issuer.replace('https:', 'wss:') + '/adapter',
        hubKey: store.key().public, deviceId: device.id, control: true }), { mode: 0o600 });
      return createPairedHubAdapter({ dir, taskPort, id: () => id, name: () => id, tls: { ca: tls.cert },
        findDevice: owner => owner === device.id ? device : undefined });
    });
  }
  async function start() {
    hub = createSelfHostedHub({ issuer, dataDir: dir, store, tls, requestTimeout: 400 });
    await listen(hub.server, port);
    adapters = adaptersForStore();
    await waitFor(() => adapters[0].describe(device).devices.some(row => row.computer_id === target && row.peer_access === 'control'));
  }
  async function stop() {
    adapters.forEach(adapter => adapter.close());
    if (hub) await hub.close();
    hub = undefined;
    store.close();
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
  const call = (tool, action, params) => rpc('tools/call', { name: tool, arguments: { action, computer_id: target, params } });
  const viaPeer = (tool, action, params) => adapters[0].invokePeer(device, { tool, action, computer_id: target, params });
  const status = (invoke, params) => invoke('ra_read', 'operation_status', params).then(packet => toolPayload(packet));
  const send = WebSocket.prototype.send;
  const writes = [];
  const reported = new Map();
  let omitNext, hidePreflightProof;
  t.mock.method(WebSocket.prototype, 'send', function (data, ...args) {
    const frame = JSON.parse(data);
    if (frame.type === 'invoke' && frame.payload.type === 'call' && frame.payload.arguments?.action === 'create_file') writes.push(frame.payload.arguments.params);
    if (omitNext && frame.type === 'result' && toolPayload(frame.result)?.result?.path === omitNext) {
      omitNext = undefined;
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

  await t.test('Hub capability indexes exclude target events', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'isolated-hub', version: '1' } });
    assert.equal(Object.hasOwn(init.capabilities, 'events'), false);
    const listed = await rpc('tools/list', {});
    assert(!listed.tools.some(tool => tool.inputSchema.properties.action.enum.includes('pull_events')));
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

  await t.test('default result preserves task and receipt identity across Hub HTTPS and paired Peer', async () => {
    const originalBin = process.env.RA_AGY_BIN;
    process.env.RA_AGY_BIN = path.join(root, 'missing-agy-wrapper');
    t.after(() => {
      if (originalBin === undefined) delete process.env.RA_AGY_BIN;
      else process.env.RA_AGY_BIN = originalBin;
    });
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

  await t.test('lost response retains its reservation and the request alias backfills UUID after restart', async () => {
    const params = { path: 'late-receipt.txt', content: 'native response was not delivered', client_request_id: 'missing-response' };
    omitNext = params.path;
    const unclear = toolPayload(await call('ra_control', 'create_file', params));
    assert.equal(unclear.state, 'UNKNOWN');
    assert.equal(fs.readFileSync(path.join(root, params.path), 'utf8'), params.content);
    assert.equal(store.findOperation(target, grant, 'create_file', undefined, params.client_request_id).op, null);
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
