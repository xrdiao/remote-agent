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
  const { acpDiagnostic, ...report } = await cli.probe();
  assert.deepEqual(report, { available: false, protected: true, version: '2.0.9', reason: 'grok_acp_authentication_required' });
  assert.equal(acpDiagnostic.stage, 'session_list');
  assert.equal(acpDiagnostic.rpc_code, -32000);
  assert.equal(acpDiagnostic.cli_version, '2.0.9');
  assert.equal(acpDiagnostic.version_source, 'version_command');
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
    const { acpDiagnostic: missingDiagnostic, ...missingReport } = await missing.probe();
    const { acpDiagnostic: deniedDiagnostic, ...deniedReport } = await denied.probe();
    assert.deepEqual(missingReport, { available: false, protected: false, version: undefined,
      reason: 'grok_acp_executable_unavailable' });
    assert.deepEqual(deniedReport, { available: false, protected: true, version: '2.0.9',
      reason: 'grok_acp_authentication_required' });
    assert.equal(missingDiagnostic.stage, 'resolve_executable');
    assert.equal(deniedDiagnostic.stage, 'session_list');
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

test('Grok Fusion rebinds a saved native effort label without a write when already selected', async t => {
  const { createGrokFusion } = await import('../../server/drivers/cursor/acp/fusion.mjs');
  const cli = runtime(t), ref = await cli.create(binding());
  const native = await cli.connect(), call = native.call.bind(native), writes = [];
  native.call = (method, input, ...rest) => {
    if (method === 'session/set_config_option') writes.push([input.configId, input.value]);
    return call(method, input, ...rest);
  };
  const provider = createGrokFusion({ runtime: cli, mcp: { async bind() { return { async close() {} }; } } });
  const row = { id: 'fixture-main', role: 'main', threadId: ref.threadId, project: { root } };
  const run = { main: { bindingId: row.id, model: 'grok-4.7', effort: 'High' }, bindings: [row] };
  const agent = { commit: (state, edit) => edit(state) };
  const context = await provider.open(row);
  const bind = () => provider.bindController(agent, context, run, {});
  assert.deepEqual(await bind(), { profileReady: true });
  assert.equal(context.ref.threadId, ref.threadId);
  assert.equal(run.main.effort, 'high');
  assert.deepEqual(writes, []);
  await provider.unbindController(agent, context);

  run.main.effort = 'Low';
  assert.deepEqual(await bind(), { profileReady: true });
  assert.equal(run.main.effort, 'low');
  assert.deepEqual(await provider.info(agent, context, 'settings'), { model: 'grok-4.7', effort: 'low' });
  assert.deepEqual(writes, [['reasoning_effort', 'low']]);
  await provider.unbindController(agent, context);

  const { config } = await cli.history(ref);
  config.effort.items.push({ value: 'other-high', label: 'High' });
  for (const value of ['High', 'Extra High']) {
    run.main.effort = value;
    await assert.rejects(bind(), { code: 'native_setting_not_available' });
    assert.equal(run.main.effort, value);
  }
  assert.deepEqual(writes, [['reasoning_effort', 'low']]);
});

