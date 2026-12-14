import { TASK_TERMINALS } from '../integrations/ra-mcp/events.mjs';
import { retiredAction, pendingCallback, callbackDelivery } from '../integrations/ra-mcp/action-guidance.mjs';
import { expandSessionId } from '../integrations/ra-mcp/session-id.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { recentFeedbackContext, rememberFeedbackContext } from '../core/mcp.mjs';
import { FUSION_STATUS_WAIT_MS } from '../fusion/contract.mjs';
import { hubToolDefinitions as relayForwardingDefinitions, describeActions, delegatedWrite, fieldFeedback, forwardedParameterFailure, hasControl, hasRead, isReceiptAction, needsPathIdentity, unexpectedFields } from '../integrations/ra-mcp/compact.mjs';
import { declaredSessionAddress, needsSessionWindow } from '../integrations/ra-mcp/schemas.mjs';
import { RESOURCE_QUERY_TIMEOUT_MS } from '../integrations/ra-mcp/cluster-overview.mjs';
import { hubDigest, hubObject, hubPacket as packet, hubUnknown as unknown, matchRoutedSubmitReceipt, routedSubmitLookup,
  validComputerId, validHubRequestId, validOperationId, validPeerInvocation } from './protocol.mjs';

import { randomUUID } from 'node:crypto';
import { accessView, evaluateAccess } from './access.mjs';
import { createHubEventBus } from './events.mjs';
import { createAgentMailboxDispatch, mailboxContracts, mailboxEvent } from './agent-mailbox.mjs';
import { observeMcpServerBuild } from '../integrations/ra-mcp/protocol.mjs';
import { channelNoticeContracts, channelNoticeEvent, dispatchChannelNotice } from './channel-notices.mjs';
import { createHubAuthorityPolicy, capScope } from './authority.mjs';
import { filterNodeViews, hubNativeAction, hubNativeReads as nativeReads, hubNativeWrites as nativeWrites, hubNativeParameterFailure, readOnlyNodeView } from './action-registry.mjs';

const INLINE_RECEIPT_LOOKUP_MS = 1000;

const normalizeCursor = value => typeof value === 'string' && /^[0-9]{1,16}$/.test(value) ? Number(value) : value;
const stableOrder = value => Array.isArray(value) ? value.map(stableOrder) : hubObject(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stableOrder(value[key])])) : value;


export const hubToolDefinitions = relayForwardingDefinitions.map(tool => {
  const reading = tool.name === 'ra_read';
  const { properties } = tool.inputSchema;
  const nativeHelp = reading
    ? ' Hub pull_events(id,cursor?,wait_ms?). With agent_id+session_key use read_inbox(after_cursor?,wait_ms?).'
    : ' Hub update_event_subscription(op=subscribe,task_id,replay=retained). With agent_id+session_key use send_agent_message(body,to_agent_id or reply_to_message_id).';
  return { ...tool, description: tool.description + nativeHelp, inputSchema: { ...tool.inputSchema, properties: {
    ...properties, action: { type: 'string',
      enum: [...properties.action.enum.filter(action => !['list_cluster_overview', 'list_nodes'].includes(action)),
        ...(reading ? nativeReads : nativeWrites)] },
  } } };
});

const actionSets = new Map(hubToolDefinitions.map(tool => [tool.name, new Set(tool.inputSchema.properties.action.enum)]));

function generatedOperationId(result, action) {
  const receipt = toolPayload(result);
  if (receipt?.operation === action && validOperationId(receipt.operation_id)) return receipt.operation_id;
}

function boundedObservation(action, params) {
  if (action !== 'fusion_status' || !Number.isSafeInteger(params?.wait_ms) || params.wait_ms <= FUSION_STATUS_WAIT_MS)
    return params;
  return { ...params, wait_ms: FUSION_STATUS_WAIT_MS };
}

