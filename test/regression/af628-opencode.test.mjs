import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import test from 'node:test';
import { agentDefinitions } from '../../server/agents/definitions.mjs';
import { OpenCodeClient } from '../../server/drivers/opencode/client.mjs';
import { openCodeBinding } from '../../server/drivers/opencode/driver.mjs';
import { OpenCodeState } from '../../server/drivers/opencode/state.mjs';
import { createOpenCodeTaskAdapter } from '../../server/drivers/opencode/task.mjs';
import { progressResult } from '../../server/session/execution-evidence.mjs';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
const thread = 'ses_fixture';
const project = homedir();
const binding = openCodeBinding(thread, project, 'fixture-device');
const identity = { device: 'fixture-device', auth: { scope: 'ra:read' } };
const row = { id: thread, directory: project, time: { created: 1 } };
const task = {
  app: 'opencode', thread_id: thread, task_id: 'fixture-task', state: 'UNKNOWN',
  native_request_id: 'pwa-submit-key', native_message_id: 'msg_user', native_turn_id: 'msg_user',
  prompt: 'fixture prompt', note: 'native_idle_without_terminal_result',
};
const user = { info: { id: 'msg_user', sessionID: thread, role: 'user', time: { created: 1 } },
  parts: [{ id: 'prt_input', type: 'text', text: task.prompt }] };
const reply = (fields, parts = []) => ({
  info: { id: 'msg_reply', sessionID: thread, role: 'assistant', parentID: user.info.id,
    time: { created: 2, completed: 5 }, ...fields },
  parts,
});
const turnAborted = { name: 'MessageAbortedError', data: { message: 'Aborted' } };
const pending = { id: 'per_fixture', sessionID: thread, permission: 'bash', patterns: ['fixture'],
  metadata: {}, tool: { messageID: 'msg_reply', callID: 'call_fixture' } };
const denied = (kind = 'permission') => reply({ finish: 'tool-calls' }, [
  { id: 'prt_tool', sessionID: thread, messageID: 'msg_reply', callID: 'call_fixture', type: 'tool',
    tool: kind === 'question' ? 'question' : 'bash', state: { status: 'error', time: { start: 2, end: 4 },
      error: kind === 'question' ? 'The user dismissed this question'
        : 'The user rejected permission to use this specific tool call.' } },
]);

function fixture(history, { status = {}, permissions = [], questions = [], connected = true, failStatus = false } = {}) {
  const calls = [];
  const client = new OpenCodeClient();
  client.request = async (path, options) => {
    assert(!options?.method || options.method === 'GET', 'observation must remain read-only');
    calls.push(path);
    if (path === '/session/' + thread) return row;
    if (path === '/session/' + thread + '/message') return history;
    if (path === '/session/status' && failStatus) throw new DOMException('Disconnected', 'AbortError');
    if (path === '/session/status') return status;
    if (path === '/permission') return permissions;
    if (path === '/question') return questions;
    if (path === '/global/health') return { healthy: true, version: '1.19.6' };
    assert.fail('Unexpected endpoint: ' + path);
  };
  client.messages = async () => ({ rows: history });
  const state = new OpenCodeState(client);
  state.connected = connected;
  state.connect = async () => {};
  const adapter = createOpenCodeTaskAdapter(agentDefinitions.opencode, { state, allowWorkspace: () => true });
  const observe = async (expected = task, method = 'readProgress') => {
    const result = await adapter[method](binding, { task: expected }, identity);
    return { result, projected: progressResult(result, binding, expected) };
  };
  return { state, calls, adapter, observe };
}

test('a PWA native abort closes the exact turn without a Core cancel operation', async () => {
  const { state, observe } = fixture([user, reply({ error: turnAborted })]);
  state.statuses.set(thread, { type: 'busy' }); // SSE has not caught up with the REST snapshot.
  const { result, projected } = await observe();
  assert.equal(result.state, 'cancelled');
  assert.equal(result.proof.exactIds.nativeRequestId, task.native_request_id);
  assert.equal(projected.confirmedCancellation, true);
  assert.equal(projected.adapterResultId, 'msg_reply');
  assert.equal(projected.confirmedFailure, false);
});

test('an explicit cancel still requires transcript evidence after its HTTP acknowledgement', async () => {
  const expected = { ...task, cancel_requested: true, cancel_acknowledged: true, cancel_operation_id: 'cancel-fixture',
    native_request_id: task.task_id };
  const { projected } = await fixture([user, reply({ error: turnAborted })]).observe(expected, 'verifyCancel');
  assert.equal(projected.confirmedCancellation, true);
  assert.equal(projected.dispatchOccupancy, 'clear');
  const idleWithoutReply = await fixture([user]).observe(expected, 'verifyCancel');
  assert.equal(idleWithoutReply.projected.confirmedCancellation, false);
});

