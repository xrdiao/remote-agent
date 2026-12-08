import { randomUUID } from 'node:crypto';
import { currentCoreDatabase } from './database.mjs';
import { readOperationRecord, getRequestKey } from './operation-archive.mjs';
import { getValidDevice } from './operation-receipt.mjs';
import { prepareTaskInput, runTool, taskContinuationDefaults, taskLedgerRecord } from './operations.mjs';
import { requestKeyDigest, reserveRequestId } from './request-identity.mjs';
import { listTasks, projectRoot, projectScope } from './tasks.mjs';
import { createCapacityPort } from './contract-capacity.mjs';
import { readCoreEvents } from './contract-outbox.mjs';
import { checkCoreTransition, coreOperationView, coreTaskView, legacyTaskStateFilter } from './contract-views.mjs';

const writeActions = new Set(['submit_task', 'cancel_task', 'approve_task', 'retry_task', 'reconcile']);
const methods = ['hello', ...writeActions, 'get_task', 'list_tasks', 'operation_status', 'capacity_snapshot',
  'capacity_report', 'dispatch_claim', 'check_transition', 'driver_execute', 'driver_observe', 'driver_report', 'event_read'];
const requestKey = /^[A-Za-z0-9_.:-]{1,160}$/;
const simpleTaskOptions = ['model', 'effort', 'fast', 'when', 'approval_mode', 'exclusive_approval'];
const authorityFields = ['principal_id', 'device_id', 'computer_id', 'action', 'authorization_ref'];
const notFound = () => { throw Error('operation_not_found'); };

function ownedTask(device, id, authority) {
  const row = taskLedgerRecord(device, id);
  if (authority.workspace_scope && authority.workspace_scope !== (row.project_scope || row.project)) throw Error('task_not_found');
  return row;
}

function ownedOperation(device, id, authority, owner) {
  const row = readOperationRecord(id);
  if (!row || row.device !== device.id || row.controller_client && row.controller_client !== authority.principal_id ||
      row.operation_owner !== owner) return notFound();
  if (row.task_id && authority.workspace_scope) ownedTask(device, row.task_id, authority);
  return row;
}

function workspaceTaskArgs(device, params, options) {
  const defaults = params.continue_task_id ? taskContinuationDefaults(device, params.continue_task_id) : {};
  const ref = params.native_ref;
  const app = params.app || defaults.app || ref?.app;
  const project = projectRoot(params.project_path || defaults.project_path || ref?.project_path);
  if (params.authority.workspace_scope && params.authority.workspace_scope !== projectScope(project))
    throw Error('task_project_mismatch');
  const args = { app, project_path: project, prompt: params.prompt, operation_id: randomUUID() };
  for (const key of simpleTaskOptions) if (params[key] !== undefined) args[key] = params[key];
  if (ref) Object.assign(args, { window_id: ref.window_id, thread_id: ref.thread_id, transport: ref.transport });
  options.taskRoute = prepareTaskInput(args, options);
  return args;
}

