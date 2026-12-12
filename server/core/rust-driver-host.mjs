import net from 'node:net';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { agentDefinitions, hasTaskAddress, taskTransport, waitsForIdleQueue } from '../agents/definitions.mjs';
import { getValidDevice } from './operation-receipt.mjs';
import { configuredWorkspace, workspaceAllowsSession } from '../integrations/ra-mcp/workspace.mjs';
import { insidePath, localFilePath, samePath } from '../../lib/platform.mjs';
import { connectRustCore } from './rust-client.mjs';
import { withSessionMutation } from './session-mutation.mjs';
import { fusionProject } from '../fusion/state.mjs';
import { publicErrorCode } from '../agent/operation-errors.mjs';

const frameLimit = 256 * 1024;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function runNativeControl(adapter, device, task, params, auth, checkpoint) {
  const { action, arguments: input } = params;
  if (!hasTaskAddress(task.app, task.window_id, task.thread_id) || !task.native_message_id)
    throw Error('native_receipt_missing');
  return withSessionMutation(task, 'mcp', async () => {
    auth.assertDevice();
    if (action === 'approve_task') {
      const prepared = await adapter.prepareNativeTaskApproval(device, task, input, auth);
      try {
        if (prepared.nativeMessageId && prepared.nativeMessageId !== task.native_message_id)
          throw Error('native_observation_identity_mismatch');
        const command = prepared.approvalPlan?.deferred && prepared.approvalPlan.command;
        if (command) {
          const { operation_id, attempt_id, task_id, authority } = params;
          const saved = await checkpoint('driver_checkpoint', {
            operation_id, attempt_id, task_id, authority: { ...authority, action: 'driver_checkpoint' },
            approval: { request_id: input.request_id, decision: input.decision, command },
          });
          if (saved.recorded !== true) throw Error('native_checkpoint_rejected');
        }
        auth.assertDevice();
        const confirmed = await prepared.submit();
        return { acknowledged: confirmed === true, request_id: input.request_id,
          ...(confirmed === true && { evidence: prepared.receipt?.() ?? prepared.approvalPlan?.receipt }) };
      } finally { prepared.release?.(); }
    }
    const preflight = await adapter.cancelNativeTask(device, task, { auth, checkOnly: true });
    const binding = preflight.binding;
    if (!preflight.supported || !binding || task.native_turn_id == null || binding.turnId == null ||
        String(task.native_turn_id) !== String(binding.turnId) ||
        task.native_generation_id && task.native_generation_id !== binding.generationId ||
        binding.nativeMessageId && task.native_message_id !== binding.nativeMessageId)
      throw Error('native_cancel_binding_missing');
    try { auth.assertDevice(); }
    catch (error) {
      if (error.message === 'device_pairing_revoked' || error.message === 'durable_dispatch_not_authorized')
        return { rejected_before_interrupt: error.message };
      throw error;
    }
    const reply = await adapter.cancelNativeTask(device, task, { auth, binding });
    return { acknowledged: reply.supported === true && reply.state === 'ACKNOWLEDGED' };
  });
}

