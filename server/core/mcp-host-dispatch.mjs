import { computerUse } from '../visual/computer.mjs';
import { agentDefinitions, taskAddressCapability } from '../agents/definitions.mjs';
import { dispatchAvailability, modelAvailability } from '../agents/executor-availability.mjs';
import { agentReadiness } from '../integrations/ra-mcp/capability-query.mjs';
import { publicErrorCode } from '../integrations/ra-mcp/errors.mjs';
import { settingFailureDetails } from '../agent/setting-feedback.mjs';
import crypto from 'node:crypto';
import { computerId } from '../../lib/auth.mjs';
import { terminalService } from '../terminal-service.mjs';
import { workspaceAllowsSession } from '../integrations/ra-mcp/workspace.mjs';
import { acceptsClientRequestId, actionPolicy, checkArgs, definitionForAction, eventActions, mcpOperationUuid, phoneNames, usesSessionAddress } from '../integrations/ra-mcp/schemas.mjs';
import { getHostResources, nativeModelCatalog } from '../integrations/ra-mcp/host-resources.mjs';
import { exactSessionArgs, listClusterOverview, listSessions, readSession, readSessionSummary } from './mcp-session-reads.mjs';
import { phoneCapabilities } from '../phone/control.mjs';
import { phoneBlockReasons } from '../phone/safety.mjs';
import { controlLogEntry, controlLogOutcome, confirmMcpControl } from '../control-log.mjs';
import { checkLateReceipt } from './late-receipts.mjs';
import { operationLocks as locks, readHostOperationStatus, reconcileLateSend, reconcileSendReceipt } from './host-operation-status.mjs';
import { listDispatchCapacity } from './dispatch-capacity.mjs';
import { diagnosticEvent, readTaskDiagnostics, withTaskDiagnostic } from '../agent/task-diagnostics.mjs';
import { checkNativeTaskSettings, discoverNativeApps, sendNativeMessage, controlNativeSession } from './native-apps.mjs';

import { getValidDevice, operationFence, operationMatches, operationReceipt, readOwnedOperation, readCurrentOperation as record,
  writeCurrentOperation as persist, persistOperationOutcome } from './operation-receipt.mjs';
import { executeHostTool, hostActions, terminalDirectory } from './host-tools.mjs';