export function createCoreInterface({ authorize, drivers } = {}) {
  if (typeof authorize !== 'function') throw Error('core_authorization_port_required');
  const generation = randomUUID();
  const capacity = createCapacityPort();
  let closed = false;

  async function request(method, params = {}) {
    if (closed) throw Error('kernel_unavailable');
    if (!methods.includes(method)) throw Error('method_not_found');
    if (method === 'hello') {
      if (!Array.isArray(params.supported_versions) || !params.supported_versions.includes(1))
        throw Error('unsupported_schema_version');
      return { selected_version: 1, boot_generation: generation, capabilities: methods.slice(1) };
    }
    const { authority, client_request_id: requestId } = params;
    if (!authority || authority.action !== method || authorityFields.some(name => typeof authority[name] !== 'string' || !authority[name]))
      throw Error('invalid_authority');
    const access = await authorize(authority, method);
    if (!access || access.authorized && !access.authorized()) throw Error('access_denied');
    const database = currentCoreDatabase();
    if (!database) throw Error('kernel_unavailable');
    if (!String(access.scope || '').split(/\s+/).some(scope => scope === 'ra:read' || scope === 'ra:control'))
      throw Error('scope_required');
    if (method === 'check_transition') return checkCoreTransition(params);
    if (method === 'capacity_snapshot') return capacity.snapshot(params.app);
    if (method === 'capacity_report') return capacity.report(authority, params);
    if (method === 'dispatch_claim') return capacity.claim(authority, params);
    if (method === 'event_read') return readCoreEvents(database, generation, authority, params);

    const device = getValidDevice(authority.device_id);
    const options = { publicCall: true, compact: true, source: access.source || 'mcp',
      controllerClient: authority.principal_id, authorized: access.authorized || (() => true),
      operationOwner: access.operationOwner, clientRequestId: requestId };
    if (method === 'get_task') {
      ownedTask(device, params.task_id, authority);
      return { task: coreTaskView(await runTool(device, access.scope, method, { task_id: params.task_id }, options), authority) };
    }
    if (method === 'list_tasks') {
      const { app, limit, cursor, order, project_match, legacy_state, state, project_path } = params;
      const scope = authority.workspace_scope;
      if (scope && project_path && scope !== projectScope(project_path)) throw Error('task_project_mismatch');
      const page = listTasks(device, { app, limit, cursor, order, project_match,
        ...(legacy_state && { state: legacy_state }), ...(state && !legacy_state && { states: legacyTaskStateFilter(state) }),
        ...(project_path || scope ? { project_path: project_path || scope } : {}) });
      return { ...page, tasks: page.tasks.map(row => coreTaskView(row, authority)),
        ...(params.include_capacity && capacity.snapshot(app)) };
    }
    if (method === 'operation_status') {
      const identity = { client: authority.principal_id, device };
      if (params.operation_id ? requestId !== undefined : !requestKey.test(requestId || '') || typeof params.action !== 'string')
        throw Error('invalid_receipt_reference');
      let id = params.operation_id;
      if (!id) try { id = getRequestKey(requestKeyDigest(identity, params.action, requestId)).id; }
      catch (error) { if (error.code === 'ENOENT') return notFound(); throw error; }
      const saved = ownedOperation(device, id, authority, options.operationOwner);
      const receipt = await runTool(device, access.scope, method, { operation_id: id }, { ...options, receiptAction: params.action });
      return { operation: coreOperationView(saved, receipt, authority, requestId),
        ...(receipt.current_task && { current_task: coreTaskView(receipt.current_task, authority) }) };
    }
    if (method.startsWith('driver_')) {
      if (!drivers || access.role !== 'driver') throw Error('driver_authority_required');
      const row = ownedOperation(device, params.operation_id, authority, options.operationOwner);
      if ((params.task_id && params.task_id !== row.task_id) || !drivers.verify?.(row, params))
        throw Error('native_observation_identity_mismatch');
      if (method === 'driver_observe') return drivers.observe(row, params);
      if (method === 'driver_execute') {
        const identity = 'driver_dispatch:' + row.id + ':' + (params.attempt_id || '');
        const reserved = database.transaction(() => {
          if (database.metadata(identity)) return false;
          if (!['RECEIVED', 'QUEUED'].includes(row.state)) throw Error('operation_receipt_unconfirmed');
          database.setMetadata(identity, 'started');
          return true;
        });
        return reserved ? drivers.execute(row, params) : drivers.observe(row, params);
      }
      const id = params.observation_id;
      if (typeof id !== 'string' || !id) throw Error('invalid_driver_observation');
      const identity = 'driver_observation:' + row.id + ':' + id;
      const recorded = database.transaction(() => {
        if (database.metadata(identity)) return false;
        database.setMetadata(identity, JSON.stringify(params));
        return true;
      });
      if (recorded) await drivers.report(row, params);
      return { observation_id: id, recorded, duplicate: !recorded };
    }

    if (typeof requestId !== 'string' || !requestKey.test(requestId) ||
        !String(access.scope || '').split(/\s+/).includes('ra:control')) throw Error('write_scope_required');
    const action = method === 'reconcile' ? 'reconcile_task' : method;
    let args;
    if (method === 'submit_task') {
      options.sessionPolicy = params.session_policy || 'reuse';
      options.continuation = params.continue_task_id;
      args = workspaceTaskArgs(device, params, options);
    } else {
      const original = params.operation_id && ownedOperation(device, params.operation_id, authority, options.operationOwner);
      args = { task_id: params.task_id || original?.task_id, operation_id: randomUUID() };
      ownedTask(device, args.task_id, authority);
      if (method === 'approve_task') Object.assign(args, { request_id: params.native_request_id,
        kind: params.kind, ...(params.decision && { decision: params.decision }),
        ...(params.answers !== undefined && { answers_json: JSON.stringify(params.answers) }) });
    }
    args.operation_id = await reserveRequestId({ client: authority.principal_id, device }, action, requestId, args, options);
    const receipt = await runTool(device, access.scope, action, args, options);
    const saved = ownedOperation(device, args.operation_id, authority, options.operationOwner);
    let task;
    if (saved.task_id) try { task = ownedTask(device, saved.task_id, authority); }
    catch (error) {
      if (error.message !== 'task_not_found' || !['FAILED', 'BLOCKED', 'UNKNOWN'].includes(saved.state)) throw error;
    }
    return { operation: coreOperationView(saved, receipt, authority, requestId),
      ...(task && { task: coreTaskView(task, authority) }) };
  }

  return { request, close() { closed = true; capacity.close(); } };
}

export { connectRustCore } from './rust-client.mjs';
