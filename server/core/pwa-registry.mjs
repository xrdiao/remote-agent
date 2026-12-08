import { commitPwaSendReceipt, replayPwaSend, reservePwaSend } from './pwa-operations.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { currentTaskDiagnostic, diagnosticEvent, withTaskDiagnostic } from '../agent/task-diagnostics.mjs';
import { desktopAction as isDesktopAction } from '../../lib/shared-rules.mjs';
import { bindConnectionDelivery } from '../session/connection-view.mjs';
import { controlLogEntry, controlLogOutcome } from '../control-log.mjs';

const results = new Set(['status', 'sent', 'sendFailed', 'queueDone', 'questionDone', 'opencodeQuestionDone', 'menuPicked', 'settingsResult', 'saved', 'computerFileDone', 'sessionBatchProgress', 'codexArchived', 'clickDone', 'overviewManaged', 'termCreated', 'termRemoved', 'termError']);
const terminalResults = new Set(['overviewManaged', 'computerFileDone', 'sendFailed', 'termCreated', 'termRemoved', 'termError']);
const computerActions = new Set(['saveComputerFile', 'computerFileAction', 'newTerminal', 'closeTerminal']);
const auditReceipts = {
  overviewManage: 'overviewManaged', saveComputerFile: 'saved', saveFile: 'saved',
  computerFileAction: 'computerFileDone', newTerminal: 'termCreated', closeTerminal: 'termRemoved',
  queue: 'queueDone', question: 'questionDone', codexRequest: 'questionDone',
  opencodeQuestion: 'opencodeQuestionDone', pickMenu: 'menuPicked',
  codexArchive: 'codexArchived', click: 'clickDone', send: 'sent',
};

function confirmedAuditReceipt(kind, message) {
  if (!Object.hasOwn(auditReceipts, kind) || (auditReceipts[kind] !== message.t && !(kind === 'pickMenu' && message.t === 'settingsResult')) || message.pending) return false;
  if (kind === 'send') return !!(message.messageId || message.queueId);
  if (kind === 'click') return message.clicked === true;
  return message.ok === true || ['termCreated', 'termRemoved', 'codexArchived'].includes(message.t);
}

export function desktopAction(session, message) {
  return isDesktopAction(message, session.app, session.mode);
}

const after = (value, apply) => typeof value?.then === 'function' ? value.then(apply) : apply(value);

const approvalActions = new Set(['question', 'codexRequest', 'opencodeQuestion']);
function beginPwaDiagnostic(session, message, originOperationId) {
  const action = message.t;
  if (!(action === 'send' && message.submit !== false) && action !== 'stop' && !approvalActions.has(action)) return;
  const trace = { source: 'pwa', device: session.deviceId, app: session.app,
    windowId: session.windowId, threadId: session.threadId, action,
    operationId: message.operationId || randomUUID(), originOperationId, requestId: message.requestId,
    state: action === 'send' ? 'QUEUED' : undefined };
  const phase = action === 'send' ? 'dispatch' : action === 'stop' ? 'cancel' : 'approval';
  diagnosticEvent(phase, {
    action, mode: message.when, request_id: trace.requestId,
    expected_turn_id: message.expectedCodexTurnId ?? message.devinTurnId,
    reason: action === 'send' ? 'pwa_send_enqueued' : action === 'stop' ? 'cancel_preflight' : 'approval_preflight',
  }, trace);
  return trace;
}

