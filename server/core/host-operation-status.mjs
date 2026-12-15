import { readFeedbackProgress } from './self-adaptation.mjs';
import { computerId } from '../../lib/auth.mjs';
import { taskAddressCapability, hasTaskAddress } from '../agents/definitions.mjs';
import { awaitScopedRead } from '../read-scope.mjs';
import { confirmMcpControl } from '../control-log.mjs';
import { workspaceAllowsSession } from '../integrations/ra-mcp/workspace.mjs';
import { transferOperationSnapshot } from './host-tools.mjs';
import { nativeTaskLedger, readNativeSendAcknowledgement } from './native-apps.mjs';
import { getValidDevice, readOwnedOperation, operationReceipt,
  readCurrentOperation as record, writeCurrentOperation as persist } from './operation-receipt.mjs';

export const operationLocks = new Set();

async function persistSendObservation(row, reconciled) {
  const previous = row.observed_receipt;
  if (previous?.state === reconciled.state && JSON.stringify(previous.result) === JSON.stringify(reconciled.result)) return row;
  const next = { ...row, observed_receipt: { state: reconciled.state, result: reconciled.result,
    observed_at: reconciled.reconciledAt, state_source: 'native_observation' } };
  await persist(row.id, next);
  confirmMcpControl(row.id, row.at, row.source);
  return next;
}

export async function reconcileLateSend(device, row, late = row.late_send, message, preserveReceipt, authorized, archiveReceipt) {
  const { id, result: sent } = row;
  if (!late || row.device !== device.id || sent?.request_id !== id || operationLocks.has(id)) return row;
  operationLocks.add(id);
  try {
    const proof = await awaitScopedRead(readNativeSendAcknowledgement(device, {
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
    if (preserveReceipt) return await persistSendObservation(row, reconciled);
    await persist(id, reconciled);
    archiveReceipt?.(reconciled);
    confirmMcpControl(id, row.at, row.source);
    return reconciled;
  } catch { return row; } finally { operationLocks.delete(id); }
}

export async function reconcileSendReceipt(device, id, operationOwner, client, authorized, preserveReceipt = false, archiveReceipt) {
  const row = await readOwnedOperation(device, id, operationOwner, client);
  if (authorized && !authorized()) throw Error('device_pairing_revoked');
  if (row.late_send) return reconcileLateSend(device, row, row.late_send, undefined, preserveReceipt, authorized, archiveReceipt);
  const receipt = operationReceipt(row);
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
      ||operationLocks.has(id))return receipt;
  operationLocks.add(id);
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
    const current=await record(id);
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
      if (preserveReceipt) return await persistSendObservation(current, reconciled);
      await persist(id,reconciled);
    } catch { return receipt; }
    confirmMcpControl(id, current.at, current.source);
    return reconciled;
  }finally{operationLocks.delete(id);}
}

export async function readHostOperationStatus(device, scope, id, { operationOwner, controllerClient, receiptAction, publicCall, authorized } = {}) {
  if (!String(scope || '').split(/\s+/).some(value => value === 'ra:read' || value === 'ra:control'))
    throw Error('scope_required');
  getValidDevice(device.id);
  let row = await readOwnedOperation(device, id, operationOwner, controllerClient, receiptAction);
  if (row.name === 'transfer_file' && row.transfer_intent) row = await transferOperationSnapshot(device, row);
  else if (publicCall && row.name === 'send_message' && (row.late_send || ['STARTED', 'UNKNOWN'].includes(row.state)))
    row = await reconcileSendReceipt(device, id, operationOwner, controllerClient, authorized, true);
  if (row.name === 'feedback' && row.result?.feedback_id === id) {
    const progress = await readFeedbackProgress(id);
    if (progress) {
      const { batch: previousBatch, result_event, ...result } = row.result;
      const configured = progress.processing_state === 'accepted'
        ? result.maintainer_configured : progress.processing_state !== 'maintainer_unconfigured';
      row = { ...row, result: { ...result, ...progress, maintainer_configured: configured,
        ...(configured && progress.processing_state !== 'resolved' && { result_event: 'feedback.resolved' }) } };
    }
  }
  getValidDevice(device.id);
  if (authorized && !authorized()) throw Error('device_pairing_revoked');
  const { late_send, operation_owner, controller_client, transfer_intent, ...receipt } = row;
  return { ...receipt, computer_id: computerId(), device_id: device.id };
}