export { checkArgs, definitions } from '../integrations/ra-mcp/schemas.mjs';
const sha=v=>crypto.createHash('sha256').update(v).digest('hex');
const safeErr = publicErrorCode;
const sessionMutations = new Set(['manage_session', 'set_session_setting', 'queue_action']);
const terminalOwner=new Map();
async function mutating(device,name,args,action,semantics,options) {
  const { controllerClient: client, source = 'mcp', operationOwner } = options || {};
  if(!mcpOperationUuid.test(args.operation_id||''))throw Error('invalid_operation_id');
  getValidDevice(device.id);
  const id=args.operation_id,input=[device.id,name,options?.operationInput ?? args,...(semantics ? [semantics] : [])];
  const legacyKey=sha(JSON.stringify(input));
  // Desktop and phone steps contain nested JSON objects. Member order does not change their meaning.
  const key=(name === 'computer_act' || phoneNames.has(name)) ? sha(JSON.stringify(input, (_key, value) =>
    value && typeof value==='object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(field=>[field,value[field]])) : value)) : legacyKey;
  const previous=await record(id);
  if(previous){
    if (!operationMatches(previous, device, options, [key, legacyKey]))
      throw Error('operation_id_conflict');
    if (name === 'feedback' && options?.publicCall)
      return readHostOperationStatus(device, 'ra:read', id, { ...options, receiptAction: name });
    if (name === 'send_message' && (previous.result?.native_append || previous.late_send)) {
      return options?.publicCall ? readHostOperationStatus(device, 'ra:read', id, { ...options, receiptAction: name })
        : reconcileSendReceipt(device, id, operationOwner, client);
    }
    return operationReceipt(previous);
  }
  if(locks.has(id))throw Error('operation_in_progress');
  locks.add(id);
  const row = operationFence(device, name, args, options, key, {
    ...(options?.transferIntent && { transfer_intent: options.transferIntent }),
  });
  try {
    await persist(id,row,true);
    const audit = controlLogEntry({ source, client, device: device.id, id, action: name, at: row.at, phoneId: args.phone_id });
    const trace = name === 'send_message' || sessionMutations.has(name)
      ? { source, device: device.id, operationId: id, app: args.app, windowId: args.window_id, threadId: args.thread_id } : undefined;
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
      return persist(id, { ...row, result: nativeSend });
    } : undefined;
    try {
      const invoke = () => action({ beforeDirectSend,
        onUnconfirmedSend: receipt => { lateSend = receipt; } });
      if (options?.authorized?.() === false) throw Error('device_pairing_revoked');
      const value = await (trace ? withTaskDiagnostic(trace, invoke) : invoke());
      const state = value?.state || 'SUCCEEDED';
      done={...row,state,result:value,completedAt:Date.now()};
    }catch(e){
      const error = safeErr(e);
      const rpcCode = e?.rpcCode ?? e?.acpDiagnostic?.rpc_code ?? e?.cause?.rpcCode;
      done={...row,state:e?.outcomeUnknown?'UNKNOWN':phoneBlockReasons.has(error)?'BLOCKED':'FAILED',error,completedAt:Date.now(),
        ...(error === 'native_setting_not_available' && (e.setting_feedback || name === 'set_session_setting')
          && { setting_feedback: e.setting_feedback || settingFailureDetails(args.kind) }),
        ...(sessionMutations.has(name) && Number.isSafeInteger(rpcCode) && Math.abs(rpcCode) <= 0x7fffffff && { rpc_code: rpcCode }),
        ...(name === 'computer_act' && e.computer && { result:e.computer }),
        ...(e?.outcomeUnknown && nativeSend ? { result: nativeSend } : {}),
        ...(['fusion_submit', 'fusion_update'].includes(name) && e?.fusionReceipt && { result: e.fusionReceipt }),
        ...(e?.code==='ambiguous_reusable_session' ? { candidates:e.candidates } : {}),
        ...(error==='phone_busy_by_other_controller' && e.controller ? { controller:e.controller } : {})};
    }
    const late = lateSend && done.state === 'UNKNOWN' && done.result?.request_id === id
      ? { projectPath: lateSend.binding.projectPath, proof: lateSend.lateSend } : null;
    if (late && lateSend.durableLateSend) done.late_send = late;
    done = await persistOperationOutcome(row, done);
    const result = done.result;
    if (trace && ['FAILED', 'UNKNOWN', 'BLOCKED'].includes(done.state)) {
      diagnosticEvent('dispatch', { action: name, to: done.state,
        reason: done.error || result?.error || result?.reason || result?.note || 'readback_unconfirmed' }, {
        ...trace, app: result?.app || trace.app, windowId: result?.window_id, threadId: result?.thread_id,
      });
    }
    controlLogOutcome(audit, name, done.state, done.error || result?.reason || result?.error);
    if (late)
      checkLateReceipt(async () => {
        const current = await record(id);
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

import { handleFeedbackBatch, submitFeedback } from './self-adaptation.mjs';

const eventOperationOwner = client => client && 'event-client:' + client;

async function exec(device,name,args,options) {
  const mutate = (action, semantics) => mutating(device,name,args,action,semantics,options);
  if (name === 'computer_observe') return computerUse(device,args,options);
  if (name === 'computer_act') return mutate(() => computerUse(device,args,options));
  if (name === 'feedback') return mutate(() => submitFeedback(device, args, options));
  if (name === 'get_feedback_batch') {
    const op = args.op ?? 'status';
    if (op !== 'status' && op !== 'history') throw Error('invalid_args');
    return handleFeedbackBatch({ ...args, op }, options);
  }
  if (name === 'feedback_batch') return mutate(() => handleFeedbackBatch(args, options));
  if (eventActions.has(name)) {
    if (!options?.eventCall) throw Error('unknown_action');
    if (name !== 'update_event_subscription') return options.eventCall(name, args);
    const { operation_id, ...params } = args;
    return mutating(device, name, args, () => options.eventCall(name, params), undefined,
      { ...options, operationOwner: eventOperationOwner(options.controllerClient) });
  }
  if (phoneNames.has(name)) {
    const call=()=>phoneCapabilities.call(device,name,args,options?.signal,options?.authorized);
    const write = acceptsClientRequestId(definitionForAction(name));
    return write?mutate(call):call();
  }
  if (['fusion_status', 'fusion_submit', 'fusion_update'].includes(name)) {
    const { readFusion, submitFusion, updateFusion } = await import('../fusion/mcp-host.mjs');
    if (name === 'fusion_status') return readFusion(device, args, options?.signal,
      options?.pairedAuthority ? options.controllerClient : undefined, options?.dispatchSlots);
    return mutate(() => (name === 'fusion_submit' ? submitFusion : updateFusion)(device, args, options));
  }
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
  if (name === 'get_host_resources') return getHostResources(device, args, options);
  if (name === 'list_cluster_overview') return listClusterOverview(device, { ...options, detail: args.detail });
  if (name === 'read_task_diagnostics') {
    try { return readTaskDiagnostics(device.id, args); }
    catch { throw Error('task_diagnostics_unavailable'); }
  }
  if (name === 'operation_status') return readHostOperationStatus(device, 'ra:read', args.operation_id, options);
  if (name === 'reconcile_operation') {
    const original = await readOwnedOperation(device, args.target_operation_id, options?.operationOwner,
      options?.controllerClient);
    if (original.name !== 'send_message') throw Error('operation_reconciliation_not_applicable');
    return mutate(async () => {
      const current = await reconcileSendReceipt(device, original.id, options?.operationOwner, options?.controllerClient, options?.authorized);
      return { target_operation_id: original.id, operation_state: current.state === 'STARTED' ? 'UNKNOWN' : current.state,
        receipt_updated: current.state !== original.state || current.reconciledAt !== original.reconciledAt };
    });
  }
  if (name === 'list_app_capabilities') {
    const { detail, app, include_sessions = false, include_models = false, settings_check } = args;
    if (include_models && !app) throw Error('invalid_args');
    const catalog = await discoverNativeApps(device.id, workspaceAllowsSession, undefined, app ? [app] : undefined,
      { view: detail ? 'detail' : 'summary', includeSessions: include_sessions, signal: options?.signal });
    const capacity = options?.dispatchSlots ? await options.dispatchSlots(app)
      : listDispatchCapacity(device, app, { summary: true }).capacity;
    for (const slots of capacity) {
      const entry = catalog.apps[slots.app];
      if (!entry) continue;
      const { app: _app, recent_inference = [], ...counts } = slots;
      entry.dispatch = { ...counts, dispatchable: dispatchAvailability(agentReadiness(entry), counts) };
      if (app || detail || recent_inference.length) entry.inference = recent_inference[0] ?? {state:'unobserved'};
    }
    const models = include_models ? modelAvailability(await nativeModelCatalog(app),
      capacity.find(row => row.app === app)?.recent_inference) : undefined;
    const settings = settings_check && await checkNativeTaskSettings({
      ...settings_check, app, project: options?.selectedProject?.root,
    });
    return { ...catalog, ...(args.project_path !== undefined && options?.selectedProject && { workspace: options.selectedProject }),
      ...(models && { models }), ...(settings && { settings_check: { app, ...settings } }) };
  }
  const controlAuth={scope:'ra:control',allowSession:workspaceAllowsSession,clientRequestId:options?.clientRequestId,
    assertDevice:()=>getValidDevice(device.id)};
  if(name==='read_session_setting')return controlNativeSession(device,{...args,action:'read_setting'}, {scope:'ra:read',allowSession:workspaceAllowsSession});
  if(name==='set_session_setting')return mutate(()=>controlNativeSession(device,{...args,action:'set_setting'},controlAuth));
  if(name==='read_session_queue')return controlNativeSession(device,{...args,action:'read_queue'}, {scope:'ra:read',allowSession:workspaceAllowsSession});
  if(name==='queue_action')return mutate(()=>controlNativeSession(device,{...args,action:'queue',queue_action:args.action},controlAuth));
  if(name==='list_session_actions')return controlNativeSession(device,{...args,action:'session_actions'}, {scope:'ra:read',allowSession:workspaceAllowsSession});
  if(name==='manage_session')return mutate(()=>controlNativeSession(device,{...args,action:'manage_session',session_action:args.action},controlAuth));
  if (name === 'list_dispatch_capacity') return listDispatchCapacity(device, args.app, { summary: !args.detail });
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
    const terminal = await terminalService.create({ cwd });
    terminalOwner.set(terminal.id, device.id);
    return { terminal_id: terminal.id, terminal };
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
export async function runTool(device, scope, name, args, options) {
  const definition = definitionForAction(name), { observe } = actionPolicy(name);
  if (!definition) throw Error('tool_not_found');
  checkArgs(definition, args);
  const scopes = String(scope || '').split(/\s+/);
  if (!scopes.includes('ra:control') && (!definition.annotations.readOnlyHint || (name === 'computer_observe' && args.view !== 'status'))) throw Error('write_scope_required');
  if ((observe || eventActions.has(name) || name === 'read_task_diagnostics' || phoneNames.has(name))
      && !scopes.includes('ra:read') && !scopes.includes('ra:control')) throw Error('scope_required');
  getValidDevice(device.id);
  if (usesSessionAddress(name)) {
    options = { ...options, operationInput: args };
    args = exactSessionArgs(args);
  }
  if (hostActions.has(name)) return executeHostTool(device, name, args, options, value => terminalService.runCommand(value));
  if (name === 'computer_observe' && args.view === 'status')
    options = { ...options, localDesktop:scopes.includes('ra:control') };
  let result = await exec(device, name, args, options);
  if (observe) {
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
  return name === 'list_app_capabilities' || name === 'list_dispatch_capacity' || !definition.annotations.readOnlyHint
    ? { ...result, computer_id: computerId(), device_id: device.id } : result;
}
