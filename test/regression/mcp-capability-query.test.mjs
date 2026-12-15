import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addDevice } from '../../lib/auth.mjs';
import { agentDefinitions, taskCatalogAgentIds } from '../../server/agents/definitions.mjs';
import { compatibilitySnapshot } from '../../server/drivers/compatibility.mjs';
import { createNativeTaskRoutes } from '../../server/core/native-apps.mjs';
import { createRemoteMcpServer } from '../../server/integrations/ra-mcp/server.mjs';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
assert(path.basename(home).startsWith('.test-'));
const { device } = addDevice('MCP query fixture');

function provider(app, probeRuntime) {
  return [app, { name: agentDefinitions[app].name, definition: agentDefinitions[app], task: { probeRuntime } }];
}

function catalog(app, context, count) {
  const actions = {
    create_task: { status: 'supported', available: true, reason: '' },
    create_session: { status: 'supported', available: true, reason: '' },
    send: { status: 'supported', available: true, reason: '' },
    archive: { status: 'supported', available: true, reason: 'native_interface_present' },
    approve: { status: 'unsupported', available: false, reason: 'native_interface_missing' },
  };
  const refs = Array.from({ length: count }, (_, i) => ({
    app, windowId: 'window', threadId: 'thread-' + i, projectPath: '/fixture/project',
    transportId: agentDefinitions[app].task.createTransport,
    session: { title: 'Fixture conversation ' + i, busy: i % 3 === 0 },
  })).filter(row => context.allowSession({ threadId: row.threadId }));
  return { app, state: 'ready', operations: actions, sessions: refs, observedAt: 1,
    compatibility: [compatibilitySnapshot(app, agentDefinitions[app].task.createTransport, { actions })] };
}

test('capability views retain scoped observations and expose a smaller default payload', async t => {
  const seen = [];
  const registry = Object.fromEntries(taskCatalogAgentIds.map(app => provider(app, context => {
    seen.push(app);
    return catalog(app, context, 36);
  })));
  const { discoverNativeApps } = createNativeTaskRoutes(() => registry);
  const allow = row => row.threadId !== 'thread-17';
  const query = (only, options) => discoverNativeApps(device, allow, undefined, only, options);
  const summary = await query(undefined, { view: 'summary', includeSessions: false });
  assert.deepEqual(seen.splice(0), taskCatalogAgentIds);
  assert.equal(summary.ready, true);
  assert.equal(summary.partial, false);
  assert.equal(summary.apps.codex.session_count, 35);
  assert.equal(summary.apps.codex.sendable_session_count, 23);
  for (const app of Object.values(summary.apps)) {
    for (const key of ['sessions', 'limited', 'compatibility', 'actions', 'effective_actions'])
      assert.equal(Object.hasOwn(app, key), false, key);
  }
  assert.equal(Object.hasOwn(summary, 'sessions'), false);
  const detail = await query(['codex'], { view: 'detail', includeSessions: false });
  assert.deepEqual(seen.splice(0), ['codex']);
  assert.deepEqual(Object.keys(detail.apps), ['codex']);
  assert.equal(detail.apps.codex.compatibility.transports[0].transport, 'codex:app-server');
  assert.equal(detail.apps.codex.actions.approve.status, 'unsupported');
  assert.deepEqual(detail.apps.codex.effective_actions.approve,
    { supported: false, available: false, status: 'unsupported', reason: 'native_interface_missing' });
  assert.deepEqual(detail.apps.codex.effective_actions.question,
    { supported: true, available: null, status: 'unobserved', reason: 'native_interface_not_observed' });
  assert.equal(Object.hasOwn(detail.apps.codex, 'sessions'), false);
  const detailWithSessions = await query(['codex'], { view: 'detail', includeSessions: true });
  assert.equal(detailWithSessions.apps.codex.sessions.length, 35);
  assert.equal(detailWithSessions.sessions.length, 23);
  assert(!detailWithSessions.apps.codex.sessions.some(row => row.thread_id === 'thread-17'));
  const all = await query(undefined, { view: 'detail', includeSessions: true });
  assert.equal(all.apps.agy.static_capabilities.archiveSession, false);
  assert.equal(all.apps.agy.effective_actions.archive.available, true);
  const summaryWithSessions = await query(['codex'], { view: 'summary', includeSessions: true });
  assert.deepEqual(summaryWithSessions.apps.codex.sessions, detailWithSessions.apps.codex.sessions);
  assert(!Object.hasOwn(summaryWithSessions.apps.codex, 'compatibility'));
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const oldFields = ({ session_count, sendable_session_count, static_capabilities, effective_actions, ...row }) =>
    ({ ...row, static_capabilities });
  const { partial, apps, ...top } = all;
  const legacy = { ...top, apps: Object.fromEntries(Object.entries(apps).map(([app, row]) => [app, oldFields(row)])) };
  t.diagnostic(JSON.stringify({ fixture_apps: taskCatalogAgentIds.length, authorized_sessions_per_app: 35,
    prior_full_payload_bytes: bytes(legacy), summary_payload_bytes: bytes(summary),
    single_app_detail_payload_bytes: bytes(detail), single_app_detail_with_sessions_bytes: bytes(detailWithSessions) }));
  assert(bytes(summary) < bytes(legacy) / 4);
});

