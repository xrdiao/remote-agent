// Static support, transport support, readiness and selected-session
// restrictions are independent observations. An unknown observation is
// descriptive; the native preflight owns the decision to execute.
export function resolveAgentCapabilities(staticSupport = {}, { transport = {}, observed = {}, session = {}, ready } = {}) {
  const keys = new Set([...Object.keys(staticSupport), ...Object.keys(transport), ...Object.keys(observed), ...Object.keys(session)]);
  return Object.fromEntries([...keys].map(name => {
    const state = session[name] || observed[name];
    const declared = transport[name] ?? staticSupport[name];
    const supported = state?.supported ?? (state?.status === 'unsupported' ? false : declared ?? state?.available);
    const status = state?.status || (supported === false ? 'unsupported' : ready === false || state?.available === false
      ? 'temporarily_unavailable' : state?.available === true || ready === true && supported ? 'supported' : 'unobserved');
    const available = supported === false || ready === false ? false
      : state?.available ?? (ready === true && supported === true ? true : null);
    return [name, { supported: supported ?? null, available, status,
      reason: state?.reason || (status === 'unsupported' ? 'native_operation_unsupported'
        : status === 'temporarily_unavailable' ? 'native_transport_unavailable' : status === 'unobserved' ? 'native_interface_not_observed' : '') }];
  }));
}
