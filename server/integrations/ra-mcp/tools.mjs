import { agentDefinitions, hasTaskAddress, isTaskCreationAddress, isWindowlessTask, taskAddressCapability,
  taskSessionKey, taskTransport, taskTransports, validTaskAddress, waitsForIdleQueue } from '../../agents/definitions.mjs';
import { agentReadiness } from './capability-query.mjs';
import { fusionProject } from '../../fusion/state.mjs';
import { publicErrorCode } from './errors.mjs';
import { settingFailureDetails } from '../../agent/setting-feedback.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { computerId, computerName, listDevices, needsTotp } from '../../../lib/auth.mjs';
import { IS_WIN, localFilePath, samePath } from '../../../lib/platform.mjs';
import { mcpOverviewSnapshot } from '../../overview.mjs';
import { terminalService } from '../../terminal-service.mjs';
import * as local from '../chatgpt/local-files.mjs';
import { insidePath as inside } from '../../../lib/platform.mjs';
import { publishWindowsMcpFile, windowsMcpPath } from './platform/windows.mjs';
import { windowsFileOperation, windowsFileRoot } from './platform/windows-secure-files.mjs';
import { workspaceAllowsSession, workspaceIsRestricted, workspaceRoot } from './workspace.mjs';
import { checkArgs, definitions, eventActions, mcpOperationUuid, phoneDefinitions, phoneNames, sessionAddress, SESSION_PAGE_LIMIT, usesSessionAddress } from './schemas.mjs';
import { grepWorkspaceFiles, readWorkspaceFile } from './file-reads.mjs';
import { getHostResources } from './host-resources.mjs';
import { readPairedCluster } from './cluster-overview.mjs';
import { summarizeSession } from './session-summary.mjs';
import { phoneCapabilities } from '../../phone/control.mjs';
import { phoneBlockReasons } from '../../phone/safety.mjs';
import { controlLogEntry, controlLogOutcome, confirmMcpControl } from '../../control-log.mjs';
import { awaitCdpRead } from '../../cdp.mjs';
import { checkLateReceipt } from './late-receipts.mjs';
import * as taskService from './tasks.mjs';
import { dispatchCapacity } from '../../agent/dispatch-capacity.mjs';
import { b2Enabled, ownerOf, ownerViolation } from '../../kernel/ledger-owners.mjs';
import { kernelRead, newTaskOwner } from '../../kernel/relay-ledger.mjs';
import { diagnosticEvent, readTaskDiagnostics, withTaskDiagnostic } from '../../agent/task-diagnostics.mjs';
import { TASK_APPS } from './task-store.mjs';
import { settled } from './task-state.mjs';
import { readOperationRecord as record, writeOperationRecord as persist,
  archiveOperationReceipt, archiveOperationHistory } from './operation-archive.mjs';
import { nativeTaskLedger, discoverNativeApps, listNativeSessions, readNativeSession, sendNativeMessage, readTaskNativeProgress, cancelNativeTask, createNativeTaskSession, reusableNativeSessions, verifyExistingTaskSession,
  prepareNativeTaskApproval, controlNativeSession, readNativeSendAcknowledgement } from './native-apps.mjs';

export { checkArgs, definitions } from './schemas.mjs';
const observedReads = new Set(['operation_status', 'get_host_resources', 'list_cluster_overview', 'read_session', 'get_task', 'list_app_capabilities']);
const filePath = process.platform === 'win32' ? windowsMcpPath : input => input;
const publishFile = process.platform === 'win32' ? publishWindowsMcpFile : undefined;
const selected = async (device, args, snapshotOptions) => {
  const snapshot=await mcpOverviewSnapshot(device.id,args.app,{...snapshotOptions,threadId:args.thread_id,allowSession:workspaceAllowsSession});
  const list=snapshot.sessions.filter(s=>s.app===args.app&&s.windowId===args.window_id&&s.threadId===args.thread_id&&!s.dormant&&workspaceAllowsSession(s));
  if(list.length!==1 || list[0].host)throw Error('session_not_found_or_remote');
  if (args.project_path && (!list[0].workspace || !samePath(fs.realpathSync(list[0].workspace), args.project_path)))
    throw Error('task_project_mismatch');
  return list[0];
};
const getValidDevice = id => {
  const d=listDevices().find(x=>x.id===id);
  if(!d||needsTotp(d))throw Error('device_pairing_revoked');
  return d;
};
const sha=v=>crypto.createHash('sha256').update(v).digest('hex');
const safeErr = publicErrorCode;
const sessionMutations = new Set(['manage_session', 'set_session_setting', 'queue_action']);
const locks=new Set(),terminalOwner=new Map();
const createsTask = new Set(['create_task', 'submit_task', 'retry_task']);
const taskReceiptActions = new Set([...createsTask, 'start_task', 'cancel_task', 'approve_task', 'reconcile_task']);
export const taskLedgerRecord = (device, id) => taskService.getStoredTask(device, id);

function archiveTaskSettled(row) {
  if (!row.task_id) return false;
  let task;
  try { task = taskService.getStoredTask({ id: row.device }, row.task_id); }
  catch (error) { if (error.message === 'task_not_found') return false; throw error; }
  const bound = row.name === 'start_task' ? task.start_operation_id === row.id
    : task.operation_id === row.id && task.operation_input_sha256 === row.hash;
  return bound && settled.has(task.state);
}

function reportArchiveError(record, reason) {
  console.error('[ra-mcp] operation archive', record, reason);
}

function archiveReceipt(row) {
  try { archiveOperationReceipt(row.id, row, archiveTaskSettled); }
  catch (error) { reportArchiveError(row.id, error.code || 'archive_failed'); }
}

