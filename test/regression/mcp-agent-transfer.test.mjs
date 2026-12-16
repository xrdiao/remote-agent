import { enrollFixture, fixtureEntryKey } from './fixtures/hub-enrollment.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync, fork } from 'node:child_process';
import { createHash, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { createHubAuthorityPolicy } from '../../server/hub/authority.mjs';
import fs from 'node:fs';
import { request } from 'node:https';
import { createServer, request as httpRequest } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import WebSocket from 'ws';
import { mobileDigest, mobileProofMessage } from '../../server/hub/mobile-admin.mjs';

const fixture = fileURLToPath(new URL('./fixtures/agent-transfer-relay.mjs', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const MiB = 1024 * 1024;
const observationMeasure = process.env.RA_AGENT_NATIVE_MEASURE;
const observationHoldMs = observationMeasure === 'long' ? 615000 : 12000;

async function listen(server, port = 0) {
  const listening = once(server, 'listening');
  server.listen(port, '127.0.0.1');
  await listening;
  return server.address().port;
}

async function until(read, label) {
  const end = Date.now() + 6000;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await delay(20);
  }
  assert.fail('Timed out: ' + label);
}

function httpClient(issuer, ca) {
  const send = new URL(issuer).protocol === 'https:' ? request : httpRequest;
  return (route, { body, ...headers } = {}) => new Promise((resolve, reject) => {
    const req = send(issuer + route, { method: body === undefined ? 'GET' : 'POST', ca,
      headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        const json = response.headers['content-type']?.includes('application/json')
          ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
        resolve({ status: response.statusCode, headers: response.headers, json });
      } catch (error) { reject(error); }
    });
    req.setTimeout(4000, () => req.destroy(new Error('isolated HTTPS timeout')));
    req.on('error', reject);
    req.end(body === undefined || typeof body === 'string' ? body : JSON.stringify(body));
  });
}

function directMcp(origin, token, action, params, tool = 'ra_read') {
  return new Promise((resolve, reject) => {
    const req = httpRequest(origin + '/mcp', { method: 'POST', headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    } }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        assert.equal(response.statusCode, 200);
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(JSON.parse(envelope.result.content[0].text));
      } catch (error) { reject(error); }
    });
    req.setTimeout(4000, () => req.destroy(Error('isolated MCP timeout')));
    req.once('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: { action, params } } }));
  });
}

function hubMcp(origin, authorization, tool, args, ca) {
  return new Promise((resolve, reject) => {
    const send = new URL(origin).protocol === 'https:' ? request : httpRequest;
    const req = send(origin + '/mcp', { method: 'POST', headers: {
      authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    }, ...(ca && { ca }) }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        assert.equal(response.statusCode, 200);
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(JSON.parse(envelope.result.content[0].text));
      } catch (error) { reject(error); }
    });
    req.setTimeout(10000, () => req.destroy(Error('Hub MCP timeout')));
    req.once('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }));
  });
}

async function dropHubResponse(credentials, tool, args) {
  let observed;
  const proxy = createServer((inbound, downstream) => {
    const { host } = new URL(credentials.origin);
    const upstream = request(credentials.origin + '/mcp', {
      method: 'POST', headers: { ...inbound.headers, host }, ca: credentials.ca,
    }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        observed = JSON.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')).result.content[0].text);
      } finally { downstream.destroy(); }
    });
    upstream.on('error', () => downstream.destroy());
    inbound.pipe(upstream);
  });
  const address = 'http://127.0.0.1:' + await listen(proxy);
  try {
    await assert.rejects(hubMcp(address, credentials.authorization, tool, args), { code: 'ECONNRESET' });
    assert(observed?.operation_id, JSON.stringify(observed));
    return observed;
  } finally { await new Promise(resolve => proxy.close(resolve)); }
}

async function dropDirectResponse(credentials, params, action = 'run_command', expectedState = 'SUCCEEDED') {
  // The proxy reads a completed upstream response and resets its client connection before returning any bytes.
  let observed;
  const proxy = createServer((inbound, downstream) => {
    const { host } = new URL(credentials.origin);
    const upstream = httpRequest(credentials.origin + '/mcp',
      { method: 'POST', headers: { ...inbound.headers, host } }, async response => {
        try {
          const chunks = [];
          for await (const chunk of response) chunks.push(chunk);
          observed = JSON.parse(JSON.parse(Buffer.concat(chunks).toString()).result.content[0].text);
        } finally { downstream.destroy(); }
      });
    upstream.on('error', () => downstream.destroy());
    inbound.pipe(upstream);
  });
  const address = 'http://127.0.0.1:' + await listen(proxy);
  try {
    await assert.rejects(directMcp(address, credentials.token, action, params, 'ra_control'), { code: 'ECONNRESET' });
    assert.equal(observed?.state, expectedState, JSON.stringify(observed));
    return observed.operation_id;
  } finally {
    await new Promise(resolve => proxy.close(resolve));
  }
}

async function authorize(http, store, scope) {
  const redirect_uri = 'http://127.0.0.1:65530/oauth-callback';
  const registration = await http('/oauth/register', {
    body: { client_name: 'isolated transfer client', redirect_uris: [redirect_uri] },
  });
  assert.equal(registration.status, 201);
  const { client_id } = registration.json;
  const code_verifier = randomBytes(32).toString('base64url');
  const code_challenge = createHash('sha256').update(code_verifier).digest('base64url');
  const reply = await http('/oauth/authorize?' + new URLSearchParams({ client_id, redirect_uri,
    response_type: 'code', scope, state: randomUUID(), code_challenge, code_challenge_method: 'S256' }));
  assert.equal(reply.status, 200);
  const cookie = reply.headers['set-cookie'][0].split(';')[0], tx = cookie.split('=')[1];
  await store.enrollment.open(store.cli,'agent',{scope:scope.split(/\s+/).includes('ra:control')?'control':'read',targets:['*']},client_id);
  const consent=await http('/oauth/consent',{cookie,body:{tx}});
  assert.equal(consent.status,202);
  await store.decide(consent.json.request_id,true);
  const approved = await http('/oauth/status?tx=' + tx, { cookie });
  assert.equal(approved.json.state, 'approved');
  const code = new URL(approved.json.redirect).searchParams.get('code');
  const token = await http('/oauth/token', { 'content-type': 'application/x-www-form-urlencoded',
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id, code, redirect_uri, code_verifier }).toString() });
  assert.equal(token.status, 200);
  const grant = store.grants().find(row => row.client === client_id)?.id;
  assert(grant, 'OAuth pairing creates one Hub principal');
  return { authorization: 'Bearer ' + token.json.access_token, grant, client: client_id };
}

async function startNativeSubmitFixture(t) {
  const sessions = new Map(), streams = new Set(), permissions = new Map(), questions = new Map();
  const writes = [], requests = [], approvals = [], replies = [];
  let clock = Date.now();
  const emit = (row, type, properties) => {
    const data = 'data: ' + JSON.stringify({ directory: row.info.directory, payload: { type, properties } }) + '\n\n';
    for (const stream of streams) stream.write(data);
  };
  const setStatus = (row, type) => {
    row.status = { type };
    emit(row, 'session.status', { sessionID: row.info.id, status: row.status });
  };
  const append = (row, info, parts) => {
    const message = { info, parts: parts.map(part => ({ ...part, id: 'prt_' + randomUUID(),
      sessionID: row.info.id, messageID: info.id })) };
    row.messages.push(message);
    emit(row, 'message.updated', { info });
    for (const part of message.parts) emit(row, 'message.part.updated', { part });
  };
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
    const directory = searchParams.get('directory');
    const method = req.method;
    requests.push(method + ' ' + pathname);
    const answer = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
    if (pathname === '/global/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      streams.add(res);
      res.on('close', () => streams.delete(res));
      return res.write('data: {"payload":{"type":"server.connected","properties":{}}}\n\n');
    }
    if (pathname === '/global/health') return answer({ healthy: true });
    if (pathname === '/config/providers')
      return answer({ providers: [{ id: 'mock', name: 'Mock', models: { model: { id: 'model', name: 'Fixture' } } }] });
    if (pathname === '/config') return answer({ model: 'mock/model' });
    if (pathname === '/project/current') return answer({ worktree: directory });
    if (pathname === '/experimental/session') return answer([...sessions.values()].map(row => row.info));
    if (pathname === '/permission') return answer([...permissions.values()].map(item => item.request));
    const permission = /^\/permission\/([^/]+)\/reply$/.exec(pathname);
    if (permission && method === 'POST') {
      const item = permissions.get(permission[1]);
      if (!item) { res.writeHead(404); return res.end(); }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { reply } = JSON.parse(Buffer.concat(chunks).toString());
      approvals.push({ id: item.request.id, reply });
      if (reply === 'once') fs.writeFileSync(path.join(item.row.info.directory, item.request.patterns[0]), 'approved native edit\n');
      item.part.state.status = 'completed';
      permissions.delete(item.request.id);
      emit(item.row, 'permission.replied', { requestID: item.request.id, sessionID: item.row.info.id, reply });
      return answer(true);
    }
    if (pathname === '/command') return answer([]);
    if (pathname === '/question') return answer([...questions.values()].map(item => item.request));
    const question = /^\/question\/([^/]+)\/reply$/.exec(pathname);
    if (question && method === 'POST') {
      const item = questions.get(question[1]);
      if (!item) { res.writeHead(404); return res.end(); }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { answers } = JSON.parse(Buffer.concat(chunks).toString());
      replies.push({ id: item.request.id, answers });
      item.part.state.status = 'completed';
      questions.delete(item.request.id);
      emit(item.row, 'question.replied', { requestID: item.request.id, sessionID: item.row.info.id, answers });
      return answer(true);
    }
    if (pathname === '/session/status') return answer(Object.fromEntries([...sessions.values()]
      .filter(row => row.info.directory === directory).map(row => [row.info.id, row.status])));
    if (pathname === '/session' && method === 'POST') {
      const id = 'ses_' + randomUUID(), info = { id, directory, title: 'isolated', time: { updated: Date.now() } };
      sessions.set(id, { info, messages: [], status: { type: 'idle' } });
      return answer(info);
    }
    const [, id, resource, messageId] = pathname.split('/').slice(1);
    const row = sessions.get(id);
    if (row?.info.directory === directory) {
      if (!resource && method === 'GET') return answer(row.info);
      if (!resource && method === 'PATCH') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { permission, title } = JSON.parse(Buffer.concat(chunks).toString());
        if (permission !== undefined) row.info.permission = permission;
        if (title !== undefined) row.info.title = title;
        return answer(row.info);
      }
      if (resource === 'message') return answer(messageId ? row.messages.find(message => message.info.id === messageId) : row.messages);
      if (resource === 'abort' && method === 'POST') {
        const parentID = row.messages.findLast(message => message.info.role === 'user').info.id;
        append(row, { id: 'msg_' + randomUUID(), sessionID: row.info.id, role: 'assistant', parentID,
          error: { name: 'MessageAbortedError', data: { message: 'Aborted' } },
          time: { created: ++clock, completed: ++clock } }, []);
        setStatus(row, 'idle');
        return answer(true);
      }
      if (resource === 'prompt_async' && method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString()), parentID = body.messageID;
        writes.push(parentID);
        setStatus(row, 'busy');
        append(row, { id: parentID, sessionID: id, role: 'user', time: { created: ++clock } }, body.parts);
        res.writeHead(204);
        return res.end();
      }
    }
    res.writeHead(404);
    return res.end();
  });
  const url = 'http://127.0.0.1:' + await listen(server);
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const complete = async parentID => {
    const row = [...sessions.values()].find(session => session.messages.some(message => message.info.id === parentID));
    assert(row);
    const prompt = row.messages.find(message => message.info.id === parentID).parts.map(part => part.text).join('');
    // OpenCode has no dynamic result tool. Use the same terminal contract as the real worker.
    const template = /Finish with one literal final line RA_WORKER_RESULT (\{[^\n]+\})\./.exec(prompt);
    const summary = 'portable fixture passed';
    const text = template ? summary + '\nRA_WORKER_RESULT ' +
      JSON.stringify({ ...JSON.parse(template[1]), status: 'succeeded', summary }) : summary;
    append(row, { id: 'msg_' + randomUUID(), sessionID: row.info.id, role: 'assistant', parentID, finish: 'stop',
      time: { created: ++clock, completed: ++clock } }, [{ type: 'text', text }]);
    setStatus(row, 'idle');
  };
  const pendingTool = (parentID, name, input) => {
    const row = [...sessions.values()].find(session => session.messages.some(message => message.info.id === parentID));
    assert(row);
    const messageID = 'msg_' + randomUUID(), callID = 'call_' + randomUUID();
    append(row, { id: messageID, sessionID: row.info.id, role: 'assistant', parentID, time: { created: ++clock } },
      [{ type: 'tool', tool: name, callID, state: { status: 'running', input } }]);
    return { row, part: row.messages.at(-1).parts[0], tool: { messageID, callID } };
  };
  const requestEdit = (parentID, file) => {
    const { row, part, tool } = pendingTool(parentID, 'edit', { filePath: file });
    const request = { id: 'per_' + randomUUID(), sessionID: row.info.id, permission: 'edit', patterns: [file],
      tool, metadata: {}, always: [] };
    permissions.set(request.id, { request, row, part });
    emit(row, 'permission.asked', request);
    return request.id;
  };
  const requestQuestion = (parentID, text) => {
    const fields = [{ question: text, header: 'Fixture', options: [{ label: 'confirmed' }], custom: false }];
    const { row, part, tool } = pendingTool(parentID, 'question', { questions: fields });
    const request = { id: 'que_' + randomUUID(), sessionID: row.info.id, tool, questions: fields };
    questions.set(request.id, { request, row, part });
    emit(row, 'question.asked', request);
    return request.id;
  };
  return { url, writes, requests, complete, requestEdit, requestQuestion, approvals, replies, sessions };
}

