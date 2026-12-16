import { dispatchAvailability, serviceReady } from '../agents/executor-availability.mjs';
const readCapabilities = actions => Object.fromEntries(Object.entries(actions)
  .filter(([name]) => /^(read|list)[A-Z_]/.test(name)));
// A host observation is never itself a grant. Keep unknown capacity unknown on
// writable nodes. Re-projecting a delegated view cannot restore a denied slot.
export function slotView(row, allowed = true) {
  const reported = 'remaining_slots' in row ? row.remaining_slots : row.available;
  const physical = 'physical_slots' in row ? row.physical_slots : Number.isInteger(reported) ? reported : null;
  const denied = !allowed || row.execution_access === 'read';
  const ready = dispatchAvailability(row, row);
  const free = denied || row.dispatchable === false || ready === false ? 0
    : ready === true && row.dispatchable !== null ? reported : null;
  return { physical_slots: physical, authorized_limit: denied ? 0 : row.authorized_limit ?? row.limit ?? null,
    ...('remaining_slots' in row && { remaining_slots: free }),
    ...((!('remaining_slots' in row) || typeof row.available === 'number') && { available: free }) };
}
export function readOnlySlots(row) {
  return { ...row, ...slotView(row, false), dispatchable: false,
    ...(row.fusion_workers && { fusion_workers: readOnlySlots(row.fusion_workers) }) };
}
export function readOnlyAppView({ scoped_execution, can_create_session, dispatchable, dispatch, actions, effective_actions,
  static_capabilities, compatibility, transport_status, task_submission_modes, approval_modes,
  sendable_session_count, sessions, ...app }) {
  return { ...app, ...(('available' in app && typeof app.available !== 'boolean' || 'remaining_slots' in app) && slotView(app, false)),
    ...(app.fusion_workers && { fusion_workers: readOnlySlots(app.fusion_workers) }), execution_access: 'read', can_create_task: false,
    ...(can_create_session !== undefined && { can_create_session: false }),
    ...(dispatchable !== undefined && { dispatchable: false }),
    ...(dispatch && { dispatch: readOnlySlots(dispatch) }),
    ...(actions && { actions: readCapabilities(actions) }),
    ...(effective_actions && { effective_actions: readCapabilities(effective_actions) }),
    ...(static_capabilities && { static_capabilities: readCapabilities(static_capabilities) }),
    ...(sendable_session_count !== undefined && { sendable_session_count: 0 }),
    ...(sessions && { sessions: sessions.map(session => ({ ...session, sendable: false })) }) };
}
export function readOnlyNodeView(node, reason = node.blocked_reason) {
  const { applications, agents, supported_actions, ...row } = node;
  return { ...row, effective_access: 'read', blocked_reason: reason,
    ...(applications && { applications: applications.map(readOnlyAppView) }), ...(agents && { agents: agents.map(readOnlyAppView) }),
    ...(supported_actions && { supported_actions: { ...supported_actions, ra_control: [], canonical_write: false } }) };
}
export function matchesNode(row, params) {
  return (params.online === undefined || row.online === params.online)
    && (!params.tag || row.tags?.includes(params.tag))
    && (!params.effective_access || row.effective_access === params.effective_access);
}

const exclusionPriority = ['temporarily_unavailable','model_unconfirmed','no_verified_result','no_confirmed_slot'];
export const needsInference = params => params.verified_only === true || Boolean(params.model);

// Report one reason per excluded node. Do not include task, project or model IDs.
export function filterNodeViews(nodes, params, excluded = {}) {
  const verified = needsInference(params);
  const exclude = reason => { excluded[reason] = (excluded[reason] ?? 0) + 1; };
  const result = [];
  for (const row of nodes) {
    if (!matchesNode(row, params)) continue;
    const control = row.effective_access === 'control';
    if (verified && (!control || !row.online || row.capability_state !== 'observed')) {
      exclude(!row.online ? 'offline' : !control ? 'no_control' : 'unobserved');
      continue;
    }
    const reasons = verified ? new Set() : undefined;
    const selected = [];
    let eligible = false;
    for (const item of row.applications ?? []) {
      if (params.app && (item.app !== params.app || item.ready === false)) continue;
      if (params.capability && (!control || (params.capability === 'scoped_execution'
        ? item.scoped_execution !== true : item.can_create_task !== true))) continue;
      const {recent_inference, inference:prior, ...app} = item;
      const samples = recent_inference ?? (prior ? [prior] : []);
      const inference = verified ? samples.find(sample => sample.state === 'succeeded'
        && (!params.model || sample.model === params.model)) : samples[0];
      const slots = slotView(app, control);
      const free = control && row.online && row.capability_state === 'observed' && (slots.remaining_slots ?? slots.available) > 0;
      if (verified && !free) {
        reasons.add('no_confirmed_slot');
        continue;
      }
      if (verified && !inference) {
        const retry = samples.some(sample => sample.state === 'temporarily_unavailable'
          && (!params.model || (sample.model || sample.requested_model) === params.model));
        const unconfirmed = params.model && samples.some(sample => sample.state === 'succeeded'
          && !sample.model && sample.requested_model === params.model);
        reasons.add(retry ? 'temporarily_unavailable' : unconfirmed ? 'model_unconfirmed' : 'no_verified_result');
        continue;
      }
      if (free) eligible = true;
      if (free || !params.dispatchable)
        selected.push({ ...app, ...slots, ...(inference && { inference }) });
    }
    if (verified && !eligible) {
      exclude(exclusionPriority.find(key => reasons.has(key)) ?? 'no_ready_app');
      continue;
    }
    if (params.dispatchable !== undefined && eligible !== params.dispatchable) continue;
    if ((verified || params.capability || params.app) && !selected.length) continue;
    // Older peers may still include aliases. Keep a single application list.
    const { agents, applications, ready_apps, ...node } = row;
    result.push({ ...node, ...(applications && { applications:selected }) });
  }
  return result;
}

