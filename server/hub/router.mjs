import { forwardedToolDefinitions, describeActions, fieldFeedback, hasControl, hasRead, unexpectedFields } from '../integrations/ra-mcp/compact.mjs';
import { collectClusterNodes, RESOURCE_QUERY_TIMEOUT_MS, unpackResourcePacket } from '../integrations/ra-mcp/cluster-overview.mjs';
import { allowsPeerTool, hubDigest, hubObject, hubPacket as packet, hubUnknown as unknown,
  validComputerId, validHubRequestId, validOperationId, validPeerInvocation } from './protocol.mjs';

export const hubToolDefinitions = forwardedToolDefinitions.map(tool => {
  const properties = tool.inputSchema.properties;
  return {
    ...tool,
    description: (tool.name === 'ra_read'
      ? 'Discover paired computers with list_devices or list_cluster_overview. Targeted actions require computer_id. Use operation_status with operation_id or action and client_request_id to query the original receipt. '
      : 'Choose computer_id and supply a stable operation_id or client_request_id. Use ra_read operation_status for UNKNOWN. ')
      + tool.description,
    inputSchema: { ...tool.inputSchema, properties: {
      ...properties, computer_id: { type: 'string', pattern: '^[a-f0-9]{16}$', description: 'Target from list_devices; omit for Hub-wide discovery.' },
    } },
  };
});