function childRelay(directory, nativeUrl = 'http://127.0.0.1:1') {
  const workspace = path.join(directory, 'workspace');
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const child = fork(process.env.RA_TRANSFER_LEGACY_SOURCE_FIXTURE && directory.endsWith('relay-source')
    ? process.env.RA_TRANSFER_LEGACY_SOURCE_FIXTURE : fixture, [], {
    execArgv: process.env.RA_AGENT_NATIVE_OBSERVER_IMPORT ? ['--import', process.env.RA_AGENT_NATIVE_OBSERVER_IMPORT] : [],
    env: { PATH: process.env.PATH, HOME: directory, USERPROFILE: directory, TMPDIR: directory, RA_TRANSFER_FIXTURE_HOME: directory,
      RA_RUST_CORE_BIN: process.env.RA_RUST_CORE_BIN, RA_MCP_TEST_ROOT: workspace, RA_MCP_TASKS_DIR: path.join(directory, 'tasks'), OPENCODE_URL: nativeUrl,
      ...(process.env.RA_TEST_LINUX_LITE === '1' && { RA_TEST_LINUX_LITE: '1' }) },
  });
  // A parent-initiated IPC disconnect can prevent Node from emitting close.
  // The fixture awaits its Rust core before exit; wait for exit explicitly.
  const exited = once(child, 'exit');
  let seq = 0;
  const events = [], pending = new Map();
  child.on('message', message => {
    if (message.event) events.push(message);
    else pending.get(message.seq)?.(message);
  });
  let stopping;
  const stop = () => stopping ??= (async () => {
    // The fixture's disconnect handler closes the adapter and awaits Rust Core
    // shutdown. Killing the Relay first can leave descendants writing its HOME.
    if (child.connected && child.exitCode === null && child.signalCode === null) child.disconnect();
    const [code, signal] = await exited;
    assert.equal(signal, null, 'Relay fixture must exit normally');
    assert.equal(code, 0, 'Relay fixture cleanup failed');
  })();
  return {
    workspace, stop,
    call(method, args) {
      return new Promise((resolve, reject) => {
        const request = ++seq;
        const timer = setTimeout(() => {
          pending.delete(request);
          reject(new Error('Timed out: ' + method));
        }, 7000);
        pending.set(request, ({ value, error }) => {
          clearTimeout(timer);
          pending.delete(request);
          if (error) reject(new Error(error)); else resolve(value);
        });
        child.send({ seq: request, method, args });
      });
    },
    event(name) {
      return until(() => {
        const index = events.findIndex(item => item.event === name);
        return index < 0 ? undefined : events.splice(index, 1)[0];
      }, name);
    },
  };
}

