/* Main menu, terminal sheets and App updates */

function showTerminals(list) {
  const rows = list.map(t => `<div class="optRow"><button class="opt ${t.id === currentTerminalId ? 'cur' : ''}" data-term="${esc(t.id)}"><span class="lbl">${esc(t.title)}${t.exited ? ` · ${I18N.tr('已退出')}` : ''}<span class="sub ovRaw">${esc(t.cwd)}</span><span class="sub">${t.cols} × ${t.rows}</span></span>${t.id === currentTerminalId ? '<span class="tag">当前</span>' : ''}</button><button class="danger" data-term-del="${esc(t.id)}" data-term-name="${esc(t.title)}">删除</button></div>`).join('');
  openSheet('terminals', `<h3>RA 终端</h3>${rows || '<div class="hint">还没有终端。</div>'}<button class="opt" data-act="newTerm"><span class="lbl">＋ 新建终端</span></button>`);
}
function showTerminalMore() {
  const row = (action, label) => `<button class="opt${action === 'size' ? ' opt-nav' : ''}" data-terminal-action="${action}"${terminalActionAvailable(action) ? '' : ' disabled'}><span class="lbl">${I18N.tr(label)}</span></button>`;
  openSheet('terminal-more', `<h3>RA 终端</h3>${row('size', '尺寸')}${row('refresh', '刷新输出')}`,
    { anchor: $('termMore'), placement: 'popover' });
}
function showTerminalSize() {
  if (!terminalAvailable()) return;
  openSheet('terminal-size', `<h3>${I18N.tr('终端尺寸')}</h3><p class="hint">${I18N.tr('尺寸独立于手机屏幕，显示不下时滚动查看。')}</p><form id="terminalSizeForm" class="terminalSizeForm"><label>${I18N.tr('列数')}<input id="terminalCols" type="number" min="2" step="1" required value="${raTerminal.cols}"></label><label>${I18N.tr('行数')}<input id="terminalRows" type="number" min="2" step="1" required value="${raTerminal.rows}"></label><button type="submit">${I18N.tr('应用')}</button></form>`);
  const target = { id: currentTerminalId, subscription: terminalSubscription, computer: currentComputer().id };
  $('terminalSizeForm').onsubmit = e => {
    e.preventDefault();
    if (!terminalAvailable() || target.computer !== currentComputer().id || target.id !== currentTerminalId || target.subscription !== terminalSubscription) return;
    send({ t: 'termResize', id: target.id, subscription: target.subscription,
      cols: Number($('terminalCols').value), rows: Number($('terminalRows').value) });
    closeSheet();
  };
}

function menuGroup(key, label, content, initial = true) {
  const saved = store.get('menu-group:' + key);
  const open = saved === null ? initial : saved === '1';
  return `<details class="mainGroup" data-menu-group="${key}" ${open ? 'open' : ''}><summary>${esc(I18N.tr(label))}</summary><div class="mainGroupBody">${content}</div></details>`;
  }

$('sheet').addEventListener('toggle', e => {
  if (e.target.matches('details[data-menu-group]')) store.set('menu-group:' + e.target.dataset.menuGroup, e.target.open ? '1' : '0');
  if (e.target.dataset.compatibilityApp) {
    const key = compatibilityKey(e.target.dataset.compatibilityApp);
    e.target.open ? compatibilityOpen.add(key) : compatibilityOpen.delete(key);
  }
}, true);

// The shared list handlers are already registered for this sheet.
bindAgentManagementSheetEvents();