async function rustDriverAction(method, params, checkpoint, authorizeDispatch) {
  const { authority, task, operation_id: operationId, attempt_id: attemptId, task_id: taskId } = params;
  if (method === 'driver_report') return { received: true };
  if (!authority?.device_id || !uuid.test(operationId || '') || !uuid.test(attemptId || '') ||
      !uuid.test(taskId || '') || task?.task_id !== taskId || task.device !== authority.device_id)
    throw Error('native_observation_identity_mismatch');
  const identity = { operation_id: operationId, attempt_id: attemptId, task_id: taskId };
  const adapter = await import('./native-apps.mjs');
  const occupancyCheck = method === 'driver_observe' && params.occupancy_check === true;
  let device;
  try { device = getValidDevice(authority.device_id); }
  catch (error) {
    if (!occupancyCheck || error.message !== 'device_pairing_revoked') throw error;
    // This is the original driver's binding key. It carries no routing or write authority.
    device = { id: authority.device_id, offline: true };
  }
  const assertDevice = () => getValidDevice(device.id);
  const queried = { ...identity, thread_id: task.thread_id, native_request_id: task.native_request_id };
  if (occupancyCheck && !task.native_message_id && task.native_queued) {
    const cancelled = await adapter.readQueueCancellation(device, task);
    return { ...queried, ...cancelled };
  }
  if (occupancyCheck) {
    const archived = await adapter.readArchivedTaskOccupancy(device, task);
    if (archived) return { ...queried, ...archived };
  }
  const workspace = await fs.realpath(localFilePath(task.project));
  if (!samePath(workspace, task.project) || !workspaceAllowsSession({ workspace })) throw Error('task_project_outside_paired_root');
  if (task.native_scope && (!insidePath(configuredWorkspace(), workspace) || method !== 'driver_observe' && !authority.hub_grant))
    throw Error('task_project_outside_paired_root');
  if (authority.workspace_scope && samePath(workspace, authority.workspace_scope) === false) {
    const relative = path.relative(authority.workspace_scope, workspace);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('task_project_outside_paired_root');
  }
  if (method === 'driver_observe') {
    if (!hasTaskAddress(task.app, task.window_id, task.thread_id)) throw Error('native_receipt_missing');
    if (!task.native_message_id) {
      const receipt = await adapter.readNativeSendAcknowledgement(device, {
        app: task.app, project_path: workspace, window_id: task.window_id, thread_id: task.thread_id,
        operation_id: task.native_request_id, nativeQueueId: task.native_queue_id,
      }, { scope: 'ra:read', allowSession: workspaceAllowsSession, assertDevice });
      const exact = receipt?.request_id === task.native_request_id && receipt.app === task.app &&
        receipt.thread_id === task.thread_id && receipt.window_id === task.window_id &&
        !!receipt.native_message_id;
      return { ...identity, exact, thread_id: task.thread_id, native_request_id: task.native_request_id,
        ...(exact && { state: 'ACKNOWLEDGED', native_message_id: receipt.native_message_id, native_turn_id: receipt.native_turn_id }) };
    }
    if (params.approval) {
      const approval = params.approval;
      const progress = await adapter.readTaskNativeProgress(device, {
        ...task, approval_native_command: approval.command,
        approval_response: { request_id: approval.request_id, decision: approval.decision, state: 'UNCONFIRMED' },
      }, { terminalOnly: false });
      return { ...identity, thread_id: task.thread_id, native_message_id: progress.lastUserMessageId,
        native_turn_id: progress.nativeTurnId, command_approval: progress.commandApproval };
    }
    const progress = await adapter.readTaskNativeProgress(device, task, {
      terminalOnly: false, occupancy: occupancyCheck || task.rust_recovery_pending === true,
      ...(occupancyCheck && { recoverWriter: params.automatic === true && !device.offline && task.rust_recovery_pending !== true }),
    });
    const exact = progress.lastUserMessageId === task.native_message_id && (progress.confirmedCompletion || progress.confirmedFailure
      || progress.confirmedCancellation || progress.exactActive || !!progress.pending?.native);
    return { ...identity, exact, thread_id: task.thread_id, native_message_id: progress.lastUserMessageId,
      native_request_id: task.native_request_id, native_turn_id: progress.nativeTurnId,
      native_result_id: progress.adapterResultId, native_generation_id: progress.nativeGenerationId,
      state: !exact ? 'UNKNOWN' : progress.confirmedCompletion ? 'COMPLETED' : progress.confirmedFailure ? 'FAILED'
        : progress.confirmedCancellation ? 'CANCELLED' : progress.pending ? 'WAITING' : 'RUNNING',
      pending: progress.pending, output: progress.text, error: progress.errorCode,
      ...((occupancyCheck || task.rust_recovery_pending === true) && {
        occupancy: progress.busy || progress.waiting || progress.exactActive || progress.dispatchOccupancy === 'occupied' ? 'active'
          : progress.adapterDetached || progress.nativeGone ? 'detached'
            : progress.nativeIdle || progress.dispatchOccupancy === 'clear' ? 'idle' : undefined,
      }),
      native_submission: progress.nativeSubmission };
  }
  if (method !== 'driver_execute') throw Error('native_route_not_supported');
  if(authorizeDispatch && await authorizeDispatch(authority,params.action,true)!==true)
    throw Error('durable_dispatch_not_authorized');
  const assertDispatch = () => {
    assertDevice();
    if (authorizeDispatch && authorizeDispatch(authority, params.action) !== true) throw Error('durable_dispatch_not_authorized');
  };
  assertDispatch();
  const auth = { scope: 'ra:control', allowSession: workspaceAllowsSession, taskId, operationId, assertDevice: assertDispatch,
    beforeCreate: assertDispatch, beforeSubmit: assertDispatch, authorizeDispatch: assertDispatch };
  if (params.action === 'cancel_task' || params.action === 'approve_task') {
    const reply = await runNativeControl(adapter, device, task, params, auth, checkpoint);
    return { ...identity, ...reply, thread_id: task.thread_id, native_message_id: task.native_message_id };
  }
  const input = params.arguments;
  if (params.action !== 'submit_task')
    throw Error('native_route_not_supported');
  const allowed = ['model', 'effort', 'fast', 'approval_mode'];
  const requested = Object.fromEntries(allowed.filter(key => input[key] !== undefined).map(key => [key, input[key]]));
  const row = { ...task, ...requested, project: workspace, when: input?.when || 'idle',
    ...(input.approval_mode && { requested_approval_mode: input.approval_mode }) };
  adapter.validateNativeTask(row);
  const explicit = !!row.thread_id;
  let route, creation;
  if (!explicit && input.session_policy === 'reuse' && !row.requested_approval_mode) {
    const held = new Set((params.held_sessions || []).map(binding => JSON.stringify(binding)));
    route = await adapter.reusableNativeSessions(device, { ...row, project: fusionProject(workspace) }, auth,
      binding => !held.has(JSON.stringify([binding.windowId || '', binding.threadId])));
    if (route?.sessionRoute === 'reused' && route.reason === 'exact_tuple_idle') {
      row.window_id = route.window_id || '';
      row.thread_id = route.thread_id;
    } else route = undefined;
  }
  if (row.thread_id) {
    const binding = await adapter.verifyExistingTaskSession(device, { app: row.app, project_path: workspace,
      window_id: row.window_id, thread_id: row.thread_id }, auth);
    row.window_id = binding.windowId || '';
    if (explicit && (row.model || row.effort || row.fast)) {
      const check = await adapter.checkNativeTaskSettings(row);
      if (check.state === 'unavailable')
        throw Object.assign(Error('native_setting_not_available'), { setting_feedback: check.setting_feedback });
    }
  }

  const record = async data => {
    const durable = await checkpoint('driver_checkpoint', {
      ...identity, authority: { ...authority, action: 'driver_checkpoint' }, app: row.app,
      project_path: workspace, native_request_id: taskId, ...data,
    });
    if (durable.recorded !== true) throw Error('native_checkpoint_rejected');
  };
  const create = async () => {
    let fenced = false;
    creation = await adapter.createNativeTaskSession(device, row, {
      ...auth,
      beforeCreate: async () => {
        assertDispatch();
        await record({ phase: 'creating' });
        fenced = true;
      },
    });
    if (!fenced) throw Object.assign(Error('native_checkpoint_rejected'), { outcomeUnknown: true });
    row.window_id = creation.window_id || '';
    row.thread_id = creation.thread_id;
  };
  if (!row.thread_id) await create();

  const register = async () => {
    if (!hasTaskAddress(row.app, row.window_id, row.thread_id)) throw Error('native_creation_identity_mismatch');
    const transport = taskTransport(agentDefinitions[row.app]?.task, row.window_id, row.thread_id)?.transportId;
    await record({ window_id: row.window_id, thread_id: row.thread_id, transport });
    return transport;
  };
  let transport;
  try { transport = await register(); }
  catch (error) {
    if (!route || error.code !== 'native_session_claimed') throw error;
    // Only a refused reservation can select a new session. The driver has
    // received no send request for either session at this point.
    route = undefined;
    row.window_id = '';
    row.thread_id = '';
    await create();
    transport = await register();
  }
  const receipt = await adapter.sendNativeMessage(device, {
    app: row.app, project_path: workspace, project_scope: row.project_scope, window_id: row.window_id,
    thread_id: row.thread_id, message: row.prompt, operation_id: taskId, when: waitsForIdleQueue(row) ? 'idle' : row.when,
    task_dispatch: true, model: row.model, effort: row.effort, fast: row.fast,
    ...(row.native_scope && { native_scope: row.native_scope }),
    ...(route?.settings && { routing_settings: route.settings }),
    ...(creation && { created_session: { ...creation, task_id: taskId, app: row.app, project: workspace },
      new_task_approval_mode: input.approval_mode ?? agentDefinitions[row.app]?.task?.defaultNewApproval }),
  }, auth).catch(error => {
    if (error.code !== 'native_turn_changed' || error.outcomeUnknown !== false) throw error;
    return { app: row.app, thread_id: row.thread_id, window_id: row.window_id,
      request_id: taskId, state: 'FAILED', rejected_before_send: true, error: error.code };
  });
  return { ...identity, ...receipt, project_path: workspace, transport, native_request_id: receipt.request_id,
    window_id: receipt.window_id ?? '',
    sessionRoute: creation ? 'created' : 'reused',
    reason: route?.reason ?? (explicit ? 'explicit_continuation' : input.session_policy === 'new' ? 'explicit_new' : 'no_reusable_session') };
}

