import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { lockedOut, recordFailure } from '../../server/http/ratelimit.mjs';
import { relayHttp } from '../../server/http/relay.mjs';
import { createMcpAuthorization } from '../../server/integrations/ra-mcp/authorization.mjs';
import { serveVideo } from '../../server/http/video.mjs';
import { attachWss, deviceLatencyMs } from '../../server/ws.mjs';

function response() {
  return { writeHead(status, headers) { this.status = status; this.headers = headers; return this; },
    end(body) { this.body = body; this.writableEnded = true; },
    destroy() { this.destroyed = true; } };
}

test('invalid HTTP target is rejected, and async errors are confined to the request', async t => {
  t.mock.method(console, 'error', () => {});
  const listener = t.mock.fn(async (_req, res, url) => {
    if (url.pathname === '/fixture-error') throw Error('internal fixture details');
    res.writeHead(204).end();
  });
  const request = relayHttp(listener);
  let res = response();
  await request({ url: '', headers: {} }, res);
  assert.equal(res.status, 400);
  assert.equal(listener.mock.callCount(), 0);

  res = response();
  await request({ url: '/fixture-error', headers: {} }, res);
  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(res.body), { error: 'request_failed' });
  res = { ...response(), headersSent: true };
  await request({ url: '/fixture-error', headers: {} }, res);
  assert(res.destroyed);
  res = response();
  await request({ url: '/', headers: {} }, res);
  assert.equal(res.status, 204);
});

test('WS upgrade parse failure and unauthenticated connection errors stay isolated', async t => {
  const server = new EventEmitter();
  const sockets = attachWss(server, { close() {}, releaseClaim() {} });
  t.after(() => new Promise(resolve => sockets.close(resolve)));
  let rejection;
  server.emit('upgrade', { url: '', headers: {} },
    { end: reply => { rejection = reply; } });
  assert.match(rejection, /^HTTP\/1\.1 400/);
  const ws = new EventEmitter();
  ws.terminate = t.mock.fn(() => ws.emit('close', 1006));
  sockets.emit('connection', ws, { headers: {} });
  ws.emit('error', Error('fixture socket error'));
  assert.equal(ws.terminate.mock.callCount(), 1);
  assert.equal(ws.closeSource, 'transport-error');
});

test('overview latency is bound to the requesting device and a live, recent socket', () => {
  const at = performance.now();
  const client = (pairedDeviceId, readyState, ms, sampledAt) => ({ pairedDeviceId, readyState, roundTrip: { ms, at: sampledAt } });
  const wss = { clients: new Set([
    client('pwa-a', 1, 5, at - 1000),
    client('pwa-a', 1, 12, at),
    client('pwa-a', 3, 1, at),
    client('pwa-b', 1, 128, at),
    client('pwa-c', 1, 36, at - 41_000),
  ]) };
  assert.equal(deviceLatencyMs(wss, 'pwa-a'), 12);
  assert.equal(deviceLatencyMs(wss, 'pwa-b'), 128);
  assert.equal(deviceLatencyMs(wss, 'pwa-c'), null);
  assert.equal(deviceLatencyMs(wss, 'unknown'), null);
});

test('empty media grant ends successfully without creating an invalid file stream', () => {
  const file = path.join(process.env.RA_MCP_TEST_ROOT, 'empty-media');
  fs.writeFileSync(file, '');
  const res = response();
  serveVideo({ method: 'GET', headers: {} }, res, { file });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-length'], 0);
  assert.equal(res.writableEnded, true);
});


test('failed public pairing attempts cannot consume the global authenticated TOTP budget', t => {
  t.mock.method(console, 'log', () => {});
  for (let attempt = 0; attempt < 22; attempt++) recordFailure('failed-entry-' + attempt);
  for (let attempt = 0; attempt < 5; attempt++) recordFailure('same-address');
  assert(lockedOut('same-address'));
  assert(!lockedOut('fresh-address', { totp: true }));
  for (let attempt = 0; attempt < 20; attempt++) recordFailure('totp-' + attempt, { totp: true });
  assert(lockedOut('fresh-address', { totp: true }));
  assert(!lockedOut('fresh-address'));
});


test('OAuth registration can reclaim unused capacity without evicting paired clients', async () => {
  const storeDir = fs.mkdtempSync(path.join(process.env.RA_MCP_TEST_ROOT, 'oauth-'));
  const file = path.join(storeDir, 'ra-mcp-oauth.json');
  const exp = Date.now() + 60000;
  fs.writeFileSync(file, JSON.stringify({
    clients: Array.from({ length: 100 }, (_, id) => ({ id: 'client-' + id, exp })),
    codes: [], tokens: [{ client: 'client-0', exp }],
  }));
  const issuer = 'http://127.0.0.1:4490';
  const auth = createMcpAuthorization(issuer, { storeDir });
  const body = { client_name: 'fixture', redirect_uris: ['https://callback.invalid/'] };
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { headers: { host: '127.0.0.1:4490' }, method: 'POST', socket: { remoteAddress: '127.0.0.1' } });
  const res = response();
  await auth.handle(req, res, new URL(issuer + '/oauth/register'));
  assert.equal(res.status, 201);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(data.clients.length, 100);
  assert(data.clients.some(row => row.id === 'client-0'));
  assert(!data.clients.some(row => row.id === 'client-1'));
});
