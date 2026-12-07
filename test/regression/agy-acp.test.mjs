import { internalMcpPacket, nativeOperationResult } from './fixtures/internal-mcp.mjs';
import { taskWrites } from '../../server/integrations/ra-mcp/result-view.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AGENT_REGISTRY, getFusionProvider } from '../../server/agents/registry.mjs';
import { AgyRuntime, agyToolCommand } from '../../server/drivers/agy/state.mjs';
import { AgyClient } from '../../server/drivers/agy/client.mjs';
import { agyExecutable } from '../../server/drivers/agy/launcher.mjs';
import { agyBinding, createAgyDriver } from '../../server/drivers/agy/driver.mjs';
import { agyQueue, createAgyQueue } from '../../server/drivers/agy/queue.mjs';
import { createAgyTaskAdapter } from '../../server/drivers/agy/task.mjs';
import { createNativeTaskRoutes } from '../../server/integrations/ra-mcp/native-apps.mjs';
import { assertDriverReceipt } from '../../server/drivers/contract.mjs';
import { dispatchCapacity } from '../../server/agent/dispatch-capacity.mjs';
import { connectNativeTaskSignals } from '../../server/agent/native-task-signals.mjs';
import { SessionBinding } from '../../server/session/binding.mjs';
import { agy } from '../../server/drivers/agy/state.mjs';
import { agyChat } from '../../server/drivers/agy/ui.mjs';
import { addDevice } from '../../lib/auth.mjs';
import { fusionState } from '../../server/fusion/state.mjs';
import { dispatchCompact } from '../../server/integrations/ra-mcp/compact.mjs';
import { initializeDurableTaskDispatch, runTool } from '../../server/integrations/ra-mcp/tools.mjs';
import { readOperationRecord } from '../../server/integrations/ra-mcp/operation-archive.mjs';
import { agyHub } from './fixtures/agy-hub.mjs';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
const root = await fs.mkdtemp(path.join(home, 'agy-project-'));
const other = await fs.mkdtemp(path.join(home, 'agy-other-'));
const bin = await fs.mkdtemp(path.join(home, 'agy-bin-'));
const wrapper = path.join(bin, 'agy');
await fs.writeFile(wrapper, '#!/bin/sh\nexec "$RA_AGY_FIXTURE_NODE" "$RA_AGY_FIXTURE_FILE" "$@"\n', { mode: 0o700 });
const env = { ...process.env, PROXY_FIXTURE: 'wrapper-kept-original-env', RA_AGY_BIN: wrapper, RA_AGY_FIXTURE_NODE: process.execPath,
  RA_AGY_FIXTURE_FILE: fileURLToPath(new URL('./fixtures/agy-acp.mjs', import.meta.url)), AGY_FIXTURE_OTHER: other };
const device = { id: 'fixture-paired' };
const auth = { scope: 'ra:control', allowSession: row => row.workspace === root };
const definition = AGENT_REGISTRY.agy.definition;
const make = ({ ackMs = 1000 } = {}) => {
  const runtime = new AgyRuntime({ home, ackMs,
    connect: settings => AgyClient.connect({ ...settings, env, requestMs: 1000 }) });
  const queue = createAgyQueue({ runtime, file: path.join(root, randomUUID() + '.json'), paired: () => true });
  const driver = createAgyDriver(runtime, queue);
  const task = createAgyTaskAdapter(definition, { runtime, driver });
  const routes = createNativeTaskRoutes(() => ({ agy: { definition, task } }));
  return { runtime, queue, driver, task, routes };
};
async function nativeSession(driver) {
  const { binding, ...receipt } = await driver.session.createSession(agyBinding(device.id, root));
  assertDriverReceipt({ ...receipt, binding });
  return binding;
}
const send = (driver, binding, text, requestId = randomUUID()) => driver.submission.send(binding, { mode: 'start',
  native: { requestId, content: [{ type: 'text', text }] },
}).then(result => result.nativeResult);
async function until(check, timeout = 2500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(15);
  }
  assert.fail('fixture did not reach expected state');
}

test('agy validates the explicit wrapper and does not fall through on failure', async () => {
  assert.deepEqual(await agyExecutable({ env, home }), { file: wrapper, protected: true });
  await assert.rejects(agyExecutable({ env: { ...env, RA_AGY_BIN: 'agy' }, home }), { code: 'agy_wrapper_path_invalid' });
  await assert.rejects(agyExecutable({ env: { ...env, RA_AGY_BIN: path.join(home,'missing') }, home }), { code: 'agy_wrapper_unavailable' });
  const install = path.join(home, '.local', 'opt', 'agy');
  await fs.mkdir(install, { recursive: true });
  const leaf = path.join(install, 'agy');
  await fs.writeFile(leaf, '#!/bin/sh\nexit 75\n', { mode: 0o700 });
  const alias = path.join(bin, 'alias');
  await fs.symlink(leaf, alias);
  for (const target of [leaf, alias, process.execPath]) {
    await assert.rejects(agyExecutable({ env: { ...env, RA_AGY_BIN: target }, home }), {
      code: target === process.execPath ? 'agy_wrapper_required' : 'agy_wrapper_bypass_refused',
    });
  }
  const failed = path.join(bin, 'bad-wrapper');
  await fs.writeFile(failed, '#!/bin/sh\nexit 70\n', { mode: 0o700 });
  await assert.rejects(AgyClient.connect({ env: { ...env, RA_AGY_BIN: failed }, cwd: root, requestMs: 500 }),
    { code: 'agy_handshake_failed', protected: true });
});

