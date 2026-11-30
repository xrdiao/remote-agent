import { compactDefinitions, hasControl } from '../integrations/ra-mcp/compact.mjs';
import { isDesktopAction, validComputerId, validHubRequestId, validOperationId } from './protocol.mjs';

export const hubToolDefinitions = compactDefinitions.map(tool => {
  const properties = tool.inputSchema.properties;
  return {
    ...tool,
    description: (tool.name === 'ra_read'
      ? 'List paired computers with list_devices. Other actions require computer_id. Use operation_status with operation_id or action and client_request_id to query the original receipt. '
      : 'Choose computer_id and supply a stable operation_id or client_request_id. Use ra_read operation_status for UNKNOWN. ')
      + tool.description,
    inputSchema: { ...tool.inputSchema, properties: {
      ...properties, computer_id: { type: 'string', pattern: '^[a-f0-9]{16}$' },
      action: { ...properties.action, enum: properties.action.enum.filter(isDesktopAction) },
    } },
  };
});

const actionSets = new Map(hubToolDefinitions.map(tool => [tool.name, new Set(tool.inputSchema.properties.action.enum)]));
const obj = value => value && typeof value === 'object' && !Array.isArray(value);
const packet = value => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  ...(value.error ? { isError: true, structuredContent: value } : {}),
});
const unknown = operation_id => packet({ state: 'UNKNOWN', error: 'operation_receipt_unconfirmed', ...(operation_id ? { operation_id } : {}) });

export function createHubRouter(store, connection) {
  const clientFor = access => access.device.id;
  const deviceList = scope => store.computers().map(({ id, label }) => {
    const peer = connection(id);
    return { computer_id: id, name: label, online: Boolean(peer),
      ...(peer ? { capabilities: hasControl(scope) ? peer.capabilities : { ...peer.capabilities, ra_control: [] } } : {}) };
  });
  const dispatch = async (access, name, envelope, { authorized, signal } = {}) => {
    const reading = name === 'ra_read';
    if (!actionSets.get(name)?.has(envelope?.action)) return packet({ error: 'unsupported_tool_action' });
    if (!reading && !hasControl(access.scope)) return packet({ error: 'scope_required' });
    if (signal?.aborted || !authorized?.()) return packet({ error: 'authentication_required' });
    const { action, computer_id: computer, params = {} } = envelope;
    if (!obj(params) || Object.keys(envelope).some(key => !['action', 'computer_id', 'params'].includes(key)))
      return packet({ error: 'invalid_args' });
    if (reading && action === 'list_devices' && computer === undefined) return packet({ devices: deviceList(access.scope) });
    if (reading && action === 'describe' && computer === undefined)
      return packet({ actions: hubToolDefinitions.filter(t => t.name === 'ra_read' || hasControl(access.scope))
        .map(t => ({ tool: t.name, actions: t.inputSchema.properties.action.enum })) });
    if (!validComputerId(computer) || !store.computer(computer)) return packet({ error: 'unknown_computer' });

    const client = clientFor(access);
    const operation = params.operation_id;
    const request = params.client_request_id;
    let prior;
    if (action === 'operation_status') {
      if (operation === undefined ? (!validHubRequestId(request) || !actionSets.get('ra_control').has(params.action))
          : (!validOperationId(operation) || request !== undefined))
        return packet({ error: 'invalid_receipt_reference' });
      prior = store.findOperation(computer, client, params.action, operation, request);
      if (!prior) return unknown(operation);
    }
    if (!reading) {
      if ((operation === undefined && request === undefined) || (operation !== undefined && !validOperationId(operation))
          || (request !== undefined && !validHubRequestId(request))) return packet({ error: 'operation_id_required' });
      prior = store.findOperation(computer, client, action, operation, request);
    }
    const peer = connection(computer);
    if (!reading) {
      try {
        const canDispatch = peer && !peer.busy() && peer.capabilities[name]?.includes(action);
        const first = store.reserve(computer, client, action, operation, request, params, Boolean(canDispatch));
        if (first === false) prior = store.findOperation(computer, client, action, operation, request);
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
    const response = await peer.request(frame, { client, scope: access.scope });
    if (!authorized()) return !reading || prior ? unknown(operation) : packet({ error: 'authentication_required' });
    if (!response || response.state === 'UNKNOWN' || response.error === 'operation_not_found')
      return !reading || prior ? unknown(operation) : packet({ error: 'device_disconnected' });
    return response.result ?? packet({ error: 'device_request_rejected' });
  };
  return { deviceList, dispatch };
}
