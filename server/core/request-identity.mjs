import { createHash } from 'node:crypto';
import { getRequestKey, createRequestKey } from './operation-archive.mjs';
import { rustHostJournal } from './rust-host-journal.mjs';
import { readCurrentOperation } from './operation-receipt.mjs';

const taskActions = new Set(['create_task', 'submit_task']);

export function pwaNativeOperationId(device, requestId) {
  const value = createHash('sha256').update(JSON.stringify(['pwa.send.v1', device, requestId])).digest('hex');
  return [value.slice(0, 8), value.slice(8, 12), '4' + value.slice(13, 16),
    '8' + value.slice(17, 20), value.slice(20, 32)].join('-');
}

export async function historicalPwaReceipt(access, action, requestId) {
  if (access.authorization_ref !== 'paired-pwa' || action !== 'send_message' || !requestId || !rustHostJournal()) return;
  const row = await readCurrentOperation(pwaNativeOperationId(access.device.id, requestId));
  if (row?.source === 'pwa' && row.device === access.device.id && row.pwa_id === requestId) return row;
}

export function requestKeyDigest(access, action, clientRequestId) {
  const digest = createHash('sha256').update(JSON.stringify([
    'remote-agent-mcp-operation-v2', access.client, access.device.id, action, clientRequestId,
  ])).digest('hex');
  return digest;
}

export function requestFingerprint(action, { operation_id, ...parameters }, { transferIntent, sessionPolicy, continuation } = {}) {
  return createHash('sha256').update(JSON.stringify([
    transferIntent ? { ...parameters, source_path: transferIntent.source_path,
      destination_path: transferIntent.destination_path } : parameters, ...(taskActions.has(action) ? [sessionPolicy, continuation ?? null] : []),
  ])).digest('hex');
}

export function requestConflict(saved) {
  throw Object.assign(Error('operation_id_conflict'), { operationId: saved.id });
}

export const getCurrentRequestKey = target => rustHostJournal()?.binding(target) ?? getRequestKey(target);

export function reserveRequestId(access, action, clientRequestId, args, options) {
  const proposed = args.operation_id;
  if (!clientRequestId) return proposed;
  const fingerprint = requestFingerprint(action, args, options);
  const portable = options.routedIntent && { routed_intent: options.routedIntent };
  const target = requestKeyDigest(access, action, clientRequestId);
  const record = { id: proposed, fingerprint, ...portable,
    ...(action === 'set_session_setting' && args.window_id && { window_id: args.window_id }) };
  const validate = saved => {
    if (saved.fingerprint !== fingerprint) requestConflict(saved);
    return saved.id;
  };
  if (rustHostJournal()) return historicalPwaReceipt(access, action, clientRequestId).then(row => {
    if (row) requestConflict(row);
    return rustHostJournal().binding(target, record).then(validate);
  });
  const binding = () => validate(getRequestKey(target));
  try { return binding(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try {
    createRequestKey(target, record);
  } catch (error) {
    if (error.code === 'EEXIST') return binding();
    throw error;
  }
  return proposed;
}
