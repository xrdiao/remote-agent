import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';

const origin = 'https://pwa.fixture.test', otherOrigin = 'https://other.fixture.test';
const entry = origin + '/app/';
const appFile = name => new URL('../../app/js/' + name + '.js', import.meta.url);
const cliFile = new URL('../../cli/devices.mjs', import.meta.url).pathname;
const pairKeys = (curve = 'prime256v1') => new Promise((resolve, reject) => {
  crypto.generateKeyPair('ec', { namedCurve: curve }, (error, publicKey, privateKey) => {
    if (error) reject(error);
    else resolve({ publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'), privateKey });
  });
});
const sign = (key, text) => crypto.sign('sha256', Buffer.from(text), {
  key: key.privateKey, dsaEncoding: 'ieee-p1363',
}).toString('base64url');

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(tmpdir(), 'ra-headless-pairing-'));
  const data = path.join(home, '.agent-remote'), bin = path.join(home, 'bin'), guiMarker = path.join(home, 'gui-opened');
  fs.mkdirSync(data);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'google-chrome'), '#!/bin/sh\ntouch "$HOME/gui-opened"\n', { mode: 0o700 });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ appUrl: entry }), { mode: 0o600 });
  const env = { PATH: bin + path.delimiter + '/usr/bin:/bin', HOME: home, USERPROFILE: home, TMPDIR: home,
    CR_ALLOWED_ORIGINS: otherOrigin, RA_MCP_TEST_ROOT: home };
  let relay, relayed, localUrl;
  async function start() {
    relay = fork(new URL('./fixtures/pairing-relay.mjs', import.meta.url), {
      env, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    relayed = once(relay, 'exit');
    const [started] = await Promise.race([
      once(relay, 'message'),
      relayed.then(([code]) => { throw Error('pairing fixture exited: ' + code); }),
    ]);
    localUrl = started.localUrl;
  }
  async function stop() {
    if (relay.connected) relay.disconnect();
    await relayed;
  }
  const processes = [];
  t.after(async () => {
    for (const { child } of processes) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all(processes.map(row => row.closed));
    await stop();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await start();
  const request = (route, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request(localUrl + route, { method: body === undefined ? 'GET' : 'POST',
      headers: { origin, 'content-type': 'application/json', ...headers } }, res => {
      res.setEncoding('utf8');
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); } catch (error) { reject(error); } });
    });
    req.setTimeout(5000, () => req.destroy(Error('fixture HTTP timeout')));
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  async function command(message) {
    const reply = once(relay, 'message');
    relay.send(message);
    return (await reply)[0];
  }
  function cli(args, { display = ':123', command = 'pair' } = {}) {
    const child = spawn(process.execPath, [cliFile, command, ...args], {
      env: { ...env, ...(display && { DISPLAY: display }) }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
    const closed = once(child, 'close').then(([code]) => ({ code, output }));
    processes.push({ child, closed });
    const outputMatch = async (pattern, count = 1) => {
      for (let attempt = 0; attempt < 250; attempt++) {
        const matches = [...output.matchAll(new RegExp(pattern.source, 'g'))];
        if (matches.length >= count) return matches[count - 1];
        if (child.exitCode !== null) break;
        await delay(20);
      }
      assert.fail('pair CLI did not print expected result: ' + output);
    };
    return { child, closed, outputMatch };
  }
  const locator = async cli => JSON.parse(Buffer.from((await cli.outputMatch(/#enroll=([A-Za-z0-9_-]+)/))[1], 'base64url'));
  const apply = async (key, name = 'Synthetic phone') => {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const row = await request('/api/enrollment/request', { name, public_key: key.publicKey, code_challenge: challenge });
    return { ...row, verifier, challenge };
  };
  const status = (row, from = origin) => request('/api/enrollment/status', { id: row.body.id, secret: row.body.secret }, { origin: from });
  const claim = (row, { id, code }, key, { from = origin, totp, verifier = row.verifier } = {}) => {
    const signature = sign(key, JSON.stringify(['ra-entry-enrollment-v3', id, from, row.body.id, code, row.challenge]));
    return request('/api/enrollment/token', {
      id: row.body.id, secret: row.body.secret, code, code_verifier: verifier, signature, totp,
    }, { origin: from });
  };
  const registered = () => fs.existsSync(path.join(data, 'devices.json'))
    ? JSON.parse(fs.readFileSync(path.join(data, 'devices.json'), 'utf8')) : [];
  return { request, command, cli, locator, apply, status, claim, data, registered, guiMarker,
    async restart() { await stop(); await start(); } };
}

function signedRequest(key, id, token, route, data) {
  const ts = Date.now(), nonce = crypto.randomBytes(16).toString('base64url');
  const body = data === undefined ? undefined : crypto.createHash('sha256').update(JSON.stringify(data)).digest('base64url');
  const signature = sign(key, [body ? 'ra-entry-v2' : 'ra-entry-v1', id, token,
    (body ? 'POST ' : 'GET ') + route, ts, nonce, ...(body ? [body] : [])].join('\n'));
  return { authorization: 'Bearer ' + token, 'x-ra-proof': Buffer.from(JSON.stringify({ ts, nonce, body, signature })).toString('base64url') };
}
const signedGet = signedRequest;

test('headless approval prints the applicant, requires a decision, and cancels pending requests on Ctrl+C', { timeout: 18000 }, async t => {
  const f = await fixture(t), key = await pairKeys(), cli = f.cli(['--headless']);
  const locator = await f.locator(cli);
  assert.deepEqual(Object.keys(locator).sort(), ['id', 'relay']);
  assert.equal((await f.request('/api/pair', { code: 'old', publicKey: key.publicKey })).status, 410);
  const denied = await f.apply(key, 'Phone declined');
  assert.equal(denied.status, 202);
  assert.equal(denied.body.headless, true);
  assert.equal(denied.body.key, undefined);
  assert.equal((await f.status(denied)).body.code, undefined);
  await cli.outputMatch(new RegExp('设备：Phone declined\n入口：' + origin + '\n验证码：' + denied.body.code));
  await cli.outputMatch(/\[y\/N\]/);
  cli.child.stdin.write('n\n');
  await cli.outputMatch(/已拒绝入口/);
  assert.equal((await f.status(denied)).body.state, 'denied');

  const approved = await f.apply(key, 'Phone approved');
  await cli.outputMatch(/\[y\/N\]/, 2);
  cli.child.stdin.write('y\n');
  await cli.outputMatch(/已批准入口/);
  const status = (await f.status(approved)).body;
  assert.equal(status.state, 'approved');
  assert.equal(status.token, undefined);
  assert.equal((await f.claim(approved, { ...locator, code: status.code }, key)).status, 200);

  const canceled = await f.apply(key, 'Phone pending');
  await cli.outputMatch(/\[y\/N\]/, 3);
  cli.child.kill('SIGINT');
  assert.equal((await cli.closed).code, 130);
  assert.equal((await f.status(canceled)).status, 401);
  assert.equal((await f.apply(key)).status, 401);
  assert.equal(f.registered().length, 1);
  assert.equal(fs.existsSync(f.guiMarker), false);
});

test('one-request window requires explicit approval and closes to competing requests', { timeout: 12000 }, async t => {
  const f = await fixture(t), key = await pairKeys();
  assert.equal((await f.cli(['--once-auto']).closed).code, 1);
  const cli = f.cli(['--once'], { display: '' });
  const locator = await f.locator(cli);
  const attempts = await Promise.all([f.apply(key, 'First'), f.apply(key, 'Second')]);
  await cli.outputMatch(/\[y\/N\]/);
  assert.equal(f.registered().length, 0);
  cli.child.stdin.write('y\n');
  assert.equal((await cli.closed).code, 0);
  const statuses = await Promise.all(attempts.map(row => f.status(row)));
  const selected = statuses.findIndex(row => row.body.state === 'approved');
  assert(selected >= 0);
  assert.equal(statuses[1 - selected].status, 401);
  assert.equal((await f.claim(attempts[selected], { ...locator, code: statuses[selected].body.code }, key)).status, 200);
  assert.equal(f.registered().length, 1);
  assert.equal(fs.existsSync(path.join(f.data, 'pairing.json')), false);
});

test('Linux without a display requires manual approval and closes the window on EOF', {
  timeout: 12000, skip: process.platform !== 'linux',
}, async t => {
  const f = await fixture(t), key = await pairKeys(), cli = f.cli([], { display: '' });
  await f.locator(cli);
  const submitted = await f.apply(key);
  await cli.outputMatch(/\[y\/N\]/);
  assert.equal((await f.status(submitted)).body.state, 'pending');
  cli.child.stdin.end();
  assert.equal((await cli.closed).code, 0);
  assert.equal((await f.status(submitted)).status, 401);
  assert.equal(fs.existsSync(f.guiMarker), false);
});

async function approveDesktop(f, key, name) {
  const batch = await f.command({ action: 'desktop', appBase: entry });
  const locator = JSON.parse(Buffer.from(new URLSearchParams(new URL(batch.link).hash.slice(1)).get('enroll'), 'base64url'));
  const headers = { authorization: 'Approval ' + batch.approval };
  const row = await f.apply(key, name);
  assert.equal(row.status, 202);
  assert.equal(row.body.headless, undefined);
  assert.equal((await f.status(row)).body.state, 'pending');
  const selection = { id: row.body.id, code: row.body.code };
  assert.equal((await f.request('/api/approval/decide', { selections: [selection], approve: true }, headers)).status, 200);
  assert.equal((await f.request('/api/approval/close', {}, headers)).status, 200);
  const status = await f.status(row);
  assert.equal(status.body.state, 'approved');
  return { row, payload: { ...locator, code: status.body.code } };
}

test('approved desktop requests survive window close until one key-bound exchange', async t => {
  const f = await fixture(t), key = await pairKeys();
  const { row, payload } = await approveDesktop(f, key);
  assert.equal(f.registered().length, 0);
  assert.equal((await f.claim(row, payload, key)).status, 200);
  assert.equal((await f.claim(row, payload, key)).status, 401);
});

test('trust-key binds the request, and redemption requires the same key, origin and verifier', { timeout: 12000 }, async t => {
  const f = await fixture(t), key = await pairKeys(), wrong = await pairKeys(), otherCurve = await pairKeys('secp384r1');
  for (const invalid of ['bad%key', otherCurve.publicKey])
    assert.equal((await f.cli(['--trust-key', invalid]).closed).code, 1);
  const cli = f.cli(['--headless', '--once', '--trust-key', key.publicKey]);
  const locator = await f.locator(cli);
  assert.equal((await f.apply(wrong)).status, 401);
  const row = await f.apply(key, 'Fixture entry');
  assert.equal(row.status, 202);
  await cli.outputMatch(/\[y\/N\]/);
  cli.child.stdin.write('y\n');
  const done = await cli.closed;
  const payload = { ...locator, code: (await f.status(row)).body.code };
  assert.equal((await f.claim(row, payload, key, { from: otherOrigin })).status, 401);
  assert.equal((await f.claim(row, payload, wrong)).status, 401);
  assert.equal((await f.claim(row, payload, key, { verifier: 'v'.repeat(43) })).status, 401);
  const redeemed = await f.claim(row, payload, key);
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
  const { token, id, device } = redeemed.body;
  const [registered] = f.registered();
  assert.equal(registered.id, device);
  assert.equal(registered.name, 'Fixture entry');
  assert.equal(registered.publicKey, key.publicKey);
  assert.equal(registered.origin, origin);
  assert(registered.verifiedAt > 0);
  assert.equal(done.output.includes(token), false);
  const headers = signingKey => signedGet(signingKey, id, token, '/api/me');
  assert.equal((await f.request('/api/me', undefined, { authorization: 'Bearer ' + token })).body.paired, false);
  assert.equal((await f.request('/api/me', undefined, headers(wrong))).body.paired, false);
  const proof = headers(key);
  assert.equal((await f.request('/api/me', undefined, proof)).body.device, device);
  assert.equal((await f.request('/api/me', undefined, proof)).body.paired, false);
  assert.equal((await f.cli([device], { command: 'remove' }).closed).code, 0);
  assert.equal((await f.request('/api/me', undefined, headers(key))).body.paired, false);
});

test('an approved request stays out of device lists until redemption and preserves existing identities', async t => {
  const f = await fixture(t), key = await pairKeys(), owner = await pairKeys();
  const { row, payload } = await approveDesktop(f, key, 'New entry');
  assert.deepEqual(await f.command({ action: 'list-devices' }), []);
  const active = await f.command({ action: 'add-device', name: 'Active entry', publicKey: owner.publicKey });
  await f.command({ action: 'rename-device', id: active.device.id, name: 'Renamed entry' });
  const legacy = f.registered()[0];
  const cli = await f.cli([], { command: 'list' }).closed;
  assert.match(cli.output, /Renamed entry/);
  assert.doesNotMatch(cli.output, /New entry/);
  const api = await f.request('/api/devices', undefined, signedGet(owner, payload.id, active.token, '/api/devices'));
  assert.deepEqual(api.body.devices.map(row => row.id), [active.device.id]);
  assert.equal((await f.claim(row, payload, key)).status, 200);
  assert.deepEqual(f.registered().find(saved => saved.id === legacy.id), legacy);
});

test('old PIN state, expired windows and pending key import records confer no new authority', async t => {
  const f = await fixture(t), key = await pairKeys(), active = await f.command({ action: 'add-device', name: 'Active', publicKey: key.publicKey });
  const original = f.registered()[0];
  fs.writeFileSync(path.join(f.data, 'pairing.json'), JSON.stringify({ hash: 'old', expires: Date.now() + 60000 }));
  const old = { ...original, id: 'fedcba98', name: 'Unredeemed', keyImport: { expires: Date.now() + 60000 } };
  const bearer = 'retired-synthetic-bearer', legacy = { id: 'a1b2c3d4',
    tokenHash: crypto.createHash('sha256').update(bearer).digest('hex') };
  fs.writeFileSync(path.join(f.data, 'devices.json'), JSON.stringify([original, old, legacy]));
  assert.equal((await f.apply(key)).status, 401);
  assert.equal((await f.request('/api/entries/import-key', { code: 'old' })).status, 410);
  const batch = await f.command({ action: 'desktop', appBase: entry });
  const row = await f.apply(key);
  const file = path.join(f.data, 'pairing.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), expires: Date.now() - 1 }));
  assert.equal((await f.status(row)).status, 401);
  assert.equal((await f.request('/api/approval/requests', undefined, { authorization: 'Approval ' + batch.approval })).status, 401);
  assert.deepEqual(await f.command({ action: 'list-devices' }), [{ id: active.device.id, name: 'Active' }]);
  const enrolled = await approveDesktop(f, await pairKeys());
  await f.command({ action: 'add-device', name: 'Other current entry', publicKey: key.publicKey });
  assert.equal((await f.request('/api/me', undefined, signedGet(key, enrolled.payload.id, bearer, '/api/me'))).body.paired, false);
  assert.deepEqual(f.registered().slice(0, 3), [original, old, legacy]);
});

test('an online invitation needs its original approver and cannot redeem after revocation', async t => {
  const f = await fixture(t), ownerKey = await pairKeys(), otherKey = await pairKeys(), applicant = await pairKeys();
  const enrolled = await approveDesktop(f, ownerKey);
  const { body: owner } = await f.claim(enrolled.row, enrolled.payload, ownerKey);
  const other = await f.command({ action: 'add-device', name: 'Other approving key', publicKey: otherKey.publicKey });
  const signed = (route, data, key = ownerKey, token = owner.token) =>
    f.request(route, data, signedRequest(key, owner.id, token, route, data));
  const groupId = f.registered().find(device => device.id === owner.device).groupId;
  const invitation = await signed('/api/entries/invite', { groupId, base: entry });
  assert.equal(invitation.status, 200, JSON.stringify(invitation.body));
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const request = { invitation: invitation.body.invitation, public_key: applicant.publicKey, code_challenge: challenge };
  const row = { ...await f.request('/api/enrollment/request', request), verifier, challenge };
  assert.equal(row.status, 202);
  assert.equal((await f.request('/api/enrollment/request', request)).status, 401);
  const decision = { id: row.body.id, code: row.body.code, approve: true };
  assert.equal((await signed('/api/entries/decide', decision, otherKey, other.token)).status, 409);
  assert.equal((await signed('/api/entries/decide', decision)).status, 200);
  const { body: { code } } = await f.status(row);
  assert(code);
  assert.equal((await f.cli([owner.device], { command: 'remove' }).closed).code, 0);
  assert.equal((await f.claim(row, { id: owner.id, code }, applicant)).status, 401);
  assert.deepEqual(f.registered().map(device => device.id), [other.device.id]);
});

test('a restarted Relay retains registered keys and requires a new approval for unredeemed requests', async t => {
  const f = await fixture(t), existingKey = await pairKeys(), pendingKey = await pairKeys();
  const enrolled = await approveDesktop(f, existingKey);
  const { body: active } = await f.claim(enrolled.row, enrolled.payload, existingKey);
  const pending = await approveDesktop(f, pendingKey);
  assert.equal(f.registered().length, 1);
  await f.restart();
  assert.equal((await f.claim(pending.row, pending.payload, pendingKey)).status, 401);
  assert.equal((await f.request('/api/me', undefined, signedGet(existingKey, active.id, active.token, '/api/me'))).body.device, active.device);
  assert.equal(f.registered().length, 1);
});

test('enrollment still requires TOTP at exchange and concurrent reuse only succeeds once', async t => {
  const f = await fixture(t), key = await pairKeys();
  const { row, payload } = await approveDesktop(f, key);
  await f.command({ action: 'totp', secret: 'JBSWY3DPEHPK3PXP' });
  assert.equal((await f.claim(row, payload, key)).body.needTotp, true);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const hmac = crypto.createHmac('sha1', Buffer.from('48656c6c6f21deadbeef', 'hex')).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 15;
  const totp = String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
  const attempts = await Promise.all([f.claim(row, payload, key, { totp }), f.claim(row, payload, key, { totp })]);
  assert.deepEqual(attempts.map(item => item.status).sort(), [200, 401]);
  assert.equal(f.registered().length, 1);
});

test('PWA validates the public locator and exchanges the approved code with a signed request body', async () => {
  const key = crypto.randomBytes(32).toString('base64url');
  const id = crypto.createHash('sha256').update(Buffer.from(key, 'base64url')).digest('hex').slice(0, 16);
  const locator = Buffer.from(JSON.stringify({ id, relay: 'https://relay.fixture.test' })).toString('base64url');
  const token = 't'.repeat(43), device = '1234abcd', calls = [], values = new Map();
  const context = vm.createContext({
    URL, URLSearchParams, TextDecoder, atob, AbortController, AbortSignal, crypto: crypto.webcrypto, locator,
    window: { addEventListener() {} }, location: new URL(entry), mobileHubRows: [], mergeHubComputers: list => list,
    sessionStorage: { getItem: () => null, removeItem() {}, setItem() {} },
    store: { get: key => values.get(key), set: (key, value) => values.set(key, value) },
    gate() {}, navigator: { userAgent: '' }, inApp: false, entryHeaders: async () => ({}),
    authB64: v => Buffer.from(v).toString('base64url'),
    entryBodyDigest: async (_, text) => crypto.createHash('sha256').update(text).digest('base64url'),
    entryKey: async () => ({ publicKey: 'fixture-key' }),
    signEntry: async message => { calls.push(['sign', JSON.parse(message)]); return 'signature'; },
    fetch: async (url, options) => {
      calls.push(['http', url, JSON.parse(options.body)]);
      const body = url.endsWith('/request') ? { id: 'request', secret: 'proof', code: '123456' }
        : url.endsWith('/status') ? { state: 'approved', code: 'approved' } : { token, key, id, device, name: 'Fixture' };
      return { ok: true, json: async () => body };
    },
    setTimeout, clearTimeout, connect() { calls.push(['connect']); },
  });
  vm.runInContext(fs.readFileSync(appFile('net'), 'utf8'), context);
  assert.equal(vm.runInContext("parsePair('#pair=legacy.value')", context), null);
  await vm.runInContext("pending = parsePair('#enroll=' + locator); joinEntryRequest()", context);
  assert.deepEqual(calls.map(value => value[0]), ['http', 'http', 'sign', 'http', 'connect']);
  assert.deepEqual(calls[2][1].slice(0, 5), ['ra-entry-enrollment-v3', id, origin, 'request', 'approved']);
  assert.equal(calls[3][1], 'https://relay.fixture.test/api/enrollment/token');
  assert.equal(calls[3][2].signature, 'signature');
  assert.equal(calls[3][2].code_verifier.length, 43);
  assert.equal(JSON.parse(values.get('computers'))[0].token, token);
});

test('copying an entry key reports failures on the open pairing gate, and feedback outside the gate stays in status', async () => {
  let handleClick, open = true, closed = 0;
  const notices = [], gateMsg = {};
  const nodes = {
    sheet: { addEventListener: (type, callback) => { if (type === 'click') handleClick = callback; } },
    gate: { classList: { contains: name => name === 'open' && open } },
    gateMsg,
  };
  const noop = () => {};
  const context = vm.createContext({
    $: id => nodes[id], navigator: {}, document: { addEventListener: noop }, window: { addEventListener: noop },
    store: { get: () => null }, resumeComputerConnections: noop, suspendComputerConnections: noop,
    entryKey: async () => { throw Error('入口密钥读取失败'); }, copyText: noop,
    status: (...args) => notices.push(args), sheetKind: 'gate-menu', closeSheet: () => { closed++; },
  });
  vm.runInContext(fs.readFileSync(appFile('notify'), 'utf8'), context);
  const click = { target: { closest: () => ({ dataset: { act: 'copyEntryKey' }, querySelector: noop }) } };
  await handleClick(click);
  assert.deepEqual(gateMsg, { textContent: '入口密钥读取失败', className: 'err' });
  assert.equal(closed, 1);
  assert.deepEqual(notices, [['入口密钥读取失败', false]]);

  open = false;
  context.entryKey = async () => ({ publicKey: 'fixture-key' });
  context.copyText = async () => { throw Error('剪贴板不可用'); };
  await handleClick(click);
  assert.deepEqual(notices.at(-1), ['剪贴板不可用', false]);
  assert.equal(gateMsg.textContent, '入口密钥读取失败');
  assert.equal(closed, 1);
});