test('agy can start a plain native executable without a configured wrapper', async () => {
  const plain = path.join(home, '.local', 'bin', 'agy');
  const cwd = await fs.mkdtemp(path.join(home, 'agy-plain-'));
  const blockedBin = await fs.mkdtemp(path.join(home, 'agy-not-executable-'));
  await fs.mkdir(path.dirname(plain), { recursive: true });
  await fs.symlink(process.execPath, plain);
  await fs.writeFile(path.join(blockedBin, 'agy'), '#!/bin/sh\nexit 71\n');
  // The native Node executable treats the ACP argument as this isolated fixture's entry file.
  await fs.writeFile(path.join(cwd, 'acp'), 'process.argv.push("acp"); import(process.env.RA_AGY_FIXTURE_FILE);\n');
  const plainEnv = { ...env, PATH: blockedBin };
  delete plainEnv.RA_AGY_BIN;
  assert.deepEqual(await agyExecutable({ env: plainEnv, home }), { file: plain, protected: false });
  assert.deepEqual(await agyExecutable({ env: { PATH: path.dirname(plain) }, home: cwd }),
    { file: plain, protected: false });
  const runtime = new AgyRuntime({ home: cwd,
    connect: settings => AgyClient.connect({ ...settings, env: plainEnv, requestMs: 1000 }) });
  try {
    const adapter = createAgyTaskAdapter(definition, { runtime, driver: createAgyDriver(runtime) });
    const routes = createNativeTaskRoutes(() => ({ agy: { definition, task: adapter } }));
    const info = await routes.discoverNativeApps(device, auth.allowSession);
    assert.equal(info.apps.agy.available, true);
    assert.equal(info.apps.agy.compatibility.transports[0].protected, false);
  } finally { runtime.close(); }
});

test('agy distinguishes an absent CLI from a configured wrapper that failed to start', async () => {
  const missing = await fs.mkdtemp(path.join(home, 'agy-missing-cli-'));
  await assert.rejects(agyExecutable({ env: { PATH: missing }, home: missing }),
    { code: 'agy_cli_unavailable', protected: false });
  const runtime = new AgyRuntime({ home: root, connect: settings => AgyClient.connect({
    ...settings, env: { ...env, PATH: bin, RA_AGY_BIN: path.join(missing, 'agy') }, requestMs: 1000,
  }) });
  try {
    const { acpDiagnostic, ...report } = await runtime.probe();
    assert.deepEqual(report, { available: false, reason: 'agy_wrapper_unavailable', protected: true });
    assert.equal(acpDiagnostic.stage, 'resolve_executable');
    assert.equal(acpDiagnostic.protected, true);
  } finally { runtime.close(); }
});

test('agy shipped launch targets contain no literal installation bypass', async () => {
  const candidate = fileURLToPath(new URL('../..', import.meta.url));
  const banned = ['.local','opt','agy','agy'].join('/');
  for (const dir of ['server/drivers/agy','scripts/acceptance','scripts/deploy']) {
    for (const filename of await fs.readdir(path.join(candidate,dir), { recursive: true })) {
      if (!/\.(?:mjs|sh|js)$/.test(filename)) continue;
      const source = await fs.readFile(path.join(candidate, dir, filename), 'utf8');
      assert(!source.includes(banned), filename);
    }
  }
});

test('relay startup includes the Antigravity queue lifecycle and registers its capacity source', async () => {
  const { AGENT_LIFECYCLES } = await import('../../server/agents/registry.mjs');
  const lifecycle = AGENT_LIFECYCLES?.find(entry => entry.start === agyQueue.start);
  assert(lifecycle, 'relay startup must use lifecycles from the full agent registry');
  assert.equal(lifecycle.authorizeQueue, agyQueue.authorize);
  const stop = lifecycle.start();
  try {
    assert(dispatchCapacity('agy', { details: true }).sources.some(row => row.source === 'agy-acp-queue'));
  } finally {
    stop();
  }
});

