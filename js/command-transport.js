/* Foreground command routing and command-specific correlation fields. */
function signedCommands(socket, scope, connection, onError) {
  const prefix = ['ra-command-v1', scope, connection].join('\n') + '\n';
  let sequence = 0, pending = Promise.resolve();
  return message => {
    if (socket.readyState !== WebSocket.OPEN) return;
    const payload = JSON.stringify(message);
    pending = pending.then(async () => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const number = ++sequence;
      const signature = await signEntry(prefix + number + '\n' + payload);
      if (socket.readyState === WebSocket.OPEN) socket.send(number + '.' + signature + '\n' + payload);
    }).catch(onError);
  };
}

const desktopAction = message => RemoteAgentRules.desktopAction(message, currentApp, mode);
function send(obj, target) {
  const computer = currentComputer();
  if (ws && ws.readyState === 1 && authed) {
    const link = computer && linkForComputerKey(computer.key);
    if (link?.socket !== ws || !ownsComputerLink(link, computer)) {
      status('电脑授权或连接已变化', false);
      return false;
    }
  }
  if (computer?.hubReadOnly && !hubDisplayAllowed(computer, obj)) {
    status('该 Hub 节点仅允许查看', false);
    return false;
  }
  if (!['terminals', 'openTerminal', 'closeTerminal', 'newTerminal', 'termWrite', 'termResize', 'termSend', 'termComplete', 'termHistory'].includes(obj.t)) obj.sel ??= viewSel;
  if (['attach', 'openAgent', 'openProject', 'newProject'].includes(obj.t)) beginNavigation(obj, target);
  if (obj.t === 'attach') {
    const name = agentNames[String(obj.id || '').split(':')[0]];
    if (name) $('titleText').textContent = name + '…';
  }
  if (obj.t === 'docs') {
    obj.requestId = ++docsRequest;
    docsPending = { id: obj.requestId, sel: viewSel, computer: computer?.id || '' };
  }
  if (ws && ws.readyState === 1 && authed) {
    const scopedPick = obj.t === 'pickMenu' && (['model', 'effort', 'fast'].includes(obj.kind)
      || obj.kind === 'permission' && permissionMenuReceipt());
    if (scopedPick) {
      clearSwitchWatch();
      status(obj.kind === 'fast' ? '设置中…' : '切换中…');
    }
    if (Object.hasOwn(RemoteAgentRules.settingCommands, obj.t)
        && (obj.t !== 'pickMenu' || scopedPick || ws.settingsContract === 1) && !trackSettingsCommand(obj)) return false;
    if (obj.t === 'send' && obj.submit !== false) {
      obj.operationId ||= crypto.randomUUID();
      if (computer?.id && computer.device) {
        try { store.set('task-diagnostics-last:' + computer.id + ':' + computer.device, obj.operationId); } catch {}
      }
    }
    if (desktopAction(obj)) return sendDesktopOperation(obj);
    else ws.sendCommand(obj);
    return true;
  }
  status('未连接', false);
  return false;
}

// A request belongs to one physical socket. Closing it hands receipt recovery
// back to the caller with the same operation identity, never a replay.
const commandReplies = new WeakMap();
function retireCommandReplies(socket) {
  const replies = commandReplies.get(socket);
  if (!replies) return;
  commandReplies.delete(socket);
  for (const settle of replies.values()) settle(Error('operation_receipt_unconfirmed'));
}
function receiveCommandResult(link, message) {
  commandReplies.get(link.socket)?.get(message.requestId)?.(null, link, message.result);
}
function socketCommand(link, command) {
  const { socket, expectedId, auth: { device } } = link;
  const requestId = crypto.randomUUID();
  let replies = commandReplies.get(socket);
  if (!replies) commandReplies.set(socket, replies = new Map());
  return new Promise((resolve, reject) => {
    const settle = (error, owner, result) => {
      if (!error && (owner !== link || owner.expectedId !== expectedId || owner.auth?.device !== device)) return;
      if (!replies.delete(requestId)) return;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => settle(Error('operation_receipt_unconfirmed')), 35000);
    replies.set(requestId, settle);
    try { socket.sendCommand({ t: 'command', requestId, command }); }
    catch (error) { settle(error); }
  });
}
async function requestRelayCommand(computer, action, params, { httpOnly = false } = {}) {
  if (!currentComputerRoute(computer)) throw Error('电脑授权或连接已变化');
  const command = { v: 1, action, params };
  const link = linkForComputerKey(computer.key);
  let result;
  if (!httpOnly && !computer.hub && link?.authed && link.socket?.readyState === 1 && link.socket.commandApi === 1) {
    if (!ownsComputerLink(link, computer)) throw Error('电脑授权或连接已变化');
    result = await socketCommand(link, command);
  } else {
    const response = await post('/api/command', command, { computer, timeout: 65000, redirect: 'error' });
    result = await response.json();
  }
  if (!currentComputerRoute(computer)) throw Error('电脑授权或连接已变化');
  return result;
}
