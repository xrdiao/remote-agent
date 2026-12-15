import { toolPayload, toolResult } from '../../../lib/mcp-tool-result.mjs';
import { retiredAction } from './action-guidance.mjs';
import WebSocket from 'ws';
import { computerId } from '../../../lib/auth.mjs';
import { forwardedToolDefinitions, delegatedWrite, dispatchCompact, hasControl, isReceiptAction, forwardedParameterFailure,
  forwardedControlIdentity, forwardedSessionFailure, persistForwardedRejection, prepareTransferRequest, resolveForwardedSessionAddress } from './compact.mjs';
import { validHubRequestId } from '../../hub/protocol.mjs';

const protocolVersion = 1;
export function hubToolsCapabilities(tools = forwardedToolDefinitions) {
  const [ra_read, ra_control] = tools.map(tool => tool.inputSchema.properties.action.enum);
  return { ra_read, ra_control, receipt_lookup: true, canonical_write: true };
}
export const hubAdapterCapabilities = hubToolsCapabilities();
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

function endpoint(value) {
  let url;
  try { url = new URL(value); } catch {}
  if (!url || !['ws:', 'wss:'].includes(url.protocol)
      || !['127.0.0.1', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash)
    throw Error('hub_loopback_url_required');
  return url;
}

export async function handleHubRequest(frame, { id, getAuthorization, signal, taskPort }) {
  const reply = { type: 'result', request_id: frame.request_id };
  const reject = error => ({ ...reply, error });
  if (frame.protocol_version !== protocolVersion) return reject('unsupported_protocol_version');
  if (frame.computer_id !== id) return reject('computer_id_mismatch');
  if (signal?.aborted) return reject('request_cancelled');
  const token = typeof frame.access_token === 'string' ? frame.access_token : '';
  if (!token) return reject('authentication_required');
  const auth = await getAuthorization?.();
  if (signal?.aborted) return reject('request_cancelled');
  const recheck = () => auth?.token({ headers: { authorization: 'Bearer ' + token } });
  const access = recheck();
  if (!access) return reject('authentication_required');
  const authorized = () => {
    if (signal?.aborted) return false;
    const current = recheck();
    return current?.device.id === access.device.id && current.client === access.client && current.scope === access.scope;
  };
  return dispatchHubFrame(frame, { access, authorized, signal, receiptTickets: auth.receiptTickets, taskPort });
}

export async function dispatchHubFrame(frame, { access, authorized, signal, operationOwner, pairedHub, authorizeBackground,
  describedTools = forwardedToolDefinitions, loadTools, receiptTickets, taskPort, pairedAuthority }) {
  const [readActions, controlActions] = describedTools.map(tool => new Set(tool.inputSchema.properties.action.enum));
  const reply = { type: 'result', request_id: frame.request_id };
  const reject = error => ({ ...reply, error });
  if (!authorized()) return reject('authentication_required');
  let tool = frame.tool;
  let args = frame.arguments;
  const allowAction = action => readActions.has(action) || controlActions.has(action);
  if (frame.type === 'canonical_write') {
    const { action, params } = args ?? {};
    if (!hasControl(access.scope) || !controlActions.has(action)) return reject('unsupported_tool_action');
    const rejected = async failure => {
      try {
        const result = await persistForwardedRejection(access, action, params, failure, {
          authorized, signal, operationOwner, pairedAuthority, taskPort, source: 'hub',
        });
        return { ...reply, result, preflight_rejected: !toolPayload(result)?.operation_id };
      } catch { return reject('journal_unavailable'); }
    };
    const failure = forwardedParameterFailure(action, params);
    if (failure) return rejected(failure);
    try {
      const session = await resolveForwardedSessionAddress(action, params, access);
      let transfer;
      if (action === 'transfer_file') {
        transfer = await prepareTransferRequest(access, params, params.client_request_id, { pairedHub, authorized, signal, operationOwner });
      }
      if (!authorized()) return reject('authentication_required');
      return { ...reply, canonical_input: forwardedControlIdentity(action, params, transfer, session),
        ...(session.window_id !== undefined && session.window_id !== params.window_id && { window_id: session.window_id }) };
    } catch (error) {
      if (!authorized()) return reject('authentication_required');
      const sessionFailure = forwardedSessionFailure(action, params, error);
      if (sessionFailure) return rejected(sessionFailure);
      const { publicErrorCode } = await import('./errors.mjs');
      return rejected(toolResult({ error: publicErrorCode(error),
        ...(action === 'transfer_file' && error.diagnostic && { diagnostic: error.diagnostic }) }, true));
    }
  } else if (frame.type === 'receipt') {
    tool = 'ra_read';
    const { operation_id, client_request_id, action, detail, if_version, wait_ms } = frame;
    if (client_request_id !== undefined && (operation_id !== undefined || !isReceiptAction(action))) return reject('invalid_receipt_reference');
    args = { action: 'operation_status', params: { ...(client_request_id === undefined ? { operation_id } : { action, client_request_id }), ...(detail !== undefined && { detail }),
      ...(if_version !== undefined && { if_version }), ...(wait_ms !== undefined && { wait_ms }) } };
  } else if (frame.type === 'call' || frame.type === 'ticket_fence' || frame.type === 'ticket_receipt') {
    const allowed = tool === 'ra_read' ? readActions : tool === 'ra_control' ? controlActions : null;
    const retired = frame.type === 'call' && allowed && retiredAction(args?.action, args?.params);
    if (retired && !allowAction(args.action)) return { ...reply, result: toolResult(retired) };
    if (!isObject(args) || !allowed?.has(args.action)) return reject('unsupported_tool_action');
    if (frame.type !== 'call' && (tool !== 'ra_control' || !delegatedWrite(args.action, args.params)))
      return reject('invalid_receipt_reference');
    if (args.action === 'describe' && controlActions.has(args.params?.action) && !hasControl(access.scope))
      return reject('unsupported_tool_action');

  } else {
    return reject('unsupported_message');
  }
  let preflight_rejected = false;
  const result = await dispatchCompact(access, tool, args, { signal, authorized, source: 'hub', operationOwner,
    pairedHub, authorizeBackground: authorizeBackground ?? authorized,
    canonicalInput: frame.canonical_input,
    onPreflightRejected: () => { preflight_rejected = true; },
    describedTools, loadTools, receiptTickets, taskPort, pairedAuthority,
    ...(frame.type === 'ticket_fence' && { ticketRoute: 'fence' }),
    ...(frame.type === 'ticket_receipt' && { ticketRoute: 'receipt' }),
    allowAction: args.action === 'describe' && !hasControl(access.scope) ? action => readActions.has(action) : allowAction });
  const code = frame.type === 'receipt' && result.isError ? toolPayload(result)?.error : undefined;
  if (frame.type === 'receipt' && frame.client_request_id !== undefined && code) {
    if (code === 'operation_not_found') return { ...reject(code), state: 'UNKNOWN' };
    if (['invalid_client_request_id', 'invalid_receipt_reference'].includes(code)) return reject(code);
  }
  return { ...reply, result, ...(preflight_rejected && { preflight_rejected }), ...(frame.type === 'receipt' && code === 'operation_not_found'
    ? { state: 'UNKNOWN' } : {}) };
}

export function startHubAdapter(value, { getAuthorization, taskPort } = {}) {
  if (!value) return null;
  const url = endpoint(value);
  const id = computerId();
  const socket = new WebSocket(url, { followRedirects: false, handshakeTimeout: 5000, maxPayload: 1024 * 1024 });
  const connection = new AbortController();
  const send = frame => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame), () => {});
  };
  socket.on('error', () => {});
  socket.once('close', () => connection.abort());
  socket.once('open', () => send({
    type: 'hello', protocol_version: protocolVersion, computer_id: id, capabilities: hubAdapterCapabilities,
  }));
  socket.on('message', async (raw, binary) => {
    if (binary || connection.signal.aborted) return;
    let frame;
    try { frame = JSON.parse(raw.toString()); } catch { return; }
    if (!validHubRequestId(frame?.request_id)) return;
    try {
      send(await handleHubRequest(frame, { id, getAuthorization, signal: connection.signal, taskPort }));
    } catch {
      send({ type: 'result', request_id: frame.request_id, error: 'hub_dispatch_unavailable',
        ...(frame.type === 'call' && frame.tool === 'ra_control' ? { state: 'UNKNOWN' } : {}) });
    }
  });
  return {
    close() {
      connection.abort();
      socket.terminate();
    },
    signal: connection.signal,
  };
}
