import { seedExistingLedger } from '../contract/sqlite-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { launch, portOnLoopback } from './fixtures/kernel-daemon.mjs';

const home = process.env.RA_MCP_TEST_ROOT;
assert.equal(home, homedir());
const repo = process.env.CANDIDATE;
const fromRepo = name => import(pathToFileURL(path.join(repo, name)));
const [{ taskStates, settled, assertTaskTransition }, { readOperationRecord },
  { presentReceipt }, { DATA_DIR }, { unknownArchivePath }] = await Promise.all([
  fromRepo('server/core/task-state.mjs'),
  fromRepo('server/core/operation-archive.mjs'),
  fromRepo('server/integrations/ra-mcp/result-view.mjs'),
  fromRepo('lib/auth.mjs'),
  fromRepo('server/core/retention-policy.mjs'),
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
const wholeSchemas = ['task', 'operation', 'session', 'event', 'capability'];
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

test('Rust reads imported hot and archived UNKNOWN fixtures without rewriting either', async t => {
  const storeRoot = path.join(DATA_DIR, 'ra-mcp-tasks-v1');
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
  seedExistingLedger(DATA_DIR, ledger => {
    ledger.task(legacy);
    ledger.task({ ...legacy, task_id: archivedId }, true);
  });

  const relay = launch(t, await portOnLoopback());
  await relay.ready();
  const archivedTask = await relay.mcp('get_task', { task_id: archivedId, detail: true });
  assert.equal(archivedTask.archived, true);
  const hotPage = await relay.mcp('list_tasks', { state: 'UNKNOWN' });
  assert.deepEqual(hotPage.tasks?.map(task => task.task_id), [taskId]);
  const database = new DatabaseSync(path.join(DATA_DIR, 'core.sqlite'), { readOnly: true });
  let row;
  try {
    const stored = database.prepare('SELECT payload, archived FROM tasks WHERE id=?').get(taskId);
    assert.equal(stored.archived, 0);
    row = JSON.parse(stored.payload);
    assert.deepEqual(row, legacy);
  } finally { database.close(); }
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

test('the v3 catalog requires a write identity and lookup accepts exactly one original selector', async () => {
  const { relayToolDefinitions, describeActions } = await fromRepo('server/integrations/ra-mcp/compact.mjs');
  const { definitions, checkArgs } = await fromRepo('server/integrations/ra-mcp/schemas.mjs');
  const [read, write] = relayToolDefinitions(true, false);
  for (const definition of [read, write]) {
    assert.equal(definition.inputSchema.required.includes('action'), true);
    assert(validator.validateSchema(definition.inputSchema));
  }
  const catalog = describeActions({ action: 'submit_task', detail: true }, [read, write]);
  const selected = JSON.parse(catalog.content[0].text);
  assert(selected.inputSchema.required.includes('client_request_id'));
  assert(!selected.inputSchema.required.includes('operation_id'));
  const status = definitions.find(row => row.name === 'operation_status');
  const byRequest = { action: 'submit_task', client_request_id: 'caller-1' };
  assert.doesNotThrow(() => checkArgs(status, byRequest));
  assert.doesNotThrow(() => checkArgs(status, { operation_id: operationId }));
  assert.throws(() => checkArgs(status, { ...byRequest, operation_id: operationId }), /invalid_receipt_reference/);
  assert.throws(() => checkArgs(status, {}), /invalid_receipt_reference/);
});

test('stable task event identity is independent of delivery attempt and internal cursor', async () => {
  const { taskEventId } = await fromRepo('server/core/task-events.mjs');
  const delivery = { owner: subject.device_id, taskId, source: 'mcp', name: 'task.completed', occurrence: 'complete' };
  const first = taskEventId(delivery);
  assert.equal(taskEventId({ ...delivery, deliveries: { one: { attempts: 2 } } }), first);
  assert.notEqual(taskEventId({ ...delivery, occurrence: 'second' }), first);
  const event = { schema_version: 1, event_id: first, cursor, name: delivery.name, source: 'mcp', at,
    computer_id: subject.computer_id, payload: { delivery } };
  validate('event', event);
  invalid('event', { ...event, cursor: '12' });
});
