import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import test from 'node:test';

const entry = file => pathToFileURL(path.join(process.env.CANDIDATE, 'scripts/acceptance', file)).href;
const { approvedCommand, assessCapacity, gate, identity, matchHistory, receipt, runSuite } = await import(entry('suite.mjs'));
const { unpack } = await import(entry('transport.mjs'));

test('stable operation identity, exact fixture approval, and capacity ownership', () => {
  assert.deepEqual(identity('fixture', 'claude', 'new'), identity('fixture', 'claude', 'new'));
  assert.notEqual(identity('fixture', 'claude', 'new').client_request_id, identity('fixture', 'claude', 'cancel').client_request_id);
  const request = { id: 'native', kind: 'permission', command: "printf '%s\\n' 'MARKER'" };
  assert(approvedCommand(request, request.command));
  const exact = `python3 -c 'print("FIXTURE")'`;
  const wrapped = `/usr/bin/bash -lc "${exact.replaceAll('"', '\\"')}"`;
  assert(approvedCommand({ ...request, command: wrapped }, exact));
  assert(!approvedCommand({ ...request, command: wrapped + '; pwd' }, exact));
  for (const command of [request.command + ' && pwd', request.command + '; pwd', 'echo MARKER'])
    assert(!approvedCommand({ ...request, command }, request.command));
  assert(!approvedCommand({ ...request, kind: 'question' }, request.command));
  const history = [{ role: 'user', text: 'Reply MARKER' }, { role: 'assistant', text: 'MARKER' }];
  const expected = [{ marker: 'MARKER', native_message_id: 'msg' }];
  assert.equal(matchHistory(history, expected)[0].identity_evidence, 'unique_marker_history_omits_ids');
  history[0].id = 'other';
  assert.throws(() => matchHistory(history, expected), /native_history_marker_or_identity_mismatch/);
  history[0].id_kind = 'ra_display';
  assert.equal(matchHistory(history, expected)[0].history_user_id, null);
  delete history[0].id_kind;
  assert.equal(matchHistory(history, [{ ...expected[0], receipt_id_kind:'acp_request' }])[0].history_user_id, null);
  const cap = { complete: true, limit: 3, in_use: 1, remaining_slots: 2, holders: [{ entries: [
    { source: 'mcp', task_id: 'qa', binding: { thread_id: 'thread' }, native_observed_at: 1 },
  ] }] };
  assert.equal(assessCapacity(cap, new Set(['qa'])), 'qa_task_still_holds_capacity');
  assert.equal(assessCapacity(cap, new Set()), '');
  cap.holders[0].entries[0].stale = true;
  assert.equal(assessCapacity(cap, new Set()), 'unowned_or_stale_capacity_holder');
  assert.deepEqual(unpack({ content: [{ type: 'text', text: '{"state":"UNKNOWN"}' }], isError: true }), { state: 'UNKNOWN', mcp_error: true });
});

test('acceptance evidence retains native transport and ownership without copying history content', () => {
  const backend = { transport: 'codex:app-server', route_reason: 'app_server_writer', status_known: true };
  const editor = { transport: 'codex:cdp', route_reason: 'native_window_writer', status_known: false };
  for (const binding of [backend, editor])
    assert.deepEqual(receipt({ ...binding, messages: [{ text: 'synthetic history' }] }), binding);
});