const actionSets = new Map(hubToolDefinitions.map(tool => [tool.name, new Set(tool.inputSchema.properties.action.enum)]));
export function createHubRouter(store, connection) {
  const deviceList = scope => store.computers().map(({ id, label }) => {
    const peer = connection(id);
    return { computer_id: id, name: label, online: Boolean(peer),
      ...(peer ? { capabilities: hasControl(scope) ? peer.capabilities : { ...peer.capabilities, ra_control: [] } } : {}) };
  });
  const dispatch = async (access, name, envelope, { authorized, signal, fromPeer = false } = {}) => {
    const reading = name === 'ra_read';
    if (!actionSets.get(name)?.has(envelope?.action)) {
      const correct_tool = name === 'ra_read' ? 'ra_control' : 'ra_read';
      const known = actionSets.has(name) && actionSets.get(correct_tool).has(envelope?.action);
      return packet({ error: 'unsupported_tool_action', ...(known && { correct_tool,
        ...(correct_tool === 'ra_control' && !hasControl(access.scope) && { required_scope: 'ra:control' }) }) });
    }
    if (!reading && !hasControl(access.scope)) return packet({ error: 'scope_required' });
    if (signal?.aborted || !authorized?.()) return packet({ error: 'authentication_required' });
    const { action, computer_id: computer, params = {} } = envelope;
    if (!hubObject(params)) return packet({ error: 'invalid_args', fields: ['params'], field_scope: 'arguments' });
    const fields = unexpectedFields(envelope, { action: true, computer_id: true, params: true });
    if (fields.length) return packet({ error: 'invalid_args', ...fieldFeedback(fields, 'arguments') });
    if (reading && action === 'list_devices' && computer === undefined) return packet({ devices: deviceList(access.scope) });
    if (reading && !fromPeer && action === 'list_cluster_overview' && computer === undefined) {
      if (!hasRead(access.scope)) return packet({ error: 'scope_required' });
      if (Object.keys(params).length) return packet({ error: 'invalid_args' });
      try {
        const nodes = await collectClusterNodes(deviceList(access.scope), async (computer_id, deadline) =>
          unpackResourcePacket(await dispatch(access, name, { action: 'get_host_resources', computer_id,
            params: { summary_only: true } }, { authorized, signal: deadline })), { authorized, signal });
        return packet({ nodes });
      } catch { return packet({ error: signal?.aborted ? 'request_cancelled' : 'authentication_required' }); }
    }
    if (reading && action === 'describe' && computer === undefined) {
      const visible = hubToolDefinitions.filter(t => t.name === 'ra_read' || hasControl(access.scope));
      const index = visible.map(t => ({ tool: t.name, actions: t.inputSchema.properties.action.enum }));
      const described = describeActions(params, hubToolDefinitions, name => index.some(t => t.actions.includes(name)), index);
      return described.isError ? described : packet({ ...described.structuredContent,
        hub_wide_actions: ['list_devices', 'list_cluster_overview', 'describe'] });
    }
    if (!validComputerId(computer) || !store.computer(computer)) return packet({ error: 'unknown_computer' });

    const client = access.device.id;
    const receiptClient = fromPeer ? 'peer:' + client : client;
    const operation = params.operation_id;
    const request = params.client_request_id;
    let prior;
    if (action === 'operation_status') {
      if (operation === undefined ? (!validHubRequestId(request) || !actionSets.get('ra_control').has(params.action))
          : (!validOperationId(operation) || request !== undefined))
        return packet({ error: 'invalid_receipt_reference' });
      prior = store.findOperation(computer, receiptClient, params.action, operation, request);
      if (!prior) return unknown(operation);
    }
    if (!reading) {
      if ((operation === undefined && request === undefined) || (operation !== undefined && !validOperationId(operation))
          || (request !== undefined && !validHubRequestId(request))) return packet({ error: 'operation_id_required' });
      prior = store.findOperation(computer, receiptClient, action, operation, request);
    }
    const peer = connection(computer);
    if (fromPeer && peer && !peer.peerInvocation) return packet({ error: 'peer_target_protocol_unsupported' });
    if (fromPeer && !reading && peer && !peer.capabilities.ra_control.length)
      return packet({ error: 'peer_target_control_unavailable' });
    if (fromPeer && !reading && peer && !peer.capabilities.ra_control.includes(action))
      return packet({ error: 'unsupported_tool_action' });
    if (!reading) {
      try {
        const canDispatch = peer && !peer.busy() && peer.capabilities[name]?.includes(action);
        const first = store.reserve(computer, receiptClient, action, operation, request, params, Boolean(canDispatch));
        if (first === false) prior = store.findOperation(computer, receiptClient, action, operation, request);
      } catch (error) {
        return packet({ error: error.message === 'operation_id_conflict' ? error.message : 'hub_journal_unavailable' });
      }
    }
    if (!peer) return prior ? unknown(operation) : packet({ error: 'device_offline' });
    if (peer.busy()) return prior ? unknown(operation) : packet({ error: 'device_busy' });
    if (!prior && !peer.capabilities[name]?.includes(action)) return packet({ error: 'unsupported_tool_action' });
    if (action === 'describe' && actionSets.get('ra_control').has(params.action)
        && (!hasControl(access.scope) || !peer.capabilities.ra_control.includes(params.action)))
      return packet({ error: 'unsupported_tool_action' });
    const frame = prior
      ? { type: 'receipt', ...(prior.op ? { operation_id: prior.op } : { action: prior.action, client_request_id: request }) }
      : { type: 'call', tool: name, arguments: { action, params } };
    if (fromPeer && !authorized()) return !reading || prior ? unknown(operation) : packet({ error: 'authentication_required' });
    let resourceSignal;
    if (action === 'get_host_resources') {
      const deadline = AbortSignal.timeout(RESOURCE_QUERY_TIMEOUT_MS);
      resourceSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    }
    const response = await peer.request(frame, { client, scope: access.scope, ...(fromPeer && { kind: 'peer' }) }, 'invoke', resourceSignal);
    if (!authorized()) return !reading || prior ? unknown(operation) : packet({ error: 'authentication_required' });
    if (action === 'get_host_resources' && !response)
      return packet({ error: connection(computer) ? 'timeout' : 'device_offline' });
    if (!response || response.state === 'UNKNOWN' || response.error === 'operation_not_found')
      return fromPeer || !reading || prior ? unknown(operation) : packet({ error: 'device_disconnected' });
    return response.result ?? packet({ error: 'device_request_rejected' });
  };
  const dispatchPeer = (source, invocation, connected) => {
    if (!validPeerInvocation(invocation) || invocation.computer_id === source.id)
      return packet({ error: 'invalid_peer_invocation' });
    const { computer_id, tool, action, params } = invocation;
    const scope = store.peerGrant(source.id, computer_id)?.scope;
    if (!scope) return packet({ error: 'peer_grant_required' });
    if (!allowsPeerTool(scope, tool)) return packet({ error: 'scope_required' });
    const authorized = () => connected() && store.peerGrant(source.id, computer_id)?.scope === scope;
    // Re-enrolling the same computer ID with a different key starts a new receipt namespace.
    const client = hubDigest(JSON.stringify(['ra-hub-peer-v1', source.id, source.key])).slice(0, 32);
    return dispatch({ device: { id: client }, scope }, tool, { computer_id, action, params }, { authorized, fromPeer: true });
  };
  return { deviceList, dispatch, dispatchPeer };
}