test('runtime readiness and local capability limitations use separate fields', async () => {
  const registry = Object.fromEntries([
    ...['codex', 'cursor', 'devin'].map(app => provider(app, context => ({
      ...catalog(app, context, 0), reason: 'native_catalog_not_ready',
      legacy: { available: true, can_create_task: true, limitations: ['native_catalog_not_ready'] },
    }))),
    provider('agy', context => ({ ...catalog('agy', context, 0), state: 'unavailable',
      reason: 'native_binary_missing', legacy: { available: false, can_create_task: false,
        limitations: ['native_catalog_not_ready'] } })),
  ]);
  const { discoverNativeApps } = createNativeTaskRoutes(() => registry);
  for (const view of ['summary', 'detail']) {
    const { apps } = await discoverNativeApps(device, () => true, undefined, undefined, { view });
    for (const app of ['codex', 'cursor', 'devin']) {
      assert.equal(apps[app].available, true);
      assert.equal(apps[app].can_create_task, true);
      assert.equal(apps[app].runtime_availability.state, 'ready');
      assert.equal(apps[app].runtime_availability.reason, undefined);
      assert.deepEqual(apps[app].limitations, ['native_catalog_not_ready']);
    }
    assert.equal(apps.agy.available, false);
    assert.equal(apps.agy.can_create_task, false);
    assert.equal(apps.agy.runtime_availability.reason, 'native_binary_missing');
    assert.deepEqual(apps.agy.limitations, ['native_catalog_not_ready']);
  }
});

test('failed and slow probes are isolated and caller cancellation stops waiting', async () => {
  const probes = [];
  const deps = { validDevice: async () => true, nativeInfo: async () => ({}), snapshot: async (_id, app) => {
    probes.push(app);
    if (app === 'devin') return new Promise(() => {});
    return { sessions: [] };
  } };
  const desktop = app => async context => {
    await context.legacyCatalog();
    return catalog(app, context, 0);
  };
  const registry = Object.fromEntries([
    provider('codex', desktop('codex')),
    provider('cursor', () => { throw Error('/private/native/socket'); }),
    provider('devin', desktop('devin')),
  ]);
  const { discoverNativeApps } = createNativeTaskRoutes(() => registry);
  const anchor = setTimeout(() => {}, 1000);
  try {
    const result = await discoverNativeApps(device, () => true, deps, undefined, { timeoutMs: 25 });
    assert.deepEqual(probes, ['codex', 'devin']);
    assert.equal(result.ready, true);
    assert.equal(result.partial, true);
    assert.equal(result.apps.codex.service_available, true);
    for (const [app, suffix] of [['cursor', 'failed'], ['devin', 'timeout']]) {
      assert.deepEqual(result.apps[app].runtime_availability, { state: 'unknown', reason: 'native_capability_probe_' + suffix });
      assert.equal(result.apps[app].session_count, null);
      assert.equal(result.apps[app].effective_actions.send.status, 'unobserved');
    }
    const stop = new AbortController();
    const pending = discoverNativeApps(device, () => true, deps, ['devin'], { signal: stop.signal });
    stop.abort(Error('fixture-cancelled'));
    await assert.rejects(pending, /fixture-cancelled/);
  } finally { clearTimeout(anchor); }
});

