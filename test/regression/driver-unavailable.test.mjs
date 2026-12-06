import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { agentDefinitions } from '../../server/agents/definitions.mjs';
import { AgyRuntime } from '../../server/drivers/agy/state.mjs';
import { agyError } from '../../server/drivers/agy/client.mjs';
import { createAgyTaskAdapter } from '../../server/drivers/agy/task.mjs';
import { ClaudeState } from '../../server/drivers/claude/state.mjs';
import { CodexState } from '../../server/drivers/codex/app-server/state.mjs';
import { codexBinary } from '../../server/drivers/codex/app-server/client.mjs';
import { discoverCursorWindows } from '../../server/drivers/cursor/discovery.mjs';
import { discoverDevinWindows } from '../../server/drivers/devin/discovery.mjs';
import { DevinAcpRuntime } from '../../server/drivers/devin/acp/state.mjs';
import { acpError } from '../../server/drivers/devin/acp/client.mjs';
import { OpenCodeState } from '../../server/drivers/opencode/state.mjs';

const home = os.homedir();
assert(path.basename(home).startsWith('.test-'));
async function repeat(check) {
  for (let attempt = 0; attempt < 4; attempt++) await check();
}
function logCalls(t) {
  const loggers = ['log', 'warn', 'error'].map(method => t.mock.method(console, method, () => {}));
  return () => loggers.reduce((total, log) => total + log.mock.callCount(), 0);
}

test('a missing Codex launcher is quiet and each App Server account timeout episode logs once', async t => {
  const logs = logCalls(t);
  const emptyHome = path.join(home, 'no-codex');
  await repeat(async () => assert.rejects(codexBinary({ env: {}, home: emptyHome }), /未找到 Codex 后台程序/));
  assert.equal(logs(), 0);
  let available = false;
  const client = Object.assign(new EventEmitter(), {
    ready: true, generation: 1, pending: new Map(), async connect() {},
    async request(method) {
      assert.equal(method, 'account/read');
      if (available) return { account: { type: 'chatgpt' } };
      throw Object.assign(Error('fixture timeout'), { code: 'CODEX_RPC_TIMEOUT' });
    },
  });
  const state = new CodexState({ client, file: null });
  const timedOut = () => assert.rejects(state.account(), { code: 'CODEX_RPC_TIMEOUT' });
  await repeat(timedOut);
  assert.equal(logs(), 1);
  available = true;
  assert.equal((await state.account()).account.type, 'chatgpt');
  available = false;
  await repeat(timedOut);
  assert.equal(logs(), 2);
  client.generation++;
  await repeat(timedOut);
  assert.equal(logs(), 3);
});

test('uninstalled or logged-out Claude keeps an explicit read-only reason across repeated probes', async t => {
  const logs = logCalls(t);
  const missing = new ClaudeState({ loadSdk: async () => ({ reason: 'claude_sdk_missing' }) });
  await repeat(async () => assert.equal((await missing.probe()).reason, 'claude_sdk_missing'));
  assert.equal(logs(), 0);

  const readAuth = t.mock.fn(async () => ({ state: 'unavailable', error: 'Not logged in · Please run /login' }));
  const denied = new ClaudeState({
    loadSdk: async () => ({ sdk: { query: () => assert.fail('probe must not start a query'), listSessions() {},
      getSessionInfo() {}, getSessionMessages() {}, renameSession() {} }, version: '0.3.334', bundledCliVersion: '2.1.334' }),
    executable: async () => ({ pathToClaudeCodeExecutable: path.join(home, 'fixture-claude'), protected: true }),
    readVersion: async () => '2.1.334', readAuth, now: () => 10_000,
  });
  await repeat(async () => assert.deepEqual((await denied.probe()).auth, { state: 'unavailable', error: 'Not logged in · Please run /login' }));
  assert.equal(readAuth.mock.callCount(), 1);
  assert.equal(logs(), 0);
});

test('closed legacy Cursor and Devin windows, and an offline OpenCode service, report quietly', async t => {
  const logs = logCalls(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json([]));
  const options = app => ({ app, url: app === 'cursor' ? 'http://127.0.0.1:1' : 'http://127.0.0.1:3' });
  const code = new OpenCodeState({ url: 'http://127.0.0.1:2', async health() { throw Error('fixture unavailable'); } });
  const report = [];
  await repeat(async () => {
    const result = await Promise.all([
      discoverCursorWindows(options('cursor'), report),
      discoverDevinWindows(options('devin'), report),
      code.discover(report),
    ]);
    assert.deepEqual(result, [[], [], []]);
  });
  assert.equal(fetch.mock.callCount(), 8);
  assert.equal(report.length, 12);
  assert(report.filter(row => row.app === 'opencode').every(row => row.error === 'fixture unavailable'));
  assert(report.every(row => row.windows === 0));
  assert.equal(logs(), 0);
});

test('unavailable Devin ACP throttles startup and reports native authentication failure without logging', async t => {
  const logs = logCalls(t);
  const connect = t.mock.fn(async () => { throw acpError('temporarily_unavailable', 'devin_acp_executable_unavailable'); });
  const missing = new DevinAcpRuntime({ connect });
  await repeat(async () => assert.deepEqual(await missing.probe(),
    { available: false, reason: 'devin_acp_executable_unavailable' }));
  assert.equal(connect.mock.callCount(), 1);
  const client = Object.assign(new EventEmitter(), { authenticationRequired: false,
    async call(method) {
      assert.equal(method, 'session/list');
      this.authenticationRequired = true;
      throw acpError('definitely_not_applied', 'devin_acp_authentication_required');
    },
    close() { this.closed = true; this.emit('disconnect'); },
  });
  const denied = new DevinAcpRuntime({ connect: async () => client });
  await assert.rejects(denied.list(home), { code: 'devin_acp_authentication_required' });
  await repeat(async () => assert.deepEqual(await denied.probe(),
    { available: false, reason: 'devin_acp_authentication_required' }));
  assert.equal(logs(), 0);
});

test('unavailable Antigravity remains quiet, retains protection and leaves the unified list usable', async t => {
  const logs = logCalls(t);
  const missingConnect = t.mock.fn(async () => { throw agyError('temporarily_unavailable', 'agy_cli_unavailable'); });
  const missing = new AgyRuntime({ connect: missingConnect });
  await repeat(async () => assert.equal((await missing.probe()).reason, 'agy_cli_unavailable'));
  assert.equal(missingConnect.mock.callCount(), 1);

  const client = Object.assign(new EventEmitter(), { protected: true, authRequired: true,
    info: { protocolVersion: 1, agentInfo: { version: '1.5.23' }, agentCapabilities: {} },
    close() { this.closed = true; this.emit('disconnect'); },
  });
  const connect = t.mock.fn(async () => client);
  const signedOut = new AgyRuntime({ connect });
  await repeat(async () => {
    const state = await signedOut.probe();
    assert.equal(state.available, false);
    assert.equal(state.reason, 'agy_authentication_failed');
    assert.equal(state.protected, true);
  });
  assert.equal(connect.mock.callCount(), 1);

  const adapter = createAgyTaskAdapter(agentDefinitions.agy, { runtime: signedOut, allowWorkspace: () => true });
  const access = { device: 'fixture-device', auth: { scope: 'ra:control ra:read' } };
  assert.deepEqual(await adapter.listSessions(access), { sessions: [] });
  assert.deepEqual(await adapter.listSessions(access, { routing: { project: { root: home } } }), {
    sessions: [], route: { reason: 'native_transport_unavailable', native_reason: 'agy_authentication_failed' },
  });
  assert.equal(logs(), 0);
});
