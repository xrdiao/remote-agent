import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const home = process.env.RA_MCP_TEST_ROOT;
assert.equal(home, homedir());
const repo = process.env.CANDIDATE;
const fromRepo = name => import(pathToFileURL(path.join(repo, name)));
const [{ taskStates, settled, assertTaskTransition }, { createTaskStore }, { readOperationRecord },
  { presentReceipt }, { DATA_DIR }, { unknownArchivePath }] = await Promise.all([
  fromRepo('server/integrations/ra-mcp/task-state.mjs'),
  fromRepo('server/integrations/ra-mcp/task-store.mjs'),
  fromRepo('server/integrations/ra-mcp/operation-archive.mjs'),
  fromRepo('server/integrations/ra-mcp/result-view.mjs'),
  fromRepo('lib/auth.mjs'),
  fromRepo('lib/task-retention.mjs'),
]);

// Ajv is already locked and installed by the MCP SDK. The existing runner
// supplies its normal dependencies and an isolated HOME, with no live relay.
const { default: Ajv2020 } = createRequire(path.join(repo, 'package.json'))('ajv/dist/2020.js');
const schemas = new Map();
const validator = new Ajv2020({ strict: false, allErrors: true });
const schemaDir = path.join(repo, 'schemas/kernel');
for (const file of fs.readdirSync(schemaDir)) {
  if (!file.endsWith('.json')) continue;
  const schema = JSON.parse(fs.readFileSync(path.join(schemaDir, file), 'utf8'));
  assert.equal(validator.validateSchema(schema), true, validator.errorsText(validator.errors));
  schemas.set(file.slice(0, -5), schema);
  validator.addSchema(schema);
}
const wholeSchemas = ['task', 'operation', 'session', 'ipc', 'event', 'capability'];
for (const name of wholeSchemas) assert(validator.getSchema(schemas.get(name).$id));
const validate = (name, row, definition = '') => {
  const schema = validator.getSchema(schemas.get(name).$id + definition);
  assert(schema, name + definition);
  assert.equal(schema(row), true, validator.errorsText(schema.errors));
};
const invalid = (name, row, definition = '') => {
  const schema = validator.getSchema(schemas.get(name).$id + definition);
  assert(schema, name + definition);
  assert.equal(schema(row), false);
};

const taskContract = schemas.get('task');
const operationContract = schemas.get('operation');
const taskStatesMap = taskContract['x-legacy-task-state-map'];
const operationStatesMap = operationContract['x-legacy-receipt-state-map'];
const taskGraph = taskContract['x-transitions'];
const operationGraph = operationContract['x-transitions'];
const terminal = ['SUCCEEDED', 'FAILED', 'CANCELLED'];
const subject = { principal_id: 'fixture-client', device_id: 'fixture-device', computer_id: 'fixture-host',
  action: 'submit_task', authorization_ref: 'fixture-authorization' };
const taskId = '00000000-0000-4000-8000-000000000001';
const operationId = '00000000-0000-4000-8000-000000000002';
const generation = '00000000-0000-4000-8000-000000000003';
const cursor = generation + ':15';
const at = 1_800_000_000_000;
const request = (method, params) => ({ schema_version: 1, id: 'request-1', method, params });

test('Task mapping reflects current public states, and all existing ordinary transitions fit the contract', () => {
  assert.deepEqual(Object.keys(taskStatesMap).sort(), [...taskStates].sort());
  assert.deepEqual([...settled].map(state => taskStatesMap[state]).sort(), [...terminal].sort());
  assert.deepEqual(taskStatesMap, {
    QUEUED: 'QUEUED', STARTING: 'DISPATCHING', CREATED: 'DISPATCHING', SUBMITTING: 'DISPATCHING',
    ACKNOWLEDGED: 'ACTIVE', RUNNING: 'ACTIVE', WAITING: 'WAITING_INTERACTION', UNKNOWN: 'UNCONFIRMED',
    COMPLETED: 'SUCCEEDED', FAILED: 'FAILED', CANCELLED: 'CANCELLED',
  });
  for (const oldState of taskStates) {
    for (const newState of taskStates) {
      try {
        assertTaskTransition({ state: oldState }, { state: newState });
      } catch (error) {
        assert.equal(error.message, 'invalid_task_state_transition');
        continue;
      }
      const from = taskStatesMap[oldState], to = taskStatesMap[newState];
      assert(from === to || taskGraph[from].includes(to), oldState + ' -> ' + newState);
    }
  }
  assert.throws(() => assertTaskTransition({ state: 'SUBMITTING' }, { state: 'QUEUED' }), /invalid_task_state_transition/);
  assert(taskGraph.DISPATCHING.includes('QUEUED'), 'the legacy dispatch fence gates this coarse transition');
});