test('Fusion reads the single-tab model rows emitted by the native agy wrapper', async () => {
  const executable = path.join(bin, 'agy-model-directory');
  await fs.writeFile(executable, [
    '#!/bin/sh',
    '[ "$#" -eq 1 ] && [ "$1" = models ] || exit 126',
    "printf '%s\\n' 'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)' " +
      "'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)' " +
      "'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)' " +
      "'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)'",
    '',
  ].join('\n'), { mode: 0o700 });
  const previous = process.env.RA_AGY_BIN;
  process.env.RA_AGY_BIN = executable;
  try {
    assert.deepEqual(await getFusionProvider('agy').models(root), [
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['high', 'xhigh', 'medium', 'low'] },
    ]);
  } finally {
    if (previous === undefined) delete process.env.RA_AGY_BIN;
    else process.env.RA_AGY_BIN = previous;
  }
});

test('agy discovery filters by canonical cwd and loads only the requested transcript', async () => {
  const { runtime, driver, routes } = make();
  try {
    const binding = await nativeSession(driver);
    const info = await routes.discoverNativeApps(device, auth.allowSession);
    assert.equal(info.apps.agy.compatibility.transports[0].protocol_version, 1);
    assert.equal(info.apps.agy.compatibility.transports[0].protected, true);
    assert.equal(info.apps.agy.compatibility.transports[0].versions.cli, '1.5.23');
    const rows = await driver.session.listSessions(root);
    assert.deepEqual(rows.map(row => row.sessionId), [binding.threadId]);
    await assert.rejects(driver.session.readHistory({ ...binding, projectPath: other }), { code: 'native_project_context_mismatch' });
    const result = await send(driver, binding, 'normal fixture');
    assert.equal((await result.completion.promise).state, 'completed');
    await driver.session.manageSession(binding, { action: 'close' });
    const history = await driver.session.readHistory(binding);
    assert.deepEqual(history.map(row => row.role), ['user','assistant']);
    assert(history.every(row => row.nativeId === null));
    assert(!JSON.stringify(info).includes('synthetic excluded'));
  } finally { runtime.close(); }
});

test('agy MCP binds its original ACP reply and stops the exact running session', async () => {
  const { runtime, driver, routes } = make();
  try {
    const binding = await nativeSession(driver);
    const id = randomUUID();
    const address = { app:'agy', thread_id:binding.threadId, project_path:root };
    const capture = [];
    const sent = await routes.sendNativeMessage(device, { ...address, message:'hold fixture', operation_id:id }, { ...auth, beforeSubmit: proof => capture.push(proof) });
    assert.equal(sent.state, 'ACKNOWLEDGED');
    assert.equal(sent.native_submit_observation.receipt_id_kind, 'acp_request');
    assert.deepEqual(capture.map(row => row.requestId), [id]);
    const task = { ...address, project:root, task_id:id, device:device.id, native_request_id:id, native_message_id:id, native_turn_id:id };
    const ready = await routes.cancelNativeTask(device, task, { auth, checkOnly:true });
    assert.equal(ready.binding.turnId,id);
    const ack = await routes.cancelNativeTask(device, task, { auth, binding:ready.binding });
    assert.equal(ack.state,'ACKNOWLEDGED');
    const cancelled = await until(async () => {
      const progress = await routes.readTaskNativeProgress(device, task);
      return progress.confirmedCancellation && progress;
    });
    assert.equal(cancelled.nativeTurnId,id);
  } finally { runtime.close(); }
});

test('agy MCP returns WAITING and only answers the once option of the bound native request', async () => {
  const { runtime, driver, routes } = make();
  try {
    const binding = await nativeSession(driver), id = randomUUID();
    const address = { app:'agy', thread_id:binding.threadId, project_path:root };
    const sent = await routes.sendNativeMessage(device, { ...address, message:'permission fixture', operation_id:id }, auth);
    assert.equal(sent.pending?.kind,'permission');
    const task = { ...address, project:root, task_id:id, device:device.id, native_request_id:id,
      native_message_id:id, native_turn_id:id, pending:sent.pending };
    await assert.rejects(routes.prepareNativeTaskApproval(device, task, { request_id:'another-request', decision:'once' }, auth),
      { code:'native_approval_not_current' });
    const review = await routes.prepareNativeTaskApproval(device, task, { request_id:sent.pending.id, decision:'once' }, auth);
    assert.equal(await review.submit(),true);
    assert.equal((await runtime.find(binding,id).completion.promise).state,'completed');
  } finally { runtime.close(); }
});

test('agy ACP verifies the actual CommandLine and discards ambiguous or truncated approval evidence', async () => {
  const { runtime, driver, routes } = make();
  try {
    const binding = await nativeSession(driver);
    const sent = await routes.sendNativeMessage(device, { app:'agy', thread_id:binding.threadId, project_path:root,
      message:'permission fixture', operation_id:randomUUID() }, auth);
    assert.equal(sent.pending.command,"printf 'RA_AGY_PERMISSION_FIXTURE'");
    assert.equal(agyToolCommand({ kind:'execute', rawInput:{ CommandLine:'printf safe',command:'printf different' } }),undefined);
    assert.equal(agyToolCommand({ kind:'execute', rawInput:{ CommandLine:'x'.repeat(2001) } }),undefined);
    assert.equal(agyToolCommand({ kind:'read', rawInput:{ CommandLine:'printf ignored' } }),undefined);
    assert.equal(agyToolCommand({ kind:'execute', rawInput:{ command:'printf legacy' } }),'printf legacy');
  } finally { runtime.close(); }
});

