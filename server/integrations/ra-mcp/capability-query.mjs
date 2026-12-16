import { appApprovalModes } from '../../agent/new-task-approval.mjs';
import { inferenceSummary, serviceReady } from '../../agents/executor-availability.mjs';
import { resolveAgentCapabilities } from '../../agents/capabilities.mjs';

function effectiveActions(capabilities, actions, ready) {
  const staticSupport = {
    create_task: capabilities.createSession || capabilities.send,
    create_session: capabilities.createSession,
    list_sessions: capabilities.listSessions,
    read_history: capabilities.readSession,
    send: capabilities.send,
    cancel: capabilities.exactCancel,
    approve: capabilities.permissionApproval,
    question: capabilities.question,
    read_settings: capabilities.readSettings,
    write_settings: capabilities.updateSettings,
    manage_session: capabilities.manageSession,
    queue: Boolean(capabilities.nativeQueue || capabilities.raQueue),
    steer: Boolean(capabilities.steer),
    archive: capabilities.archiveSession,
    close: capabilities.closeSession,
  };
  // An app-level declaration may differ from an observed alternate transport.
  const transport = Object.fromEntries(Object.entries(actions || {}).filter(([, state]) => state.available === true)
    .map(([action]) => [action, true]));
  return resolveAgentCapabilities(staticSupport, { transport, observed: actions, ready });
}

const knownSetup = [
  [/^(claude_sdk_missing|claude_sdk_load_failed|claude_sdk_api_unavailable)$/, 'check_native_dependency'],
  [/(?:cli|executable|wrapper)_(?:unavailable|required|path_invalid)$/, 'check_native_launcher'],
  [/^(?:native_api_unavailable|codex_backend_unavailable)$/, 'check_native_service'],
  [/(?:authentication_required|authentication_failed|not logged in|please run \/login)/i, 'check_native_authentication'],
];
function setupAction(reason) {
  return knownSetup.find(([pattern]) => pattern.test(reason || ''))?.[1];
}

function transportSummary(legacy, compatibility, runtime) {
  const observed = new Map((compatibility.transports || []).filter(row => row.transport).map(row => [row.transport, row]));
  for (const [id, row] of Object.entries(legacy?.transports || {})) {
    const previous = observed.get(id);
    observed.set(id, { ...previous, transport: id, available: row.available,
      actions: { ...previous?.actions, ...row.actions } });
  }
  return [...observed.values()].flatMap(row => {
    const action = ['create_task', 'send', 'create_session', 'read_history'].find(key => {
      const item = row.actions?.[key];
      return item?.reason && !['supported', 'unobserved'].includes(item.status);
    });
    const limitation = action && row.actions[action];
    const state = row.available === true ? 'ready' : row.available === false ? 'unavailable'
      : observed.size === 1 ? runtime.state : 'unknown';
    if (state === 'unknown' && !limitation) return [];
    return [{ transport: row.transport, state, ...(limitation && { action, reason: limitation.reason }),
      ...(row.versions?.cli && { executable: 'observed' }) }];
  });
}

export function agentReadiness(row) {
  return { app: row.app, ready: row.service_available, can_create_task: row.can_create_task,
    ...(row.scoped_execution === true && { scoped_execution: true }),
    runtime_availability: row.runtime_availability,
    ...(row.transport_status?.length && { transport_status: row.transport_status }) };
}

export function hostAgentsView({ agents, unavailable_agent_count = 0 }, detail, {model} = {}) {
  if (!Array.isArray(agents)) return {};
  if (detail && model) agents = agents.map(({recent_inference = [], ...agent}) => {
    const matches = inferenceSummary(recent_inference, model);
    return matches.length ? { ...agent, recent_inference:matches } : agent;
  });
  if (detail) return { agents };
  const ready = agents.filter(serviceReady);
  const omitted = unavailable_agent_count + agents.length - ready.length;
  return { agents: ready.map(agent => {
    const evidence = inferenceSummary(agent.recent_inference ?? [], model);
    return {
      app: agent.app, state: 'ready', dispatchable: agent.dispatchable,
      can_create_task: agent.can_create_task, ...(agent.scoped_execution && { scoped_execution: true }),
      in_use: agent.in_use, available: 'remaining_slots' in agent ? agent.remaining_slots : agent.available,
      ...(agent.physical_slots !== undefined && {physical_slots:agent.physical_slots}),
      ...(evidence.length && {recent_inference:evidence}),
      limit: agent.limit, caller_in_use: agent.caller_in_use,
      ...(agent.seat_sources && { device_in_use:agent.device_in_use, seat_sources:agent.seat_sources }),
      capacity_scope: agent.capacity_scope, limit_scope: agent.limit_scope,
      ...(agent.fusion_workers && { fusion_workers: agent.fusion_workers }),
      ...((agent.caller_complete ?? agent.complete) === false || agent.capacity_unconfirmed === true
        ? { capacity_unconfirmed: true } : {}),
    };
  }), ...(omitted > 0 && { unavailable_agent_count: omitted }) };
}

