import { createHash } from 'node:crypto';
import { getRequestKey, createRequestKey } from './operation-archive.mjs';
import { rustHostJournal } from './rust-host-journal.mjs';
import { taskWrites } from '../integrations/ra-mcp/result-view.mjs';

const taskActions = new Set(['create_task', 'submit_task']);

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
  if (rustHostJournal()) return rustHostJournal().binding(target, record).then(validate);
  const binding = () => validate(getRequestKey(target));
  try { return binding(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try {
    createRequestKey(target, record, taskWrites.has(action));
  } catch (error) {
    if (error.code === 'EEXIST') return binding();
    throw error;
  }
  return proposed;
}