test('Grok answers only the exact native request including integer zero and preserves opaque tool IDs in history', async t => {
  const cli = runtime(t), ref = await cli.create(binding());
  const turn = await send(cli, ref, 'permission-yes', 'permission');
  assert(await cli.accepted(turn));
  const request = await pendingPermission(cli, turn);
  assert.equal(request.id, 'grok:n:0');
  assert.equal(request.wireId, 0);
  assert.equal(request.toolId, 'command\nfixture-tool');
  const duplicate = { id: request.wireId, method: 'session/request_permission', params: { sessionId: ref.nativeSessionId,
    toolCall: { toolCallId: request.toolId }, options: request.options } };
  const calls = t.mock.method(turn.client, 'respond');
  turn.client.emit('request', duplicate);
  assert.equal(calls.mock.callCount(), 0, 'duplicate frames must not cancel the active permission');
  await assert.rejects(send(cli, ref, 'overwrite', 'must not submit'), { code: 'session_busy_or_waiting' });
  assert.throws(() => cli.answer(turn, '1', 'once'), { code: 'native_approval_not_current' });
  assert.throws(() => cli.answer(turn, 'grok:n:0', 'always'), { code: 'native_approval_not_current' });
  assert.equal(await cli.approvalEvidence(cli.answer(turn, 'grok:n:0', 'once')), request.toolId);
  // Progress has been observed, but replaying the original wire request cannot
  // recreate a card or send a second response within this turn.
  if (!turn.terminal) {
    turn.client.emit('request', duplicate);
    assert.equal(turn.pending.size, 0);
    assert.equal(calls.mock.callCount(), 1);
  }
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

test('Grok Fusion sends only on its project and session and settles complete, rejected, lost and cancelled turns', async t => {
  const { createGrokFusion } = await import('../../server/drivers/cursor/acp/fusion.mjs');
  const cli = runtime(t), provider = createGrokFusion({ runtime: cli });
  const ref = await cli.create(binding());
  const context = await provider.open({ id: 'worker', threadId: ref.threadId, project: { root }, role: 'worker' });
  const run = async (id, text) => {
    const result = await provider.submit(null, context, { requestId: id, text });
    const turn = cli.find(context.ref, id);
    assert.equal(result.turnId, id);
    return turn;
  };
  const completed = await run('fusion-complete', 'fixture complete');
  await completed.completion.promise;
  const read = async (turn, view = context) => provider.readTurn(null, view, { id: turn.requestId, generationId: turn.requestId });
  assert.equal((await read(completed)).completed, true);
  assert.equal((await read(completed)).text, 'fixture response');
  const wrong = { ...context, ref: { ...context.ref, projectPath: other } };
  assert.deepEqual(await read(completed, wrong), { threadId: ref.threadId, ids: [] });
  const failed = await run('fusion-failed', 'native refusal');
  await failed.completion.promise;
  const { ended, completed: succeeded, error } = await read(failed);
  assert.deepEqual([ended, succeeded, error], [true, false, 'refusal']);
  const pending = await run('fusion-cancel', 'permission');
  const request = await pendingPermission(cli, pending);
  assert.equal((await provider.status(null, context)).state.waiting, 'approval');
  await assert.rejects(async () => provider.stop(null, context, { turnId: 'wrong' }), /已变化/);
  await provider.stop(null, context, { turnId: pending.requestId });
  await pending.completion.promise;
  assert.equal(pending.pending.has(request.id), false);
  assert.equal((await read(pending)).stopped, true);
  assert.equal((await provider.status(null, context)).state.waiting, '');
  cli.turns.delete(completed.requestId);
  const lost = await read(completed);
  assert.equal(lost.error, 'grok_acp_native_turn_lost');
  assert.equal(lost.ended, true);
  assert.equal(lost.completed, false);
  const disconnected = await run('fusion-disconnected', 'permission');
  await pendingPermission(cli, disconnected);
  disconnected.client.close();
  await disconnected.completion.promise;
  const broken = await read(disconnected);
  assert.equal(disconnected.pending.size, 0);
  assert.equal(broken.ended, true);
  assert.equal(broken.completed, false);
  assert.match(broken.error, /closed/);
});

test('Grok Fusion injects loopback MCP at creation and reload and correlates a native tool call', async t => {
  const { createGrokFusion } = await import('../../server/drivers/cursor/acp/fusion.mjs');
  const { FusionMcpServer } = await import('../../server/fusion/mcp.mjs');
  const cli = runtime(t), provider = createGrokFusion({ runtime: cli, mcp: new FusionMcpServer() });
  const creation = { id: 'creation' }, run = { main: { creations: [creation] }, bindings: [] };
  const agent = { commit(state, edit) { return edit(state); } };
  const spec = { role: 'main', root, tools: [{ name: 'rd_fusion', inputSchema: { type: 'object' } }], instructions: 'fixture' };
  const native = await provider.create(agent, null, spec, run, creation);
  assert(creation.mcp?.port);
  const row = { id: 'main', project: { root }, role: 'main', threadId: native.threadId, mcp: creation.mcp };
  run.bindings.push(row);
  run.main.bindingId = row.id;
  const ctx = await provider.open(row);
  await provider.bindController(agent, ctx, run, spec);
  t.after(() => provider.unbindController(agent, ctx));
  for (const id of ['fusion-first', 'fusion-reloaded']) {
    const notice = Promise.withResolvers(), timer = setTimeout(() => notice.reject(Error('No native MCP call observed')), 2500);
    ctx.fusionChanged = notice.resolve;
    try {
      const receipt = await provider.submit(agent, ctx, { requestId: id, text: 'fusion tools' });
      assert.equal(receipt.turnId, id);
      await notice.promise;
      const [request] = provider.toolRequests(agent, ctx);
      assert.equal(request.params.turnId, id);
      assert.equal(request.id, 'native-mcp-tool');
      await provider.replyTool(agent, ctx, request, { success: true, contentItems: [{ type: 'inputText', text: 'verified tool' }] });
      const turn = cli.find(ctx.ref, id);
      await turn.completion.promise;
      assert.equal(turn.state, 'completed');
      assert.equal(turn.output, 'verified tool');
    } finally { clearTimeout(timer); }
  }
});