test('Operation and Task retain evidence-based resolution and leave terminal states closed', () => {
  for (const [schema, graph] of [[operationContract, operationGraph], [taskContract, taskGraph]]) {
    assert.deepEqual(Object.keys(graph), schema.$defs.state.enum);
    for (const edges of Object.values(graph)) {
      for (const to of edges) assert(Object.hasOwn(graph, to), to);
    }
    for (const state of terminal) assert.deepEqual(graph[state], []);
    for (const state of terminal) assert(graph.UNCONFIRMED.includes(state));
    assert(!graph.UNCONFIRMED.includes('DISPATCHED'));
    assert(!graph.UNCONFIRMED.includes('DISPATCHING'));
    assert(!graph.UNCONFIRMED.includes('QUEUED'));
  }
  assert.deepEqual(operationGraph.RECEIVED, ['DISPATCHED', 'FAILED', 'CANCELLED', 'SUCCEEDED']);
  assert(operationGraph.DISPATCHED.includes('UNCONFIRMED'));
  assert(taskGraph.ACTIVE.includes('WAITING_INTERACTION'));
  assert(taskGraph.WAITING_INTERACTION.includes('ACTIVE'));
});

test('Legacy receipt states remain stable in the existing public presenter', () => {
  assert.deepEqual(operationStatesMap, {
    STARTED: 'UNCONFIRMED', QUEUED: 'RECEIVED', STARTING: 'DISPATCHED', CREATED: 'DISPATCHED',
    SUBMITTING: 'DISPATCHED', ACKNOWLEDGED: 'ACCEPTED', RUNNING: 'RUNNING', WAITING: 'RUNNING',
    PAUSED: 'RUNNING', UNKNOWN: 'UNCONFIRMED', COMPLETED: 'SUCCEEDED', SUCCEEDED: 'SUCCEEDED',
    CONFIRMED: 'SUCCEEDED', FAILED: 'FAILED', BLOCKED: 'FAILED', CANCELLED: 'CANCELLED',
    NATIVE_SUBMITTING: 'DISPATCHED', NATIVE_QUEUED: 'ACCEPTED', NATIVE_RUNNING: 'RUNNING',
  });
  for (const [state, mapped] of Object.entries(operationStatesMap)) {
    assert(operationContract.$defs.state.enum.includes(mapped));
    const v3 = presentReceipt({ id: operationId, name: 'submit_task', task_id: taskId, state }, false);
    assert.equal(v3.operation_id, operationId);
    assert.equal(v3.state, state === 'STARTED' ? 'UNKNOWN' : state);
    if (v3.state === 'UNKNOWN') {
      assert.equal(v3.waiting_reason, 'operation_outcome_unconfirmed');
      assert.equal(v3.next_action, 'get_task');
    }
  }
});

test('Read hot and archived UNKNOWN fixtures through the existing Task store without rewriting either', () => {
  const storeRoot = path.join(home, 'phase-a-ledger');
  const archivedId = '00000000-0000-4000-8000-000000000004';
  const hot = path.join(storeRoot, taskId + '.json');
  const archived = unknownArchivePath(storeRoot, archivedId);
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  const legacy = { task_id: taskId, device: subject.device_id, app: 'codex', project: home,
    prompt: 'offline phase A fixture', state: 'UNKNOWN', created: at, updated: at, operation_id: operationId,
    waiting_reason: 'native_outcome_unconfirmed', next_action: 'get_task',
    note: 'native_submit_unconfirmed', error: 'operation_receipt_unconfirmed',
    thread_id: 'original-thread', native_message_id: 'original-message' };
  const bytes = JSON.stringify(legacy, null, 2) + '\n';
  const archivedBytes = JSON.stringify({ ...legacy, task_id: archivedId }) + '\n';
  fs.writeFileSync(hot, bytes);
  fs.writeFileSync(archived, archivedBytes);

  const store = createTaskStore(storeRoot, { attentionFor: () => null, resolveScope: value => value });
  assert.equal(store.lookup(archivedId).archived, true);
  assert.deepEqual(store.list(subject.device_id, { state: 'UNKNOWN' }).rows.map(row => row.task_id), [taskId]);
  const { row, archived: wasArchived } = store.lookup(taskId);
  assert.equal(wasArchived, false);
  assert.deepEqual(row, legacy);
  const { state, waiting_reason, next_action, note, error } = row;
  const normalized = {
    schema_version: 1, task_id: row.task_id, operation_id: row.operation_id, owner_device_id: row.device,
    app: row.app, project_path: row.project, state: taskStatesMap[state], created_at: row.created, updated_at: row.updated,
    legacy: { state, waiting_reason, next_action, note, error },
  };
  validate('task', normalized);
  invalid('task', { ...normalized, state: 'UNKNOWN' });
  invalid('task', { ...normalized, capacity_claim: {
    kind: 'observed', source: 'fixture', basis: 'legacy', expires_at: at,
  } });
  assert.equal(fs.readFileSync(hot, 'utf8'), bytes);
  assert.equal(fs.readFileSync(archived, 'utf8'), archivedBytes);
});