test('lost reply follows only the original ID; suite exercises approval, queue, cancel and external restart evidence', async () => {
  const project = '/fixture/_shots/cases', run_id = 'fixture-1', app = 'claude';
  const report = { project, run_id, apps: [app], computer_id: 'relay', results: [] };
  const journal = { tasks: {}, operations: {} };
  const native = new Map(), operations = new Map(), emitted = [], mutations = [];
  let blocker, queued, setting = 'medium', lost = false, awaitingLostReadback = false;
  const capacity = () => ({ app, limit: 3, in_use: 0, remaining_slots: 3, complete: true, holders: [] });
  const finish = task => {
    task.state = 'COMPLETED';
    const marker = task.output_preview.preview;
    emitted.push({ id: 'reply-' + task.task_id, role: 'assistant', text: marker });
  };
  const transport = { async call(tool, action, params) {
    if (tool === 'rd_control') {
      const { client_request_id } = params;
      assert(client_request_id && !Object.hasOwn(params, 'operation_id'), 'expected only the public caller request ID');
      assert(!operations.has(client_request_id), 'runner repeated mutation');
      assert(Object.values(journal.operations).some(row => row.client_request_id === client_request_id),
        'runner failed to persist native boundary');
      const operation_id = randomUUID();
      mutations.push(action);
      let result;
      if (action === 'submit_task') {
        const marker = params.prompt.match(/RA_ACCEPT_[A-Z0-9_]+/)[0];
        const task_id = 'task-' + native.size;
        const task = { task_id, app, project: params.project_path ?? path.join(project, run_id, app), thread_id: 'same-thread', window_id: '',
          output_preview: { preview: marker }, native_message_id: 'msg-' + task_id, state: 'RUNNING' };
        native.set(task_id, task);
        emitted.push({ id: task.native_message_id, role: 'user', text: params.prompt });
        if (params.session_policy === 'new') task.sessionRoute = 'created';
        else {
          assert.equal(params.continue_task_id, 'task-0');
          assert.equal(params.app, undefined);
          assert.equal(params.project_path, undefined);
        }
        if (params.when === 'queue') { task.state = 'QUEUED'; queued = task; }
        else if (params.prompt.includes('time.sleep(45)')) blocker = task;
        else if (params.prompt.includes('time.sleep(60)')) { /* Wait for cancel_task. */ }
        else if (params.prompt.includes('native shell tool')) {
          task.state = 'WAITING';
          task.pending = { id: 'request-' + task_id, kind: 'permission', command: `python3 -c 'print("${marker}")'` };
        } else finish(task);
        result = task;
      } else if (action === 'approve_task') {
        result = native.get(params.task_id);
        assert.equal(params.request_id, result.pending.id);
        result.approval_response = { state: 'CONFIRMED', request_id: result.pending.id };
        result.pending = null;
        finish(result);
      } else if (action === 'cancel_task') {
        result = native.get(params.task_id);
        assert.equal(result.state, 'RUNNING');
        result.state = 'CANCELLED';
        result.note = 'native_turn_interruption_confirmed';
      } else if (action === 'set_session_setting') { setting = params.value; result = { value: setting }; }
      else if (action === 'manage_session') { assert.equal(params.action, 'archive'); result = { ok: true }; }
      else throw Error('unexpected_mutation_' + action);
      const { task_id, ...snapshot } = structuredClone(result);
      const row = { operation_id, operation: action, ...(task_id && { task_id }),
        state: result.state || 'SUCCEEDED', result: snapshot };
      operations.set(client_request_id, row);
      if (!lost && action === 'submit_task') {
        lost = awaitingLostReadback = true;
        throw Error('transport_lost_after_dispatch');
      }
      return row;
    }
    if (action === 'list_devices') return { devices: [{ computer_id: 'relay', device_id: 'pair', root: '/fixture' }] };
    if (action === 'list_files') {
      assert.equal(params.path, '_shots/cases/fixture-1/claude');
      return { path: params.path, entries: [] };
    }
    if (action === 'list_app_capabilities') {
      return { apps: { claude: { available: true, task_submission_modes: ['idle', 'queue'], capacity: capacity() } } };
    }
    if (action === 'operation_status') {
      if (awaitingLostReadback) {
        assert.equal(params.action, 'submit_task');
        assert(params.client_request_id && !params.operation_id);
        awaitingLostReadback = false;
      }
      const original = params.operation_id
        ? [...operations.values()].find(row => row.operation_id === params.operation_id)
        : operations.get(params.client_request_id);
      assert(original && (params.operation_id || params.action === original.operation));
      return original;
    }
    if (action === 'get_task') {
      if (queued?.task_id === params.task_id && queued.state === 'QUEUED') { finish(blocker); finish(queued); }
      return structuredClone(native.get(params.task_id));
    }
    if (action === 'read_session') {
      if (params.view === 'settings') return { items: ['medium', 'high'].map(value => ({ value, checked: value === setting })) };
      if (params.view === 'actions') return { actions: ['archive'] };
      assert([undefined, 'history'].includes(params.view));
      return { history_status: 'available', messages: emitted };
    }
    if (action === 'list_tasks') return { tasks: [], capacity: [capacity()] };
    throw Error('unexpected_read_' + action);
  } };
  const run = (phase, bootId) => runSuite({ transport, report, journal, persist: async () => {}, phase, bootId, timeoutMs: 2000, pollMs: 1 });
  await run('run');
  for (const row of report.results) assert.equal(row.status, row.case === 'restart' ? 'BLOCKED' : 'PASS', JSON.stringify(row));
  assert.equal(gate(report, new Set(['new', 'claude.queue', 'approval'])), 0);
  assert.equal(gate(report, new Set(['restart'])), 2);
  assert.equal(setting, 'medium');
  assert.equal(mutations.filter(name => name === 'submit_task').length, 6);
  await run('before-restart', 'systemd-before');
  await run('after-restart', 'systemd-after');
  assert.equal(report.results.filter(row => row.phase !== 'run').every(row => row.status === 'PASS'), true);
  assert.equal(mutations.filter(name => name === 'submit_task').length, 6);
});
