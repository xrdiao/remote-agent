import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { agentDefinitions, taskSendModes, taskTransport } from '../../server/agents/definitions.mjs';
import { AGENT_LIFECYCLES, fusionProviders, getAgent } from '../../server/agents/registry.mjs';
import { nativeRoute } from '../../server/apps/index.mjs';
import { createNativeTaskRoutes } from '../../server/integrations/ra-mcp/native-apps.mjs';
import { addDevice } from '../../lib/auth.mjs';
import { FusionAgent } from '../../server/fusion/agent.mjs';
import { FusionRunner } from '../../server/fusion/runner.mjs';
import { FusionState, fusionProject, fusionState, newFusionRun } from '../../server/fusion/state.mjs';
import { FusionStore } from '../../server/fusion/store.mjs';
import { connectNativeTaskSignals } from '../../server/agent/native-task-signals.mjs';
import { dispatchCapacity } from '../../server/agent/dispatch-capacity.mjs';
import { dispatchCompact } from '../../server/integrations/ra-mcp/compact.mjs';
import { initializeDurableTaskDispatch, prepareTaskInput, runTool } from '../../server/integrations/ra-mcp/tools.mjs';
import { GrokAcpClient } from '../../server/drivers/cursor/acp/client.mjs';
import { createGrokFusion } from '../../server/drivers/cursor/acp/fusion.mjs';
import { createGrokTask, withGrokTask } from '../../server/drivers/cursor/acp/task.mjs';
import { GrokAcpRuntime, grokAcp, grokBinding } from '../../server/drivers/cursor/acp/state.mjs';
import { grokOverview } from '../../server/drivers/cursor/acp/overview.mjs';
import { grokUi } from '../../server/drivers/cursor/acp/ui.mjs';
import { grokQueue } from '../../server/drivers/cursor/acp/queue.mjs';

const home = homedir();
assert(path.basename(home).startsWith('.test-'));
const root = await mkdtemp(path.join(home, 'grok-entry-'));
const other = await mkdtemp(path.join(home, 'grok-entry-other-'));
const exe = path.join(root, 'grok-fixture');
const fixture = path.join(import.meta.dirname, 'fixtures/grok-acp.mjs');
await writeFile(exe, `#!/bin/sh
if [ "$1" = --version ]; then printf '%s\n' 'grok 2.0.9'; exit 0; fi
test "$*" = 'agent stdio' || exit 38
exec "${process.execPath}" "${fixture}"
`, { mode: 0o700 });
const device = { id: 'paired-device' }, app = 'cursor', definition = agentDefinitions.cursor;
const auth = { scope: 'ra:read ra:control', allowSession: row => row.workspace === root };

function desktop() {
  return {
    async probeRuntime() {
      const actions = Object.fromEntries(['create_session', 'create_task', 'send', 'cancel', 'approve']
        .map(action => [action, { available: false, reason: 'native_window_not_ready' }]));
      return { app, state: 'unavailable', ready: false, compatibility: [],
        sessions: [], legacy: { available: false, service_available: false, sessions: [], actions,
          unavailable: ['send_unavailable', 'native_service_unavailable'],
          capabilities: { send: false, read: false, cancel: false, queue: false, approvals: false } } };
    },
    async listSessions() { return { sessions: [{ app, transportId: 'cursor:cdp', threadId: 'legacy-fixture',
      windowId: 'legacy-window', projectPath: root, session: { title: 'legacy' } }] }; },
    planCreate(input) { return { input, binding: { transportId: 'cursor:cdp' } }; },
    send(binding) { return 'legacy:' + binding.threadId; },
  };
}

const address = binding => ({ app, window_id: 'backend', thread_id: binding.threadId, project_path: root });
const taskRow = (binding, requestId, receipt) => ({ ...address(binding), project: root, device: device.id,
  task_id: requestId, native_request_id: requestId, native_message_id: receipt.native_message_id, native_turn_id: receipt.native_turn_id,
  native_generation_id: receipt.native_generation_id, pending: receipt.pending });
async function until(check, timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(10);
  }
  throw Error('Fixture evidence was not produced');
}
function harness(t, ackMs = 900) {
  const runtime = new GrokAcpRuntime({ home, ackMs,
    connect: args => GrokAcpClient.connect({ ...args, env: { ...process.env, RA_CURSOR_BIN: exe }, requestMs: 2000 }) });
  t.after(() => runtime.close());
  const backend = createGrokTask({ runtime, allowWorkspace: () => true });
  const adapter = withGrokTask(definition, desktop(), backend);
  const routes = createNativeTaskRoutes(() => ({ [app]: { definition, task: adapter } }));
  return { routes, adapter, runtime };
}
const create = (routes, extra = {}) => routes.createNativeTaskSession(device, { app, window_id: 'backend', project: root }, { ...auth, ...extra });