test('agy settings read back native values and attachments stay within the exact project', async () => {
  const { runtime, driver } = make();
  try {
    const binding = await nativeSession(driver);
    assert.equal((await driver.settings.readSettings(binding,'model')).value,'gemini-fixture');
    assert.equal((await driver.settings.updateSettings(binding,'effort','low')).value,'low');
    assert.equal((await driver.settings.updateSettings(binding,'permission','plan')).value,'plan');
    await assert.rejects(driver.settings.updateSettings(binding,'effort','invented'), { code:'native_setting_not_available' });
    const file = path.join(root,'fixture.txt');
    await fs.writeFile(file,'synthetic attachment');
    const input = await driver.files.prepareContent(binding, 'fixture', { file_references:['fixture.txt'],
      attachments:['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='] });
    assert.deepEqual(input.map(row => row.type),['text','image','resource']);
    await assert.rejects(driver.files.prepareContent(binding, '', { file_references:['../outside'] }), { code:'agy_invalid_attachment' });
    const { nativeResult: turn } = await driver.submission.send(binding, { mode:'start', native:{ requestId:randomUUID(), content:input } });
    await turn.completion.promise;
    assert.equal((await driver.session.readHistory(binding))[0].blocks[1].type,'image');
  } finally { runtime.close(); }
});

test('agy preserves native tool IDs and projects replayed resource links without inventing image history', async () => {
  const { runtime, driver, routes } = make();
  try {
    const binding = await nativeSession(driver);
    await (await send(driver,binding,'native replay fixture')).completion.promise;
    await driver.session.manageSession(binding,{action:'close'});
    const history = await routes.readNativeSession(device,{ app:'agy',thread_id:binding.threadId,project_path:root },{ auth });
    const tool = history.messages.find(row => row.role === 'tool');
    assert.equal(tool.id,'call_13812095973153810846');
    assert.equal(tool.tool.content[0].content.text,'fixture');
    assert.equal(history.native_image_history,'unavailable');
    const attachment = history.messages.flatMap(row => row.attachments)[0];
    assert.deepEqual(attachment,{ type:'resource_link', name:'synthetic-source.txt',mime_type:'text/plain',
      uri:'file://' + root + '/synthetic-source.txt' });
    const chat = agyChat(binding,await driver.session.readHistory(binding));
    assert(chat.items.some(row => row.t.includes('@synthetic-source.txt')));
    assert.deepEqual(chat.items.filter(row => row.k === 'tool').map(({i,kind,cmd,output}) => [i,kind,cmd,output]),
      [['call_13812095973153810846','command',"printf 'fixture'",'fixture']]);
  } finally { runtime.close(); }
});

test('agy queue is persistent, withdrawable and starts one original request after the holder', async () => {
  const { runtime, driver, queue } = make();
  fusionState.initialize();
  const stop = queue.start();
  try {
    const original = await nativeSession(driver);
    const binding = { ...original, origin:'pwa' };
    const holder = await send(driver,binding,'hold fixture');
    await driver.submission.readReceipt(holder);
    const id = randomUUID(), removed = randomUUID();
    queue.enqueue(binding,{ requestId:id,text:'queue fixture' });
    queue.enqueue(binding,{ requestId:removed,text:'withdraw fixture' });
    queue.action(binding,removed,'remove');
    assert.deepEqual(queue.list(binding).map(row => row.id),[id]);
    assert.equal(runtime.find(binding,id),null);
    assert.equal(dispatchCapacity('agy').inUse,1);
    await driver.control.cancel(binding,{ turn:holder });
    await holder.completion.promise;
    const queued = await until(() => runtime.find(binding,id));
    assert.equal((await queued.completion.promise).state,'completed');
    assert.equal(runtime.find(binding,removed),null);
    assert.equal(runtime.find(binding,id),queued);
  } finally { stop(); runtime.close(); }
});

test('agy restores queued intents without resending a dispatch interrupted at the native boundary', async () => {
  const { runtime, driver } = make();
  const binding = await nativeSession(driver);
  const file = path.join(root, randomUUID() + '.json');
  const options = { runtime, file, paired: () => true };
  const original = createAgyQueue(options);
  const ready = randomUUID(), interrupted = randomUUID();
  original.enqueue(binding,{ requestId:ready,text:'queued before restart' });
  original.enqueue(binding,{ requestId:interrupted,text:'write boundary already crossed' });
  const rows = JSON.parse(await fs.readFile(file,'utf8'));
  rows.find(row => row.id === interrupted).state = 'SUBMITTING';
  await fs.writeFile(file,JSON.stringify(rows));
  const restored = createAgyQueue(options);
  const stop = restored.start();
  try {
    assert.equal(restored.action(binding,interrupted,'read').state,'UNKNOWN');
    const turn = await until(() => runtime.find(binding,ready));
    await turn.completion.promise;
    assert.equal(turn.state,'completed');
    assert.equal(runtime.find(binding,interrupted),null);
  } finally { stop(); runtime.close(); }
});

