import { setTimeout as delay } from 'node:timers/promises';
import { listDevices } from '../../lib/auth.mjs';
import { toolPayload, workerReportView } from '../../lib/mcp-tool-result.mjs';
import { hubLocalActor, validComputerId, validOperationId } from '../hub/protocol.mjs';
import { timing } from '../task-timing.mjs';
import { fusionProject } from './state.mjs';
import { FusionControlError } from './contract.mjs';

export function hubWorkerTarget(project) {
  return /^ra-hub:([a-f0-9]{16})$/.exec(project?.host ?? '')?.[1];
}

export function verifyHubWorkerProject(project) {
  const target = hubWorkerTarget(project);
  if (!target || !fusionProject(project.root, project.host, project.platform)) throw Error('fusion_hub_worker_target_required');
  return target;
}

const readActions = new Set(['list_nodes','list_app_capabilities','get_task','read_task_output','operation_status']);
const writeActions = new Set(['submit_task','approve_task','cancel_task']);
const scope = 'ra:read ra:control';
export function hubWorkerCommands(run, transport, authorize) {
  const authority = run.externalAuthority;
  const actor = authority && { local_actor: hubLocalActor(run.deviceId, authority.principal_id) };
  return async (target, action, params, signal) => {
    const device = listDevices().find(row => row.id === run.deviceId);
    if (!device || !transport || !authority || await authorize?.(authority, 'fusion_submit', true) !== true)
      throw new FusionControlError('fusion_peer_not_authorized', 'target', {
        cause: !device || !transport || !authority ? 'source_or_pairing_unavailable' : 'source_authorization_unconfirmed',
        ...(target && { computer_id: target }),
      });
    signal?.throwIfAborted();
    if (!(action === 'list_nodes' && target === undefined || validComputerId(target))
        || !(readActions.has(action) || writeActions.has(action)))
      throw Error('fusion_hub_worker_target_required');
    const tool = readActions.has(action) ? 'ra_read' : 'ra_control';
    const result = await transport.invokePeer(device, { ...(target && { computer_id: target }), tool, action, params,
      ...(authority.hub_grant ? { delegation: authority.hub_grant } : actor), task_scope: scope }, { scope, signal });
    return toolPayload(result) ?? { error: 'hub_dispatch_unavailable' };
  };
}

export async function resolveHubWorkerTarget(value, call, signal, mode = 'scoped', grants) {
  if (typeof value?.target !== 'string' || !value.target || value.target.length > 80
      || typeof value.workspace !== 'string' || typeof value.app !== 'string'
      || Object.keys(value).some(key => !['target','workspace','app','model','effort','mode'].includes(key))
      || value.mode !== undefined && value.mode !== mode)
    throw Error('fusion_hub_worker_target_required');
  const listing = await call(undefined, 'list_nodes', { targets: [value.target], online: true, effective_access: 'control' }, signal);
  const node = listing.nodes?.find(row => row.effective_access === 'control');
  if (!node || grants && !grants.some(row => row.computer_id === node.computer_id && row.access === 'write'))
    throw new FusionControlError(listing.error || 'fusion_peer_not_authorized', 'target', {
      cause: listing.error ? 'peer_discovery_failed' : !node ? 'target_not_online_with_control' : 'work_target_not_granted',
      requested: value.target,
      ...(grants && { allowed: grants.map(({ computer_id, access }) => ({ computer_id, access })) }),
    });
  const { apps, workspace, error } = await call(node.computer_id, 'list_app_capabilities',
    { app: value.app, project_path: value.workspace, detail: true }, signal);
  if (error) throw Error(error);
  const project = fusionProject(workspace?.root, 'ra-hub:' + node.computer_id, workspace?.platform);
  verifyHubWorkerProject(project);
  const app = apps?.[value.app];
  if (mode === 'scoped' && app?.scoped_execution !== true) throw Error('native_task_scope_unsupported');
  if (app?.service_available === false || app?.can_create_task === false || !app)
    throw Error('native_task_unavailable');
  return { project, app: value.app, model: value.model ?? '', effort: value.effort ?? '', mode,
    worker_collaboration: 'next_turn_inbox' };
}