async function fusionCleanupFixture(t, { prompt = true } = {}) {
  const { runtime } = harness(t);
  const ref = await runtime.create(grokBinding(device.id, root));
  if (prompt) {
    const turn = await runtime.start(ref, { requestId: randomUUID(), content: [{ type: 'text', text: 'persistent fixture' }] });
    await turn.completion.promise;
    assert.equal(turn.state, 'completed');
  }
  const project = fusionProject(root);
  const binding = { app, id: randomUUID(), role: 'main', windowId: 'backend', threadId: ref.threadId, project, created: true };
  const candidate = newFusionRun(device.id, project, { app, model: 'grok-4.7', effort: 'high' });
  candidate.main.bindingId = binding.id;
  candidate.bindings.push(binding);
  const store = new FusionStore(path.join(root, randomUUID(), 'fusion.json'));
  const state = new FusionState({ store });
  state.initialize();
  const run = state.create(candidate), agent = new FusionAgent(), runner = new FusionRunner(run, { agent });
  const unregister = fusionProviders.register(createGrokFusion({ runtime }));
  t.after(async () => { await runner.dispose(); unregister(); });
  const native = await runtime.connect(), call = native.call.bind(native), nativeCloses = [], historyLoads = [];
  const observed = (method, params, ...rest) => {
    if (method === 'session/close') nativeCloses.push(params.sessionId);
    if (method === 'session/load') historyLoads.push(params);
    return call(method, params, ...rest);
  };
  native.call = observed;
  return { runtime, ref, binding, state, store, run, agent, runner, native, observed, nativeCloses, historyLoads };
}

test('Fusion workbench removal closes the exact Grok session and leaves native history readable', async t => {
  const { runtime, ref, binding, state, run, agent, runner, nativeCloses, historyLoads } = await fusionCleanupFixture(t);
  await assert.rejects(agent.cleanupBinding(run, binding, { archiveOnly: true }), /native_session_archive_unsupported/);
  for (const wrong of [{ project: fusionProject(other) }, { windowId: 'foreign-window' }, { id: randomUUID() }])
    await assert.rejects(agent.cleanupBinding(run, { ...binding, ...wrong }), /Binding/);

  state.commit(run, next => { next.attempts.push({ id: randomUUID(), kind: 'main', status: 'unknown', bindingId: binding.id }); });
  await assert.rejects(runner.remove(), /待核对/);
  assert.equal(run.removedAt, 0);
  state.commit(run, next => { next.attempts = []; });
  for (const status of ['creating', 'unknown']) {
    state.commit(run, next => { next.main.creations = [{ id: randomUUID(), status }]; });
    await assert.rejects(runner.remove(), /待核对/);
  }
  state.commit(run, next => { next.main.creations = []; });

  const busy = await runtime.start(ref, { requestId: randomUUID(), content: [{ type: 'text', text: 'cancel me' }] });
  assert(await runtime.accepted(busy));
  await assert.rejects(agent.cleanupBinding(run, binding), /仍在运行/);
  assert.deepEqual(nativeCloses, []);
  assert.equal(run.effects.some(row => row.kind === 'native-cleanup'), false);
  runtime.cancel(busy);
  await busy.completion.promise;
  const precedingCloses = nativeCloses.length;
  const precedingLoads = historyLoads.length;

  await runner.remove();
  assert(run.removedAt > 0);
  assert.deepEqual(nativeCloses.slice(precedingCloses), [ref.nativeSessionId, ref.nativeSessionId]);
  assert.deepEqual(historyLoads.slice(precedingLoads), [{ sessionId: ref.nativeSessionId, cwd: root, mcpServers: [] }]);
  assert.deepEqual(run.bindings[0].cleanup, {
    action: 'close', confirmed: true, nativeCloseOutcome: 'notResident', historyPreserved: true,
    app, threadId: ref.threadId, at: run.bindings[0].cleanup.at,
  });
  assert.equal(run.removal.done, 1);
  assert.equal(run.removal.historyPreserved, 1);
  assert.equal((await agent.cleanupBinding(run, binding)).nativeCloseOutcome, 'notResident');
  assert.equal(nativeCloses.length, precedingCloses + 2);
  assert.equal(historyLoads.length, precedingLoads + 1);
  const { rows } = await runtime.history(ref);
  assert(rows.some(row => row.blocks[0].text === 'persistent fixture'));
});

