import { commitPwaNativeFence, executePwaSend } from './pwa-operations.mjs';
import { cdpRead } from '../cdp.mjs';
import { withOperation } from './pwa-registry.mjs';
import { diagnosticEvent, withTaskDiagnostic } from '../agent/task-diagnostics.mjs';
import { ConversationRef } from '../session/binding.mjs';
import { isWindowlessUi } from '../agents/definitions.mjs';

const requestsBySignal = new WeakMap();

class SendRequest {
  #controller = new AbortController();
  #submitted = false;

  constructor(message, selection, operation, binding, diagnostic, session) {
    this.message = message;
    this.selection = selection;
    this.operation = operation;
    this.diagnostic = diagnostic;
    this.binding = binding;
    this.session = session;
    requestsBySignal.set(this.signal, this);
  }

  get signal() { return this.#controller.signal; }

  submit() {
    if (this.#submitted) throw new Error('发送请求已提交');
    this.#submitted = true;
  }

  cancel(message) {
    if (this.#submitted || this.signal.aborted) return;
    const error = Object.assign(new Error(message), { cancelled: true });
    this.#controller.abort(error);
    return error;
  }
}

// The native caller waits for the durable fence after cancellable preparation.
export function markSendSubmitted(proof) {
  const signal = cdpRead.getStore();
  signal?.throwIfAborted();
  const request = requestsBySignal.get(signal);
  if (!request) return;
  const mark = () => {
    signal?.throwIfAborted();
    request.submit();
    if (request.diagnostic) {
      diagnosticEvent('submit', { from: request.diagnostic.state, to: 'SUBMITTING', reason: 'native_write_started' }, request.diagnostic);
      request.diagnostic.state = 'SUBMITTING';
    }
  };
  const fence = commitPwaNativeFence(request.operation?.coreId || request.diagnostic?.coreOperationId,
    request.session, request.message, proof);
  return typeof fence?.then === 'function' ? fence.then(mark) : mark();
}

export class SendLifecycle {
  #requests = new Set();
  #session;
  #fail;
  #withOperation;

  constructor(session, fail, runOperation = withOperation) {
    this.#session = session;
    this.#fail = fail;
    this.#withOperation = runOperation;
  }

  receive(message, operation, diagnostic) {
    if (this.#session.app === 'fusion') return;
    if (message.t === 'stop') {
      const selection = message.sel || this.#session.selectionKey();
      this.#cancel(request => request.selection === selection, '发送已取消，草稿已保留');
    }
    if (message.t !== 'send' || message.submit === false) return;
    const current = ConversationRef.capture(this.#session);
    const selection = message.sel || current.key;
    const request = new SendRequest(message.sel ? message : { ...message, sel: selection }, selection, operation,
      selection === current.key ? current : null, diagnostic, this.#session);
    this.#requests.add(request);
    return request;
  }

  navigating() {
    if (isWindowlessUi(this.#session.app)) this.#cancel(() => true, '会话已切换，消息未提交，草稿已保留');
  }

  disconnected() {
    this.#cancel(() => true, '连接已断开，消息未提交，草稿已保留');
  }

  async run(request, execute) {
    try {
      if (!request.signal.aborted) return await execute();
    } finally {
      this.#requests.delete(request);
    }
  }

  dispatch(request) {
    if (request.selection !== this.#session.selectionKey() || request.binding && !request.binding.isCurrent(this.#session))
      throw new Error('会话已切换，操作未执行');
    return executePwaSend(request.operation?.coreId || request.diagnostic?.coreOperationId,
      () => cdpRead.run(request.signal, () => this.#session.handle(request.message)));
  }

  #cancel(matches, message) {
    for (const request of this.#requests) {
      if (!matches(request)) continue;
      const error = request.cancel(message);
      if (!error) continue;
      const fail = () => this.#withOperation(request.operation, () => {
        diagnosticEvent('cancel', { reason: 'pwa_send_cancelled_before_submit', to: 'CANCELLED' }, request.diagnostic);
        return this.#fail(this.#session, request.message, error);
      });
      cdpRead.run(null, () => withTaskDiagnostic(request.diagnostic, fail));
    }
  }
}