let usageTimer = null;
function showMainMenu() {
  const home = !document.body.classList.contains('conv');
  const computer = currentComputer();
  const hubComputer = Boolean(computer?.hub);
  const phone = home ? null : currentPhoneChat();
  const phoneItem = phone ? `<button class="opt opt-nav" type="button" data-phone-chat-panel><span class="lbl">${I18N.tr('手机画面与手动操作')}<span class="sub" data-phone-menu-status></span></span></button>` : '';
  const fusionRun = activeFusionController || currentApp === 'fusion' ? currentFusionRun() : null;
  const fusionItem = fusionRun ? `<button class="opt opt-nav" data-fusion-config data-computer="${esc(fusionRun.computer)}" data-fusion-run="${esc(fusionRun.id)}"><span class="lbl">${I18N.tr(fusionRun.main.bindingId ? '工作台设置' : '启用主 Agent')}</span></button>` : '';
  const startConversation = store.get('start-view') === 'conversation';
  const entryItem = `<div class="opt mainEntry"><span class="lbl">默认进入<span class="sub">下次打开或刷新生效</span></span><div class="agentSessionFilter${startConversation ? ' common' : ''}" role="group" aria-label="${esc(I18N.tr('默认进入'))}"><button type="button" data-start-view="overview" aria-pressed="${!startConversation}" >${I18N.tr('缩略图')}</button><button type="button" data-start-view="conversation" aria-pressed="${startConversation}" >${I18N.tr('会话内容')}</button></div></div>`;
  // Projects and Favorites are now Overview filters; batch management remains
  // available for their visible sessions. Work and Device views aren't session
  // collections and must not expose a misleading batch action.
  const manageItem = !document.body.classList.contains('conv') && ovIsOverview()
    ? '<button class="opt" data-act="overviewBatch"><span class="lbl">批量管理会话</span></button>' : '';
  const notifyItem = `<button class="opt" id="notifySwitchRow" data-act="notifyToggle" role="switch" aria-checked="${notifyOn}"><span class="lbl">开启通知<span class="sub">Agent 完成或等你确认时提醒</span></span><span class="switch${notifyOn ? ' on' : ''}" aria-hidden="true"></span></button>`;
  const autoLaunchOn = store.get('conn-auto-launch') === '1';
  const connItems = `<button class="opt" id="menuLaunchRow" data-act="connLaunchToggle" role="switch" aria-checked="${autoLaunchOn}"><span class="lbl">自动启动未打开的 Agent<span class="sub">连接电脑时自动启动没有运行的 Agent</span></span><span class="switch${autoLaunchOn ? ' on' : ''}" aria-hidden="true"></span></button>`;
  const update = apkUpdate()
    ? `<button class="opt" data-act="appUpdate"><span class="lbl">更新安卓 App（v${esc(appVersion)} → v${esc(apkUpdate())}）</span><span class="tag">新</span></button>`
    : `<button class="opt" data-act="appUpdate"><span class="lbl">检查 App 更新（当前 v${esc(appVersion)}）</span></button>`;
  const appName = currentAppName;
  const permission = lastChat?.permission || (agentFlag(currentApp, 'menu', 'modeAsPermission') ? lastChat?.mode : null);
  const modelItems = `
    ${(agentFlag(currentApp, 'menu', 'modeWhenToolbarHidden') || !$('pickMode').hidden) && lastChat?.mode ? `<button class="opt opt-nav" data-act="mode"><span class="lbl">${I18N.tr('模式')}<span class="sub">${esc(lastChat.mode === 'Bypass Permissions' ? '⚠ 绕过权限' : lastChat.mode)}</span></span></button>` : ''}
    ${agentFlag(currentApp, 'menu', 'goal') && viewSel.split('|').at(-1) ? '<button class="opt opt-nav" data-act="claude-goal"><span class="lbl">Goal</span></button>' : ''}
    ${permission || agentFlag(currentApp, 'menu', 'permissionWithoutActiveTurn') && windowReady ? `<button class="opt opt-nav" data-act="permission"><span class="lbl">权限模式${permission ? `<span class="sub">${esc(permission)}</span>` : ''}</span></button>` : ''}
    <button class="opt opt-nav" data-act="screen"><span class="lbl">画面<span class="sub">查看绘图与仿真窗口</span></span></button>
    ${agentFlag(currentApp, 'menu', 'autoRetry') ? '<button class="opt opt-nav" data-act="codexRetryMenu"><span class="lbl">Codex 自动重试<span class="sub">' + (codexAutoRetryEnabled() ? `已开启 · 最多 ${codexAutoRetryCount()} 次` : '已关闭') + '</span></span></button>' : ''}
    ${supportsCapability('settings') ? '<button class="opt opt-nav" data-act="settings"><span class="lbl">设置</span></button>' : ''}
    ${Object.hasOwn(agentNames, currentApp) ? `<button class="opt" data-act="executionToggle" role="switch" aria-checked="${executionRecordsShown()}"><span class="lbl">显示执行指令<span class="sub">包含工具读取和搜索记录；关闭后在本轮结束时隐藏</span></span><span class="switch${executionRecordsShown() ? ' on' : ''}" aria-hidden="true"></span></button>` : ''}
    ${lastChat?.changed && !lastChat?.readonly ? `<button class="opt" data-act="toggleChanges"><span class="lbl">${hiddenChangeNotices.has(changeNoticeKey()) ? '显示改动' : '隐藏改动提示'}</span></button>` : ''}`;
  const connectionItems = `
    <button class="opt opt-nav" data-act="agentManager"><span class="lbl">Agent 管理<span class="sub">检测安装状态、选择并启动 Agent</span></span></button>
    ${home ? '<button class="opt" id="menuAutostartRow" type="button" role="switch" aria-checked="false" disabled><span class="lbl">开机启动<span class="sub" aria-live="polite"></span></span><span class="switch" aria-hidden="true"></span></button>' : ''}
    ${connItems}
    ${inApp ? '<button class="opt opt-nav" data-act="changeUrl"><span class="lbl">更换 App 地址</span></button>' : ''}
    <button class="opt" data-act="reconnect"><span class="lbl">重新连接</span></button>
    ${hubComputer ? '' : '<button class="opt opt-nav" data-act="devices"><span class="lbl">已配对设备</span></button>'}
    <button class="opt opt-nav" data-act="hubSettings"><span class="lbl">自建 Hub<span class="sub">Hub 管理</span></span></button>
    ${hubComputer ? '' : '<button class="opt danger" data-act="logout"><span class="lbl">删除这台电脑</span></button>'}`;
  const developerMode = store.get('developer-mode') === '1';
  const settingsItems = `
    ${iosApp && !window.AgentRemoteApp?.pushRegister || hubComputer && nativeNotify() ? '' : notifyItem}
    ${inApp && appVersion ? update : ''}
    <button class="opt opt-nav" data-act="theme"><span class="lbl">主题<span class="sub">深色 / 浅色 / 跟随系统（当前：${themeName()}）</span></span></button>
    ${inApp && window.AgentRemoteApp?.listenStatus ? '<button class="opt opt-nav" data-act="bg"><span class="lbl">后台连接<span class="sub">状态、电池优化、立即重连</span></span></button>' : ''}
    <button class="opt opt-nav" data-act="cache"><span class="lbl">会话缓存<span class="sub">手机上保存的对话记录，可折叠、可清除</span></span></button>
    <button class="opt" data-act="copyEntryKey"><span class="lbl">${I18N.tr('复制本入口公钥')}</span></button>
    <button class="opt opt-nav" data-act="lang"><span class="lbl">语言 / Language<span class="sub">中文 · English（${I18N.lang === 'en' ? 'English' : '中文'}）</span></span></button>
    <button class="opt" id="developerModeSwitch" role="switch" aria-checked="${developerMode}"><span class="lbl">${I18N.tr('开发者模式')}</span><span class="switch${developerMode ? ' on' : ''}" aria-hidden="true"></span></button>
    ${developerMode ? `<button class="opt opt-nav" id="taskDiagnosticsEntry"><span class="lbl">${I18N.tr('任务诊断')}</span></button>` : ''}
    <button class="opt opt-nav" id="viewportTraceEntry"><span class="lbl">页面布局记录</span></button>`;
  openSheet('main', `<div class="mainMenuHeader"><h3>菜单</h3><div class="mainMenuActions"><button class="menuHeaderAction" data-act="transfer" aria-label="${esc(I18N.tr('文件传输'))}" title="${esc(I18N.tr('文件传输'))}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 16V4m0 0L3 8m4-4 4 4M17 8v12m0 0 4-4m-4 4-4-4"/></svg></button><button class="menuHeaderAction" data-act="localVoiceMenu" aria-label="${esc(I18N.tr('语音输入'))}" title="${esc(I18N.tr('语音输入'))}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg></button><button class="menuHeaderAction menuComputer" data-act="computers" aria-label="${esc(I18N.tr('电脑'))}" title="${esc(I18N.tr('电脑'))}">${CONN_HOST_SVG}</button></div></div>${entryItem}${manageItem}${fusionItem}${phoneItem}${document.body.classList.contains('conv') ? menuGroup('model', '模型', (appName ? `<div class="pSec">${esc(appName)}</div>` : '') + modelItems) : ''}
    ${menuGroup('general', '通用', menuGroup('connection', 'Agent 与连接', connectionItems, false)
      + menuGroup('settings', '应用设置与帮助', settingsItems, false))}<p class="hint">网页版本 ${esc(APP_VERSION)}</p>`);
  $('viewportTraceEntry').onclick = showViewportTrace;
  $('developerModeSwitch').onclick = () => {
    store.set('developer-mode', developerMode ? null : '1');
    showMainMenu();
  };
  if (developerMode) $('taskDiagnosticsEntry').onclick = showTaskDiagnostics;
  if (phone) bindPhoneChatMenu($('sheet').querySelector('[data-phone-chat-panel]'), phone);
  if (home) bindAutostartSwitch($('menuAutostartRow'), computer);
}
$('menuBtn').onclick = showMainMenu;