test('Fusion retains Grok workbench when directory survives close but original history cannot load', async t => {
  const { ref, run, runner, native, observed, nativeCloses } = await fusionCleanupFixture(t);
  const readbacks = [];
  native.call = async (method, params, ...rest) => {
    if (method === 'session/load' && nativeCloses.length) {
      readbacks.push([params.sessionId, params.cwd]);
      throw Error('fixture history load rejected');
    }
    return observed(method, params, ...rest);
  };
  await assert.rejects(runner.remove(), /fixture history load rejected/);
  assert.deepEqual(readbacks, [[ref.nativeSessionId, root]]);
  assert.equal(run.removedAt, 0);
  assert.equal(run.removal.historyPreserved, 0);
  assert.equal(run.effects.find(row => row.kind === 'native-cleanup').status, 'outcomeUnknown');
  await assert.rejects(runner.remove(), /结果待核对/);
  assert.deepEqual(nativeCloses, [ref.nativeSessionId]);
});

test('Fusion requires Grok release after reopening the history for verification', async t => {
  const { ref, run, runner, native, observed, nativeCloses, historyLoads } = await fusionCleanupFixture(t);
  native.call = async (method, params, ...rest) => {
    if (method === 'session/close' && nativeCloses.length === 1) {
      nativeCloses.push(params.sessionId);
      return {};
    }
    return observed(method, params, ...rest);
  };
  await assert.rejects(runner.remove(), /grok_acp_receipt_invalid/);
  assert.equal(historyLoads.length, 1);
  assert.deepEqual(nativeCloses, [ref.nativeSessionId, ref.nativeSessionId]);
  assert.equal(run.removedAt, 0);
  assert.equal(run.removal.historyPreserved, 0);
  const effect = run.effects.find(row => row.kind === 'native-cleanup');
  assert.equal(effect.status, 'outcomeUnknown');
  assert.equal(effect.receipt, undefined);
});

test('Fusion settles and replays native close of a never-prompted Grok session with no history', async t => {
  const { ref, binding, store, run, agent, runner, nativeCloses, historyLoads } = await fusionCleanupFixture(t, { prompt: false });
  await runner.remove();
  assert(run.removedAt > 0);
  assert.equal(run.removal.historyPreserved, 0);
  const saved = store.load((_file, error) => { throw error; })[device.id].runs.find(row => row.id === run.id);
  const cleanup = saved.effects.find(row => row.id === 'native-cleanup:' + binding.id);
  assert.equal(cleanup.status, 'done');
  assert.deepEqual(cleanup.receipt, {
    confirmed: true, action: 'close', nativeCloseOutcome: 'closed', historyPreserved: false, historyWasEmpty: true,
  });
  const replay = await agent.cleanupBinding(run, binding);
  assert.equal(replay.historyWasEmpty, true);
  assert.equal(replay.nativeCloseOutcome, 'closed');
  assert.deepEqual(nativeCloses, [ref.nativeSessionId]);
  assert.deepEqual(historyLoads, []);
});

for (const [label, close, error] of [
  ['missing close outcome', () => ({}), /grok_acp_receipt_invalid/],
  ['invalid close outcome', () => ({ _meta: { 'x.ai/closeOutcome': 'maybe' } }), /grok_acp_receipt_invalid/],
  ['rejected close', () => { throw Error('fixture close RPC rejected'); }, /fixture close RPC rejected/],
  ['notResident without durable history', () => ({ _meta: { 'x.ai/closeOutcome': 'notResident' } }), /native_session_missing/],
]) {
  test('Fusion retains unverified Grok close with ' + label, async t => {
    const { ref, run, runner, native, observed, nativeCloses, historyLoads } = await fusionCleanupFixture(t, { prompt: false });
    native.call = async (method, params, ...rest) => {
      if (method !== 'session/close') return observed(method, params, ...rest);
      nativeCloses.push(params.sessionId);
      return close();
    };
    await assert.rejects(runner.remove(), error);
    assert.deepEqual(nativeCloses, [ref.nativeSessionId]);
    assert.deepEqual(historyLoads, []);
    assert.equal(run.removedAt, 0);
    assert.equal(run.removal.historyPreserved, 0);
    const effect = run.effects.find(row => row.kind === 'native-cleanup');
    assert.equal(effect.status, 'outcomeUnknown');
    assert.equal(effect.receipt, undefined);
  });
}

