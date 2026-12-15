import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:https';
import { createServer as reservePort } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { connect as connectTls } from 'node:tls';
import WebSocket from 'ws';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { createSelfHostedHub } from '../../server/hub/hub-server.mjs';
import { HUB_VERSION, hubKeyPair, signHubFrame } from '../../server/hub/protocol.mjs';
import { openHubStore } from '../../server/hub/storage.mjs';
import { projectSessionId } from '../../server/integrations/ra-mcp/session-id.mjs';
import { createWebhookDelivery } from '../../server/integrations/ra-mcp/webhook.mjs';
import { enrollFixture } from './fixtures/hub-enrollment.mjs';

const source = 'aaaaaaaaaaaaaaaa', target = 'bbbbbbbbbbbbbbbb';
const listen = async (server, port = 0) => {
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  return server.address().port;
};
const close = server => new Promise(resolve => server.close(resolve));

// Exercise Node's TLS, HTTP, and WebSocket parsers in sandboxes that prohibit bind().
const inProcess = process.env.RA_MAILBOX_NO_LISTEN === '1';
function tlsTransport(server, ca) {
  if (!inProcess) return;
  return () => {
    const socket = peer => new Duplex({
      read() {},
      write(chunk, _encoding, done) { peer().push(Buffer.from(chunk)); done(); },
      final(done) { peer().push(null); done(); },
      destroy(error, done) { peer().push(null); done(error); },
    });
    const client = socket(() => accepted), accepted = socket(() => client);
    accepted.remoteAddress = '127.0.0.1';
    server.emit('connection', accepted);
    return connectTls({ socket: client, ca, host: '127.0.0.1' });
  };
}

