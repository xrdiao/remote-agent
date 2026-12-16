import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AGENT_REGISTRY } from '../../server/agents/registry.mjs';
import { DshRuntime } from '../../server/drivers/dsh/state.mjs';
import { DshClient } from '../../server/drivers/dsh/client.mjs';
import { dshLaunch } from '../../server/drivers/dsh/launcher.mjs';
import { dshBinding, createDshDriver } from '../../server/drivers/dsh/driver.mjs';
import { createDshTaskAdapter } from '../../server/drivers/dsh/task.mjs';
import { createDshQueue } from '../../server/drivers/dsh/queue.mjs';
import { assertDriverReceipt } from '../../server/drivers/contract.mjs';
import { prepareAcpElicitation, submitAcpElicitation } from '../../server/drivers/shared/acp-elicitation.mjs';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
const root = await fs.mkdtemp(path.join(home, 'dsh-project-'));
const other = await fs.mkdtemp(path.join(home, 'dsh-other-'));
const bin = await fs.mkdtemp(path.join(home, 'dsh-bin-'));
const wrapper = path.join(bin, 'dsh-bridge');
await fs.writeFile(wrapper, '#!/bin/sh\nexec "$RA_DSH_FIXTURE_NODE" "$RA_DSH_FIXTURE_FILE" "$@"\n', { mode: 0o700 });
const env = { ...process.env, RA_DSH_BIN: wrapper, RA_DSH_FIXTURE_NODE: process.execPath,
  RA_DSH_FIXTURE_FILE: fileURLToPath(new URL('./fixtures/dsh-acp.mjs', import.meta.url)), RA_DSH_FIXTURE_OTHER: other };
const device = { id: 'fixture-device' };
const definition = AGENT_REGISTRY.dsh.definition;
const make = ({ ackMs = 1000 } = {}) => {
  const runtime = new DshRuntime({ home, ackMs,
    connect: settings => DshClient.connect({ ...settings, env, requestMs: 1000 }) });
  const queue = createDshQueue({ runtime, file: path.join(root, randomUUID() + '.json'), paired: () => true });
  const driver = createDshDriver(runtime, queue);
  const task = createDshTaskAdapter(definition, { runtime, driver, allowWorkspace: () => true });
  return { runtime, queue, driver, task };
};
async function until(check, timeout = 2500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(15);
  }
  assert.fail('fixture did not reach expected state');
}

test('dsh launcher resolves a protected wrapper and the bridge launch description', async () => {
  assert.deepEqual(await dshLaunch({ env, home }), { file: wrapper, protected: true, args: [], env: {} });
  await assert.rejects(dshLaunch({ env: { ...env, RA_DSH_BIN: 'dsh-bridge' }, home }), { code: 'dsh_wrapper_path_invalid' });
  await assert.rejects(dshLaunch({ env: { ...env, RA_DSH_BIN: path.join(home, 'missing') }, home }),
    { code: 'dsh_wrapper_unavailable' });
  const bridge = await fs.mkdtemp(path.join(home, 'dsh-bridge-'));
  await fs.mkdir(path.join(bridge, 'bin'), { recursive: true });
  await fs.writeFile(path.join(bridge, 'bin', 'dsh-agent-bridge.json'), JSON.stringify({
    version: 1, command: wrapper, args: ['--home', bridge], env: { RA_DSH_FIXTURE_OTHER: other },
  }));
  const noOverride = { ...env };
  delete noOverride.RA_DSH_BIN;
  assert.deepEqual(await dshLaunch({ env: { ...noOverride, RA_DSH_BRIDGE_HOME: bridge }, home }),
    { file: wrapper, protected: false, args: ['--home', bridge], env: { RA_DSH_FIXTURE_OTHER: other }, bridgeHome: bridge });
  const empty = await fs.mkdtemp(path.join(home, 'dsh-empty-'));
  await assert.rejects(dshLaunch({ env: { PATH: bin }, home: empty }), { code: 'dsh_bridge_unavailable' });
});

