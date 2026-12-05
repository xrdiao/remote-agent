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
  const relay = fork(new URL('./fixtures/pairing-relay.mjs', import.meta.url), {
    env, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const relayed = once(relay, 'exit');
  const processes = [];
  t.after(async () => {
    for (const { child } of processes) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all(processes.map(row => row.closed));
    if (relay.connected) relay.disconnect();
    await relayed;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const [{ localUrl }] = await Promise.race([
    once(relay, 'message'),
    relayed.then(([code]) => { throw Error('pairing fixture exited: ' + code); }),
  ]);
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
  const pairingCode = async cli => (await cli.outputMatch(/手动配对码：([a-f0-9]{16})\.([A-Za-z0-9_-]{22})/)).slice(1);
  const apply = (code, key, name = 'Synthetic phone', totp) => request('/api/pair', { code, name, publicKey: key.publicKey, totp });
  const status = row => request('/api/entries/status', { id: row.id, secret: row.secret });
  const registered = () => JSON.parse(fs.readFileSync(path.join(data, 'devices.json'), 'utf8'));
  return { request, command, cli, pairingCode, apply, status, data, registered, guiMarker };
}

test('headless approval prints the applicant, rejects with n, approves with y and cancels pending requests on Ctrl+C', { timeout: 18000 }, async t => {
  const f = await fixture(t), key = await pairKeys(), cli = f.cli(['--headless']);
  const [, code] = await f.pairingCode(cli);
  const denied = await f.apply(code, key, 'Phone declined');
  assert.equal(denied.status, 202);
  assert.equal(denied.body.headless, true);
  await cli.outputMatch(/#pair=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}/);
  await cli.outputMatch(/(?:█|▀|▄)/);
  await cli.outputMatch(new RegExp('设备：Phone declined\\n入口：' + origin + '\\n验证码：' + denied.body.code));
  await cli.outputMatch(/\[y\/N\]/);
  cli.child.stdin.write('n\n');
  await cli.outputMatch(/已拒绝入口/);
  assert.equal((await f.status(denied.body)).body.state, 'denied');

  const approved = await f.apply(code, key, 'Phone approved');
  await cli.outputMatch(/\[y\/N\]/, 2);
  cli.child.stdin.write('y\n');
  await cli.outputMatch(/已批准入口/);
  assert.equal((await f.status(approved.body)).body.state, 'approved');

  const canceled = await f.apply(code, key, 'Phone pending');
  await cli.outputMatch(/\[y\/N\]/, 3);
  cli.child.kill('SIGINT');
  assert.equal((await cli.closed).code, 130);
  assert.equal((await f.status(canceled.body)).status, 401);
  assert.equal((await f.apply(code, key)).status, 401);
  assert.equal(f.registered().length, 1);
  assert.equal(fs.existsSync(f.guiMarker), false);
});

test('once-auto approves at most one applicant, immediately revokes the code and works without a display', { timeout: 12000 }, async t => {
  const f = await fixture(t), key = await pairKeys();
  const cli = f.cli(['--once-auto'], { display: '' });
  const [, code] = await f.pairingCode(cli);
  const attempts = await Promise.all([f.apply(code, key, 'First'), f.apply(code, key, 'Second')]);
  const done = await cli.closed;
  assert.equal(done.code, 0, done.output);
  assert.doesNotMatch(done.output, /\[y\/N\]/);
  const statuses = await Promise.all(attempts.filter(row => row.status === 202).map(row => f.status(row.body)));
  assert.equal(statuses.filter(row => row.body.state === 'approved').length, 1);
  assert.equal(statuses.filter(row => row.body.state === 'pending').length, 0);
  assert.equal(f.registered().length, 1);
  assert.equal(fs.existsSync(path.join(f.data, 'pairing.json')), false);
  assert.equal((await f.apply(code, key)).status, 401);
  assert.equal(fs.existsSync(f.guiMarker), false);
});

test('Linux with no display falls back to manual terminal approval without opting into automatic approval', {
  timeout: 12000, skip: process.platform !== 'linux',
}, async t => {
  const f = await fixture(t), key = await pairKeys(), cli = f.cli([], { display: '' });
  const [, code] = await f.pairingCode(cli);
  const submitted = await f.apply(code, key);
  await cli.outputMatch(/\[y\/N\]/);
  assert.equal((await f.status(submitted.body)).body.state, 'pending');
  cli.child.stdin.end();
  assert.equal((await cli.closed).code, 0);
  assert.equal((await f.status(submitted.body)).status, 401);
  assert.equal(fs.existsSync(f.guiMarker), false);
});

test('desktop batches still require approval and preserve approved results after closing the window', { timeout: 12000 }, async t => {
  const f = await fixture(t), key = await pairKeys();
  const batch = await f.command({ action: 'desktop', appBase: entry });
  const headers = { authorization: 'Approval ' + batch.approval };
  const request = await f.apply(batch.pairingCode.split('.')[1], key);
  assert.equal(request.status, 202);
  assert.equal(request.body.headless, undefined);
  assert.equal((await f.status(request.body)).body.state, 'pending');
  const selection = { id: request.body.id, code: request.body.code };
  assert.equal((await f.request('/api/approval/decide', { selections: [selection], approve: true }, headers)).status, 200);
  assert.equal((await f.request('/api/approval/close', {}, headers)).status, 200);
  assert.equal((await f.status(request.body)).body.state, 'approved');
});

function importPayload(output) {
  const code = /RA-IMPORT\.([A-Za-z0-9_-]+)/.exec(output)?.[1];
  assert(code, output);
  return JSON.parse(Buffer.from(code, 'base64url'));
}

function claim(f, payload, key, { from = origin, totp } = {}) {
  const signature = sign(key, JSON.stringify(['ra-entry-import-v1', payload.id, from, payload.code]));
  return f.request('/api/entries/import-key', { code: payload.code, signature, totp }, { origin: from });
}

function signedGet(key, id, token, route) {
  const ts = Date.now(), nonce = crypto.randomBytes(16).toString('base64url');
  const signature = sign(key, ['ra-entry-v1', id, token, 'GET ' + route, ts, nonce].join('\n'));
  return { authorization: 'Bearer ' + token, 'x-ra-proof': Buffer.from(JSON.stringify({ ts, nonce, signature })).toString('base64url') };
}

test('trust-key rejects invalid keys, binds redemption to the key and origin, and authenticates signed device requests', { timeout: 12000 }, async t => {
  const f = await fixture(t), key = await pairKeys(), wrong = await pairKeys(), otherCurve = await pairKeys('secp384r1');
  for (const invalid of ['bad%key', otherCurve.publicKey]) {
    const done = await f.cli(['--trust-key', invalid, '--name', 'Invalid']).closed;
    assert.equal(done.code, 1, done.output);
    assert.doesNotMatch(done.output, /RA-IMPORT\./);
  }
  assert.equal(fs.existsSync(path.join(f.data, 'devices.json')), false);
  const issued = await f.cli(['--trust-key', key.publicKey, '--name', 'Fixture entry']).closed;
  assert.equal(issued.code, 0, issued.output);
  const payload = importPayload(issued.output);
  const [registered] = f.registered();
  assert.equal(registered.name, 'Fixture entry');
  assert.equal(registered.publicKey, key.publicKey);
  assert.equal(registered.origin, origin);
  assert(registered.verifiedAt > 0);
  assert.equal(payload.token, undefined);
  assert.equal((await claim(f, payload, key, { from: otherOrigin })).status, 401);
  assert.equal((await claim(f, payload, wrong)).status, 401);
  const redeemed = await claim(f, payload, key);
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
  const { token, id, device } = redeemed.body;
  assert.equal(device, registered.id);
  assert.equal(issued.output.includes(token), false);
  assert.equal(f.registered()[0].keyImport, undefined);
  assert.equal((await claim(f, payload, key)).status, 401);
  const headers = signingKey => signedGet(signingKey, id, token, '/api/me');
  assert.equal((await f.request('/api/me', undefined, { authorization: 'Bearer ' + token })).body.paired, false);
  assert.equal((await f.request('/api/me', undefined, headers(wrong))).body.paired, false);
  const proof = headers(key);
  assert.equal((await f.request('/api/me', undefined, proof)).body.device, device);
  assert.equal((await f.request('/api/me', undefined, proof)).body.paired, false);
  assert.equal((await f.cli([device], { command: 'remove' }).closed).code, 0);
  assert.equal((await f.request('/api/me', undefined, headers(key))).body.paired, false);
  assert.equal(fs.existsSync(f.guiMarker), false);
});

test('device lists hide an unredeemed entry, and other devices can be added and updated before it is redeemed', { timeout: 12000 }, async t => {
  const f = await fixture(t), key = await pairKeys(), owner = await pairKeys();
  const issued = await f.cli(['--trust-key', key.publicKey, '--name', 'Pending import']).closed;
  const payload = importPayload(issued.output);
  const [pending] = f.registered();
  assert.deepEqual(await f.command({ action: 'list-devices' }), []);
  assert(pending.keyImport);

  const active = await f.command({ action: 'add-device', name: 'Active entry', publicKey: owner.publicKey });
  await f.command({ action: 'rename-device', id: active.device.id, name: 'Renamed entry' });
  assert.deepEqual(f.registered().find(row => row.id === pending.id), pending);
  const cli = await f.cli([], { command: 'list' }).closed;
  assert.equal(cli.code, 0);
  assert.match(cli.output, /Renamed entry/);
  assert.doesNotMatch(cli.output, /Pending import/);
  const api = await f.request('/api/devices', undefined, signedGet(owner, payload.id, active.token, '/api/devices'));
  assert.equal(api.status, 200);
  assert.deepEqual(api.body.devices.map(row => row.id), [active.device.id]);

  const redeemed = await claim(f, payload, key);
  assert.equal(redeemed.status, 200);
  assert.equal(redeemed.body.device, pending.id);
  assert.deepEqual(await f.command({ action: 'list-devices' }), [
    { id: pending.id, name: 'Pending import' }, { id: active.device.id, name: 'Renamed entry' },
  ]);
});

test('expired imports stay hidden until a later successful device write clears only the expired records', { timeout: 12000 }, async t => {
  const f = await fixture(t), key = await pairKeys();
  const owner = await f.command({ action: 'add-device', name: 'Active entry', publicKey: key.publicKey });
  const expired = importPayload((await f.cli(['--trust-key', key.publicKey, '--name', 'Expired import']).closed).output);
  await f.cli(['--trust-key', key.publicKey, '--name', 'Ready to import']).closed;
  const records = f.registered();
  records.find(row => row.name === 'Expired import').keyImport.expires = Date.now() - 1;
  fs.writeFileSync(path.join(f.data, 'devices.json'), JSON.stringify(records), { mode: 0o600 });

  assert.deepEqual(await f.command({ action: 'list-devices' }), [{ id: owner.device.id, name: 'Active entry' }]);
  assert.equal((await claim(f, expired, key)).status, 401);
  assert.equal(f.registered().length, 3);
  await f.command({ action: 'rename-device', id: owner.device.id, name: 'Renamed entry' });
  assert.deepEqual(f.registered().map(row => row.name), ['Renamed entry', 'Ready to import']);
  assert(f.registered()[1].keyImport);
});

test('pretrusted entry still needs current TOTP, and a later import can only be consumed once', { timeout: 12000 }, async t => {
  const f = await fixture(t), key = await pairKeys();
  const issued = await f.cli(['--trust-key', key.publicKey]).closed;
  // Standard Base32 encoding of the fixture secret below.
  await f.command({ action: 'totp', secret: 'JBSWY3DPEHPK3PXP' });
  const payload = importPayload(issued.output);
  assert.equal((await claim(f, payload, key)).body.needTotp, true);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const hmac = crypto.createHmac('sha1', Buffer.from('48656c6c6f21deadbeef', 'hex')).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 15;
  const totp = String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
  const attempts = await Promise.all([claim(f, payload, key, { totp }), claim(f, payload, key, { totp })]);
  assert.deepEqual(attempts.map(row => row.status).sort(), [200, 401]);
  assert.equal(f.registered().length, 1);
});

test('PWA imports in place with the original entry signature and does not send the device token in a URL', async () => {
  const key = crypto.randomBytes(32).toString('base64url');
  const id = crypto.createHash('sha256').update(Buffer.from(key, 'base64url')).digest('hex').slice(0, 16);
  const payload = { id, code: 'c'.repeat(43), relay: 'https://relay.fixture.test', entry };
  const token = 't'.repeat(43), device = '1234abcd', calls = [], values = new Map();
  const context = vm.createContext({
    URL, URLSearchParams, TextDecoder, atob, AbortSignal, crypto: crypto.webcrypto, payload,
    window: { addEventListener() {} }, location: new URL(entry), mobileHubRows: [], mergeHubComputers: list => list,
    sessionStorage: { getItem: () => null, removeItem() {} }, store: { get: key => values.get(key), set: (key, value) => values.set(key, value) },
    gate(options) { calls.push(['gate', options.msg]); },
    signEntry: async message => { calls.push(['sign', JSON.parse(message)]); return 'signature'; },
    fetch: async (url, options) => {
      calls.push(['http', url, JSON.parse(options.body)]);
      return { ok: true, json: async () => ({ token, key, id, device, name: 'Fixture' }) };
    },
    connect: () => calls.push(['connect']),
  });
  vm.runInContext(fs.readFileSync(appFile('net'), 'utf8'), context);
  const importCode = value => 'RA-IMPORT.' + Buffer.from(JSON.stringify(value)).toString('base64url');
  context.input = importCode({ ...payload, entry: otherOrigin + '/' });
  await vm.runInContext('pastePair(input)', context);
  assert.match(calls.pop()[1], /同一 RA 入口/);
  assert.equal(calls.length, 0);
  context.input = importCode(payload);
  await vm.runInContext('pastePair(input)', context);
  assert.deepEqual(calls[1], ['sign', ['ra-entry-import-v1', id, origin, payload.code]]);
  assert.deepEqual(calls[2], ['http', payload.relay + '/api/entries/import-key', { code: payload.code, signature: 'signature' }]);
  assert.deepEqual(calls[3], ['connect']);
  assert.equal(JSON.parse(values.get('computers'))[0].token, token);
  assert.equal(JSON.parse(values.get('computers'))[0].discovery, entry + 'url.json');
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
