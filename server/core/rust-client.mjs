import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

const version = 1;
const maxFrame = 64 * 1024 * 1024;
const maxInflight = 128;
const reads = new Set(['hello', 'check_transition', 'get_task', 'list_tasks', 'list_task_occupancy', 'operation_status', 'capacity_snapshot', 'event_read', 'grant_activations', 'grant_work', 'grant_verify', 'grant_can_activate', 'external_send_replay', 'operation_scan_external', 'document_snapshot', 'receipt_binding']);
const unavailable = retry => Object.assign(Error('kernel_unavailable'), { code: 'kernel_unavailable', retry });
const wireError = (message, code, retry) => Object.assign(Error(message || code), { code, retry });

function receiveFrames(stream, accept, invalid) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      if (Buffer.byteLength(buffer.slice(0, newline)) >= maxFrame) return invalid();
      let value;
      try { value = JSON.parse(buffer.slice(0, newline)); }
      catch { return invalid(); }
      buffer = buffer.slice(newline + 1);
      accept(value);
    }
    if (Buffer.byteLength(buffer) >= maxFrame) invalid();
  });
}

function session(transmit, destroy, timeout) {
  const pending = new Map();
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    for (const record of pending.values()) {
      clearTimeout(record.timer);
      record.reject(unavailable(record.retry));
    }
    pending.clear();
    destroy();
  }

  function accept(value) {
    if (closed) return;
    const record = pending.get(value?.id);
    if (!record || value.schema_version !== version || Object.hasOwn(value, 'result') === Object.hasOwn(value, 'error'))
      return close();
    pending.delete(value.id);
    clearTimeout(record.timer);
    if (value.error) record.reject(wireError(value.error.message, value.error.code, value.error.retry));
    else record.resolve(value.result);
  }

  function request(method, params = {}, requestTimeout = timeout) {
    if (closed || pending.size >= maxInflight) return Promise.reject(unavailable('same_request'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      // A timed-out write may still have reached the kernel. Query the original durable identity.
      const timer = setTimeout(close, requestTimeout);
      timer.unref();
      pending.set(id, { timer, resolve, reject, retry: reads.has(method) ? 'same_request' : 'query_original' });
      try { transmit({ id, schema_version: version, method, params }); }
      catch { close(); }
    });
  }

  async function negotiate() {
    try {
      const hello = await request('hello', { role: 'entrypoint', supported_versions: [version] }, 2000);
      if (hello.selected_version !== version || typeof hello.boot_generation !== 'string' || !Array.isArray(hello.capabilities))
        throw wireError('invalid core hello', 'invalid_core_handshake', 'none');
      return { hello, request, close };
    } catch (error) {
      close();
      throw error;
    }
  }
  return { accept, close, negotiate };
}

export async function connectRustCore(socketPath, { timeout = 2000, connectTimeout = timeout } = {}) {
  const socket = net.connect(socketPath);
  const link = session(frame => socket.write(JSON.stringify(frame) + '\n'), () => socket.destroy(), timeout);
  socket.on('error', link.close);
  socket.on('close', link.close);
  receiveFrames(socket, link.accept, link.close);
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(connectTimeout) });
    return await link.negotiate();
  } catch (error) {
    link.close();
    throw error;
  }
}

export async function connectRustStdio(child, handleDriver, { timeout = 34000 } = {}) {
  const send = (channel, frame) => child.stdin.write(JSON.stringify({ channel, frame }) + '\n');
  const link = session(frame => send('core', frame), () => {
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill();
  }, timeout);
  child.stdin.on('error', link.close);
  child.stdout.on('error', link.close);
  child.stdout.on('end', link.close);
  child.once('exit', link.close);
  receiveFrames(child.stdout, packet => {
    if (packet?.channel === 'core') return link.accept(packet.frame);
    if (packet?.channel !== 'driver' || !packet.frame?.id || packet.frame.schema_version !== version)
      return link.close();
    void handleDriver(packet.frame).then(reply => {
      if (!child.stdin.destroyed) send('driver', { id: packet.frame.id, schema_version: version, ...reply });
    }, link.close);
  }, link.close);
  return link.negotiate();
}
