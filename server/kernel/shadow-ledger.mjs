import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from '../../lib/auth.mjs';
import { ownerOf, recordDirectory, storageRoot, taskDirectory } from './ledger-owners.mjs';
import { UNKNOWN_ARCHIVE, taskFilename } from '../../lib/task-retention.mjs';
import { agentDefinitions, taskAgentIds, taskTransport } from '../agents/definitions.mjs';
import { ledgerTaskPhase } from '../integrations/ra-mcp/task-state.mjs';
import { taskEventId, taskOutbox } from '../integrations/ra-mcp/task-outbox.mjs';
import { readClientRequestBinding, readOperationRecord, REQUEST_BINDING_DIR } from '../integrations/ra-mcp/operation-archive.mjs';
import taskSchema from '../../schemas/kernel/task.json' with { type: 'json' };
import operationSchema from '../../schemas/kernel/operation.json' with { type: 'json' };

const apps = new Set(taskAgentIds);
const opFile = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json(?:\.receipt)?$/;
const bindingFile = /^[a-f0-9]{64}$/;
const shardName = /^[a-f0-9]{2}$/;
const taskStates = taskSchema['x-legacy-task-state-map'];
const operationStates = operationSchema['x-legacy-receipt-state-map'];
const present = value => typeof value === 'string' && value.length > 0;
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const lexicalId = value => typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;

