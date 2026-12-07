import { randomUUID } from 'node:crypto';

const VERSION = 1;

export function driverHostError(message = 'native_driver_host_disconnected', code = message) {
  return Object.assign(new Error(message), { code });
}

export function driverHostChannel(link, handlers, { onPending, onDisconnect } = {}) {
  const outgoing = new Map(), incoming = new Map();
  let closed = false;
  const send = (frame, done = () => {}) => {
    if (closed || !link.connected) { done(driverHostError()); return; }
    try { link.send({ version: VERSION, ...frame }, done); }
    catch (error) { done(error); }
  };
  const finish = (id, error, value) => {
    const pending = outgoing.get(id);
    if (!pending) return;
    outgoing.delete(id);
    pending.signal?.removeEventListener('abort', pending.abort);
    onPending?.(outgoing.size);
    if (error) pending.reject(error);
    else pending.resolve(value);
  };
  function disconnected() {
    if (closed) return;
    closed = true;
    for (const id of outgoing.keys()) finish(id, driverHostError());
    for (const ctrl of incoming.values()) ctrl.abort(driverHostError());
    incoming.clear();
    onDisconnect?.();
  }
  link.on('disconnect', disconnected);
  link.on('exit', disconnected);
  link.on('error', disconnected);

  link.on('message', frame => {
    if (frame?.version !== VERSION || typeof frame.id !== 'string') return;
    const { id } = frame;
    if (frame.type === 'reply') {
      const error = frame.error && driverHostError(frame.error.message, frame.error.code);
      finish(id, error, frame.value);
    } else if (frame.type === 'abort') {
      incoming.get(id)?.abort(driverHostError('native_driver_request_cancelled'));
    } else if (frame.type === 'request' && !incoming.has(id)) {
      const controller = new AbortController();
      incoming.set(id, controller);
      const reply = value => send({ type: 'reply', id, ...value });
      Promise.resolve().then(() => {
        if (!Object.hasOwn(handlers, frame.action)) throw driverHostError('native_driver_method_unsupported');
        return handlers[frame.action](frame.value, controller.signal);
      }).then(value => reply({ value }), error => reply({ error: {
        message: typeof error?.message === 'string' ? error.message : 'native_driver_host_failed',
        code: typeof error?.code === 'string' ? error.code : 'native_driver_host_failed',
      } })).finally(() => incoming.delete(id));
    }
  });

  return {
    get connected() { return !closed && link.connected; },
    request(action, value, signal) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const abort = () => {
          send({ type: 'abort', id });
          finish(id, signal.reason || driverHostError('native_driver_request_cancelled'));
        };
        outgoing.set(id, { resolve, reject, signal, abort });
        signal?.addEventListener('abort', abort, { once: true });
        onPending?.(outgoing.size);
        send({ type: 'request', id, action, value }, error => { if (error) finish(id, error); });
      });
    },
  };
}
