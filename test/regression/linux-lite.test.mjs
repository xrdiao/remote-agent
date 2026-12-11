import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const isLinux = process.platform === 'linux';
async function fixture(t) {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'ra-linux-lite-'));
  const work = path.join(home, 'work');
  await fs.mkdir(work);
  const e = http.createServer();
  e.listen(0, '127.0.0.1');
  await once(e, 'listening');
  const { port } = e.address();
  await new Promise(resolve => e.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const env = { PATH: '/usr/bin:/bin', HOME: home, USERPROFILE: home, RA_MCP_TEST_ROOT: work,
    RA_MCP_PUBLIC_URL: origin, PORT: String(port), RA_RUST_CORE_BIN: process.env.RA_RUST_CORE_BIN };
  let child, exited;
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
  }
  t.after(async () => {
    try { if (child) await stop(); }
    finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  const rq = (route, { body, headers, method } = {}) => new Promise((resolve, reject) => {
    const req = http.request(origin + route, { method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        resolve({ code: res.statusCode, headers: res.headers,
          value: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(raw) : raw });
      });
    });
    req.on('error', reject);
    req.setTimeout(4000, () => req.destroy(Error('fixture request timed out')));
    req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
  });
  async function start() {
    child = spawn(process.execPath, ['server/linux-lite.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    exited = once(child, 'exit');
    let logs = '';
    child.stdout.on('data', data => { logs += data; });
    child.stderr.on('data', data => { logs += data; });
    const deadline = Date.now() + 10000;
    while (true) {
      try { if ((await rq('/url.json')).code === 200) return; } catch {}
      assert(Date.now() < deadline && child.exitCode === null, logs);
      await delay(20);
    }
  }
  await start();

  async function pair(scope) {
    const pairing = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
      "import { createPairing } from './lib/auth.mjs'; console.log(JSON.stringify(createPairing(process.env.RA_MCP_PUBLIC_URL, { headless: true })));"],
    { env, encoding: 'utf8' }));
    const redirect_uri = 'http://127.0.0.1:65530/oauth-callback';
    const reg = await rq('/oauth/register', { body: { client_name: 'isolated Linux Lite', redirect_uris: [redirect_uri] } });
    assert.equal(reg.code, 201);
    const { client_id } = reg.value;
    const code_verifier = randomBytes(32).toString('base64url');
    const code_challenge = createHash('sha256').update(code_verifier).digest('base64url');
    const request = await rq('/oauth/authorize?' + new URLSearchParams({ client_id, redirect_uri, response_type: 'code',
      scope, code_challenge, code_challenge_method: 'S256', state: 'isolated-state' }));
    assert.equal(request.code, 200);
    const cookie = request.headers['set-cookie'][0].split(';')[0], tx = cookie.split('=')[1];
    assert.equal((await rq('/oauth/pair', { headers: { cookie }, body: { code: 'legacy', tx } })).code, 404);
    assert.equal((await rq('/oauth/consent', { headers: { cookie }, body: { tx } })).code, 202);
    const approval = { authorization: 'Approval ' + pairing.approval };
    const pending = await rq('/api/approval/requests', { headers: approval });
    const [{ id, code }] = pending.value.requests;
    assert.equal((await rq('/api/approval/decide', { headers: approval,
      body: { selections: [{ id, code }], approve: true } })).code, 200);
    const status = await rq('/oauth/status?tx=' + encodeURIComponent(tx), { headers: { cookie } });
    const authorizationCode = new URL(status.value.redirect).searchParams.get('code');
    const exchange = fields => rq('/oauth/token', { headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString() });
    const form = { grant_type: 'authorization_code', client_id, redirect_uri, code_verifier, code: authorizationCode };
    assert.equal((await exchange({ ...form, client_id: 'unregistered' })).code, 401);
    const different = await rq('/oauth/register', { body: { client_name: 'unrelated isolated client', redirect_uris: [redirect_uri] } });
    assert.equal(different.code, 201);
    assert.equal((await exchange({ ...form, client_id: different.value.client_id })).value.error, 'invalid_grant');
    assert.equal((await exchange({ ...form, code_verifier: 'x'.repeat(43) })).value.error, 'invalid_grant');
    assert.equal((await exchange({ ...form, resource: 'https://wrong.fixture/mcp' })).value.error, 'invalid_target');
    const uses = await Promise.all([exchange(form), exchange(form)]);
    assert.deepEqual(uses.map(row => row.code).sort(), [200, 400]);
    const token = uses.find(row => row.code === 200).value;
    const refresh = { grant_type: 'refresh_token', client_id, refresh_token: token.refresh_token };
    assert.equal((await exchange({ ...refresh, resource: 'https://wrong.fixture/mcp' })).value.error, 'invalid_target');
    const rotated = await Promise.all([exchange(refresh), exchange(refresh)]);
    assert.deepEqual(rotated.map(row => row.code).sort(), [200, 400]);
    return rotated.find(row => row.code === 200).value.access_token;
  }
  async function rpc(method, params, token) {
    const headers = { accept: 'application/json, text/event-stream',
      ...(token && { authorization: 'Bearer ' + token }) };
    const response = await rq('/mcp', { headers, body: { jsonrpc: '2.0', id: 1, method, ...(params && { params }) } });
    assert.equal(response.code, 200, JSON.stringify(response.value));
    assert(response.value.result, JSON.stringify(response.value));
    return response.value.result;
  }
  async function call(action, params = {}, token, name = 'ra_read') {
    const result = await rpc('tools/call', { name, arguments: { action, params } }, token);
    return { ...result, payload: result.structuredContent || JSON.parse(result.content[0].text) };
  }
  return { rq, rpc, pair, call, home, work, async restart() { await stop(); await start(); },
    revoke(id) { execFileSync(process.execPath, ['cli/devices.mjs', 'remove', id], { env }); } };
}