function pwaReceipt(trace, message) {
  if (trace?.source !== 'pwa' || trace.requestId && trace.requestId !== message.requestId) return;
  if (trace.action === 'send' && ['sent', 'sendFailed'].includes(message.t)) {
    const [app, windowId, threadId] = String(message.sel || '').split('|');
    const acknowledged = message.t === 'sent' && !message.pending && !!(message.messageId || message.queueId);
    const to = acknowledged ? 'ACKNOWLEDGED' : message.cancelled ? 'CANCELLED'
      : message.unknown || message.pending || message.t === 'sent' ? 'UNKNOWN' : 'FAILED';
    const reason = acknowledged ? (message.queued && message.queueId ? 'queue_receipt' : 'readback_matched') : to === 'CANCELLED' ? 'pwa_send_cancelled_before_submit'
      : to === 'FAILED' ? (trace.state === 'QUEUED' ? 'pwa_send_preflight_failed' : 'native_write_rejected') : 'readback_unconfirmed';
    const turn = message.turnId ?? message.native_submit_observation?.native_turn_id;
    if (acknowledged && turn != null && app === trace.app) {
      trace.nativeTurnId = turn;
      trace.windowId = windowId || trace.windowId;
      trace.threadId = message.thread || threadId || trace.threadId;
    }
    diagnosticEvent('state', {
      reason, from: trace.state, to, native_message_id: message.messageId, queue_id: message.queueId,
      native_turn_id: turn, request_id: message.requestId,
      ...message.native_submit_observation,
      ...(app === trace.app && { window_id: windowId || trace.windowId, thread_id: message.thread || threadId || trace.threadId }),
    }, trace);
    trace.state = to;
  }
  if (approvalActions.has(trace.action) && ['questionDone', 'opencodeQuestionDone'].includes(message.t))
    diagnosticEvent('approval', { reason: message.ok ? 'approval_answered'
      : message.unknown ? 'native_approval_submit_unconfirmed' : 'approval_rejected', request_id: message.requestId }, trace);
}

class DesktopOperation {
  #events = new Map();
  #revision = 0;
  #awaitingReceipt = false;
  #done = false;
  #publish;
  #audit;
  #pendingDurable;
  #durabilityFailed = false;

