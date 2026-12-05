import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';

import { GrokAcpClient, grokExecutable } from '../../server/drivers/cursor/acp/client.mjs';
import { GrokAcpRuntime, grokBinding } from '../../server/drivers/cursor/acp/state.mjs';

const home = homedir();
assert(path.basename(home).startsWith('.test-'));
const root = await mkdtemp(path.join(home, 'grok-acp-'));
const other = await mkdtemp(path.join(home, 'grok-other-'));
const launcher = path.join(root, 'grok');
const fixture = path.join(import.meta.dirname, 'fixtures', 'grok-acp.mjs');
const shell = `#!/bin/sh
case "$*" in
  --version) printf '%s\n' 'grok 2.0.9 (fixture)'; exit 0;;
  'agent stdio') test "$GROK_FIXTURE_INHERITED" = keep || exit 73; exec "${process.execPath}" "${fixture}";;
  *) exit 74;;
esac
`;
await writeFile(launcher, shell, { mode: 0o700 });
const env = { ...process.env, PATH: root, RA_CURSOR_BIN: launcher, GROK_FIXTURE_INHERITED: 'keep' };

function runtime(t, { ackMs = 700, overrides } = {}) {
  const runtime = new GrokAcpRuntime({ home, ackMs,
    connect: args => GrokAcpClient.connect({ ...args, env: { ...env, ...overrides }, requestMs: 2200 }) });
  t.after(() => runtime.close());
  return runtime;
}

const binding = (project = root) => grokBinding('fixture-device', project);
const send = (runtime, ref, requestId, text) => runtime.start(ref, { requestId, content: [{ type: 'text', text }] });
async function pendingPermission(runtime, turn) {
  const signal = AbortSignal.timeout(1200);
  while (!turn.pending.size) await once(runtime, 'change', { signal });
  return [...turn.pending.values()][0];
}

