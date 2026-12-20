/* Requests live across sockets. Only their owning computer and device can settle them. */
const desktopOperations = (() => {
  const requests = new Map();
  const sendReceiptPrefix = 'ra.pending-send.';
  function rememberSend(id, request) {
    const { computer, device, sel, requestId } = request;
    if (request.kind !== 'send' || !computer || !device || !requestId) return;
    try {
      localStorage.setItem(sendReceiptPrefix + id, JSON.stringify({ computer, device, sel, requestId, at: Date.now() }));
    } catch { /* The current tab still tracks the operation. */ }
  }
  function forgetSend(id) {
    try { localStorage.removeItem(sendReceiptPrefix + id); } catch {}
  }
  function restoreSends(link) {
    let keys;
    try { keys = Object.keys(localStorage); }
    catch { return; }
    const now = Date.now();
    for (const key of keys) {
      if (!key.startsWith(sendReceiptPrefix)) continue;
      const id = key.slice(sendReceiptPrefix.length);
      if (!id || requests.has(id)) continue;
      let row;
      try { row = JSON.parse(localStorage.getItem(key)); }
      catch { continue; } // One damaged entry must not suppress other receipts.
      if (!row || !Number.isFinite(row.at) || now - row.at > 86400000) { forgetSend(id); continue; }
      if (!owned(link, row) || typeof row.requestId !== 'string' || !row.requestId) continue;
      const { computer, device, sel, requestId } = row;
      requests.set(id, { computer, device, sel, requestId, kind: 'send', recovered: true });
    }
  }
  function register(message, computer, socket, { device = currentComputer()?.device, complete, resultType, overview, promise } = {}) {
    message.operationId ||= crypto.randomUUID();
    if (requests.has(message.operationId)) return false;
    const request = { computer, device, kind: message.t, sel: message.sel, requestId: message.requestId,
      revision: 0, deferred: null, complete, resultType, overview, promise,
      ...(message.t === 'pickMenu' && message.settingsContract !== 1 && { settingsOwner: captureSettingOwner() }) };
    requests.set(message.operationId, request);
    rememberSend(message.operationId, request);
    socket.sendCommand(message);
    return true;
  }
  function owned(link, request) {
    return !!request.computer && !!request.device && request.computer === link.expectedId && request.device === link.auth?.device;
  }
  function defer(request, result) {
    const last = request.deferred;
    const revision = value => value.events.reduce((max, event) => Math.max(max, event.revision), 0);
    if (!last || !last.done && (result.done || revision(result) >= revision(last))) request.deferred = result;
  }
  function receive(link, result) {
    const request = requests.get(result.id);
    if (!request || !owned(link, request)) return;
    if (request.settingsOwner && !ownsSettingReply(request.settingsOwner)) {
      if (result.done) requests.delete(result.id);
      return;
    }
    const foreground = !!link.receive && currentComputer()?.id === request.computer;
    if (request.recovered) {
      if (!foreground || !windowReady || viewSel !== request.sel) return defer(request, result);
      request.deferred = null;
      if (!result.done) return;
      const ack = result.events.findLast(({ message }) => message.requestId === request.requestId && message.t === 'sent'
        && !message.pending && (message.messageId || message.queueId));
      status(!ack ? '上次发送结果未确认，请先核对电脑对话' : ack.message.queued ? '上次消息已进入原生队列' : '上次消息已被 Agent 接收', !!ack);
      requests.delete(result.id);
      if (ack) forgetSend(result.id);
      return;
    }
    if (!request.complete && (request.kind !== 'send' && !foreground || result.unknown && foreground && !windowReady && mode !== 'terminal')) {
      return defer(request, result);
    }
    request.deferred = null;
    for (const event of result.events.slice().sort((a, b) => a.revision - b.revision)) {
      if (event.revision <= request.revision) continue;
      request.revision = event.revision;
      const message = event.message;
      if (request.complete) {
        if (message.t === request.resultType) {
          // Callback-driven requests consume one typed result.
          requests.delete(result.id);
          request.complete(message);
          return;
        }
      } else if (message.t === 'sent') confirmSent(message, true, request.computer);
      else if (message.t === 'sendFailed') receiveSendFailure(message, request.computer);
      else if (foreground && (message.t !== 'status' || result.sel === viewSel && request.sel === viewSel)) link.receive(message);
    }
    if (result.done) finish(result.id, request);
  }
  function finish(id, request) {
    requests.delete(id);
    if (request.kind === 'send' && !pendingSends.has(request.requestId)) forgetSend(id);
    if (request.complete)
      request.complete({ ok: false, error: '操作结果无法确认，请先核对电脑上的状态。', requestId: request.requestId });
    else if (request.kind === 'send')
      confirmSent({ requestId: request.requestId, pending: true, message: '请先核对电脑端原对话，草稿已保留' }, true, request.computer);
    else if (request.kind === 'question' || request.kind === 'codexRequest')
      finishQuestion({ requestId: request.requestId, ok: false, unknown: true, error: '回答结果无法确认，请核对原生问题' });
    else if (request.kind === 'click' && permissionSubmissions.has(request.requestId))
      finishPermission({ requestId: request.requestId, unknown: true });
    else if (request.kind === 'opencodeQuestion')
      finishOpenCodeQuestion({ requestId: request.requestId, ok: false, unknown: true, error: '回答结果无法确认，请核对原生问卷' });
  }
  return Object.freeze({
    register, receive,
    remove: id => requests.delete(id),
    find: predicate => [...requests.values()].find(predicate),
    get size() { return requests.size; },
    deliverDeferred(link) {
      for (const request of requests.values()) if (request.deferred && owned(link, request)) receive(link, request.deferred);
    },
    lookup(link) {
      restoreSends(link);
      const ids = [], questionIds = [], pendingIds = [];
      for (const [id, request] of requests) {
        if (request.computer !== link.expectedId) continue;
        if (!owned(link, request)) {
          finish(id, request);
          continue;
        }
        if (link.auth.selectiveOperations) pendingIds.push(id);
        else if (request.kind === 'send') ids.push(id);
        else if ((request.kind === 'question' || request.kind === 'codexRequest') && questionSubmissions.has(request.requestId)) questionIds.push(id);
      }
      if (pendingIds.length || ids.length || questionIds.length) link.send({ t: 'operationLookup', pendingIds, ids, questionIds });
    },
  });
})();
const sendDesktopOperation = (message, computer = currentComputer()?.id || '', socket = ws, options) =>
  desktopOperations.register(message, computer, socket, options);
const receiveDesktopOperation = (link, result) => desktopOperations.receive(link, result);
const deliverDeferredOperations = link => desktopOperations.deliverDeferred(link);
const replayDesktopOperations = link => desktopOperations.lookup(link);
