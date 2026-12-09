import { timing } from '../server/task-timing.mjs';
import { readScope } from '../server/read-scope.mjs';

export function browserDebugFlags(port) {
  return Object.entries({ address: '127.0.0.1', port }).map(([key, value]) => `--remote-debugging-${key}=${value}`);
}

export class BrowserDevTools {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.onclose = null;
  }

  // Zombie targets can accept the TCP connection yet never answer the WebSocket handshake
  // (an app mid-restart leaves stale entries in /json/list); without a bound the caller
  // would wait forever and stall the session's whole command queue.
  connect(timeoutMs = timing('cdp_connect')) {
    return new Promise((resolve, reject) => {
      const signal = readScope.getStore();
      signal?.throwIfAborted();
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      this.closeReason = null;
      let opened = false;
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
      const cancel = () => { cleanup(); reject(signal.reason); try { ws.close(); } catch {} };
      const timer = setTimeout(() => { cleanup(); try { ws.close(); } catch {} reject(new Error(`CDP connect timeout: ${this.wsUrl}`)); }, timeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });
      ws.onopen = () => { opened = true; cleanup(); resolve(); };
      ws.onerror = () => { if (!opened) { cleanup(); reject(new Error(`CDP connect failed: ${this.wsUrl}`)); } };
      ws.onclose = () => {
        if (!opened) { cleanup(); reject(new Error(`CDP connect failed: ${this.wsUrl}`)); return; }
        const error = this.closeReason || new Error('CDP closed');
        const transportError = Object.assign(new Error(error.message, { cause: error }), { code: 'CDP_TRANSPORT' });
        for (const { reject } of this.pending.values()) reject(transportError);
        this.pending.clear();
        this.onclose?.(error);
      };
      ws.onmessage = ev => {
        const msg = JSON.parse(ev.data);
        if (msg.method === 'Inspector.detached') {
          this.closeReason = new Error('CDP 目标连接已解除: ' + msg.params.reason);
          ws.close();
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
        } else if (msg.method) {
          readScope.run(null, () => this.handlers.get(msg.method)?.(msg.params));
        }
      };
    });
  }

  send(method, params = {}, timeoutMs = timing('cdp_rpc')) {
    return new Promise((resolve, reject) => {
      const signal = readScope.getStore();
      signal?.throwIfAborted();
      if (this.ws?.readyState !== WebSocket.OPEN) return reject(this.closeReason || new Error('CDP 连接未打开'));
      const id = ++this.nextId;
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
      const fail = error => { if (this.pending.delete(id)) { cleanup(); reject(error); } };
      const cancel = () => fail(signal.reason);
      const timer = setTimeout(() => fail(Object.assign(new Error('CDP 调用超时: ' + method), { code: 'CDP_TRANSPORT' })), timeoutMs);
      this.pending.set(id, {
        resolve: v => { cleanup(); resolve(v); },
        reject: e => { cleanup(); reject(e); },
      });
      signal?.addEventListener('abort', cancel, { once: true });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (error) { fail(error); }
    });
  }

  on(method, fn) {
    this.handlers.set(method, fn);
  }

  async evaluate(expression, opts = {}) {
    const params = { returnByValue: true, awaitPromise: true,
      ...(opts.contextId != null ? { contextId: opts.contextId } : {}) };
    const timeout = opts.timeout ?? timing('cdp_evaluate');
    const r = await this.send('Runtime.evaluate', { ...params, expression }, timeout);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'evaluate failed');
    return r.result.value;
  }

  close() {
    try { this.ws?.close(); } catch {}
  }

}