test('Grok protected override validates executability and never falls back after failed handshake', async () => {
  assert.deepEqual(await grokExecutable({ env, home }), { file: launcher, protected: true, version: '2.0.9' });
  await assert.rejects(grokExecutable({ env: { ...env, RA_CURSOR_BIN: 'grok' }, home }),
    { code: 'grok_acp_executable_path_invalid', protected: true });
  await assert.rejects(grokExecutable({ env: { ...env, RA_CURSOR_BIN: launcher + '\0' }, home }),
    { code: 'grok_acp_executable_path_invalid', protected: true });
  await assert.rejects(grokExecutable({ env: { ...env, RA_CURSOR_BIN: path.join(root, 'missing') }, home }),
    { code: 'grok_acp_executable_unavailable', protected: true });
  const nonExecutable = path.join(root, 'not-executable');
  await writeFile(nonExecutable, shell, { mode: 0o600 });
  await assert.rejects(grokExecutable({ env: { ...env, RA_CURSOR_BIN: nonExecutable }, home }),
    { code: 'grok_acp_executable_unavailable', protected: true });
  const failed = path.join(root, 'failed');
  await writeFile(failed, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await assert.rejects(GrokAcpClient.connect({ env: { ...env, RA_CURSOR_BIN: failed }, cwd: home, requestMs: 500 }),
    { code: 'grok_acp_handshake_failed', protected: true });
});

test('Grok PATH and user bin work without protection and validate the Grok agent alias', async () => {
  const plain = { ...env };
  delete plain.RA_CURSOR_BIN;
  assert.deepEqual(await grokExecutable({ env: plain, home }), { file: launcher, protected: false, version: '2.0.9' });
  const client = await GrokAcpClient.connect({ env: plain, cwd: home, requestMs: 1200 });
  try { assert.equal(client.protected, false); assert.equal(client.info.protocolVersion, 1); }
  finally { client.close(); }
  const bin = path.join(home, '.local', 'bin');
  await mkdir(bin, { recursive: true });
  const alias = path.join(bin, 'agent');
  await writeFile(alias, '#!/bin/sh\nprintf "2025.10.22-cursor\\n"\n', { mode: 0o700 });
  await assert.rejects(grokExecutable({ env: { PATH: '/missing' }, home }), { code: 'grok_acp_executable_unavailable', protected: false });
  await writeFile(alias, shell);
  await chmod(alias, 0o700);
  assert.deepEqual(await grokExecutable({ env: { PATH: '/missing' }, home }), { file: alias, protected: false, version: '2.0.9' });
});

test('Grok authentication is checked when initialize advertises capability before sign-in', async t => {
  const cli = runtime(t, { overrides: { GROK_FIXTURE_AUTH: 'missing' } });
  assert.deepEqual(await cli.probe(), { available: false, protected: true, version: '2.0.9', reason: 'grok_acp_authentication_required' });
});

test('uninstalled and logged-out Grok stay quiet and back off across directory and capability reads', async t => {
  const loggers = ['log', 'warn', 'error'].map(method => t.mock.method(console, method, () => {}));
  const missing = new GrokAcpRuntime({ home: other, connect: async args =>
    GrokAcpClient.connect({ ...args, env: { PATH: other },
      executable: options => grokExecutable({ ...options, home: other }) }) });
  const denied = runtime(t, { overrides: { GROK_FIXTURE_AUTH: 'missing' } });
  const missingConnect = t.mock.method(missing, 'connectNative');
  const deniedConnect = t.mock.method(denied, 'connectNative');

  // The PWA overview can read the directory before MCP probes capabilities.
  await assert.rejects(denied.list(root), { code: 'grok_acp_authentication_required' });
  assert.equal(denied.client, null);
  for (let attempt = 0; attempt < 4; attempt++) {
    assert.deepEqual(await missing.probe(), { available: false, protected: false, version: undefined,
      reason: 'grok_acp_executable_unavailable' });
    assert.deepEqual(await denied.probe(), { available: false, protected: true, version: '2.0.9',
      reason: 'grok_acp_authentication_required' });
    await assert.rejects(denied.list(root), { code: 'grok_acp_authentication_required' });
  }
  assert.equal(missingConnect.mock.callCount(), 1);
  assert.equal(deniedConnect.mock.callCount(), 1);
  assert(loggers.every(logger => logger.mock.callCount() === 0));
});

test('Grok creates before native persistence, scopes the directory and replays the same text, image and original native IDs', async t => {
  const cli = runtime(t);
  const fresh = await cli.create(binding());
  assert.equal(fresh.threadId, 'acp/grok/' + fresh.nativeSessionId);
  assert.equal((await cli.list(root)).filter(row => row.id === fresh.threadId).length, 1);
  await assert.rejects(cli.history({ ...fresh, projectPath: other }), { code: 'native_session_missing' });
  const first = await send(cli, fresh, 'first', 'picture history');
  await first.completion.promise;
  assert.equal(first.state, 'completed');
  assert.equal(first.output, 'fixture response');
  const next = await send(cli, fresh, 'same-thread-continue', 'another round');
  await next.completion.promise;
  assert.equal(next.state, 'completed');
  assert.notEqual(first.resultId, next.resultId);
  const foreign = await cli.create(binding(other));
  await (await send(cli, foreign, 'foreign', 'unrelated fixture')).completion.promise;
  assert.deepEqual((await cli.list(root)).map(row => row.id), [fresh.threadId]);
  const { rows } = await cli.history(fresh);
  assert.deepEqual(rows.map(row => [row.role, row.nativeId]), [
    ['user',first.resultId], ['assistant',null], ['user',next.resultId], ['assistant',null],
  ]);
  assert.deepEqual(rows[0].blocks.map(block => block.type), ['text','image']);
  assert.equal((await cli.closeSession(fresh)).persisted, true);
  const empty = await cli.create(binding());
  assert.equal((await cli.closeSession(empty)).persisted, false);
  assert(!(await cli.list(root)).some(row => row.id === empty.threadId));
});

test('Grok settings confirm model and effort from configOptions and mode from current_mode_update', async t => {
  const cli = runtime(t);
  const ref = await cli.create(binding());
  assert.equal((await cli.setSetting(ref, 'permission', 'plan')).value, 'plan');
  assert.equal((await cli.setSetting(ref, 'model', 'default')).value, 'default');
  assert.equal((await cli.setSetting(ref, 'effort', 'low')).value, 'low');
  await assert.rejects(cli.setSetting(ref, 'permission', 'invented'), { code: 'native_setting_not_available' });
  await (await send(cli, ref, 'save-settings', 'save')).completion.promise;
  const { config } = await cli.history(ref);
  assert.deepEqual(Object.fromEntries(Object.entries(config).map(([kind, row]) => [kind,row.value])),
    { model: 'default', effort: 'low', permission: 'plan' });
});

test('Grok answers only the exact native request including integer zero and preserves opaque tool IDs in history', async t => {
  const cli = runtime(t), ref = await cli.create(binding());
  const turn = await send(cli, ref, 'permission-yes', 'permission');
  assert(await cli.accepted(turn));
  const request = await pendingPermission(cli, turn);
  assert.equal(request.id, 'grok:n:0');
  assert.equal(request.wireId, 0);
  assert.equal(request.toolId, 'command\nfixture-tool');
  await assert.rejects(send(cli, ref, 'overwrite', 'must not submit'), { code: 'session_busy_or_waiting' });
  assert.throws(() => cli.answer(turn, '1', 'once'), { code: 'native_approval_not_current' });
  assert.throws(() => cli.answer(turn, 'grok:n:0', 'always'), { code: 'native_approval_not_current' });
  assert.equal(await cli.approvalEvidence(cli.answer(turn, 'grok:n:0', 'once')), request.toolId);
  await turn.completion.promise;
  assert.equal(turn.state, 'completed');
  const tool = (await cli.history(ref)).rows.find(row => row.role === 'tool');
  assert.equal(tool.nativeId, request.toolId);
  assert.equal(tool.tool.status, 'completed');
  const rejected = await send(cli, ref, 'permission-no', 'deny');
  assert(await cli.accepted(rejected));
  assert.equal((await pendingPermission(cli, rejected)).id, 'grok:n:0');
  cli.answer(rejected, 'grok:n:0', 'reject');
  await rejected.completion.promise;
  assert.equal(rejected.state, 'cancelled');
});

test('Grok cancels the active original request and accepts delayed native evidence without submitting again', async t => {
  const cli = runtime(t, { ackMs: 30 });
  const ref = await cli.create(binding());
  const run = await send(cli, ref, 'cancel-request', 'cancel me');
  assert(await cli.accepted(run));
  cli.cancel(run);
  cli.cancel(run);
  await run.completion.promise;
  assert.equal(run.state, 'cancelled');
  assert.throws(() => cli.cancel(run), { code: 'cannot_prove_active_native_acp_turn_for_cancel' });
  const late = await send(cli, ref, 'late-original', 'late');
  assert.equal(await cli.accepted(late), false);
  await late.completion.promise;
  assert.equal(cli.find(ref, 'late-original').state, 'completed');
  assert.equal(late.output, 'eventual');
  await assert.rejects(send(cli, ref, 'late-original', 'late'), { code: 'operation_id_conflict' });
  assert.equal((await cli.history(ref)).rows.filter(row => row.blocks[0]?.text === 'late').length, 1);
});

test('Grok never confirms a terminal receipt bearing a different native session ID', async t => {
  const cli = runtime(t), ref = await cli.create(binding());
  const turn = await send(cli, ref, 'original-id', 'wrong terminal');
  await turn.completion.promise;
  assert.equal(turn.state, 'unknown');
  assert.equal(turn.reason, 'grok_acp_receipt_invalid');
  assert.equal(turn.resultId, undefined);
});
