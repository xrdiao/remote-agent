import { toolPayload } from '../../../lib/mcp-tool-result.mjs';
import { hostAgentsView, hostSessionsView } from './capability-query.mjs';

export const RESOURCE_QUERY_TIMEOUT_MS = 3500;

// A node can be on an older relay or stop responding after the directory was read.
export async function collectClusterNodes(nodes, read, { signal, authorized = () => true, timeoutMs = RESOURCE_QUERY_TIMEOUT_MS, detail = false } = {}) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const result = await Promise.all(nodes.map(async ({ computer_id, name, local, online, route, peer_access }) => {
    const base = { computer_id, name: name || computer_id, ...(local && { local: true }),
      ...(peer_access && { route: route || 'paired_hub', peer_access }) };
    if (!online) return { ...base, state: 'offline', online: false, latency_ms: null };
    const start = performance.now();
    let stop;
    const expired = new Promise(resolve => {
      stop = () => resolve({ error: 'timeout' });
      if (combined.aborted) stop();
      else combined.addEventListener('abort', stop, { once: true });
    });
    let value;
    try {
      value = await Promise.race([expired, Promise.resolve().then(() => {
        combined.throwIfAborted();
        return read(computer_id, combined);
      }).catch(() => ({ error: 'unavailable' }))]);
    } finally { combined.removeEventListener('abort', stop); }
    const latency_ms = Math.round(performance.now() - start);
    if (value?.error === 'device_offline') return { ...base, state: 'offline', online: false, latency_ms: null };
    if (value?.error === 'timeout' || deadline.aborted) return { ...base, state: 'timeout', online: true, latency_ms: null };
    if (!value?.hardware || value.computer_id !== computer_id) return { ...base, state: 'unavailable', online: true, latency_ms: null };
    const { memory, gpu } = value.hardware;
    const reported = typeof value.name === 'string' ? value.name.trim() : '';
    const displayName = name && name !== computer_id ? name : reported || computer_id;
    return { ...base, name: displayName, state: 'online', online: true, latency_ms: local ? 0 : latency_ms,
      hardware: { memory, gpu }, ...hostAgentsView(value, detail), sessions: hostSessionsView(value.sessions, detail),
      ...(detail && { observed_at: value.observed_at }) };
  }));
  signal?.throwIfAborted();
  if (!authorized()) throw Error('device_pairing_revoked');
  return result;
}

export function unpackResourcePacket(packet) {
  const value = toolPayload(packet);
  return value?.state === 'UNKNOWN' ? { error: 'timeout' } : value ?? { error: 'unavailable' };
}

export function readPairedCluster(device, local, readLocal, { pairedHub, detail = false, ...options } = {}) {
  const peers = (pairedHub?.describe(device).devices || [])
    .filter(row => row.computer_id !== local.computer_id && row.peer_scope?.split(' ').includes('ra:read'));
  return collectClusterNodes([local, ...peers], async (computer_id, signal) => {
    const params = detail ? { detail: true } : {};
    return computer_id === local.computer_id ? readLocal(device, params, options)
      : unpackResourcePacket(await pairedHub.invokePeer(device, { computer_id, tool: 'ra_read', action: 'get_host_resources', params }, { signal }));
  }, { ...options, detail });
}