test('Fusion does not interpret a missing Grok session as a confirmed empty close', async t => {
  const { runtime, ref, run, runner, nativeCloses } = await fusionCleanupFixture(t, { prompt: false });
  runtime.fresh.delete(ref.threadId);
  await assert.rejects(runner.remove(), /native_session_missing/);
  assert.deepEqual(nativeCloses, []);
  assert.equal(run.removedAt, 0);
  assert.equal(run.effects.some(row => row.kind === 'native-cleanup'), false);
});

test('Fusion retains the Grok workbench when native history cannot be verified after close', async t => {
  const { ref, run, runner, native, observed, nativeCloses } = await fusionCleanupFixture(t);
  native.call = async (method, params, ...rest) => {
    const result = await observed(method, params, ...rest);
    if (method === 'session/list' && nativeCloses.length)
      return { ...result, sessions: result.sessions.filter(row => row.sessionId !== ref.nativeSessionId) };
    return result;
  };
  await assert.rejects(runner.remove(), /native_session_missing/);
  assert.deepEqual(nativeCloses, [ref.nativeSessionId]);
  assert.equal(run.removedAt, 0);
  assert.equal(run.removal.done, 0);
  assert.equal(run.bindings[0].cleanup.confirmed, false);
  assert.equal(run.effects.find(row => row.kind === 'native-cleanup').status, 'outcomeUnknown');
});

test('Grok is registered on the exact backend address and keeps the legacy CDP entry and lifecycle', async () => {
  assert.equal(taskTransport(definition.task, 'backend', 'any').transportId, 'cursor:acp');
  assert.equal(taskTransport(definition.task, 'old-window', 'any').transportId, 'cursor:cdp');
  assert.equal(taskTransport(definition.task).transportId, 'cursor:acp');
  assert.deepEqual(taskSendModes(app, 'backend', true), ['idle','queue']);
  assert.deepEqual(taskSendModes(app, 'backend'), ['idle','queue']);
  const prepared = prepareTaskInput({ app, window_id: 'backend', project_path: root, prompt: 'isolated prompt' }, {});
  assert(prepared.forced);
  assert.equal(prepared.args.window_id, undefined);
  assert(AGENT_LIFECYCLES.some(row => row.start === grokQueue.start));
  assert.equal(typeof nativeRoute({ app, nativeTransport: 'backend' }, 'send'), 'function');
  assert.equal(nativeRoute({ app }, 'send'), undefined);
  assert.deepEqual(await getAgent(app).ui.navigation.explicitBackendAttach({ id: app, windowId: 'backend' }),
    { id: app, windowId: 'backend' });
  const wrapper = withGrokTask(definition, desktop(), {});
  assert.equal(wrapper.send({ transportId: 'cursor:cdp', threadId: 'keep' }), 'legacy:keep');
  assert.throws(() => wrapper.send({ transportId: 'cursor:cdp', threadId: 'acp/grok/' + randomUUID() }), { code: 'binding_mismatch' });
  assert.throws(() => wrapper.send({ transportId: 'cursor:acp', threadId: 'keep' }), { code: 'binding_mismatch' });
});