test('agy keeps a late ACK on the same ACP request and recovers a fresh connection after exit', async () => {
  const { runtime, driver } = make({ ackMs: 30 });
  try {
    const binding = await nativeSession(driver), id = randomUUID();
    const late = await send(driver,binding,'late fixture',id);
    assert.equal((await driver.submission.readReceipt(late)).outcome,'unknown');
    assert.equal((await late.completion.promise).state,'completed');
    assert.equal((await driver.submission.readReceipt(late)).ids.nativeRequestId,id);
    const exited = await send(driver,binding,'exit fixture');
    assert.equal((await exited.completion.promise).state,'unknown');
    assert.equal(exited.reason,'agy_connection_closed');
    const next = await nativeSession(driver);
    assert.notEqual(next.threadId,binding.threadId);
    assert.equal(runtime.find(binding,id),late);
    const authTurn = await send(driver,next,'auth fixture');
    assert.equal((await authTurn.completion.promise).reason,'agy_authentication_failed');
    assert.equal((await driver.runtime.probe()).available,false);
  } finally { runtime.close(); }
});


test('agy registered PWA and Fusion reuse ACP for a send, permissions and a worker turn', async () => {
  Object.assign(process.env, env);
  const peer = addDevice('agy browser fixture', { publicKey: generateKeyPairSync('ec', { namedCurve:'prime256v1' })
    .publicKey.export({ format:'der',type:'spki' }).toString('base64url') }).device;
  const { adapter, native: transports } = AGENT_REGISTRY.agy.ui;
  const events = [];
  const view = { app:'', deviceId:peer.id, sel:0, connectionView:{ matchesDelivery:() => true },
    selectionKey() { return [this.app || '',this.windowId || '',this.threadId || ''].join('|'); },
    replaceBinding(changes) { SessionBinding.commit(this,changes,true); },
    emit(message) { events.push(message); },
    setMode() {}, stopChatUpdates() {},
  };
  const provider = getFusionProvider('agy');
  try {
    assert.deepEqual(await provider.models(root), [{ id:'gemini-fixture',label:'Gemini Fixture',efforts:['high','low'] }]);
    await adapter.attach.call(view,{ project:{ root } });
    const initial = events.findLast(event => event.t === 'attached');
    assert.equal(initial.windowId, root);
    assert.equal(initial.threadId, '');
    assert.equal(initial.capabilities.usage, true);
    assert.equal(initial.capabilities.editor, false);
    const req = randomUUID();
    await fs.writeFile(path.join(root,'reference sample.txt'),'synthetic browser attachment');
    await adapter.mentionQuery.call(view,'reference','',1,'@');
    const [mention] = events.at(-1).rows;
    assert.equal(mention.path,'reference sample.txt');
    await transports.headless.routes.send.call(view,{ sel:view.selectionKey(),requestId:req,text:'permission fixture',mentions:[mention] });
    const receipt = await until(() => events.find(row => row.t === 'sent' && row.requestId === req));
    assert.equal(receipt.materializedFrom, initial.sel);
    assert.equal(receipt.sel, view.selectionKey());
    assert.equal(events.findLast(event => event.t === 'attached').threadId, view.threadId);
    const turn = agy.active.get(view.threadId);
    assert.equal(agy.sessions.get(view.threadId).rows[0].blocks[1].type,'resource');
    const pending = [...turn.pending.values()][0];
    assert(pending);
    await transports.headless.routes.refresh.call(view);
    const approvalView = events.findLast(event => event.t === 'chat').chat;
    assert.equal(approvalView.waiting, 'approval');
    assert.equal(approvalView.waitingText, pending.command || pending.title);
    assert(approvalView.items.some(row => row.i === 'permission:' + pending.id && row.actions.includes('once')));
    assert.equal(await transports.headless.routes.click.call(view,{
      sel:view.selectionKey(),item:'permission:' + pending.id,actionId:'once',
    }),true);
    await turn.completion.promise;
    assert.equal(turn.state,'completed');
    await transports.headless.routes.refresh.call(view);
    assert(events.at(-1).chat.items.some(row => row.k === 'assistant' && row.t === 'synthetic reply'));
    const native = await provider.create(null,null,{ root });
    const context = await provider.open({ id:'fixture-fusion', threadId:native.threadId, project:{ root } });
    const id = randomUUID();
    await assert.rejects(provider.prepareTask(context,{ id },{ access:'read' }),/只读沙箱/);
    await provider.prepareTask(context,{ id },{ access:'write' });
    assert((await provider.submit(null,context,{ requestId:id,text:'fixture worker' })).turnId);
    const settled = await until(async () => {
      const snapshot = await provider.readTurn(null,context,{ attemptId:id });
      return snapshot.completed && snapshot;
    });
    assert.equal(settled.text,'synthetic reply');
  } finally { agy.close(); }
});