export async function resolveHubWorkerTargets(requested, call, signal) {
  if (!requested || typeof requested !== 'object' || Array.isArray(requested)) throw Error('fusion_invalid_update');
  const entries = Object.entries(requested);
  if (entries.length > 8) throw Error('fusion_invalid_update');
  return Object.fromEntries(await Promise.all(entries.map(async ([name, value]) => {
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name) || ['__proto__','constructor','prototype'].includes(name))
      throw Error('fusion_hub_worker_target_required');
    const mode = value?.mode === 'core' ? 'core' : 'scoped';
    return [name, await resolveHubWorkerTarget(value, call, signal, mode)];
  })));
}

export const hubWorkerRequest = attempt => 'fusion-worker:' + attempt;

const terminalStates = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const failureStates = new Set(['FAILED', 'REJECTED', 'NOT_APPLIED', 'CANCELLED']);

function operationEvidence(row, action) {
  if (row?.operation !== action || !validOperationId(row.operation_id)) return;
  const { operation, operation_id, state, error, next_action } = row;
  return { operation, operation_id, state, ...(error && { error }), ...(next_action && { next_action }) };
}

async function targetRequest(call, target, action, params, signal) {
  try { return await call(target, action, params, signal) ?? {}; }
  catch (error) {
    signal?.throwIfAborted();
    return { error: error.message || 'hub_dispatch_unavailable' };
  }
}

export async function hubWorkerEffect(call, target, action, params, recovery) {
  const status = () => targetRequest(call, target, 'operation_status', { action, client_request_id: params.client_request_id, detail: true });
  let row = recovery ? await status() : await targetRequest(call, target, action, params);
  let receipt = operationEvidence(row, action);
  if (!recovery && (row.state === 'UNKNOWN' || !receipt && !row.preflight_rejected)) {
    row = await status();
    receipt = operationEvidence(row, action);
  }
  if (row.preflight_rejected === true || receipt && failureStates.has(receipt.state) && !(action === 'cancel_task' && receipt.state === 'CANCELLED'))
    throw Object.assign(Error(row.error || 'native_operation_failed'), { nativeRejected: true, receipt });
  if (!receipt || !['SUCCEEDED', 'ACKNOWLEDGED', 'CONFIRMED', 'CANCELLED', 'COMPLETED'].includes(receipt.state))
    throw Object.assign(Error(row.error || 'operation_receipt_unconfirmed'), { receipt });
  return receipt;
}

function failedSubmission(row, evidence) {
  return { completed: false, stopped: row.state === 'CANCELLED', text: '', endedAt: Date.now(),
    error: row.error || 'native_task_submission_failed', ...(evidence && { operationReceipt: evidence }) };
}

export function verifiedHubTask(row, project, app, taskId, isolation, target = verifyHubWorkerProject(project)) {
  if (row?.error && !row.task_id) throw Error(row.error);
  const checkout = row?.isolated_workspace;
  if (isolation && isolation !== 'current' && (checkout?.mode !== isolation || checkout?.path !== row.project))
    throw Error('native_observation_identity_mismatch');
  const observed = fusionProject(checkout?.source ?? row?.project ?? row?.project_path, project.host, project.platform);
  if (row?.task_id !== taskId || row.app !== app || observed?.id !== project.id
      || row.native_ref?.computer_id && row.native_ref.computer_id !== target)
    throw Error('native_observation_identity_mismatch');
  return row;
}