test('MCP Grok create, exact continuation and history use the same native session and preserve catalog boundaries', async t => {
  const { routes, runtime } = harness(t);
  const captured = [];
  const created = await create(routes, { onCreated: row => captured.push(row) });
  assert.equal(created.transport, 'cursor:acp');
  assert.match(created.thread_id, /^acp\/grok\/[a-f\d-]+$/);
  assert.deepEqual(captured, [created]);
  const binding = grokBinding(device.id, root, created.thread_id);
  const forbidden = await runtime.create(grokBinding(device.id, other));
  const ids = [];
  for (const [message, requested] of [['picture history', 'ask'], ['continue fixture', undefined]]) {
    const operation_id = randomUUID();
    const args = { ...address(binding), operation_id, message,
      ...(requested && { created_session: { task_id: operation_id, thread_id: binding.threadId, project: root }, new_task_approval_mode: requested }) };
    const sent = await routes.sendNativeMessage(device, args, { ...auth, taskId: operation_id });
    assert.equal(sent.state, 'ACKNOWLEDGED');
    assert.equal(sent.native_submit_observation.receipt_id_kind, 'acp_request');
    if (requested) assert.equal(sent.approval_initialization.state, 'native_default');
    ids.push((await runtime.find(binding, operation_id).completion.promise).resultId);
    const observed = await routes.readTaskNativeProgress(device, taskRow(binding, operation_id, sent));
    assert.equal(observed.confirmedCompletion, true);
    assert.equal(observed.adapterResultId, ids.at(-1));
  }
  const catalog = await routes.listNativeSessions(device, { app }, { auth });
  assert.deepEqual(catalog.map(row => row.threadId), [binding.threadId, 'legacy-fixture']);
  assert.equal(catalog[0].transport, 'cursor:acp');
  assert(!catalog.some(row => row.threadId === forbidden.threadId));
  const history = await routes.readNativeSession(device, { ...address(binding), limit: 2 }, { auth });
  assert.equal(history.transport, 'cursor:acp');
  assert.equal(history.messages[0].id, ids[1]);
  assert.equal(history.messages[1].id_kind, 'ra_display');
  const older = await routes.readNativeSession(device, { ...address(binding), before: history.next_before, limit: 2 }, { auth });
  assert.equal(older.messages[0].id, ids[0]);
  assert.deepEqual(older.messages[0].attachments, [{ type: 'image', mime_type: 'image/png' }]);
  await assert.rejects(routes.readNativeSession(device, { ...address(binding), project_path: other }, { auth }),
    { code: 'native_project_context_mismatch' });
  const capabilities = (await routes.discoverNativeApps(device, auth.allowSession)).apps.cursor;
  assert.equal(capabilities.acp.available, true);
  assert.equal(capabilities.acp.actions.editor_sessions.reason, 'grok_build_remote_debugging_disabled');
  assert.equal(capabilities.acp.actions.steer.status, 'unsupported');
  assert.equal(capabilities.compatibility.transports[0].protected, true);
  assert.equal(capabilities.compatibility.transports[0].version_status, 'verified');
  assert.equal(capabilities.sessions[0].transport, 'cursor:acp');
});

test('an unopened legacy editor degrades only CDP when Grok ACP is available', async t => {
  const { routes } = harness(t);
  const report = (await routes.discoverNativeApps(device, auth.allowSession)).apps.cursor;
  assert.equal(report.service_available, true);
  assert.equal(report.acp.available, true);
  assert.equal(report.actions.send.available, true);
  assert.equal(report.capabilities.send, true);
  assert.equal(report.capabilities.cancel, true);
  assert.equal(report.capabilities.queue, true);
  assert.deepEqual(report.unavailable, []);
  const editor = report.compatibility.transports.find(row => row.transport === 'cursor:cdp');
  assert.deepEqual(editor.actions.send, { status: 'degraded', reason: 'native_window_not_ready' });
  assert.equal(report.acp.actions.editor_sessions.reason, 'grok_build_remote_debugging_disabled');
});

test('Grok MCP writes settings with native readback and answers only the bound approval', async t => {
  const { routes, runtime } = harness(t);
  const binding = grokBinding(device.id, root, (await create(routes)).thread_id);
  const setting = { ...address(binding), kind: 'permission' };
  const set = await routes.controlNativeSession(device, { ...setting, action: 'set_setting', value: 'plan' }, auth);
  assert.equal(set.state, 'CONFIRMED');
  assert.equal((await routes.controlNativeSession(device, { ...setting, action: 'read_setting' }, auth)).value, 'plan');
  const id = randomUUID();
  const sent = await routes.sendNativeMessage(device, { ...address(binding), operation_id: id, message: 'permission' }, auth);
  const task = taskRow(binding, id, sent);
  const observed = await until(async () => {
    const row = await routes.readTaskNativeProgress(device, task);
    return row.pending && row;
  });
  task.pending = observed.pending;
  assert.equal(task.pending.id, 'grok:n:0');
  assert.equal(task.pending.native.rpcRequestId, 0);
  assert.equal(task.pending.native.toolUseId, 'command\nfixture-tool');
  await assert.rejects(routes.prepareNativeTaskApproval(device, task, { request_id: '1', decision: 'once' }, auth),
    { code: 'native_approval_not_current' });
  const review = await routes.prepareNativeTaskApproval(device, task, { request_id: 'grok:n:0', decision: 'once' }, auth);
  assert.equal(await review.submit(), true);
  assert.equal((await runtime.find(binding, id).completion.promise).state, 'completed');
  assert.equal((await routes.readTaskNativeProgress(device, task)).confirmedCompletion, true);
});