test('agy Fusion Main injects a modern stdio MCP server before prompt and confirms the exact consumed result', async () => {
  Object.assign(process.env, env);
  const provider = getFusionProvider('agy');
  const id = randomUUID(), bindingId = 'isolated-fusion-main';
  const run = { main:{ bindingId } };
  const spec = { role:'main',root,tools:[{ name:'ra_fusion',description:'synthetic workbench tool',inputSchema:{type:'object'} }],
    instructions:'synthetic workbench',beforeCreate:() => {} };
  const oldTiming = process.env.RA_TASK_TIMING;
  process.env.RA_TASK_TIMING = JSON.stringify({ fusion_tool_receipt:150 });
  let context;
  try {
    const native = await provider.create(null,null,spec);
    const binding = { role:'main',id:bindingId,threadId:native.threadId,project:{root} };
    context = await provider.open(binding);
    await assert.rejects(provider.submit(null,context,{ requestId:id,text:'premature prompt' }),{code:'agy_fusion_mcp_not_ready'});
    assert.deepEqual(await provider.bindController(null,context,run,spec),{profileReady:true});
    assert.equal((await provider.submit(null,context,{ requestId:id,text:'fusion round-trip fixture' })).turnId,id);
    const [request] = await until(() => {
      const requests = provider.toolRequests(null,context);
      return requests.length && requests;
    });
    assert.deepEqual(request.params, { threadId:native.threadId,turnId:id,callId:'call_13383432806311205799',
      tool:'ra_fusion',arguments:{action:'create_work',input:'{}'} });
    assert.equal(await provider.toolReplyReceipt(null,context,{
      native:request.params,codexReceipt:{transport:'mcp',tool:'ra_fusion'},
    }),null);
    const result = { success:true,contentItems:[{type:'inputText',text:'isolated workbench tool result'}] };
    provider.replyTool(null,context,request,result);
    const receipt = await until(() => provider.toolReplyReceipt(null,context,{
      native:request.params,codexReceipt:{transport:'mcp',tool:'ra_fusion'},
    }));
    assert.deepEqual(receipt.result,result);
    assert.deepEqual(receipt.arguments,request.params.arguments);
    const first = agy.find(context.ref,id);
    await first.completion.promise;
    assert.equal(first.state,'completed');
    const ordinary = { ...context.ref, origin:'mcp' };
    await assert.rejects(agy.start(ordinary,{requestId:randomUUID(),content:[{type:'text',text:'mismatched owner'}]}),{code:'native_session_claimed'});
    await assert.rejects(agy.updateSetting(ordinary,'effort','low'),{code:'native_session_claimed'});
    await assert.rejects(agy.closeSession(ordinary),{code:'native_session_claimed'});
    const rejected = randomUUID();
    assert(await provider.submit(null,context,{requestId:rejected,text:'unbound tool fixture'}));
    await agy.find(context.ref,rejected).completion.promise;
    assert.deepEqual(provider.toolRequests(null,context),[]);
    await provider.unbindController(null,context);
    await agy.closeSession(context.ref);
    await provider.bindController(null,context,run,spec);
    assert(agy.sessions.get(native.threadId)?.tools);
  } finally {
    if (context) {
      await provider.unbindController(null,context);
      await agy.closeSession(context.ref).catch(() => {});
    }
    await agy.close();
    if (oldTiming === undefined) delete process.env.RA_TASK_TIMING;
    else process.env.RA_TASK_TIMING = oldTiming;
  }
});