async function entries(dir) {
  try { return await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function legacyNames(dir, pattern, sharded = false) {
  const top = await entries(dir);
  if (!sharded) return top.filter(entry => entry.isFile() && pattern.test(entry.name)).map(entry => entry.name);
  const shards = await Promise.all(top.filter(entry => entry.isDirectory() && shardName.test(entry.name))
    .map(async shard => (await entries(path.join(dir, shard.name))).filter(entry => entry.isFile()
      && pattern.test(entry.name) && entry.name.startsWith(shard.name)).map(entry => entry.name)));
  return shards.flat();
}

export async function readComputerId() {
  try {
    const key = Buffer.from((await fs.readFile(path.join(DATA_DIR, 'url-key'), 'utf8')).trim(), 'base64url');
    if (key.length !== 32) throw Error('invalid_computer_identity');
    return createHash('sha256').update(key).digest().subarray(0, 8).toString('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function legacyDetails(row, ref) {
  const fields = ['waiting_reason', 'next_action', 'note', 'error'];
  return { state: row.state, record_ref: ref, ...Object.fromEntries(fields.filter(key => typeof row[key] === 'string')
    .map(key => [key, row[key]])) };
}

function nativeBinding(row, computerId) {
  const transport = taskTransport(agentDefinitions[row.app]?.task, row.window_id, row.thread_id)?.transportId;
  if (!transport || !present(row.thread_id)) return undefined;
  const refs = { native_request_id: row.native_request_id, native_message_id: row.native_message_id,
    native_turn_id: row.native_turn_id ?? row.native_submission?.turnId, native_queue_id: row.native_queue_id,
    native_generation_id: row.native_generation_id, native_result_id: row.native_result_id };
  return { computer_id: computerId, app: row.app, project_path: row.project, transport, thread_id: row.thread_id,
    ...(typeof row.window_id === 'string' && { window_id: row.window_id }),
    ...Object.fromEntries(Object.entries(refs).map(([key, value]) => [key, lexicalId(value)]).filter(([, value]) => present(value))) };
}

function projectTask(row, computerId, archived) {
  const state = taskStates[row.state];
  const created_at = timestamp(row.created) ? row.created : 0;
  const updated_at = timestamp(row.updated) ? row.updated : created_at;
  const native_ref = nativeBinding(row, computerId);
  const intent = row.dispatch_intent;
  return { schema_version: 1, task_id: row.task_id, owner_device_id: row.device, app: row.app,
    project_path: row.project, state, created_at, updated_at, archived, owner: ownerOf(row),
    ...(present(row.project_scope) && { project_scope: row.project_scope }),
    ...(present(row.operation_id) && { operation_id: row.operation_id }),
    ...(present(row.retry_of) && { retry_of: row.retry_of }),
    ...(native_ref && { native_ref }),
    ...(present(intent?.client) && present(intent.operation_id) && timestamp(intent.order)
      && { dispatch_intent: { principal_id: intent.client, operation_id: intent.operation_id, order: intent.order } }),
    ...(state === 'UNCONFIRMED' && updated_at > 0 && Date.now() - updated_at >= 86400000 && { stale: true }),
    legacy: { ...legacyDetails(row, row.task_id), phase: ledgerTaskPhase(row) } };
}

function projectOperation(row, computerId, task) {
  const at = timestamp(row.at) ? row.at : 0;
  const updated_at = [row.reconciledAt, row.completedAt, at].find(timestamp);
  const task_id = row.task_id || row.result?.task_id;
  const project = task?.project_path || row.result?.project || row.result?.project_path;
  const native_ref = task?.native_ref;
  const details = { ...legacyDetails(row.result ?? row, row.id), ...legacyDetails(row, row.id) };
  return { schema_version: 1, operation_id: row.id, authority: {
    principal_id: row.controller_client || row.client || row.operation_owner || row.device,
    device_id: row.device, computer_id: computerId, action: row.name, authorization_ref: 'legacy-receipt:' + row.id,
    ...(present(task?.project_scope) && { workspace_scope: task.project_scope }),
  }, intent_digest: row.hash, state: operationStates[row.state], at, updated_at, legacy: details, owner: ownerOf(row),
    ...(present(task_id) && { task_id }), ...(present(project) && { project_path: project }),
    ...((task?.app || row.result?.app) && { app: task?.app || row.result.app }),
    ...(native_ref && { native_ref }) };
}

export async function readShadowLedger(computerId) {
  const root = storageRoot() ?? null;
  const taskDir = taskDirectory(root);
  const coldDir = path.join(taskDir, UNKNOWN_ARCHIVE);
  const [hotTasks, coldTasks, hotOperations, coldOperations, hotKeys, coldKeys, migratedOperations, migratedKeys] = await Promise.all([
    legacyNames(taskDir, taskFilename), legacyNames(coldDir, taskFilename),
    legacyNames(path.join(DATA_DIR, 'ra-mcp-operations'), opFile),
    legacyNames(path.join(DATA_DIR, 'ra-mcp-operations-archive-v1'), opFile, true),
    legacyNames(REQUEST_BINDING_DIR, bindingFile),
    legacyNames(path.join(DATA_DIR, 'ra-mcp-request-ids-archive-v2'), bindingFile, true),
    root ? legacyNames(recordDirectory('operation', root), opFile) : [],
    root ? legacyNames(recordDirectory('binding', root), bindingFile) : [],
  ]);
  const tasks = new Map(), operations = [], events = [], bindings = new Map();
  const issues = {};
  const issue = reason => { issues[reason] = (issues[reason] || 0) + 1; };
  const seenTaskFiles = new Set(hotTasks);
  for (const [files, directory, archived] of [[hotTasks, taskDir, false], [coldTasks, coldDir, true]]) {
    for (const file of files) {
      if (archived && seenTaskFiles.has(file)) continue;
      try {
        const row = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
        if (!row || row.task_id + '.json' !== file || !present(row.device) || !present(row.project)
            || !apps.has(row.app) || typeof row.prompt !== 'string' || archived && row.state !== 'UNKNOWN') {
          issue('invalid_task_record');
          continue;
        }
        if (!Object.hasOwn(taskStates, row.state)) {
          issue('unmapped_task_state');
          continue;
        }
        const task = projectTask(row, computerId, archived);
        tasks.set(row.task_id, task);
        for (const event of taskOutbox(row)) {
          if (!event || event.owner !== row.device || event.taskId !== row.task_id || event.app !== row.app
              || event.source !== 'mcp' || !present(event.name) || !present(event.occurrence)) {
            issue('invalid_outbox_event');
            continue;
          }
          events.push({ schema_version: 1, event_id: taskEventId(event), at: timestamp(event.at) ? event.at : task.updated_at,
            name: event.name, source: 'mcp', computer_id: computerId, owner_device_id: row.device, task_id: row.task_id,
            ...(task.operation_id && { operation_id: task.operation_id }), occurrence: event.occurrence,
            ...(present(event.state) && { state: event.state }), payload: { app: row.app, project_path: row.project } });
        }
      } catch (error) { issue(error.code === 'ENOENT' ? 'task_changed_during_read' : 'invalid_task_record'); }
    }
  }
  for (const id of new Set([...hotOperations, ...coldOperations, ...migratedOperations].map(name => name.slice(0, 36)))) {
    try {
      const row = readOperationRecord(id, root);
      if (!row || !present(row.device) || !present(row.name)) {
        issue('invalid_operation_record');
        continue;
      }
      if (!Object.hasOwn(operationStates, row.state)) {
        issue('unmapped_operation_state');
        continue;
      }
      const task = tasks.get(row.task_id || row.result?.task_id);
      operations.push({ value: projectOperation(row, computerId, task?.owner_device_id === row.device ? task : undefined),
        controller: row.controller_client, externalOwner: row.operation_owner });
    } catch { issue('invalid_operation_record'); }
  }
  for (const key of new Set([...hotKeys, ...coldKeys, ...migratedKeys])) {
    try {
      const row = readClientRequestBinding(path.join(REQUEST_BINDING_DIR, key), root);
      const { id, fingerprint, window_id } = row;
      const list = bindings.get(id) ?? [];
      list.push({ binding_key: key, operation_id: id, fingerprint, owner: ownerOf(row), ...(window_id && { window_id }) });
      bindings.set(id, list);
    } catch { issue('invalid_request_binding'); }
  }
  const linked = new Set(operations.map(({ value }) => value.operation_id));
  for (const [id, keys] of bindings) {
    if (!linked.has(id)) issues.unlinked_request_binding = (issues.unlinked_request_binding || 0) + keys.length;
  }
  return { tasks: [...tasks.values()], operations, events, bindings, issues };
}
