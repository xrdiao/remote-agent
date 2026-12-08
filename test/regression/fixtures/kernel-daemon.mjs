import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const home = process.env.RA_MCP_TEST_ROOT;
assert.equal(home, homedir());
assert(path.basename(home).startsWith('.test-'));
export const data = path.join(home, '.agent-remote');
export const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
export const device = 'fixture-device', client = 'kernel-fixture-client';
export const token = randomUUID().replaceAll('-', '');
export const hash = value => createHash('sha256').update(value).digest('hex');

export function seed(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const bytes = JSON.stringify(row);
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return bytes;
}

export async function portOnLoopback() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

export function localHttp(port, route, payload, bearer, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method: payload === undefined ? 'GET' : 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        ...(bearer && { authorization: 'Bearer ' + bearer }), ...headers } }, async response => {
      try {
        const chunks = [];
        for await (const bytes of response) chunks.push(bytes);
        const body = Buffer.concat(chunks).toString();
        resolve({ code: response.statusCode, headers: response.headers,
          body: response.headers['content-type']?.includes('application/json') ? JSON.parse(body) : body });
      } catch (error) { reject(error); }
    });
    req.setTimeout(4500, () => req.destroy(Error('fixture HTTP timeout')));
    req.once('error', reject);
    req.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
}

export function launch(t, port, { nativePort = 1, credentials = true, root = home, enabledDrivers } = {}) {
  const origin = 'http://127.0.0.1:' + port;
  if (credentials) {
    seed(path.join(root, '.agent-remote', 'devices.json'), [
      { id: device, groupId: device, name: 'Kernel fixture', publicKey: 'fixture', verifiedAt: Date.now() },
    ]);
    const exp = Date.now() + 300000;
    const owner = { device, client, scope: 'ra:read ra:control', version: 2, aud: origin + '/mcp', exp };
    seed(path.join(root, '.agent-remote', 'ra-mcp-oauth.json'), { clients: [{ id: client, exp }], codes: [],
      tokens: [{ ...owner, kind: 'access', hash: hash(token) }, { ...owner, kind: 'refresh', hash: hash(token + ':refresh') }] });
  }
  const child = spawn(process.execPath, [path.join(process.env.CANDIDATE, 'server/daemon.mjs')], {
    cwd: process.env.CANDIDATE, env: { ...process.env,
      ...(enabledDrivers !== undefined && { RA_DRIVERS: enabledDrivers }),
      HOME: root, USERPROFILE: root, RA_MCP_TEST_ROOT: root, HOST: '127.0.0.1',
      PORT: String(port), RA_MCP_PUBLIC_URL: origin, CDP_URL: 'http://127.0.0.1:1', CURSOR_CDP_URL: 'http://127.0.0.1:1',
      CODEX_CDP_URL: 'http://127.0.0.1:1', DEVIN_CDP_URL: 'http://127.0.0.1:1', OPENCODE_URL: 'http://127.0.0.1:' + nativePort },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  async function stop(signal = 'SIGTERM') {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    return exited;
  }
  t.after(() => stop());
  const http = (route, body, bearer = token, headers) => localHttp(port, route, body, bearer, headers);
  return { child, port, stop, exited, log: () => log, http,
    async ready() {
      const end = Date.now() + 7000;
      while (Date.now() < end && child.exitCode === null && child.signalCode === null) {
        try { if ((await http('/url.json')).body?.self) return; } catch {}
        await delay(15);
      }
      assert.fail(log || 'kernel did not listen');
    },
    async mcp(action, params, tool = 'ra_read', bearer = token) {
      const response = await http('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: tool, arguments: { action, params } } }, bearer);
      assert.equal(response.code, 200, JSON.stringify(response.body));
      assert(response.body.result, JSON.stringify(response.body));
      return JSON.parse(response.body.result.content[0].text);
    },
  };
}