export async function executeHubWorker({ call, project, app, model, effort, attemptId, prompt, access, paths,
  taskId, previousTaskId, expectedThreadId, expectedNative, recovering, signal, onSubmitting, onTaskId, onSubmitted, onWaiting,
  onObservation = () => {}, onReceipt = () => {}, onActive = () => {}, mode = 'scoped', isolation = 'current', base, targetBranch,
  target = verifyHubWorkerProject(project) }) {
  const isolated = isolation !== 'current';
  if (isolated) {
    previousTaskId = undefined;
    expectedThreadId = undefined;
  }
  const client_request_id = hubWorkerRequest(attemptId);
  const observe = (action, params) => targetRequest(call, target, action, params, signal);
  const readReceipt = () => observe('operation_status', { action: 'submit_task', client_request_id, detail: true });
  let submissionReceipt;
  if (!taskId) {
    let receipt;
    if (!recovering) {
      await onSubmitting();
      receipt = await observe('submit_task', { app, project_path: project.root,
        prompt, client_request_id, exact_project: true, ...(mode === 'scoped' && { native_scope: { access, paths } }),
        ...(isolated && {isolation, ...(base && {base}), ...(targetBranch && {target_branch:targetBranch})}),
        ...(model && { model }), ...(effort && { effort }),
        ...(previousTaskId ? { continue_task_id: previousTaskId } : { session_policy: 'new' }) });
      submissionReceipt = operationEvidence(receipt, 'submit_task');
      if (submissionReceipt) await onReceipt(submissionReceipt);
      if (failureStates.has(receipt.state) && submissionReceipt && !receipt.task_id && !receipt.result?.task_id)
        return failedSubmission(receipt, submissionReceipt);
      if (receipt.preflight_rejected === true)
        return failedSubmission(receipt);
    }
    taskId = receipt?.task_id ?? receipt?.result?.task_id;
    if (!taskId) {
      const original = await readReceipt();
      taskId = original.current_task?.task_id ?? original.result?.task_id;
      const originalReceipt = operationEvidence(original, 'submit_task');
      if (originalReceipt && (originalReceipt.operation_id !== submissionReceipt?.operation_id ||
          originalReceipt.state !== submissionReceipt.state)) await onReceipt(originalReceipt);
      submissionReceipt = originalReceipt ?? submissionReceipt;
      taskId ??= original.task_id;
      if (!taskId && failureStates.has(original.state) && (submissionReceipt || original.preflight_rejected === true))
        return failedSubmission(original, submissionReceipt);
    }
    if (!taskId) throw Error('operation_receipt_unconfirmed');
    await onTaskId(taskId);
  }
  let acknowledged = false;
  let lastState, integrationState, pendingId, knownTerminal, nativeThread, version, versionDetail, unavailable = false, retries = 0;
  // Recovering output must not discard the target Core's confirmed dispatch outcome.
  const workerEvidence = row => ({
    ...(row?.worker_result && { worker_result: row.worker_result }),
    ...(row?.worker_native_state && { native_state: row.worker_native_state }),
    ...(row?.isolated_workspace && { isolated_workspace: row.isolated_workspace }),
    ...(row?.integration && { integration: row.integration }),
  });
  const reconcileObservation = async error => {
    if (!unavailable) {
      await onObservation({ state: lastState, available: false, error, ...(knownTerminal && { terminal: true, ...workerEvidence(knownTerminal) }) });
      unavailable = true;
    }
    version = undefined;
    onWaiting(null, false);
    const retry = timing('fusion_peer_observation_retry');
    await delay(retry * 2 ** Math.min(retries++, 3), undefined, { signal });
  };
  while (true) {
    signal?.throwIfAborted();
    let row = knownTerminal;
    if (!row) {
      const detail = !acknowledged;
      const result = await observe('get_task', { task_id: taskId, ...(detail && { detail }),
        ...(version && versionDetail === detail && { if_version: version, wait_ms: timing('fusion_peer_wait') }) });
      if (!result.task_id) {
        await reconcileObservation(result.error || 'hub_dispatch_unavailable');
        continue;
      }
      if (result.unchanged === true && result.task_id === taskId && result.version === version) continue;
      version = result.version;
      versionDetail = detail;
      if (result.state === 'WAITING' && result.pending?.id && !result.pending.native) {
        const detail = await observe('get_task', { task_id: taskId, detail: true });
        if (!detail.task_id) {
          await reconcileObservation(detail.error || 'hub_dispatch_unavailable');
          continue;
        }
        row = detail;
      } else row = result;
      row = verifiedHubTask(row, project, app, taskId, isolation, target);
    }
    const threadId = row.native_ref?.thread_id ?? row.thread_id;
    const messageId = row.native_ref?.native_message_id ?? row.native_message_id;
    const turnId = row.native_ref?.native_turn_id ?? row.native_turn_id ?? messageId;
    if (threadId && (expectedThreadId || nativeThread) && threadId !== (expectedThreadId || nativeThread))
      throw Error('native_observation_identity_mismatch');
    if (expectedNative && (threadId && threadId !== expectedNative.threadId
        || messageId && messageId !== expectedNative.messageId
        || turnId && turnId !== messageId && expectedNative.turnId !== expectedNative.messageId && turnId !== expectedNative.turnId))
      throw Error('native_observation_identity_mismatch');
    if (!acknowledged && threadId && messageId) {
      await onSubmitted(threadId, messageId, turnId);
      nativeThread = threadId;
      acknowledged = true;
    }
    if (row.worker_result && !isolated && !row.isolated_workspace)
      row = { ...row, worker_result: workerReportView(row.worker_result, row.worker_native_state === 'COMPLETED') };
    const waiting = row.state === 'WAITING' && row.pending?.native ? row.pending : null;
    if (waiting) onWaiting(waiting);
    else onWaiting(null);
    if (!knownTerminal && (unavailable || row.state !== lastState || row.integration?.state !== integrationState || waiting?.id !== pendingId)) {
      await onObservation({ state: row.state, available: true, ...(terminalStates.has(row.state) && { terminal: true }),
        ...(row.waiting_reason && { reason: row.waiting_reason }), ...(row.error && { error: row.error }),
        ...workerEvidence(row) });
      unavailable = false;
      retries = 0;
      lastState = row.state;
      integrationState = row.integration?.state;
      pendingId = waiting?.id;
    }
    if (terminalStates.has(row.state)) {
      if (isolated && row.state === 'COMPLETED') {
        if (row.integration?.state === 'FAILED') return { ...failedSubmission({error:'isolation_merge_failed'}, submissionReceipt),
          text: row.integration.result?.output ?? '', integrationFailed: true, remote: {target, taskId, threadId} };
        if (row.integration?.state !== 'COMPLETED') {
          if (!row.integration || row.integration.state === 'UNKNOWN') throw Error('operation_receipt_unconfirmed');
          await delay(timing('fusion_peer_observation_retry'), undefined, {signal});
          continue;
        }
      }
      knownTerminal = row;
      const completed = row.state === 'COMPLETED' || !isolated && row.worker_native_state === 'COMPLETED'
        && row.worker_result?.source === 'fallback';
      const output = await observe('read_task_output', { task_id: taskId });
      const validOutput = output.task_id === taskId && (!output.state || output.state === row.state)
        && typeof (output.output ?? output.text) === 'string';
      if (!validOutput && completed) {
        await reconcileObservation(output.error || 'native_observation_identity_mismatch');
        continue;
      }
      if (unavailable) await onObservation({ state: row.state, available: true, terminal: true, ...workerEvidence(row),
        ...(row.error && { error: row.error }) });
      return { completed, stopped: row.state === 'CANCELLED' || row.worker_native_state === 'CANCELLED',
        text: validOutput ? output.output ?? output.text : '',
        ...(row.worker_result && { workerReport: row.worker_result }),
        ...(!completed && row.state === 'FAILED' && { error: row.error || 'native_task_failed' }), endedAt: Date.now(),
        usage: { actualCost: 'unknown', basis: 'Core 未提供原生计费' }, remote: { target, taskId, threadId: threadId ?? nativeThread },
        ...(submissionReceipt && { operationReceipt: submissionReceipt }) };
    }
    await onActive(taskId);
    if (row.state === 'UNKNOWN') throw Error(row.error || 'operation_receipt_unconfirmed');
    if (!version)
      await delay(timing('fusion_peer_observation_retry'), undefined, { signal });
  }
}