// Older Lite Relays have no profile flag. Only recognize their exact read surface.
const liteReads = new Set(['list_devices','get_host_resources','operation_status','list_files','read_file','grep_files','describe']);
export function relaySummary(capabilities) {
  const reads = capabilities?.ra_read;
  if (!Array.isArray(reads)) return {};
  const list_tasks = reads.includes('list_tasks');
  const lite = capabilities.profile === 'lite' || (reads.length === liteReads.size && reads.every(key => liteReads.has(key)));
  return { relay_profile: lite ? 'lite' : list_tasks ? 'standard' : 'limited', supports_list_tasks: list_tasks };
}

export function directoryResult(directory, detailed, view) {
  const { nodes, issues = [], partial, error, excluded = {} } = directory;
  const failures = error ? [...issues,{endpoint:'hub',error}] : issues;
  return { nodes: view === 'resources' ? nodes.map(row => {
    const {alias, computer_id, online, effective_access, blocked_reason, relay_profile, supports_list_tasks,
      capability_state, observed_at, resources, gpus} = nodeDecisionView(row);
    return {alias, computer_id, online, effective_access, blocked_reason, relay_profile, supports_list_tasks,
      capability_state, observed_at, resources, gpus};
  }) : detailed ? nodes : nodes.map(nodeDecisionView),
    ...(!nodes.length && Object.keys(excluded).length && {excluded}),
    ...(failures.length && {issues:failures}), ...((partial || failures.length) && {partial:true}) };
}

// Only compress at the public boundary, after the last delegated permission check.
export function nodeDecisionView(row) {
  const { build, tags, ready_apps, observed_at, applications, hardware, active_tasks, waiting_approvals, ...identity } = row;
  const gpus = hardware?.gpus?.map(({name, memory_total_mib: total, memory_used_mib: used, utilization_pct}) =>
    ({ name, ...(Number.isFinite(total) && Number.isFinite(used) && total >= used && { free_mib: total - used }),
      ...(Number.isFinite(utilization_pct) && { utilization_pct }) }));
  const { cpu, memory, disk } = hardware ?? {};
  const resources = Object.fromEntries(Object.entries({
    cpu_pct:cpu?.utilization_pct, cores:cpu?.available_cores ?? cpu?.logical_cores,
    memory_available_bytes:memory?.available_bytes, memory_total_bytes:memory?.total_bytes,
    disk_available_bytes:disk?.available_bytes, disk_total_bytes:disk?.total_bytes,
  }).filter(([,n]) => Number.isFinite(n) && n >= 0));
  return { ...identity, ...(Object.keys(resources).length && { resources }), ...(tags?.length && { tags }), ...(observed_at && { observed_at }),
    ...(applications?.length && { applications: applications.map(({app, available, remaining_slots, scoped_execution, can_create_task, inference}) =>
      ({ app, available: remaining_slots === undefined ? available : remaining_slots, ...(inference && {inference}), ...(scoped_execution && { scoped_execution }), ...(can_create_task === false && { can_create_task }) })) }),
    ...(gpus?.length && { gpus }), ...(active_tasks && { active_tasks }), ...(waiting_approvals && { waiting_approvals }) };
}

// Shared by signed snapshots and live reads. Full resource reads use remaining_slots.
export function resourceDirectory(resources, scoped = false) {
  const agents = (resources.agents ?? []).filter(serviceReady)
    .map(({ app, available, remaining_slots, limit, scoped_execution, can_create_task, capacity_unconfirmed,
      caller_complete, complete, dispatchable, physical_slots, recent_inference }) => ({
      app, ready: true, available: remaining_slots === undefined ? available : remaining_slots, limit,
      ...(scoped && recent_inference?.length && {recent_inference}),
      ...(physical_slots !== undefined && { physical_slots }),
      ...(capacity_unconfirmed || (caller_complete ?? complete) === false ? {capacity_unconfirmed:true} : {}),
      dispatchable, scoped_execution, can_create_task,
    }));
  const { cpu, memory, gpu, disk } = resources.hardware ?? {};
  return { agents, hardware: { memory, gpus: gpu, ...(disk && {disk}), ...(cpu && {cpu: {
    logical_cores:cpu.logical_cores, available_cores:cpu.available_cores, utilization_pct:cpu.utilization_pct,
  }}) } };
}