async function mutating(device,name,args,action,semantics,options) {
  const { controllerClient: client, source = 'mcp', operationOwner } = options || {};
  if(!mcpOperationUuid.test(args.operation_id||''))throw Error('invalid_operation_id');
  getValidDevice(device.id);
  const id=args.operation_id,input=[device.id,name,options?.operationInput ?? args,...(semantics ? [semantics] : [])];
  const legacyKey=sha(JSON.stringify(input));
  // Phone steps contain nested JSON objects. Member order does not change their meaning.
  const key=phoneNames.has(name) ? sha(JSON.stringify(input, (_key, value) =>
    value && typeof value==='object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(field=>[field,value[field]])) : value)) : legacyKey;
  const previous=record(id);
  const ledgerOwner = options?.ledgerOwner ?? (taskReceiptActions.has(name) && b2Enabled()
    ? previous ? ownerOf(previous)
      : createsTask.has(name) ? newTaskOwner() : ownerOf(taskLedgerRecord(device, args.task_id))
    : undefined);
  if(previous){
    if (ledgerOwner && ownerOf(previous) !== ledgerOwner) ownerViolation('operation', id, ledgerOwner);
    if((previous.hash!==key&&previous.hash!==legacyKey)||previous.device!==device.id||previous.operation_owner!==operationOwner
        ||previous.controller_client && previous.controller_client!==client)
      throw Error('operation_id_conflict');
    if(name==='approve_task' && !options?.publicCall)throw Error('approval_operation_already_processed');
    if (name === 'send_message' && (previous.result?.native_append || previous.late_send)) {
      return options?.publicCall ? operationSnapshot(device, id, operationOwner, client, name, options)
        : reconcileSendReceipt(device, id, operationOwner, client);
    }
    archiveReceipt(previous);
    return recoverTaskReceipt(device, previous);
  }
  if(locks.has(id))throw Error('operation_in_progress');
  locks.add(id);
  const taskId = createsTask.has(name) ? crypto.randomUUID() : eventActions.has(name) ? undefined : args.task_id;
  const row={id,name,device:device.id,hash:key,state:'STARTED',at:Date.now(),
    ...(taskId ? { task_id:taskId } : {}), ...(source === 'hub' ? { source } : {}),
    ...(operationOwner ? { operation_owner: operationOwner } : {}),
    ...(options?.publicCall && client ? { controller_client: client } : {}),
    ...(ledgerOwner && { owner: ledgerOwner }),
    ...(options?.transferIntent && { transfer_intent: options.transferIntent })};
  try {
    persist(id,row,true);
    const audit = controlLogEntry({ source, client, device: device.id, id, action: name, at: row.at, phoneId: args.phone_id });
    const trace = taskId || name === 'send_message' || sessionMutations.has(name)
      ? { source, device: device.id, operationId: id, taskId, app: args.app, windowId: args.window_id, threadId: args.thread_id } : undefined;
    if (trace) diagnosticEvent('dispatch', { action: name, reason: 'operation_started' }, trace);
    let done, nativeSend, lateSend;
    const beforeDirectSend = name === 'send_message' && taskAddressCapability(args.app, args.window_id, 'directSubmissionFence') ? proof => {
      if (proof.requestId !== id || proof.threadId !== args.thread_id || !proof.messageId)
        throw Error('native_submit_identity_mismatch');
      nativeSend = { app: args.app, project_path: args.project_path, window_id: args.window_id, thread_id: args.thread_id,
        request_id: id, native_message_id: proof.messageId,
        ...(proof.originalNativeMessageId && { native_append: {
          original_native_message_id: proof.originalNativeMessageId, state: 'NATIVE_SUBMITTING',
        } }),
        state: 'UNKNOWN', reason: 'native_receipt_pending' };
      persist(id, { ...row, result: nativeSend });
    } : undefined;
    try {
      const invoke = () => action({ taskId, operationId:id, inputSha256:key, beforeDirectSend, owner: ledgerOwner,
        onUnconfirmedSend: receipt => { lateSend = receipt; } });
      const value = await (trace ? withTaskDiagnostic(trace, invoke) : invoke());
      const state = cancellationWasAcknowledged(row, value) ? 'ACKNOWLEDGED'
        : name === 'approve_task' && value?.approval_response?.state === 'UNCONFIRMED' ? 'UNKNOWN' : value?.state || 'SUCCEEDED';
      done={...row,state,result:value,completedAt:Date.now()};
    }catch(e){
      const error = safeErr(e);
      if (ledgerOwner === 'kernel' && error === 'kernel_unavailable') {
        e.retry = 'query_original';
        throw e;
      }
      const rpcCode = e?.rpcCode ?? e?.acpDiagnostic?.rpc_code ?? e?.cause?.rpcCode;
      done={...row,state:e?.outcomeUnknown?'UNKNOWN':phoneBlockReasons.has(error)?'BLOCKED':'FAILED',error,completedAt:Date.now(),
        ...(error === 'native_setting_not_available' && (e.setting_feedback || name === 'set_session_setting')
          && { setting_feedback: e.setting_feedback || settingFailureDetails(args.kind) }),
        ...(sessionMutations.has(name) && Number.isSafeInteger(rpcCode) && Math.abs(rpcCode) <= 0x7fffffff && { rpc_code: rpcCode }),
        ...(e?.outcomeUnknown && nativeSend ? { result: nativeSend } : {}),
        ...(e?.code==='ambiguous_reusable_session' ? { candidates:e.candidates } : {}),
        ...(error==='phone_busy_by_other_controller' && e.controller ? { controller:e.controller } : {})};
    }
    const late = lateSend && done.state === 'UNKNOWN' && done.result?.request_id === id
      ? { projectPath: lateSend.binding.projectPath, proof: lateSend.lateSend } : null;
    if (late && lateSend.durableLateSend) done.late_send = late;
    try { persist(id,done); }
    catch {
      // The action may already have happened. A receipt storage failure must never
      // turn that action into a retryable FAILED result. STARTED remains a fence
      // even when the best-effort UNKNOWN write also fails.
      const unknown={...row,state:'UNKNOWN',error:'operation_receipt_unconfirmed',
        ...(done.result!==undefined?{result:done.result}:{}),completedAt:Date.now()};
      try { persist(id,unknown); } catch {}
      if (ledgerOwner === 'kernel' && !record(id)?.completedAt)
        unknown.retry = 'query_original';
      done = unknown;
    }
    archiveReceipt(done);
    const result = done.result;
    if (trace && ['FAILED', 'UNKNOWN', 'BLOCKED'].includes(done.state)) {
      const phase = name === 'cancel_task' ? 'cancel' : name === 'approve_task' ? 'approval'
        : name === 'reconcile_task' ? 'reconcile' : 'dispatch';
      diagnosticEvent(phase, { action: name, to: done.state,
        reason: done.error || result?.error || result?.reason || result?.note || 'readback_unconfirmed' }, {
        ...trace, app: result?.app || trace.app, windowId: result?.window_id, threadId: result?.thread_id,
      });
    }
    controlLogOutcome(audit, name, done.state, done.error || result?.reason || result?.error);
    if (late)
      checkLateReceipt(async () => {
        const current = record(id);
        if (current?.hash !== row.hash || !current.late_send && current.state !== 'UNKNOWN') return true;
        const refreshed = await reconcileLateSend(device, current, late, args.message, options?.publicCall);
        return options?.publicCall ? refreshed.observed_receipt?.state === 'COMPLETED'
          || refreshed.observed_receipt?.state === 'ACKNOWLEDGED'
             && refreshed.observed_receipt.result?.native_append?.disposition !== 'next_turn'
          : !refreshed.late_send && refreshed.state !== 'UNKNOWN';
      });
    return done;
  }finally{locks.delete(id);}
}

function persistSendObservation(row, reconciled) {
  const previous = row.observed_receipt;
  if (previous?.state === reconciled.state && JSON.stringify(previous.result) === JSON.stringify(reconciled.result)) return row;
  const next = { ...row, observed_receipt: { state: reconciled.state, result: reconciled.result,
    observed_at: reconciled.reconciledAt, state_source: 'native_observation' } };
  persist(row.id, next);
  confirmMcpControl(row.id, row.at, row.source);
  return next;
}

async function reconcileLateSend(device, row, late = row.late_send, message, preserveReceipt, authorized) {
  const { id, result: sent } = row;
  if (!late || row.device !== device.id || sent?.request_id !== id || locks.has(id)) return row;
  locks.add(id);
  try {
    const proof = await awaitCdpRead(readNativeSendAcknowledgement(device, {
      app: sent.app, window_id: sent.window_id, thread_id: sent.thread_id, project_path: late.projectPath, operation_id: id,
      lateSend: late.proof, nativeQueueId: sent.native_queue_id, nativeMessageId: sent.native_message_id, message,
    }, { scope: 'ra:read', allowSession: workspaceAllowsSession, assertDevice: () => getValidDevice(device.id) }));
    if (!proof?.native_message_id || proof.request_id !== id || proof.app !== sent.app
        || proof.window_id !== sent.window_id || proof.thread_id !== sent.thread_id || proof.native_queue_id !== sent.native_queue_id
        || sent.native_message_id && proof.native_message_id !== sent.native_message_id
        || sent.native_turn_id != null && proof.native_turn_id !== sent.native_turn_id) return row;
    const state = proof.native_append?.state === 'COMPLETED' ? 'COMPLETED' : 'ACKNOWLEDGED';
    if (state === row.state || authorized && !authorized()) return row;
    getValidDevice(device.id);
    const { reason, ...previousResult } = sent;
    const keepReading = proof.native_append?.disposition === 'next_turn' && state !== 'COMPLETED';
    const reconciled = { ...row, state, error: undefined, ...(keepReading ? {} : { late_send: undefined }),
      result: { ...previousResult, ...proof, state }, reconciledAt: Date.now(),
      original_receipt: row.original_receipt || { state: 'UNKNOWN', reason } };
    if (preserveReceipt) return persistSendObservation(row, reconciled);
    persist(id, reconciled);
    archiveReceipt(reconciled);
    confirmMcpControl(id, row.at, row.source);
    return reconciled;
  } catch { return row; } finally { locks.delete(id); }
}

function readSession(device, args, observeSession) {
  return readNativeSession(device, args, { auth: { scope: 'ra:read', allowSession: workspaceAllowsSession },
    selectSession: (ref, snapshotOptions) => selected(device, ref, observeSession ? { ...snapshotOptions, rememberStatus: false } : snapshotOptions),
    observeSession,
    assertDevice: () => getValidDevice(device.id) });
}

async function readSessionSummary(device, args) {
  let observation;
  const history = await readSession(device, args, value => { observation = value; });
  return summarizeSession(args, history, observation);
}

async function listClusterOverview(device, options) {
  const local = { computer_id: computerId(), name: computerName(), online: true, local: true };
  const nodes = await readPairedCluster(device, local, getHostResources, options);
  return { nodes };
}

function exactSessionArgs(args) {
  const { windowId, projectAlias } = sessionAddress(args);
  let project;
  if (args.project_path) {
    const directory = localFilePath(args.project_path);
    if (!path.isAbsolute(directory)) throw Error('invalid_project_path');
    project = localFilePath(fs.realpathSync(directory));
    if (!fs.statSync(project).isDirectory()) throw Error('invalid_project_path');
    if (projectAlias && !samePath(project, fs.realpathSync(localFilePath(projectAlias)))) throw Error('task_project_mismatch');
  }
  return { ...args, window_id: windowId, ...(project && { project_path: project }) };
}

function terminalDirectory(cwd) {
  const root = workspaceRoot(), directory = fs.realpathSync(path.resolve(root, cwd));
  if (!fs.statSync(directory).isDirectory() || workspaceIsRestricted() && !inside(root, directory))
    throw Error('invalid_terminal_directory');
  return directory;
}

async function listSessions(device, { app, active_only = false, workspace, limit = SESSION_PAGE_LIMIT, cursor }) {
  const authorized = new Map();
  const prefix = workspace && path.resolve(workspaceRoot(), localFilePath(workspace));
  let snapshot;
  const sessionSnapshot = () => snapshot ??= mcpOverviewSnapshot(device.id, app, { allowSession: workspaceAllowsSession });
  for (const row of await listNativeSessions(device, { app, limit, cursor }, {
    auth: { scope: 'ra:read', allowSession: workspaceAllowsSession }, sessionSnapshot,
  })) {
    if (row.host || (app && row.app !== app) || !workspaceAllowsSession(row)
        || active_only && !row.busy && !row.waiting
        || prefix && (!row.workspace || !inside(prefix, localFilePath(row.workspace)))) continue;
    const key = JSON.stringify([row.app, row.windowId, row.threadId]);
    if (!authorized.has(key)) authorized.set(key, row);
  }

  const timestamps = row => [row.updated, row.updatedAt, row.lastUsed, row.lastMessageAt, row.lastActivityAt,
    row.run?.startedAt, row.run?.completedAt];
  const recency = new Map([...authorized].map(([key, row]) => [key, Math.max(0, ...timestamps(row).filter(Number.isFinite))]));
  const keys = [...authorized.keys()].sort((a, b) => recency.get(b) - recency.get(a) || a.localeCompare(b));
  const digest = cursor || keys.length > limit ? sha(JSON.stringify([device.id, app ?? null, active_only, prefix || null, limit, keys])) : null;
  let offset = 0;
  if (cursor) {
    const [position, recorded] = cursor.split('.');
    if (recorded !== digest) throw Error('session_cursor_stale');
    offset = Number(position);
    if (offset >= keys.length) throw Error('invalid_cursor');
  }
  const sessions = keys.slice(offset, offset + limit).map(key => {
    const x = authorized.get(key);
    return { app: x.app, window_id: x.windowId, thread_id: x.threadId, title: x.title, workspace: x.workspace,
      busy: x.busy, waiting: x.waiting, dormant: !!x.dormant,
      ...(x.transport && { transport: x.transport, route_reason: x.routeReason, status_known: x.statusKnown }) };
  });
  const next = offset + sessions.length;
  return { sessions, next_cursor: next < keys.length ? `${next}.${digest}` : null };
}

export function taskContinuationDefaults(device, id) {
  const task = taskService.getStoredTask(device, id);
  return { app: task.app, project_path: task.project };
}

export function prepareTaskInput(args, options) {
  const definition = agentDefinitions[args.app]?.task;
  if (args.transport) {
    const selected = taskTransports(definition).find(route => route.transportId === args.transport);
    if (!selected) throw Error('binding_mismatch');
    if (args.window_id) {
      if (taskTransport(definition, args.window_id, args.thread_id)?.transportId !== args.transport) throw Error('binding_mismatch');
    } else if (args.thread_id && selected.windowId || !args.thread_id && !options?.continuation && selected.transportId !== definition.createTransport && selected.windowId) {
      args = { ...args, window_id: selected.windowId };
    } else if (args.thread_id && !selected.windowless
        || !args.thread_id && !options?.continuation && selected.transportId !== definition.createTransport) {
      throw Error('task_native_session_must_be_complete');
    }
  }
  const namedCreation = isTaskCreationAddress(args.app, args.window_id, args.thread_id);
  if (namedCreation && taskTransport(definition, args.window_id)?.transportId === definition.createTransport) {
    args = { ...args };
    delete args.window_id;
  }
  const forced = namedCreation || options?.sessionPolicy === 'new' || args.new_session === true;
  const explicit = !!args.thread_id;
  if (!namedCreation && !validTaskAddress(args.app, args.window_id, args.thread_id)) throw Error('task_native_session_must_be_complete');
  if (forced && explicit) throw Error('invalid_session_policy');
  if (forced && options?.continuation) throw Error('task_continuation_mismatch');
  if (forced && waitsForIdleQueue(args)) throw Error('invalid_when');
  if (args.exclusive_approval && (!definition?.exclusiveNewApproval || !forced || args.approval_mode !== 'ask'
      || args.when && args.when !== 'idle' || !options?.compact || options.source !== 'mcp' || !options.controllerClient))
    throw Error('invalid_exclusive_approval');
  if (!forced && !explicit && !options?.continuation) {
    if (args.when === 'now') throw Error('invalid_when');
    if (args.when === 'queue') taskService.assertTaskQueue(args.app);
  }
  taskService.validateTaskInput(args);
  return { args, forced, explicit };
}

async function resolveTaskInput(device, { args, forced, explicit }, options, auth) {
  const project = fusionProject(taskService.projectRoot(args.project_path));
  const scope = taskService.projectScope(project.root);
  const input = { ...args, project_path: project.root };
  let preferred;
  if (options?.continuation) {
    preferred = taskService.getStoredTask(device, options.continuation);
    if (preferred.app !== args.app || !hasTaskAddress(preferred.app, preferred.window_id, preferred.thread_id)
        || args.transport && args.transport !== taskTransport(agentDefinitions[preferred.app].task, preferred.window_id, preferred.thread_id)?.transportId
        || (preferred.project_scope || taskService.projectScope(preferred.project)) !== scope
        || explicit && taskSessionKey(args.app, args) !== taskSessionKey(args.app, preferred))
      throw Error('task_continuation_mismatch');
  }
  if (explicit || preferred) {
    const addressed = explicit ? input : { ...input, window_id: preferred.window_id, thread_id: preferred.thread_id };
    const row = await verifyExistingTaskSession(device, addressed, auth, undefined, explicit ? undefined : preferred);
    if (preferred && row.threadId !== preferred.thread_id) throw Error('task_continuation_mismatch');
    const directory = taskService.projectRoot(row.workspace);
    if (taskService.projectScope(directory) !== scope
        || preferred && taskService.projectRoot(preferred.project) !== directory) throw Error('task_project_mismatch');
    await taskService.reconcileTaskSession({ ...addressed, window_id: row.windowId });
    return { input: { ...addressed, project_path: directory, window_id: row.windowId }, reason: preferred ? 'explicit_continuation' : 'explicit_thread' };
  }
  return { input, ...(forced ? { reason: 'explicit_new' } : { automatic: true }) };
}

function cancellationWasAcknowledged(row, task = row.result) {
  return row.name === 'cancel_task' && task?.state === 'UNKNOWN' && task.cancel_acknowledged === true
    && task.task_id === row.task_id && task.cancel_operation_id === row.id;
}

function recoverTaskReceipt(device, row) {
  if (row.state === 'UNKNOWN' && !row.error && cancellationWasAcknowledged(row))
    return { ...row, state: 'ACKNOWLEDGED', original_receipt: { state: row.state } };
  const receipt = row.state === 'STARTED' ? { ...row, state:'UNKNOWN', error:'unconfirmed_outcome' } : row;
  const followsApproval = row.name === 'approve_task' && !!row.result?.approval_response?.evidence?.sdkAnsweredRequestId;
  const followsCancel = row.name === 'cancel_task' && row.result?.cancel_requested && row.result.cancel_operation_id === row.id;
  if (!row.task_id || !followsApproval && !followsCancel && !['STARTED','UNKNOWN','QUEUED'].includes(row.state)
      || row.state === 'QUEUED' && !['submit_task','start_task'].includes(row.name)) return receipt;
  if (!taskReceiptActions.has(row.name)) return receipt;
  if (row.name === 'cancel_task' && row.state === 'UNKNOWN' && row.result?.cancel_operation_id === row.id) return receipt;
  let task;
  try { task = taskService.getStoredTask(device, row.task_id); }
  catch (error) { if (error.message === 'task_not_found') return receipt; throw error; }
  let state;
  if (createsTask.has(row.name)) {
    if (task.operation_id !== row.id || task.operation_input_sha256 !== row.hash) return receipt;
    state = row.name === 'create_task' ? 'QUEUED' : task.state;
  } else if (row.name === 'start_task' && task.start_operation_id === row.id) state = task.state;
  else if (row.name === 'cancel_task' && task.cancel_operation_id === row.id)
    state = settled.has(task.state) || task.cancel_requested ? task.state : 'UNKNOWN';
  else if (row.name === 'approve_task' && task.approval_operation_id === row.id)
    state = task.approval_response?.state === 'CONFIRMED' ? 'ACKNOWLEDGED' : 'UNKNOWN';
  else if (row.name === 'reconcile_task' && task.occupancy_release?.operation_id === row.id) state = task.state;
  else return receipt;
  return { ...receipt, state, error:state === 'UNKNOWN' ? receipt.error : undefined, result:task,
    ...(row.state === state ? {} : { original_receipt:{ state:row.state, error:row.error } }) };
}

const eventOperationOwner = client => client && 'event-client:' + client;

function ownedOperationRecord(device,id,operationOwner,client,action) {
  const row=record(id);
  const owner = row?.name === 'update_event_subscription' ? eventOperationOwner(client) : operationOwner;
  if(!row||row.device!==device.id||row.operation_owner!==owner||row.controller_client&&row.controller_client!==client||action!==undefined&&row.name!==action)throw Error('operation_not_found');
  return row;
}

function transferSnapshot(intent, status) {
  if (!status) return null;
  const { id, ...progress } = status;
  return { transfer_id: id, source_computer_id: intent.source, source_path: intent.source_path,
    destination_path: intent.destination_path, ...progress };
}

const transferTerminal = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

function currentTransfer(row, status) {
  if (status) return transferSnapshot(row.transfer_intent, status);
  if (row.current_transfer) return row.current_transfer;
  if (transferTerminal.has(row.result?.state)) return row.result;
  if (!['STARTED', 'RUNNING', 'UNKNOWN'].includes(row.state)) return null;
  return transferSnapshot(row.transfer_intent, { id: row.id, state: 'UNKNOWN', error: 'transfer_checkpoint_unavailable' });
}

function retainTransferResult(device, id, agentTransferStatus, completion) {
  const retain = () => {
    const status = agentTransferStatus({ device, id });
    if (!transferTerminal.has(status?.state)) return;
    const row = record(id);
    if (row?.device !== device.id || !row.transfer_intent || row.current_transfer
        || !['STARTED', 'RUNNING', 'UNKNOWN'].includes(row.state)) return;
    const next = { ...row, current_transfer: transferSnapshot(row.transfer_intent, status) };
    persist(id, next);
    archiveReceipt(next);
  };
  const report = error => reportArchiveError(id, error.code || 'transfer_receipt_update_failed');
  if (completion) void completion.then(retain).catch(report);
  else try { retain(); } catch (error) { report(error); }
}

function withTaskOutputPreview(device, task) {
  const output_preview = taskService.taskOutputPreview(device, task);
  if (task.state !== 'COMPLETED' || task.next_action !== 'verify_task_output') return { ...task, output_preview };
  const complete = output_preview?.available === true && output_preview.truncated === false && output_preview.stored_at_limit === false;
  return { ...task, output_preview, next_action: complete ? 'verify_included_output' : 'read_task_output' };
}

async function operationSnapshot(device, id, owner, client, action, options) {
  let row = ownedOperationRecord(device, id, owner, client, action);
  if (ownerOf(row) === 'kernel') {
    try { row = kernelRead('operation', [id])[0] ?? row; }
    catch (error) {
      if (error.message !== 'kernel_unavailable') throw error;
      row = { ...row, kernel_available: false };
    }
  }
  if (ownerOf(row) === 'kernel' || row.kernel_rollback || cancellationWasAcknowledged(row)) row = recoverTaskReceipt(device, row);
  if (row.name === 'transfer_file' && row.transfer_intent) {
    const { agentTransferStatus } = await import('../../http/transfer/agent.mjs');
    const status = agentTransferStatus({ device, id });
    if (!row.current_transfer && transferTerminal.has(status?.state)) retainTransferResult(device, id, agentTransferStatus);
    const current_transfer = currentTransfer(row, status);
    return { ...row, ...(current_transfer && { current_transfer }) };
  }
  if (options?.publicCall && row.name === 'send_message'
      && (row.late_send || ['STARTED', 'UNKNOWN'].includes(row.state))) {
    return reconcileSendReceipt(device, id, owner, client, options.authorized, true);
  }
  if (!row.task_id || !taskReceiptActions.has(row.name)) return row;
  try {
    const task = taskService.getStoredTask(device, row.task_id);
    if (createsTask.has(row.name) && (task.operation_id !== row.id || task.operation_input_sha256 !== row.hash)) return row;
    // A caller-supplied task_id in a failed control call does not prove
    // the operation was authorized to act on that task.
    if (!createsTask.has(row.name) && row.result?.task_id !== task.task_id) return row;
    return { ...row, current_task: withTaskOutputPreview(device, { ...task, fresh: false }) };
  } catch (error) {
    if (error.message !== 'task_not_found') throw error;
    return row;
  }
}

async function reconcileSendReceipt(device, id, operationOwner, client, authorized, preserveReceipt = false) {
  const row = ownedOperationRecord(device, id, operationOwner, client);
  if (authorized && !authorized()) throw Error('device_pairing_revoked');
  if (row.late_send) return reconcileLateSend(device, row, row.late_send, undefined, preserveReceipt, authorized);
  const receipt = recoverTaskReceipt(device, row);
  const recoveringFencedSend = row.state === 'STARTED'
    && taskAddressCapability(row.result?.app, row.result?.window_id, 'directSubmissionFence');
  const sent=row.result;
  const append = sent?.native_append;
  const fenced = taskAddressCapability(sent?.app, sent?.window_id, 'directSubmissionFence');
  const adapterLedger = nativeTaskLedger(sent?.app);
  if(row.name!=='send_message'||row.state!=='UNKNOWN'&&!recoveringFencedSend||sent?.state!=='UNKNOWN'
      ||(fenced ? !hasTaskAddress(sent.app, sent.window_id, sent.thread_id) : !adapterLedger?.directAddress?.(sent))
      ||!sent.thread_id||sent.request_id!==id
      ||!['native_receipt_pending','native_receipt_unconfirmed','native_send_failed'].includes(sent.reason)
      ||locks.has(id))return receipt;
  locks.add(id);
  try {
    let proof;
    try {
      proof=await readNativeSendAcknowledgement(device,{app:sent.app,window_id:sent.window_id,
        thread_id:sent.thread_id,operation_id:id,project_path:sent.project_path,...(append && { when: 'now' })},
      {scope:'ra:read',allowSession:workspaceAllowsSession,assertDevice:()=>getValidDevice(device.id)});
    }catch{return receipt;}
    const observedAppend = proof?.native_append;
    const withdrawn = append && observedAppend?.state === 'CANCELLED' && !observedAppend.native_result_id;
    if (append && (!observedAppend || observedAppend.original_native_message_id !== append.original_native_message_id
        || !withdrawn && !['same_turn','next_turn'].includes(observedAppend.disposition))) return receipt;
    if(!proof||proof.app!==sent.app||proof.window_id!==sent.window_id||proof.thread_id!==sent.thread_id
        ||proof.request_id!==id||typeof proof.native_message_id!=='string'
        ||(fenced ? proof.project_path !== sent.project_path || proof.native_message_id !== (sent.native_message_id || id)
          || proof.native_turn_id == null && !withdrawn || !sent.native_message_id && proof.native_turn_id !== id
          : !adapterLedger.directProof?.(sent, proof)))return receipt;
    getValidDevice(device.id);
    if (authorized && !authorized()) return receipt;
    const current=record(id);
    if(!current||current.device!==device.id||current.hash!==row.hash||current.name!==row.name
        ||current.state!==row.state||current.result?.request_id!==id
        ||current.result?.project_path!==sent.project_path
        ||current.result?.app!==sent.app||current.result?.window_id!==sent.window_id
        ||current.result?.thread_id!==sent.thread_id)return receipt;
    const {reason,...previousResult}=sent;
    const reconciled={...row,state:'ACKNOWLEDGED',result:{...previousResult,state:'ACKNOWLEDGED',
      native_message_id:proof.native_message_id,native_turn_id:proof.native_turn_id,queued:false,native_queue_id:'',
      ...(append && { native_append: observedAppend })},
      ...(recoveringFencedSend ? { completedAt:Date.now() } : {}),
      reconciledAt:Date.now(),original_receipt:{state:'UNKNOWN',reason}};
    try {
      if (preserveReceipt) return persistSendObservation(current, reconciled);
      persist(id,reconciled);
    } catch { return receipt; }
    confirmMcpControl(id, current.at, current.source);
    return reconciled;
  }finally{locks.delete(id);}
}

let durableTaskDispatch;
const deniedDispatch = () => Object.assign(Error('durable_dispatch_not_authorized'), { outcomeUnknown: false });
function startOwnedTask(device, id, { compact, dispatchIntent, durableOnly, startOperationId, clientRequestId, terminalIfUnqueued } = {}) {
  const controlAuth = {scope:'ra:control',allowSession:workspaceAllowsSession,assertDevice:()=>getValidDevice(device.id)};
  const authorizeDispatch = durableTaskDispatch && (intent => {
    if (!durableTaskDispatch?.canDispatch({ device: device.id, client: intent.client })) throw deniedDispatch();
  });
  const checkDispatch = row => { if (row.dispatch_intent) authorizeDispatch(row.dispatch_intent); };
  const nativeAuth = row => ({ ...controlAuth, taskId: row.task_id, clientRequestId,
    operationId: startOperationId || row.start_operation_id || row.operation_id,
    ...(row.dispatch_intent ? { authorizeDispatch: () => checkDispatch(row) } : {}),
  });
  const submitExisting=async (row, onApprovalInitialization, beforeNativeCommit, beforeSubmit, routeDiagnostic, onMaterialized)=>{
    const target = row.sessionRoute === 'created' && !row.native_creation?.model_unconfirmed ? row.routing_settings : undefined;
    const effort = target?.effort === '' && agentDefinitions[row.app]?.task?.defaultEffortAliases ? 'default' : target?.effort ?? row.effort;
    const native={app:row.app,window_id:row.window_id,thread_id:row.thread_id,
      project_path:row.project,project_scope:row.project_scope,message:row.prompt,operation_id:row.task_id,when:waitsForIdleQueue(row) ? 'idle' : row.when,
      model:target?.model || row.model,effort,fast:row.fast,
      task_dispatch:true,
      ...(row.native_creation ? {created_session:row.native_creation, confirmed_target:target,
        new_task_approval_mode:row.requested_approval_mode} : onMaterialized ? { new_task_approval_mode: row.requested_approval_mode } : {}),
      ...(row.automatic_route && row.sessionRoute === 'reused' ? { routing_settings:row.routing_settings } : {})};
    return sendNativeMessage(device,native,{...nativeAuth(row),onApprovalInitialization,routeDiagnostic,onMaterialized,
      deferredQueue: waitsForIdleQueue(row),
      beforeSubmit: evidence => {
        checkDispatch(row);
        beforeSubmit(evidence);
      },
      ...(beforeNativeCommit ? { beforeNativeCommit: evidence => {
        checkDispatch(row);
        beforeNativeCommit(evidence);
      } } : {}),
      ...(nativeTaskLedger(row.app)?.lateReceipt ? { onLateReceipt: (receipt, source) => {
        taskService.recordNativeReceipt(device, row.task_id, receipt, source).catch(() => {});
      } } : {}),
      ...(compact || row.session_policy || row.reason
        ? { beforeAction: () => taskService.assertTaskSessionAvailable(row, routeDiagnostic, 'submit_claim') } : {})});
  };
  const createNative=(row, beforeCreate, onCreated)=>createNativeTaskSession(device,row,{
    ...nativeAuth(row), beforeCreate, onCreated,
    onLateCreated: receipt => taskService.recordLateNativeCreation(device,row.task_id,receipt),
  });
  const routeNative = (row, routeDiagnostic) => reusableNativeSessions(device, { ...row, project: fusionProject(row.project) },
    { ...controlAuth, routeDiagnostic, ...(waitsForIdleQueue(row) && { inFlight: taskService.activeQueueSessions(row) }) },
    taskService.reusableSessionFilter(row));
  return taskService.startTask(device,id,submitExisting,createNative,{ compact, routeNative, dispatchIntent, durableOnly, authorizeDispatch, startOperationId, terminalIfUnqueued });
}

export function initializeDurableTaskDispatch(canDispatch) {
  void archiveOperationHistory(archiveTaskSettled, reportArchiveError)
    .catch(error => reportArchiveError('startup', error.code || 'archive_failed'));
  const listener = taskService.watchQueuedTaskDispatch((device, id) => startOwnedTask(device, id, { compact: true, durableOnly: true }));
  const dispatch = durableTaskDispatch = { canDispatch };
  return () => {
    listener.close();
    if (durableTaskDispatch === dispatch) durableTaskDispatch = undefined;
  };
}

function listDispatchCapacity(device, app, { summary = false } = {}) {
  const scoped = row => row.owner === device.id
    && (!row.project || workspaceAllowsSession({ workspace: row.project }));
  const holder = row => !scoped(row) ? { source: row.source, binding: { redacted: true }, state: row.status,
    native_observed_at: row.nativeObservedAt ?? null, stale: row.stale, expired: row.expired, occupies: row.occupies,
  } : { source: row.source, owner: row.owner, task_id: row.taskId,
    attempt_id: row.attemptId || (row.runId ? row.id : undefined),
    project_path: row.project, thread_id: row.threadId, state: row.status, reason: row.reason,
    binding: { id: row.bindingId, thread_id: row.threadId, window_id: row.windowId,
      native_message_id: row.nativeMessageId, native_turn_id: row.nativeTurnId, native_queue_id: row.nativeQueueId,
      connection_generation: row.connectionGeneration },
    state_source: row.source, state_observed_at: row.nativeObservedAt ?? null,
    native_observed_at: row.nativeObservedAt ?? null, fresh: !row.stale && !row.invalid,
    stale: row.stale, expired: row.expired, occupies: row.occupies, invalid_record: row.invalid ? row.record : undefined };
  return { capacity_kind: 'dispatch_slots', capacity_scope: 'host_app', capacity: (app ? [app] : [...TASK_APPS]).map(appId => {
    const result = dispatchCapacity(appId, { details: true });
    const counts = { app: appId, limit: result.limit, in_use: result.inUse, remaining_slots: result.available,
      complete: result.complete, unknown_in_use: result.unknownInUse, observed_at: result.observedAt };
    if (summary) return counts;
    return { ...counts, sources: result.sources.map(source => ({ source: source.source, observed_at: source.observedAt, fresh: source.fresh,
        holder_count: source.holderCount, invalid_count: source.invalidCount, stale_count: source.staleCount,
        expired_count: source.expiredCount, error: source.error })),
      holders: result.holders.map(group => ({ entries: group.map(holder),
        other_owner_count: group.filter(row => !scoped(row)).length })),
      isolated: result.isolated.map(holder) };
  }) };
}

async function exec(device,name,args,options) {
  const mutate = (action, semantics) => mutating(device,name,args,action,semantics,options);
  if (eventActions.has(name)) {
    if (!options?.eventCall) throw Error('unknown_action');
    if (name !== 'update_event_subscription') return options.eventCall(name, args);
    const { operation_id, ...params } = args;
    return mutating(device, name, args, () => options.eventCall(name, params), undefined,
      { ...options, operationOwner: eventOperationOwner(options.controllerClient) });
  }
  if (phoneNames.has(name)) {
    const call=()=>phoneCapabilities.call(device,name,args,options?.signal,options?.authorized);
    const write=phoneDefinitions.some(def=>def.name===name&&!def.annotations.readOnlyHint);
    return write?mutate(call):call();
  }
  if(name==='list_devices')return {devices:[{computer_id:computerId(),device_id:device.id,name:computerName(),kind:'local',root:workspaceRoot()}]};
  if (name === 'list_agents') {
    const { apps, partial } = await discoverNativeApps(device, workspaceAllowsSession, undefined, undefined,
      { view: 'summary', includeSessions: false, signal: options?.signal });
    return { agents: Object.values(apps).map(agentReadiness), partial };
  }
  if(name==='list_sessions')return listSessions(device,args);
  if (name === 'read_session') {
    const view = args.view ?? (args.summary ? 'summary' : 'history');
    if (view === 'summary') return readSessionSummary(device, args);
    if (view === 'history') return readSession(device, args);
    const action = { settings: 'read_setting', queue: 'read_queue', actions: 'session_actions' }[view];
    return controlNativeSession(device, { ...args, action }, { scope: 'ra:read', allowSession: workspaceAllowsSession });
  }
  if(name==='get_host_resources')return getHostResources(device,args);
  if(name==='list_cluster_overview')return listClusterOverview(device,options);
  if (name === 'read_task_diagnostics') {
    try { return readTaskDiagnostics(device.id, args); }
    catch { throw Error('task_diagnostics_unavailable'); }
  }
  if(name==='operation_status')return operationSnapshot(device,args.operation_id,options?.operationOwner,
    options?.controllerClient, options?.receiptAction, options);
  if (name === 'reconcile_operation') {
    const original = ownedOperationRecord(device, args.target_operation_id, options?.operationOwner,
      options?.controllerClient);
    if (original.name !== 'send_message') throw Error('operation_reconciliation_not_applicable');
    return mutate(async () => {
      const current = await reconcileSendReceipt(device, original.id, options?.operationOwner, options?.controllerClient, options?.authorized);
      return { target_operation_id: original.id, operation_state: current.state === 'STARTED' ? 'UNKNOWN' : current.state,
        receipt_updated: current.state !== original.state || current.reconciledAt !== original.reconciledAt };
    });
  }
  if (name === 'list_app_capabilities') {
    const { detail, app, include_sessions = false } = args;
    const catalog = await discoverNativeApps(device.id, workspaceAllowsSession, undefined, app ? [app] : undefined,
      { view: detail ? 'detail' : 'summary', includeSessions: include_sessions, signal: options?.signal });
    const { capacity } = listDispatchCapacity(device, app, { summary: true });
    for (const slots of capacity) {
      const entry = catalog.apps[slots.app];
      if (!entry) continue;
      const { ready, can_create_task: supported } = agentReadiness(entry);
      const dispatchable = ready === false || supported === false ? false
        : ready === true && supported === true && slots.complete && Number.isInteger(slots.remaining_slots)
          ? slots.remaining_slots > 0 : null;
      const { app: _app, ...counts } = slots;
      entry.dispatch = { ...counts, dispatchable };
    }
    return catalog;
  }
  const controlAuth={scope:'ra:control',allowSession:workspaceAllowsSession,clientRequestId:options?.clientRequestId,
    assertDevice:()=>getValidDevice(device.id)};
  if(name==='read_session_setting')return controlNativeSession(device,{...args,action:'read_setting'}, {scope:'ra:read',allowSession:workspaceAllowsSession});
  if(name==='set_session_setting')return mutate(()=>controlNativeSession(device,{...args,action:'set_setting'},controlAuth));
  if(name==='read_session_queue')return controlNativeSession(device,{...args,action:'read_queue'}, {scope:'ra:read',allowSession:workspaceAllowsSession});
  if(name==='queue_action')return mutate(()=>controlNativeSession(device,{...args,action:'queue',queue_action:args.action},controlAuth));
  if(name==='list_session_actions')return controlNativeSession(device,{...args,action:'session_actions'}, {scope:'ra:read',allowSession:workspaceAllowsSession});
  if(name==='manage_session')return mutate(()=>controlNativeSession(device,{...args,action:'manage_session',session_action:args.action},controlAuth));
  if(name==='create_task'||name==='submit_task') {
    const taskRoute = options?.taskRoute ?? prepareTaskInput(args, options);
    return mutate(async operation=>{
      // A signed Hub peer call authorizes this invocation, without granting deferred OAuth dispatch.
      const durable = options?.operationOwner ? undefined : durableTaskDispatch;
      const queuedSubmit = name === 'submit_task' && waitsForIdleQueue(args);
      if (queuedSubmit && !(durable && options?.compact && options.controllerClient)) throw deniedDispatch();
      const route=await resolveTaskInput(device,taskRoute,options,controlAuth);
      diagnosticEvent('selection', { reason: route.reason || 'dispatch_preflight',
        window_id: route.input.window_id, thread_id: route.input.thread_id });
      const dispatch = name === 'submit_task' && options?.compact && options.controllerClient
        && (queuedSubmit || (route.automatic || route.reason === 'explicit_new') && (!args.when || args.when === 'idle'))
        ? durable : null;
      const dispatchIntent = dispatch && { client: options.controllerClient, operation_id: args.operation_id };
      if (dispatch && (!options.authorized() || !dispatch.canDispatch({ device: device.id, client: dispatchIntent.client })))
        throw deniedDispatch();
      const created=taskService.createTask(device,route.input,{ automatic:route.automatic, reason:route.reason, dispatchIntent, operation,
        exclusiveApprovalClient:args.exclusive_approval ? options.controllerClient : undefined });
      return name==='submit_task' ? startOwnedTask(device,created.task_id,{ compact: options?.compact, clientRequestId: options?.clientRequestId,
        terminalIfUnqueued: options?.publicCall }) : created;
    },options?.compact ? { session_policy:options.sessionPolicy, continue_task_id:options.continuation } : undefined);
  }
  if(name==='start_task')
    return mutate(()=>{
      const dispatchIntent = !options?.operationOwner && durableTaskDispatch && options?.compact && options.controllerClient
        && { client: options.controllerClient, operation_id: args.operation_id };
      if (dispatchIntent && !options.authorized()) throw deniedDispatch();
      return startOwnedTask(device,args.task_id,{ compact: options?.compact, dispatchIntent, startOperationId:args.operation_id, clientRequestId:options?.clientRequestId });
    });
  if (name === 'get_task') {
    const stored = b2Enabled() ? taskService.getStoredTask(device, args.task_id, true) : undefined;
    if (stored?.kernel_available === false) return withTaskOutputPreview(device, stored);
    try {
      const task = await taskService.refreshTask(device, args.task_id, row => readTaskNativeProgress(device, row, {
        reconcileSubmission: taskService.canReconcileNativeSubmission(row),
        manualSubmission: taskService.canReconcileSubmissionManually(row),
      }));
      return withTaskOutputPreview(device, task);
    } catch (error) {
      if (stored?.owner !== 'kernel' || error.message !== 'kernel_unavailable') throw error;
      return withTaskOutputPreview(device, { ...stored, kernel_available: false });
    }
  }
  if(name==='reconcile_task')return mutate(({ operationId }) =>
    taskService.reconcileTaskOccupancy(device, args.task_id, { manual: true, operationId, authorize: () => {
      getValidDevice(device.id);
      if (options?.authorized && !options.authorized()) throw Error('device_pairing_revoked');
    } }));
  if (name === 'list_tasks') return {
    ...taskService.listTasks(device, { ...args, order: args.order ?? 'attention' }, b2Enabled()),
    ...(args.include_capacity !== false && listDispatchCapacity(device, args.app, { summary: true })),
  };
  if(name==='list_task_unknown_sources')return taskService.listTaskUnknownSources(device,args);
  if(name==='list_dispatch_capacity')return listDispatchCapacity(device,args.app,{ summary: !args.detail });
  if (name === 'read_task_output') {
    const output = taskService.readStoredTaskOutput(device, args);
    const stored = b2Enabled() ? taskService.getStoredTask(device, args.task_id, true) : undefined;
    return stored?.kernel_available === false ? { ...output, kernel_available: false } : output;
  }
  if(name==='cancel_task')
    return mutate(()=>taskService.cancelTask(device,args.task_id,
      (task,options)=>cancelNativeTask(device,task,{...options,auth:{...controlAuth,operationId:args.operation_id}}), args.operation_id));
  if(name==='approve_task')
    return mutate(()=>taskService.approveTask(device,args.task_id,{
      kind:args.kind,request_id:args.request_id,decision:args.decision,operationId:args.operation_id,
      controllerClient:options?.source === 'mcp' ? options.controllerClient : undefined,
      answers:args.answers_json?JSON.parse(args.answers_json):[]},
      (task,options)=>prepareNativeTaskApproval(device,task,options,{...controlAuth,operationId:args.operation_id})));
  if (name === 'retry_task') return mutate(async operation => {
    const dispatch = options?.publicCall && !options.operationOwner && options.controllerClient && durableTaskDispatch;
    const dispatchIntent = dispatch ? { client: options.controllerClient, operation_id: operation.operationId } : undefined;
    if (dispatch && (!options.authorized() || !dispatch.canDispatch({ device: device.id, client: dispatchIntent.client })))
      throw deniedDispatch();
    const created = taskService.retryTask(device, args.task_id, { ...options, operation, dispatchIntent, immediate: options?.publicCall });
    return options?.publicCall ? startOwnedTask(device, created.task_id, { compact: true,
      clientRequestId: options.clientRequestId, terminalIfUnqueued: true }) : created;
  });
  if (name === 'transfer_file' || name === 'manage_transfer') {
    const { prepareAgentTransfer, startAgentTransfer, cancelAgentTransfer, agentTransferStatus } =
      await import('../../http/transfer/agent.mjs');
    const { runningPeerTransfer } = await import('../../http/transfer/peer.mjs');
    const retain = id => retainTransferResult(device, id, agentTransferStatus, runningPeerTransfer(device, id)?.done);
    const { pairedHub, authorized, signal, operationOwner, controllerClient } = options ?? {};
    const canContinue = options?.authorizeBackground ?? authorized;
    if (!authorized?.() || !canContinue?.()) throw Error('transfer_authorization_lost');
    if (name === 'transfer_file') {
      const prepared = options?.transferIntent ?? await prepareAgentTransfer({ device, pairedHub, args, authorized, signal });
      const row = await mutating(device, name, args, async ({ operationId }) => {
        if (!authorized()) throw Error('device_pairing_revoked');
        return transferSnapshot(prepared, await startAgentTransfer({ device, pairedHub, id: operationId, prepared,
          authorized: canContinue }));
      }, undefined, { ...options, transferIntent: prepared });
      if (['STARTED', 'RUNNING', 'UNKNOWN'].includes(row.state)) retain(row.id);
      const current_transfer = currentTransfer(row, agentTransferStatus({ device, id: row.id }));
      return { ...row, ...(current_transfer && { current_transfer }) };
    }
    const original = ownedOperationRecord(device, args.transfer_id, operationOwner, controllerClient, 'transfer_file');
    const prepared = original.transfer_intent;
    if (!prepared) throw Error('transfer_not_found');
    return mutate(async () => {
      if (!authorized()) throw Error('device_pairing_revoked');
      let status = agentTransferStatus({ device, id: original.id });
      if (args.action === 'cancel') status = await cancelAgentTransfer({ device, id: original.id });
      else if (status?.state === 'PAUSED' || status?.state === 'UNKNOWN' || !status && original.state === 'STARTED')
        status = await startAgentTransfer({ device, pairedHub, id: original.id, ...(!status && { prepared }),
          authorized: canContinue });
      if (!status) {
        if (original.current_transfer) return original.current_transfer;
        throw Error('transfer_checkpoint_unavailable');
      }
      retain(original.id);
      return transferSnapshot(prepared, status);
    });
  }
  if(name==='list_files')return process.platform === 'win32'
    ? windowsFileOperation('list',windowsFileRoot(),filePath(args.path)) : local.listFiles(workspaceRoot(),filePath(args.path));
  if(name==='read_file')return readWorkspaceFile(args);
  if(name==='grep_files')return grepWorkspaceFiles(args, options?.signal);
  if(name==='save_file'||name==='create_file')
    return mutate(()=>process.platform === 'win32'
      ? windowsFileOperation(name==='save_file'?'save':'create',windowsFileRoot(),filePath(args.path),args.content,
        name==='save_file'?args.expected_sha256:undefined)
      : local.writeFile(workspaceRoot(),filePath(args.path),args.content,
      name==='save_file'?args.expected_sha256:undefined,publishFile));
  if(name==='send_message')return mutate(({ beforeDirectSend, onUnconfirmedSend })=>
    sendNativeMessage(device,args,{ ...controlAuth,
      onUnconfirmedSend,
      ...(beforeDirectSend && { beforeSubmit: beforeDirectSend }),
      ...(agentDefinitions[args.app]?.task?.directSubmissionFence && args.when === 'now' && { authorizeDispatch: () => {
        options?.signal?.throwIfAborted();
        if (options?.authorized && !options.authorized()) throw Error('device_pairing_revoked');
      } }),
      ...(args.when === 'queue' && options?.authorized?.() && { queueClient: options.controllerClient }),
    }));
  if(name==='list_terminals'){
    const owned=[...terminalOwner].filter(([,id])=>id===device.id);
    return {terminals:terminalService.list().filter(t=>owned.some(([tid])=>t.id===tid))};
  }
  if(name==='read_terminal'){
    if(terminalOwner.get(args.terminal_id)!==device.id)throw Error('terminal_not_owned');
    return terminalService.snapshot(args.terminal_id, { sinceSeq: args.since_seq, tailLines: args.tail_lines });
  }
  if(name==='open_terminal')return mutate(async()=>{
    const cwd=terminalDirectory(args.cwd);
    const t=await terminalService.create({cwd});terminalOwner.set(t.id,device.id);
    return {terminal_id:t.id,terminal:terminalService.snapshot(t.id)};
  });
  if (name === 'run_command') return mutate(() => {
    options?.signal?.throwIfAborted();
    if (options?.authorized && !options.authorized()) throw Error('device_pairing_revoked');
    getValidDevice(device.id);
    return terminalService.runCommand({ cwd: terminalDirectory(args.cwd), command: args.command,
      timeoutMs: args.timeout_ms, signal: options?.signal });
  });
  if(name==='send_terminal')return mutate(async()=>{
    if(terminalOwner.get(args.terminal_id)!==device.id)throw Error('terminal_not_owned');
    await terminalService.submit(args.terminal_id,args.command);
    return {sent:true,terminal_id:args.terminal_id};
  });
  if(name==='close_terminal')return mutate(async()=>{
    if(terminalOwner.get(args.terminal_id)!==device.id)throw Error('terminal_not_owned');
    await terminalService.close(args.terminal_id);terminalOwner.delete(args.terminal_id);
    return {closed:true};
  });
  throw Error('tool_not_found');
}
export async function runTool(device,scope,name,args,options) {
  const d=definitions.find(x=>x.name===name);
  if(!d)throw Error('tool_not_found');
  checkArgs(d,args);
  if(!String(scope||'').split(/\s+/).includes('ra:control')&&!d.annotations.readOnlyHint)throw Error('write_scope_required');
  if ((observedReads.has(name) || eventActions.has(name) || ['read_task_diagnostics'].includes(name) || phoneNames.has(name)) && !String(scope || '').split(/\s+/).some(value => value === 'ra:read' || value === 'ra:control'))
    throw Error('scope_required');
  getValidDevice(device.id);
  if (usesSessionAddress(name)) {
    options = { ...options, operationInput: args };
    args = exactSessionArgs(args);
  }
  let result = await exec(device,name,args,options);
  if (observedReads.has(name)) {
    getValidDevice(device.id);
    if (options?.authorized && !options.authorized()) throw Error('device_pairing_revoked');
  }
  if (result && (Object.hasOwn(result, 'operation_owner') || Object.hasOwn(result, 'controller_client')
      || Object.hasOwn(result, 'transfer_intent'))) {
    const { operation_owner, controller_client, transfer_intent, ...receipt } = result;
    result = receipt;
  }
  if (name === 'operation_status' || name === 'send_message') {
    const { late_send, ...receipt } = result;
    return { ...receipt, computer_id: computerId(), device_id: device.id };
  }
  return name === 'list_app_capabilities' || name === 'list_dispatch_capacity' || !d.annotations.readOnlyHint
    ? { ...result, computer_id: computerId(), device_id: device.id } : result;
}