test('Linux Lite serves the reduced catalog and the original authenticated host operations', { skip: !isLinux }, async t => {
  const { rq, rpc, pair, call, home, work, restart, revoke } = await fixture(t);
  const token = await pair('ra:read ra:control');
  const { tools } = await rpc('tools/list', undefined, token);
  const [read, control] = tools.map(tool => tool.inputSchema.properties.action.enum);
  assert(read.includes('operation_status') && read.includes('grep_files'));
  assert(control.includes('transfer_file') && control.includes('run_command'));
  assert(!control.includes('submit_task') && !read.includes('list_sessions') && !read.includes('list_event_subscriptions'));
  assert.equal((await rq('/')).code, 404);
  assert.equal((await rq('/api/overview')).code, 404);
  assert.equal((await rq('/api/hub')).code, 401);
  const unavailable = (await call('submit_task', {}, token, 'ra_control')).payload;
  assert.equal(unavailable.error, 'unsupported_tool_action');
  assert.equal(unavailable.next_call, undefined);

  const readOnly = await pair('ra:read');
  const unauthorized = await rpc('tools/call', { name: 'ra_control',
    arguments: { action: 'run_command', params: { cwd: '.', command: 'true', client_request_id: 'not-authorized' } } }, readOnly);
  assert.equal(unauthorized.isError, true);
  assert.match(unauthorized._meta['mcp/www_authenticate'][0], /insufficient_scope/);
  const deniedCommand = await rq('/api/command', { headers: { authorization: 'Bearer ' + readOnly },
    body: { v: 1, action: 'run_command', params: { cwd: '.', command: 'true', client_request_id: 'not-authorized' } } });
  assert.equal(deniedCommand.value.error, 'scope_required');
  const wrongHost = await rq('/api/command', { headers: { authorization: 'Bearer ' + token, host: 'other.fixture.invalid' },
    body: { v: 1, action: 'list_nodes' } });
  assert.equal(wrongHost.code, 401);

  const write = { path: 'sample.txt', content: 'isolated file\n', client_request_id: 'file-create' };
  assert.equal((await call('create_file', write, token, 'ra_control')).payload.state, 'SUCCEEDED');
  const file = await call('read_file', { path: 'sample.txt' }, readOnly);
  assert.equal(file.payload.text, write.content);
  const save = { path: 'sample.txt', content: 'updated test file\n', expected_sha256: file.payload.sha256, client_request_id: 'file-save' };
  assert.equal((await call('save_file', save, token, 'ra_control')).payload.state, 'SUCCEEDED');
  assert.equal(await fs.readFile(path.join(work, write.path), 'utf8'), save.content);
  const command = { cwd: '.', command: "printf 'once\\n' >> command.log", client_request_id: 'command-once' };
  const first = (await call('run_command', command, token, 'ra_control')).payload;
  assert.equal(first.state, 'SUCCEEDED');
  assert.equal((await call('run_command', command, token, 'ra_control')).payload.operation_id, first.operation_id);
  assert.equal(await fs.readFile(path.join(work, 'command.log'), 'utf8'), 'once\n');
  const receipt = await call('operation_status', { action: 'run_command', client_request_id: command.client_request_id }, token);
  assert.equal(receipt.payload.operation_id, first.operation_id);
  assert.equal((await call('operation_status', { operation_id: first.operation_id }, readOnly)).payload.error, 'operation_not_found');
  assert.equal((await call('run_command', { ...command, command: 'true' }, token, 'ra_control')).payload.error, 'operation_id_conflict');

  await restart();
  const headers = { authorization: 'Bearer ' + token };
  const readback = await rq('/api/command', { headers, body: { v: 1, action: 'operation_status',
    params: { action: 'run_command', client_request_id: command.client_request_id } } });
  assert.equal(readback.value.operation_id, first.operation_id);
  const replay = await rq('/api/command', { headers, body: { v: 1, action: 'run_command', params: command } });
  assert.equal(replay.value.operation_id, first.operation_id);
  assert.equal(await fs.readFile(path.join(work, 'command.log'), 'utf8'), 'once\n');
  assert.equal(first.device_id, undefined);
  const audit = (await call('operation_status', { operation_id: first.operation_id, detail: true }, token)).payload;
  assert.equal(audit.operation_id, first.operation_id);
  assert(audit.device_id);
  revoke(audit.device_id);
  assert.equal((await rq('/api/command', { headers, body: { v: 1, action: 'operation_status',
    params: { operation_id: first.operation_id } } })).code, 401);

  const data = path.join(home, '.agent-remote');
  await assert.rejects(fs.stat(path.join(data, 'ra-kernel.sock')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(data, 'ra-core-v1.sqlite')), { code: 'ENOENT' });
});
