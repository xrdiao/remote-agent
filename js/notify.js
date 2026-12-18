/* ---------- notifications ---------- */
// Android app: its own background listener. iOS app: APNs through the native shell. Elsewhere: Web Push (iPhone only from the home-screen app).
const nativeNotify = () => Boolean(window.AgentRemoteApp?.setNotify);
const iosPush = () => Boolean(window.AgentRemoteApp?.pushRegister);
const webPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
let notifyOn = false;
let notifySubscribed = false;
let notifyGeneration = 0;
function beginNotifyOperation() {
  const generation = ++notifyGeneration, key = currentComputer()?.key;
  return () => generation === notifyGeneration && key === currentComputer()?.key;
}

const serviceWorkerRegistration = () => {
  if (window.agentRemoteServiceWorker) return window.agentRemoteServiceWorker;
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return (window.agentRemoteServiceWorker = Promise.resolve(null));
  return (window.agentRemoteServiceWorker = navigator.serviceWorker.register('sw.js?v=' + APP_VERSION, { updateViaCache: 'none' }).catch(error => {
    window.agentRemoteServiceWorkerError = error;
    return null;
  }));
};
serviceWorkerRegistration();
const swReady = async () => {
  let registration;
  try {
    const registrationAttempt = serviceWorkerRegistration().then(reg => reg ? navigator.serviceWorker.ready : null);
    registration = await Promise.race([
      navigator.serviceWorker.ready,
      registrationAttempt,
      sleep(5000).then(() => { throw new Error('Service Worker 注册超时'); }),
    ]);
  } catch (error) {
    const reason = window.agentRemoteServiceWorkerError || error;
    throw new Error(reason?.message || String(reason) || 'Service Worker 注册失败');
  }
  if (!registration) {
    const reason = window.agentRemoteServiceWorkerError;
    throw new Error(reason?.message || 'Service Worker 注册失败');
  }
  return registration;
};
const pushScope = () => new URL('push/' + encodeURIComponent(currentComputer().id) + '/', location.href).href;
const pushKeyMatches = (sub, key) => {
  const actual = new Uint8Array(sub.options.applicationServerKey), expected = b64u(key);
  return actual.length === expected.length && actual.every((byte, i) => byte === expected[i]);
};
const pushSub = async () => {
  if (!webPush()) return null;
  const scope = pushScope(), registrations = await navigator.serviceWorker.getRegistrations();
  return registrations.find(reg => reg.scope === scope)?.pushManager.getSubscription() || null;
};
async function pushRegistration() {
  const reg = await navigator.serviceWorker.register('push-sw.js?v=' + APP_VERSION.slice(1), { scope: pushScope(), updateViaCache: 'none' });
  if (!reg.active) {
    const worker = reg.installing || reg.waiting;
    await new Promise((resolve, reject) => {
      const changed = () => {
        if (worker.state === 'activated' || worker.state === 'redundant') {
          worker.removeEventListener('statechange', changed);
          if (worker.state === 'activated') resolve();
          else reject(new Error('通知 Service Worker 安装失败'));
        }
      };
      worker.addEventListener('statechange', changed); changed();
    });
  }
  return reg;
}
const nativeConfig = () => JSON.stringify({ app: appAddress(), key: store.get('key') || '', token: store.get('token') || '', id: currentComputer()?.id || '' });

// After every connect, read this device's saved setting without enabling a retained subscription.
async function syncNotify() {
  const current = beginNotifyOperation();
  try {
    if (nativeNotify()) {
      if (currentComputer()?.hub) {
        notifyOn = notifySubscribed = false;
        return paintNotifySwitch();
      }
      notifyOn = window.AgentRemoteApp.notifyEnabled();
      if (notifyOn) window.AgentRemoteApp.setNotify(nativeConfig());
    } else if (iosPush()) {
      const response = await api('/api/push/state');
      if (!response.ok) throw new Error('读取通知状态失败');
      const state = await response.json();
      if (!current()) return;
      notifySubscribed = state.subscribed;
      notifyOn = state.enabled;
    } else {
      const [response, sub] = await Promise.all([api('/api/push/state'), pushSub()]);
      if (!response.ok) throw new Error('读取通知状态失败');
      const state = await response.json();
      if (!current()) return;
      notifySubscribed = Boolean(sub) && pushKeyMatches(sub, state.key)
        && sub.endpoint === state.endpoint && state.subscriptionKey === state.key;
      notifyOn = state.enabled && notifySubscribed;
    }
  } catch {}
  if (current()) paintNotifySwitch();
}

// Reflect the confirmed notification state into an open main-menu sheet.
function paintNotifySwitch() {
  const row = $('notifySwitchRow');
  if (!row) return;
  row.setAttribute('aria-checked', String(notifyOn));
  row.querySelector('.switch')?.classList.toggle('on', notifyOn);
}

async function enableNotify() {
  const current = beginNotifyOperation();
  if (nativeNotify()) {
    window.AgentRemoteApp.setNotify(nativeConfig());
    notifyOn = true;
    setTimeout(() => { if (current() && window.AgentRemoteApp.listenStatus?.() !== 'connected') showBgSheet(); }, 4000);
    return status('通知已开启，正在连接电脑。请在手机的电池设置里允许本 App 后台运行，否则切到后台后会收不到通知');
  }
  if (iosPush()) {
    try {
      const reg = await window.AgentRemoteApp.pushRegister();
      if (!current()) return;
      const r = await post('/api/push/apns', reg);
      if (!current()) return;
      if (!r.ok) throw new Error((await r.json()).error || '注册失败');
      notifySubscribed = true;
      notifyOn = true;
      return status('通知已开启');
    } catch (e) {
      if (current()) return status('开启通知失败：' + e.message, false);
      return;
    }
  }
  if (inApp) return status('请先在菜单里更新安卓 App，新版才支持通知', false);
  if (!webPush()) {
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    return status(ios && !standalone ? 'iPhone 要先「分享 → 添加到主屏幕」，从桌面图标打开后才能开启通知' : '这个浏览器不支持通知', false);
  }
  // Must be the first await: iOS only shows the permission prompt directly inside a tap.
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (!current()) return;
  if (permission !== 'granted') return status('没有通知权限，请在系统设置里允许本 App 发通知', false);
  try {
    const response = await api('/api/push/key');
    if (!response.ok) throw new Error('读取通知公钥失败');
    const { key } = await response.json();
    if (!current()) return;
    const reg = await pushRegistration();
    if (!current()) return;
    let sub = await reg.pushManager.getSubscription();
    if (sub && !pushKeyMatches(sub, key)) {
      await sub.unsubscribe();
      sub = null;
    }
    if (!current()) return;
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u(key) });
    if (!current()) return;
    const r = await post('/api/push/subscribe', { sub: sub.toJSON(), applicationServerKey: key });
    if (!current()) return;
    if (!r.ok) throw new Error((await r.json()).error || '注册失败');
    notifySubscribed = true;
    notifyOn = true;
    status('通知已开启');
  } catch (e) {
    if (current()) status('开启通知失败：' + e.message, false);
  }
}

