import { prepareTaskInput } from './task-input.mjs';
import { readHostOperationStatus } from './host-operation-status.mjs';
import { readCurrentOperation } from './operation-receipt.mjs';
import { getCurrentRequestKey, historicalPwaReceipt, requestKeyDigest } from './request-identity.mjs';
import { rustHostJournal } from './rust-host-journal.mjs';
import { IS_WIN, localFilePath } from '../../lib/platform.mjs';
import { windowsProjectPath } from '../../lib/platform/windows.mjs';
import { configuredWorkspace, peerWorkspaceScope, workspaceAllowsSession, workspaceIsRestricted } from '../agent/task-workspace.mjs';
import { insidePath } from '../../lib/platform.mjs';
import { outputPreview, storedTaskOutput, storedTaskView, taskStatusView, unknownRecovery } from './task-projection.mjs';
import { recentInference } from '../agents/executor-availability.mjs';
import { publicDispatchSlots } from './dispatch-capacity.mjs';
import { settled } from './task-state.mjs';

const actions = new Set(['gate_create','gate_resolve','gate_status','submit_task','get_task','list_tasks','read_task_output','operation_status',
  'approve_task','cancel_task','retry_task','list_task_occupancy','settle_task_occupancy','worker_result','task_abandon','lease_file','release_file']);
const mailReads = new Set(['mail_peek', 'mail_wait', 'mail_status']);
const mailWrites = new Set(['mail_send', 'mail_read', 'mail_ack']);
const historicalTaskReceipts = new Set(['create_task', 'start_task', 'reconcile_task']);

const leaseActions = new Set(['lease_file','release_file']);
const taskProjectAllowed = project => workspaceAllowsSession({ workspace: project });

function projectTask(row, preview = false, allowsProject = taskProjectAllowed) {
  if (!allowsProject(row?.isolated_workspace?.source ?? row?.project)) throw Error('task_not_found');
  const stored = storedTaskView(row);
  if (!preview) return stored;
  const task = taskStatusView(row, stored);
  if (!settled.has(task.state)) return task;
  const output_preview = outputPreview(storedTaskOutput(row));
  const complete = output_preview.available && !output_preview.truncated && !output_preview.stored_at_limit;
  return { ...task, output_preview, ...(task.next_action === 'verify_task_output' &&
    { next_action: complete ? 'verify_included_output' : 'read_task_output' }) };
}