test('MCP HTTP returns command presentation data and original output as JSON and structured content',
  { skip: process.platform === 'win32' }, async t => {
    const issuer = 'http://fixture.local';
    const auth = { issuer, token(req) {
      const scope = { 'Bearer read': 'ra:read', 'Bearer control': 'ra:read ra:control' }[req.headers.authorization];
      return scope && { device, scope, client: 'mcp-query-fixture' };
    } };
    const mcp = createRemoteMcpServer(issuer, { auth, diagnostics: false, events: null });
    const http = createServer((req, res) => void mcp.handle(req, res, new URL(req.url, issuer)));
    const socketPath = path.join(home, 'query.sock');
    await new Promise((resolve, reject) => http.listen(socketPath, resolve).once('error', reject));
    t.after(() => { mcp.close(); return new Promise(resolve => http.close(resolve)); });

    let id = 0;
    const rpc = (method, params, token = 'control') => new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: '2.0', method, params, id: ++id });
      const headers = { host: 'fixture.local', accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        ...(token && { authorization: 'Bearer ' + token }) };
      const req = request({ socketPath, path: '/mcp', method: 'POST', headers }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => {
          try { assert.equal(res.statusCode, 200); resolve(JSON.parse(text)); } catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end(body);
    });
    async function result(...args) {
      const reply = await rpc(...args);
      assert(!reply.error, JSON.stringify(reply));
      return reply.result;
    }
    const call = (name, action, params, token) => result('tools/call', { name, arguments: { action, params } }, token);
    const init = await result('initialize', { protocolVersion: '2025-11-25',
      clientInfo: { name: 'fixture', version: '1' }, capabilities: {} });
    assert.deepEqual(init.capabilities, { tools: {} });
    const { tools } = await result('tools/list', {});
    assert.deepEqual(tools.map(tool => tool.name), ['rd_read', 'rd_control']);
    assert(tools.every(tool => !tool._meta.ui));
    assert.deepEqual((await result('tools/list', {}, 'read')).tools.map(tool => tool.name), ['rd_read']);

    for (const [input, code] of [[{ detail: 'wide' }, 'invalid_detail'], [{ app: 'bogus' }, 'invalid_app'],
      [{ include_sessions: 'true' }, 'invalid_include_sessions']]) {
      const invalid = await call('ra_read', 'list_app_capabilities', input);
      assert.equal(invalid.isError, false);
      assert.equal(toolPayload(invalid).error, code);
    }
    const description = await call('ra_read', 'describe', { action: 'list_app_capabilities', detail: true }, 'read');
    assert.equal(toolPayload(description).inputSchema.properties.detail.default, false);
    const summary = await call('ra_read', 'list_app_capabilities', {}, 'read');
    assert.equal(summary.isError, false);
    assert.equal(Object.hasOwn(summary, 'structuredContent'), false);
    assert(!Object.hasOwn(toolPayload(summary), 'sessions'));
    const brief = toolPayload(summary);
    assert.equal(Object.keys(brief.apps).length + (brief.unavailable_agent_count ?? 0), taskCatalogAgentIds.length);
    assert(Object.values(brief.apps).every(row => row.available !== false || row.session_count > 0));
    const detailed = await call('ra_read', 'list_app_capabilities', { detail: true, include_sessions: true }, 'read');
    const single = await call('ra_read', 'list_app_capabilities', { app: 'opencode', detail: true }, 'read');
    assert.equal(single.isError, false);
    assert.deepEqual(Object.keys(toolPayload(single).apps), ['opencode']);
    assert(!Object.hasOwn(toolPayload(single).apps.opencode, 'sessions'));
    const wireBytes = packet => Buffer.byteLength(JSON.stringify(packet));
    const before = toolPayload(detailed);
    assert.deepEqual(Object.keys(before.apps), taskCatalogAgentIds);
    const selected = toolPayload(await call('ra_read', 'list_app_capabilities', { app: 'opencode' }, 'read'));
    assert.deepEqual(Object.keys(selected.apps), ['opencode']);
    const { apps, partial, ...base } = before;
    const old = { ...base, apps: Object.fromEntries(Object.entries(apps).map(([app, row]) => {
      const { session_count, sendable_session_count, effective_actions, ...legacy } = row;
      return [app, legacy];
    })) };
    const baseline = { content: [{ type: 'text', text: JSON.stringify(old) }], isError: false };
    t.diagnostic(JSON.stringify({ reconstructed_legacy_wire_bytes: wireBytes(baseline), summary_wire_bytes: wireBytes(summary),
      detail_with_sessions_wire_bytes: wireBytes(detailed), single_app_detail_wire_bytes: wireBytes(single) }));

    const args = { cwd: home, command: "printf '<b>literal</b>'; printf problem >&2; exit 7", client_request_id: 'command-view' };
    const denied = await call('ra_control', 'run_command', args, 'read');
    assert.equal(denied.isError, true);
    assert(denied._meta['mcp/www_authenticate']);
    const packet = await call('ra_control', 'run_command', args);
    const receipt = toolPayload(packet);
    assert.equal(Object.hasOwn(packet, 'structuredContent'), false);
    assert.equal(packet.isError, false);
    assert.equal(receipt.result.exit_code, 7);
    assert.equal(receipt.result.stdout, '<b>literal</b>');
    assert.equal(receipt.result.stderr, 'problem');
    assert.equal(receipt.result.stdout_truncated, false);
    assert.equal(receipt.result.stderr_truncated, false);
    assert.equal(Object.hasOwn(receipt, 'command_summary'), false);
    const readBack = await call('ra_read', 'operation_status', { operation_id: receipt.operation_id }, 'read');
    assert.deepEqual(toolPayload(readBack).result, receipt.result);
    const conflict = await call('ra_control', 'run_command', { ...args, command: 'exit 0' });
    assert.equal(conflict.isError, false);
    assert.equal(toolPayload(conflict).error, 'operation_id_conflict');
    assert.equal(toolPayload(conflict).operation_id, receipt.operation_id);

    assert.equal(Object.hasOwn(toolPayload(conflict), 'command_summary'), false);
    const timed = await call('ra_control', 'run_command', { cwd: home, command: "printf 'started'; sleep 5", timeout_ms: 150, client_request_id: 'command-timeout' });
    const timedReceipt = toolPayload(timed);
    assert.equal(timed.isError, false);
    assert.equal(timedReceipt.result.stdout, 'started');
    const { timed_out, exit_code, stdout_truncated, stderr_truncated } = timedReceipt.result;
    assert.deepEqual({ timed_out, exit_code, stdout_truncated, stderr_truncated },
      { timed_out: true, exit_code: null, stdout_truncated: false, stderr_truncated: false });
  });