test('dsh ACP runtime probes, creates, lists, loads history, changes settings and archives', async t => {
  const { runtime, driver } = make();
  t.after(() => runtime.close());
  const probe = await runtime.probe();
  assert.equal(probe.available, true);
  assert.equal(probe.version, '1.1.0');
  assert.equal(probe.capabilities.loadSession, true);

  const created = await driver.session.createSession(dshBinding(device.id, root));
  const { binding, ...receipt } = created;
  assertDriverReceipt({ ...receipt, binding });
  assert.match(binding.threadId, /^[0-9a-f-]{36}$/);
  let rows = await driver.session.listSessions(root);
  assert(rows.some(row => row.sessionId === binding.threadId));

  const history = await driver.session.readHistory(binding);
  assert.equal(history.rows.length, 0);
  assert.equal(history.config.model.value, '["deepseek","fixture-a"]');
  assert.equal(history.config.effort.value, 'high');
  assert.equal(history.config.permission.value, 'ask');
  const model = await driver.settings.readSettings(binding, 'model');
  assert.equal(model.value, '["deepseek","fixture-a"]');
  assert(model.items.some(item => item.label === 'Fixture B'));
  const updated = await driver.settings.updateSettings(binding, 'model', '["deepseek","fixture-b"]');
  assert.equal(updated.value, '["deepseek","fixture-b"]');

  const requestId = randomUUID();
  const started = await driver.submission.send(binding, { mode: 'start',
    native: { requestId, content: [{ type: 'text', text: 'hello fixture' }] } });
  const result = await driver.submission.readReceipt(started.nativeResult);
  assert.equal(result.outcome, 'submitted');
  await started.nativeResult.completion.promise;
  assert.equal(started.nativeResult.state, 'completed');
  const after = await driver.session.readHistory(binding);
  assert(after.rows.some(row => row.role === 'user' && row.requestId === requestId));
  assert(after.rows.some(row => row.role === 'assistant' && row.blocks.some(block => block.text === 'synthetic reply')));

  runtime.sessions.clear();
  const reloaded = await driver.session.readHistory(binding);
  assert(reloaded.rows.some(row => row.role === 'user'));
  assert(reloaded.rows.some(row => row.role === 'assistant'));
  assert.equal(reloaded.config.model.value, '["deepseek","fixture-b"]');

  const archived = await driver.session.manageSession(binding, { action: 'archive' });
  assert.equal(archived.nativeResult.archived, true);
  const remaining = await driver.session.listSessions(root);
  assert(!remaining.some(row => row.sessionId === binding.threadId));
});

test('dsh runtime maps ACP permissions and forms, and cancels turns', async t => {
  const { runtime, driver } = make();
  t.after(() => runtime.close());
  const { binding } = await driver.session.createSession(dshBinding(device.id, root));
  const start = async text => {
    const requestId = randomUUID();
    return runtime.start(binding, { requestId, content: [{ type: 'text', text }] });
  };

  let turn = await start('permission fixture');
  const permission = await until(() => [...turn.pending.values()].find(row => row.kind === 'permission'));
  assert.equal(permission.title, 'synthetic permission');
  assert.equal(permission.command, "printf 'ok'");
  runtime.answer(turn, permission.id, 'once');
  assert.equal((await turn.completion.promise).state, 'completed');

  turn = await start('question fixture');
  const question = await until(() => [...turn.pending.values()].find(row => row.kind === 'question'));
  assert.equal(question.fields.length, 2);
  const prepared = prepareAcpElicitation(turn, binding, { id: question.id, n: 0, fields: [{ n: 0, value: 'alpha' }] });
  submitAcpElicitation(turn, prepared);
  assert.equal((await turn.completion.promise).state, 'completed');

  turn = await start('cancel fixture');
  await until(() => turn.accepted);
  runtime.cancel(turn);
  assert.equal((await turn.completion.promise).state, 'cancelled');
});

test('dsh task adapter reports native operations and capabilities', async t => {
  const { runtime, task } = make();
  t.after(() => runtime.close());
  const warn = t.mock.method(console, 'warn', () => {});
  const context = { device: device.id, auth: { scope: 'ra:read ra:control', allowSession: () => true } };
  const report = await task.probeRuntime(context);
  assert.equal(report.app, 'dsh');
  assert.equal(report.ready, true);
  assert.equal(report.operations.send.status, 'supported');
  assert.equal(report.operations.archive.status, 'supported');
  assert.equal(report.operations.list_sessions.status, 'supported');
  assert.equal(report.compatibility[0].transport, 'dsh:acp');
  assert.equal(report.compatibility[0].protocol_version, 1);
  warn.mock.restore();
});
