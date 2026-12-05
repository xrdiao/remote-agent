import WebSocket from 'ws';
import { computerId } from '../../../lib/auth.mjs';
import { compactDefinitions, dispatchCompact, lookupOperationId } from './compact.mjs';
import { publicErrorCode } from './errors.mjs';

const protocolVersion = 1;
const desktopAction = action => typeof action === 'string' && action !== 'list_phones' && !action.startsWith('phone_');
const [readActions, controlActions] = compactDefinitions.map(tool =>
  new Set(tool.inputSchema.properties.action.enum.filter(desktopAction)));
export const hubAdapterCapabilities = {
  ra_read: [...readActions],
  ra_control: [...controlActions],
  receipt_lookup: true,
};
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const validRequestId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);

function endpoint(value) {
  let url;
  try { url = new URL(value); } catch {}
  if (!url || !['ws:', 'wss:'].includes(url.protocol)
      || !['127.0.0.1', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash)
    throw Error('hub_loopback_url_required');
  return url;
}

export async function handleHubRequest(frame, { id, getAuthorization, signal }) {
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
  return dispatchHubFrame(frame, { access, authorized, signal });
}

export async function dispatchHubFrame(frame, { access, authorized, signal, operationOwner }) {
  const reply = { type: 'result', request_id: frame.request_id };
  const reject = error => ({ ...reply, error });
  if (!authorized()) return reject('authentication_required');
  let tool = frame.tool;
  let args = frame.arguments;
  if (frame.type === 'receipt') {
    tool = 'ra_read';
    let operationId = frame.operation_id;
    if (Object.hasOwn(frame, 'client_request_id')) {
      if (operationId !== undefined || !controlActions.has(frame.action)) return reject('invalid_receipt_reference');
      try { operationId = lookupOperationId(access, frame.action, frame.client_request_id); }
      catch (error) {
        const code = publicErrorCode(error);
        return code === 'operation_not_found' ? { ...reject(code), state: 'UNKNOWN' } : reject(code);
      }
    }
    args = { action: 'operation_status', params: { operation_id: operationId } };
  } else if (frame.type === 'call') {
    const allowed = tool === 'ra_read' ? readActions : tool === 'ra_control' ? controlActions : null;
    if (!isObject(args) || !allowed?.has(args.action)) return reject('unsupported_tool_action');
    if (args.action === 'describe' && !readActions.has(args.params?.action)
        && !controlActions.has(args.params?.action)) return reject('unsupported_tool_action');
    if (tool === 'ra_control' && !validRequestId(args.params?.operation_id)
        && !validRequestId(args.params?.client_request_id)) return reject('operation_id_required');
  } else {
    return reject('unsupported_message');
  }
  const result = await dispatchCompact(access, tool, args, { signal, authorized, source: 'hub', operationOwner });
  return { ...reply, result, ...(frame.type === 'receipt' && result.structuredContent?.error === 'operation_not_found'
    ? { state: 'UNKNOWN' } : {}) };
}

export function startHubAdapter(value, { getAuthorization } = {}) {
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
    if (!validRequestId(frame?.request_id)) return;
    try {
      send(await handleHubRequest(frame, { id, getAuthorization, signal: connection.signal }));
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