test('Grok MCP binds cancellation to the original generation and recovers a late acknowledgement on its original ID', async t => {
  const { routes, runtime } = harness(t, 30);
  const binding = grokBinding(device.id, root, (await create(routes)).thread_id);
  const id = randomUUID();
  const sent = await routes.sendNativeMessage(device, { ...address(binding), operation_id: id, message: 'cancel me' }, auth);
  const task = taskRow(binding, id, sent);
  const check = await routes.cancelNativeTask(device, task, { checkOnly: true, auth });
  assert.equal(check.binding.generationId, sent.native_generation_id);
  await assert.rejects(routes.cancelNativeTask(device, task, { binding: { ...check.binding, turnId: 'other' }, auth }),
    { code: 'native_cancel_turn_changed' });
  const cancel = await routes.cancelNativeTask(device, task, { binding: check.binding, auth });
  assert.equal(cancel.state, 'ACKNOWLEDGED');
  assert.equal((await runtime.find(binding, id).completion.promise).state, 'cancelled');
  assert.equal((await routes.readTaskNativeProgress(device, task)).confirmedCancellation, true);
  const late = { ...address(binding), operation_id: randomUUID(), message: 'late' };
  assert.equal((await routes.sendNativeMessage(device, late, auth)).state, 'UNKNOWN');
  assert.equal(await routes.readNativeSendAcknowledgement(device, late, auth), null);
  await runtime.find(binding, late.operation_id).completion.promise;
  assert.equal((await routes.readNativeSendAcknowledgement(device, late, auth)).native_message_id, late.operation_id);
});

test('Grok contributes a transport-labelled row and PWA permission options without affecting the legacy project', async () => {
  const binding = grokBinding(device.id, root, 'acp/grok/' + randomUUID());
  const { fusionSessionKey } = await import('../../lib/session-library.mjs');
  const old = grokAcp.list;
  const child = 'acp/grok/' + randomUUID(), main = 'acp/grok/' + randomUUID();
  grokAcp.list = async () => [binding.threadId, child, main].map(id => ({ id, cwd: root, title: 'fixture' }));
  try {
    await grokOverview.refresh();
    const api = { sessions: [], windows: [] };
    const excluded = { sessions: new Set([fusionSessionKey(app, child, 'backend'), fusionSessionKey(app, binding.threadId, 'cursor:editor')]),
      mainSessions: new Set([fusionSessionKey(app, main, 'backend')]) };
    const input = { excluded, selectionMatches: (selection, _app, window) => !selection || selection.windowId === window,
      projectId: (app, root) => app + root };
    grokOverview.collect({ ...input, api });
    assert.deepEqual(api.sessions.map(row => [row.threadId, row.transport, row.windowId]), [[binding.threadId, 'cursor:acp', 'backend']]);
    const desktop = { sessions: [], windows: [] };
    grokOverview.collect({ ...input, api: desktop, selection: { windowId: 'cursor:editor' }, selectedThread: binding.threadId });
    assert.deepEqual(desktop.sessions, []);
  } finally { grokAcp.list = old; }
  const permission = { id: '0', title: 'fixture', options: [{ optionId: 'once', kind: 'allow_once' },
    { optionId: 'reject', kind: 'reject_once' }, { optionId: 'global', kind: 'allow_always' }] };
  const turn = { binding, pending: new Map([['0',permission]]) };
  const history = { rows: [{ id: 'image', role: 'user', blocks: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }] }], config: {} };
  const chat = grokUi.chat(binding, history, turn, [], 20);
  assert.equal(chat.waiting, 'approval');
  assert.deepEqual(chat.items[0].images, ['data:image/png;base64,AA==']);
  assert.deepEqual(chat.items[1].actions, ['once','reject']);
  assert.equal(grokUi.chat({ ...binding, deviceId: 'other' }, history, turn, [], 20).items.length, 1);
});