test('agy PWA uses the exact bound Fusion Main tools for send and native approval', async () => {
  Object.assign(process.env, env);
  const provider = getFusionProvider('agy');
  const { routes } = AGENT_REGISTRY.agy.ui.native.headless;
  const bindingId = 'pwa-fusion-main';
  const spec = { role:'main', root, instructions:'synthetic workbench', tools:[
    { name:'ra_fusion', description:'synthetic workbench tool', inputSchema:{ type:'object' } },
  ] };
  let context;
  try {
    const { threadId } = await provider.create(null,null,spec);
    const binding = { id:bindingId, app:'agy', role:'main', threadId, project:{ root } };
    const run = { main:{ bindingId }, bindings:[binding] };
    context = await provider.open(binding);
    const events = [];
    const view = { app:'agy', deviceId:'paired-pwa-fusion', windowId:root, threadId, sel:0,
      fusionRun:run, fusionWorker:() => ({ controller:{ context } }), acpWindowView:{ count:80 },
      connectionView:{ matchesDelivery:() => true },
      selectionKey() { return ['agy',this.windowId,this.threadId].join('|'); },
      emit(message) { events.push(message); },
    };
    const requestId = randomUUID();
    await assert.rejects(routes.send.call(view,{ sel:view.selectionKey(), requestId, text:'premature prompt' }),
      { code:'agy_fusion_mcp_not_ready' });
    assert(!agy.active.has(threadId));
    await provider.bindController(null,context,run,spec);
    const otherView = { ...view, fusionRun:null };
    await assert.rejects(routes.send.call(otherView,{ sel:view.selectionKey(), requestId, text:'wrong workbench' }),
      { code:'native_session_claimed' });
    await routes.send.call(view,{ sel:view.selectionKey(), requestId, text:'fusion round-trip fixture' });
    const [call] = await until(() => provider.toolRequests(null,context).length && provider.toolRequests(null,context));
    assert.equal(call.params.threadId,threadId);
    assert.equal(call.params.turnId,requestId);
    provider.replyTool(null,context,call,{ success:true, contentItems:[{ type:'inputText',text:'isolated workbench tool result' }] });
    const turn = agy.find(context.ref,requestId);
    await turn.completion.promise;
    assert.equal(turn.state,'completed');
    assert(await until(() => events.find(row => row.t === 'sent' && row.requestId === requestId)));
    await routes.send.call(view,{ sel:view.selectionKey(), requestId:randomUUID(), text:'permission fixture' });
    const active = agy.active.get(threadId);
    const pending = await until(() => [...active.pending.values()][0]);
    assert.equal(await routes.click.call(view,{ sel:view.selectionKey(), item:'permission:' + pending.id, actionId:'once' }),true);
    await active.completion.promise;
    assert.equal(active.state,'completed');
  } finally {
    if (context) {
      await provider.unbindController(null,context);
      await agy.closeSession(context.ref).catch(() => {});
    }
    await agy.close();
  }
});

