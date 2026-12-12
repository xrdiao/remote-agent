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
  if (currentComputer()?.hubReadOnly && !hubDisplayAllowed(currentComputer(), obj)) {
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
    docsPending = { id: obj.requestId, sel: viewSel, computer: currentComputer()?.id || '' };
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
      const computer = currentComputer();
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

const commandReplies = new Map();
function receiveCommandResult(link, message) {
  const pending = commandReplies.get(message.requestId);
  if (pending?.socket !== link.socket || pending.device !== link.auth?.device) return;
  commandReplies.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve(message.result);
}

async function requestRelayCommand(computer, action, params, { httpOnly = false } = {}) {
  const command = { v: 1, action, params };
  const link = linkForComputerKey(computer.key);
  if (!httpOnly && !computer.hub && link?.authed && link.socket?.commandApi === 1) {
    const requestId = crypto.randomUUID(), socket = link.socket;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        commandReplies.delete(requestId);
        reject(Error('operation_receipt_unconfirmed'));
      }, 35000);
      commandReplies.set(requestId, { socket, device: link.auth.device, resolve, timer });
      socket.sendCommand({ t: 'command', requestId, command });
    });
  }
  const response = await post('/api/command', command, { computer, timeout: 65000, redirect: 'error' });
  return response.json();
}
