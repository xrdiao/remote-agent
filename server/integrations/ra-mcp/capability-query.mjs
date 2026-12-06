import { resolveAgentCapabilities } from '../../agents/capabilities.mjs';

function effectiveActions(capabilities, actions) {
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
  return resolveAgentCapabilities(staticSupport, { transport, observed: actions });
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
  const runtime = {
    state: report.state, ...(!nativeReady && report.reason && { reason: report.reason }), observed_at: report.observedAt,
  };
  const sendable = report.legacy
    ? row => Boolean(row.sendable)
    : ref => Boolean(actions.send?.available && !ref.session?.busy && !ref.session?.waiting);
  return {
    ...(view === 'detail' && {
      ...extra, actions, static_capabilities: capabilities, effective_actions: effectiveActions(capabilities, actions),
      compatibility: compatibilityReport(app, report.compatibility || []),
    }),
    app, name: name ?? definition.name, available, service_available, can_create_session, can_create_task, task_submission_modes,
    runtime_availability: view === 'summary' ? runtime : {
      ...runtime, sdk_version: report.sdkVersion, bundled_cli_version: report.bundledCliVersion,
    },
    ...(limitations.length && { limitations }),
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
    app, name: name ?? definition.name, available: null, service_available: null, can_create_session: null, can_create_task: null,
    task_submission_modes: submissionModes, runtime_availability: { state: 'unknown', reason },
    session_count: null, sendable_session_count: null,
    ...(view === 'detail' && { static_capabilities: capabilities, effective_actions: effectiveActions(capabilities) }),
    ...(includeSessions && { sessions: [] }),
  };
}