function withRecoveryTarget(result, computer_id) {
  const payload = toolPayload(result);
  const body = payload?.next_call ? payload : payload?.result;
  const request = body?.next_call?.arguments;
  if (!request) return result;
  const params = boundedObservation(request.action, request.params);
  const next = { ...body, next_call: { ...body.next_call,
    arguments: { ...request, ...(params !== request.params && { params }), target: computer_id } } };
  return packet(body === payload ? next : { ...payload, result: next });
}
export function createHubRouter(store, connection, changed = () => {}, authorityOptions = {}) {
  const authority = createHubAuthorityPolicy(store,connection,authorityOptions);
  const control=store.controlState;
  const events = createHubEventBus({journal:control});
  const dispatchAgentMailbox = createAgentMailboxDispatch(store, authorityOptions.mailboxChanged);
  const liveNode = (node, peer = connection(node?.id)) => node && ({ ...node, online: Boolean(peer) });
  const indexTasks = (tasks, computer) => {
    const ids = [...new Set(tasks.filter(id => typeof id === 'string' && id && id.length <= 256))];
    if (ids.length) return store.indexSnapshotTasks(ids, computer);
  };
  const nodePrincipal = { role: 'node_agent', scope: 'control' };
  const nodeAccess = (actor, node, required, { historical = false, sourceKey } = {}) =>
    sourceKey && node && sourceKey !== hubDigest(node.public) ? 'unknown_target' :
      evaluateAccess(actor, historical && node ? { ...node, online: true } : liveNode(node), required,
      actor.role === 'node_agent' ? store.computer(actor.source) : undefined);
  const accessFor = access => {
    if (!hasRead(access.scope)) return;
    const principal = access.source
      ? { ...nodePrincipal, id: access.device.id, source: access.source }
      : store.principal(access.device.id);
    if (principal) return { ...principal, scope: hasControl(access.scope) ? principal.scope : 'read' };
  };
  const receiptOwner = actor => actor?.role === 'node_agent' ? 'peer:' + actor.id : actor?.id;
  const nodeVisible = (actor, node) => {
    const denied = nodeAccess(actor, node, 'read');
    return !denied || ['target_offline', 'node_inbound_disabled'].includes(denied) &&
      !evaluateAccess(actor, { ...node, online: true, inbound: 'read' }, 'read', store.computer(actor.source));
  };
  const nodeViews = (actor, detail = false, candidates = store.computers(), visible = node => nodeVisible(actor, node)) => {
    const visibleNodes = detail && actor.role !== 'owner' ? store.computers().filter(visible) : undefined;
    return candidates.filter(visible).map(node => {
      const peer = connection(node.id);
      const access = accessView(actor, liveNode(node, peer), store.computer(actor.source));
      const sample = access.effective_access === 'none' ? undefined : peer?.snapshot;
      const snapshot = sample && (!sample.observed_at || Date.now() - sample.observed_at <= 120000) ? sample : {};
      const view = { alias: node.alias, computer_id: node.id, online: Boolean(peer),
        ...access,
        platform: node.platform, ...(access.effective_access !== 'none' && {
          root: node.root, ...(peer?.build && { build: peer.build }),
        }),
        tags: node.tags, ready_apps: snapshot.agents?.filter(agent => agent.ready !== false).map(agent => agent.app) ?? [],
        ...(sample?.observed_at && { observed_at: sample.observed_at }),
        capability_state: snapshot.observed_at ? 'observed' : 'unknown',
        ...(snapshot.agents && { applications: snapshot.agents }),
        active_tasks: snapshot.active_tasks ?? 0, waiting_approvals: snapshot.waiting_approvals ?? 0,
        ...(access.effective_access === 'control' && peer?.capabilities.feedback_maintainer && { feedback_maintainer: true }),
        ...(detail && { hardware: snapshot.hardware, agents: snapshot.agents, inbound: node.inbound,
          can_control_peers: node.can_control_peers,
          peer_targets: visibleNodes ? visibleNodes.filter(candidate => !evaluateAccess(nodePrincipal,
            { ...candidate, online: true, inbound: 'read' }, 'read', { ...node, can_control_peers: true }))
            .map(candidate => candidate.id) : node.peer_targets,
          supported_actions: access.effective_access === 'none' ? undefined : peer?.capabilities, relay_version: node.relay_version, last_seen_at: peer?.lastSeenAt ?? node.last_seen_at, latency_ms: peer?.latency }),
      };
      return access.effective_access === 'read' ? readOnlyNodeView(view) : view;
    });
  };
  const targetFailure = (actor, error, computer) => {
    const codes = {
      unknown_target: 'Choose a known node alias or ID.',
      target_offline: 'Wait for this node to reconnect, or choose an online node.',
      node_inbound_disabled: 'An owner can enable inbound access for this node.',
      node_inbound_read_only: 'An owner can set this node’s inbound permission to control.',
      node_peer_control_disabled: 'An owner can enable peer control on the source node.',
      principal_target_not_allowed: 'An owner can add this target to the caller’s target selectors.',
      principal_scope_read_only: 'The Hub owner must grant this principal control scope, or use an already authorized principal.',
    };
    const online = error === 'target_offline';
    if (online && computer) return packet({ error, hint: 'Wait for the original target to reconnect.',
      next_call: { name: 'ra_read', arguments: { action: 'list_nodes', target: computer } } });
    if (!online && error !== 'unknown_target') return packet({ error, hint: codes[error] });
    return packet({ error, hint: codes[error], next_call: { name: 'ra_read', arguments: { action: 'list_nodes',
      ...(online && { params: { online: true } }) } },
      candidates: nodeViews(actor).filter(row => !online || row.online)
        .map(({ alias, computer_id }) => ({ alias, computer_id })),
    });
  };
  const deviceList = scope => store.computers().map(({ id, label }) => {
    const peer = connection(id);
    return { computer_id: id, name: label, online: Boolean(peer),
      ...(peer ? { capabilities: hasControl(scope) ? peer.capabilities : { ...peer.capabilities, ra_control: [] },
        ...(peer.build && { server_build: peer.build }) } : {}) };
  });
  const dispatch = async (access, name, envelope, { authorized, signal, fromPeer = false, fromComputer, fromKey, peerSubject } = {}) => {
    const started = performance.now();
    const reading = name === 'ra_read';
    if (!actionSets.get(name)?.has(envelope?.action)) {
      const correct_tool = name === 'ra_read' ? 'ra_control' : 'ra_read';
      const known = actionSets.has(name) && actionSets.get(correct_tool).has(envelope?.action);
      return packet({ error: 'unsupported_tool_action', ...(known && { correct_tool,
        ...(correct_tool === 'ra_control' && !hasControl(access.scope) && { required_scope: 'ra:control' }) }) });
    }
    if (reading && !hasRead(access.scope)) return packet({ error: 'scope_required', required_scope: 'ra:read' });
    if (!reading && !hasControl(access.scope)) return packet({ error: 'scope_required', required_scope: 'ra:control',
      hint: 'Use an existing control authorization or ask the owner to grant ra:control.' });
    if (signal?.aborted || !authorized?.()) return packet({ error: 'authentication_required' });
    const { action, computer_id: computer, params: input = {} } = envelope;
    if (!hubObject(input)) return packet({ error: 'invalid_args', fields: ['params'], field_scope: 'arguments' });
    let params = boundedObservation(action, input);
    const fields = unexpectedFields(envelope, { action: true, computer_id: true, params: true });
    if (fields.length) return packet({ error: 'invalid_args', ...fieldFeedback(fields, 'arguments') });
    const actorPolicy = accessFor(access);
    if (!actorPolicy) return packet({ error: 'authentication_required' });
    const describesWrite = action === 'describe' && actionSets.get('ra_control').has(params.action);
    const required = reading && !describesWrite ? 'read' : 'control';
    const targetNode = store.computer(computer);
    const subject = peerSubject ?? authority.subjectFor(access);
    const policyOptions = fromPeer ? { source: fromComputer, sourceKey: fromKey, live: true } : {};
    const denied = authority.check(subject, computer, required, policyOptions);
    if (denied || !targetNode) return targetFailure(actorPolicy, denied ?? 'unknown_target', computer);
    const targetKey = hubDigest(targetNode.public);
    const originalAuthorization = authorized;
    const currentDenial = () => !originalAuthorization() || signal?.aborted ? 'authentication_required'
      : authority.check(subject, computer, required, policyOptions);
    authorized = () => !currentDenial();
    if (!reading && !validHubRequestId(params.client_request_id))
      return packet({ error: 'invalid_args', fields: ['client_request_id'], hint: 'Supply a stable client_request_id in params.' });

    // A delegated OAuth subject keeps the direct-call namespace. Only a
    // node-local actor uses a separate peer principal. Route is not identity.
    const client = subject.kind === 'principal' ? subject.id : access.device.id;
    const caller = subject.kind === 'node' ? 'peer:' + client : client;
    let receiptClient = caller;
    const operation = params.operation_id;
    const request = params.client_request_id;
    const isDelegated = delegatedWrite(action, params);
    if (!reading) {
      const routes = await store.routeReceipt(caller, action, undefined, request);
      if (routes.some(row => row.computer_id !== computer)) return packet({ error: 'operation_id_conflict' });
      if (!isDelegated && routes.some(row => row.ticket_required))
        return packet({ error: 'invalid_receipt_reference', hint: 'Use the original receipt_ticket to recover this write.' });
    }

    const unconfirmed = operationId => {
      const result = unknown(operationId, { tool: name, action, computer_id: computer, params: input });
      const value = toolPayload(result);
      const ticket = params.receipt_ticket ?? value.next_call?.arguments?.params?.receipt_ticket;
      const reference = ticket ? { receipt_ticket: ticket } : isDelegated ? undefined
        : validOperationId(operationId) ? { operation_id: operationId }
        : validHubRequestId(request) ? { action: action === 'operation_status' ? params.action : action, client_request_id: request } : undefined;
      return withRecoveryTarget(packet({ ...value,
        ...(reference && { next_call: { name: 'ra_read', arguments: { action: 'operation_status', params: reference } } }),
        hint: isDelegated && !reference ? 'Query operation_status with the receipt_ticket issued for this write.'
          : 'Check the original receipt using the supplied next_call. Never resubmit this write while its outcome is unknown.' }), computer);
    };
    const authorizationFailure = (afterDispatch = false) => {
      const error = currentDenial();
      if (!error) return;
      if (error === 'target_offline' && !reading) return unconfirmed(operation);
      const failure = targetFailure(actorPolicy, error, computer);
      if (reading || !afterDispatch) return failure;
      const denial = toolPayload(failure);
      return packet({ ...denial, hint: [denial.hint, 'Keep the original request ID. The write may have reached its target.']
        .filter(Boolean).join(' ') });
    };
    const listNodeNextCall = () => ({ name: 'ra_read', arguments: { action: 'list_nodes', target: computer } });
    const forwardingFailure = (error, hint) => packet({ error, hint, next_call: listNodeNextCall() });
    const journalFailure = () => packet({ error: 'hub_journal_unavailable',
      hint: 'The Hub receipt journal is temporarily unavailable. Keep the original client_request_id; do not create a new write identity. Check the original receipt before deciding whether the write may be retried.',
      ...(validHubRequestId(request) && { next_call: { name: 'ra_read', arguments: {
        action: 'operation_status', target: computer, params: { action, client_request_id: request },
      } } }) });
    const ticketLookup = action === 'operation_status' && params.receipt_ticket !== undefined;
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
        prior = await store.findOperation(computer, receiptClient, params.action, operation, request);
        // The Core receipt remains authoritative even if the Hub routing cache
        // expired or the index was never populated. An explicit target permits lookup.

      }
    }
    const notApplied = row => packet({ operation: row.action, state: 'FAILED', error: 'write_not_dispatched',
      preflight_rejected: true, hint: 'The original write was confirmed unapplied. An explicit retry must use the same target, input and client_request_id.' });
    if (prior?.target_key && prior.target_key !== targetKey) return unconfirmed(prior.op);
    if (reading && prior?.unapplied === 1) return notApplied(prior);
    const peer = connection(computer);
    if (fromPeer && peer && !peer.peerInvocation) return packet({ error: 'peer_target_protocol_unsupported' });
    if (fromPeer && !reading && peer && !peer.capabilities.ra_control.length)
      return packet({ error: 'peer_target_control_unavailable' });
    if (fromPeer && !reading && peer && !peer.capabilities.ra_control.includes(action))
      return packet({ error: 'unsupported_tool_action' });
    const effectiveScope = authority.check(subject,computer,'control',policyOptions) ? 'ra:read' : capScope(access.scope,subject.scope);
    const actor = { client, scope: effectiveScope, authority: authority.issue(subject,computer,effectiveScope,policyOptions),
      event_owner: receiptClient, subject_kind: subject.kind,
      ...(action === 'feedback' && { feedback_context: recentFeedbackContext(access.device.id, receiptClient) }), ...(fromPeer ? {kind:'peer',computer_id:fromComputer} : {oauth_client:access.client}) };
    let canonicalInput, ticketIntent;
    if (isDelegated) {
      if (!peer || peer.busy() || !authorized()) return unconfirmed(operation);
      const preflight = await peer.request({ type: 'ticket_fence', tool: name, arguments: { action, params } }, actor);
      if (!preflight || !authorized()) return unconfirmed(operation);
      const identity = toolPayload(preflight.result);
      if (identity?.error) return preflight.result;
      if (!/^[a-f0-9]{64}$/.test(identity?.ticket_owner ?? '') || !/^[a-f0-9]{64}$/.test(identity?.ticket_intent ?? ''))
        return forwardingFailure('target_contract_refresh_required', 'Update or reconnect the target Relay to validate the original ticket identity.');
      receiptClient = 'ticket:' + identity.ticket_owner;
      ticketIntent = identity.ticket_intent;
    }
    const pathIdentity = !reading && !isDelegated && !invalidWrite && needsPathIdentity(action, params);
    if (!reading) params = declaredSessionAddress(action, params);
    const windowLookup = !reading && !isDelegated && !invalidWrite && needsSessionWindow(action, params);
    const existing = pathIdentity || windowLookup ? await store.findOperation(computer, receiptClient, action, undefined, request) : undefined;
    if (existing && pathIdentity && action === 'set_session_setting' && input.window_id) {
      // MCP v2 journaled the full explicit-window request before canonical_write existed.
      const { detail, ...legacyIntent } = input;
      try { prior = (await store.reserve(computer, receiptClient, action, undefined, request, legacyIntent, false, targetKey))?.row; }
      catch (error) { if (error.message !== 'operation_id_conflict') return journalFailure(); }
    }
    if (!prior && (pathIdentity || windowLookup)) {
      if (!peer || peer.busy()) return existing ? unconfirmed(existing.op) : forwardingFailure(peer ? 'device_busy' : 'device_offline', peer ? 'The target node is at its request limit. Wait for capacity, then retry with the same client_request_id.' : 'The target node is offline. Wait for it to reconnect, then inspect its current status before retrying.');
      if (!peer.capabilities[name]?.includes(action)) return packet({ error: 'unsupported_tool_action' });
      if (!peer.capabilities.canonical_write) return existing ? unconfirmed(existing.op) : forwardingFailure('target_contract_refresh_required', 'The target has not advertised the canonical-write contract. Refresh its Hub node details and update/reconnect the target Relay before retrying with the same request identity.');
      const preflight = await peer.request({ type: 'canonical_write', tool: name, arguments: { action, params } }, actor, 'invoke', signal);
      if (!authorized() || !preflight || connection(computer) !== peer) {
        if (existing) return unconfirmed(existing.op);
        const disconnected = connection(computer) !== peer;
        const error = disconnected ? 'device_disconnected' : currentDenial() ?? 'preflight_unconfirmed';
        return packet({ error, preflight_rejected: true,
          diagnostic: { stage: 'canonical_preflight', cause: disconnected ? 'connection_changed' : error },
          hint: 'The execution request never reached the target. Keep the same client_request_id if retrying after reconnecting and checking the original receipt.',
          next_call: { name: 'ra_read', arguments: { action: 'operation_status', target: computer,
            params: { action, client_request_id: request } } } });
      }
      if (preflight.result?.isError) {
        const result = preflight.result;
        const id = generatedOperationId(result, action);
        if (id && validHubRequestId(request) && toolPayload(result)?.state === 'FAILED') {
          try {
            const rejected = await store.reserve(computer, receiptClient, action, undefined, request, { rejected: input }, true, targetKey);
            if (!await store.bindOperation(rejected.row, id)) return unconfirmed(id);
          } catch { return unconfirmed(id); }
        }
        return withRecoveryTarget(result, computer);
      }
      if (preflight.error) return existing ? unconfirmed(existing.op) : packet({ error: preflight.error });
      canonicalInput = preflight.canonical_input;
      if (typeof canonicalInput !== 'string' || !/^[a-f0-9]{64}$/.test(canonicalInput))
        return existing ? unconfirmed(existing.op) : forwardingFailure('target_contract_refresh_required', 'The target returned an invalid canonical-write contract. Refresh its Hub node details and update/reconnect the target Relay.');
      if (windowLookup) {
        if (typeof preflight.window_id !== 'string' || !preflight.window_id || preflight.window_id.length > 2048)
          return existing ? unconfirmed(existing.op) : forwardingFailure('target_contract_refresh_required', 'The target returned an invalid session binding. Refresh its Hub node details and update/reconnect the target Relay.');
        params = { ...params, window_id: preflight.window_id };
      }
    }
    if (!reading && !prior) {
      try {
        const canDispatch = peer && !peer.busy() && peer.capabilities[name]?.includes(action);
        const { detail, ...operationParams } = params;
        const intent = isDelegated ? { ticket_intent: ticketIntent }
          : pathIdentity ? { canonical_input: canonicalInput } : operationParams;
        const reserved = await store.reserve(computer, receiptClient, action, undefined, request, intent,
          Boolean(canDispatch), targetKey, isDelegated ? caller : undefined);
        if (reserved?.fresh) reservation = reserved.row;
        else prior = reserved?.row;
      } catch (error) {
        return ['operation_id_conflict','invalid_receipt_reference'].includes(error.message)
          ? packet({ error: error.message }) : journalFailure();
      }
    }
    if (reservation && (connection(computer) !== peer || peer.busy() || !authorized())) {
      try { if (await store.markUnapplied(reservation)) return notApplied(reservation); }
      catch {}
      return unconfirmed(operation);
    }
    if (invalidWrite && (!peer || peer.busy())) return withRecoveryTarget(invalidWrite, computer);
    if (prior?.unapplied === 1) return notApplied(prior);
    if (!peer) return prior || reservation || ticketLookup || isDelegated ? unconfirmed(operation) : forwardingFailure('device_offline', 'The target node is offline. Check list_nodes and retry only after it reconnects.');
    // Wait for the original dispatch, then only read the receipt if this
    // caller requested a different projection. Ticketed writes stay separate.
    const joined = !reading && prior && !prior.op && !isDelegated
      ? peer.joinWrite?.(prior, signal) : undefined;
    if (!joined && peer.busy()) return prior || reservation || ticketLookup || isDelegated ? unconfirmed(operation) : forwardingFailure('device_busy', 'The target node is at its request limit. Check list_nodes and retry later with the same client_request_id.');
    if (!prior && !peer.capabilities[name]?.includes(action) ||
        describesWrite && !peer.capabilities.ra_control.includes(params.action))
      return packet({ error: 'unsupported_tool_action', hint: 'The selected Relay does not support this action.' });
    const frame = prior && isDelegated ? { type: 'ticket_receipt', tool: name, arguments: { action, params } } : prior
      ? { type: 'receipt', ...(prior.op ? { operation_id: prior.op } : { action: prior.action, client_request_id: request }),
        ...(params.detail !== undefined && { detail: params.detail }),
        ...(reading && params.if_version !== undefined && { if_version: params.if_version }),
        ...(reading && params.wait_ms !== undefined && { wait_ms: params.wait_ms }) }
      : { type: 'call', tool: name, arguments: { action, params }, ...(canonicalInput && { canonical_input: canonicalInput }) };
    const beforeSend = authorizationFailure();
    if (beforeSend) return beforeSend;
    let resourceSignal;
    if (action === 'get_host_resources') {
      const deadline = AbortSignal.timeout(RESOURCE_QUERY_TIMEOUT_MS);
      resourceSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    }
    let response;
    const forwardingStarted = performance.now();
    if (joined) {
      const original = await joined.response;
      const deniedAfterWait = authorizationFailure(true);
      if (deniedAfterWait) return deniedAfterWait;
      if (connection(computer) !== peer) return unconfirmed(operation);
      if (original && joined.detail === (params.detail === true) && generatedOperationId(original.result, action)) {
        response = original;
      } else if (original && !peer.busy()) {
        response = await peer.request(frame, actor, 'invoke', signal);
      }
    } else {
      response = await peer.request(frame, actor, 'invoke', resourceSignal ?? (reading ? signal : undefined),
        !isDelegated ? reservation : undefined);
    }
    const forwardingMs = Math.round(performance.now() - forwardingStarted);
    const deniedAfterDispatch = authorizationFailure(true);
    if (deniedAfterDispatch) return deniedAfterDispatch;
    if (!response && !reading && !fromPeer && !isDelegated && (reservation || joined) &&
        connection(computer) === peer && !peer.busy()) {
      // The direct caller can use a durable target receipt if its reply was
      // lost. Paired Relay invocations retain their caller-side recovery.
      const deadline = AbortSignal.timeout(INLINE_RECEIPT_LOOKUP_MS);
      const lookupSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const recovered = await peer.request({ type: 'receipt', action, client_request_id: request,
        ...(params.detail !== undefined && { detail: params.detail }) }, actor, 'invoke', lookupSignal);
      const deniedAfterLookup = authorizationFailure(true);
      if (deniedAfterLookup) return deniedAfterLookup;
      if (generatedOperationId(recovered?.result, action)) response = recovered;
    }
    if (action === 'get_host_resources' && !response)
      return connection(computer) ? packet({ error: 'timeout', hint: 'The target did not answer before the resource-query deadline. Retry this read or inspect the node status.', next_call: listNodeNextCall() }) : forwardingFailure('device_offline', 'The target disconnected during the resource query; inspect list_nodes before retrying.');
    if (!response || response.state === 'UNKNOWN' || response.error === 'operation_not_found') {
      const invocation = { tool: name, action, computer_id: computer, params };
      const lookup = !fromPeer && routedSubmitLookup(invocation);
      if (lookup) {
        const recovered = await dispatch(access, lookup.tool, { action: lookup.action, computer_id: computer, params: lookup.params },
          { authorized, signal });
        const matched = matchRoutedSubmitReceipt(invocation, recovered);
        if (matched) {
          const recoveredId = generatedOperationId(matched, action);
          try {
            if (reservation && recoveredId &&
                !await store.bindOperation(reservation, recoveredId, toolPayload(matched)?.task_id)) return unconfirmed(recoveredId);
          } catch { return unconfirmed(recoveredId); }
          return matched;
        }
      }
      return !reading || prior || reservation || ticketLookup ? unconfirmed(operation) : forwardingFailure('device_disconnected', 'The target connection closed before the read completed. Refresh node status, then retry the read.');
    }
    let unapplied = false;
    try {
      // Only a dispatch's own generation can be proven unapplied.
      const journal = prior ?? reservation;
      if (journal && !journal.op) {
        const id = generatedOperationId(response.result, journal.action);
        if (id) {
          const body = toolPayload(response.result);
          const reference = body?.task_id ?? (action === 'fusion_submit' ? body?.result?.work_id : undefined);
          if (!await store.bindOperation(journal, id, reference)) return unconfirmed(operation);
        } else if (reservation && response.preflight_rejected === true && response.result?.isError === true) {
          if (!await store.markUnapplied(reservation)) return unconfirmed(operation);
          unapplied = true;
        }
      }
    } catch { return unconfirmed(operation); }
    const result = toolPayload(response.result);
    const submission = (action === 'fusion_submit' || action === 'operation_status' && result?.operation === 'fusion_submit')
      && result?.state === 'SUCCEEDED' ? result.result : undefined;
    const fusion = action === 'fusion_status' ? result : submission;
    const works = Array.isArray(fusion?.works) ? fusion.works : [];
    const runs = Array.isArray(fusion?.runs) ? fusion.runs : [];
    const workId = submission?.work_id ?? (params.work_id && works.find(row => row?.id === params.work_id)?.id);
    const indexed = [result?.task_id, ...(Array.isArray(result?.tasks) ? result.tasks.map(task => task?.task_id) : []),
      ...[fusion?.work_id, fusion?.run_id, ...runs.map(run => run?.run_id), ...works.map(row => row?.id)].filter(validOperationId)];
    void Promise.resolve().then(() => indexTasks(indexed, computer)).catch(() => {});
    const deniedAfterJournal = authorizationFailure(true);
    if (deniedAfterJournal) return deniedAfterJournal;
    if (unapplied) return withRecoveryTarget(packet({ ...result, state: 'FAILED', preflight_rejected: true }), computer);
    let projected = response.result;
    if (!fromPeer && ['submit_task', 'retry_task'].includes(action === 'operation_status' ? result?.operation : action)
        && result?.task_id && !result.unchanged)
      projected = packet({ ...result, ...pendingCallback, terminal_subscription: {
        events: TASK_TERMINALS, params: { target: computer, task_id: result.task_id, replay: 'retained' },
      } });
    if (validOperationId(workId) && validOperationId(fusion?.run_id)) projected = packet({ ...result,
      ...pendingCallback,
      ...(!result.next_call && !result.result?.next_call && { next_call: { name: 'ra_read', arguments: {
        action: 'fusion_status', params: { work_id: workId, wait_ms: FUSION_STATUS_WAIT_MS } } } }),
      main_terminal_subscription: { event: 'fusion.main_terminal',
        params: { target: computer, task_id: workId, run_id: fusion.run_id, replay: 'retained' },
        run_in_current_thread: true },
    });
    if (action === 'run_command' && params.detail === true && result?.result) projected = packet({ ...result,
      hub_timing: { dispatch_ms: Math.round(performance.now() - started), initial_forwarding_ms: forwardingMs },
    });
    return withRecoveryTarget(projected, computer) ?? packet({ error: response.error || 'device_request_rejected',
      hint: 'Check the selected node’s availability and supported actions.' });
  };
  const peerScope = (source, target, snapshot) => {
    const actor = { ...nodePrincipal, source };
    const node = snapshot ? snapshot.get(target) : store.computer(target);
    const sourceNode = snapshot ? snapshot.get(source) : store.computer(source);
    if (!node || evaluateAccess(actor, { ...node, online: true }, 'read', sourceNode)) return;
    return evaluateAccess(actor, { ...node, online: true }, 'control', sourceNode) ? 'ra:read' : 'ra:read ra:control';
  };
  const dispatchPeer = async (source, invocation, connected, signal) => {
    if (!validPeerInvocation(invocation) || invocation.computer_id === source.id)
      return packet({ error: 'invalid_peer_invocation' });
    const {computer_id,tool,action,params,delegation,local_actor,task_scope}=invocation;
    const scope=task_scope??'ra:read';
    const subject=delegation ? authority.delegated(delegation,source,scope) : authority.nodeSubject(source,scope,local_actor);
    if(!subject)return packet({error:'authentication_required',hint:'The delegated Hub authority is invalid or revoked.'});
    const client=hubDigest(JSON.stringify(['ra-hub-peer-v3',source.id,source.key,subject.id,subject.client??local_actor??null])).slice(0,32);
    if (action === 'list_nodes' && tool === 'ra_read') {
      if (!connected()) return packet({ error: 'authentication_required' });
      const query = params ?? {};
      const failure = hubNativeParameterFailure(action, query, 'worker');
      if (failure) return packet(failure);
      const nodes = computer_id ? [store.computer(computer_id)] : query.targets?.map(value => store.resolve(value)) ?? store.computers();
      const from = { source: source.id, sourceKey: hubDigest(source.key), online: false, live: true };
      const origin = { ...nodePrincipal, id: client, source: source.id,
        scope: hasControl(capScope(scope, subject.scope)) ? 'control' : 'read' };
      const visible = node => Boolean(node && node.id !== source.id && !authority.check(subject, node.id, 'read', from));
      const views = nodeViews(origin, query.detail === true, nodes, visible).map(row => {
        const reason = authority.check(subject, row.computer_id, 'control', from);
        if (!reason || row.effective_access !== 'control') return row;
        return readOnlyNodeView(row, reason);
      });
      return packet({ nodes: filterNodeViews(views, query) });
    }
    return dispatch({device:{id:client},scope:capScope(scope,subject.scope),source:source.id},tool,
      {computer_id,action,params},{authorized:connected,signal,fromPeer:true,fromComputer:source.id,fromKey:hubDigest(source.key),peerSubject:subject});

  };
  const invoke = async (access, name, envelope, options) => {
    const actor = accessFor(access);
    if (!actor || !options.authorized()) return packet({ error: 'authentication_required' });
    const { action, target } = envelope;
    let { params = {} } = envelope;
    const fields = unexpectedFields(envelope, { action: true, target: true, params: true });
    if (fields.length || !hubObject(params)) return packet({ error: 'invalid_args',
      ...fieldFeedback(fields.length ? fields : ['params'], 'arguments') });
    const retired = retiredAction(action === 'describe' ? params.action : action, params);
    if (retired && actionSets.has(name)) return packet(retired);
    if (!actionSets.get(name)?.has(action)) {
      const correct_tool = [...actionSets].find(([, actions]) => actions.has(action))?.[0];
      const required_scope = correct_tool === 'ra_control' && actor.scope !== 'control' ? 'ra:control' : undefined;
      return packet({ error: 'unsupported_tool_action', hint: 'Use describe to inspect tool actions.',
        ...(correct_tool && { correct_tool, ...(required_scope ? { required_scope }
          : { next_call: { name: correct_tool, arguments: envelope } }) }) });
    }
    if (name === 'ra_read' && action === 'describe' && hubNativeAction(params.action)
        && (target === undefined || params.action === 'transfer_file' || params.action === 'list_nodes')) {
      if (params.detail !== undefined && typeof params.detail !== 'boolean' || Object.keys(params).some(key => !['action','detail'].includes(key)))
        return packet({ error: 'invalid_args', hint: 'Use action and optional detail=true.' });
      if (!nativeReads.includes(params.action) && (!hasControl(access.scope) || actor.scope === 'read'))
        return packet({ error: 'scope_required', required_scope: 'ra:control',
          hint: 'Use an existing control authorization or ask the owner to grant ra:control.' });
      const selected = target !== undefined && store.resolve(target);
      if (target !== undefined && !selected) return targetFailure(actor, 'unknown_target');
      if (selected && params.action === 'transfer_file') {
        const denied = nodeAccess(actor, selected, 'control');
        if (denied) return targetFailure(actor, denied, selected.id);
        const peer = connection(selected.id);
        if (!peer?.capabilities.ra_control.includes('transfer_file'))
          return packet({ error: 'unsupported_tool_action', hint: 'The selected Relay does not support receiving files.' });
      }
      return describeActions(params, hubToolDefinitions, action => hasControl(access.scope) && actor.scope !== 'read' || actionSets.get('ra_read').has(action));
    }
    if (name === 'ra_read' && action === 'describe' && !target)
      return describeActions(params, hubToolDefinitions, action => actor.scope === 'control' || actionSets.get('ra_read').has(action),
        { hub_wide_actions: [...nativeReads, ...(actor.scope === 'control' ? nativeWrites : [])] });
    const nativeFailure = hubNativeParameterFailure(action, params);
    if (nativeFailure) {
      if (['list_agent_sessions', 'pull_channel_notices'].includes(action) && params.agent_id === undefined
          && params.session_key === undefined && nativeFailure.fields?.every(field => ['agent_id', 'session_key'].includes(field)))
        return packet({ ...nativeFailure,
          hint: 'Register a mailbox with register_agent using control scope, then pass its agent_id and the same private session_key. Notices also require an owner-configured route.',
          ...(actor.scope === 'control' && { next_call: { name: 'ra_read', arguments: {
            action: 'describe', params: { action: 'register_agent' },
          } } }) });
      if (action === 'update_event_subscription' && params.op === 'subscribe' && nativeFailure.fields?.length === 1
          && nativeFailure.fields[0] === 'target') {
        const { target: misplaced, ...corrected } = params;
        const node = store.resolve(misplaced);
        const next_call = target === undefined && node && actor.scope === 'control' &&
          !nodeAccess(actor, node, 'read', { historical: true }) && !hubNativeParameterFailure(action, corrected)
          ? { name, arguments: { action, target: misplaced, params: corrected } } : undefined;
        return packet({ ...nativeFailure, hint: 'Put the subscription target beside action and params.',
          ...(next_call && { next_call }) });
      }
      return packet(nativeFailure);
    }
    if (Object.hasOwn(channelNoticeContracts, action)) {
      if (target !== undefined) return packet({ error: 'invalid_args', fields: ['target'], field_scope: 'arguments' });
      return dispatchChannelNotice({ store, events, nodeAccess, actor, action, params, authorized: options.authorized });
    }
    if (Object.hasOwn(mailboxContracts, action)) {
      if (target !== undefined) return packet({ error: 'invalid_args', fields: ['target'], field_scope: 'arguments' });
      if (name === 'ra_control' && (!hasControl(access.scope) || actor.scope === 'read'))
        return packet({ error: 'scope_required', required_scope: 'ra:control' });
      return dispatchAgentMailbox(actor, action, params, options);
    }
    const session = expandSessionId(action, params);
    if (session.error) return packet({ error: session.error, fields: ['session_id'] });
    const idleAlias = action === 'mail_send' && typeof params.to === 'string'
      ? /^node:(.+)@idle$/.exec(params.to)?.[1] : undefined;
    const selected = target === undefined && !session.computer && !idleAlias ? undefined : store.resolve(target ?? session.computer ?? idleAlias);
    if (idleAlias) {
      if (!selected || store.resolve(idleAlias)?.id !== selected.id)
        return packet({ error: 'target_mismatch', hint: 'Use the same authorized node for target and the idle group.',
          next_call: { name: 'ra_read', arguments: { action: 'list_nodes' } } });
      session.params = { ...session.params, to: 'node:' + selected.id + '@idle' };
    }
    if ((target !== undefined || session.computer) && !selected) return targetFailure(actor, 'unknown_target');
    if (session.computer && selected.id !== session.computer) return packet({ error: 'target_mismatch' });
    if (session.computer && action === 'read_session') {
      const failure = forwardedParameterFailure(action, session.params, params);
      if (failure) return failure;
    }
    params = session.params;
    if (action === 'list_nodes') {
      const subset = selected ? [selected] : params.targets?.map(value => store.resolve(value));
      if (subset?.includes(undefined)) return targetFailure(actor, 'unknown_target');
      const views = nodeViews(actor, params.detail === true || Boolean(subset), subset);
      if (selected && !views.length)
        return targetFailure(actor, 'principal_target_not_allowed');
      let nodes = filterNodeViews(views, params);
      if (params.fresh === true) {
        if (!subset) return packet({ error: 'target_required', hint: 'Select nodes with target or params.targets for a live probe.' });
        nodes = await Promise.all(nodes.map(async row => {
          if (row.effective_access === 'none') return row;
          const result = await dispatch(access, 'ra_read', { computer_id: row.computer_id, action: 'get_host_resources',
            params: { detail: true } }, options);
          return { ...row, probe: toolPayload(result) };
        }));
      }
      const hubBuild = await observeMcpServerBuild();
      return packet({ nodes, hub_build: hubBuild });
    }
    if (nativeWrites.includes(action) && (!hasControl(access.scope) || actor.scope === 'read'))
      return packet({ error: 'scope_required', required_scope: 'ra:control',
        hint: 'Use an existing control authorization or ask the owner to grant ra:control.' });
    if (action === 'hub_manage') {
      try {
        const reply=await control.manage(actor.id,params.client_request_id,stableOrder({target:selected?.id,params}));
        changed();return reply;
      } catch (error) { return packet({ error: /^[a-z_]+$/.test(error.message) ? error.message : 'hub_management_failed',
        hint: 'Check the requested policy, pairing kind and permissions.' }); }
    }
    if (nativeReads.includes(action) || action === 'update_event_subscription') {
      const owns = row => row?.owner === actor.id;
      if (action === 'list_event_subscriptions')
        return packet({ subscriptions: (await control.subscriptions(actor.id)).map(({ owner, ...row }) => ({ ...row, ...callbackDelivery(true, row.id) })) });
      if (action === 'update_event_subscription') {
        const op = params.op, request = params.client_request_id;
        const allowed = op === 'subscribe' ? ['op','task_id','task_ids','replay','client_request_id']
          : op === 'ack' ? ['op','id','cursor','event_id','client_request_id'] : ['op','id','client_request_id'];
        if (Object.keys(params).some(key => !allowed.includes(key)))
          return packet({ error: 'invalid_args', fields: Object.keys(params).filter(key => !allowed.includes(key)) });
        const node = op === 'subscribe' ? selected : undefined;
        const denied = node && nodeAccess(actor, node, 'read', { historical: true });
        if (denied) return targetFailure(actor, denied);
        const tasks = params.task_ids ?? (params.task_id ? [params.task_id] : []);
        const replay = params.replay ?? 'from_now';
        let cursor = normalizeCursor(params.cursor);
        if (op === 'ack' && params.event_id !== undefined) {
          const eventCursor = await events.cursorFor(params.event_id);
          if (eventCursor === undefined || cursor !== undefined && cursor !== eventCursor)
            return packet({ error: 'invalid_args', fields: ['event_id','cursor'] });
          cursor = eventCursor;
        }
        if (op === 'ack' && (!Number.isSafeInteger(cursor) || cursor < 0))
          return packet({ error: 'invalid_args', fields: ['cursor'] });
        const intent=stableOrder(op==='subscribe'
          ? {op,target:node?.id,tasks:[...new Set(tasks)].sort(),replay}
          : {op,id:params.id,...(op==='ack'&&{cursor})});
        try {
          const result=await control.mutateSubscription(actor.id,request,intent);
          events.wake();
          return packet(op === 'subscribe' ? { ...result, ...callbackDelivery(true, result.id) } : result);
        }catch(error){return packet({error:/^[a-z_]+$/.test(error.message)?error.message:'hub_control_state_unavailable'});}
      }
      const row = await control.subscription(params.id);
      if (!owns(row)) return packet({ error: 'subscription_not_found', hint: 'Call list_event_subscriptions.' });
      const wait_ms = params.wait_ms ?? 0, cursor = normalizeCursor(params.cursor ?? row.cursor);
      if (!Number.isSafeInteger(cursor)) return packet({ error: 'invalid_args', fields: ['cursor'] });
      const currentPolicy = event => {
        const current = accessFor(access);
        return event.type !== mailboxEvent && event.type !== channelNoticeEvent && Boolean(current) && !nodeAccess(current, store.computer(event.computer_id), 'read',
          { historical: true, sourceKey: event.source_key });
      };
      const page = await events.pull({ cursor, wait_ms, signal: options.signal,
        currentPolicy,
        authorized: async () => owns(await control.subscription(row.id)) && options.authorized() && Boolean(accessFor(access)),
        visible: async event => {
          const task = event.data.task_id, owner = event.data.hub_event_owner;
          if ((row.computer_id && row.computer_id !== event.computer_id) || (row.tasks.length && !row.tasks.includes(task)))
            return false;
          const legacyOwner = task && owner === undefined && actor.role !== 'owner'
            ? await store.ownsTask(event.computer_id, receiptOwner(actor), task) : false;
          return currentPolicy(event)
            && (!task || actor.role === 'owner' || (owner === undefined ? legacyOwner : owner === receiptOwner(actor)));
        },
      });
      if (page.error) return packet(page);
      if (page.truncated) return packet({ ...page, hint: 'Event history gap. Check tracked IDs with get_task or fusion_status before ACK.' });
      const last = page.events.at(-1);
      if (last && TASK_TERMINALS.includes(last.data.name) && !last.data.run_id
        && page.events.every(e => e.computer_id === last.computer_id && e.data.task_id === last.data.task_id))
        return packet({ ...page, next_call: { name: 'ra_read', arguments: {
          action: 'get_task', target: last.computer_id, params: { task_id: last.data.task_id },
        } } });
      return packet(page.events.length ? page : { ...page, next_call: { name: 'ra_read', arguments: {
        action: 'pull_events', params: { id: row.id, cursor: page.cursor, wait_ms: 25000 },
      } } });
    }
    if (!selected && ['list_tasks', 'list_sessions', 'list_app_capabilities'].includes(action)) {
      const capabilities = action === 'list_app_capabilities';
      if (!capabilities && !(typeof params.app === 'string' && params.app || action === 'list_tasks' && typeof params.state === 'string' && params.state))
        return packet({ error: 'target_required', hint: 'Supply target, or filter the cluster by app or state.' });
      const invalid = forwardedParameterFailure(action, params);
      if (invalid) return invalid;
      if (params.cursor || params.if_version || params.project_path || params.workspace || params.detail === true || params.limit > 10
          || capabilities && (params.include_sessions || params.include_models || params.settings_check))
        return packet({ error: 'target_required', hint: 'Supply target for cursor, version, path, details, models, sessions or settings.' });
      const limit = capabilities ? undefined : params.limit ?? 5;
      const filter = capabilities ? params : { ...params, limit };
      const nodes = await Promise.all(nodeViews(actor).map(async row => {
        const { computer_id, alias, online } = row;
        if (row.effective_access === 'none') return { computer_id, alias, online, state: row.blocked_reason };
        const timeout = AbortSignal.timeout(RESOURCE_QUERY_TIMEOUT_MS);
        const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
        const result = toolPayload(await dispatch(access, name, { computer_id, action, params: filter }, { ...options, signal }));
        const { next_cursor, ...data } = result ?? {};
        if (action === 'list_tasks' && !data.error) {
          data.scope = 'caller_only';
          if (Array.isArray(data.capacity)) data.capacity = data.capacity.map(capacity => {
            const ready = row.capability_state === 'observed' ? row.ready_apps.includes(capacity.app) : null;
            return { app: capacity.app, ready, limit: capacity.limit,
              remaining_slots: ready === true && capacity.caller_complete !== false ? capacity.remaining_slots : null };
          });
        }
        return { computer_id, alias, online, ...data, ...(timeout.aborted && { error: 'timeout' }),
          ...(next_cursor && { next_call: { name, arguments: { action, target: alias, params: { ...filter, cursor: next_cursor } } } }) };
      }));
      return options.authorized() ? packet({ nodes, ...(limit !== undefined && { limit_per_target: limit }),
        partial: nodes.some(row => !row.online || row.error || row.state || row.next_call || row.partial) })
        : packet({ error: 'authentication_required' });
    }
    let routed = [];
    const mailTask = action.startsWith('mail_') && [params.to, params.mailbox]
      .find(address => typeof address === 'string' && address.startsWith('task:'))?.slice(5);
    const taskId = action === 'submit_task' ? params.continue_task_id
      : mailTask || (['worker_result', 'task_abandon', 'gate_create', 'gate_status', 'get_task', 'read_task_output', 'approve_task', 'cancel_task', 'retry_task'].includes(action) && params.task_id);
    const fusionRef = ['fusion_status', 'fusion_submit', 'fusion_update', 'gate_create', 'gate_status'].includes(action) && (params.work_id ?? params.run_id);
    if (typeof taskId === 'string' || !selected && validOperationId(fusionRef))
      routed = (await store.taskTargets(taskId || fusionRef)).map(row => row.computer_id);
    if (action === 'mail_status' && validHubRequestId(params.client_request_id)) {
      const routes = await store.routeReceipt(receiptOwner(actor), params.write_action, undefined, params.client_request_id);
      routed = routes.filter(row => !row.ticket_required).map(row => row.computer_id);
    }
    if (action === 'operation_status' && (validOperationId(params.operation_id) || validHubRequestId(params.client_request_id))) {
      const routes = await store.routeReceipt(receiptOwner(actor), typeof params.action === 'string' ? params.action : undefined,
        validOperationId(params.operation_id) ? params.operation_id : undefined, params.client_request_id);
      if (routes.some(row => row.ticket_required))
        return packet({ error: 'invalid_receipt_reference', hint: 'Use the original receipt_ticket to recover this write.' });
      routed = routes.map(row => row.computer_id);
    }
    const feedbackAction = action === 'feedback' || action === 'feedback_batch';
    if (feedbackAction && validHubRequestId(params.client_request_id)) {
      const routes = await store.routeReceipt(receiptOwner(actor), action, undefined, params.client_request_id);
      routed = routes.map(row => row.computer_id);
    }
    if (routed.length && selected && !routed.includes(selected.id))
      return packet({ error: 'target_mismatch', hint: 'Omit target to route by the task or receipt reference.' });
    const eligible = routed.filter(id => {
      const node = store.computer(id);
      return node && !evaluateAccess(actor, { ...node, online: true, inbound: 'read' }, 'read', store.computer(actor.source));
    });
    if (eligible.length > 1 && !selected) return packet({ error: 'ambiguous_target', hint: 'Supply the target used for the original request.' });
    if (action === 'transfer_file') {
      if (typeof params.source_computer_id !== 'string' || !params.source_computer_id || params.source_computer_id.length > 80)
        return forwardedParameterFailure(action, params);
      const source = store.resolve(params.source_computer_id);
      const input = { ...params, source_computer_id: source?.id ?? params.source_computer_id };
      const failure = forwardedParameterFailure(action, input);
      if (failure && (source || validComputerId(input.source_computer_id))) return failure;
      if (!selected) return packet({ error: 'target_required', hint: 'Select the receiving node using target.' });
      if (!source) return targetFailure(actor, 'unknown_target');
      const sourceDenied = nodeAccess(actor, source, 'read'), destDenied = nodeAccess(actor, selected, 'control');
      if (sourceDenied || destDenied) return targetFailure(actor, sourceDenied ?? destDenied, sourceDenied ? source?.id : selected.id);
      if (source.id === selected.id) return packet({ error: 'invalid_transfer_targets', hint: 'Select distinct source and destination nodes.' });
      return dispatch(access, name, { action, computer_id: selected.id, params: input }, options);
    }
    let feedbackTarget;
    if (feedbackAction && !selected && !eligible.length) {
      const candidates = store.computers().filter(node => !nodeAccess(actor, node, 'control')
        && connection(node.id)?.capabilities.feedback_maintainer);
      if (candidates.length !== 1) return packet({ error: candidates.length ? 'ambiguous_target' : 'feedback_maintainer_unavailable',
        hint: 'Select the authorized feedback maintainer shown by list_nodes.' });
      feedbackTarget = candidates[0].id;
    }
    const computer_id = selected?.id ?? eligible[0] ?? feedbackTarget;
    if (!computer_id && (action === 'operation_status' || taskId || fusionRef))
      return packet({ error: 'target_required', hint: 'Supply the original target. This reference could not be routed by the Hub.' });
    if (!computer_id) return packet({ error: 'target_required', hint: 'Select a target from list_nodes.',
      next_call: { name: 'ra_read', arguments: { action: 'list_nodes' } } });
    const result = await dispatch(access, name, { action, computer_id, params }, options);
    const body = toolPayload(result);
    rememberFeedbackContext(access.device.id, receiptOwner(actor), action, {
      operation_id: body?.operation_id, task_id: body?.task_id ?? params.task_id, state: body?.state,
      error: body?.error, computer_id, build: connection(computer_id)?.build?.sha256,
    });
    return action === 'list_tasks' && body?.tasks ? packet({ ...body, scope: 'caller_only' }) : result;
  };
  return { deviceList, nodeViews, peerScope, dispatch: invoke, dispatchPeer, events, indexTasks, nodeAccess, authority };
}
