import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

const version = 1;
const maxFrame = 16 * 1024 * 1024;
const maxInflight = 128;
const reads = new Set(['hello', 'check_transition', 'get_task', 'list_tasks', 'operation_status', 'capacity_snapshot', 'event_read', 'workspace_activations', 'workspace_work', 'workspace_verify', 'workspace_can_activate', 'pwa_replay', 'peer_load', 'fusion_load', 'receipt_binding']);
const unavailable = retry => Object.assign(Error('kernel_unavailable'), { code: 'kernel_unavailable', retry });
const wireError = (message, code, retry) => Object.assign(Error(message || code), { code, retry });

export async function connectRustCore(socketPath, { timeout = 2000, connectTimeout = timeout } = {}) {
  const socket = net.connect(socketPath);
  const pending = new Map();
  let buffer = '', closed = false;
  socket.setEncoding('utf8');

  function disconnect() {
    closed = true;
    for (const record of pending.values()) {
      clearTimeout(record.timer);
      record.reject(unavailable(reads.has(record.method) ? 'same_request' : 'query_original'));
    }
    pending.clear();
  }

  socket.on('error', disconnect);
  socket.on('close', disconnect);
  socket.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > maxFrame) return socket.destroy();
      let value;
      try { value = JSON.parse(line); } catch { return socket.destroy(); }
      const record = pending.get(value?.id);
      if (!record || value.schema_version !== version || Object.hasOwn(value, 'result') === Object.hasOwn(value, 'error'))
        return socket.destroy();
      pending.delete(value.id);
      clearTimeout(record.timer);
      if (value.error) record.reject(wireError(value.error.message, value.error.code, value.error.retry));
      else record.resolve(value.result);
    }
    if (Buffer.byteLength(buffer) > maxFrame) socket.destroy();
  });

  function request(method, params = {}) {
    if (closed || socket.destroyed || pending.size >= maxInflight) return Promise.reject(unavailable('same_request'));
    const id = randomUUID();
    const frame = JSON.stringify({ id, schema_version: version, method, params }) + '\n';
    if (Buffer.byteLength(frame) > maxFrame) return Promise.reject(wireError('core frame is too large', 'invalid_request', 'none'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // A timed-out frame can still reach the kernel. Discard the connection
        // and only allow callers to query that original durable identity.
        disconnect();
        socket.destroy();
      }, timeout);
      timer.unref();
      pending.set(id, { resolve, reject, timer, method });
      socket.write(frame);
    });
  }

  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(connectTimeout) });
    const hello = await request('hello', { role: 'entrypoint', supported_versions: [version] });
    if (hello.selected_version !== version || typeof hello.boot_generation !== 'string' || !Array.isArray(hello.capabilities))
      throw wireError('invalid core hello', 'unsupported_schema_version', 'none');
    return { hello, request, close: () => socket.destroy() };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