test('MCP transfer over a paired HTTPS Hub and independent Linux Relays', {
  skip: process.platform !== 'linux', timeout: 105000 + (observationMeasure === 'long' ? observationHoldMs : 0),
}, async t => {
  const root = fs.mkdtempSync(path.join(process.env.RA_TRANSFER_QA_TMP || tmpdir(), 'agent-transfer-'));
  let source, target, hub, store;
  const relays = [];
  const spawnRelay = (...args) => {
    const relay = childRelay(...args);
    relays.push(relay);
    return relay;
  };
  t.after(async () => {
    // Include previously restarted Relay instances, not only the current pair.
    const results = await Promise.allSettled(relays.map(relay => relay.stop()));
    if (hub?.server.listening) await hub.close();
    await store?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Relay fixture cleanup failed');
  });
  if (!globalThis[Symbol.for('ra.final-integrated.fixture')]) {
    const hubHome = path.join(root, 'hub-home');
    fs.mkdirSync(hubHome, { mode: 0o700 });
    process.env.HOME = process.env.USERPROFILE = process.env.RA_MCP_TEST_ROOT = hubHome;
  }
  const { createSelfHostedHub } = await import('../../server/hub/hub-server.mjs');
  const { openHubStore } = await import('../../server/hub/storage.mjs');
  const sourceHome = path.join(root, 'relay-source'), targetHome = path.join(root, 'relay-target');
  const native = process.env.RA_TEST_LINUX_LITE === '1' ? undefined : await startNativeSubmitFixture(t);
  const directory = path.join(root, 'hub');
  fs.mkdirSync(directory, { mode: 0o700 });
  const cert = path.join(directory, 'cert.pem'), key = path.join(directory, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-out', cert, '-keyout', key], { stdio: 'ignore' });
  const reserved = net.createServer();
  const port = await listen(reserved);
  await new Promise(resolve => reserved.close(resolve));
  const issuer = 'https://127.0.0.1:' + port;
  const certificate = fs.readFileSync(cert, 'utf8');
  store = openHubStore(directory, { initialize: true });
  hub = createSelfHostedHub({ issuer, dataDir: directory, store, tls: { cert: certificate, key: fs.readFileSync(key) },
    heartbeatInterval: 100, requestTimeout: 3000 });
  await listen(hub.server, port);

  source = spawnRelay(sourceHome);
  target = spawnRelay(targetHome, native?.url);
  const [src, dst] = await Promise.all([source.event('identity'), target.event('identity')]);
  assert.notEqual(src.id, dst.id);
  for (const { id, publicKey } of [src, dst]) {
    const request = await enrollFixture(store,'node',id,{alias:'node-'+id,inbound:'control'},{key:publicKey,label:id});
    assert.equal(request.state, 'approved');
  }
  const connect = async relay => {
    await relay.call('connect', { issuer, certificate, hubKey: store.key().public });
    await until(async () => (await relay.call('directory')).state === 'online', 'Relay online');
  };
  await Promise.all([connect(source), connect(target)]);
  // The receiving node may read from the selected source only through its current Hub node policy.
  const setNode = (id, fields) => hub.admin({ command: 'set-node', args: [id, JSON.stringify(fields)] });
  await setNode(dst.id, { can_control_peers: true, peer_targets: [src.id] });
  const hubHttp = httpClient(issuer, certificate);
  const hubOperator = await authorize(hubHttp, store, 'ra:read ra:control');
  await t.test('RD cluster inspection uses signed hardware snapshots and advertises Lite before dispatch', async t => {
    const read = (action, params = {}, target) => hubMcp(issuer,hubOperator.authorization,'rd_read',
      {action, params, target},certificate);
    const inventory = await until(async () => {
      const result = await read('list_nodes',{view:'resources'});
      return result.nodes?.length === 2 && result.nodes.every(row => row.resources?.cores) && result;
    },'hardware snapshots from both Relays');
    for (const row of inventory.nodes) {
      assert.equal(row.supports_list_tasks,Boolean(native));
      assert.equal(row.relay_profile,native ? 'standard' : 'lite');
      assert.ok(row.resources.memory_available_bytes > 0 && row.resources.disk_total_bytes > 0);
      assert.equal(row.supported_actions,undefined);
    }
    const device = await read('list_devices',{},src.id);
    assert.equal(device.supports_list_tasks,Boolean(native));
    const hardware = await read('get_host_resources',{view:'resources'},src.id);
    assert.ok(hardware.hardware.cpu.logical_cores > 0);
    assert.equal(hardware.agents,undefined);
    if (!native) {
      const failure = await read('list_tasks',{},dst.id);
      assert.equal(failure.relay_profile,'lite');
      assert.equal(failure.error,'unsupported_tool_action');
      const next = failure.next_call.arguments;
      assert.equal((await read(next.action,next.params,next.target)).nodes[0].computer_id,dst.id);
      assert.equal((await read('list_tasks')).partial,false);
    }
    t.diagnostic(JSON.stringify(inventory));
  });
  const sourceFile = name => path.join(source.workspace, name);
  const targetFile = name => path.join(target.workspace, name);
  const intent = (file, output = file, extra = {}) => ({
    source_computer_id: src.id, source_path: './' + file, destination_path: output, ...extra,
  });
  const start = (id, args) => target.call('transfer', { id, args });
  const state = (id, expected) => until(async () => {
    const status = await target.call('status', id);
    return status?.state === expected && status;
  }, expected + ' receipt');
  const readBack = (name, expected) => {
    const got = fs.readFileSync(targetFile(name));
    assert.equal(got.length, expected.length);
    assert.equal(sha(got), sha(expected));
  };
  const temporary = () => fs.readdirSync(target.workspace).filter(name => name.endsWith('.upload'));
  const small = randomBytes(128 * 1024 + 17);
  fs.writeFileSync(sourceFile('binary.dat'), small);
  fs.writeFileSync(sourceFile('empty'), Buffer.alloc(0));

  if (process.env.RA_TRANSFER_PIPELINE_MEASURE === '1') {
    const send = WebSocket.prototype.send;
    let wireBytes = 0, blocks = 0, binaryBlocks = 0;
    WebSocket.prototype.send = function (raw, ...args) {
      if (Buffer.isBuffer(raw)) { wireBytes += raw.length; binaryBlocks++; }
      if (typeof raw !== 'string') return send.call(this, raw, ...args);
      const frame = JSON.parse(raw);
      if (frame.type === 'transfer_read' && Number.isInteger(frame.payload?.read?.offset)) {
        blocks++;
        setTimeout(() => send.call(this, raw, ...args), 20);
        return;
      }
      if (frame.type === 'transfer_result' && frame.data?.bytes) wireBytes += Buffer.byteLength(raw);
      return send.call(this, raw, ...args);
    };
    try {
      for (const size of [128 * 1024, 16 * MiB]) {
        const data = randomBytes(size);
        fs.writeFileSync(sourceFile('pipeline-benchmark.dat'), data);
        for (let repeat = 0; repeat < 3; repeat++) {
          wireBytes = blocks = binaryBlocks = 0;
          const id = randomUUID(), output = `pipeline-${size}-${repeat}.dat`;
          const cpu = process.cpuUsage(), begin = performance.now();
          await start(id, intent('pipeline-benchmark.dat', output));
          const done = await state(id, 'COMPLETED');
          const elapsed = performance.now() - begin, usage = process.cpuUsage(cpu);
          assert.equal(done.sha256, sha(data));
          readBack(output, data);
          t.diagnostic('pipeline_sample ' + JSON.stringify({ size, repeat, elapsed_ms: Math.round(elapsed),
            hub_cpu_ms: Math.round((usage.user + usage.system) / 1000), hub_outbound_bytes: wireBytes, blocks, binary_blocks: binaryBlocks }));
        }
      }
    } finally { WebSocket.prototype.send = send; }
    return;
  }

  if (observationMeasure) {
    await t.test('Agent-Native real signed observation benchmark', async t => {
      assert(native);
      const frames = [], samples = [], send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (raw, ...args) {
        if (typeof raw === 'string') {
          const frame = JSON.parse(raw);
          const request = frame.type === 'invoke' && frame.payload.arguments;
          if (request?.action === 'get_task') frames.push({ at: performance.now(), task: request.params.task_id,
            wait_ms: request.params.wait_ms ?? 0, detail: request.params.detail === true });
        }
        return send.call(this, raw, ...args);
      };
      await setNode(src.id, { can_control_peers: true, peer_targets: [dst.id] });
      const session = await source.call('receiptListen');
      const start = access => source.call('startFusionWorker', { target: dst.id, workspace: target.workspace,
        client: session.client, paths: ['bench.txt'], access });
      const find = (id, predicate) => until(async () => {
        const row = await source.call('fusionWorker', id);
        return predicate(row) && row;
      }, id);
      try {
        const { attemptId } = await start('write');
        const first = await find(attemptId, row => row.native);
        const idle = performance.now();
        await delay(observationHoldMs);
        const idleFinished = performance.now();
        const held = await source.call('fusionWorker', attemptId);
        t.diagnostic(JSON.stringify({ held_ms: Math.round(idleFinished - idle), task: held.remoteTaskId,
          status: held.status, observation: held.remoteObservation }));
        assert.equal(held.status, 'running');
        assert.equal(held.remoteTaskId, first.remoteTaskId);
        assert.equal(held.endedAt, null);
        if (observationMeasure !== 'before') assert.equal(held.remoteObservation?.available, true, JSON.stringify(held.remoteObservation));
        for (let index = 0; index < 7; index++) {
          const at = performance.now();
          const requestId = native.requestEdit(first.native.messageId, 'bench.txt');
          await find(attemptId, row => row.waiting?.id === requestId);
          samples.push(Math.round(performance.now() - at));
          await source.call('approveFusionWorker', { attemptId, requestId });
        }
        await native.complete(first.native.messageId);
        const completed = await find(attemptId, row => row.status === 'awaiting_review');
        assert.equal(completed.remoteTaskId, first.remoteTaskId);
        assert.equal(native.writes.filter(id => id === first.native.messageId).length, 1);
        const parallel = await Promise.all([start('read'), start('read'), start('read')]);
        const running = await Promise.all(parallel.map(({ attemptId }) => find(attemptId, row => row.native)));
        const parallelStart = performance.now();
        await delay(6000);
        const parallelEnd = performance.now();
        for (const row of running) await native.complete(row.native.messageId);
        await Promise.all(parallel.map(({ attemptId }) => find(attemptId, row => row.status === 'awaiting_review')));
        const window = (begin, end) => frames.filter(frame => begin <= frame.at && frame.at < end);
        const solo = window(idle, idleFinished), concurrent = window(parallelStart, parallelEnd);
        const sorted = [...samples].sort((a, b) => a - b);
        t.diagnostic(JSON.stringify({ mode: observationMeasure,
          idle_get_task: solo.length, idle_detail: solo.filter(row => row.detail).length,
          concurrent_get_task: concurrent.length, approval_ms: samples,
          approval_p50_ms: sorted[3], approval_p95_ms: sorted[6], frames }));
      } finally {
        WebSocket.prototype.send = send;
        await setNode(src.id, { can_control_peers: false, peer_targets: ['*'] });
      }
    });
    return;
  }

  const verifyDiscovery = async (readOnly, call) => {
    await store.setPrincipal(readOnly.grant, { scope: 'control' });
    const read = args => hubMcp(issuer, readOnly.authorization, 'ra_read', args, certificate);
    const discovered = await read({ action: 'list_nodes', target: 'node-' + dst.id, params: { detail: true } });
    assert.equal(discovered.nodes[0].computer_id, dst.id);
    assert.equal(discovered.nodes[0].effective_access, 'read');
    assert.deepEqual(discovered.nodes[0].supported_actions.ra_control, []);
    assert.deepEqual((await read({ action: 'list_nodes', params: { effective_access: 'control' } })).nodes, []);
    const denied = await call(readOnly)({
      tool: 'ra_control', action: 'run_command', target: dst.id, params: { cwd: '.', command: 'true', client_request_id: 'read-only' },
    });
    assert.equal(denied.error, 'insufficient_scope');
    const guide = await read({ action: 'describe', params: {} });
    assert(guide.quick_start.every(row => row.tool === 'ra_read'));
    const example = guide.quick_start.find(row => row.action === 'list_tasks');
    if (native) {
      assert(example.target);
      const tasks = await read({ action: example.action, target: dst.id, params: { ...example.params, app: 'opencode', project_path: target.workspace } });
      assert(Array.isArray(tasks.tasks), JSON.stringify(tasks));
      const capabilities = await read({ action: 'list_app_capabilities', target: dst.id, params: { app: 'opencode', detail: true } });
      assert.equal(capabilities.apps.opencode.execution_access, 'read');
      assert.equal(capabilities.apps.opencode.can_create_task, false);
      assert.equal(capabilities.apps.opencode.scoped_execution, undefined);
      assert.equal(capabilities.apps.opencode.actions?.create_task, undefined);
      assert.equal(capabilities.apps.opencode.effective_actions?.send, undefined);
      const resources = await read({ action: 'get_host_resources', target: dst.id, params: { detail: true } });
      assert(resources.agents.some(row => row.app === 'opencode'), JSON.stringify(resources));
      assert(resources.agents.every(row => row.can_create_task === false && row.scoped_execution !== true));
      const link = targetFile('escaped-project');
      fs.symlinkSync(source.workspace, link);
      const rejected = await read({ action: 'list_app_capabilities', target: dst.id, params: { app: 'opencode', project_path: link } });
      assert.equal(rejected.error, 'task_project_outside_paired_root');
    }
    const events = await hubMcp(issuer, hubOperator.authorization, 'ra_read', {
      action: 'describe', params: { action: 'update_event_subscription', detail: true },
    }, certificate);
    const subscription = await hubMcp(issuer, hubOperator.authorization, 'ra_control', {
      action: 'update_event_subscription', target: 'node-' + dst.id, params: events.examples[0].params,
    }, certificate);
    assert(subscription.id || subscription.subscription?.id, JSON.stringify(subscription));
  };

  await t.test('Hub node policy authorizes source reads and immediately blocks a revoked direction', async () => {
    const automatic = randomUUID();
    await start(automatic, intent('binary.dat', 'default-pair.dat'));
    await state(automatic, 'COMPLETED');
    readBack('default-pair.dat', small);
    await setNode(dst.id, { peer_targets: [] });
    await assert.rejects(start(randomUUID(), intent('binary.dat')), /transfer_authorization_lost/);
    assert.equal(fs.existsSync(targetFile('binary.dat')), false);
    await setNode(dst.id, { peer_targets: [src.id] });
    await target.call('release', { revoke: true });
    await assert.rejects(start(randomUUID(), intent('binary.dat')), /transfer_authorization_lost/);
    assert.equal(fs.existsSync(targetFile('binary.dat')), false);
    await target.call('allow');
    const id = randomUUID();
    assert.equal((await start(id, intent('binary.dat'))).state, 'RUNNING');
    const receipt = await state(id, 'COMPLETED');
    assert.deepEqual(receipt, { id, state: 'COMPLETED', offset: small.length, total: small.length, sha256: sha(small) });
    assert.deepEqual(await start(id), receipt);
    assert.deepEqual(await target.call('cancel', id), receipt);
    readBack('binary.dat', small);
    const empty = randomUUID();
    await start(empty, intent('empty'));
    assert.equal((await state(empty, 'COMPLETED')).sha256, sha(Buffer.alloc(0)));
    assert.equal(fs.statSync(targetFile('empty')).size, 0);
  });

  await t.test('no unprotected overwrite; expected digest and current contents decide replacement', async () => {
    const old = randomBytes(71);
    fs.writeFileSync(targetFile('existing.dat'), old, { mode: 0o640 });
    fs.chmodSync(targetFile('existing.dat'), 0o640);
    await assert.rejects(start(randomUUID(), intent('binary.dat', 'existing.dat')), /file_already_exists/);
    await assert.rejects(start(randomUUID(), intent('binary.dat', 'existing.dat', { expected_sha256: sha(small) })),
      /expected_sha256_mismatch/);
    readBack('existing.dat', old);

    const raced = randomUUID(), replacement = randomBytes(85);
    await target.call('gate', { phase: 'data', offset: 0 });
    await start(raced, intent('binary.dat', 'existing.dat', { expected_sha256: sha(old) }));
    await target.event('gated');
    fs.writeFileSync(targetFile('existing.dat'), replacement);
    await target.call('release');
    assert.equal((await state(raced, 'FAILED')).error, 'expected_sha256_mismatch');
    readBack('existing.dat', replacement);
    assert.deepEqual(temporary(), []);

    const id = randomUUID();
    await start(id, intent('binary.dat', 'existing.dat', { expected_sha256: sha(replacement) }));
    assert.equal((await state(id, 'COMPLETED')).sha256, sha(small));
    readBack('existing.dat', small);
    assert.equal(fs.statSync(targetFile('existing.dat')).mode & 0o777, 0o640);

    const late = randomUUID();
    await target.call('gate', { phase: 'data', offset: 0 });
    await start(late, intent('binary.dat', 'late.dat'));
    await target.event('gated');
    fs.writeFileSync(targetFile('late.dat'), old, { flag: 'wx' });
    await target.call('release');
    assert.equal((await state(late, 'FAILED')).error, 'file_already_exists');
    readBack('late.dat', old);
    assert.deepEqual(temporary(), []);
  });

  await t.test('each workspace rejects outside paths and directory links', async () => {
    const outside = path.join(root, 'outside.dat');
    fs.writeFileSync(outside, small);
    fs.symlinkSync(root, sourceFile('directory-link'), 'dir');
    fs.symlinkSync(root, targetFile('directory-link'), 'dir');
    await assert.rejects(start(randomUUID(), intent('binary.dat', outside)), /workspace_escape/);
    await assert.rejects(start(randomUUID(), intent('binary.dat', 'directory-link/outside.dat')), /symlink_or_invalid_path/);
    await assert.rejects(start(randomUUID(), intent('directory-link/outside.dat', 'safe.dat')), /symlink_or_invalid_path/);
    await assert.rejects(start(randomUUID(), { ...intent('binary.dat', 'safe.dat'), source_path: outside }), /workspace_escape/);
    assert.deepEqual(fs.readFileSync(outside), small);
  });

  const large = randomBytes(9 * MiB + 357);
  fs.writeFileSync(sourceFile('large.dat'), large);
  await t.test('resumes the original 8 MiB checkpoint after WSS loss and receiver process restart', async () => {
    const id = randomUUID();
    await target.call('gate', { phase: 'data', offset: 8 * MiB });
    await start(id, intent('large.dat', 'resumed.dat'));
    assert.equal((await target.event('gated')).offset, 8 * MiB);
    assert.equal((await target.call('status', id)).offset, 8 * MiB);
    assert.equal(fs.existsSync(targetFile('resumed.dat')), false);
    await target.call('release', { disconnect: true });
    const disconnected = await state(id, 'PAUSED');
    assert.equal(disconnected.offset, 8 * MiB);
    assert.equal(disconnected.diagnostic.stage, 'source_block');
    assert.equal(disconnected.diagnostic.source_offset, 8 * MiB);
    await target.stop();
    target = spawnRelay(targetHome, native?.url);
    assert.equal((await target.event('identity')).id, dst.id);
    await connect(target);
    assert.equal((await target.call('status', id)).offset, 8 * MiB);
    await target.call('gate', { phase: 'data', offset: 8 * MiB });
    assert.equal((await start(id)).state, 'RUNNING');
    assert.equal((await target.event('gated')).offset, 8 * MiB);
    await target.call('release');
    const final = await state(id, 'COMPLETED');
    assert.equal(final.sha256, sha(large));
    assert.equal(final.offset, large.length);
    readBack('resumed.dat', large);
    assert.deepEqual(temporary(), []);
  });

  await t.test('mid-transfer source changes, scope changes and cancellation leave final names untouched', async () => {
    const run = async (name, afterGate) => {
      const id = randomUUID();
      await target.call('gate', { phase: 'data', offset: 8 * MiB });
      await start(id, intent('large.dat', name));
      await target.event('gated');
      const outcome = await afterGate(id);
      assert.equal(fs.existsSync(targetFile(name)), false);
      assert.deepEqual(temporary(), []);
      return outcome;
    };
    const original = fs.readFileSync(sourceFile('large.dat'));
    const changed = await run('changed.dat', async id => {
      const fd = fs.openSync(sourceFile('large.dat'), 'r+');
      try { fs.writeSync(fd, Buffer.from([original[0] ^ 255]), 0, 1, 0); }
      finally { fs.closeSync(fd); }
      await target.call('release');
      return state(id, 'FAILED');
    });
    assert.equal(changed.error, 'transfer_source_changed');
    fs.writeFileSync(sourceFile('large.dat'), original);

    const revoked = await run('revoked.dat', async id => {
      await setNode(src.id, { inbound: 'off' });
      await target.call('release');
      return state(id, 'FAILED');
    });
    assert.equal(revoked.error, 'transfer_authorization_lost');
    await setNode(src.id, { inbound: 'read' });

    const cancelled = await run('cancelled.dat', id => target.call('cancel', id));
    assert.equal(cancelled.state, 'CANCELLED');
    assert.equal((await start(cancelled.id)).state, 'CANCELLED');
  });

  await t.test('changed local checksum is rejected before publication', async () => {
    const id = randomUUID();
    // A concurrent local application changes the staged file after the first durable block.
    await target.call('gate', { phase: 'data', offset: 8 * MiB });
    await start(id, intent('large.dat', 'checksum.dat'));
    await target.event('gated');
    const [owned] = temporary();
    const fd = fs.openSync(targetFile(owned), 'r+');
    try { fs.writeSync(fd, Buffer.from([large[0] ^ 255]), 0, 1, 0); }
    finally { fs.closeSync(fd); }
    await target.call('release');
    assert.equal((await state(id, 'FAILED')).error, 'transfer_digest_mismatch');
    assert.equal(fs.existsSync(targetFile('checksum.dat')), false);
    assert.deepEqual(temporary(), []);
  });

  const control = (action, params) => ({ target: dst.id, tool: 'ra_control', action, params });
  const lookup = operation_id => ({ target: dst.id, tool: 'ra_read', action: 'operation_status', params: { operation_id } });
  const invoke = envelope => {
    const targetId = envelope.target ?? envelope.computer_id;
    const params = envelope.params ?? {};
    return hubMcp(issuer, hubOperator.authorization, envelope.tool, {
      action: envelope.action, params, ...(targetId && { target: targetId }),
    }, certificate);
  };
  const readStatus = (call, id, transferState) => until(async () => {
    const receipt = await call(lookup(id));
    return receipt.current_transfer?.state === transferState && receipt;
  }, 'Hub-routed ' + transferState);

  await t.test('delegated transfer reads the originating node under the principal and target grants', async () => {
    const { inbound, can_control_peers, peer_targets } = store.computer(src.id);
    await setNode(src.id, { inbound: 'control', can_control_peers: true, peer_targets: [dst.id] });
    try {
      await until(async () => (await source.call('directory')).devices.some(row => row.computer_id === dst.id && row.peer_access === 'control'),
        'origin is delegated control of only the receiving node');
      const policy = createHubAuthorityPolicy(store, () => true);
      const scope = 'ra:read ra:control';
      const subject = { kind: 'principal', id: hubOperator.grant, client: hubOperator.client, scope };
      const delegation = policy.issue(subject, src.id, scope);
      assert.equal(policy.execution(delegation, src.id), undefined, "signed origin control");
      assert.deepEqual(policy.delegated(delegation, { id: src.id, key: src.publicKey }, scope), subject, "signed origin delegation");
      const request = {
        computer_id: dst.id, action: 'transfer_file', tool: 'ra_control',
        params: { ...intent('binary.dat', 'delegated-origin.dat'), source_path: sourceFile('binary.dat'),
          client_request_id: randomUUID() },
        delegation, task_scope: scope,
      };
      const accepted = await source.call('invoke', request);
      assert.ok(accepted.operation_id && !accepted.error, JSON.stringify(accepted));
      const done = await readStatus(invoke, accepted.operation_id, 'COMPLETED');
      assert.equal(done.current_transfer.sha256, sha(small));
      readBack('delegated-origin.dat', small);
      assert.equal((await source.call('invoke', request)).operation_id, accepted.operation_id);

      await setNode(src.id, { inbound: 'read' });
      const denied = await source.call('invoke', { ...request, params: {
        ...request.params, destination_path: 'delegated-denied.dat', client_request_id: randomUUID(),
      } });
      assert.equal(denied.error, 'authentication_required');
      assert.equal(fs.existsSync(targetFile('delegated-denied.dat')), false);
    } finally {
      await setNode(src.id, { inbound, can_control_peers, peer_targets });
    }
  });

  await t.test('Hub transfer_file enforces both endpoint policies and recovers its original receipt after an HTTP disconnect', async () => {
    const params = { ...intent('binary.dat', 'hub-native.dat'), client_request_id: randomUUID() };
    await setNode(src.id, { inbound: 'off' });
    assert.equal((await invoke(control('transfer_file', params))).error, 'node_inbound_disabled');
    await setNode(src.id, { inbound: 'read' });
    await setNode(dst.id, { inbound: 'read' });
    const denied = await invoke(control('transfer_file', params));
    assert.equal(denied.error, 'node_inbound_read_only');
    assert.equal(denied.next_call, undefined);
    const describeDenied = await invoke({ target: dst.id, tool: 'ra_read', action: 'describe', params: { action: 'transfer_file' } });
    assert.equal(describeDenied.error, 'node_inbound_read_only');
    assert.equal(describeDenied.next_call, undefined);
    await setNode(dst.id, { inbound: 'control' });
    const args = { action: 'transfer_file', target: dst.id, params };
    await setNode(dst.id, { can_control_peers: false, peer_targets: [] });
    let lost;
    try {
      lost = await dropHubResponse({ origin: issuer, ca: certificate, authorization: hubOperator.authorization }, 'ra_control', args);
      assert.equal((await readStatus(invoke, lost.operation_id, 'COMPLETED')).current_transfer.sha256, sha(small));
    } finally {
      await setNode(dst.id, { can_control_peers: true, peer_targets: [src.id] });
    }
    assert(lost.operation_id, JSON.stringify(lost));
    const done = await readStatus(invoke, lost.operation_id, 'COMPLETED');
    const recovered = await invoke({ target: dst.id, tool: 'ra_read', action: 'operation_status',
      params: { action: 'transfer_file', client_request_id: params.client_request_id } });
    assert.equal(recovered.operation_id, lost.operation_id, JSON.stringify(recovered));
    assert.equal(recovered.state, 'SUCCEEDED');
    assert.equal(recovered.result, undefined);
    assert.equal(recovered.current_transfer.transfer_id, undefined);
    assert.equal(recovered.device_id, undefined);
    assert.equal(recovered.completedAt, undefined);
    const detail = await invoke({ ...lookup(lost.operation_id), params: { operation_id: lost.operation_id, detail: true } });
    assert.equal(detail.result.destination_path, targetFile('hub-native.dat'));
    assert.equal(detail.current_transfer.transfer_id, lost.operation_id);
    assert.equal(detail.current_transfer.sha256, sha(small));
    assert.equal(recovered.current_transfer.state, 'COMPLETED');
    assert.equal(recovered.current_transfer.sha256, sha(small));
    assert.equal(done.current_transfer.total, small.length);
    const published = fs.statSync(targetFile('hub-native.dat'), { bigint: true });
    const duplicate = await invoke(control('transfer_file', params));
    assert.equal(duplicate.operation_id, lost.operation_id);
    assert.equal(fs.statSync(targetFile('hub-native.dat'), { bigint: true }).ino, published.ino);
    readBack('hub-native.dat', small);
  });

  await t.test('Hub parent creation respects source availability, preconditions and replay', async () => {
    const old = Buffer.from('old destination');
    fs.writeFileSync(targetFile('hub-overwrite.dat'), old);
    const params = intent('binary.dat', 'hub-overwrite.dat');
    const copy = args => invoke(control('transfer_file', { client_request_id: randomUUID(), ...args }));
    const nested = intent('binary.dat','hub-new/sub/file.dat');
    for (const extra of [{create_parents:false},{expected_sha256:sha(old)},{source_path:'no-such-file.dat'}]) {
      const failed = await copy({...nested,...extra});
      assert.ok(failed.error, JSON.stringify(failed));
      assert.equal(fs.existsSync(targetFile('hub-new')),false);
    }
    const request = {...nested, client_request_id:randomUUID()};
    const created = await copy(request);
    assert.ok(created.operation_id,JSON.stringify(created));
    await readStatus(invoke,created.operation_id,'COMPLETED');
    readBack(nested.destination_path,small);
    fs.renameSync(targetFile('hub-new'),targetFile('hub-moved'));
    assert.equal((await copy(request)).operation_id,created.operation_id);
    assert.equal(fs.existsSync(targetFile('hub-new')),false);
    const explicit = await copy({...nested, create_parents:true});
    await readStatus(invoke,explicit.operation_id,'COMPLETED');
    readBack(nested.destination_path,small);
    const rejected = await copy({ ...params, create_parents:true });
    assert.equal(rejected.error, 'file_already_exists', JSON.stringify(rejected));
    readBack('hub-overwrite.dat', old);
    const accepted = await invoke(control('transfer_file', { ...params, expected_sha256: sha(old), client_request_id: randomUUID() }));
    assert(accepted.operation_id, JSON.stringify(accepted));
    await readStatus(invoke, accepted.operation_id, 'COMPLETED');
    readBack('hub-overwrite.dat', small);
  });

  await t.test('Hub follows a transfer receipt through an unchanged window and then verified completion', async t => {
    await source.call('gatePacket', 9);
    const started = performance.now();
    const params = { ...intent('large.dat', 'hub-observe.dat'), client_request_id: randomUUID() };
    const request = control('transfer_file', params);
    const accepted = await invoke(request);
    const follow = ({ name, arguments: args }) => invoke({ tool: name, ...args });
    const trace = [];
    const record = (label, request, response, started) => trace.push({
      label, request, response, request_bytes: Buffer.byteLength(JSON.stringify(request)),
      response_bytes: Buffer.byteLength(JSON.stringify(response)), elapsed_ms: Math.round(performance.now() - started),
    });
    assert.equal(accepted.next_call.arguments.params.operation_id, accepted.operation_id);
    assert.match(accepted.next_call.arguments.params.if_version, /^[a-f0-9]{64}$/);
    assert.equal(accepted.next_call.arguments.params.wait_ms, 25000);
    record('accepted', request, accepted, started);
    try {
      await source.event('packet-gated');
      const pinnedAt = performance.now();
      const indexed = await invoke({ ...lookup(accepted.operation_id), target: undefined });
      assert.equal(indexed.current_transfer.offset, 8 * MiB);
      assert.equal(indexed.current_transfer.state, 'RUNNING');
      record('progress-verification', lookup(accepted.operation_id), indexed, pinnedAt);
      const timedAt = performance.now();
      const timer = structuredClone(indexed.next_call);
      timer.arguments.params.wait_ms = 180;
      const timed = await follow(timer);
      assert(performance.now() - timedAt >= 165, JSON.stringify(timed));
      assert.equal(timed.unchanged, true);
      assert.equal(timed.timed_out, true, JSON.stringify(timed));
      assert.equal(timed.current_transfer, undefined);
      assert.equal(timed.next_call.arguments.params.operation_id, accepted.operation_id);
      assert.equal(timed.next_call.arguments.params.if_version, indexed.version);
      record('unchanged', timer, timed, timedAt);
      const finishAt = performance.now();
      const waiting = follow(timed.next_call);
      await delay(160);
      await source.call('releasePacket');
      const done = await waiting;
      record('changed', timed.next_call, done, finishAt);
      assert.equal(done.operation_id, accepted.operation_id);
      assert.equal(done.current_transfer.state, 'COMPLETED');
      assert.equal(done.current_transfer.sha256, sha(large));
      assert.equal(done.next_call, undefined);
      readBack('hub-observe.dat', large);
    } finally {
      await source.call('releasePacket');
      await readStatus(invoke, accepted.operation_id, 'COMPLETED');
      t.diagnostic(JSON.stringify({ trace }));
    }
  });

  await t.test('Hub transfer continues across a policy epoch change that preserves both endpoint grants', async t => {
    await source.call('gatePacket', 9);
    const accepted = await invoke(control('transfer_file', {
      ...intent('large.dat', 'hub-epoch.dat'), client_request_id: randomUUID(),
    }));
    assert.ok(accepted.operation_id, JSON.stringify(accepted));
    try {
      await source.event('packet-gated');
      const checkpoint = await target.call('status', accepted.operation_id);
      assert.equal(checkpoint.offset, 8 * MiB);
      await setNode(dst.id, { can_control_peers: false });
      await until(async () => (await target.call('directory')).can_control_peers === false, 'Relay received policy epoch');
      await source.call('releasePacket');
      const done = await until(async () => {
        const receipt = await invoke(lookup(accepted.operation_id));
        return ['COMPLETED', 'FAILED'].includes(receipt.current_transfer?.state) && receipt;
      }, 'transfer settlement after policy epoch');
      t.diagnostic(JSON.stringify({ checkpoint, transfer: done.current_transfer }));
      assert.equal(done.current_transfer.state, 'COMPLETED', JSON.stringify(done));
      assert.equal(done.current_transfer.sha256, sha(large));
      readBack('hub-epoch.dat', large);
    } finally {
      await source.call('releasePacket');
      await setNode(dst.id, { can_control_peers: true });
    }
  });

  await t.test('Hub transfer_file resumes the original checkpoint after source connection loss', async () => {
    await source.call('gatePacket', 9);
    const params = { ...intent('large.dat', 'hub-resume.dat'), client_request_id: randomUUID() };
    const accepted = await invoke(control('transfer_file', params));
    assert.ok(accepted.operation_id, JSON.stringify(accepted));
    await source.event('packet-gated');
    const progress = await target.call('status', accepted.operation_id);
    assert.equal(progress.offset, 8 * MiB);
    await source.call('release', { disconnect: true });
    const paused = await state(accepted.operation_id, 'PAUSED');
    assert.equal(paused.offset, 8 * MiB);
    assert.equal(fs.existsSync(targetFile('hub-resume.dat')), false);
    await connect(source);
    const resumed = await invoke(control('manage_transfer', {
      action: 'resume', transfer_id: accepted.operation_id, client_request_id: randomUUID(),
    }));
    assert.equal(resumed.result?.transfer_id, accepted.operation_id, JSON.stringify(resumed));
    const done = await readStatus(invoke, accepted.operation_id, 'COMPLETED');
    assert.equal(done.current_transfer.sha256, sha(large));
    readBack('hub-resume.dat', large);
  });

  await t.test('Hub schedule fills a free slot and relays public files without a connected controller', async t => {
    const previous = store.computer(src.id);
    await setNode(src.id, { inbound: 'control' });
    try {
      const local = sourceFile('schedule-client'), remote = targetFile('schedule-worker');
      for (const dir of [local, path.join(remote,'inbox'), path.join(remote,'outbox')])
        fs.mkdirSync(dir, { recursive: true });
      const client = name => path.join(local,name);
      const inbox = name => path.join(remote,'inbox',name);
      const outbox = name => path.join(remote,'outbox',name);
      const job = (id, command) => ({ id, action:'run_command', target:src.id,
        params:{ cwd:local, command, timeout_ms:8000 } });
      const submit = { tool:'ra_control', action:'submit_schedule', params:{
        client_request_id:randomUUID(), concurrency:2, jobs:[
          { ...job('exchange', `echo sent >> attempts; echo '{"value":41}' > stage && mv stage request-0001.json`),
            relay:{ from:src.id, to:dst.id, local, remote } },
          job('short', 'touch started; while [ ! -f proceed ]; do sleep .05; done; touch finished'),
          job('next', 'test -f finished && echo next >> admitted'),
        ],
      } };
      const start = performance.now();
      const initial = await invoke(submit);
      assert.ok(initial.schedule_id, JSON.stringify(initial));
      // No MCP reads, ticks or continuation requests until the terminal file arrives.
      await until(() => fs.existsSync(client('started')) && fs.existsSync(client('request-0001.json')), 'two simultaneous jobs');
      assert.equal(fs.existsSync(client('admitted')), false);
      const released = performance.now();
      fs.writeFileSync(client('proceed'), '');
      await until(() => fs.existsSync(client('admitted')), 'slot refill with the first exchange still in flight');
      const refill = performance.now() - released;
      await until(() => fs.existsSync(inbox('request-0001.json')), 'relay request');
      const received = performance.now();
      const {value} = JSON.parse(fs.readFileSync(inbox('request-0001.json'),'utf8'));
      assert.equal(value,41);
      const response = JSON.stringify({ value:value+1, payload:randomBytes(96*1024).toString('base64') });
      fs.writeFileSync(outbox('staged'), response);
      fs.renameSync(outbox('staged'),outbox('response-0001.json'));
      const published = performance.now();
      await until(() => fs.existsSync(client('response-0001.json')), 'large response');
      const returned = performance.now();
      assert.equal(sha(fs.readFileSync(client('response-0001.json'))),sha(response));
      fs.writeFileSync(client('terminal.json'), '{"done":true}');
      await until(() => fs.existsSync(inbox('terminal.json')), 'terminal delivery');
      assert.deepEqual(JSON.parse(fs.readFileSync(inbox('terminal.json'),'utf8')), {done:true});
      const elapsed = performance.now()-start;
      // Subscribe only after the exchange. Retained events must still wake a returning controller.
      const subscription = await invoke({ tool:'ra_control', ...initial.terminal_subscription.arguments });
      assert.ok(subscription.id,JSON.stringify(subscription));
      const page = await invoke({ tool:'ra_read', action:'pull_events', params:{id:subscription.id,wait_ms:3000} });
      assert.equal(page.events.at(-1)?.data.name,'schedule.completed',JSON.stringify(page));
      assert.equal(page.next_call.arguments.params.schedule_id,initial.schedule_id);
      const done = await invoke({ tool:'ra_read', ...page.next_call.arguments,
        params:{...page.next_call.arguments.params,detail:true} });
      assert.equal(done.status,'completed',JSON.stringify(done));
      assert.equal(done.jobs.length,3);
      assert.ok(done.jobs.every(row=>row.state==='completed'),JSON.stringify(done.jobs));
      const exchange = done.jobs.find(row => row.id==='exchange');
      assert.equal(exchange.relay.files,3);
      assert.equal(exchange.relay.done,true);
      assert.ok(exchange.relay.bytes>=Buffer.byteLength(response));
      assert.ok(done.jobs.every(j => j.operation_id && j.queue_ms>=0 && j.call_ms>=0 && j.calls>0));
      assert.equal((await invoke(submit)).schedule_id,initial.schedule_id);
      assert.equal(fs.readFileSync(client('attempts'),'utf8'),'sent\n');
      assert.equal(fs.readFileSync(client('admitted'),'utf8'),'next\n');
      t.diagnostic(JSON.stringify({ schedule_ms:Math.round(elapsed), refill_ms:Math.round(refill),
        response_bytes:Buffer.byteLength(response), response_ms:Math.round(returned-published),
        worker_ms:Math.round(published-received), controller_calls_during_exchange:0,
        internal_calls:done.jobs.reduce((sum,j)=>sum+j.calls,0),relay:exchange.relay }));
    } finally {
      await setNode(src.id, { inbound:previous.inbound });
    }
  });

  await t.test('a running command exchanges a request with a concurrent remote worker before exiting', async t => {
    const previous = store.computer(src.id);
    await setNode(src.id, { inbound:'control' });
    try {
      const local = sourceFile('sync-client'), remote = targetFile('sync-worker');
      for (const dir of [local,path.join(remote,'inbox'),path.join(remote,'outbox')])
        fs.mkdirSync(dir,{recursive:true});
      const send = [
        'echo start >> runs', 'echo 41 > request.tmp', 'mv request.tmp request-0001.json',
        'while [ ! -f response-0001.json ]; do sleep .05; done',
        'test "$(cat response-0001.json)" = 42', 'echo true > terminal.tmp', 'mv terminal.tmp terminal.json',
      ].join(' && ');
      const answer = [
        'echo start >> runs', 'while [ ! -f inbox/request-0001.json ]; do sleep .05; done',
        'read value < inbox/request-0001.json', 'test "$value" = 41', 'echo $((value + 1)) > outbox/staging',
        'mv outbox/staging outbox/response-0001.json',
        'while [ ! -f inbox/terminal.json ]; do sleep .05; done', 'test "$(cat inbox/terminal.json)" = true',
      ].join(' && ');
      const start = performance.now();
      const initial = await invoke({ tool:'ra_control',action:'submit_schedule',params:{
        client_request_id:randomUUID(),concurrency:2,jobs:[
          { id:'ask',target:src.id,action:'run_command',params:{cwd:local,command:send,timeout_ms:10000},
            relay:{from:src.id,to:dst.id,local,remote} },
          { id:'answer',target:dst.id,action:'run_command',params:{cwd:remote,command:answer,timeout_ms:10000} },
        ],
      } });
      assert.ok(initial.schedule_id,JSON.stringify(initial));
      const subscription = await invoke({tool:'ra_control',...initial.terminal_subscription.arguments});
      const page = await invoke({tool:'ra_read',action:'pull_events',params:{id:subscription.id,wait_ms:13000}});
      const done = await invoke({tool:'ra_read',action:'schedule_status',params:{schedule_id:initial.schedule_id,detail:true}});
      assert.equal(done.status,'completed',JSON.stringify(done));
      assert.equal(page.events.at(-1)?.data.name,'schedule.completed',JSON.stringify(page));
      assert.ok(done.jobs.every(job => job.exit_code===0));
      for (const pathName of [local,remote])
        assert.equal(fs.readFileSync(path.join(pathName,'runs'),'utf8'),'start\n');
      assert.equal(fs.readFileSync(path.join(local,'response-0001.json'),'utf8'),'42\n');
      assert.equal(fs.readFileSync(path.join(remote,'inbox','terminal.json'),'utf8'),'true\n');
      t.diagnostic(JSON.stringify({ round_trip_to_event_ms:Math.round(performance.now()-start),
        internal_calls:done.jobs.reduce((sum,j)=>sum+j.calls,0),relay:done.jobs.find(job=>job.id==='ask').relay }));
    } finally {
      await setNode(src.id,{inbound:previous.inbound});
    }
  });

  await t.test('Hub MCP command recovers a dropped HTTP response by the original request ID without duplicate execution', async () => {
    const requestId = 'hub-command-disconnect-recovery';
    const args = { action: 'run_command', target: dst.id,
      params: { cwd: target.workspace, command: "printf 'once\n' >> hub-disconnect.log", client_request_id: requestId } };
    const lost = await dropHubResponse({ origin: issuer, ca: certificate, authorization: hubOperator.authorization }, 'ra_control', args);
    const recovered = await invoke({ target: dst.id, tool: 'ra_read', action: 'operation_status',
      params: { action: 'run_command', client_request_id: requestId } });
    assert.equal(recovered.operation_id, lost.operation_id);
    assert.equal(recovered.state, 'SUCCEEDED');
    const replay = await invoke({ target: dst.id, tool: 'ra_control', action: 'run_command', params: args.params });
    assert.equal(replay.operation_id, lost.operation_id);
    assert.equal(fs.readFileSync(targetFile('hub-disconnect.log'), 'utf8'), 'once\n');
  });

  await t.test('Hub command receipts distinguish shell timeout, signal and foreground tracking scope', async () => {
    const params = { cwd: target.workspace, command: 'exec sleep 10', timeout_ms: 125, detail: true,
      client_request_id: 'hub-command-confirmed-timeout' };
    const timed = await invoke(control('run_command', params));
    assert(Number.isInteger(timed.hub_timing?.dispatch_ms));
    assert(timed.hub_timing.dispatch_ms >= timed.hub_timing.initial_forwarding_ms);
    assert(timed.hub_timing.initial_forwarding_ms >= timed.result.duration_ms - 5);
    const stored = await invoke({ target: dst.id, tool: 'ra_read', action: 'operation_status',
      params: { operation_id: timed.operation_id } });
    for (const row of [timed, stored]) {
      assert.equal(row.result.process_state, 'timed_out');
      assert.equal(row.result.termination_reason, 'timeout');
      assert.equal(row.result.shell_exit_observed, true);
      assert.equal(row.result.exit_signal, 'SIGKILL');
      assert.equal(row.result.shell_exited_before_timeout, false);
      assert.equal(row.result.tracking_scope, 'shell');
      assert.match(row.result.hint, /open_terminal/);
    }
    const launched = await invoke(control('run_command', { cwd: target.workspace,
      command: 'sleep 0.2 </dev/null >/dev/null 2>&1 &', client_request_id: 'hub-command-launcher-only' }));
    assert.equal(launched.result.process_state, 'succeeded');
    assert.equal(launched.result.tracking_scope, 'shell');
    assert.equal(launched.result.termination_reason, 'exit');
    assert.equal(launched.result.shell_exit_observed, true);

    const inherited = await invoke(control('run_command', { ...params,
      command: 'true && sleep 10 >/dev/null 2>&1 </dev/null &', client_request_id: 'hub-command-inherited-pipe' }));
    assert.equal(inherited.result.process_state, 'timed_out');
    assert.equal(inherited.result.exit_code, 0);
    assert.equal(inherited.result.shell_exited_before_timeout, true);
    assert.match(inherited.result.hint, /output pipes stayed open/);
  });

  if (process.env.RA_TEST_LINUX_LITE !== '1') {
    await t.test('Hub cancellation keeps the original task and request fence across local and Hub routes', async () => {
      const local = await target.call('receiptListen');
      const { task, sibling, foreign } = await target.call('stagedCancelFixture');
      const direct = (action, params, name) => directMcp(local.origin, local.token, action, params, name);
      const issue = (task_id, client_request_id) => direct('operation_status',
        { action: 'cancel_task', task_id, client_request_id, issue_cancel_ticket: true });
      const input = { task_id: task, client_request_id: 'stage-e-original-cancel' };
      assert.equal((await issue(foreign, 'foreign-task')).error, 'task_not_found');
      const issued = await issue(task, input.client_request_id);
      assert(issued.cancel_ticket && issued.receipt_ticket, JSON.stringify(issued));
      assert.equal((await invoke(control('cancel_task', { ...input, task_id: sibling, cancel_ticket: issued.cancel_ticket }))).error,
        'invalid_receipt_reference');
      assert.equal((await invoke(control('cancel_task', { ...input, cancel_ticket: issued.receipt_ticket }))).error, 'operation_not_found');
      assert.equal((await direct('get_task', { task_id: sibling })).state, 'QUEUED');
      const original = await dropDirectResponse(local, input, 'cancel_task', 'CANCELLED');
      const lookupTicket = receipt_ticket => invoke({ target: dst.id, tool: 'ra_read', action: 'operation_status', params: { receipt_ticket } });
      const delegatedInput = { ...input, cancel_ticket: issued.cancel_ticket };
      const replays = await Promise.all([invoke(control('cancel_task', delegatedInput)), invoke(control('cancel_task', delegatedInput))]);
      for (const replay of replays) assert.equal(replay.operation_id, original, JSON.stringify(replay));
      assert.equal((await invoke(control('cancel_task', input))).error, 'invalid_receipt_reference');
      assert.equal((await invoke({ target: src.id, tool: 'ra_control', action: 'cancel_task', params: input })).error, 'target_mismatch');
      await setNode(src.id, { inbound: 'control' });
      try {
        assert.equal((await invoke({ target: src.id, tool: 'ra_control', action: 'cancel_task',
          params: { ...input, task_id: randomUUID() } })).error, 'operation_id_conflict');
      } finally {
        await setNode(src.id, { inbound: 'read' });
      }
      assert.equal((await invoke({ target: dst.id, tool: 'ra_read', action: 'operation_status',
        params: { action: 'cancel_task', client_request_id: input.client_request_id } })).error, 'invalid_receipt_reference');
      const recovered = await lookupTicket(issued.receipt_ticket);
      assert.equal(recovered.operation_id, original);
      assert.equal(recovered.current_task.state, 'CANCELLED');
      assert.equal((await direct('get_task', { task_id: sibling })).state, 'QUEUED');

      const second = { task_id: sibling, client_request_id: 'stage-e-hub-started-cancel' };
      const delegated = await issue(sibling, second.client_request_id);
      await setNode(dst.id, { inbound: 'read' });
      assert.equal((await invoke(control('cancel_task', { ...second, cancel_ticket: delegated.cancel_ticket }))).error,
        'node_inbound_read_only');
      await setNode(dst.id, { inbound: 'control' });
      const viaHub = await invoke(control('cancel_task', { ...second, cancel_ticket: delegated.cancel_ticket }));
      assert.equal(viaHub.state, 'CANCELLED', JSON.stringify(viaHub));
      assert.equal((await direct('cancel_task', second, 'ra_control')).operation_id, viaHub.operation_id);
      await target.call('revokeReceiptOwner');
      assert.equal((await invoke(control('cancel_task', { ...second, cancel_ticket: delegated.cancel_ticket }))).error, 'operation_not_found');
    });
  }

  if (native) await t.test('signed PWA WS and HTTP recover the same Core task and enforce current identity', async t => {
    const pair = fixtureEntryKey();
    const signMessage = message => sign('sha256', Buffer.from(message),
      { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    const session = await target.call('commandListen', pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'));
    const proof = (scope, raw) => {
      const ts = Date.now(), nonce = randomBytes(16).toString('base64url');
      const body = raw === undefined ? undefined : createHash('sha256').update(raw).digest('base64url');
      return { ts, nonce, body, signature: signMessage([body ? 'ra-entry-v2' : 'ra-entry-v1', dst.id, session.token,
        scope, ts, nonce, ...(body ? [body] : [])].join('\n')) };
    };
    const localHttp = httpClient(session.origin);
    const query = async command => {
      const body = JSON.stringify({ v: 1, ...command });
      const response = await localHttp('/api/command', { body, authorization: 'Bearer ' + session.token,
        'x-ra-proof': Buffer.from(JSON.stringify(proof('POST /api/command', body))).toString('base64url') });
      return { status: response.status, ...response.json };
    };
    const socket = new WebSocket(session.origin.replace('http:', 'ws:') + '/ws');
    socket.on('error', () => {});
    t.after(() => socket.terminate());
    await once(socket, 'open');
    const messages = [];
    socket.on('message', bytes => messages.push(JSON.parse(bytes)));
    socket.send(JSON.stringify({ t: 'auth', token: session.token, selectiveOperations: true,
      proof: proof('WS /ws\n' + JSON.stringify([null, true])) }));
    const auth = await until(() => messages.find(row => row.t === 'auth'), 'signed command session');
    assert.equal(auth.commandApi, 1);
    const command = { action: 'submit_task', params: { app: 'opencode', project_path: target.workspace,
      prompt: 'Authoritative command test', client_request_id: 'ws-http-original', session_policy: 'new' } };
    const envelope = { t: 'command', requestId: 'source', command: { v: 1, ...command } };
    const content = JSON.stringify(envelope);
    const sendCount = native.writes.length;
    socket.send('1.' + signMessage(['ra-command-v1', '/ws', auth.commandSession, 1, content].join('\n')) + '\n' + content);
    const response = (await until(() => messages.find(row => row.requestId === 'source'), 'WS task receipt')).result;
    assert(response.operation_id && response.task_id, JSON.stringify(response));
    const lookup = { action: 'operation_status', params: { action: command.action, client_request_id: command.params.client_request_id } };
    const [receipt, replay] = await Promise.all([query(lookup), query(command)]);
    assert.equal(receipt.operation_id, response.operation_id);
    assert.equal(replay.operation_id, response.operation_id);
    await until(() => native.writes.length === sendCount + 1, 'one native dispatch');
    await native.complete(native.writes.at(-1));
    const finished = await until(async () => {
      const row = await query({ action: 'get_task', params: { task_id: response.task_id, detail: true } });
      return row.state === 'COMPLETED' && row;
    }, 'original task finished');
    assert.equal(finished.task_id, response.task_id);
    const next = await query({ action: 'submit_task', params: { continue_task_id: response.task_id,
      prompt: 'Continue the same session', client_request_id: 'http-continue' } });
    assert(next.task_id && next.task_id !== response.task_id, JSON.stringify(next));
    await until(() => native.writes.length === sendCount + 2, 'one continued native dispatch');
    await native.complete(native.writes.at(-1));
    await until(async () => {
      const row = await query({ action: 'operation_status', params: { action: 'submit_task', client_request_id: 'http-continue', detail: true } });
      if (row.current_task?.state !== 'COMPLETED') return null;
      const thread = finished.thread_id ?? finished.native_ref?.thread_id;
      assert(thread, JSON.stringify(finished));
      assert.equal(row.current_task.thread_id ?? row.current_task.native_ref?.thread_id, thread);
      return row;
    }, 'explicit continue completes the original native session');
    const thread = finished.thread_id ?? finished.native_ref?.thread_id;
    const windowId = finished.window_id ?? finished.native_ref?.window_id;
    assert(windowId, JSON.stringify(finished));
    const rename = { action: 'manage_session', params: { app: 'opencode', project_path: target.workspace,
      window_id: windowId, thread_id: thread, action: 'rename', name: 'Isolated PWA command rename',
      client_request_id: 'ws-http-session-rename' } };
    const renameEnvelope = JSON.stringify({ ...envelope, requestId: 'rename', command: { v: 1, ...rename } });
    const nativeRenames = () => native.requests.filter(row => row === 'PATCH /session/' + thread).length;
    const initialRenames = nativeRenames();
    socket.send('2.' + signMessage(['ra-command-v1', '/ws', auth.commandSession, 2, renameEnvelope].join('\n')) + '\n' + renameEnvelope);
    const renamed = (await until(() => messages.find(row => row.requestId === 'rename'), 'one signed WS rename')).result;
    assert.equal(renamed.state, 'SUCCEEDED', JSON.stringify(renamed));
    assert.equal((await query(rename)).operation_id, renamed.operation_id);
    assert.equal(nativeRenames(), initialRenames + 1);
    assert.equal(native.sessions.get(thread).info.title, rename.params.name);
    const oldKey = 'pwa-original-unknown';
    const oldId = await target.call('unknownPwaSend', { device: session.device, pwa_id: oldKey });
    const mapped = await query({ action: 'operation_status', params: { action: 'send_message', client_request_id: oldKey } });
    assert.equal(mapped.operation_id, oldId);
    assert.equal(mapped.state, 'UNKNOWN');
    const duplicate = await query({ action: 'send_message', params: { app: 'opencode', project_path: target.workspace,
      window_id: '', thread_id: finished.thread_id ?? finished.native_ref?.thread_id,
      message: 'Must not redo the original send', client_request_id: oldKey } });
    assert.equal(duplicate.error, 'operation_id_conflict');
    assert.equal(native.writes.length, sendCount + 2);
    await target.call('revokeCommandDevice', session.device);
    assert.equal((await query(lookup)).status, 401);
    t.diagnostic(JSON.stringify({ operation: response.operation_id, originalTask: response.task_id,
      continuedTask: next.task_id, thread, rename: renamed.operation_id }));
  });

  await t.test('Hub OAuth MCP, versioned HTTP, and CLI recover one original write', async t => {
    const name = 'command-idempotent-source';
    const input = { action: 'run_command', target: dst.id,
      params: { cwd: target.workspace, command: "printf 'once\n' >> command-entry-proof.txt", client_request_id: name } };
    const before = await invoke({ ...input, tool: 'ra_control' });
    assert.equal(before.state, 'SUCCEEDED', JSON.stringify(before));
    const response = await hubHttp('/api/command', { authorization: hubOperator.authorization, body: { v: 1, ...input } });
    assert.equal(response.status, 200);
    assert.equal(response.json.operation_id, before.operation_id);
    const body = JSON.stringify({ v: 1, action: 'operation_status', target: dst.id,
      params: { action: 'run_command', client_request_id: name } });
    const cli = await new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ['cli/command.mjs', issuer], {
        env: { ...process.env, RA_COMMAND_TOKEN: hubOperator.authorization.slice(7), NODE_EXTRA_CA_CERTS: cert },
      }, (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)));
      child.stdin.end(body);
    });
    assert.equal(cli.operation_id, before.operation_id);
    assert.equal(fs.readFileSync(targetFile('command-entry-proof.txt'), 'utf8'), 'once\n');
    t.diagnostic(JSON.stringify({ command: before.operation_id, routes: ['mcp', 'http', 'cli'] }));
  });

  await t.test('signed Hub window command uses the original owner and current target policy', async t => {
    const keys = fixtureEntryKey(), origin = 'https://pwa.command.fixture.invalid';
    const key = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const owner = await enrollFixture(store, 'owner', sha(key), {}, { key, origin, label: 'Isolated command owner' });
    const call = (input, signedInput = input) => {
      const route = '/c/' + dst.id + '/api/command', body = JSON.stringify({ v: 1, ...input });
      const proof = { ts: Date.now(), nonce: randomBytes(16).toString('base64url'),
        body: mobileDigest(JSON.stringify({ v: 1, ...signedInput })) };
      proof.signature = sign('sha256', Buffer.from(mobileProofMessage(issuer, origin, owner.id, 'POST ' + route, proof)),
        { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      return hubHttp(route, { origin, body, authorization: 'Bearer ' + owner.id,
        'x-ra-hub-proof': Buffer.from(JSON.stringify(proof)).toString('base64url') });
    };
    const input = { action: 'run_command', params: { cwd: target.workspace, command: "printf 'owner\n' >> owner-command-proof.txt",
      client_request_id: 'hub-owner-original-command' } };
    const lookup = { action: 'operation_status', params: { action: input.action, client_request_id: input.params.client_request_id } };
    assert.equal((await call({ ...input, target: src.id })).json.error, 'target_mismatch');
    assert.equal((await call(input, lookup)).json.error, 'hub_admin_authentication_required');
    const original = (await call(input)).json;
    assert.equal(original.state, 'SUCCEEDED', JSON.stringify(original));
    assert.equal((await call(lookup)).json.operation_id, original.operation_id);
    const unrelated = await hubHttp('/api/command', { authorization: hubOperator.authorization, body: { v: 1, ...lookup, target: dst.id } });
    assert.equal(unrelated.json.error, 'operation_not_found');
    await setNode(dst.id, { inbound: 'read' });
    try { assert.equal((await call(input)).json.error, 'node_inbound_read_only'); }
    finally { await setNode(dst.id, { inbound: 'control' }); }
    assert.equal(await store.revoke('owner', owner.id), true);
    assert.equal((await call(lookup)).status, 401);
    assert.equal(fs.readFileSync(targetFile('owner-command-proof.txt'), 'utf8'), 'owner\n');
    t.diagnostic(JSON.stringify({ operation: original.operation_id, owner: 'signed Hub window', write_count: 1 }));
  });

  if (native) await t.test('Hub task submission returns an executable wait on the original task', async t => {
    const sends = native.writes.length;
    const request = control('submit_task', { app: 'opencode', project_path: target.workspace, session_policy: 'new',
      prompt: 'Condition wait native test', client_request_id: 'hub-condition-task-fixture' });
    const started = performance.now();
    const accepted = await invoke(request);
    const wait = accepted.next_call;
    assert.equal(wait?.arguments.action, 'get_task', JSON.stringify(accepted));
    assert.equal(wait.arguments.params.task_id, accepted.task_id);
    assert.equal(wait.arguments.target, dst.id);
    await until(() => native.writes.length === sends + 1, 'original native submission');
    const waiting = invoke({ tool: wait.name, ...wait.arguments });
    await delay(140);
    await native.complete(native.writes.at(-1));
    const done = await waiting;
    assert.equal(done.task_id, accepted.task_id, JSON.stringify(done));
    assert.equal(done.state, 'COMPLETED');
    assert.equal(done.next_call, undefined);
    assert.equal(native.writes.length, sends + 1);
    t.diagnostic(JSON.stringify({ label: 'hub_task_follow', request, accepted, wait, done,
      e2e_ms: Math.round(performance.now() - started), native_writes: 1 }));
  });

  if (native) await t.test('Hub HTTPS recovers a dropped submit result on the original task ledger', async () => {
    const sends = native.writes.length;
    const local = await target.call('receiptListen');
    const direct = (action, params, tool) => directMcp(local.origin, local.token, action, params, tool);
    const http = httpClient(issuer, certificate);
    const operator = await authorize(http, store, 'ra:read ra:control');
    const prepare_write = { app: 'opencode', project_path: target.workspace, session_policy: 'new', prompt: 'Hub portable fixture' };
    const client_request_id = 'hub-https-lost-submit';
    const tickets = await direct('operation_status', { action: 'submit_task', client_request_id, prepare_write });
    assert(tickets.write_ticket && tickets.receipt_ticket, JSON.stringify(tickets));
    const request = { ...prepare_write, client_request_id, write_ticket: tickets.write_ticket, recovery_ticket: tickets.receipt_ticket };
    const send = async params => {
      const response = await http('/mcp', { authorization: operator.authorization, accept: 'application/json, text/event-stream',
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ra_control',
          arguments: { target: dst.id, action: 'submit_task', params } } } });
      assert.equal(response.status, 200);
      return JSON.parse(response.json.result.content[0].text);
    };
    await target.call('dropSubmitResponse');
    const [returned, lost] = await Promise.all([send(request), target.event('dropped-submit')]);
    assert.equal(returned.operation_id, lost.operation_id, JSON.stringify(returned));
    assert.equal((await direct('submit_task', { ...prepare_write, client_request_id }, 'ra_control')).operation_id, lost.operation_id);
    assert.equal((await send({ ...request, prompt: 'changed after dispatch' })).error, 'operation_id_conflict');
    const fresh = await direct('operation_status', { action: 'submit_task', client_request_id,
      prepare_write: { ...prepare_write, prompt: 'new intent, reused key' } });
    assert.equal(fresh.error, 'operation_id_conflict');
    assert.equal(native.writes.length, sends + 1);
    await native.complete(native.writes.at(-1));
    await until(async () => (await direct('get_task', { task_id: returned.task_id })).state === 'COMPLETED', 'Hub task completed');
  });

  if (native) await t.test('Fusion dispatch, approval, continuation, delivery and cancellation use target Core over the signed Hub', async t => {
    const before = native.writes.length;
    const started = performance.now();
    await setNode(src.id, { can_control_peers: true, peer_targets: [dst.id] });
    const session = await source.call('receiptListen');
    const start = fields => source.call('startFusionWorker', { target: dst.id, workspace: target.workspace,
      client: session.client, paths: ['allowed.txt'], ...fields });
    const stage = (attempt, predicate, label) => until(async () => {
      const row = await source.call('fusionWorker', attempt);
      assert(!['failed','unknown'].includes(row.status), JSON.stringify(row));
      return predicate(row) && row;
    }, label);
    try {
      await target.call('dropSubmitResponse', 'queued');
      const { attemptId: first } = await start({ onDemand: true, paths: [targetFile('allowed.txt')] });
      const lost = await target.event('dropped-submit');
      await until(() => native.writes.length === before+1, 'Fusion Core first native submission');
      const message = native.writes.at(-1);
      const nativeRow = [...native.sessions.values()].find(row => row.messages.some(item => item.info.id === message));
      assert.match(nativeRow.info.id,/^ses_/);
      assert(nativeRow.info.permission.some(rule=>rule.permission==='*'&&rule.action==='deny'));
      assert(nativeRow.info.permission.some(rule=>rule.permission==='edit'&&rule.action==='ask'));
      const approval = native.requestEdit(message, 'allowed.txt');
      try { await stage(first, row => row.waiting?.id === approval, 'Fusion observes exact Core approval'); }
      catch (error) {
        t.diagnostic(JSON.stringify({ fusion: await source.call('fusionWorker', first),
          core: await source.call('readFusionWorkerReceipt', first), native: native.requests.slice(-25) }));
        throw error;
      }
      assert.equal(fs.existsSync(targetFile('allowed.txt')), false);
      await assert.rejects(source.call('approveFusionWorker', { attemptId: first, requestId: 'unrelated' }), /审批/);
      await target.call('dropOperationResponse', { action: 'approve_task', count: 2 });
      const rejected = assert.rejects(source.call('approveFusionWorker', { attemptId: first, requestId: approval }), /operation_receipt_unconfirmed/);
      const lostApproval = await target.event('dropped-operation');
      assert.equal((await target.event('dropped-operation')).operation_id, lostApproval.operation_id);
      await rejected;
      assert.deepEqual(native.approvals, [{ id: approval, reply: 'once' }], JSON.stringify(lostApproval));
      const approvalEffect = row => row.effects.find(effect => effect.kind === 'native-input');
      assert.equal(approvalEffect(await source.call('fusionWorker', first)).status, 'outcomeUnknown');
      await native.complete(message);
      const original = await stage(first, row => row.status === 'awaiting_review', 'Fusion sees Core completion');
      assert.equal(original.native.threadId,nativeRow.info.id);
      assert.equal(original.result.text.split('\n')[0], 'portable fixture passed');
      assert.equal(original.remoteObservation.worker_result.source, 'native_report');
      await source.call('reconcileFusionWorker', first);
      const recoveredApproval = approvalEffect(await source.call('fusionWorker', first));
      assert.equal(recoveredApproval.status, 'done');
      assert.equal(recoveredApproval.operationReceipt.operation_id, lostApproval.operation_id);
      assert.equal(native.approvals.length, 1);
      const receipt = await source.call('readFusionWorkerReceipt', first);
      assert.equal(receipt.operation_id, lost.operation_id);
      assert.equal(receipt.current_task.task_id, original.remoteTaskId);
      if (lost.task_id) assert.equal(lost.task_id, original.remoteTaskId);
      const { attemptId: second } = await start({ previous: first });
      await until(() => native.writes.length === before+2, 'Fusion Core continued native submission');
      const questionId = native.requestQuestion(native.writes.at(-1), 'Use the selected fixture output?');
      const question = await stage(second, row => row.waiting?.id === questionId, 'Fusion observes the exact native question');
      assert.equal(question.waiting.kind, 'question');
      const questionCall = (await source.call('readFusionWorkerTask', second)).next_call;
      assert.deepEqual(questionCall.required_fields, ['answers_json']);
      assert.equal(questionCall.arguments.target, dst.id);
      assert.equal(questionCall.arguments.params.request_id, questionId);
      await source.call('answerFusionWorker', { attemptId: second, requestId: questionId, answers: [['confirmed']] });
      assert.deepEqual(native.replies, [{ id: questionId, answers: [['confirmed']] }]);
      await target.call('dropOperationResponse', { action: 'read_task_output' });
      await native.complete(native.writes.at(-1));
      await target.event('dropped-operation');
      const terminal = await until(async () => {
        const row = await source.call('fusionWorker', second);
        return row.remoteObservation?.state === 'COMPLETED' && row.remoteObservation.available === false && row;
      }, 'confirmed terminal survives an unavailable output read');
      assert.notEqual(terminal.status, 'unknown');
      assert.equal(terminal.remoteObservation.worker_result.task_id, terminal.remoteTaskId);
      assert.equal(terminal.remoteObservation.worker_result.status, 'succeeded');
      const result = await stage(second, row => row.status === 'awaiting_review', 'Fusion continuation completes');
      assert.equal(result.native.threadId,original.native.threadId);
      assert.equal(result.remoteObservation.available, true);
      assert.deepEqual(result.remoteObservation.worker_result, terminal.remoteObservation.worker_result);
      assert.equal(result.workerReport.source, 'native_report');
      assert.equal(result.workerReport.dispatch_id, second);
      assert.equal(result.workerReport.status, 'succeeded');
      assert.notEqual(result.remoteTaskId,original.remoteTaskId);
      assert.equal(nativeRow.messages.filter(item => item.info.role === 'user').length,2);
      const delivery = await source.call('deliverFusionWorker', { attemptId: second, file: targetFile('allowed.txt'),
        cwd: target.workspace, originalOperation: receipt.operation_id });
      assert.equal(delivery.task, original.remoteTaskId);
      assert.equal(delivery.file.sha256, sha('approved native edit\n'));
      assert.equal(delivery.result.status, 'completed');
      assert.equal(delivery.persisted.evidence[0].attemptId, second);
      assert.equal(fs.readFileSync(targetFile('main-verified.txt'), 'utf8'), 'verified\n');
      const { attemptId: third } = await start();
      await stage(third, row => row.native, 'Fusion confirms native turn before cancel');
      await target.call('dropOperationResponse', { action: 'cancel_task' });
      await Promise.all([source.call('cancelFusionWorker', third), target.event('dropped-operation')]);
      try { await stage(third, row => row.status === 'stopped', 'Fusion sees native cancel terminal'); }
      catch (error) {
        t.diagnostic(JSON.stringify({ fusion: await source.call('fusionWorker', third),
          core: await source.call('readFusionWorkerReceipt', third), native: native.requests.slice(-25) }));
        throw error;
      }
      assert.equal(native.requests.filter(row => row.endsWith('/abort')).length, 1);
      assert.equal(native.writes.length, before+3);
      t.diagnostic(JSON.stringify({ ms: Math.round(performance.now()-started), first, second, third,
        operation: receipt.operation_id, task: original.remoteTaskId, nativeThread: original.native.threadId,
        command: delivery.command, fileSha256: delivery.file.sha256 }));
    } finally {
      await setNode(src.id, { can_control_peers: false, peer_targets: ['*'] });
    }
  });

  if (native) await t.test('Fusion keeps a Core rejection terminal and resumes observation after a target disconnect', async t => {
    const before = native.writes.length;
    await setNode(src.id, { can_control_peers: true, peer_targets: [dst.id] });
    const session = await source.call('receiptListen');
    const start = fields => source.call('startFusionWorker', { target: dst.id, workspace: target.workspace,
      client: session.client, paths: ['allowed.txt'], ...fields });
    const observe = (id, state, label) => until(async () => {
      const row = await source.call('fusionWorker', id);
      return state(row) && row;
    }, label);
    try {
      const { attemptId: invalid } = await start({ paths: ['a'.repeat(321)] });
      const failed = await observe(invalid, row => row.endedAt || row.status === 'unknown', 'settled invalid native scope');
      assert.equal(failed.status, 'failed', JSON.stringify(failed));
      assert.match(failed.operationReceipt.operation_id, /^[0-9a-f-]{36}$/);
      assert.equal(failed.operationReceipt.state, 'FAILED');
      assert.equal(failed.remoteTaskId, undefined);
      assert.equal(native.writes.length, before);
      const { attemptId: explicit } = await start({ mode: 'core' });
      const running = await observe(explicit, row => row.native, 'explicit ordinary Core task acknowledged');
      const thread = native.sessions.get(running.native.threadId);
      assert.equal(thread.info.permission, undefined, 'ordinary Core submit retains native defaults');
      execFileSync('/bin/sh', ['-c', "printf 'ordinary native fixture\\n' > ordinary-proof.txt"], { cwd: thread.info.directory });
      assert.equal(fs.readFileSync(targetFile('ordinary-proof.txt'), 'utf8'), 'ordinary native fixture\n');
      await target.call('release', { disconnect: true });
      const offline = await observe(explicit, row => row.remoteObservation?.available === false, 'Fusion notes observation interruption');
      assert.equal(offline.status, 'running');
      await delay(3000);
      assert(!((await source.call('fusionWorker', explicit)).endedAt));
      await target.stop();
      target = spawnRelay(targetHome, native.url);
      assert.equal((await target.event('identity')).id, dst.id);
      await native.complete(running.native.messageId);
      await connect(target);
      const recovered = await observe(explicit, row => row.status === 'awaiting_review', 'Fusion rereads the same task after Relay and Core restart');
      assert.equal(recovered.remoteTaskId, running.remoteTaskId);
      assert.equal(native.writes.length, before + 1);
      await assert.rejects(start({ mode: 'core', onDemand: true }), /fusion_hub_worker_target_required/);
      await assert.rejects(source.call('dispatchUnapprovedWork', explicit), /未授权的远端 Worker 目标/);
      t.diagnostic(JSON.stringify({ rejected: failed.operationReceipt, observed: offline.remoteObservation, recovered: recovered.remoteTaskId }));
    } finally { await setNode(src.id, { can_control_peers: false, peer_targets: ['*'] }); }
  });

  if (native) await t.test('Fusion uses the existing Core capacity and rechecks a queued write after target policy changes', async t => {
    const started = performance.now(), before = native.writes.length;
    await setNode(src.id, { can_control_peers: true, peer_targets: [dst.id] });
    const session = await source.call('receiptListen');
    const start = () => source.call('startFusionWorker', { target: dst.id, workspace: target.workspace,
      client: session.client, paths: ['allowed.txt'], access: 'read' });
    const read = attemptId => source.call('readFusionWorkerReceipt', attemptId);
    try {
      const active = await Promise.all([start(), start(), start()]);
      await until(() => native.writes.length === before + 3, 'Core fills its three native seats');
      const { attemptId: queued } = await start();
      const accepted = await until(async () => {
        const receipt = await read(queued);
        return receipt.current_task?.state === 'QUEUED' && receipt;
      }, 'fourth Fusion task is queued in target Core');
      await setNode(dst.id, { inbound: 'read' });
      await native.complete(native.writes[before]);
      const denied = await until(async () => {
        const receipt = await read(queued);
        return ['FAILED','UNKNOWN','CANCELLED'].includes(receipt.current_task?.state) && receipt;
      }, 'revoked queued task settles without a native write');
      assert.equal(denied.operation_id, accepted.operation_id);
      assert.equal(denied.current_task.task_id, accepted.current_task.task_id);
      assert.equal(native.writes.length, before + 3);
      for (const message of native.writes.slice(before + 1)) await native.complete(message);
      await until(async () => (await Promise.all(active.map(row => read(row.attemptId))))
        .every(row => row.current_task?.state === 'COMPLETED'), 'already accepted turns remain observable');
      await setNode(dst.id, { inbound: 'control' });
      await until(async () => (await read(queued)).operation_id === accepted.operation_id, 'policy restoration keeps the original receipt');
      assert.equal(native.writes.length, before + 3);
      t.diagnostic(JSON.stringify({ ms: Math.round(performance.now()-started), capacity: 3, queued,
        operation: accepted.operation_id, task: accepted.current_task.task_id, state: denied.current_task.state }));
    } finally {
      await setNode(dst.id, { inbound: 'control' });
      await setNode(src.id, { can_control_peers: false, peer_targets: ['*'] });
    }
  });

  let seatObserver;
  if (native) await t.test('Hub session ID routes read, send and continuation to the listed native session', async t => {
    const before = native.writes.length;
    const initial = await invoke(control('submit_task', {
      app: 'opencode', project_path: target.workspace, session_policy: 'new',
      prompt: 'Isolated session ID test', client_request_id: randomUUID(),
    }));
    assert.ok(initial.task_id, JSON.stringify(initial));
    await until(() => native.writes.length > before, 'initial session ID fixture turn');
    const first = native.writes.at(-1);
    const observer = seatObserver = await authorize(hubHttp,store,'ra:read ra:control');
    const inspect = (who,action,params) => hubMcp(issuer,who.authorization,'rd_read',
      {target:dst.id,action,params},certificate);
    const other = await inspect(observer,'list_tasks',{});
    assert.deepEqual(other.tasks,[]);
    assert.equal(JSON.stringify(other).includes(initial.task_id),false);
    const appSeats = rows => rows.find(row => row.app === 'opencode');
    const hidden = appSeats(other.host_ordinary);
    assert.ok(hidden.seat_sources.other_tasks >= 1);
    assert.equal(hidden.seat_sources.caller_tasks,undefined);
    const mine = await inspect(hubOperator,'list_tasks',{app:'opencode'});
    assert.ok(mine.capacity[0].seat_sources.caller_tasks >= 1);
    const compact = await inspect(observer,'get_host_resources',{view:'occupancy'});
    assert.deepEqual(appSeats(compact.dispatch_activity.ordinary.by_app),hidden);
    assert.equal(compact.hardware,undefined);
    t.diagnostic(JSON.stringify({caller_only:other.tasks.length,hidden,owner:mine.capacity[0].seat_sources}));
    await native.complete(first);
    const settled = await until(async () => {
      const task = await invoke({ tool: 'ra_read', action: 'get_task', params: { task_id: initial.task_id, detail: true } });
      return task.state === 'COMPLETED' && task;
    }, 'initial fixture task completes');
    const thread = settled.thread_id ?? settled.native_ref?.thread_id;
    assert.ok(thread, JSON.stringify(settled));
    const list = () => invoke({ target: dst.id, tool: 'ra_read', action: 'list_sessions', params: { app: 'opencode' } });
    const session = (await list()).sessions.find(row => row.thread_id === thread);
    assert.match(session?.session_id, /^ras1\./);
    const session_id = session.session_id;
    assert.equal((await list()).sessions.find(row => row.thread_id === thread).session_id, session_id);
    const read = { tool: 'ra_read', action: 'read_session', params: { session_id, view: 'summary' } };
    assert.equal((await invoke(read)).error, undefined);
    const missingKind = await invoke({ ...read, params: { session_id, view: 'settings' } });
    assert.equal(missingKind.error, 'invalid_kind');
    assert.deepEqual(missingKind.example?.params, { session_id, view: 'settings', kind: 'model' });
    assert.equal((await invoke({ ...read, params: missingKind.example.params })).error, undefined);
    assert.equal((await invoke({ ...read, target: src.id })).error, 'target_mismatch');
    assert.equal((await invoke({ ...read, params: { ...read.params, thread_id: thread } })).error, 'invalid_session_ref');
    const rename = { tool: 'ra_control', action: 'manage_session', params: {
      session_id, op: 'rename', name: 'By canonical ID', client_request_id: randomUUID(),
    } };
    assert.equal((await invoke({ ...rename, target: src.id })).error, 'target_mismatch');
    const renamed = await invoke(rename);
    assert.equal(renamed.state, 'SUCCEEDED', JSON.stringify(renamed));
    assert.equal(native.sessions.get(thread).info.title, rename.params.name);
    assert.equal((await invoke(rename)).operation_id, renamed.operation_id);
    const message = { tool: 'ra_control', action: 'send_message', params: {
      session_id, message: 'Isolated direct message using a session ID', client_request_id: randomUUID(),
    } };
    const sending = invoke(message);
    await until(() => native.writes.length === before + 2, 'direct message reaches native session');
    await native.complete(native.writes.at(-1));
    const sent = await sending;
    assert.ok(sent.operation_id && !sent.error, JSON.stringify(sent));
    assert.equal((await invoke(message)).operation_id, sent.operation_id);
    const next = await invoke({ tool: 'ra_control', action: 'submit_task', params: {
      session_id, prompt: 'Isolated continuation using a session ID', client_request_id: randomUUID(),
    } });
    assert.ok(next.task_id, JSON.stringify(next));
    await until(() => native.writes.length === before + 3, 'session ID task reaches native session');
    await native.complete(native.writes.at(-1));
    const done = await until(async () => {
      const task = await invoke({ tool: 'ra_read', action: 'get_task', params: { task_id: next.task_id, detail: true } });
      return task.state === 'COMPLETED' && task;
    }, 'continued session ID task completes');
    assert.equal(done.thread_id ?? done.native_ref?.thread_id, thread);
    t.diagnostic(JSON.stringify({ thread, direct: sent.operation_id, continued: done.task_id }));
  });

  await t.test('Hub transfer pauses on a lost lease reply and resumes its original checkpoint', async () => {
    await source.call('gatePacket', 9);
    const params = { ...intent('large.dat', 'hub-lease-resume.dat'), client_request_id: randomUUID() };
    const accepted = await invoke(control('transfer_file', params));
    assert(accepted.operation_id, JSON.stringify(accepted));
    await source.event('packet-gated');
    assert.equal((await target.call('status', accepted.operation_id)).offset, 8 * MiB);
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (raw, ...rest) {
      if (typeof raw === 'string' && JSON.parse(raw).type === 'authority_result') return;
      return send.call(this, raw, ...rest);
    };
    try {
      await setNode(dst.id, { tags: ['lease-renewal-fixture'] });
      await delay(100);
      await source.call('releasePacket');
      const paused = await state(accepted.operation_id, 'PAUSED');
      assert(paused.offset >= 8 * MiB && paused.offset < large.length);
      assert.equal(paused.diagnostic.cause, 'receiver_authority_unconfirmed');
      assert.equal(fs.existsSync(targetFile('hub-lease-resume.dat')), false);
    } finally {
      WebSocket.prototype.send = send;
      await source.call('releasePacket');
    }
    const resumed = await invoke(control('manage_transfer', {
      action: 'resume', transfer_id: accepted.operation_id, client_request_id: 'hub-resume-original-lease',
    }));
    assert.ok(resumed.operation_id, JSON.stringify(resumed));
    const done = await readStatus(invoke, accepted.operation_id, 'COMPLETED');
    assert.equal(done.current_transfer.sha256, sha(large));
    const late = control('manage_transfer', {
      op: 'cancel', transfer_id: accepted.operation_id, client_request_id: 'hub-cancel-after-commit',
    });
    const cancelled = await invoke(late);
    assert.equal(cancelled.result?.state, 'COMPLETED', JSON.stringify(cancelled));
    assert.equal(cancelled.result.cancel_outcome, 'already_completed');
    assert.match(cancelled.result.hint, /before cancellation/);
    assert.equal(cancelled.result.sha256, done.current_transfer.sha256);
    assert.deepEqual((await invoke(late)).result, cancelled.result);
    assert.deepEqual((await readStatus(invoke, accepted.operation_id, 'COMPLETED')).current_transfer, done.current_transfer);
    readBack('hub-lease-resume.dat', large);
  });

  await t.test('Hub manage_transfer cancels an in-flight Hub transfer and retains its original receipt', async () => {
    await source.call('gatePacket', 9);
    const params = { ...intent('large.dat', 'hub-cancel.dat'), client_request_id: randomUUID() };
    const accepted = await invoke(control('transfer_file', params));
    assert(accepted.operation_id, JSON.stringify(accepted));
    await source.event('packet-gated');
    assert.equal((await target.call('status', accepted.operation_id)).offset, 8 * MiB);
    const cancelled = await invoke(control('manage_transfer', {
      action: 'cancel', transfer_id: accepted.operation_id, client_request_id: 'hub-cancel-transfer',
    }));
    assert(cancelled.operation_id, JSON.stringify(cancelled));
    assert.equal(cancelled.result.state, 'CANCELLED');
    assert.equal(cancelled.result.cancel_outcome, undefined);
    assert.equal((await target.call('status', accepted.operation_id)).state, 'CANCELLED');
    const resume = control('manage_transfer', {
      op: 'resume', transfer_id: accepted.operation_id, client_request_id: 'hub-resume-cancelled',
    });
    const denied = await invoke(resume);
    assert.equal(denied.error, 'transfer_cancelled', JSON.stringify(denied));
    assert.match(denied.hint, /cannot be resumed.*transfer_file.*new client_request_id/);
    assert.equal(denied.state, 'FAILED');
    assert.equal((await invoke(resume)).operation_id, denied.operation_id);
    assert.equal((await target.call('status', accepted.operation_id)).state, 'CANCELLED');
    assert.equal(fs.existsSync(targetFile('hub-cancel.dat')), false);
    assert.deepEqual(temporary(), []);
    await source.call('releasePacket');
  });

  await t.test('normal Hub HTTPS OAuth requires control and publishes the expected digest', async () => {
    const http = httpClient(issuer, certificate);
    const observer = await authorize(http, store, 'ra:read');
    const operator = seatObserver ?? await authorize(http, store, 'ra:read ra:control');
    let rpc = 0;
    const call = credentials => async ({ tool, ...args }) => {
      const response = await http('/mcp', { authorization: credentials.authorization,
        accept: 'application/json, text/event-stream',
        body: { jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name: tool, arguments: args } } });
      assert.equal(response.status, 200);
      assert.equal(response.json.error, undefined, JSON.stringify(response.json.error));
      const result = response.json.result;
      if (result._meta?.['mcp/www_authenticate']) {
        assert.equal(result.isError, true);
        assert.match(result._meta['mcp/www_authenticate'][0], /error="insufficient_scope"/);
        return { error: 'insufficient_scope' };
      }
      return JSON.parse(result.content[0].text);
    };
    await verifyDiscovery(observer, call);
    const oauthTransfer = { target: dst.id, tool: 'ra_control', action: 'transfer_file', params: {
      source_computer_id: src.id, source_path: './binary.dat', destination_path: 'oauth.dat',
      client_request_id: randomUUID(),
    } };
    const request = oauthTransfer;
    assert.equal((await call(observer)(request)).error, 'insufficient_scope');
    const accepted = await call(operator)(request);
    assert.ok(accepted.operation_id, JSON.stringify(accepted));
    const done = await readStatus(call(operator), accepted.operation_id, 'COMPLETED');
    assert.equal(done.current_transfer.sha256, sha(small));
    assert.equal(done.current_transfer.total, small.length);
    readBack('oauth.dat', small);

    await source.call('gatePacket', 9);
    const pending = await call(operator)({ target: dst.id, tool: 'ra_control', action: 'transfer_file', params: {
      source_computer_id: src.id, source_path: './large.dat', destination_path: 'oauth-revoked.dat',
      client_request_id: randomUUID(),
    } });
    assert.ok(pending.operation_id, JSON.stringify(pending));
    await source.event('packet-gated');
    assert.equal((await target.call('status', pending.operation_id)).offset, 8 * MiB);
    const initial = await call(operator)(lookup(pending.operation_id));
    assert.equal(initial.current_transfer.state, 'RUNNING');
    const observation = call(operator)({ tool: initial.next_call.name, ...initial.next_call.arguments,
      params: { ...initial.next_call.arguments.params, wait_ms: 1200 } });
    await delay(140);
    assert.equal(await store.revoke('agent', operator.grant), true);
    const denied = await observation;
    assert(['authentication_required', 'device_pairing_revoked'].includes(denied.error), JSON.stringify(denied));
    assert.equal(denied.current_transfer, undefined);
    assert.equal(denied.next_call, undefined);
    await source.call('releasePacket');
    assert.equal((await state(pending.operation_id, 'FAILED')).error, 'transfer_authorization_lost');
    assert.equal(fs.existsSync(targetFile('oauth-revoked.dat')), false);
    assert.deepEqual(temporary(), []);
  });
});