export function rustDriverHandler(requestCore, authorizeDispatch) {
  return async frame => {
    let checkpointRequested = false;
    const checkpoint = (method, input) => {
      checkpointRequested = true;
      return requestCore(method, input);
    };
    try {
      return { result: await rustDriverAction(frame.method, frame.params, checkpoint, authorizeDispatch) };
    } catch (error) {
      if (frame.method === 'driver_execute' && frame.params?.action === 'submit_task'
          && !checkpointRequested && error.outcomeUnknown !== true) {
        const { operation_id, task_id, attempt_id } = frame.params;
        return { result: { operation_id, task_id, attempt_id, preflight_error: publicErrorCode(error),
          ...(error.setting_feedback && { setting_feedback: error.setting_feedback }) } };
      }
      const code = error.code || error.message || 'native_operation_unconfirmed';
      console.error('[rust-driver-host]', frame.method, code);
      return { error: { code, retry: 'query_original' } };
    }
  };
}

export async function listenRustDriverHost(socket, coreSocket, { authorizeDispatch } = {}) {
  const handle = rustDriverHandler(async (method, input) => {
    const core = await connectRustCore(coreSocket);
    try { return await core.request(method, input); }
    finally { core.close(); }
  }, authorizeDispatch);
  const mode = (await fs.stat(path.dirname(socket))).mode;
  if (mode & 0o077) throw Error('driver_socket_directory_must_be_private');
  const listener = net.createServer(connection => {
    connection.setEncoding('utf8');
    let buffer = '', active = false;
    connection.on('error', () => {});
    connection.on('data', chunk => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > frameLimit) connection.destroy();
      if (active || !buffer.includes('\n')) return;
      active = true;
      let frame;
      try { frame = JSON.parse(buffer.slice(0, buffer.indexOf('\n'))); }
      catch { connection.destroy(); return; }
      if (!frame?.id || frame.schema_version !== 1) { connection.destroy(); return; }
      const reply = result => connection.end(JSON.stringify({ id: frame.id, schema_version: 1, ...result }) + '\n');
      void handle(frame).then(reply);
    });
  });
  listener.listen(socket);
  try {
    await once(listener, 'listening');
    await fs.chmod(socket, 0o600);
    return listener;
  } catch (error) {
    listener.close();
    throw error;
  }
}