async function disableNotify() {
  const current = beginNotifyOperation();
  if (nativeNotify()) window.AgentRemoteApp.setNotify('');
  else {
    const response = await post('/api/push/state', { enabled: false });
    if (!current()) return;
    if (!response.ok) throw new Error('关闭通知失败，请重试');
  }
  notifyOn = false;
  status('通知已关闭');
}

function noticeTarget(raw) {
  if (!raw) return null;
  let win = String(raw), computer = '', windowId = '', threadId = '', project, background = false, phoneConversation = false;
  if (win.startsWith('{')) {
    try {
      const o = JSON.parse(win);
      if (o.taskId || o.gateId) {
        const target = RemoteAgentRules.notificationTarget(o);
        return target.computer && (target.taskId || target.gateId)
          ? { ...target, ...(o.viaHub === true && { viaHub: true }) } : null;
      }
      win = o.win || '';
      computer = o.computer || '';
      windowId = o.windowId || '';
      threadId = o.threadId || '';
      project = o.project;
      background = o.background === true;
      phoneConversation = o.phoneConversation === true;
    } catch { return null; }
  }
  return win ? { computer, win, windowId, threadId, ...(project ? { project } : {}), ...(background ? { background } : {}),
    ...(phoneConversation ? { phoneConversation } : {}) } : null;
}
function rememberNotice(raw) {
  const n = noticeTarget(raw);
  if (!n) return false;
  const list = loadComputers(), current = currentComputer();
  const here = n.computer ? list.find(c => c.id === n.computer) : current;
  if (!here) { status('通知来源电脑未配对，请从电脑列表连接', false); return false; }
  const selection = { win: n.win, windowId: n.windowId, threadId: n.threadId };
  const next = { ...here, ...selection };
  if (here.hub) updateHubComputerRecord(here, selection);
  saveComputers(list.map(c => c.key === here.key ? next : c), current?.key);
  if (here.key === current?.key) store.set('window', n.win);
  ovConversationOpened(!n.background, { ...n, computer: here.id });
  return n.project ? { ...next, project: n.project } : next;
}
function sameWinTarget(a, b) {
  return !!a && !!b && ['computer', 'win', 'windowId', 'threadId'].every(key => (a[key] || '') === (b[key] || ''))
    && (a.project?.root || '') === (b.project?.root || '') && (a.project?.host || '') === (b.project?.host || '');
}
function winTargetPending(target) {
  return authed && ws?.readyState === 1 && selectedConversation.navigation?.generation === connGen && sameWinTarget(selectedConversation.navigation.target, target);
}
function openWin(id) {
  const parsed = noticeTarget(id);
  if (!parsed) return false;
  if (parsed.taskId || parsed.gateId) {
    if (typeof openOverviewNotice !== 'function') { pendingNotice = id; return false; }
    const computer = ovTaskComputer(parsed);
    if (computer?.discovery && new URL(computer.discovery).origin !== location.origin) {
      const url = new URL('./', computer.discovery);
      url.hash = new URLSearchParams({ win: id }).toString();
      openComputerEntry(url.href, computer.id);
      return true;
    }
    return openOverviewNotice(parsed);
  }
  const before = currentComputer()?.id;
  const target = { ...parsed, computer: parsed.computer || before || '' };
  if (loadComputers().find(c => c.id === target.computer)?.hubReadOnly) {
    status('该 Hub 节点为只读，请查看会话摘要。', false);
    return false;
  }
  const here = rememberNotice(id);
  if (!here) return false;
  if (before !== here.id) {
    if (here.discovery && new URL(here.discovery).origin !== location.origin) {
      const url = new URL('./', here.discovery);
      url.hash = new URLSearchParams({ win: id }).toString();
      openComputerEntry(url.href, here.id);
    } else {
      pendingNotice = id;
      useComputer(loadComputers().findIndex(c => c.id === here.id));
    }
    return true;
  }
  if (target.phoneConversation || mode !== 'chat') closeSheet();
  if (mode !== 'chat') setMode('chat', false);
  if (!authed) { pendingNotice = id; return false; }
  if (winTargetPending(target)) return true;
  const reuse = agentFlag(currentApp, 'window', 'resumeThreadSocket') && !target.project && winTargetReady({ ...target, threadId: undefined });
  if (reuse && here.threadId) return openPickedSession(`thread:${here.windowId}:${here.threadId}`, '', false, target);
  return send({ t: 'attach', id: here.win, windowId: here.windowId || '', threadId: here.threadId || '', ...(here.project ? { project: here.project } : {}) }, target);
}
function openPendingNotice() {
  const notice = window.AgentRemoteApp?.takeOpenWin?.() || pendingNotice;
  if (!notice) return false;
  const target = noticeTarget(notice);
  if ((target?.gateId || target?.taskId) && !ovTaskComputer(target)?.relay) {
    pendingNotice = notice;
    return false;
  }
  pendingNotice = '';
  return openWin(notice);
}
function restoreOverviewNotice() {
  pendingNotice ||= window.AgentRemoteApp?.takeOpenWin?.() || '';
  const target = noticeTarget(pendingNotice);
  if (!target?.taskId && !target?.gateId) return false;
  if (ovTaskComputer(target)?.relay) openPendingNotice();
  return true;
}
window.openWin = openWin;
let winBinding = null;
function winTargetReady(target) {
  const current = currentComputer();
  return authed && windowReady && !selectedConversation.navigation && current?.id === target.computer
    && current.windowId === target.windowId && (target.threadId === undefined || current.threadId === target.threadId)
    && (target.windowId !== 'desktop' || !target.project || linkForComputerKey(current.key)?.binding?.projectRoot === target.project.root)
    && currentApp === target.win.split(':')[0];
}
function finishWinBinding(error, nextTarget) {
  const binding = winBinding;
  if (!binding) return;
  if (error) {
    winBinding = null;
    if (!sameWinTarget(binding.target, nextTarget)) cancelNavigation(binding.target);
    binding.reject(error);
    return;
  }
  if (!authed || !windowReady || selectedConversation.navigation || currentComputer()?.id !== binding.target.computer) return;
  const current = currentComputer();
  // A verified native thread can move to a different window when the relay opens its project.
  if (binding.target.threadId && current.threadId === binding.target.threadId && current.windowId
      && currentApp === binding.target.win.split(':')[0]) binding.target = { ...binding.target, windowId: current.windowId };
  if (!winTargetReady(binding.target)) {
    return openWin(JSON.stringify({ ...binding.target, background: true }));
  }
  winBinding = null;
  binding.resolve(binding.target);
}
function bindWin(target) {
  finishWinBinding(new Error('目标会话已切换'), target);
  if (mode !== 'chat') setMode('chat', false);
  if (winTargetReady(target)) return Promise.resolve(target);
  return new Promise((resolve, reject) => {
    winBinding = { target, resolve, reject };
    openWin(JSON.stringify({ ...target, background: true }));
  });
}
document.addEventListener('window-ready', () => finishWinBinding());
async function runComputerAction(target) {
  closeSheet();
  if (ovS.open) { ovS.open = null; ovSaveHistory(); ovRender(); }
  try {
    await bindWin(target);
    return openAgentList(false, { computer: target.computer, source: 'computer' });
  } catch (error) { status(error.message, false); }
}
let updateUntouched = true;
for (const event of ['pointerdown', 'keydown']) document.addEventListener(event, () => { updateUntouched = false; }, { once: true, capture: true });
navigator.serviceWorker?.addEventListener('message', e => {
  if (e.data?.openWin) {
    updateUntouched = false;
    openWin(e.data.openWin);
  }
  if (updateUntouched && Number(e.data?.appVersion?.slice(1)) > Number(APP_VERSION.slice(1))) {
    updateUntouched = false;
    location.reload();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') resumeComputerConnections();
  else suspendComputerConnections();
  if (authed && mode !== 'terminal' && document.visibilityState === 'visible') {
    send({ t: 'usage', automatic: true });
    requestAgentCatalog();
  }
});
for (const event of ['pageshow', 'online']) window.addEventListener(event, resumeComputerConnections);
window.addEventListener('pagehide', suspendComputerConnections);

async function runAgentMenuAction(id, action, extra, target, entry) {
  if (target) {
    const pending = action === 'rename' ? ovToast(`<span>${ovT('正在重命名…')}</span>`, null, true) : null;
    const feedback = (message, ok = true) => {
      if (pending) ovToast(`<span>${esc(I18N.tr(message))}</span>`);
      else status(message, ok);
    };
    try {
      const result = await ovManageSession(target, action, extra);
      if (action === 'fork') return feedback('已分叉会话 ' + result.thread_id);
      feedback(action === 'favorite' ? extra.favorite ? '已收藏' : '已取消收藏'
        : action === 'rename' ? '已重命名会话' : action === 'close' ? '已关闭会话' : '已删除／归档会话');
    } catch (error) { feedback(error.message, false); }
    finally { pending?.remove(); }
    return;
  }
  projectEntry = entry;
  if (action === 'favorite') return setAgentFavorite(id, extra.favorite);
  send(agentFlag(currentApp, 'window', 'legacyThreadActions') ? { t: action === 'rename' ? 'codexRename' : 'codexArchive', id, ...extra }
    : { t: 'sessionManage', id, action, ...extra });
  return renderAgentList();
}
function openPickedSession(id, title = '', enter = projectEntry?.source === 'computer', target) {
  if (enter) ovShowConversation();
  pendingAgentOpen = id;
  closeSheet();
  return send({ t: 'openAgent', id, title }, target);
}

$('sheet').addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.computerApp) return showComputerActions(b.dataset.computerId, b.dataset.computerApp);
  if ('computerAction' in b.dataset) return runComputerAction(JSON.parse(b.dataset.computerTarget));
  if ('computerRoot' in b.dataset) return browseComputerFiles('', true);
  if ('computerComplete' in b.dataset) return completeComputerPath();
  if ('computerCompletion' in b.dataset) {
    $('computerFilePath').value = b.dataset.computerCompletion;
    updateComputerPath(b.dataset.computerCompletion);
    return $('computerFilePath').focus();
  }
  if ('computerPath' in b.dataset) {
    if (b.dataset.computerDirectory === 'true') return browseComputerFiles(b.dataset.computerPath, b.dataset.computerPath === '');
    openFile(b.dataset.computerPath, '', false, computerFiles.computer);
    return closeSheet();
  }
  if (b.dataset.computerProject) {
    const { directory, project } = computerFiles;
    if (b.dataset.computerProject !== 'back' && (!directory || computerFiles.path !== directory.path
      || $('computerFilePath').value !== directory.path || computerFiles.message || computerFiles.error)) return;
    if (project.choose) {
      computerFiles = null;
      return project.choose(b.dataset.computerProject === 'select' ? directory.path : undefined);
    }
    if (b.dataset.computerProject === 'new') {
      const name = window.prompt(I18N.tr('新项目的文件夹名称'));
      if (!name?.trim()) return;
      return openPickedProject({ t: 'newProject', parent: directory.path, name: name.trim(), newSession: true }, project.owner);
    }
    return openPickedProject({ t: 'openProject', path: directory.path, ...(b.dataset.computerProject === 'chat' ? { newSession: true } : {}) }, project.owner);
  }
  if (b.dataset.computerLaunch) {
    const entry = ovList.find(e => e.id === b.dataset.computerId);
    closeSheet(); status('正在启动 Agent…');
    return linkForComputerKey(entry.c.key).send({ t: 'launchAgents', apps: [b.dataset.computerLaunch] });
  }
  if (sheetKind === 'agent-actions' && b.dataset.agentAction) {
    const id = b.dataset.agentActionId || '', name = b.dataset.agentActionTitle || '';
    const target = agentActionTarget, app = target?.app || currentApp, entry = projectEntry;
    if (b.dataset.agentAction === 'read') {
      closeSheet();
      if (target && await ovMarkRead(target.key, target.run)) ovRender();
      return;
    }
    if (b.dataset.agentAction === 'copyLink') return copyText(b.dataset.copyLink, b.querySelector('.lbl'), false);
    if (b.dataset.agentAction === 'open') {
      if (target) { closeSheet(); return ovOpenSession(target.key, ovTarget(target)); }
      return openPickedSession(id, name);
    }
    if (b.dataset.agentAction === 'favorite') {
      const on = !(target ? target.favorite : agentFavoriteState(id));
      closeSheet();
      return runAgentMenuAction(id, 'favorite', { favorite: on }, target, entry);
    }
    if (b.dataset.agentAction === 'fork') {
      closeSheet();
      return runAgentMenuAction(id, 'fork', {}, target, entry);
    }
    if (b.dataset.agentAction === 'close') {
      if (!await ask(`关闭「${name}」？`, '关闭', !target)) return;
      closeSheet();
      return runAgentMenuAction(id, 'close', {}, target, entry);
    }
    if (b.dataset.agentAction === 'rename') {
      const next = window.prompt('新的会话名称', name);
      if (!next?.trim()) return;
      closeSheet();
      if (!target) status('正在重命名…');
      return runAgentMenuAction(id, 'rename', { name: next.trim().slice(0, 80) }, target, entry);
    }
    if (b.dataset.agentAction === 'delete' || (b.dataset.agentAction === 'archive' && !agentFlag(app, 'window', 'legacyThreadActions'))) {
      const action = b.dataset.agentAction, label = action === 'delete' ? '删除' : '归档';
      if (!await ask(`${label}「${name}」？`, label, !target)) return;
      closeSheet(); status(`正在${label}…`);
      return runAgentMenuAction(id, action, {}, target, entry);
    }
    if (b.dataset.agentAction === 'archive') {
      if (!await ask(`删除或归档「${name}」？\n桌面端会根据当前入口执行删除或归档。`, '继续', !target)) return;
      closeSheet(); status('正在删除／归档…');
      return runAgentMenuAction(id, 'archive', {}, target, entry);
    }
  }
  if ('modelBack' in b.dataset) return requestMenu('model', '读取模型列表…');
  if ('effortOpen' in b.dataset) return requestMenu('effort', '读取思考强度…', b);
  if ('modelDone' in b.dataset) { closeSheet(); return; }
  if ('speedOpen' in b.dataset) return requestMenu('fast', '读取速度…', b);
  if ('speedId' in b.dataset) {
    if (b.classList.contains('cur')) return;
    if (send({ t: 'pickMenu', kind: 'fast', label: b.dataset.label, name: b.dataset.speedId })) {
      $('sheet').querySelectorAll('[data-speed-id]').forEach(row => { row.disabled = true; });
      b.setAttribute('aria-busy', 'true');
    }
    return;
  }
  if (b.dataset.fast) {
    if (send({ t: 'pickMenu', kind: 'fast', label: b.dataset.fast, name: b.dataset.fastMenu })) {
      b.disabled = true; b.setAttribute('aria-busy', 'true');
      b.querySelector('.lbl').insertAdjacentHTML('beforeend', `<span class="sub" data-fast-pending>${esc(I18N.tr('设置中…'))}</span>`);
    }
    return;
  }
  if ('editorChat' in b.dataset) { closeSheet(); status('正在打开聊天面板…'); return send({ t: 'openEditorChat' }); }
  if (b.dataset.nativeSurface) { closeSheet(); status('正在切换界面…'); return send({ t: 'surface', to: b.dataset.nativeSurface }); }
  if (b.dataset.sc) {
    if (b.dataset.sc === 'fold' || b.dataset.sc === 'unfold') { scFold('*', b.dataset.sc === 'fold'); return showCacheSheet(); }
    if (b.dataset.sc === 'clearAll') {
      if (!await ask('清除手机上保存的全部会话缓存？\n电脑上的对话不受影响。', '清除')) return;
      await scClear();
      return showCacheSheet();
    }
  }
  if (b.dataset.wd != null) {
    const r = $('sheet')._wd?.[Number(b.dataset.wd)];
    if (!r) return;
    if (r.name !== workdir?.name && !await ask(`把 Devin 的工作目录换成「${r.name}」？\nDevin 会切换工作区并重新载入这个文件夹，需要几秒钟，正在运行的任务可能被打断。`, '更换', true)) return;
    closeSheet();
    status('正在更换工作目录…');
    return send({ t: 'workdirPick', name: r.name, path: r.path });
  }
  if (b.dataset.env) { closeSheet(); status('正在更换运行位置…'); return send({ t: 'envPick', label: b.dataset.env }); }
  if (b.dataset.scHit) {
    const key = b.dataset.scHit, id = b.dataset.scId;
    if (key === SC.key) { closeSheet(); scJump(id); return; }
    const sessionId = key.split('|').slice(3).join('|');
    if ((lastChat?.session?.tabs || []).some(t => t.id === sessionId)) {
      SC.jump = id;
      closeSheet();
      status('正在切换会话…');
      return send({ t: 'openAgent', id: `tab:${sessionId}` });
    }
    return status('这个会话现在没有在电脑上打开，先到「会话」里打开它', false);
  }
  if (b.dataset.scDel) {
    if (!await ask('清除这个会话在手机上的缓存？\n电脑上的对话不受影响。', '清除')) return;
    await scClear(b.dataset.scDel);
    return showCacheSheet();
  }
  if ('fold' in b.dataset) {
    const open = b.getAttribute('aria-expanded') !== 'true';
    b.setAttribute('aria-expanded', open ? 'true' : 'false');
    const chev = b.querySelector('.chev');
    if (chev) chev.textContent = open ? '▾' : '▸';
    const body = b.nextElementSibling;
    if (body) body.hidden = !open;
    if (sheetKind === 'agents') {
      projectRevealRevision++;
      if (open) revealProjectSessions(b);
      else pendingProjectReveal = null;
    }
    if (open && sheetKind === 'agents') body?.querySelectorAll('[data-project-load]').forEach(el => {
      el.textContent = '正在加载会话…';
      send({ t: 'agents', projectWindow: el.dataset.projectLoad, automatic: true, silent: true });
    });
    return;
  }
  if (b.dataset.projectLoad) {
    projectRevealRevision++;
    revealProjectSessions(b.parentElement.previousElementSibling);
    b.textContent = '正在加载会话…';
    return send({ t: 'agents', projectWindow: b.dataset.projectLoad, automatic: true, silent: true });
  }
  if (b.dataset.launchMissing) {
    status('正在启动 Agent…');
    b.disabled = true;
    const sub = b.querySelector('.sub');
    if (sub) sub.textContent = I18N.tr('正在启动…');
    return send({ t: 'launchAgents', apps: b.dataset.launchMissing.split(',') });
  }
  if (b.dataset.win) return switchToWindow(b.dataset.win);
  if ('saveInstructions' in b.dataset) {
    status('正在保存指令…');
    return send({ t: 'codexInstructions', text: $('codexInstructions').value });
  }
  if (b.dataset.codexArchive) {
    const id = b.dataset.codexArchive, name = b.dataset.codexName || '';
    if (!await ask(`归档「${name}」？\n它会从当前列表移除，历史记录仍保留。`, '归档', true)) { if (!sheetKind) renderAgentList(); return; }
    status('正在归档…');
    send({ t: 'codexArchive', id });
    return renderAgentList();
  }
  if (b.dataset.agent) return openPickedSession(b.dataset.agent, b.dataset.agentTitle || '');
  if (b.dataset.term) return openRaTerminal(b.dataset.term);
  if ('projectPath' in b.dataset) return openProjectFolders(b.dataset.projectPath, projectSheetOwner(b), true);
  if ('projectBrowse' in b.dataset) return openProjectFolders(b.dataset.projectBrowse, projectSheetOwner(b));
  if ('projectChat' in b.dataset) return openPickedProject({ t: 'openProject', path: b.dataset.projectChat, newSession: true }, projectSheetOwner(b));
  if ('projectTrust' in b.dataset) {
    const owner = projectSheetOwner(b);
    const here = currentComputer();
    const last = here?.lastConversation;
    const returnTo = last?.windowId !== here?.windowId ? last : here?.previousConversation;
    closeSheet(); status('正在打开项目…');
    return sendProjectAction({ t: 'projectTrust', approve: b.dataset.projectTrust === 'yes', returnTo }, owner);
  }
  if (b.dataset.open) return openPickedProject({ t: 'openProject', path: b.dataset.open }, projectSheetOwner(b));
  if (b.dataset.settingsNav) { status('正在读取设置…'); return send({ t: 'settings', section: b.dataset.settingsNav }); }
  if (b.dataset.setting) { status('正在修改…'); return send({ t: 'toggleSetting', label: b.dataset.setting }); }
  if (b.dataset.termDel) {
    const source = SourceRef.current('computer-terminal', false);
    if (!await ask(`删除终端「${b.dataset.termName || ''}」？\n里面正在跑的命令会停掉。`, '删除')) return;
    if (!source.isCurrent() || mode !== 'terminal') return;
    closeSheet(); return removeRaTerminal(b.dataset.termDel, source);
  }
  if (b.dataset.fusionPick) {
    if (ws?.settingsContract !== 1) menuSheetKind = 'model';
    status('正在修改…');
    return send({ t: 'fusionPick', part: b.dataset.fusionPick, value: b.dataset.label });
  }
  if (b.dataset.fusion === 'fast') { status('正在修改…'); return send({ t: 'fusionPick', part: 'fast' }); }
  if (b.dataset.fusion) return requestMenu('fusion-' + b.dataset.fusion, '读取模型列表…');
  if (b.dataset.kind) {
    const owner = captureSettingOwner();
    if (b.dataset.kind === 'codex-chat' && b.dataset.label === 'Archive' && !await ask('归档当前会话？', '归档')) return;
    if (b.dataset.kind === 'codex-chat' && b.dataset.label === 'Rename') {
      const name = window.prompt('新的会话名称');
      if (!name || !ownsSettingReply(owner)) return;
      closeSheet();
      return send({ t: 'pickMenu', kind: 'codex-chat', label: 'Rename', name });
    }
    // Full access requires a deliberate second confirmation before the native RPC.
    const confirmFullAccess = agentFlag(currentApp, 'menu', 'confirmFullAccess') && b.dataset.kind === 'permission'
      && b.dataset.label === 'Full access' && !b.classList.contains('cur');
    if (confirmFullAccess && !await ask('确定把所选 Codex 会话切换为「完全访问」？\n这允许访问网络与本机文件，并取消常规工具审批。正在生成的轮次只有审批审核方式可能立即更新，完整沙箱策略从下一轮生效。', '确认完全访问')) return;
    // Bypass Permissions lets the Agent run every tool call (commands, edits, deletes) without asking.
    if (b.dataset.kind === 'mode' && b.dataset.label === 'Bypass Permissions' && !b.classList.contains('cur')
      && !await ask('切到「Bypass Permissions」？\nAgent 之后的所有操作（运行命令、改文件、删文件）都会自动批准，不再询问你。', '切换')) return;
    if (!ownsSettingReply(owner)) return;
    closeSheet();
    if (b.dataset.kind === 'model' || b.dataset.kind === 'effort') {
      menuCache.delete(menuCacheKey('model'));
      menuCache.delete(menuCacheKey('effort'));
    }
    if (ws?.settingsContract !== 1 && !['codex-chat', 'model', 'effort'].includes(b.dataset.kind)) beginSwitch(b.dataset.kind);
    return send({ t: 'pickMenu', kind: b.dataset.kind, label: b.dataset.label,
      ...(confirmFullAccess ? { confirmFullAccess: true } : {}),
      ...(agentFlag(currentApp, 'menu', 'modelUsesNativeId') && b.dataset.kind === 'model' ? { name: b.dataset.modelId } : {}) });
  }
  if (b.dataset.chopen) { const diff = changeFiles.find(f => f.name === b.dataset.chopen)?.diff || ''; closeSheet(); return openFile(b.dataset.chopen, diff, true); }
  if (b.dataset.ch) {
    const owner = confirmationScope();
    const undo = b.dataset.act2 === 'undo';
    if (undo && !await ask(`撤销「${b.dataset.name}」的改动？\n文件会恢复成 Agent 改之前的样子。`, '撤销', true)) { if (owner === confirmationScope()) send({ t: 'changes' }); return; }
    status(undo ? '正在撤销…' : '正在保留…');
    return send({ t: 'change', i: Number(b.dataset.ch), name: b.dataset.name, act: b.dataset.act2 });
  }
  if (b.dataset.chbar) {
    const owner = confirmationScope();
    if (RISKY.test(b.dataset.chbar) && !await ask(`确定要点「${b.dataset.chbar}」吗？`, b.dataset.chbar, true)) { if (owner === confirmationScope()) send({ t: 'changes' }); return; }
    status('处理中…');
    return send({ t: 'change', i: 0, name: b.dataset.chbar, act: 'bar' });
  }
  if ('max' in b.dataset) { status('切换 MAX Mode…'); return send({ t: 'toggleMax' }); }
  if (b.dataset.params) { status('读取模型参数…'); return send({ t: 'params', model: b.dataset.params, label: b.dataset.plabel }); }
  if (b.dataset.section) { status('设置中…'); return send({ t: 'pickParam', model: b.dataset.model, label: b.dataset.plabel, section: b.dataset.section, value: b.dataset.value }); }
  const act = b.dataset.act;
  if (act === 'overviewBatch') { closeSheet(); return ovStartBatch(); }
  if ('deviceRemoveCancel' in b.dataset) { deviceRemoval = []; return renderDevices(); }
  if ('deviceRemoveConfirm' in b.dataset) return removePairedDevices(deviceRemoval, true);
  if (b.dataset.entryInvite) return inviteDeviceEntry(b.dataset.entryInvite);
  if ('entryCopy' in b.dataset) return copyText(deviceInvitation.link, b);
  if (b.dataset.entryDecide) return decideDeviceEntry(b);
  if (b.dataset.deviceGroupRemove) return removePairedDevices(pairedDevices.filter(d => d.groupId === b.dataset.deviceGroupRemove).map(d => d.id));
  if (b.dataset.deviceGroupTarget) return moveDeviceEntries(b.dataset.deviceGroupTarget);
  if (b.dataset.deviceGroupRename) {
    const group = deviceGroups().find(g => g.id === b.dataset.deviceGroupRename);
    const name = window.prompt('设备名称', group.name)?.trim();
    if (name) return moveDeviceEntries(group.id, name, group.entries.map(d => d.id));
    return;
  }
  if ('deviceGroupNew' in b.dataset) {
    const name = window.prompt('设备名称')?.trim();
    if (name) return moveDeviceEntries('', name);
    return;
  }
  if (b.dataset.listAction) return handleListAction(b.dataset.listAction);
  if (b.dataset.groupMove != null) return moveSelectedComputers(b.dataset.groupMove);
  if (b.dataset.groupRename != null) return editComputerGroup(b.dataset.groupRename);
  if (b.dataset.groupDelete != null) return deleteComputerGroup(b.dataset.groupDelete);
  if (act === 'toggleChanges') { toggleChangeNotice(); return closeSheet(); }
  if (act === 'executionToggle') return toggleExecutionRecords();
  if (act === 'newTerm') { closeSheet(); return createRaTerminal(); }
  if (b.dataset.terminalAction) return runTerminalAction(b.dataset.terminalAction, b);
  else if (act === 'localVoiceToggle') return toggleLocalVoice();
  else if (act === 'agentManager' || act === 'agentRefresh') return showAgentManager(true);
  else if (act === 'agentBack') return showMainMenu();
  else if (act === 'agentStart') return connLaunch();
  else if (act === 'agentInstall') {
    const a = CONN_AGENTS.find(a => a.app === b.dataset.agent);
    openSheet('agent-install', `<h3>${esc(a.name)} · ${I18N.tr('安装与启动')}</h3><p>${I18N.tr('请在电脑端安装并登录对应的原生 CLI，再返回重新检测。')}</p><button class="opt" data-act="agentManager">返回 Agent 管理</button>`);
  }
  else if (act === 'localVoiceMenu') return showLocalVoiceMenu();
  else if (act === 'voiceBack') return showMainMenu();
  else if (act === 'codexRetryMenu') return showCodexRetryMenu();
  else if (act === 'codexRetryToggle') return toggleCodexAutoRetry();
  else if (act === 'codexRetryBack') return showMainMenu();
  else if (b.dataset.voiceEngine) return selectVoiceEngine(b.dataset.voiceEngine);
  else if (act === 'transfer') return openTransfer();
  else if (act === 'model') return requestMenu('model', '读取模型列表…');
  else if (act === 'mode') return requestMenu('mode', '读取模式列表…', b);
  else if (act === 'permission') return requestMenu(agentFlag(currentApp, 'menu', 'modeAsPermission') && !lastChat?.permission ? 'mode' : 'permission', '读取权限…', b);
  else if (act === 'agentsRefresh') return openAgentList(true);
  else if (act === 'projects') return openProjectPicker();
  else if (act === 'projectNewChat') { if (projectEntry?.source === 'computer') ovShowConversation(); closeSheet(); status('正在新建对话…'); return send({ t: 'newProjectChat' }); }
  else if (act === 'editor') { return startEditor(); }
  else if (act === 'settings') return openSettings();
  else if (act === 'screen') { closeSheet(); return setMode('screen'); }
  else if (act === 'changeUrl') window.AgentRemoteApp?.changeUrl();
  else if (act === 'connLaunchToggle') {
    const on = store.get('conn-auto-launch') !== '1';
    store.set('conn-auto-launch', on ? '1' : '0');
    const row = $('menuLaunchRow');
    row?.setAttribute('aria-checked', String(on));
    row?.querySelector('.switch')?.classList.toggle('on', on);
  }
  else if (act === 'connectionRetry') { closeSheet(); return reconnectComputer(b.dataset.computer); }
  else if (act === 'connectionDiagnose') return checkComputerConnection(b.dataset.computer);
  else if (act === 'notifyToggle') {
    const row = $('notifySwitchRow');
    if (row?.getAttribute('aria-busy') === 'true') return;
    const want = !notifyOn;
    row?.setAttribute('aria-busy', 'true');
    status(want ? '正在开启通知…' : '正在关闭通知…');
    // Called synchronously in the tap: iOS needs Notification.requestPermission() before any await.
    const done = want ? enableNotify() : disableNotify();
    Promise.resolve(done).catch(e => status(e.message, false)).finally(() => { row?.removeAttribute('aria-busy'); paintNotifySwitch(); });
  }
  else if (act === 'appUpdate') {
    if (apkUpdate()) { closeSheet(); installAppUpdate(); }
    else { await checkAppUpdate(true); if (apkUpdate()) showMainMenu(); }
  }
  else if (act === 'reconnect') { closeSheet(); ws?.close(); }
  else if (act === 'theme') {
    const next = { dark: 'light', light: 'auto', auto: 'dark' }[store.get('theme') || 'dark'];
    setAppTheme(next);
    send({ t: 'appTheme', dark: document.documentElement.dataset.theme !== 'light' });
    showMainMenu();
  }
  else if (act === 'cache') showCacheSheet();
  else if (act === 'copyEntryKey') {
    try { await copyText((await entryKey()).publicKey, b.querySelector('.lbl'), false); }
    catch (error) {
      status(error.message, false);
      if ($('gate').classList.contains('open')) {
        const message = $('gateMsg');
        message.textContent = error.message;
        message.className = 'err';
        if (sheetKind === 'gate-menu') closeSheet();
      }
    }
  }
  else if (act === 'bg') showBgSheet();
  else if (act === 'bgBattery') { window.AgentRemoteApp.askBattery(); closeSheet(); }
  else if (act === 'bgNotifySettings') { window.AgentRemoteApp.openNotifySettings(); closeSheet(); }
  else if (act === 'bgReconnect') { window.AgentRemoteApp.reconnectListen(); status('正在重连…'); setTimeout(showBgSheet, 1500); }
  else if (act === 'lang') I18N.set(I18N.lang === 'en' ? 'zh' : 'en');
  else if (act === 'computers') showComputers();
  else if (act === 'addComputer') addComputer();
  else if (act === 'devices') showDevices();
  else if (act === 'computerHubSettings') showComputerHubSettings();
  else if (act === 'hubSettings') showHubSettings();
  else if (b.dataset.remove) return removePairedDevices([b.dataset.remove]);
  else if (b.dataset.computerPub != null) {
    const entry = unseenPublished().find(c => c.id === b.dataset.computerPub);
    if (entry?.discovery && new URL(entry.discovery).origin !== location.origin) return openComputerEntry(new URL('./', entry.discovery).href, entry.id);
    return pairPublished(b.dataset.computerName);
  }
  else if (b.dataset.computerI != null) { closeSheet(); return useComputer(b.dataset.computerI); }
  else if (b.dataset.computerDel != null) return removeComputer(b.dataset.computerDel);
  else if (act === 'logout') {
    const cur = currentComputer();
    if (!cur) return;
    if (cur.hub) return showHubSettings();
    const i = loadComputers().findIndex(c => c.key === cur.key);
    if (i < 0) return;
    return removeComputer(i);
  }
});