test('agent block retries preserve the original offset and shrink only a timed-out read', async () => {
  const { readPeerBlocks } = await import('../../server/http/transfer/peer.mjs');
  const calls = [], data = Buffer.alloc(176 * 1024, 42), buffer = [];
  const read = async (offset, length) => {
    calls.push([offset, length]);
    if (length > 96 * 1024) throw Error('transfer_source_unavailable');
    const bytes = data.subarray(offset, offset + length);
    return { bytes: bytes.toString('base64'), sha256: sha(bytes) };
  };
  for await (const bytes of readPeerBlocks(read, 0, data.length, 'bad digest', {})) buffer.push(bytes);
  assert.deepEqual(calls, [[0, data.length], [0, data.length / 2], [data.length / 2, data.length / 2]]);
  assert.deepEqual(Buffer.concat(buffer), data);
  let unavailableReads = 0;
  const offline = async () => {
    unavailableReads++;
    throw Object.assign(Error('transfer_source_unavailable'), { diagnostic: { cause: 'source_offline' } });
  };
  await assert.rejects(readPeerBlocks(offline, 0, data.length, 'bad digest', {}).next(), /transfer_source_unavailable/);
  assert.equal(unavailableReads, 1);
});

test('prefetched Agent blocks retain ordered digests and retry from the first unread offset', async () => {
  const { readPeerBlocks } = await import('../../server/http/transfer/peer.mjs');
  const data = randomBytes(240 * 1024), outputs = [], calls = [];
  let active = 0, peak = 0;
  const read = async (offset, length) => {
    calls.push([offset, length]);
    peak = Math.max(peak, ++active);
    try {
      await delay(offset === 0 ? 10 : 1);
      if (offset === 0 && length === 96 * 1024) throw Error('transfer_source_unavailable');
      const bytes = data.subarray(offset, offset + length);
      return { bytes: bytes.toString('base64'), sha256: sha(bytes) };
    } finally { active--; }
  };
  for await (const bytes of readPeerBlocks(read, 0, data.length, 'bad digest', { limit: 96 * 1024, parallel: 2 }))
    outputs.push(bytes);
  assert.equal(peak, 2);
  assert.deepEqual(calls.slice(0, 4), [[0, 96 * 1024], [96 * 1024, 96 * 1024], [0, 48 * 1024], [48 * 1024, 48 * 1024]]);
  assert.deepEqual(Buffer.concat(outputs), data);
});

test('standalone Relay is single-computer and rejects Hub cross-node target fields', async () => {
  const { dispatchCompact } = await import('../../server/integrations/ra-mcp/compact.mjs');
  const access = { device: { id: 'standalone-fixture' }, scope: 'ra:read ra:control', client: 'standalone-client' };
  const read = JSON.parse((await dispatchCompact(access, 'ra_read', {
    action: 'list_files', computer_id: 'bbbbbbbbbbbbbbbb', params: { path: '.' },
  })).content[0].text);
  assert.equal(read.error, 'invalid_args', JSON.stringify(read));
  assert.deepEqual(read.fields, ['computer_id']);
  assert.equal(read.field_scope, 'arguments');
  const write = JSON.parse((await dispatchCompact(access, 'ra_control', {
    action: 'transfer_file', computer_id: 'bbbbbbbbbbbbbbbb',
    params: { source_computer_id: 'aaaaaaaaaaaaaaaa', source_path: 'source.bin',
      destination_path: 'copy.bin', client_request_id: 'standalone-cross-node' },
  })).content[0].text);
  assert.equal(write.error, 'invalid_args', JSON.stringify(write));
  assert.deepEqual(write.fields, ['computer_id']);
  assert.equal(write.field_scope, 'arguments');
});