export function hostSessionsView(sessions, detail) {
  if (!sessions || detail) return sessions;
  const { source, ...summary } = sessions;
  return summary;
}

export function omitObservationDetails(row) {
  const { transport, route_reason, native_route_reason, state_source, state_observed_at, observed_at, ...decision } = row;
  return decision;
}

export function appDecisionView(row) {
  const { app, name, available, task_submission_modes, runtime_availability, session_count, sendable_session_count,
    dispatch, sessions } = row;
  const { state, authentication, next_action } = runtime_availability ?? {};
  const slots = dispatch && omitObservationDetails(dispatch);
  return { app, name, available, ...(row.execution_access !== 'read' && { task_submission_modes, approval_modes: appApprovalModes(app) }),
    ...(state && { runtime_availability: { state, authentication, next_action } }),
    ...(row.inference && { inference:row.inference }),
    ...(row.execution_access && { execution_access: row.execution_access }),
    ...(row.scoped_execution === true && { scoped_execution: true }),
    session_count, sendable_session_count, ...(slots && { dispatch: slots }),
    ...(sessions && { sessions: sessions.map(omitObservationDetails) }) };
}

function legacyReason(actions) {
  return (actions.create_task || actions.create_session || actions.send)?.reason;
}

export function capabilityRow({ definition, name }, report, { view, includeSessions }, addressSession, compatibilityReport) {
  const { id: app, task: { capabilities, submissionModes = ['idle'] } } = definition;
  const nativeReady = report.state === 'ready';
  const {
    sessions = report.sessions, limited, actions = report.operations || {},
    available = nativeReady, service_available = nativeReady,
    can_create_session = !!actions.create_session?.available, can_create_task = !!actions.create_task?.available,
    task_submission_modes = submissionModes, ...extra
  } = report.legacy || {};
  const limitations = [...new Set([...(extra.limitations || []), ...(nativeReady && report.reason ? [report.reason] : [])])];
  const compatibility = compatibilityReport(app, report.compatibility || []);
  const reason = !nativeReady ? report.reason || legacyReason(actions) || limitations[0] || 'native_readiness_unconfirmed' : undefined;
  const authentication = report.auth?.state ?? (reason && setupAction(reason) === 'check_native_authentication' ? 'required' : undefined);
  const nextAction = report.state === 'ready' ? undefined
    : setupAction(reason) ?? (report.state === 'unavailable' ? 'choose_available_app' : undefined);
  const runtime = {
    state: report.state, ...(reason && { reason }), observed_at: report.observedAt,
    ...(authentication && { authentication }),
    ...(nextAction && { next_action: nextAction }),
  };
  const transport_status = transportSummary(report.legacy, compatibility, runtime);
  const sendable = report.legacy
    ? row => Boolean(row.sendable)
    : ref => Boolean(actions.send?.available && !ref.session?.busy && !ref.session?.waiting);
  return {
    ...(view === 'detail' && {
      ...extra, actions, static_capabilities: capabilities, effective_actions: effectiveActions(capabilities, actions, service_available),
      compatibility,
    }),
    app, name: name ?? definition.name, approval_modes: appApprovalModes(app), available, service_available, can_create_session, can_create_task, task_submission_modes,
    runtime_availability: view === 'summary' ? runtime : {
      ...runtime, sdk_version: report.sdkVersion, bundled_cli_version: report.bundledCliVersion,
    },
    ...(limitations.length && { limitations }),
    ...(transport_status.length && { transport_status }),
    session_count: sessions.length, sendable_session_count: sessions.filter(sendable).length,
    ...(includeSessions && {
      sessions: report.legacy ? sessions : sessions.map(ref => ({
        ...addressSession(ref), app: ref.app, workspace: ref.projectPath, title: ref.session?.title,
        busy: !!ref.session?.busy, waiting: ref.session?.waiting || '', sendable: sendable(ref),
      })),
      ...(view === 'detail' && limited && { limited }),
    }),
  };
}

export function unavailableCapabilityRow({ definition, name }, reason, { view, includeSessions }) {
  const { id: app, task: { capabilities, submissionModes = ['idle'] } } = definition;
  return {
    app, name: name ?? definition.name, approval_modes: appApprovalModes(app), available: null, service_available: null, can_create_session: null, can_create_task: null,
    task_submission_modes: submissionModes, runtime_availability: { state: 'unknown', reason },
    session_count: null, sendable_session_count: null,
    ...(view === 'detail' && { static_capabilities: capabilities, effective_actions: effectiveActions(capabilities) }),
    ...(includeSessions && { sessions: [] }),
  };
}
