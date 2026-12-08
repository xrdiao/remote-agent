import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { request } from 'node:https';
import { createServer, request as httpRequest } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const fixture = fileURLToPath(new URL('./fixtures/agent-transfer-relay.mjs', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const MiB = 1024 * 1024;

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
  return (route, { body, ...headers } = {}) => new Promise((resolve, reject) => {
    const req = request(issuer + route, { method: body === undefined ? 'GET' : 'POST', ca,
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

function childRelay(t, directory) {
  const workspace = path.join(directory, 'workspace');
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const child = fork(fixture, [], {
    execArgv: [],
    env: { PATH: process.env.PATH, HOME: directory, USERPROFILE: directory, RA_TRANSFER_FIXTURE_HOME: directory,
      RA_MCP_TEST_ROOT: workspace, RA_MCP_TASKS_DIR: path.join(directory, 'tasks'), OPENCODE_URL: 'http://127.0.0.1:1',
      ...(process.env.RA_TEST_LINUX_LITE === '1' && { RA_TEST_LINUX_LITE: '1' }) },
  });
  const exited = once(child, 'exit');
  let seq = 0;
  const events = [], pending = new Map();
  child.on('message', message => {
    if (message.event) events.push(message);
    else pending.get(message.seq)?.(message);
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  };
  t.after(stop);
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

test('MCP transfer over a paired HTTPS Hub and independent Linux Relays', { skip: process.platform !== 'linux', timeout: 105000 }, async t => {
  const root = fs.mkdtempSync(path.join(process.env.RA_TRANSFER_QA_TMP || tmpdir(), 'agent-transfer-'));
  let source, target, hub, store;
  t.after(async () => {
    await Promise.all([source?.stop(), target?.stop()]);
    if (hub?.server.listening) await hub.close();
    store?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  if (!globalThis[Symbol.for('ra.final-integrated.fixture')]) {
    const hubHome = path.join(root, 'hub-home');
    fs.mkdirSync(hubHome, { mode: 0o700 });
    process.env.HOME = process.env.USERPROFILE = process.env.RA_MCP_TEST_ROOT = hubHome;
  }
  const { createSelfHostedHub } = await import('../../server/hub/hub-server.mjs');
  const { openHubStore } = await import('../../server/hub/storage.mjs');
  const sourceHome = path.join(root, 'relay-source'), targetHome = path.join(root, 'relay-target');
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

  source = childRelay(t, sourceHome);
  target = childRelay(t, targetHome);
  const [src, dst] = await Promise.all([source.event('identity'), target.event('identity')]);
  assert.notEqual(src.id, dst.id);
  for (const { id, publicKey } of [src, dst]) {
    const request = store.request('device', id, { code: store.createInvite('device'), key: publicKey, label: id });
    store.decide(request.id, true);
  }
  const connect = async relay => {
    await relay.call('connect', { issuer, certificate, hubKey: store.key().public });
    await until(async () => (await relay.call('directory')).state === 'online', 'Relay online');
  };
  await Promise.all([connect(source), connect(target)]);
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

  await t.test('enabled Hub pairs transfer by default and a revoked direction blocks publication', async () => {
    const automatic = randomUUID();
    await start(automatic, intent('binary.dat', 'default-pair.dat'));
    await state(automatic, 'COMPLETED');
    readBack('default-pair.dat', small);
    store.grantPeer(src.id, dst.id, 'ra:read ra:control');
    store.revokePeer(dst.id, src.id);
    await assert.rejects(start(randomUUID(), intent('binary.dat')), /transfer_authorization_lost/);
    assert.equal(fs.existsSync(targetFile('binary.dat')), false);
    store.grantPeer(dst.id, src.id, 'ra:read');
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
    assert.equal((await state(id, 'PAUSED')).offset, 8 * MiB);
    await target.stop();
    target = childRelay(t, targetHome);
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
      store.revokePeer(dst.id, src.id);
      await target.call('release');
      return state(id, 'FAILED');
    });
    assert.equal(revoked.error, 'transfer_authorization_lost');
    store.grantPeer(dst.id, src.id, 'ra:read');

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

  const control = (action, params) => ({ computer_id: dst.id, tool: 'ra_control', action, params });
  const lookup = operation_id => ({ computer_id: dst.id, tool: 'ra_read', action: 'operation_status', params: { operation_id } });
  const invoke = envelope => source.call('invoke', envelope);
  const readStatus = (call, id, transferState) => until(async () => {
    const receipt = await call(lookup(id));
    return receipt.current_transfer?.state === transferState && receipt;
  }, 'forwarded ' + transferState);

  await t.test('signed Peer invokes MCP on the destination and reads the original receipt', async () => {
    store.grantPeer(src.id, dst.id, 'ra:read');
    await until(async () => (await source.call('directory')).devices.some(row => row.computer_id === dst.id
      && row.peer_access === 'read'), 'Peer read-only');
    const params = { ...intent('binary.dat', 'signed-peer.dat'), client_request_id: randomUUID() };
    assert.equal((await invoke(control('transfer_file', params))).error, 'scope_required');
    store.grantPeer(src.id, dst.id, 'ra:read ra:control');
    await until(async () => (await source.call('directory')).devices.some(row => row.computer_id === dst.id
      && row.peer_access === 'control'), 'Peer write');
    let receivedAtBridge;
    await assert.rejects(async () => {
      receivedAtBridge = await invoke(control('transfer_file', params));
      assert.ok(receivedAtBridge.operation_id, JSON.stringify(receivedAtBridge));
      await readStatus(invoke, receivedAtBridge.operation_id, 'COMPLETED');
      throw Error('fixture_bridge_lost_reply_after_publication');
    }, /fixture_bridge_lost_reply_after_publication/);
    const recovered = await invoke({ computer_id: dst.id, tool: 'ra_read', action: 'operation_status',
      params: { action: 'transfer_file', client_request_id: params.client_request_id } });
    assert.equal(recovered.operation_id, receivedAtBridge.operation_id, JSON.stringify(recovered));
    assert.equal(recovered.state, receivedAtBridge.state);
    const done = recovered;
    assert.equal(done.current_transfer.state, 'COMPLETED');
    assert.equal(done.current_transfer.sha256, sha(small));
    assert.equal(done.current_transfer.total, small.length);
    const published = fs.statSync(targetFile('signed-peer.dat'), { bigint: true });
    const duplicate = await invoke(control('transfer_file', { ...params, source_path: sourceFile('binary.dat') }));
    assert.equal(duplicate.operation_id, recovered.operation_id, JSON.stringify(duplicate));
    assert.equal(fs.statSync(targetFile('signed-peer.dat'), { bigint: true }).ino, published.ino);
    readBack('signed-peer.dat', small);
  });

  await t.test('Peer manage_transfer resumes the signed operation after source process loss', async () => {
    await source.call('gatePacket', 9);
    const params = { ...intent('large.dat', 'signed-resume.dat'), client_request_id: randomUUID() };
    const accepted = await invoke(control('transfer_file', params));
    assert.ok(accepted.operation_id, JSON.stringify(accepted));
    await source.event('packet-gated');
    const id = accepted.operation_id;
    const progress = await target.call('status', id);
    assert.equal(progress.offset, 8 * MiB);
    await source.stop();
    assert.equal((await state(id, 'PAUSED')).offset, 8 * MiB);
    assert.equal(fs.existsSync(targetFile('signed-resume.dat')), false);
    source = childRelay(t, sourceHome);
    assert.equal((await source.event('identity')).id, src.id);
    await connect(source);
    await until(async () => (await source.call('directory')).devices.some(row => row.computer_id === dst.id
      && row.peer_access === 'control'), 'reconnected Peer');
    const resumed = await invoke(control('manage_transfer', { action: 'resume', transfer_id: id, client_request_id: randomUUID() }));
    assert.equal(resumed.result?.transfer_id, id, JSON.stringify(resumed));
    const done = await readStatus(invoke, id, 'COMPLETED');
    assert.equal(done.current_transfer.sha256, sha(large));
    readBack('signed-resume.dat', large);
  });

  await t.test('a direct OAuth command can recover its lost receipt through the signed Peer and Hub HTTP', async () => {
    const local = await target.call('receiptListen');
    const requestId = 'cross-route-hub-recovery';
    const command = { cwd: target.workspace, command: "printf 'once\\n' >> phase-e-hub.log", client_request_id: requestId };
    const handoff = await directMcp(local.origin, local.token, 'operation_status',
      { action: 'run_command', client_request_id: requestId, issue_receipt_ticket: true });
    assert.equal(handoff.computer_id, dst.id);
    const ticket = { receipt_ticket: handoff.receipt_ticket };
    const query = { computer_id: dst.id, tool: 'ra_read', action: 'operation_status', params: ticket };
    assert.equal((await invoke(query)).state, 'UNKNOWN');
    const id = await dropDirectResponse(local, command);
    const ordinary = await invoke({ ...query, params: { action: 'run_command', client_request_id: requestId } });
    assert.equal(ordinary.state, 'UNKNOWN');
    const recovered = await invoke(query);
    assert.equal(recovered.operation_id, id);
    assert.equal(recovered.state, 'SUCCEEDED');
    const hubHttp = httpClient(issuer, certificate);
    const observer = await authorize(hubHttp, store, 'ra:read');
    const hubLookup = async params => {
      const response = await hubHttp('/mcp', { authorization: observer.authorization,
        accept: 'application/json, text/event-stream',
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'ra_read', arguments: { computer_id: dst.id, action: query.action, params } } } });
      return JSON.parse(response.json.result.content[0].text);
    };
    assert.equal((await hubLookup(ticket)).operation_id, id);
    assert.equal((await hubLookup({ ...ticket, operation_id: id })).error, 'invalid_receipt_reference');
    const replay = await directMcp(local.origin, local.token, 'run_command', command, 'ra_control');
    assert.equal(replay.operation_id, id);
    assert.equal(fs.readFileSync(targetFile('phase-e-hub.log'), 'utf8'), 'once\n');
    await target.call('revokeReceiptOwner');
    assert.equal((await hubLookup(ticket)).error, 'operation_not_found');
  });

  if (process.env.RA_TEST_LINUX_LITE !== '1') {
    await t.test('local and Hub Peer cancellations share their original task and request fence', async () => {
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
      const lookup = (receipt_ticket) => invoke({ computer_id: dst.id, tool: 'ra_read', action: 'operation_status', params: { receipt_ticket } });
      const replay = await invoke(control('cancel_task', { ...input, cancel_ticket: issued.cancel_ticket }));
      assert.equal(replay.operation_id, original, JSON.stringify(replay));
      const recovered = await lookup(issued.receipt_ticket);
      assert.equal(recovered.operation_id, original);
      assert.equal(recovered.current_task.state, 'CANCELLED');
      assert.equal((await direct('get_task', { task_id: sibling })).state, 'QUEUED');

      const second = { task_id: sibling, client_request_id: 'stage-e-hub-started-cancel' };
      const delegated = await issue(sibling, second.client_request_id);
      store.grantPeer(src.id, dst.id, 'ra:read');
      const access = async mode => until(async () => (await source.call('directory')).devices.some(row => row.computer_id === dst.id
        && row.peer_access === mode), 'Peer ' + mode);
      await access('read');
      assert.equal((await invoke(control('cancel_task', { ...second, cancel_ticket: delegated.cancel_ticket }))).error, 'scope_required');
      store.grantPeer(src.id, dst.id, 'ra:read ra:control');
      await access('control');
      const viaHub = await invoke(control('cancel_task', { ...second, cancel_ticket: delegated.cancel_ticket }));
      assert.equal(viaHub.state, 'CANCELLED', JSON.stringify(viaHub));
      assert.equal((await direct('cancel_task', second, 'ra_control')).operation_id, viaHub.operation_id);
      await target.call('revokeReceiptOwner');
      assert.equal((await invoke(control('cancel_task', { ...second, cancel_ticket: delegated.cancel_ticket }))).error, 'operation_not_found');
    });
  }

  await t.test('normal Hub HTTPS OAuth requires control and publishes the expected digest', async () => {
    const http = httpClient(issuer, certificate);
    const observer = await authorize(http, store, 'ra:read');
    const operator = await authorize(http, store, 'ra:read ra:control');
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
    const request = control('transfer_file', { ...intent('binary.dat', 'oauth.dat'), client_request_id: randomUUID() });
    assert.equal((await call(observer)(request)).error, 'insufficient_scope');
    const accepted = await call(operator)(request);
    assert.ok(accepted.operation_id, JSON.stringify(accepted));
    const done = await readStatus(call(operator), accepted.operation_id, 'COMPLETED');
    assert.equal(done.current_transfer.sha256, sha(small));
    assert.equal(done.current_transfer.total, small.length);
    readBack('oauth.dat', small);

    await source.call('gatePacket', 9);
    const pending = await call(operator)(control('transfer_file',
      { ...intent('large.dat', 'oauth-revoked.dat'), client_request_id: randomUUID() }));
    assert.ok(pending.operation_id, JSON.stringify(pending));
    await source.event('packet-gated');
    assert.equal((await target.call('status', pending.operation_id)).offset, 8 * MiB);
    assert.equal(store.revoke('oauth', operator.grant), true);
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
});

test('signed direct peers use v3 without a phone session and revoke the original pairing', { skip: process.platform !== 'linux' }, async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'direct-peer-'));
  const a = childRelay(t, path.join(root, 'relay-a'));
  const b = childRelay(t, path.join(root, 'relay-b'));
  t.after(async () => {
    await Promise.all([a.stop(), b.stop()]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const [left, right] = await Promise.all([a.call('directListen'), b.call('directListen')]);
  const call = (method, params, tool = 'ra_read') => a.call('directInvoke', { tool, action: method, computer_id: right.id, params });
  assert.equal((await call('list_files', { path: '.' })).error, 'peer_target_unavailable');
  await Promise.all([a.call('directPair', right), b.call('directPair', left)]);
  const command = { cwd: b.workspace, command: 'printf "expected output"; exit 7', client_request_id: 'direct-command' };
  const ran = await call('run_command', command, 'ra_control');
  assert.equal(ran.result?.exit_code, 7, JSON.stringify(ran));
  assert.equal(ran.result?.stdout, 'expected output');
  assert.equal((await call('run_command', command, 'ra_control')).operation_id, ran.operation_id);
  const original = '中文行和搜寻键\n'.repeat(5000);
  const file = path.join(b.workspace, 'example.txt');
  const wrote = await call('create_file', { path: file, content: original, client_request_id: 'direct-create' }, 'ra_control');
  assert.equal(wrote.state, 'SUCCEEDED', JSON.stringify(wrote));
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const listing = await call('list_files', { path: b.workspace });
  assert(listing.entries.some(entry => entry.name === 'example.txt'));
  const slice = await call('read_file', { path: file, start_line: 275, end_line: 277 });
  assert.match(slice.text, /搜寻键/);
  assert.equal(slice.sha256, sha(original));
  const found = await call('grep_files', { path: b.workspace, pattern: '搜寻键', max_matches: 2 });
  assert.equal(found.matches.length, 2);
  const escaped = await call('read_file', { path: path.resolve(b.workspace, '..', 'private') });
  assert.equal(escaped.error, 'workspace_escape');
  const saved = await call('save_file', { path: file, content: 'changed', expected_sha256: slice.sha256, client_request_id: 'direct-save' }, 'ra_control');
  assert.equal(saved.state, 'SUCCEEDED', JSON.stringify(saved));
  const data = randomBytes(2 * MiB + 175);
  fs.writeFileSync(path.join(a.workspace, 'large.bin'), data);
  const copy = await call('transfer_file', { source_computer_id: left.id, source_path: 'large.bin',
    destination_path: 'copied.bin', client_request_id: 'direct-transfer' }, 'ra_control');
  assert(copy.operation_id, JSON.stringify(copy));
  await until(async () => {
    const receipt = await call('operation_status', { operation_id: copy.operation_id });
    assert(!['FAILED', 'CANCELLED'].includes(receipt.current_transfer?.state ?? receipt.state), JSON.stringify(receipt));
    return receipt.current_transfer?.state === 'COMPLETED' || fs.existsSync(path.join(b.workspace, 'copied.bin'));
  }, 'direct large transfer');
  assert.equal(sha(fs.readFileSync(path.join(b.workspace, 'copied.bin'))), sha(data));
  await t.test('signed direct Peer reads the same receipt after the caller loses its direct HTTP reply', async () => {
    const local = await b.call('receiptListen');
    const requestId = 'cross-route-direct-peer-recovery';
    const input = { cwd: b.workspace, client_request_id: requestId, command: "printf 'once\\n' >> phase-e-peer.log" };
    const issued = await directMcp(local.origin, local.token, 'operation_status', { action: 'run_command',
      client_request_id: requestId, issue_receipt_ticket: true });
    assert(issued.receipt_ticket, JSON.stringify(issued));
    const ticket = { receipt_ticket: issued.receipt_ticket };
    const id = await dropDirectResponse(local, input);
    const got = await call('operation_status', ticket);
    assert.equal(got.operation_id, id, JSON.stringify(got));
    assert.equal(got.state, 'SUCCEEDED');
    const fallback = await a.call('ticketFallback', { computer_id: right.id, params: ticket, hubError: 'device_disconnected' });
    assert.equal(fallback.hubCalls, 1);
    assert.equal(fallback.result.operation_id, id);
    const denied = await a.call('ticketFallback', { computer_id: right.id, params: ticket, hubError: 'peer_grant_required' });
    assert.equal(denied.result.error, 'peer_grant_required');
    const flip = (issued.receipt_ticket[4] === 'A' ? 'B' : 'A') + issued.receipt_ticket.slice(5);
    assert.equal((await call('operation_status', { receipt_ticket: issued.receipt_ticket.slice(0, 4) + flip })).error, 'operation_not_found');
    const subdir = path.join(b.workspace, 'narrow');
    fs.mkdirSync(subdir);
    await b.call('directPair', { ...left, root: subdir });
    assert.equal((await call('operation_status', ticket)).error, 'operation_not_found');
    await b.call('directPair', left);
    assert.equal((await call('operation_status', ticket)).operation_id, id);
    assert.equal(fs.readFileSync(path.join(b.workspace, 'phase-e-peer.log'), 'utf8'), 'once\n');
  });
  if (process.env.RA_TEST_LINUX_LITE !== '1') {
    await t.test('signed direct Peer preserves the original cancel operation and rejects a changed request ID', async () => {
      const local = await b.call('receiptListen');
      const { task } = await b.call('stagedCancelFixture');
      const params = { task_id: task, client_request_id: 'stage-e-peer-cancel' };
      const auth = await directMcp(local.origin, local.token, 'operation_status', { ...params, action: 'cancel_task', issue_cancel_ticket: true });
      const denied = await call('cancel_task', { ...params, client_request_id: 'different', cancel_ticket: auth.cancel_ticket }, 'ra_control');
      assert.equal(denied.error, 'invalid_receipt_reference');
      const first = await call('cancel_task', { ...params, cancel_ticket: auth.cancel_ticket }, 'ra_control');
      assert.equal(first.state, 'CANCELLED', JSON.stringify(first));
      const otherRoute = await directMcp(local.origin, local.token, 'cancel_task', params, 'ra_control');
      assert.equal(otherRoute.operation_id, first.operation_id);
      assert.equal((await call('operation_status', { receipt_ticket: auth.receipt_ticket })).operation_id, first.operation_id);
    });
  }
  await b.call('directRevoke', left.id);
  assert.equal((await call('list_files', { path: '.' })).error, 'peer_direct_authorization_required');
});