const inApp = /AgentRemoteApp/.test(navigator.userAgent);
const iosApp = /AgentRemoteApp-iOS/.test(navigator.userAgent);
const APK_RELEASE = 'https://github.com/xrdiao/remote-agent/releases/latest/download/AgentRemote.apk';
// A copy on the user's own GitHub Pages downloads more reliably in mainland China than GitHub Releases.
let apkUrl = APK_RELEASE;
// Only the Android app / an Android browser can install the APK, so other clients never probe for it.
if ((inApp && !iosApp) || /Android/i.test(navigator.userAgent))
  fetch('AgentRemote.apk', { method: 'HEAD' }).then(r => { if (r.ok) apkUrl = new URL('AgentRemote.apk', location.href).href; }).catch(() => {});
const appAddress = () => location.origin + location.pathname.replace(/index\.html$/, '');

// The page itself updates with GitHub Pages; only the Android shell needs a new APK now and then.
const appVersion = /AgentRemoteApp\/v?([\d.]+)/.exec(navigator.userAgent)?.[1];
const newerThan = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
const apkUpdate = () => {
  const latest = store.get('apkLatest');
  return appVersion && latest && newerThan(latest, appVersion) ? latest : null;
};
async function checkAppUpdate(manual = false) {
  if (!inApp || !appVersion) return;
  if (!manual && Date.now() - (store.get('apkChecked') || 0) < 6 * 3600e3) return;
  try {
    const r = await fetch('https://api.github.com/repos/xrdiao/remote-agent/releases/latest', { cache: 'no-store' });
    if (!r.ok) throw new Error();
    store.set('apkLatest', String((await r.json()).tag_name || '').replace(/^v/, ''));
    store.set('apkChecked', Date.now());
  } catch {
    if (manual) status('检查更新失败，请稍后再试', false);
    return;
  }
  if (apkUpdate()) status(`安卓 App 有新版本 v${apkUpdate()}，点右上角「⋯」更新`);
  else if (manual) status('已经是最新版本');
}
function installAppUpdate() {
  if (window.AgentRemoteApp?.update) {
    window.AgentRemoteApp.update(apkUrl);
    status('正在下载新版本，下载完会弹出安装界面');
  }
  // Older shells can't download: an off-site link opens in the system browser instead.
  else location.href = APK_RELEASE;
}