test('registered Grok MCP settles approved, cancelled and queued turns in the persistent ledger', async t => {
  const previous = process.env.RA_CURSOR_BIN;
  process.env.RA_CURSOR_BIN = exe;
  fusionState.initialize();
  const stopDispatch = initializeDurableTaskDispatch(() => true);
  const stopSignals = connectNativeTaskSignals();
  t.after(() => {
    stopSignals();
    stopDispatch?.();
    grokAcp.close();
    if (previous === undefined) delete process.env.RA_CURSOR_BIN;
    else process.env.RA_CURSOR_BIN = previous;
  });
  const peer = addDevice('isolated Grok fixture').device;
  const access = { device: peer, scope: 'ra:read ra:control', client: 'fixture' };
  async function call(side, action, params) {
    const packet = await dispatchCompact(access, 'ra_' + side, { action, params });
    const result = JSON.parse(packet.content[0].text);
    assert(!packet.isError || params.client_request_id === 'grok-fixture-late' && result.state === 'UNKNOWN',
      action + ': ' + JSON.stringify(result));
    return result;
  }
  const read = task_id => runTool(access.device, access.scope, 'get_task', { task_id });
  const first = await call('control', 'submit_task', { app, project_path: root, window_id: 'backend',
    session_policy: 'new', prompt: 'cancel me', client_request_id: 'grok-fixture-start' });
  const live = await until(async () => {
    const status = await read(first.task_id);
    return ['ACKNOWLEDGED','RUNNING'].includes(status.state) && status;
  });
  const queueArgs = { app, project_path: root, continue_task_id: first.task_id, when: 'queue',
    prompt: 'queue fixture', client_request_id: 'grok-fixture-queue' };
  const queue = await call('control', 'submit_task', queueArgs);
  assert.equal(queue.state, 'QUEUED');
  assert.equal((await call('control', 'submit_task', queueArgs)).task_id, queue.task_id);
  await call('control', 'cancel_task', { task_id: first.task_id, client_request_id: 'grok-fixture-cancel' });
  await until(async () => (await read(first.task_id)).state === 'CANCELLED');
  const completed = await until(async () => {
    const status = await read(queue.task_id);
    assert(!['FAILED','UNKNOWN'].includes(status.state), JSON.stringify(status));
    return status.state === 'COMPLETED' && status;
  }, 7000);
  assert.equal(completed.thread_id, live.thread_id);
  assert.equal(completed.output, 'fixture response');
  const original = await call('read', 'operation_status', { operation_id: queue.operation_id });
  assert.equal(original.state, 'QUEUED');
  assert.equal(original.current_task.state, 'COMPLETED');
  const bound = grokBinding(peer.id, root, live.thread_id);
  assert.equal((await grokAcp.history(bound)).rows.filter(row => row.blocks[0]?.text === 'queue fixture').length, 1);
  const follow = await call('control', 'submit_task', { ...queueArgs, when: 'idle', prompt: 'permission', client_request_id: 'grok-fixture-follow' });
  const waiting = await until(async () => {
    const status = await read(follow.task_id);
    assert(!['FAILED','UNKNOWN'].includes(status.state), JSON.stringify(status));
    return status.state === 'WAITING' && status;
  });
  const approval = await call('control', 'approve_task', { task_id: follow.task_id, kind: 'permission', request_id: waiting.pending.id,
    decision: 'once', client_request_id: 'grok-fixture-approval' });
  assert.equal(approval.result.approval_response.state, 'CONFIRMED');
  assert.equal(waiting.pending.kind, 'permission');
  await until(async () => (await read(follow.task_id)).state === 'COMPLETED');
  assert.equal(dispatchCapacity(app).inUse, 0);

  const pwaEvents = [];
  const view = { app, deviceId: peer.id, sel: 1, cdp: null, editorCdp: null, mode: 'chat',
    selectionKey() { return [this.app || '', this.windowId || '', this.threadId || ''].join('|'); },
    replaceBinding(values) { Object.assign(this, values); this.sel++; },
    emit(value) { pwaEvents.push(value); },
    setMode() {}, connectionView: { matchesDelivery: () => true },
  };
  await getAgent(app).ui.adapter.attachBackend.call(view, { project: { root }, newSession: true });
  assert.equal(view.nativeTransport, 'backend');
  const attached = pwaEvents.find(row => row.t === 'attached');
  assert.equal(attached.capabilities.steer, false);
  assert.equal(attached.capabilities.settings, false);
  assert.equal(attached.capabilities.usage, true);
  assert.equal(attached.capabilities.attachments, false);
  const requestId = randomUUID();
  await nativeRoute(view, 'send').call(view, { text: 'sent from PWA', requestId, sel: view.selectionKey() });
  assert(pwaEvents.some(row => row.t === 'sent' && row.requestId === requestId));
  const pwaBinding = grokBinding(peer.id, root, view.threadId);
  await grokAcp.find(pwaBinding, requestId).completion.promise;
  const history = await call('read', 'read_session', { app, window_id: 'backend', thread_id: pwaBinding.threadId });
  assert.equal(history.messages.at(-2).text, 'sent from PWA');
  assert.equal(history.messages.at(-1).text, 'fixture response');

  const oldLimit = grokAcp.ackMs;
  grokAcp.ackMs = 30;
  try {
    const late = await call('control', 'submit_task', { ...queueArgs, when: 'idle', prompt: 'late', client_request_id: 'grok-fixture-late' });
    assert.equal(late.state, 'UNKNOWN');
    const turn = grokAcp.find(bound, late.task_id);
    assert(turn, 'late evidence must reference the original task ID');
    await turn.completion.promise;
    const settled = await until(async () => {
      const status = await read(late.task_id);
      return status.state === 'COMPLETED' && status;
    });
    assert.equal(settled.native_message_id, late.task_id);
    assert.equal((await grokAcp.history(bound)).rows.filter(row => row.blocks[0]?.text === 'late').length, 1);
  } finally { grokAcp.ackMs = oldLimit; }
});