  constructor(session, message, publish, diagnostic, coreId) {
    const computerAction = computerActions.has(message.t);
    this.id = message.operationId;
    this.deviceId = session.deviceId;
    this.kind = message.t;
    this.app = computerAction ? '' : message.t === 'overviewManage' ? String(message.win).split(':')[0] : session.app;
    this.sel = computerAction ? '' : message.sel || session.selectionKey();
    this.requestId = message.requestId;
    this.diagnostic = diagnostic;
    this.coreId = coreId;
    this.signature = createHash('sha256').update(JSON.stringify(message)).digest('hex');
    this.#publish = publish;
    this.#audit = controlLogEntry({ source: 'pwa', device: this.deviceId, id: this.id,
      action: this.kind, at: Date.now() });
  }

  get done() { return this.#done; }

  failSavePreflight(session, message, reason) {
    if (this.#done || !this.#audit || this.kind !== 'saveComputerFile'
        || session.deviceId !== this.deviceId || message.operationId !== this.id
        || typeof this.requestId !== 'string' || !this.requestId || message.requestId !== this.requestId) return;
    controlLogOutcome(this.#audit, this.kind, 'FAILED', reason);
    this.#audit = undefined;
  }

  expectReceipt() {
    if (!this.#done) this.#awaitingReceipt = true;
  }

  releaseReceipt() { this.#awaitingReceipt = false; }

  packet() {
    return { t: 'operation', id: this.id, kind: this.kind, app: this.app, sel: this.sel,
      requestId: this.requestId, done: this.#done, events: [...this.#events.values()] };
  }

  publish(client) {
    return after(this.#pendingDurable, () => this.#publish(this.#durabilityFailed
      ? { ...this.packet(), done: true, unknown: true, events: [] } : this.packet(), client));
  }

  #store(frame, message) {
    const effect = () => !this.#durabilityFailed
      && commitPwaSendReceipt(this.coreId, frame, message, this.deviceId);
    const pending = after(this.#pendingDurable, effect);
    if (typeof pending?.then === 'function') {
      this.#pendingDurable = pending.catch(error => {
        this.#durabilityFailed = true;
        diagnosticEvent('receipt', { reason: 'native_receipt_unconfirmed', native_reason: error }, this.diagnostic);
      });
    }
  }

  emit(message) {
    if (this.#done) return;
    pwaReceipt(this.diagnostic, message);
    if (this.#audit && confirmedAuditReceipt(this.kind, message)
        && (!this.requestId || message.requestId === this.requestId)) {
      controlLogOutcome(this.#audit, this.kind, 'ACKNOWLEDGED');
      this.#audit = undefined;
    }
    const sel = this.kind === 'send' && (message.t === 'sent' || message.t === 'sendFailed' && message.materializedFrom === this.sel) ? message.sel || this.sel : this.sel;
    this.#events.set(message.t, { revision: ++this.#revision, message: { ...message, sel, app: this.app } });
    if (terminalResults.has(message.t) || message.t === 'sent' && !message.pending) this.#complete();
    if (this.kind === 'send' && ['sent', 'sendFailed'].includes(message.t))
      this.#store(this.#done ? this.packet() : undefined, message);
    this.publish();
  }

  finish() {
    if (!this.#awaitingReceipt) {
      if (!this.#done && this.kind === 'send' && !this.#events.has('sent') && !this.#events.has('sendFailed'))
        diagnosticEvent('state', { from: this.diagnostic?.state, to: 'UNKNOWN', reason: 'native_receipt_unconfirmed' }, this.diagnostic);
      if (!this.#done && this.kind === 'send' && !this.#events.size) this.#store();
      this.#complete();
    }
    this.publish();
  }

  #complete() {
    this.#done = true;
    this.#awaitingReceipt = false;
  }
}

// Operation results belong to the paired entry across WebSocket and Session replacement.
export class OperationRegistry {
  #entries = new Map();
  #context = new AsyncLocalStorage();
  #completedLimit;

  constructor({ completedLimit = 100 } = {}) {
    this.#completedLimit = completedLimit;
  }

  current() { return this.#context.getStore(); }

  run(operation, action) {
    return this.#context.run(operation, () => operation?.diagnostic
      ? withTaskDiagnostic(operation.diagnostic, action) : action());
  }

  bind(action) {
    const operation = this.current(), diagnostic = currentTaskDiagnostic();
    return bindConnectionDelivery((...args) => this.run(operation, () => withTaskDiagnostic(diagnostic, () => action(...args))));
  }

  diagnostic(session, message) {
    const turn = message.expectedCodexTurnId ?? message.devinTurnId;
    let origin;
    if (message.t === 'stop' && turn != null && session.threadId
        && (!message.sel || message.sel === session.selectionKey())) {
      const requests = this.#entries.get(session.deviceId)?.requests.values() || [];
      const matches = [...requests].map(operation => operation.diagnostic).filter(trace =>
        trace?.action === 'send' && trace.app === session.app && trace.windowId === session.windowId
        && trace.threadId === session.threadId && trace.nativeTurnId === turn);
      if (matches.length === 1) origin = matches[0].operationId;
    }
    return beginPwaDiagnostic(session, message, origin);
  }

  begin(session, message) {
    const id = message.operationId;
    if (!id) {
      return after(reservePwaSend(session, message), durable => durable?.conflict ? { collision: true }
        : durable?.replay ? { duplicate: true } : durable ? { coreId: durable.id } : null);
    }
    const submittedSend = message.t === 'send' && message.submit !== false;
    const eligible = desktopAction(session, message);
    if (!eligible && !submittedSend) return null;
    const owner = this.#entries.get(session.deviceId);
    const previous = owner?.requests.get(id);
    const evictedSend = owner?.evictedSends.has(id);
    const previousKind = previous?.kind || (evictedSend ? 'send' : null);
    if (previousKind && previousKind !== message.t) {
      // STOP is safe to dispatch without claiming an earlier SEND's ID.
      if (previousKind === 'send' && message.t === 'stop') return null;
      return { collision: true };
    }
    // A retained SEND is still a duplicate after the session changes app or mode.
    if (previous) {
      if (previous.signature !== createHash('sha256').update(JSON.stringify(message)).digest('hex')) return { collision: true };
      previous.publish();
      return { operation: previous, duplicate: true };
    }
    if (evictedSend) {
      this.#unknown(session.client, id, 'send');
      return { duplicate: true };
    }
    if (!eligible) return null;
    return after(reservePwaSend(session, message), durable => {
      if (durable?.conflict) return { collision: true };
      if (durable?.replay) {
        if (durable.frame && session.client) this.#publish([session.client], durable.frame);
        else this.#unknown(session.client, id, 'send');
        return { duplicate: true };
      }
      const entry = owner || this.#entry(session.deviceId);
      const operation = new DesktopOperation(session, message, (packet, client) => {
        this.#publish(client ? [client] : entry.clients, packet);
        if (packet.done) this.#trim(entry);
      }, this.diagnostic(session, message), durable?.id);
      entry.requests.set(id, operation);
      return { operation, duplicate: false };
    });
  }

  capture(session, message) {
    const operation = this.current();
    if (!operation || operation.deviceId !== session.deviceId || !results.has(message.t)) {
      const trace = currentTaskDiagnostic();
      if (trace?.device === session.deviceId) {
        pwaReceipt(trace, message);
        if (trace.action === 'send' && ['sent', 'sendFailed'].includes(message.t)) {
          const pending = commitPwaSendReceipt(trace.coreOperationId, undefined, message, trace.device);
          if (typeof pending?.then === 'function') {
            const deliver = bindConnectionDelivery(frame => this.run(undefined, () => withTaskDiagnostic(undefined,
              () => session.emit(frame))));
            void pending.then(() => deliver(message), () => deliver({ t: 'sendFailed', requestId: message.requestId,
              sel: message.sel, unknown: true, message: '提交回执待确认' }));
            return true;
          }
        }
      }
      return false;
    }
    operation.emit(message);
    return true;
  }

  subscribe(deviceId, client, replay = true) {
    const owner = this.#entry(deviceId);
    owner.clients.add(client);
    if (replay) for (const operation of owner.requests.values()) operation.publish(client);
    return () => owner.clients.delete(client);
  }

  lookup(deviceId, client, ids, kinds = null) {
    const requests = this.#entry(deviceId).requests;
    for (const id of ids) {
      if (typeof id !== 'string') continue;
      const request = requests.get(id);
      if (request && (!kinds || kinds.includes(request.kind))) {
        if (request.kind === 'send') diagnosticEvent('reconcile', { reason: 'operation_receipt_lookup', to: request.diagnostic?.state }, request.diagnostic);
        request.publish(client);
      } else {
        const frame = (!kinds || kinds.includes('send')) && replayPwaSend(deviceId, id);
        const deliver = resolved => resolved ? this.#publish([client], resolved) : this.#unknown(client, id, kinds?.[0]);
        if (typeof frame?.then === 'function') void frame.then(deliver, () => deliver(null));
        else deliver(frame);
      }
    }
  }

  #entry(deviceId) {
    if (!this.#entries.has(deviceId)) this.#entries.set(deviceId, { clients: new Set(), requests: new Map(), evictedSends: new Set() });
    return this.#entries.get(deviceId);
  }

  #publish(targets, message) {
    const packet = JSON.stringify(message);
    for (const target of targets) if (target.readyState === 1) target.send(packet);
  }

  #unknown(client, id, kind) {
    if (client) this.#publish([client], { t: 'operation', id, kind, unknown: true, done: true, events: [] });
  }

  #trim(owner) {
    const completed = [...owner.requests.values()].filter(request => request.done);
    for (const old of completed.slice(0, Math.max(0, completed.length - this.#completedLimit))) {
      owner.requests.delete(old.id);
      // Keep the identity after its event history is retired so a repeat cannot send again.
      if (old.kind === 'send') owner.evictedSends.add(old.id);
    }
  }
}

const registry = new OperationRegistry();
export const currentOperation = () => registry.current();
export const withOperation = (operation, action) => registry.run(operation, action);
export const captureSavePreflightFailure = (session, message, reason) =>
  registry.current()?.failSavePreflight(session, message, reason);
export const bindOperation = action => registry.bind(action);
export const pwaDiagnostic = (session, message) => registry.diagnostic(session, message);
export const beginOperation = (session, message) => registry.begin(session, message);
export const captureOperation = (session, message) => registry.capture(session, message);
export const subscribeOperations = (deviceId, client, replay) => registry.subscribe(deviceId, client, replay);
export const lookupOperations = (deviceId, client, ids, kinds) => registry.lookup(deviceId, client, ids, kinds);