export function createRustMcpTaskPort(runtime, computerId, hubAuthority) {
  if (!runtime || typeof runtime.request !== 'function' || typeof computerId !== 'function')
    throw Error('invalid_rust_mcp_task_port');

  function authorityFor(access, action, options) {
    if (options.signal?.aborted || options.authorized?.() === false) throw Error('device_pairing_revoked');
    if (!access.client || options.operationOwner && (!options.pairedAuthority || options.operationOwner !== access.client))
      throw Error('operation_not_found');
    const authorization_ref = options.pairedAuthority
      ? options.operationOwner ? 'paired-hub-peer' : 'paired-hub'
      : access.authorization_ref ?? 'mcp-oauth';
    const workspaceScope = options.pairedAuthority && peerWorkspaceScope();
    const authority = { action, computer_id: computerId(), authorization_ref,
      principal_id: access.client, device_id: access.device.id,
      ...(access.hub_grant && {hub_grant:access.hub_grant,hub_event_owner:access.hub_event_owner}),
      ...(workspaceScope && { workspace_scope: workspaceScope }) };
    return authority;
  }

  function request(access, action, data, options) {
    const authority = authorityFor(access, action, options);
    if (action === 'submit_task' && data.isolation && data.isolation !== 'current' && workspaceIsRestricted())
      authority.workspace_scope ??= configuredWorkspace();
    if (options.pairedAuthority && ['submit_task', 'retry_task', 'cancel_task', 'approve_task'].includes(action)
        && hubAuthority?.remember(authority, options.authorizeBackground || options.authorized) !== true)
      throw Error('durable_dispatch_not_authorized');
    if (leaseActions.has(action) || action === 'operation_status' && (leaseActions.has(data.action) || options.leaseReceipt)) {
      authority.workspace_scope ??= configuredWorkspace();
    }
    return runtime.request(action, { ...data, authority });
  }

  const readRow = async (access, id, options, observe) => {
    const params = { task_id: id, mcp_v3: true, observe: false };
    const { task } = await request(access, 'get_task', params, options);
    if (!workspaceAllowsSession({ workspace: task?.isolated_workspace?.source ?? task?.project })) throw Error('task_not_found');
    if (!observe || task.archived || settled.has(task.state)) return task;
    const observed = await request(access, 'get_task', { ...params, observe: true }, options);
    return observed.task;
  };

  async function receipt(access, ref, options, writing = false) {
    let observed;
    try { observed = await request(access, 'operation_status', { ...ref, mcp_v3: true }, options); }
    catch (error) {
      // A Hub receipt frame often carries only the ID. Use the same workspace as lease_file.
      if (error.code === 'operation_not_found' && ref.operation_id && !options.leaseReceipt && !peerWorkspaceScope())
        return receipt(access, ref, {...options, leaseReceipt:true}, writing);
      if (writing && error.code === 'kernel_unavailable') error.retry = 'query_original';
      throw error;
    }
    const { operation, current_task } = observed;
    const projected = current_task && projectTask(current_task, !writing);
    const result = operation.result?.task_id && !['worker_result','task_abandon'].includes(operation.name)
      ? projectTask({ ...current_task, ...operation.result })
      : writing && projected ? projected : operation.result;
    return { ...operation, computer_id: computerId(), device_id: access.device.id,
      ...(result !== undefined && { result }),
      ...(!writing && projected && { current_task: projected }) };
  }

  return {
    resolveProject(access, project_path, options) {
      if (IS_WIN) {
        project_path = windowsProjectPath(project_path);
        if (!project_path) throw Error('invalid_task_project');
      } else project_path = localFilePath(project_path);
      const action = 'resolve_task_project';
      const authority = { ...authorityFor(access, action, options), workspace_scope: peerWorkspaceScope() ?? configuredWorkspace() };
      return runtime.request(action, { project_path, authority });
    },
    hubEvents:after=>runtime.request("delivery_list",{after,hub:true,limit:100}),
    fusionAuthority(access, options) {
      const authority = authorityFor(access, 'fusion_submit', options);
      const check = options.authorizeBackground || options.authorized;
      const granted = options.pairedAuthority ? hubAuthority?.remember(authority, check) : options.authorizeBackground?.();
      if (granted !== true) throw Error('durable_dispatch_not_authorized');
      return authority;
    },
    handles(action) { return actions.has(action) || mailReads.has(action) || mailWrites.has(action); },
    async dispatchSlots(access, app, options) {
      const { capacity, inference = [] } = await request(access, 'capacity_snapshot', {
        app, host_view: true, include_inference: access.client !== 'hub-node-snapshot',
      }, options);
      const byApp = new Map();
      for (const {app, project, sample} of inference) {
        if (!workspaceAllowsSession({workspace:project})) continue;
        if (!byApp.has(app)) byApp.set(app, []);
        byApp.get(app).push(sample);
      }
      return capacity.map(row => {
        const samples = recentInference(byApp.get(row.app) ?? []);
        return { ...publicDispatchSlots(row), ...(samples.length && {recent_inference:samples}) };
      });
    },
    rejectPublicWrite(access, args, options) {
      return request(access, 'reject_public_write', args, options);
    },
    receiptBinding(access, action, clientRequestId, options) {
      return request(access, 'receipt_binding', { action, client_request_id: clientRequestId }, options);
    },
    async storedTask(access, id, options) { return projectTask(await readRow(access, id, options, false), true); },
    taskRow(access, id, options) { return readRow(access, id, options, false); },
    async continuationDefaults(access, taskId, options) {
      const task = await readRow(access, taskId, options, false);
      return { app: task.app, project_path: task.project };
    },
    async run(access, action, input, options) {
      if (action.startsWith('gate_')) {
        const { operation_id, ...args } = input;
        if (args.task_id) await readRow(access, args.task_id, options, false);
        if (action !== 'gate_status') {
          options.beforeKernelWrite?.();
          args.client_request_id = options.clientRequestId;
          if (options.routedIntent) args.routed_intent = options.routedIntent;
        }
        try { return await request(access, action, args, options); }
        catch (error) {
          if (action !== 'gate_status' && error.code === 'kernel_unavailable') error.retry = 'query_original';
          throw error;
        }
      }
      if (mailReads.has(action) || mailWrites.has(action)) {
        const { operation_id, ...args } = input;
        if (mailWrites.has(action)) {
          options.beforeKernelWrite?.();
          args.client_request_id = options.clientRequestId;
          if (options.routedIntent) args.routed_intent = options.routedIntent;
        }
        try { return await request(access, action, args, options); }
        catch (error) {
          if (mailWrites.has(action) && error.code === 'kernel_unavailable') error.retry = 'query_original';
          throw error;
        }
      }
      if (action === 'list_task_occupancy') return request(access, action, input, options);
      if (action === 'settle_task_occupancy') {
        options.beforeKernelWrite?.();
        let result;
        try {
          result = await request(access, action, { task_id: input.task_id, client_request_id: options.clientRequestId }, options);
        } catch (error) {
          if (error.code === 'kernel_unavailable') error.retry = 'query_original';
          throw error;
        }
        return { ...result, computer_id: computerId(), device_id: access.device.id };
      }
      if (['worker_result','task_abandon'].includes(action)) {
        const { operation_id, ...args } = input;
        if (!args.run_id) await readRow(access, args.task_id, options, false);
        options.beforeKernelWrite?.();
        const result = await request(access, action, { ...args, client_request_id: options.clientRequestId,
          ...(options.routedIntent && { routed_intent: options.routedIntent }) }, options);
        return { ...result, computer_id: computerId(), device_id: access.device.id };
      }
      if (leaseActions.has(action)) {
        const { operation_id: _, ...args } = input;
        if (action === 'lease_file' || input.project_path !== undefined) {
          args.project_path = localFilePath(input.project_path);
          if (!taskProjectAllowed(args.project_path)) throw Error('task_project_outside_paired_root');
        }
        options.beforeKernelWrite?.();
        await request(access, action, { ...args, client_request_id: options.clientRequestId }, options);
        return receipt(access, { action, client_request_id: options.clientRequestId }, options, true);
      }
      if (action === 'get_task') return projectTask(await readRow(access, input.task_id, options, true), true);
      if (action === 'read_task_output') return storedTaskOutput(
        await readRow(access, input.task_id, options, false), input.if_version);
      if (action === 'list_tasks') {
        const { state, include_capacity, ...filters } = input;
        const summarizeSeats = include_capacity === undefined && !input.app && Boolean(access.hub_event_owner);
        const query = {
          ...filters, ...(filters.project_path && { project_path: IS_WIN
            ? windowsProjectPath(filters.project_path) || filters.project_path : localFilePath(filters.project_path) }),
          order: filters.order ?? 'attention', legacy_state: state, include_capacity: include_capacity ?? (Boolean(input.app) || summarizeSeats), mcp_v3: true,
        };
        const currentOnly = !state && query.order === 'attention';
        let tasks, capacity, rest;
        do {
          ({ tasks, capacity, ...rest } = await request(access, action, query, options));
          if (currentOnly) tasks = tasks.filter(row => row.state !== 'UNKNOWN'
            || !row.archived && !unknownRecovery(row).stale);
          query.cursor = rest.next_cursor;
        } while (currentOnly && tasks.length === 0 && query.cursor);
        const occupied = summarizeSeats && capacity?.filter(row => row.hostInUse > 0)
          .map(row => ({ app:row.app, occupied:row.hostInUse, seat_sources:row.seatSources }));
        const capacityView = summarizeSeats ? (occupied?.length ? { host_ordinary: occupied } : {}) : capacity && {
          capacity_kind: 'dispatch_slots', capacity_scope: 'host_app',
          capacity: capacity.map(row => ({ ...publicDispatchSlots(row), observed_at: rest.observed_at })),
        };
        const projects = new Map();
        const allowsProject = project => {
          if (!projects.has(project)) projects.set(project, taskProjectAllowed(project));
          return projects.get(project);
        };
        return { ...rest, scope: access.hub_event_owner ? 'caller_only' : 'paired_device',
          task_view: currentOnly ? 'current_attention' : 'ledger',
          ...capacityView, tasks: tasks.map(row => projectTask(row, false, allowsProject)) };
      }
      if (action === 'operation_status') {
        const { action: name, operation_id, client_request_id } = input;
        if (rustHostJournal()) {
          let id = operation_id;
          if (client_request_id && !actions.has(name) && !mailWrites.has(name)) {
            try {
              const legacy = await historicalPwaReceipt(access, name, client_request_id);
              id = legacy?.id ?? (await getCurrentRequestKey(requestKeyDigest(access, name, client_request_id))).id;
            }
            catch (error) { if (error.code === 'ENOENT') throw Error('operation_not_found'); throw error; }
          }
          const row = id && await readCurrentOperation(id);
          if (row && !actions.has(row.name) && !mailWrites.has(row.name) && !historicalTaskReceipts.has(row.name))
            return readHostOperationStatus(access.device, access.scope, id,
              { ...options, controllerClient: access.client, receiptAction: name });
        }
        return receipt(access, client_request_id ? { action: name, client_request_id } : { operation_id }, options);
      }
      const { operation_id, window_id, thread_id, transport, request_id, answers_json, ...args } = input;
      if (['submit_task','retry_task'].includes(action) && options.authorizeBackground?.() === false)
        throw Error('durable_dispatch_not_authorized');
      if (action === 'submit_task') {
        args.project_path = localFilePath(args.project_path);
        if (!workspaceAllowsSession({ workspace: args.project_path })) throw Error('task_project_outside_paired_root');
        if ((args.native_scope || args.exact_project) && (!options.pairedAuthority || !insidePath(configuredWorkspace(), args.project_path)))
          throw Error('task_project_outside_paired_root');
        const { args: normalized, forced } = prepareTaskInput({ ...args, window_id, thread_id, transport }, options);
        args.session_policy = forced || args.isolation && args.isolation !== 'current' ? 'new' : options.sessionPolicy;
        if (options.continuation) args.continue_task_id = options.continuation;
        if (normalized.thread_id) args.native_ref = { app: args.app, project_path: args.project_path,
          window_id: normalized.window_id || '', thread_id: normalized.thread_id, transport: normalized.transport };
      } else {
        await readRow(access, args.task_id, options, false);
      }
      if (action === 'approve_task') {
        args.native_request_id = request_id;
        if (answers_json !== undefined) args.answers = JSON.parse(answers_json);
      }
      options.beforeKernelWrite?.();
      const response = await request(access, action, { ...args, client_request_id: options.clientRequestId,
        ...(options.routedIntent && { routed_intent: options.routedIntent }) }, options);
      return receipt(access, { operation_id: response.operation.operation_id }, options, true);
    },
  };
}