test('agy registered MCP persists a busy-session queue and settles on the original task ID', async t => {
  Object.assign(process.env, env);
  fusionState.initialize();
  const stop = initializeDurableTaskDispatch(() => true);
  agyQueue.authorize(() => true);
  const stopSignals = connectNativeTaskSignals();
  const peer = addDevice('agy MCP fixture', { publicKey: generateKeyPairSync('ec', { namedCurve:'prime256v1' })
    .publicKey.export({ format:'der',type:'spki' }).toString('base64url') }).device;
  const access = { device:peer,scope:'ra:read ra:control',client:'fixture' };
  const hub = await agyHub(t, access);
  async function call(side, action, params, remote = false) {
    if (taskWrites.has(action) || action === 'operation_status') params = { ...params, detail: true };
    const packet = side.startsWith('internal-') ? await internalMcpPacket(runTool, access, side, action, params)
      : remote ? await hub.call(side, action, params) : await dispatchCompact(access,'ra_' + side,{ action,params });
    const result = JSON.parse(packet.content[0].text);
    assert(!packet.isError || params.client_request_id === 'agy-fixture-late' && result.state === 'UNKNOWN',
      action + ': ' + JSON.stringify(result));
    return result;
  }
  const read = task_id => call('internal-read','get_task',{ task_id });
  try {
    const first = await call('control','submit_task',{ app:'agy',project_path:root,prompt:'hold fixture',
      session_policy:'new',client_request_id:'agy-fixture-first' }, true);
    const running = await until(async () => {
      const result = await read(first.task_id);
      return ['RUNNING','ACKNOWLEDGED'].includes(result.state) && result;
    });
    const args = { app:'agy',project_path:root,prompt:'queue fixture',when:'queue',
      continue_task_id:first.task_id,client_request_id:'agy-fixture-queued' };
    const address = { app:'agy', project_path:root, thread_id:running.thread_id };
    const direct = await call('control','send_message',{ ...address, message:'withdraw this', when:'queue',
      client_request_id:'agy-fixture-direct-queue' }, true);
    const queue = await call('read','read_session',{ ...address, view: 'queue' },true);
    assert.equal(queue.items[0].id,direct.result.queue_id);
    assert.deepEqual(queue.capabilities, { read: true, edit: 'inPlace', clear: true, send: 'onIdle', steer: false });
    const removal = await call('control','queue_action',{ ...address, action:'remove', queue_id:direct.result.queue_id,
      client_request_id:'agy-fixture-remove' }, true);
    const trace = await call('internal-read','read_task_diagnostics',{ operation_id:removal.operation_id }, true);
    assert(trace.traces.flatMap(row => row.events).some(row => row.phase === 'receipt'
      && row.action === 'queue_action' && row.transport === 'agy:acp' && row.confirmation === 'cancelled'));
    assert.deepEqual((await call('read','read_session',{ ...address, view: 'queue' },true)).items,[]);
    const queued = await call('control','submit_task',args,true);
    assert.equal(queued.result.state,'QUEUED');
    assert.equal((await call('control','submit_task',args)).task_id,queued.task_id);
    await call('control','cancel_task',{ task_id:first.task_id,client_request_id:'agy-fixture-cancel' }, true);
    await until(async () => (await read(first.task_id)).state === 'CANCELLED');
    let last;
    const settled = await until(async () => {
      const result = last = await read(queued.task_id);
      assert(!['FAILED','UNKNOWN'].includes(result.state), JSON.stringify(result));
      return result.state === 'COMPLETED' && result;
    }, 6500).catch(error => { throw Error(error.message + ': ' + JSON.stringify(last)); });
    assert.equal(settled.thread_id,running.thread_id);
    assert.equal((await read(first.task_id)).state,'CANCELLED');
    assert.equal(settled.output,'synthetic reply');
    assert.equal(agy.sessions.get(running.thread_id).rows.filter(row => row.requestId === queued.task_id).length,1);
    const receipt = await call('read','operation_status',{ operation_id:queued.operation_id });
    assert.equal(receipt.state,'QUEUED');
    assert.equal(receipt.current_task.state,'COMPLETED');
    const follow = await call('control','submit_task',{ ...args,when:'idle',client_request_id:'agy-fixture-approval',prompt:'permission fixture' });
    const waiting = await until(async () => {
      const result = await read(follow.task_id);
      return result.state === 'WAITING' && result;
    });
    assert.equal(waiting.pending.kind,'permission');
    const approval = await call('control','approve_task',{ task_id:follow.task_id,kind:'permission',
      request_id:waiting.pending.id,decision:'once',client_request_id:'agy-fixture-permission-once' }, true);
    assert.equal(approval.result.approval_response.state,'CONFIRMED');
    await until(async () => (await read(follow.task_id)).state === 'COMPLETED');
    assert.equal(dispatchCapacity('agy').inUse,0);
    const originalTimeout = agy.ackMs;
    agy.ackMs = 30;
    try {
      const late = await call('control','submit_task',{ ...args, when:'idle',
        client_request_id:'agy-fixture-late', prompt:'late fixture' });
      assert.equal(late.result.state,'UNKNOWN');
      assert.equal(nativeOperationResult(readOperationRecord, late).unknown_origin.window,'agy_acceptance');
      const turn = agy.find(agyBinding(peer.id,root,running.thread_id),late.task_id);
      await turn.completion.promise;
      const result = await read(late.task_id);
      assert.equal(result.state,'COMPLETED');
      assert.equal(result.native_message_id,late.task_id);
      assert.equal(agy.sessions.get(running.thread_id).rows.filter(row => row.requestId === late.task_id).length,1);
    } finally { agy.ackMs = originalTimeout; }
    const sessions = await call('read','list_sessions',{ app:'agy' },true);
    const row = sessions.sessions.find(item => item.thread_id === running.thread_id);
    assert.equal(row.transport,'agy:acp');
    assert.equal(row.window_id,undefined);
    assert.equal((await call('read','read_session',address,true)).transport,'agy:acp');
    assert.equal((await call('internal-read','list_dispatch_capacity',{ app:'agy' , detail: true},true)).capacity[0].in_use,0);
    assert.equal((await call('internal-read','list_task_unknown_sources',{ app:'agy' },true)).total,0);
    assert.equal((await call('internal-control','reconcile_task',{ task_id:queued.task_id,client_request_id:'agy-fixture-reconcile' },true)).result.state,'COMPLETED');
    const setting = await call('read','read_session',{ view: 'settings', ...address,kind:'effort' },true);
    assert.equal(setting.value,'high');
    const write = await call('control','set_session_setting',{ ...address,kind:'effort',value:'low',
      client_request_id:'agy-fixture-effort' },true);
    assert.equal(write.result.value,'low');
    assert.deepEqual((await call('read','read_session',{ ...address, view: 'actions' },true)).actions,['close']);
    const directIdle = await call('control','send_message',{ ...address,message:'hold fixture',
      client_request_id:'agy-fixture-direct-idle' },true);
    assert.equal(directIdle.state,'ACKNOWLEDGED');
    const size = () => call('internal-read','list_dispatch_capacity',{ app:'agy' , detail: true},true);
    assert.equal((await size()).capacity[0].in_use,1);
    const directTurn = agy.find(agyBinding(peer.id,root,running.thread_id),directIdle.operation_id);
    agy.cancel(directTurn);
    await directTurn.completion.promise;
    assert.equal((await size()).capacity[0].in_use,0);
    const close = await call('control','manage_session',{ ...address,action:'close',client_request_id:'agy-fixture-close' },true);
    assert.equal(close.result.action,'close');
    assert.equal(agy.sessions.has(running.thread_id),false);
  } finally { stopSignals(); stop?.(); agyQueue.authorize(undefined); agy.close(); }
});