test('Read an existing-style UNKNOWN Operation and preserve its original receipt', () => {
  const operationDir = path.join(DATA_DIR, 'ra-mcp-operations');
  fs.mkdirSync(operationDir, { recursive: true });
  const pathname = path.join(operationDir, operationId + '.json');
  const legacy = { id: operationId, name: 'submit_task', device: subject.device_id, hash: 'a'.repeat(64),
    at, state: 'UNKNOWN', task_id: taskId, error: 'operation_receipt_unconfirmed' };
  const bytes = JSON.stringify(legacy, null, 2) + '\n';
  fs.writeFileSync(pathname, bytes);
  const row = readOperationRecord(operationId);
  assert.deepEqual(row, legacy);
  const operation = { schema_version: 1, operation_id: row.id, task_id: row.task_id, authority: subject, intent_digest: row.hash,
    legacy: { state: row.state, error: row.error }, state: operationStatesMap[row.state], at: row.at, updated_at: row.at };
  validate('operation', operation);
  assert.equal(fs.readFileSync(pathname, 'utf8'), bytes);
});

test('IPC keeps version, write identity, original receipt lookup and reply variants unambiguous', () => {
  const ipc = schemas.get('ipc');
  for (const method of ipc.$defs.request.properties.method.enum) {
    for (const suffix of ['params', 'result']) {
      assert(validator.getSchema(ipc.$id + '#/$defs/' + method + '_' + suffix));
    }
  }
  const submit = request('submit_task', { authority: subject, client_request_id: 'caller-1', prompt: 'work',
    app: 'codex', project_path: home });
  validate('ipc', submit);
  const { client_request_id: _, ...withoutId } = submit.params;
  invalid('ipc', { ...submit, params: withoutId });
  invalid('ipc', { ...submit, schema_version: 2 });
  validate('ipc', request('operation_status', { authority: subject, operation_id: operationId }));
  validate('ipc', request('operation_status', { authority: subject, action: 'submit_task', client_request_id: 'caller-1' }));
  invalid('ipc', request('operation_status', { authority: subject, operation_id: operationId, client_request_id: 'caller-1' }));
  invalid('ipc', request('list_tasks', { authority: subject, state: 'ACTIVE', legacy_state: 'RUNNING' }));
  invalid('ipc', request('driver_report', { operation_id: operationId, kind: 'running' }));
  const hello = { schema_version: 1, id: submit.id, result: { selected_version: 1, boot_generation: generation, capabilities: [] } };
  validate('ipc', hello);
  validate('ipc', hello.result, '#/$defs/hello_result');
  invalid('ipc', { ...hello, error: { code: 'kernel_unavailable', retry: 'same_request' } });
  invalid('ipc', { ...submit, result: hello.result });
});

test('Internal event cursors and snapshotted resets keep the old subscription cursor out of IPC', () => {
  validate('ipc', request('event_read', { authority: subject, cursor }));
  invalid('ipc', request('event_read', { authority: subject, cursor: '12' }));
  const reset = { cursor_reset: true, cursor, snapshot: { tasks: [], operations: [] }, has_more: false };
  validate('ipc', reset, '#/$defs/event_read_result');
  invalid('ipc', { ...reset, cursor: '12' }, '#/$defs/event_read_result');
  invalid('ipc', { cursor_reset: true, cursor, events: [], has_more: false }, '#/$defs/event_read_result');
});
