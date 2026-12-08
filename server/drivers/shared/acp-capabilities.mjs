// Software-level fields are the union of observed transports. Session rows
// keep the capabilities of the transport that produced them.
const capabilityActions = {
  create_session: 'create_session', create_task: 'create_task', send: 'send', read: 'read_history',
  progress: 'send', cancel: 'cancel', approve: 'approve', approvals: 'approve', questions: 'question',
  queue: 'queue', archive: 'archive', close: 'close', model: 'read_settings', effort: 'effort', fast: 'fast', steer: 'steer',
};

export function mergeAcpCapabilities(desktop, native, { app, transport, address, desktopTransport, preferDesktop }) {
  const report = desktop.legacy;
  const desktopActions = { ...report?.actions };
  if (report?.service_available) {
    for (const [key, action] of Object.entries(capabilityActions)) {
      if (!Object.hasOwn(desktopActions, action) && report.capabilities?.[key])
        desktopActions[action] = { available: true, status: 'supported', reason: 'native_interface_present' };
    }
  }
  const supported = (actions, name) => actions[name]?.available === true;
  const actions = { ...desktopActions, ...native.actions };
  for (const [name, action] of Object.entries(desktopActions)) {
    if (action.available && report?.service_available || !native.available) actions[name] = action;
  }
  const caps = (actions, base = {}) => ({ ...base,
    ...Object.fromEntries(Object.entries(capabilityActions).map(([key, action]) =>
      [key, Object.hasOwn(actions, action) ? supported(actions, action) : !!base[key]])),
  });
  const acpCapabilities = caps(native.actions);
  const desktopCapabilities = caps(desktopActions, report?.service_available ? report.capabilities : {});
  const desktopRows = (report?.sessions || []).filter(row => row.transport !== transport);
  const backendRows = native.sessions.filter(row => !desktopRows.some(desktopRow => preferDesktop?.(row, desktopRow)));
  const same = (row, nativeRow) => row.thread_id === nativeRow.threadId && row.workspace === nativeRow.projectPath;
  const windowRows = desktopRows.filter(row => !backendRows.some(nativeRow => nativeRow.session.sharedDirectory && same(row, nativeRow)));
  const sessions = [
    ...windowRows.map(row => ({ ...row, transport: desktopTransport,
      actions: row.native_actions || desktopActions, capabilities: desktopCapabilities })),
    ...backendRows.map(row => ({
      app, thread_id: row.threadId, window_id: address, transport, workspace: row.projectPath,
      title: row.session.title, busy: !!row.session.busy, waiting: row.session.waiting || '',
      sendable: acpCapabilities.send && !row.session.held && !row.session.busy && !row.session.waiting,
      actions: native.actions, capabilities: acpCapabilities,
    })),
  ];
  const available = native.available || report?.available === true;
  const serviceAvailable = native.available || report?.service_available === true;
  const unavailable = ['create_session', 'send', 'cancel', 'approve'].filter(name => !supported(actions, name))
    .map(name => name + '_unavailable');
  if (!serviceAvailable) unavailable.push('native_service_unavailable');
  return { ...desktop, ready: native.available || desktop.ready, state: serviceAvailable ? 'ready' : desktop.state,
    sessions: [...backendRows, ...(desktop.sessions || []).filter(row => row.transportId !== transport
      && !backendRows.some(nativeRow => nativeRow.session.sharedDirectory && nativeRow.threadId === row.threadId
        && nativeRow.projectPath === row.projectPath))],
    legacy: { ...report, app, available, service_available: serviceAvailable, actions, unavailable, sessions,
      can_create_session: supported(actions, 'create_session'), can_create_task: supported(actions, 'create_task'),
      capabilities: caps(actions, desktopCapabilities),
      acp: { available: native.available, address, reason: native.reason, actions: native.actions, capabilities: acpCapabilities },
      transports: {
        ...(desktopTransport && { [desktopTransport]: { available: report?.service_available === true,
          actions: desktopActions, capabilities: desktopCapabilities } }),
        [transport]: { available: native.available, reason: native.reason, actions: native.actions, capabilities: acpCapabilities },
      },
    },
  };
}
