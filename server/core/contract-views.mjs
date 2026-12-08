import fs from 'node:fs';
import { agentDefinitions, taskTransport } from '../agents/definitions.mjs';

const schema = name => JSON.parse(fs.readFileSync(new URL('../../schemas/kernel/' + name + '.json', import.meta.url), 'utf8'));
const taskSchema = schema('task'), operationSchema = schema('operation');
const taskStates = taskSchema['x-legacy-task-state-map'];
const operationStates = operationSchema['x-legacy-receipt-state-map'];

export function checkCoreTransition({ entity, from, to }) {
  if (!['task', 'operation'].includes(entity)) throw Error('invalid_transition_entity');
  const graph = (entity === 'task' ? taskSchema : operationSchema)['x-transitions'];
  if (!Object.hasOwn(graph, from) || !Object.hasOwn(graph, to)) throw Error('invalid_' + entity + '_state');
  if (from !== to && !graph[from].includes(to)) throw Error('invalid_' + entity + '_state_transition');
  return { allowed: true };
}

export function checkLegacyTaskTransition(from, to) {
  return checkCoreTransition({ entity: 'task', from: taskStates[from], to: taskStates[to] });
}

function nativeReference(row, authority) {
  const transport = typeof row.transport === 'string' ? row.transport :
    taskTransport(agentDefinitions[row.app]?.task, row.window_id, row.thread_id)?.transportId;
  if (!transport || !row.thread_id || !(row.project || row.project_path)) return;
  return { computer_id: authority.computer_id, app: row.app, transport,
    thread_id: row.thread_id, window_id: row.window_id || '', project_path: row.project || row.project_path,
    ...Object.fromEntries(['native_request_id', 'native_message_id', 'native_turn_id', 'native_generation_id', 'native_queue_id',
      'native_result_id'].filter(key => row[key] != null && row[key] !== '').map(key => [key, String(row[key])])) };
}

export function coreTaskView(row, authority) {
  if (!row) return;
  const nativeRef = nativeReference(row, authority);
  const state = taskStates[row.state];
  if (!state) throw Error('invalid_task_state');
  return { schema_version: 1, task_id: row.task_id, owner_device_id: authority.device_id, app: row.app,
    project_path: row.project, state, created_at: row.created || 0, updated_at: row.updated || 0,
    ...(row.operation_id && { operation_id: row.operation_id }), ...(nativeRef && { native_ref: nativeRef }),
    legacy: { state: row.state, phase: row.phase, state_source: row.state_source },
    ...(row.pending && { pending: row.pending }), ...(row.archived && { archived: true }) };
}

export function coreOperationView(row, receipt, authority, requestId) {
  const observed = receipt?.state || row.state;
  const state = observed === 'RECEIVED' ? observed : operationStates[observed];
  if (!state) throw Error('invalid_operation_state');
  const nativeRef = nativeReference(row.result || {}, authority);
  return { schema_version: 1, operation_id: row.id, authority, state, intent_digest: row.hash,
    at: row.at, updated_at: row.completedAt || row.at, ...(requestId && { client_request_id: requestId }),
    ...(row.task_id && { task_id: row.task_id }), ...(nativeRef && { native_ref: nativeRef }),
    ...(receipt?.result !== undefined && { result: receipt.result }),
    legacy: { state: observed, original_receipt: receipt?.original_receipt, observed_receipt: receipt?.observed_receipt } };
}

export function legacyTaskStateFilter(state) {
  const states = Object.keys(taskStates).filter(key => taskStates[key] === state);
  if (!states.length) throw Error('invalid_task_state');
  return states;
}
