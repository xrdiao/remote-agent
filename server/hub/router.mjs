import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { hubToolDefinitions, describeActions, delegatedWrite, fieldFeedback, forwardedParameterFailure, hasControl, hasRead, isReceiptAction, needsPathIdentity, unexpectedFields } from '../integrations/ra-mcp/compact.mjs';
import { declaredSessionAddress, needsSessionWindow } from '../integrations/ra-mcp/schemas.mjs';
import { collectClusterNodes, RESOURCE_QUERY_TIMEOUT_MS, unpackResourcePacket } from '../integrations/ra-mcp/cluster-overview.mjs';
import { allowsPeerTool, hubDigest, hubObject, hubPacket as packet, hubUnknown as unknown, matchRoutedSubmitReceipt, routedSubmitLookup,
  validComputerId, validHubRequestId, validOperationId, validPeerInvocation } from './protocol.mjs';

export { hubToolDefinitions };

const actionSets = new Map(hubToolDefinitions.map(tool => [tool.name, new Set(tool.inputSchema.properties.action.enum)]));

function generatedOperationId(result, action) {
  const receipt = toolPayload(result);
  if (receipt?.operation === action && validOperationId(receipt.operation_id)) return receipt.operation_id;
}

function withRecoveryTarget(result, computer_id) {
  const payload = toolPayload(result);
  const next_call = payload?.next_call;
  return next_call?.arguments ? packet({ ...payload, next_call: { ...next_call,
    arguments: { ...next_call.arguments, computer_id } } }) : result;
}
export function createHubRouter(store, connection) {
  const deviceList = scope => store.computers().map(({ id, label }) => {
    const peer = connection(id);
    return { computer_id: id, name: label, online: Boolean(peer),
      ...(peer ? { capabilities: hasControl(scope) ? peer.capabilities : { ...peer.capabilities, ra_control: [] } } : {}) };
  });
  const dispatch = async (access, name, envelope, { authorized, signal, fromPeer = false, fromComputer } = {}) => {
    const reading = name === 'ra_read';
    if (!actionSets.get(name)?.has(envelope?.action)) {
      const correct_tool = name === 'ra_read' ? 'ra_control' : 'ra_read';
      const known = actionSets.has(name) && actionSets.get(correct_tool).has(envelope?.action);
      return packet({ error: 'unsupported_tool_action', ...(known && { correct_tool,
        ...(correct_tool === 'ra_control' && !hasControl(access.scope) && { required_scope: 'ra:control' }) }) });
    }
    if (!reading && !hasControl(access.scope)) return packet({ error: 'scope_required' });
    if (signal?.aborted || !authorized?.()) return packet({ error: 'authentication_required' });
    const { action, computer_id: computer, params: input = {} } = envelope;
    let params = input;
    if (!hubObject(params)) return packet({ error: 'invalid_args', fields: ['params'], field_scope: 'arguments' });
    const fields = unexpectedFields(envelope, { action: true, computer_id: true, params: true });
    if (fields.length) return packet({ error: 'invalid_args', ...fieldFeedback(fields, 'arguments') });
    if (reading && action === 'list_devices' && computer === undefined) return packet({ devices: deviceList(access.scope) });
    if (reading && !fromPeer && action === 'list_cluster_overview' && computer === undefined) {
      if (!hasRead(access.scope)) return packet({ error: 'scope_required' });
      const invalid = forwardedParameterFailure(action, params);
      if (invalid) return invalid;
      try {
        const detail = params.detail === true;
        const nodes = await collectClusterNodes(deviceList(access.scope), async (computer_id, deadline) =>
          unpackResourcePacket(await dispatch(access, name, { action: 'get_host_resources', computer_id,
            params: detail ? { detail: true } : {} }, { authorized, signal: deadline })), { authorized, signal, detail });
        return packet({ nodes });
      } catch { return packet({ error: signal?.aborted ? 'request_cancelled' : 'authentication_required' }); }
    }
    if (reading && action === 'describe' && computer === undefined) {
      const visible = hubToolDefinitions.filter(t => t.name === 'ra_read' || hasControl(access.scope));
      return describeActions(params, hubToolDefinitions,
        name => visible.some(tool => tool.inputSchema.properties.action.enum.includes(name)),
        { hub_wide_actions: ['list_devices', 'list_cluster_overview', 'describe'] });
    }
    if (reading && action === 'list_cluster_overview') return packet({
      error: 'unsupported_peer_action', hint: 'Omit computer_id to read the Hub overview.',
    });
    if (!validComputerId(computer) || !store.computer(computer)) return packet({ error: 'unknown_computer' });

    const client = access.device.id;
    const receiptClient = fromPeer ? 'peer:' + client : client;
    const operation = params.operation_id;
    const request = params.client_request_id;
    const unconfirmed = operationId => unknown(operationId, { tool: name, action, computer_id: computer, params: input });
    const ticketLookup = action === 'operation_status' && params.receipt_ticket !== undefined;
    const isDelegated = delegatedWrite(action, params);
    if (action === 'operation_status' && (params.issue_receipt_ticket !== undefined || params.issue_cancel_ticket !== undefined || params.prepare_write !== undefined))
      return packet({ error: 'invalid_receipt_reference' });
    let prior, reservation, invalidWrite;
    if (!reading || action === 'operation_status') {
      const failure = forwardedParameterFailure(action, params);
      if (failure) {
        if (reading || isDelegated || !isReceiptAction(action) || !validHubRequestId(request))
          return withRecoveryTarget(failure, computer);
        invalidWrite = failure;
      }
      if (reading && !ticketLookup) {
        prior = store.findOperation(computer, receiptClient, params.action, operation, request);
        if (!prior) return unconfirmed(operation);
      }
    }
    const peer = connection(computer);
    if (fromPeer && peer && !peer.peerInvocation) return packet({ error: 'peer_target_protocol_unsupported' });
    if (fromPeer && !reading && peer && !peer.capabilities.ra_control.length)
      return packet({ error: 'peer_target_control_unavailable' });
    if (fromPeer && !reading && peer && !peer.capabilities.ra_control.includes(action))
      return packet({ error: 'unsupported_tool_action' });
    const actor = { client, scope: access.scope, ...(fromPeer ? { kind: 'peer', computer_id: fromComputer } : { oauth_client: access.client }) };
    let canonicalInput;
    const pathIdentity = !reading && !isDelegated && !invalidWrite && needsPathIdentity(action, params);
    if (!reading) params = declaredSessionAddress(action, params);
    const windowLookup = !reading && !isDelegated && !invalidWrite && needsSessionWindow(action, params);
    const existing = pathIdentity || windowLookup ? store.findOperation(computer, receiptClient, action, undefined, request) : undefined;
    if (existing && pathIdentity && action === 'set_session_setting' && input.window_id) {
      // MCP v2 journaled the full explicit-window request before canonical_write existed.
      const { detail, ...legacyIntent } = input;
      try { prior = store.reserve(computer, receiptClient, action, undefined, request, legacyIntent, false)?.row; }
      catch (error) { if (error.message !== 'operation_id_conflict') return packet({ error: 'hub_journal_unavailable' }); }
    }
    if (!prior && (pathIdentity || windowLookup)) {
      if (!peer || peer.busy()) return existing ? unconfirmed(existing.op) : packet({ error: peer ? 'device_busy' : 'device_offline' });
      if (!peer.capabilities[name]?.includes(action)) return packet({ error: 'unsupported_tool_action' });
      if (!peer.capabilities.canonical_write) return packet({ error: 'target_contract_refresh_required' });
      const preflight = await peer.request({ type: 'canonical_write', tool: name, arguments: { action, params } }, actor, 'invoke', signal);
      if (!authorized() || !preflight || connection(computer) !== peer)
        return existing ? unconfirmed(existing.op) : packet({ error: 'device_disconnected' });
      if (preflight.result?.isError) {
        const result = preflight.result;
        const id = generatedOperationId(result, action);
        if (id && validHubRequestId(request) && toolPayload(result)?.state === 'FAILED') {
          try {
            const rejected = store.reserve(computer, receiptClient, action, undefined, request, { rejected: input }, true);
            if (!store.bindOperation(rejected.row, id)) return unconfirmed(id);
          } catch { return unconfirmed(id); }
        }
        return withRecoveryTarget(result, computer);
      }
      if (preflight.error) return existing ? unconfirmed(existing.op) : packet({ error: preflight.error });
      canonicalInput = preflight.canonical_input;
      if (typeof canonicalInput !== 'string' || !/^[a-f0-9]{64}$/.test(canonicalInput))
        return existing ? unknown(existing.op) : packet({ error: 'target_contract_refresh_required' });
      if (windowLookup) {
        if (typeof preflight.window_id !== 'string' || !preflight.window_id || preflight.window_id.length > 2048)
          return existing ? unknown(existing.op) : packet({ error: 'target_contract_refresh_required' });
        params = { ...params, window_id: preflight.window_id };
      }
    }
    if (!reading && !prior && !isDelegated) {
      try {
        const canDispatch = peer && !peer.busy() && peer.capabilities[name]?.includes(action);
        const { detail, ...operationParams } = params;
        const intent = pathIdentity ? { canonical_input: canonicalInput } : operationParams;
        const reserved = store.reserve(computer, receiptClient, action, undefined, request, intent, Boolean(canDispatch));
        if (reserved?.fresh) reservation = reserved.row;
        else prior = reserved?.row;
      } catch (error) {
        return packet({ error: error.message === 'operation_id_conflict' ? error.message : 'hub_journal_unavailable' });
      }
    }
    if (invalidWrite && (!peer || peer.busy())) return withRecoveryTarget(invalidWrite, computer);
    if (!peer) return prior || ticketLookup || isDelegated ? unconfirmed(operation) : packet({ error: 'device_offline' });
    if (peer.busy()) return prior || ticketLookup || isDelegated ? unconfirmed(operation) : packet({ error: 'device_busy' });
    if (!prior && !peer.capabilities[name]?.includes(action)) return packet({ error: 'unsupported_tool_action' });
    if (action === 'describe' && actionSets.get('ra_control').has(params.action)
        && (!hasControl(access.scope) || !peer.capabilities.ra_control.includes(params.action)))
      return packet({ error: 'unsupported_tool_action' });
    const frame = prior
      ? { type: 'receipt', ...(prior.op ? { operation_id: prior.op } : { action: prior.action, client_request_id: request }),
        ...(params.detail !== undefined && { detail: params.detail }) }
      : { type: 'call', tool: name, arguments: { action, params }, ...(canonicalInput && { canonical_input: canonicalInput }) };
    if (fromPeer && !authorized()) return !reading || prior ? unconfirmed(operation) : packet({ error: 'authentication_required' });
    let resourceSignal;
    if (action === 'get_host_resources') {
      const deadline = AbortSignal.timeout(RESOURCE_QUERY_TIMEOUT_MS);
      resourceSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    }
    const response = await peer.request(frame, actor, 'invoke', resourceSignal);
    if (!authorized()) return !reading || prior ? unconfirmed(operation) : packet({ error: 'authentication_required' });
    if (action === 'get_host_resources' && !response)
      return packet({ error: connection(computer) ? 'timeout' : 'device_offline' });
    if (!response || response.state === 'UNKNOWN' || response.error === 'operation_not_found') {
      const invocation = { tool: name, action, computer_id: computer, params };
      const lookup = !fromPeer && routedSubmitLookup(invocation);
      if (lookup) {
        const recovered = await dispatch(access, lookup.tool, { action: lookup.action, computer_id: computer, params: lookup.params },
          { authorized, signal });
        const matched = matchRoutedSubmitReceipt(invocation, recovered);
        if (matched) return matched;
      }
      return fromPeer || !reading || prior || ticketLookup ? unconfirmed(operation) : packet({ error: 'device_disconnected' });
    }
    try {
      // Only the first call can release its own reservation. A lookup, timeout,
      // or unmarked response never proves the target stopped before its write fence.
      if (reservation && response.preflight_rejected === true && response.result?.isError === true) {
        if (!store.releaseUnapplied(reservation)) return unconfirmed(operation);
      } else {
        const journal = prior ?? reservation;
        if (journal && !journal.op) {
          const id = generatedOperationId(response.result, journal.action);
          if (id && !store.bindOperation(journal, id)) return unconfirmed(operation);
        }
      }
    } catch { return unconfirmed(operation); }
    return withRecoveryTarget(response.result, computer) ?? packet({ error: 'device_request_rejected' });
  };
  const peerScope = (source, target) => {
    if (source === target || store.peerRevoked?.(source, target)) return;
    const granted = store.peerGrant(source, target)?.scope;
    if (granted) return granted;
    const enabled = peer => peer?.peerInvocation && peer.capabilities.ra_control.length > 0;
    if (enabled(connection(source)) && enabled(connection(target))) return 'ra:read ra:control';
  };
  const dispatchPeer = (source, invocation, connected) => {
    if (!validPeerInvocation(invocation) || invocation.computer_id === source.id)
      return packet({ error: 'invalid_peer_invocation' });
    const { computer_id, tool, action, params } = invocation;
    const scope = peerScope(source.id, computer_id);
    if (!scope) return packet({ error: 'peer_grant_required' });
    if (!allowsPeerTool(scope, tool)) return packet({ error: 'scope_required' });
    const authorized = () => connected() && peerScope(source.id, computer_id) === scope;
    // Re-enrolling the same computer ID with a different key starts a new receipt namespace.
    const client = hubDigest(JSON.stringify(['ra-hub-peer-v1', source.id, source.key])).slice(0, 32);
    return dispatch({ device: { id: client }, scope }, tool, { computer_id, action, params }, { authorized, fromPeer: true, fromComputer: source.id });
  };
  return { deviceList, peerScope, dispatch, dispatchPeer };
}