function showComputers(note = '') {
  prepareListManagement('computers');
  const list = loadComputers();
  const cur = currentComputer();
  const row = (c, i) => {
    const pub = publishedComputers().find(p => p.id === c.id);
    const name = (pub?.name && (c.name === '电脑' || c.name === '这台电脑')) ? pub.name : (c.name || pub?.name || '电脑');
    const here = cur && c.key === cur.key;
    const tag = listManagement.editing ? 'label' : 'button';
    return `<div class="optRow"><${tag} class="opt ${listManagement.editing ? 'static' : ''} ${here ? 'cur' : ''}" ${listManagement.editing ? '' : `data-computer-i="${i}"`}>${listManagement.editing && !c.hub ? listCheckbox(c.key) : ''}<span class="lbl">${esc(name)}${here ? '<span class="sub">当前</span>' : ''}</span></${tag}>${listManagement.editing || c.hub ? '' : `<button class="paramBtn" data-computer-del="${i}">删除</button>`}</div>`;
  };
  const groups = computerGroupNames();
  const saved = ['', ...groups].map(group => {
    const rows = list.map((c, i) => (c.group || '') === group ? row(c, i) : '').join('');
    if (!group && !rows) return '';
    const heading = groups.length ? `<div class="computerGroupHead"><strong>${group ? esc(group) : '未分组'}</strong>${group && listManagement.editing ? `<button data-group-rename="${esc(group)}">重命名</button><button data-group-delete="${esc(group)}">删除分组</button>` : ''}</div>` : '';
    return heading + rows + (group && !rows ? '<div class="hint">暂无电脑</div>' : '');
  }).join('');
  const extra = unseenPublished().map(p => `<button class="opt" data-computer-pub="${esc(p.id)}" data-computer-name="${esc(p.name || '电脑')}"><span class="lbl">${esc(p.name || '电脑')}<span class="sub">${p.discovery && new URL(p.discovery).origin !== location.origin ? '打开入口' : '未配对'}</span></span></button>`).join('');
  const hint = note ? `<div class="hint">${esc(note).replace(/\n/g, '<br>')}</div>` : '';
  openSheet('computers', `<h3>电脑</h3><div class="listTools">${listTools()}</div>${hint}${saved}${extra || (saved ? '' : '<div class="hint">还没有配对的电脑。</div>')}<button class="opt" data-act="addComputer"><span class="lbl">＋ 配对另一台电脑</span></button><div class="hint">在那台电脑上运行 npm run pair，把链接粘贴过来。已配对的电脑会保留。</div>`);
}
function computerGroupNames() {
  return [...new Set([...readUiPreference('computerGroups', []).filter(name => typeof name === 'string'), ...loadComputers().map(c => c.group).filter(Boolean)])];
}
function showComputerGroupPicker() {
  openSheet('computer-group-picker', '<h3>移至分组</h3><button class="opt" data-group-move="">未分组</button>' + computerGroupNames().map(name => `<button class="opt" data-group-move="${esc(name)}">${esc(name)}</button>`).join('') + '<button class="opt" data-list-action="new-group">＋ 新建分组</button><button class="opt" data-act="computers">返回</button>');
}
function moveSelectedComputers(group) {
  saveComputers(loadComputers().map(c => listManagement.selected.has(c.key) ? { ...c, group } : c), currentComputer()?.key || '');
  listManagement.selected.clear();
  showComputers();
}
function editComputerGroup(previous = null) {
  const moving = sheetKind === 'computer-group-picker';
  const name = window.prompt(I18N.tr(previous == null ? '新分组名称' : '重命名分组'), previous || '')?.trim();
  if (!name || name === previous) return;
  const names = computerGroupNames();
  if (names.includes(name) || name === I18N.tr('未分组') || name === '未分组') return status('分组名称已存在', false);
  store.set('computerGroups', JSON.stringify(previous == null ? [...names, name] : names.map(n => n === previous ? name : n)));
  if (previous != null) saveComputers(loadComputers().map(c => c.group === previous ? { ...c, group: name } : c), currentComputer()?.key || '');
  moving ? moveSelectedComputers(name) : showComputers();
}
async function deleteComputerGroup(name) {
  if (!await ask(`删除分组「${name}」？电脑会移到未分组，不会删除配对。`, '删除')) return showComputers();
  store.set('computerGroups', JSON.stringify(computerGroupNames().filter(n => n !== name)));
  saveComputers(loadComputers().map(c => c.group === name ? { ...c, group: '' } : c), currentComputer()?.key || '');
  showComputers();
}
function pairPublished(name) {
  closeSheet();
  gate({
    msg: `「${name || '这台电脑'}」还没在这只手机上配对。\n在那台电脑上运行 npm run pair，扫码或把链接粘贴到下面。已配对的电脑会保留。`,
    input: { placeholder: '粘贴配对链接', button: '配对', submit: pastePair, scan: true },
    retry: '返回',
    onRetry: () => showComputers(),
  });
}
function addComputer() {
  closeSheet();
  gate({
    input: { placeholder: '粘贴登记链接', button: '配对', submit: pastePair, scan: true },
    retry: '返回',
    onRetry: () => loadComputers().length ? showComputers() : showUnpaired(),
  });
}
async function useComputer(i) {
  const list = loadComputers();
  const c = list[Number(i)];
  if (!c) return showComputers();
  saveDraft();
  if (c.discovery && new URL(c.discovery).origin !== location.origin) {
    return openComputerEntry(new URL('./', c.discovery).href, c.id || await computerIdFromKey(c.key));
  }
  failFileRead('目标已切换，文件读取已中断，请重新打开');
  parkComputerSocket();
  ws = null;
  authed = false;
  invalidateChatRender();
  setWindowReady(false);
  setViewSelection('');
  resetSelectionProjection();
  beginChatSelection();
  currentProject = '';
  renderChat(null, false, true);
  entryComputer = '';
  saveComputers(list, c.key);
  store.set('window', c.win || null);
  closeSheet();
  const resume = resumableComputerSocket(c);
  if (resume) {
    bootGeneration++;
    return connect(resume);
  }
  restoreDraft();
  connGen++;
  authed = false;
  ws = null;
  boot();
}
async function removeComputer(i) {
  const list = loadComputers();
  const c = list[Number(i)];
  if (!c) return showComputers();
  return removeComputers([c.key]);
}
// A deleted computer must forget this phone even when we're not connected to it, or it keeps pushing notifications here.
// Queued in localStorage and retried on the next start until the relay answers.
const logoutQueue = () => { try { return JSON.parse(store.get('pending-logouts') || '[]'); } catch { return []; } };
function queueLogouts(list) {
  const q = logoutQueue().filter(p => !list.some(c => c.token === p.token));
  store.set('pending-logouts', JSON.stringify([...q, ...list.map(c => ({ id: c.id || '', key: c.key, token: c.token, discovery: c.discovery || new URL('url.json', location.href).href }))]));
}
async function relayOf(c) {
  if (c.hub) return c.relay;
  const reg = await fetchDiscovery(c.discovery, AbortSignal.timeout(8000));
  if (reg.self) return new URL(c.discovery).origin;
  if (reg.v === 2 && reg.data) return decryptEntry(c.key, reg);
  const id = c.id || await computerIdFromKey(c.key);
  const entry = findPublishedEntry(reg, id);
  if (!entry) throw Error('not published');
  return decryptEntry(c.key, entry);
}
async function flushLogouts() {
  for (const p of logoutQueue()) {
    let done = false;
    try {
      const r = await fetch(await relayOf(p) + '/api/logout', { method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(8000),
        headers: { 'content-type': 'application/json', ...await entryHeaders(p, 'POST', '/api/logout', '{}') }, body: '{}' });
      const body = r.status === 401 ? await r.json().catch(() => ({})) : {};
      // 401 without needTotp: the relay already forgot this device. 403: that relay doesn't accept this page's origin; the relay's own expiry covers it.
      done = r.ok || r.status === 403 || (r.status === 401 && !body.needTotp);
    } catch {}
    if (done) store.set('pending-logouts', JSON.stringify(logoutQueue().filter(x => x.token !== p.token)));
  }
}
async function removeComputers(keys) {
  const selected = loadDirectComputers().filter(c => keys.includes(c.key));
  if (!selected.length) return;
  if (!await ask(`删除电脑「${selected.map(c => c.name || '电脑').join('、')}」？\n这台手机不再连接它们。`, '删除')) return showComputers();
  const cur = currentComputer();
  const removingCurrent = cur && keys.includes(cur.key);
  let loggedOut = '';
  if (removingCurrent && authed) await post('/api/logout').then(r => { if (r.ok) loggedOut = cur.key; }).catch(() => {});
  queueLogouts(selected.filter(c => c.key !== loggedOut));
  flushLogouts();
  const nextList = loadComputers().filter(x => !keys.includes(x.key));
  for (const key of keys) dropComputerSocket(key);
  const next = nextList[0];
  saveComputers(nextList, removingCurrent ? '' : (cur?.key || ''));
  listManagement.selected.clear();
  if (!next) {
    connGen++;
    authed = false;
    try { ws?.close(); } catch {}
    ws = null;
    closeSheet();
    return showUnpaired();
  }
  if (removingCurrent) return useComputer(loadComputers().findIndex(x => x.key === next.key));
  showComputers();
}


$('sheet').addEventListener('change', e => {
  const field = e.target.closest('[data-setting-field]');
  if (field) { status('正在修改…'); send({ t:'toggleSetting', label:field.dataset.settingField, value:field.value }); }
});

// Retry queued logouts from previous deletions (fire and forget; must not block startup).
flushLogouts();