function httpsRequest(url, ca, headers, body, signal, createConnection) {
  return new Promise((resolve, reject) => {
    const req = request(url, { ca, method: body === undefined ? 'GET' : 'POST', headers, signal, createConnection }, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() });
      } catch (error) { reject(error); }
    });
    req.setTimeout(5500, () => req.destroy(Error('isolated HTTPS timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

async function oauth(http, store, clientName) {
  const redirect_uri = 'http://127.0.0.1:65530/oauth-callback';
  const { client_id } = (await http('/oauth/register', { client_name: clientName, redirect_uris: [redirect_uri] })).json;
  const code_verifier = randomBytes(32).toString('base64url');
  const code_challenge = createHash('sha256').update(code_verifier).digest('base64url');
  const consentPage = await http('/oauth/authorize?' + new URLSearchParams({ client_id, redirect_uri, response_type: 'code',
    scope: 'ra:read ra:control', state: randomUUID(), code_challenge, code_challenge_method: 'S256' }));
  assert.equal(consentPage.status, 200);
  const cookie = consentPage.headers['set-cookie'][0].split(';')[0], tx = cookie.split('=')[1];
  await store.enrollment.open(store.cli, 'agent', { scope: 'control' }, client_id);
  const consent = await http('/oauth/consent', { tx }, { cookie });
  assert.equal(consent.status, 202);
  await store.decide(consent.json.request_id, true);
  const approved = await http('/oauth/status?tx=' + tx, undefined, { cookie });
  const code = new URL(approved.json.redirect).searchParams.get('code');
  const token = await http('/oauth/token', new URLSearchParams({
    grant_type: 'authorization_code', client_id, code, redirect_uri, code_verifier,
  }).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(token.status, 200);
  return { token: token.json.access_token, principal: store.grants().find(row => row.client === client_id).id };
}

test('two OAuth Agents resume offline mail and receive signed, mailbox-scoped wakeups from an isolated Hub',
  { timeout: 20000 }, async t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rd-mailbox-e2e-'));
    const cert = path.join(dir, 'cert'), key = path.join(dir, 'key');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-out', cert, '-keyout', key],
    { stdio: 'ignore' });
    const tls = { cert: readFileSync(cert), key: readFileSync(key) };
    const receiptKey = randomBytes(32), callbackSecret = 'whsec_' + receiptKey.toString('base64');
    const deliveries = [];
    let callbackError, retryNextMessage = false;
    const callback = createServer(tls, async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks);
        const { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signature,
          'x-mcp-subscription-id': subscription } = req.headers;
        assert.equal(signature, 'v1,' + createHmac('sha256', receiptKey).update(id + '.' + timestamp + '.').update(raw).digest('base64'));
        const event = JSON.parse(raw);
        if (event.type === 'verification') return res.end(JSON.stringify({ challenge: event.challenge }));
        const attempt = deliveries.filter(row => row.event.eventId === event.eventId).length + 1;
        deliveries.push({ event, subscription, id });
        res.writeHead(retryNextMessage && attempt === 1 ? 503 : 200).end();
      } catch (error) {
        callbackError = error;
        res.writeHead(400).end();
      }
    });
    const callbackPort = inProcess ? 64432 : await listen(callback);
    const delivery = createWebhookDelivery(({ url, body, headers, authorized, signal }) => {
      assert(authorized());
      assert.equal(url, 'https://callback.example.org/rd-mailbox');
      return httpsRequest('https://127.0.0.1:' + callbackPort + '/rd-mailbox', tls.cert, headers, body, signal,
        tlsTransport(callback, tls.cert));
    });

    const reservation = reservePort();
    const port = inProcess ? 64431 : await listen(reservation);
    if (!inProcess) await close(reservation);
    const issuer = 'https://127.0.0.1:' + port;
    let hub, ws, store = openHubStore(dir, { initialize: true });
    t.after(async () => {
      ws?.terminate();
      await hub?.close();
      await store.close();
      await close(callback);
      rmSync(dir, { recursive: true, force: true });
    });
    const start = async () => {
      hub = createSelfHostedHub({ issuer, dataDir: dir, store, tls, eventDelivery: delivery });
      if (!inProcess) await listen(hub.server, port);
    };
    const restart = async () => {
      await hub.close();
      await store.close();
      store = openHubStore(dir);
      await start();
    };
    const relay = hubKeyPair();
    await enrollFixture(store, 'node', source, { alias: 'sender', inbound: 'control' },
      { key: hubKeyPair().publicKey, label: 'Sender fixture' });
    await enrollFixture(store, 'node', target, { alias: 'receiver', inbound: 'control' },
      { key: relay.publicKey, label: 'Receiver fixture' });
    await start();
    const http = async (route, input, headers = {}) => {
      const response = await httpsRequest(issuer + route, tls.cert,
        { 'content-type': 'application/json', ...headers }, typeof input === 'object' ? JSON.stringify(input) : input,
        undefined, tlsTransport(hub.server, tls.cert));
      return { ...response, json: response.headers['content-type']?.includes('application/json') ? JSON.parse(response.body) : undefined };
    };
    let rpcId = 0;
    const agent = async label => {
      const auth = await oauth(http, store, label);
      const rpc = async (method, params) => {
        const response = await http('/mcp', { jsonrpc: '2.0', id: ++rpcId, method, params },
          { authorization: 'Bearer ' + auth.token, accept: 'application/json, text/event-stream' });
        assert.equal(response.status, 200);
        return response.json.error ? { rpcError: response.json.error.code } : response.json.result;
      };
      const invoke = (name, action, params) => rpc('tools/call', { name, arguments: { action, params } }).then(toolPayload);
      return { rpc, read: invoke.bind(null, 'ra_read'), write: invoke.bind(null, 'ra_control'), principal: auth.principal };
    };
    const a = await agent('Mailbox Agent A'), b = await agent('Mailbox Agent B');
    assert.notEqual(a.principal, b.principal);
    const ref = projectSessionId(target, { app: 'codex', thread_id: 'display-only-native-session', workspace: '/offline' });
    const register = async (client, name, computer_id, fields = {}) => {
      const session_key = randomBytes(32).toString('hex');
      const args = { computer_id, name, app: 'codex', session_key, client_request_id: 'register-' + name, ...fields };
      const { agent_id, identity_source } = await client.write('register_agent', args);
      assert.equal(identity_source, 'self_declared');
      return { agent_id, session_key };
    };
    const sender = await register(a, 'A', source);
    const recipient = await register(b, 'B', target, { native_session_id: ref.session_id });
    const other = await register(b, 'B-sibling', target);
    await b.write('update_agent', { ...recipient, status: 'offline', client_request_id: 'offline' });
    assert.equal((await a.read('list_agent_sessions', sender)).agents.find(row => row.agent_id === recipient.agent_id).status, 'offline');

    const send = { ...sender, to_agent_id: recipient.agent_id, body: '保密正文 offline-message', client_request_id: 'send-offline' };
    const [first, duplicate] = await Promise.all([a.write('send_agent_message', send), a.write('send_agent_message', send)]);
    assert.equal(first.state, 'stored');
    assert.deepEqual(duplicate, first);
    assert.equal((await a.write('send_agent_message', { ...send, body: 'changed' })).error, 'operation_id_conflict');
    await restart();
    const recovered = await b.write('register_agent', { session_key: recipient.session_key, client_request_id: 'recover' });
    assert.equal(recovered.agent_id, recipient.agent_id);
    assert.equal(recovered.status, 'active');

    const offered = (await b.rpc('events/list', {})).events.find(event => event.name === 'mailbox.message');
    assert.deepEqual(offered.delivery, ['webhook']);
    const subscribe = (client, box, fields = {}) => client.rpc('events/subscribe', { name: offered.name,
      arguments: { target, ...box, replay: 'retained', ...fields },
      delivery: { mode: 'webhook', url: 'https://callback.example.org/rd-mailbox', secret: callbackSecret } });
    assert.deepEqual(await subscribe(a, recipient), { rpcError: -32024 });
    assert.deepEqual(await subscribe(b, recipient, { session_key: other.session_key }), { rpcError: -32024 });
    assert.deepEqual(await subscribe(b, recipient, { target: source }), { rpcError: -32024 });
    const own = await subscribe(b, recipient);
    const sibling = await subscribe(b, other);
    assert.ok(own.id && sibling.id && own.id !== sibling.id);
    const waitFor = async condition => {
      for (let count = 0; count < 150 && !condition(); count++) await delay(20);
      assert.ifError(callbackError);
      assert(condition());
    };
    await waitFor(() => deliveries.length === 1);
    assert.equal(deliveries[0].subscription, own.id);
    assert.deepEqual(deliveries[0].event.data, { computer_id: target, agent_id: recipient.agent_id,
      message_id: first.message_id, mailbox_cursor: first.cursor });
    const persisted = readFileSync(path.join(dir, 'feedback-webhooks.json'), 'utf8');
    assert(!persisted.includes(recipient.session_key) && !persisted.includes(send.body) && !persisted.includes(ref.session_id));
    assert.equal((await a.read('read_inbox', recipient)).error, 'agent_session_not_found');
    assert.equal((await b.read('read_inbox', { ...recipient, session_key: other.session_key })).error, 'agent_session_not_found');
    const history = await b.read('read_inbox', recipient);
    assert.deepEqual(history.messages.map(row => [row.body, row.state]), [[send.body, 'stored']]);
    const receipt = { ...recipient, message_id: first.message_id };
    assert.equal((await a.write('ack_agent_message', { ...sender, message_id: first.message_id, state: 'read',
      client_request_id: 'wrong-ack' })).error, 'agent_message_not_found');
    const delivered = await b.write('ack_agent_message', { ...receipt, state: 'delivered', client_request_id: 'delivery' });
    const ack = { ...receipt, state: 'read', client_request_id: 'read' };
    const read = await b.write('ack_agent_message', ack);
    assert.equal(delivered.state, 'delivered');
    assert.equal(read.state, 'read');
    assert.equal(read.delivered_at, delivered.delivered_at);
    assert.deepEqual(await b.write('ack_agent_message', ack), read);
    assert.equal((await b.write('ack_agent_message', { ...receipt, state: 'delivered', client_request_id: 'late' })).state, 'read');
    assert.equal((await a.read('read_inbox', { ...sender, direction: 'outbox' })).messages[0].state, 'read');

    const reply = { ...recipient, body: 'Reply for A', reply_to_message_id: first.message_id, client_request_id: 'reply' };
    assert.equal((await b.write('send_agent_message', { ...reply, ...other })).error, 'agent_message_not_found');
    const response = await b.write('send_agent_message', reply);
    assert.equal(response.to_agent_id, sender.agent_id);
    assert.equal(response.reply_to_message_id, first.message_id);
    assert.deepEqual(await b.write('send_agent_message', reply), response);
    assert.equal((await a.read('read_inbox', sender)).messages[0].message_id, response.message_id);

    const nativeFrames = [];
    ws = new WebSocket(issuer.replace('https:', 'wss:') + '/adapter',
      { ca: tls.cert, createConnection: tlsTransport(hub.server, tls.cert) });
    const [challenge] = await once(ws, 'message');
    const payload = { computer_id: target, label: 'Isolated Relay', public_key: relay.publicKey,
      manifest: { platform: 'linux', root: '/offline', relay_version: 'fixture' },
      capabilities: { canonical_write: true, ra_control: ['send_message', 'submit_task'] } };
    const registered = once(ws, 'message');
    ws.on('message', raw => nativeFrames.push(JSON.parse(raw).type));
    ws.send(JSON.stringify({ type: 'identify', protocol_version: HUB_VERSION, payload,
      proof: signHubFrame('identify', JSON.parse(challenge).nonce, payload, relay.privateKey) }));
    assert.equal(JSON.parse((await registered)[0]).type, 'registered');
    assert.equal((await b.read('list_nodes', {})).nodes.find(row => row.computer_id === target).online, true);

    const before = await a.write('update_event_subscription', { op: 'subscribe', client_request_id: 'ordinary-events' });
    let settled = false;
    const waitStart = performance.now();
    const pending = b.read('read_inbox', { ...recipient, after_cursor: history.next_cursor, wait_ms: 4000 })
      .finally(() => { settled = true; });
    await delay(100);
    assert.equal(settled, false);
    const live = { ...send, client_request_id: 'send-live', body: 'live-message' };
    retryNextMessage = true;
    const stored = await a.write('send_agent_message', live);
    assert.deepEqual((await pending).messages.map(row => [row.message_id, row.state]), [[stored.message_id, 'stored']]);
    const waitMs = Math.round(performance.now() - waitStart);
    assert(waitMs < 3500);
    await waitFor(() => deliveries.filter(row => row.event.data.message_id === stored.message_id).length === 2);
    const attempts = deliveries.filter(row => row.event.data.message_id === stored.message_id);
    assert(attempts.every(row => row.id === attempts[0].id && row.subscription === own.id));
    assert.equal(deliveries.length, 3);
    assert.deepEqual(await a.write('send_agent_message', live), stored);
    assert.deepEqual((await a.read('pull_events', { id: before.id })).events, []);
    assert.deepEqual(await store.taskTargets(stored.message_id), []);
    assert(!nativeFrames.some(type => ['call', 'canonical_write', 'invoke', 'probe'].includes(type)));

    const [empty] = await Promise.all([
      b.read('read_inbox', { ...recipient, after_cursor: stored.cursor, wait_ms: 50 }),
      // In-process sockets do not keep the loop alive for the Hub's unref'ed timeout.
      delay(100),
    ]);
    assert.deepEqual(empty, { messages: [], next_cursor: stored.cursor, has_more: false });
    await restart();
    assert.equal((await b.rpc('events/status', { id: own.id })).accepted, 2);
    assert.equal((await b.rpc('events/status', { id: sibling.id })).accepted, 0);
    await delay(100);
    assert.equal(deliveries.length, 3);
    await store.setPrincipal(b.principal, { targets: [source] });
    assert.equal((await b.read('read_inbox', recipient)).error, 'agent_session_not_found');
    assert.equal((await a.write('send_agent_message', { ...send, client_request_id: 'after-revocation' })).error, 'agent_session_not_found');
    assert.deepEqual(await b.rpc('events/status', { id: own.id }), { rpcError: -32024 });
    t.diagnostic(JSON.stringify({ transport: inProcess ? 'HTTPS over in-process duplex streams' : 'loopback HTTPS',
      distinct_principals: 2, hub_restarts: 2,
      offline_message_id: first.message_id, live_message_id: stored.message_id, callback_attempts: 3,
      webhook_auth: 'challenge + HMAC verified', inbox_wait_elapsed_ms: waitMs, relay_native_dispatches: 0 }));
  });