test('native permission and question rejection close the exact idle turn as failed', async () => {
  for (const kind of ['permission', 'question']) {
    const { result, projected } = await fixture([user, denied(kind)]).observe();
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'native_' + kind + '_rejected');
    assert.equal(result.proof.exactIds.toolUseId, 'call_fixture');
    assert.equal(projected.confirmedFailure, true);
    assert.equal(projected.errorCode, 'native_' + kind + '_rejected');
    assert.equal(projected.confirmedCancellation, false);
    assert.equal(projected.adapterResultId, 'msg_reply');
  }
});

test('a denied tool alone does not close a retrying turn, pending request or continued turn', async () => {
  for (const options of [{ status: { [thread]: { type: 'retry' } } }, { permissions: [pending] }, { failStatus: true }]) {
    const { projected } = await fixture([user, denied()], options).observe();
    assert.equal(projected.confirmedFailure, false);
    assert.equal(projected.confirmedCancellation, false);
  }
  const final = reply({ id: 'msg_final', finish: 'stop', time: { created: 6, completed: 7 } },
    [{ id: 'prt_output', type: 'text', text: 'continued' }]);
  const { projected } = await fixture([user, denied(), final]).observe();
  assert.equal(projected.confirmedCompletion, true);
  assert.equal(projected.text, 'continued');
});

test('unavailable observer, incomplete abort and foreign tool evidence stay unconfirmed', async () => {
  const foreign = denied();
  foreign.parts[0].sessionID = 'ses_foreign';
  for (const [answer, options] of [
    [reply({ error: turnAborted }), { failStatus: true }],
    [reply({ error: turnAborted, time: { created: 2 } }), {}],
    [reply({ error: turnAborted, parentID: 'msg_foreign' }), {}],
    [foreign, {}],
  ]) {
    const { projected } = await fixture([user, answer], options).observe();
    assert.equal(projected.confirmedCancellation, false);
    assert.equal(projected.confirmedFailure, false);
  }
});

test('service health on 1.19.6 survives unavailable snapshots and an upstream HTTP 426', async () => {
  const unavailable = fixture([], { connected: false });
  const report = await unavailable.adapter.probeRuntime(identity);
  assert.equal(report.legacy.service_available, true);
  assert.equal(report.operations.send.available, false);
  assert.deepEqual(unavailable.calls, ['/global/health']);
  const upstream = fixture([user, reply({ error: { name: 'APIError',
    data: { message: 'Upgrade required', statusCode: 426 } } })]);
  const { projected } = await upstream.observe();
  assert.equal(projected.confirmedFailure, true);
  assert.equal(projected.error, 'Upgrade required');
  assert.equal(projected.errorCode, 'native_provider_http_426');
  assert.equal(projected.confirmedCancellation, false);
  assert.equal((await upstream.adapter.probeRuntime(identity)).legacy.service_available, true);
});

test('native retries keep the exact turn active and expose a bounded reason', async () => {
  const {state,observe} = fixture([user]);
  state.statuses.set(thread,{type:'retry',attempt:2,message:'Upstream request failed: Model is unavailable.'});
  const {projected}=await observe();
  assert.equal(projected.exactActive,true);
  assert.equal(projected.note,'native_model_unavailable_retry');
  state.statuses.set(thread,{type:'busy'});
  assert.notEqual((await observe()).projected.note,'native_model_unavailable_retry');
});

test('empty retry closure must fall inside the same acknowledged native interruption', async () => {
  const cancel = { ...task, state:'RUNNING', native_request_id:task.task_id, cancel_requested:true,
    cancel_operation_id:'cancel-1', cancel_native_turn_id:user.info.id, cancel_acknowledged:true,
    retry_reason:'native_model_unavailable_retry', cancel_ack_window:{start:4,end:6} };
  const result = async (patch={}, tail=reply({}), options) =>
    (await fixture([user, tail],options).observe({...cancel,...patch})).projected;
  assert.equal((await result()).confirmedCancellation,true);
  for (const patch of [{cancel_acknowledged:false}, {cancel_native_turn_id:'different'}, {retry_reason:undefined},
    {cancel_ack_window:undefined}, {cancel_ack_window:{start:6,end:7}}, {cancel_ack_window:{start:3,end:4}}])
    assert.ok(!(await result(patch)).confirmedCancellation);
  assert.ok(!(await result({}, reply({},[{type:'text',text:'partial'}]))).confirmedCancellation);
  assert.ok(!(await result({}, reply({}),{status:{[thread]:{type:'retry'}}})).confirmedCancellation);
  assert.equal((await result({},reply({finish:'stop'}))).confirmedCompletion,true);
});

test('inference evidence uses the native assistant identity, never the requested model', async () => {
  const { projected } = await fixture([user, reply({ finish:'stop', providerID:'provider', modelID:'observed' })])
    .observe({ ...task, model:'provider/requested' });
  assert.equal(projected.modelEvidence.actual_model, 'provider/observed');
  const unknown = await fixture([user, reply({ finish:'stop' })]).observe({ ...task, model:'provider/requested' });
  assert.equal(unknown.projected.modelEvidence, undefined);
});
