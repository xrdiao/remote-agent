import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readTaskDiagnostics, withTaskDiagnostic } from '../../server/agent/task-diagnostics.mjs';
import { AgyClient } from '../../server/drivers/agy/client.mjs';
import { GrokAcpClient } from '../../server/drivers/cursor/acp/client.mjs';
import { DevinAcpClient } from '../../server/drivers/devin/acp/client.mjs';
import { DevinAcpRuntime } from '../../server/drivers/devin/acp/state.mjs';

assert(path.basename(os.homedir()).startsWith('.test-'));
const device = 'fixture-owner';
const raw = 'Authorization: Bearer ghp_test_value SECRET_TOKEN qtext /home/private-path';
const launcher = path.join(os.homedir(), 'wrapper-secret-name');
const childSource = `
  const { createInterface } = require('node:readline');
  const send = data => process.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...data }) + '\\n');
  const secret = ${JSON.stringify(raw)};
  let lists = 0;
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line);
    const behavior = process.argv[1];
    if (method === 'initialize') {
      if (behavior === 'handshake') {
        process.stderr.write(secret + '\\n');
        return setTimeout(() => send({ id, error:{ code:-32602, message:secret } }), 30);
      }
      return send({ id, result:{ protocolVersion:1, agentInfo:{ name:'affogato', version:'3.4.5' },
        agentCapabilities:{ loadSession:true, sessionCapabilities:{ list:{}, close:{} } },
        authMethods:[{ id:'grok.com' }] } });
    }
    if (method === 'session/list') {
      if (++lists === 1 && behavior === 'recover') return send({ id, error:{ code:-32000, message:'not logged in' } });
      return send({ id, result:{ sessions:[] } });
    }
    if (method === 'session/archive') return send({ id, error:{ code:-32601, message:secret } });
    if (method === 'session/set_config_option') return send({ id, result:{ configOptions:[] } });
    if (method === 'session/load') return send({ id, error:{ code:-32015, message:secret } });
    if (method === 'session/prompt') {
      process.stderr.write('permission denied ' + secret + '\\n');
      setTimeout(() => process.exit(17), 30);
    }
  });
`;
const events = id => readTaskDiagnostics(device, { task_id: id }).traces.flatMap(trace => trace.events)
  .filter(row => row.phase === 'native_acp');
const trace = app => ({ source:'mcp', app, device, taskId:randomUUID() });
const fixture = (behavior, version) => ({
  executable: () => ({ file: launcher, protected:true, ...(version && { version }) }),
  spawnProcess(file, _args, options) {
    assert.equal(file, launcher);
    return spawn(process.execPath, ['-e', childSource, behavior], options);
  },
  requestMs: 2000,
});

test('ACP records launch identity and normal close, with distinct CLI and handshake versions', async () => {
  const owner = trace('cursor');
  const client = await GrokAcpClient.connect(fixture('ok', '2.0.9'));
  try {
    assert.equal(client.identity().cli_version, '2.0.9');
    assert.equal(client.identity().version_source, 'version_command');
    assert.equal(client.identity().acp_agent_version, '3.4.5');
    assert.equal(client.identity().executable, 'configured launcher');
    assert.match(client.identity().executable_id, /^[0-9a-f]{16}$/);
    const closed = once(client.child, 'close');
    withTaskDiagnostic(owner, () => client.close());
    await closed;
    const entries = events(owner.taskId);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].acp.stage, 'close');
    assert.equal(entries[0].acp.outcome, 'closed');
    assert(Number.isInteger(entries[0].acp.exit_code) || entries[0].acp.signal);
    assert(!JSON.stringify(entries).includes(launcher));
  } finally { client.close(); }
});

test('ACP load errors and nonzero prompt exit remain distinct and attach to the original task', async () => {
  const abandoned = trace('devin'), loading = trace('devin'), prompting = trace('devin');
  const client = await withTaskDiagnostic(abandoned, () => DevinAcpClient.connect(fixture('ok')));
  assert.equal(client.identity().version_source, 'acp_initialize');
  assert.equal(client.identity().cli_version, '3.4.5');
  await assert.rejects(withTaskDiagnostic(loading, () => client.call('session/load', {})),
    error => error.code === 'native_session_claimed' && error.acpDiagnostic.rpc_code === -32015);
  await assert.rejects(withTaskDiagnostic(prompting, () => client.call('session/prompt', {})),
    error => error.code === 'devin_acp_connection_closed' && error.outcomeUnknown);
  assert.equal(events(abandoned.taskId).length, 0);
  assert.equal(events(loading.taskId)[0].acp.stage, 'session_load');
  const evidence = events(prompting.taskId).at(-1);
  assert.equal(evidence.acp.stage, 'prompt');
  assert.equal(evidence.acp.exit_code, 17);
  assert.deepEqual(evidence.acp.stderr_tail, ['permission denied']);
  assert.doesNotMatch(JSON.stringify(evidence), /ghp_|SECRET_TOKEN|qtext|private-path/);
  assert.deepEqual(readTaskDiagnostics('other-device', { task_id: prompting.taskId }), { traces: [] });
});

test('ACP operation diagnostics preserve native version, method, ack and numeric RPC code after auth recovery', async () => {
  const client = await DevinAcpClient.connect(fixture('recover'));
  const runtime = new DevinAcpRuntime({ connect: async () => client });
  const operation_id = randomUUID(), owner = { source: 'mcp', device, app: 'devin', operationId: operation_id };
  try {
    await assert.rejects(runtime.list(), { code: 'devin_acp_authentication_required' });
    assert.equal(client.authenticationRequired, true);
    assert.equal((await runtime.probe()).available, true);
    assert.equal(client.authenticationRequired, false);
    await withTaskDiagnostic(owner, () => client.call('session/set_config_option', {}));
    await assert.rejects(withTaskDiagnostic(owner, () => client.call('session/archive', {})), { rpcCode: -32601 });
    const rows = readTaskDiagnostics(device, { operation_id }).traces[0].events;
    assert.deepEqual(rows.map(row => [row.acp.native_method, row.acp.outcome, row.acp.cli_version, row.acp.rpc_code]), [
      ['session/set_config_option', 'acknowledged', '3.4.5', undefined], ['session/archive', 'failed', '3.4.5', -32601],
    ]);
    assert.doesNotMatch(JSON.stringify(rows), /ghp_|SECRET_TOKEN|qtext|private-path/);
  } finally { runtime.close(); }
});

test('ACP captures spawn and initialize failures without preserving arbitrary stderr or RPC text', async () => {
  const starting = trace('agy'), handshake = trace('agy');
  const target = path.join(os.homedir(), 'missing-launcher');
  await assert.rejects(withTaskDiagnostic(starting, () => AgyClient.connect({
    executable: () => ({ file:target, protected:true }), requestMs:2000,
  })), error => error.code === 'agy_handshake_failed' && error.acpDiagnostic.stage === 'spawn');
  const spawnError = events(starting.taskId).find(row => row.acp.stage === 'spawn');
  assert.equal(spawnError.acp.system_code, 'ENOENT');
  await assert.rejects(withTaskDiagnostic(handshake, () => AgyClient.connect(fixture('handshake'))),
    error => error.code === 'agy_handshake_failed' && error.acpDiagnostic.rpc_code === -32602);
  const initError = events(handshake.taskId).find(row => row.acp.stage === 'initialize');
  assert.equal(initError.acp.outcome, 'failed');
  assert(initError.acp.stderr_tail.length <= 8);
  assert.doesNotMatch(JSON.stringify(initError), /ghp_|SECRET_TOKEN|qtext|private-path|wrapper-secret-name/);
});