test('Cursor desktop selection launches only its scoped project and rejects mixed transport addresses', async () => {
  const { bindingMethods } = await import('../../server/session/navigation.mjs');
  const { taskSessionKey } = await import('../../server/agents/definitions.mjs');
  const desktop = 'cursor:closed', acp = 'acp/grok/' + randomUUID();
  const route = getAgent(app).ui.navigation;
  assert.notEqual(taskSessionKey(app, { threadId: acp, windowId: 'backend' }),
    taskSessionKey(app, { threadId: acp, windowId: desktop }));
  assert.equal(definition.task.capabilities.sharedSessionDirectory, false);
  assert.throws(() => route.explicitBackendAttach({ id: desktop, threadId: acp }), /不能跨传输/);
  assert.throws(() => route.explicitBackendAttach({ id: app, windowId: 'backend', threadId: 'desktop-thread' }), /不能跨传输/);
  assert.equal(route.explicitBackendAttach({ id: app, threadId: acp }).threadId, acp);
  const call = [];
  const view = { app, windowId: 'backend', nativeTransport: 'backend', threadId: acp,
    selectionKey: () => [app, 'backend', acp].join('|'),
    useProject(...args) { call.push(args); },
  };
  await bindingMethods.attach.call(view, { id: desktop, windowId: desktop, threadId: 'desktop-thread', project: { root } }, []);
  assert.deepEqual(call, [[root, false, 'desktop-thread', '', desktop, { desktopApp: app }]]);
  await assert.rejects(bindingMethods.attach.call(view, { id: desktop, windowId: desktop, threadId: acp }, []), /不能跨传输/);
  await assert.rejects(bindingMethods.attach.call(view, { id: desktop, windowId: desktop, threadId: 'desktop-thread' }, []), /CDP 调试端口/);
});

test('Cursor discovery keeps separate explicit choices and cold ACP attach skips desktop preflight', async t => {
  const { phoneWindows } = await import('../../server/windows.mjs');
  const { bindingMethods } = await import('../../server/session/navigation.mjs');
  const { resolveRoute } = await import('../../server/routes.mjs');
  const navigation = getAgent(app).ui.navigation;
  t.mock.method(grokAcp, 'probe', async () => ({ available: true }));
  const backend = await getAgent(app).ui.adapter.discoverAdditionalWindows();
  const id = 'cursor:cdp-fixture';
  const menu = phoneWindows([{ app, id, ws: 'fixture' }, ...backend], id);
  assert.deepEqual(menu.map(row => [row.id, row.windowId, row.transportLabel]),
    [[id, undefined, undefined], ['cursor:backend', 'backend', 'Grok ACP']]);
  assert.equal(navigation.restoreCompatible(menu[0], menu[1]), false);
  assert.equal(navigation.restoreCompatible(menu[1], menu[0]), false);
  assert.equal(navigation.restoreCompatible(menu[0], { id: 'cursor:other-editor' }), true);
  t.mock.method(grokAcp, 'probe', async () => ({ available: false, reason: 'grok_acp_executable_unavailable' }));
  const request = { t: 'attach', id: 'cursor:backend', initial: true, windowId: 'backend', project: { root } };
  const view = { attach: bindingMethods.attach, app, windowId: id, threadId: '', selectionKey: () => app + '|' + id + '|' };
  await assert.rejects(resolveRoute(view, request.t).pre(view, request), { code: 'grok_acp_executable_unavailable' });
});
