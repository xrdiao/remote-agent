import { prepareTaskInput } from '../../server/core/task-input.mjs';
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
import { createNativeTaskRoutes } from '../../server/core/native-apps.mjs';
import { addDevice } from '../../lib/auth.mjs';
import { FusionAgent } from '../../server/fusion/agent.mjs';
import { FusionRunner } from '../../server/fusion/runner.mjs';
import { FusionState, fusionProject, fusionState, newFusionRun } from '../../server/fusion/state.mjs';
import { FusionStore } from '../../server/core/fusion-store.mjs';
import { connectNativeTaskSignals } from '../../server/core/native-task-signals.mjs';
import { dispatchCapacity } from '../../server/core/dispatch-capacity.mjs';
import { dispatchCompact } from '../../server/integrations/ra-mcp/compact.mjs';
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
