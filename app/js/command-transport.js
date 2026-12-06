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
    if ((scopedPick || ['openMenu', 'settings', 'codexInstructions', 'toggleSetting', 'params', 'pickParam', 'codexChat'].includes(obj.t))
        && !trackSettingsCommand(obj)) return false;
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
