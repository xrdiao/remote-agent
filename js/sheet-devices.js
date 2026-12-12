/* Paired devices, Hub and connection diagnostics */

const listManagement = { kind: '', owner: '', editing: false, selected: new Set() };
let pairedDevices = [];
let pendingEntries = [], deviceInvitation = null, deviceListTimer = 0, deviceListGeneration = 0, deviceInviteGeneration = 0;
let deviceRemoval = [], removingDevices = false;
registerSheetLifecycle('devices', { leave: (_, next) => {
  clearTimeout(deviceListTimer);
  deviceInviteGeneration++;
  if (!next) deviceRemoval = [];
} });
let hubManagerRender = null, hubManagerCountdown = null, hubEnrollmentAbort = null;
window.addEventListener('ra-hub-update', () => {
  if (sheetKind === 'hub-manager') hubManagerRender?.();
});
registerSheetLifecycle('hub-manager', { leave: () => {
  hubManagerRender = null;
  hubEnrollmentAbort?.abort(); hubEnrollmentAbort = null;
  clearInterval(hubManagerCountdown);
  hubManagerCountdown = null;
} });
function prepareListManagement(kind) {
  const owner = kind === 'devices' ? currentComputer()?.key || '' : '';
  if (listManagement.kind !== kind || listManagement.owner !== owner) {
    Object.assign(listManagement, { kind, owner, editing: false, selected: new Set() });
    if (kind === 'devices') { pairedDevices = []; pendingEntries = []; deviceInvitation = null; deviceRemoval = []; deviceInviteGeneration++; }
  }
}
function listTools() {
  const m = listManagement;
  if (!m.editing) return `<button data-list-action="manage">管理</button>${m.kind === 'computers' ? '<button data-list-action="new-group">新建分组</button>' : ''}`;
  return `<button data-list-action="all">全选</button><button data-list-action="clear">取消选择</button><button data-list-action="done">完成</button><span class="hint">${I18N.tr('已选择 {n} 项').replace('{n}', m.selected.size)}</span>`
    + `<button data-list-action="group" ${m.selected.size ? '' : 'disabled'}>${m.kind === 'devices' ? '归入设备' : '移至分组'}</button>`
    + (m.kind === 'computers' ? '<button data-list-action="new-group">新建分组</button>' : '')
    + `<button class="danger" data-list-action="delete" ${m.selected.size ? '' : 'disabled'}>${m.kind === 'devices' ? '批量移除' : '批量删除'}</button>`;
}
function listCheckbox(id) {
  return `<input type="checkbox" data-list-select="${esc(id)}" aria-label="${I18N.tr('选择')}" ${listManagement.selected.has(id) ? 'checked' : ''}>`;
}
function renderManagedList() {
  listManagement.kind === 'computers' ? showComputers() : renderDevices();
}
$('sheet').addEventListener('change', e => {
  const input = e.target.closest('[data-list-select]');
  if (!input) return;
  input.checked ? listManagement.selected.add(input.dataset.listSelect) : listManagement.selected.delete(input.dataset.listSelect);
  $('sheet').querySelector('.listTools').innerHTML = listTools();
});
function handleListAction(action) {
  const m = listManagement;
  if (action === 'manage') m.editing = true;
  else if (action === 'done') { m.editing = false; m.selected.clear(); }
  else if (action === 'clear') m.selected.clear();
  else if (action === 'all') m.selected = new Set(m.kind === 'computers' ? loadDirectComputers().map(c => c.key) : pairedDevices.filter(d => !d.current).map(d => d.id));
  else if (action === 'delete') return m.kind === 'computers' ? removeComputers([...m.selected]) : removePairedDevices([...m.selected]);
  else if (action === 'group') return m.kind === 'devices' ? showDeviceGroupPicker() : showComputerGroupPicker();
  else if (action === 'new-group') return editComputerGroup();
  renderManagedList();
}
async function showDevices(refresh = false) {
  clearTimeout(deviceListTimer);
  prepareListManagement('devices');
  const generation = ++deviceListGeneration, owner = currentComputer()?.key;
  if (!refresh) renderDevices();
  try {
    const r = await api('/api/devices');
    const body = await r.json();
    if (!r.ok) throw new Error(body.error || '读取设备失败');
    if (generation !== deviceListGeneration || owner !== currentComputer()?.key || sheetKind !== 'devices') return;
    const changed = JSON.stringify([pairedDevices, pendingEntries]) !== JSON.stringify([body.devices, body.requests]);
    pairedDevices = body.devices; pendingEntries = body.requests;
    const ids = new Set(pairedDevices.filter(d => !d.current).map(d => d.id));
    listManagement.selected = new Set([...listManagement.selected].filter(id => ids.has(id)));
    if (changed) renderDevices();
  } catch (error) { if (!refresh) status(error.message, false); }
  if (sheetKind === 'devices' && owner === currentComputer()?.key) deviceListTimer = setTimeout(() => {
    if (sheetKind === 'devices' && !document.hidden) showDevices(true);
  }, 2000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && sheetKind === 'devices') showDevices(true); });
function deviceGroups() {
  const groups = new Map();
  for (const d of pairedDevices) {
    if (!groups.has(d.groupId)) groups.set(d.groupId, { id: d.groupId, name: d.groupName, entries: [] });
    groups.get(d.groupId).entries.push(d);
  }
  return [...groups.values()].sort((a, b) => Number(b.entries.some(d => d.current)) - Number(a.entries.some(d => d.current)));
}
function drawEntryQr(modules) {
  const canvas = $('entryInviteQr');
  if (!canvas || !Array.isArray(modules) || !modules.length) return;
  drawQrModules(canvas, modules);
}
function renderDevices() {
  const when = t => new Date(t).toLocaleDateString();
  const scroll = $('sheet').querySelector('.deviceRows')?.scrollTop || 0;
  const confirmation = deviceRemoval.length ? `<div class="hint">${esc(`移除「${pairedDevices.filter(d => deviceRemoval.includes(d.id)).map(d => d.name).join('、')}」？它们会立即断开，要重新配对才能再用。`)}</div><div class="askBtns"><button data-device-remove-cancel>取消</button><button class="danger" data-device-remove-confirm>移除</button></div>` : '';
  const opened = new Map([...$('sheet').querySelectorAll('[data-device-group]')].map(el => [el.dataset.deviceGroup, el.open]));
  const invitation = deviceInvitation?.expires > Date.now() ? `<div class="entryInvite"><div class="hint">扫描二维码或打开此链接，再核对下方出现的验证码。10 分钟内有效，不要发给陌生人。</div><div class="entryInviteContent"><canvas id="entryInviteQr" class="entryInviteQr" aria-label="入口授权二维码"></canvas><div class="entryInviteText"><textarea id="entryInviteLink" readonly aria-label="入口授权链接">${esc(deviceInvitation.link)}</textarea><button data-entry-copy>复制授权链接</button></div></div></div>` : '';
  const requests = pendingEntries.map(r => `<div class="entryRequest"><strong>新入口请求 · ${esc(r.name)}</strong><div class="sub">入口 ${esc(r.origin || '未提供来源')} · 归入 ${esc(r.groupName)} · 验证码 <b>${esc(r.code)}</b></div><div class="hint">请与新浏览器显示的验证码核对，确认是你的入口。</div><div class="askBtns"><button data-entry-decide="${esc(r.id)}" data-code="${esc(r.code)}" data-approve="false">拒绝</button><button data-entry-decide="${esc(r.id)}" data-code="${esc(r.code)}" data-approve="true">同意</button></div></div>`).join('');
  openSheet('devices', `<div class="deviceHead"><h3>已配对设备</h3><div class="listTools" ${removingDevices ? 'inert' : ''}>${listTools()}</div>${removingDevices ? '<div class="hint">正在移除入口…</div>' : confirmation}</div><div class="deviceRows" ${removingDevices ? 'inert' : ''}>${invitation}${requests}` + deviceGroups().map(g => `<details class="deviceGroup" data-device-group="${esc(g.id)}" ${(opened.get(g.id) ?? g.entries.some(d => d.current)) ? 'open' : ''}><summary>${esc(g.name)}<span class="sub">${g.entries.length} 个入口</span></summary><div class="listTools"><button data-entry-invite="${esc(g.id)}">添加入口</button>${listManagement.editing ? `<button data-device-group-rename="${esc(g.id)}">重命名设备</button>` : ''}${g.entries.some(d => d.current) ? '' : `<button class="danger" data-device-group-remove="${esc(g.id)}">移除设备</button>`}</div>` + g.entries.map(d => `
    <${listManagement.editing && !d.current ? 'label' : 'div'} class="opt static ${d.current ? 'cur' : ''}">${listManagement.editing && !d.current ? listCheckbox(d.id) : ''}<span class="lbl">${esc(d.entryName)}<span class="sub">${d.current ? '当前入口 · ' : ''}入口码 ${esc(d.id)} · 配对于 ${when(d.created)} · 最近使用 ${when(d.lastSeen)}</span></span>
    ${d.current || listManagement.editing ? '' : `<button class="danger" data-remove="${esc(d.id)}" data-name="${esc(d.name)}">移除</button>`}</${listManagement.editing && !d.current ? 'label' : 'div'}>`).join('')
    + '</details>').join('') + '<div class="hint">有明确归属标识的入口会自动归组；同名但没有共同标识的旧入口仍分开展示。各入口授权独立。<br>添加新设备：在电脑上运行 npm run pair。<br>开启 Authenticator 二次验证：npm run 2fa。</div></div>');
  $('sheet').querySelector('.deviceRows').scrollTop = scroll;
  drawEntryQr(deviceInvitation?.qr);
}
async function inviteDeviceEntry(groupId) {
  const owner = currentComputer()?.key, generation = ++deviceInviteGeneration;
  const current = () => generation === deviceInviteGeneration && owner === currentComputer()?.key && sheetKind === 'devices';
  try {
    const currentLink = new URL(location.pathname, location.origin);
    const r = await post('/api/entries/invite', { groupId, base: currentLink.href }), body = await r.json();
    if (!current()) return;
    if (!r.ok) throw new Error(body.error || '生成授权链接失败');
    currentLink.hash = `entry=${owner}.${body.invitation}`;
    const link = body.link || currentLink.href;
    deviceInvitation = { link, qr: body.qr, expires: body.expires };
    if (sheetKind === 'devices') renderDevices();
  } catch (error) { if (current()) status(error.message, false); }
}
async function decideDeviceEntry(button) {
  button.closest('.entryRequest').querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    const r = await post('/api/entries/decide', { id: button.dataset.entryDecide, code: button.dataset.code, approve: button.dataset.approve === 'true' });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error || '授权失败');
  } catch (error) { status(error.message, false); }
  if (sheetKind === 'devices') showDevices(true);
}
function showDeviceGroupPicker() {
  openSheet('device-group-picker', '<h3>归入设备</h3><div class="hint">只合并属于同一设备的入口；每个入口的凭据和撤销仍独立。</div>' + deviceGroups().map(g => `<button class="opt" data-device-group-target="${esc(g.id)}">${esc(g.name)}</button>`).join('') + '<button class="opt" data-device-group-new>新建设备分组</button><button class="opt" data-act="devices">返回</button>');
}
async function moveDeviceEntries(groupId = '', name = '', ids = [...listManagement.selected]) {
  try {
    const r = await post('/api/devices/group', { ids, groupId, name });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error || '归组失败');
    listManagement.selected.clear();
    await showDevices();
  } catch (error) { status(error.message, false); }
}
async function removePairedDevices(ids, confirmed = false) {
  const selected = pairedDevices.filter(d => !d.current && ids.includes(d.id));
  if (!selected.length) return;
  if (!confirmed) { deviceRemoval = selected.map(d => d.id); return renderDevices(); }
  deviceRemoval = []; removingDevices = true; renderDevices();
  const results = await Promise.allSettled(selected.map(async d => {
    const r = await post('/api/devices/remove', { id: d.id });
    if (!r.ok) throw new Error('移除设备失败');
    pairedDevices = pairedDevices.filter(item => item.id !== d.id);
    listManagement.selected.delete(d.id);
  }));
  removingDevices = false;
  const failed = results.find(r => r.status === 'rejected');
  if (failed) status(failed.reason.message, false);
  if (sheetKind === 'devices') renderDevices();
}

let connectionDetailsComputer = '';
function connectionHistoryText(record) {
  if (!record) return '';
  const tr = I18N.tr, closed = record.closed, foreground = record.foreground;
  const time = event => event ? new Date(event.at).toISOString() : tr('未记录');
  const environment = event => `${tr(event.visibility === 'visible' ? '前台' : '后台')} · ${tr(event.online ? '网络在线' : '网络离线')} · ${event.phase} · Socket ${event.socketState}`;
  return [
    `${tr('关闭时间')}：${time(closed)}`,
    `${tr('关闭码')}：${closed.code} · ${tr('客户端来源')}：${closed.source}`,
    `${tr('关闭时')}：${environment(closed)} · ${tr(closed.current ? '当前电脑' : '其他电脑')}`,
    `${tr('后台计时')}：${closed.backgroundAt == null ? tr('未启动') : `${closed.at - closed.backgroundAt} ms`}`,
    `${tr('关闭前连接认证')}：${tr(closed.authed ? '已验证' : '未验证')} · ${tr('当前页面认证')}：${tr(closed.activeAuthed ? '已验证' : '未验证')}`,
    `${tr('回到前台')}：${time(foreground)}${foreground ? `\n${environment(foreground)} · ${tr('当前页面认证')}：${tr(foreground.activeAuthed ? '已验证' : '未验证')}` : ''}`,
    `${tr('重连请求')}：${time(record.reconnect)}${record.reconnect ? ` · ${record.reconnect.source}` : ''}`,
    `${tr('新建连接')}：${time(record.socket)}`,
    `${tr('认证成功')}：${time(record.authenticated)}${record.authenticated ? ` · ${tr(record.authenticated.resumed ? '复用中继会话' : '新建中继会话')}` : ''}`,
    `${tr('会话可用')}：${time(record.ready)}`,
  ].join('\n');
}
function showConnectionDetails(id) {
  const e = ovList.find(e => e.id === id);
  if (!e?.c) return;
  connectionDetailsComputer = id;
  const state = ovStOf(id), tr = I18N.tr, failure = state.failure;
  const checks = (state.checks || []).map(c => `<div class="connection-check"><span>${esc(tr(c.label))}</span><span class="${c.st}">${esc(tr(DIAG_TEXT[c.st]))}</span></div>`).join('');
  const technical = [failure?.stage, failure?.error, ...(state.checks || []).filter(c => c.st === 'err').map(c => tr(c.label) + '：' + diagReason(c))].filter(Boolean).join('\n');
  const history = connectionHistoryText(state.link?.lastClose);
  openSheet('connection-details', `<h3>连接详情</h3><p class="hint ovRaw">${esc(e.name)}</p>
    <p class="hint">${esc(tr(state.diagRunning ? '正在检测连接…' : state.conclusion || '连接未建立，请重试。'))}</p>
    ${checks}${technical ? `<pre class="connection-technical">${esc(technical)}</pre>` : ''}
    ${history ? `<div class="pSec">${tr('最近一次关闭与恢复')}</div><pre class="connection-technical" data-connection-history>${esc(history)}</pre><p class="hint">${tr('transport 表示未记录到客户端主动关闭来源，需结合中继日志判断。记录仅保留到本页关闭或刷新。')}</p>` : ''}
    <div class="optRow"><button class="opt" data-act="connectionRetry" data-computer="${esc(id)}">重新连接</button><button class="opt" data-act="connectionDiagnose" data-computer="${esc(id)}" ${state.diagRunning ? 'disabled' : ''}>重新检测</button></div>`);
}

function showViewportTrace() {
  const trace = viewportTrace, armed = store.get('viewport-trace-next') === '1';
  const state = !trace ? '尚未开始记录' : trace.active ? '正在记录布局' : trace.reason === 'full' ? '记录已达上限' : '记录已停止';
  openSheet('viewport-trace', `<h3>页面布局记录</h3>
    <p class="hint">记录视口、安全区、页面坐标和应用资源摘要，不含正文或配对信息，不上传；刷新后记录清除。</p>
    <p role="status">${esc(I18N.tr(state))} · ${trace?.samples.length || 0} / ${VIEWPORT_TRACE_LIMIT}</p>
    <button id="viewportTraceStart" class="opt" ${trace?.active ? 'disabled' : ''}>开始记录</button>
    <button id="viewportTraceStop" class="opt" ${trace?.active ? '' : 'disabled'}>停止记录</button>
    <button id="viewportTraceCopy" class="opt" ${!trace?.samples.length || trace.active ? 'disabled' : ''}>复制记录</button>
    <button id="viewportTraceArm" class="opt">${armed ? '取消下次启动记录' : '记录下次启动'}</button>
    <p class="hint">记录下次启动只保存一次性开关；关闭菜单后手动刷新或重新打开，即自动开始。不会自动刷新。</p>
    <p class="hint">依次复现：刷新主页、卡片键盘展开和收起、进入会话再返回；最后停止并复制。重新开始会替换旧记录。</p>
    <details><summary>查看记录</summary><pre class="ovRaw" style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(viewportTraceText())}</pre></details>
    <button id="viewportTraceBack" class="opt">返回菜单</button>`);
  $('viewportTraceStart').onclick = () => { startViewportTrace(); closeSheet(); };
  $('viewportTraceStop').onclick = () => { recordViewportTrace('stop'); stopViewportTrace(); showViewportTrace(); };
  $('viewportTraceCopy').onclick = () => copyText(viewportTraceText(), $('viewportTraceCopy'), false);
  $('viewportTraceArm').onclick = () => { store.set('viewport-trace-next', armed ? null : '1'); showViewportTrace(); };
  $('viewportTraceBack').onclick = showMainMenu;
}

function bindAutostartSwitch(row, computer) {
  const label = row.querySelector('.sub');
  const thumb = row.querySelector('.switch');
  const caption = message => { label.textContent = [computer?.name, I18N.tr(message)].filter(Boolean).join(' · '); };
  if (!computer?.relay) return caption('请先连接电脑');
  const current = () => row.isConnected && currentComputer()?.key === computer.key;
  async function readOrSet(enabled) {
    if (!current()) return;
    row.disabled = true;
    row.setAttribute('aria-busy', 'true');
    caption(enabled === undefined ? '正在读取自启动状态…' : '正在设置自启动…');
    const options = { computer, timeout: 20000 };
    try {
      const response = enabled === undefined ? await api('/api/autostart', options) : await post('/api/autostart', { enabled }, options);
      if (response.status === 404) throw new Error('请更新电脑中继以设置自启动');
      const state = await response.json();
      if (!response.ok || typeof state.enabled !== 'boolean') throw new Error(state.error || '无法读取电脑的自启动状态');
      if (!current()) return;
      row.setAttribute('aria-checked', String(state.enabled));
      thumb.classList.toggle('on', state.enabled);
      caption(state.trigger === 'boot' ? '随系统启动中继' : '登录后启动中继');
      row.onclick = () => readOrSet(!state.enabled);
      row.disabled = false;
    } catch (error) {
      if (current()) caption(error instanceof TypeError || error.name === 'AbortError' ? '电脑未响应，请重新打开菜单' : error.message);
    } finally {
      if (current()) row.removeAttribute('aria-busy');
    }
  }
  readOrSet();
}

function showHubSettings(pairing = null) {
  openSheet('hub-manager', `<div class="mainMenuHeader"><h3>自建 Hub</h3>
    <button id="hubAdminRefresh" class="menuHeaderAction" type="button" aria-label="刷新">↻</button></div>
    <p class="hint" id="hubAdminState" role="status"></p><div id="hubAdminContent"></div>`);
  const output = $('hubAdminState'), content = $('hubAdminContent');
  const current = () => sheetKind === 'hub-manager' && output.isConnected;
  let busy = false, issued = null, dirty = false;
  const splitList = value => value.split(',').map(item => item.trim()).filter(Boolean);
  const copy = async value => {
    try { await navigator.clipboard.writeText(value); status('已复制', true); }
    catch { copyText(value, $('hubPairUriCopy'), false); }
  };
  const run = async callback => {
    if (busy) return;
    busy = true;
    try {
      output.textContent = '正在处理…';
      await callback();
      if (current()) { dirty = false; render(true); }
    } catch (error) {
      if (current()) output.textContent = ({
        hub_admin_authentication_required: '机主授权已失效，请重新配对',
        enrollment_not_open: '请机主先开启相应授权窗口',
        alias_taken: '这个别名已被其他电脑使用',
        principal_not_found: 'Agent 身份已不存在，请刷新列表',
      })[error.message] || error.message;
    } finally { busy = false; }
  };
  function render(force = false) {
    if (!current()) return;
    const hub = mobileHub, state = mobileHubStatus;
    if (!force && (busy || dirty || content.contains(document.activeElement) && ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(document.activeElement?.tagName))) {
      output.textContent = hub ? mobileHubError || '已连接 · ' + hub.url : mobileHubError;
      return;
    }
    output.textContent = hub ? mobileHubError || (state ? '实时连接 · ' : '正在连接 · ') + hub.url : mobileHubError;
    if (!hub || pairing) {
      const instruction = pairing?.kind === 'node' ? '请在目标电脑 Hub 设置中申请授权。' : pairing?.kind === 'agent' ? '请在 Agent 的 OAuth 授权页面申请授权。' : '';
      content.innerHTML = `<form id="hubAdminPair" class="terminalSizeForm">
        <label>Hub HTTPS 地址<input name="url" type="url" placeholder="https://hub.example.com" value="${esc(pairing?.url || '')}" required></label>
        <label>入口名称（可选）<input name="label" maxlength="80" autocomplete="off" placeholder="Chrome · Android"></label>
        ${instruction ? '<p class="hint">' + esc(instruction) + '</p>' : ''}
        ${hub ? '<p class="hint">已连接另一个管理入口，请先断开当前 Hub。</p><button type="button" id="hubPairDisconnect">断开当前 Hub</button>' : ''}
        <button class="primary" type="submit" ${instruction || hub ? 'disabled' : ''}>申请 Hub 授权</button></form>`;
      if (hub) $('hubPairDisconnect').onclick = () => {
        if (confirm('断开当前 Hub 管理入口后继续配对？')) void run(disconnectMobileHub);
      };
      $('hubAdminPair').onsubmit = event => {
        event.preventDefault();
        const form = event.currentTarget;
        void run(async () => {
          if (mobileHub || instruction) return;
          hubEnrollmentAbort?.abort();
          const controller = hubEnrollmentAbort = new AbortController();
          await authorizeMobileHub(form.elements.url.value, form.elements.label.value, id => {
            if (current()) output.textContent = '等待机主批准 · ' + id.slice(0,12);
          }, controller.signal);
          pairing = null;
          ovPoll();
        });
      };
      return;
    }
    const devices = state?.devices || [];
    const principals = state?.principals || [];
    const pending = state?.pending || [];
    const nodeCards = devices.map(node => {
      const id = node.computer_id;
      const tags = Array.isArray(node.tags) ? node.tags.join(', ') : '';
      const peerTargets = Array.isArray(node.peer_targets) ? node.peer_targets.join(', ') : '*';
      const ready = (node.ready_apps || []).join(', ') || '暂无就绪 Agent';
      const pwa = node.pwa === 'unsupported' ? '需更新中继' : node.pwa === 'disabled' ? '操控未开启' : '';
      const access = node.effective_access === 'control' ? '可读写' : node.effective_access === 'read' ? '只读' : node.blocked_reason || '不可访问';
      return `<section class="pSec hub-node" data-hub-node="${esc(id)}">
        <div class="opt"><span class="lbl"><b>${esc(node.alias || node.name || id)}</b><span class="sub">${esc(id)} · ${node.online ? '在线' : '离线'}${pwa ? ' · ' + pwa : ''} · ${esc(node.platform || '未知平台')} · ${esc(access)}</span></span>
          <span class="tag">${node.online ? 'ONLINE' : 'OFFLINE'}</span></div>
        <div class="terminalSizeForm">
          <label>别名<input data-node-field="alias" value="${esc(node.alias || '')}" maxlength="64"></label>
          <label>标签（逗号分隔）<input data-node-field="tags" value="${esc(tags)}"></label>
          <label>入站权限<select data-node-field="inbound">
            <option value="off" ${node.inbound === 'off' ? 'selected' : ''}>关闭</option>
            <option value="read" ${node.inbound === 'read' ? 'selected' : ''}>只读</option>
            <option value="control" ${node.inbound === 'control' ? 'selected' : ''}>读写</option>
          </select></label>
          <label><input data-node-field="can_control_peers" type="checkbox" ${node.can_control_peers ? 'checked' : ''}>允许本机 Agent 控制其他电脑</label>
          <label>可控制目标（computer_id / alias / tag:name / *）<input data-node-field="peer_targets" value="${esc(peerTargets)}"></label>
          <button type="button" data-node-save="${esc(id)}">保存节点权限</button>
        </div>
        <div class="hint">Agent：${esc(ready)} · 活跃任务：${Number(node.active_tasks || 0)} · 待审批：${Number(node.waiting_approvals || 0)}${node.root ? ' · 根目录：' + esc(node.root) : ''}</div>
        <button class="opt danger" type="button" data-hub-revoke="node" data-hub-id="${esc(id)}">撤销电脑节点</button>
      </section>`;
    }).join('') || '<p class="hint">暂无登记电脑。请开启电脑授权窗口，再在目标电脑配置 Hub URL 并申请授权。</p>';
    const principalCards = principals.map(principal => {
      const id = principal.id;
      const targets = Array.isArray(principal.targets) ? principal.targets.join(', ') : '*';
      return `<section class="pSec hub-principal" data-hub-principal="${esc(id)}">
        <div class="opt"><span class="lbl"><b>${esc(principal.label)}</b><span class="sub">${esc(principal.role)} · ${esc(id)}</span></span>
          <span class="tag">${principal.role === 'owner' ? 'OWNER' : 'AGENT'}</span></div>
        ${principal.role === 'agent' ? `<div class="terminalSizeForm">
          <label>显示名称<input data-principal-field="label" value="${esc(principal.label)}" maxlength="80"></label>
          <label>权限范围<select data-principal-field="scope"><option value="read" ${principal.scope === 'read' ? 'selected' : ''}>只读</option><option value="control" ${principal.scope === 'control' ? 'selected' : ''}>读写</option></select></label>
          <label>目标范围（逗号分隔）<input data-principal-field="targets" value="${esc(targets)}"></label>
          <label><input data-principal-field="can_initiate_pairing" type="checkbox" ${principal.can_initiate_pairing ? 'checked' : ''}>允许 Agent 主动发起配对</label>
          <button type="button" data-principal-save="${esc(id)}">保存主体权限</button>
        </div>` : `<div class="hint">机主入口 · 完整管理权限</div>`}
        <div class="hint">Targets：${esc(targets)} · 配对权限：${principal.can_initiate_pairing ? '允许' : '禁止'}</div>
        <button class="danger" type="button" data-hub-revoke="${esc(principal.role)}" data-hub-id="${esc(id)}">撤销主体</button>
      </section>`;
    }).join('') || '<p class="hint">暂无主体。</p>';
    const approvals = pending.map(row => `<div class="opt hub-approval">
      <span class="lbl"><b>${esc(row.label || row.subject || row.kind)}</b><span class="sub">${esc(row.kind)} · ${esc(row.subject || '')} ${row.key_fingerprint ? ' · 公钥 ' + esc(row.key_fingerprint.slice(0,16)) : ''} ${row.policy ? '· 权限变更' : ''}</span></span>
      <div class="askBtns"><button type="button" data-hub-decide="no" data-hub-id="${esc(row.id)}">拒绝</button>
      <button type="button" data-hub-decide="yes" data-hub-id="${esc(row.id)}">批准</button></div>
    </div>`).join('') || '<p class="hint">没有待审批申请。</p>';
    const events = (mobileHubEvents || []).slice(-10).reverse().map(event => {
      const data = event.data || {};
      const node = devices.find(row => row.computer_id === event.computer_id);
      return `<div class="opt"><span class="lbl">${esc(event.type)} · ${esc(node?.alias || event.computer_id)}<span class="sub">${esc(data.name || data.state || '')} · event ${event.event_seq}</span></span></div>`;
    }).join('') || '<p class="hint">等待实时事件。</p>';
    content.innerHTML = `
      <h4 class="pSec">集群态势 · ${devices.filter(row => row.online).length}/${devices.length} 在线</h4>
      ${nodeCards}
      <h4 class="pSec">开启授权窗口</h4>
      <form id="hubPairGenerate" class="terminalSizeForm">
        <label>主体类型<select name="kind"><option value="node">电脑节点</option><option value="agent">Agent OAuth 客户端</option><option value="owner">机主管理入口</option></select></label>
        <div data-pair-node>
          <label>电脑别名<input name="alias" value="node-new" maxlength="64"></label>
          <label>标签<input name="tags" placeholder="lab, linux"></label>
          <label>入站权限<select name="inbound"><option value="off">关闭</option><option value="read">只读</option><option value="control">读写</option></select></label>
          <label><input name="can_control_peers" type="checkbox">允许该电脑上的 Agent 控制其他电脑</label>
          <label>可控制目标<input name="peer_targets" value="*"></label>
        </div>
        <div data-pair-agent hidden>
          <label>Agent 权限<select name="scope"><option value="read">只读</option><option value="control">读写</option></select></label>
          <label>目标范围<input name="targets" value="*"></label>
          <label><input name="can_initiate_pairing" type="checkbox">允许该 Agent 主动发起配对（高权限）</label>
        </div>
        <button type="submit">开启授权窗口</button>
      </form>
      ${issued ? `<div class="entryInvite"><div class="hint" id="hubPairCountdown"></div>
        <div class="entryInviteContent"><canvas id="hubPairQr" class="entryInviteQr" aria-label="Hub 配对二维码"></canvas>
        <div class="entryInviteText"><span>授权入口链接，不含凭证</span>
        <button type="button" id="hubPairUriCopy">复制配对链接</button></div></div></div>` : ''}
      <h4 class="pSec">待审批 · ${pending.length}</h4>${approvals}
      <h4 class="pSec">Principals · ${principals.length}</h4>${principalCards}
      <h4 class="pSec">实时事件</h4>${events}
      <button class="opt danger" type="button" id="hubAdminDisconnect">断开手机与 Hub</button>`;
    const pairForm = $('hubPairGenerate');
    const pairKind = pairForm.elements.kind;
    const syncPairFields = () => {
      pairForm.querySelector('[data-pair-node]').hidden = pairKind.value !== 'node';
      pairForm.querySelector('[data-pair-agent]').hidden = pairKind.value !== 'agent';
    };
    pairKind.onchange = syncPairFields;
    syncPairFields();
    pairForm.onsubmit = event => {
      event.preventDefault();
      const kind = pairKind.value, f = pairForm.elements;
      let preset = {};
      if (kind === 'node') preset = {
        alias: f.alias.value.trim(), tags: splitList(f.tags.value), inbound: f.inbound.value,
        can_control_peers: f.can_control_peers.checked, peer_targets: splitList(f.peer_targets.value),
      };
      if (kind === 'agent') preset = {
        scope: f.scope.value, targets: splitList(f.targets.value), can_initiate_pairing: f.can_initiate_pairing.checked,
      };
      if (kind === 'agent' && preset.can_initiate_pairing && !confirm('允许 Agent 主动配对其他电脑，确认授予此高权限？')) return;
      void run(async () => {
        const result = await mobileHubRequest(hub, 'open-enrollment', { kind, preset, pairing_page: location.origin + location.pathname });
        issued = { ...result, expiresAt: result.expires_at };
        clearInterval(hubManagerCountdown);
        render(true);
        drawQrModules($('hubPairQr'), issued.qr);
        const tick = () => {
          const label = $('hubPairCountdown');
          if (!label || !issued) return;
          const left = Math.max(0, Math.ceil((issued.expiresAt - Date.now()) / 1000));
          label.textContent = left ? '授权窗口剩余 ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') + ' · 等待申请' : '授权窗口已过期，请重新开启';
          if (!left) { issued = null; clearInterval(hubManagerCountdown); }
        };
        tick();
        hubManagerCountdown = setInterval(tick, 1000);
      });
    };
    if (issued) {
      drawQrModules($('hubPairQr'), issued.qr);
      $('hubPairUriCopy').onclick = () => void copy(issued.authorization_uri);
    }
    for (const button of content.querySelectorAll('[data-node-save]')) button.onclick = () => {
      const id = button.dataset.nodeSave, section = button.closest('[data-hub-node]');
      const field = name => section.querySelector('[data-node-field="' + name + '"]');
      const node = devices.find(row => row.computer_id === id);
      const fields = { alias: field('alias').value.trim(), tags: splitList(field('tags').value),
        inbound: field('inbound').value, can_control_peers: field('can_control_peers').checked,
        peer_targets: splitList(field('peer_targets').value) };
      if (fields.inbound === 'off' && node?.inbound !== 'off'
          && !confirm('关闭该电脑的所有入站访问？相关 Agent 将立即失去访问权限。')) return;
      if (fields.can_control_peers && !node?.can_control_peers
          && !confirm('允许该电脑上的 Agent 控制其他电脑？请确认其 peer_targets 范围。')) return;
      void run(async () => {
        await mobileHubRequest(hub, 'set-node', { target: id, ...fields });
        await refreshMobileHub(true);
      });
    };
    for (const button of content.querySelectorAll('[data-principal-save]')) button.onclick = () => {
      const id = button.dataset.principalSave, section = button.closest('[data-hub-principal]');
      const field = name => section.querySelector('[data-principal-field="' + name + '"]');
      const fields = { label: field('label').value.trim(), scope: field('scope').value,
        targets: splitList(field('targets').value), can_initiate_pairing: field('can_initiate_pairing').checked };
      if (fields.can_initiate_pairing && !principals.find(row => row.id === id)?.can_initiate_pairing
          && !confirm('允许此 Agent 主动发起配对？')) return;
      void run(async () => {
        await mobileHubRequest(hub, 'set-principal', { id, fields });
        await refreshMobileHub(true);
      });
    };
    for (const button of content.querySelectorAll('[data-hub-decide]')) button.onclick = () => {
      const approve = button.dataset.hubDecide === 'yes';
      const id = button.dataset.hubId;
      if (!confirm(approve ? '确认批准该配对或权限变更？' : '确认拒绝该申请？')) return;
      void run(async () => {
        await mobileHubRequest(hub, 'decide', { id, approve });
        await refreshMobileHub(true);
      });
    };
    for (const button of content.querySelectorAll('[data-hub-revoke]')) button.onclick = () => {
      const kind = button.dataset.hubRevoke, id = button.dataset.hubId;
      const question = kind === 'node' ? I18N.tr('撤销该电脑节点？此操作会立即使相关连接失效。')
        : '撤销该 ' + kind + '？此操作会立即使相关连接失效。';
      if (!confirm(question)) return;
      void run(async () => {
        await mobileHubRequest(hub, 'revoke', { kind, id });
        await refreshMobileHub(true);
      });
    };
    $('hubAdminDisconnect').onclick = () => {
      if (!confirm('断开此手机的 Hub 管理身份？')) return;
      void run(disconnectMobileHub);
    };
  }
  hubManagerRender = render;
  $('hubAdminRefresh').onclick = () => void run(() => refreshMobileHub(true));
  // Preserve unsaved input across focus changes and asynchronous Hub snapshots.
  content.addEventListener('input', () => { dirty = true; });
  content.addEventListener('change', () => { dirty = true; });
  render();
  if (mobileHub && !pairing) void refreshMobileHub(true).catch(() => {});
}

function openHubAuthorizationLink() {
  const pairing = parseMobileHubAuthorization(location.hash);
  if (!pairing) return;
  const params = new URLSearchParams(location.hash.slice(1));
  for (const key of ['hub-authorize', 'kind']) params.delete(key);
  history.replaceState(null, '', location.pathname + location.search + (params.size ? '#' + params.toString() : ''));
  showHubSettings(pairing);
}
window.addEventListener('hashchange', openHubAuthorizationLink);
document.addEventListener('DOMContentLoaded', openHubAuthorizationLink, { once: true });

function showComputerHubSettings() {
  const computer = currentComputer();
  if (!computer?.device || computer.hub) return;
  openSheet('hub-settings', `<h3>这台电脑的 Hub 接入</h3><p class="hint" id="hubConnectionState" role="status">正在读取…</p>
    <form id="hubPairForm" class="terminalSizeForm" hidden>
      <label>Hub URL<input name="url" type="url" placeholder="https://hub.example.com" required></label>
      <button type="submit">连接并申请授权</button>
    </form>
    <div id="hubPairedActions" class="askBtns" hidden><button class="danger" id="hubDisconnect" type="button">断开本机</button></div>
    <div id="hubDeviceList"></div>`);
  const connection = $('hubConnectionState');
  const form = $('hubPairForm');
  const submit = form.querySelector('[type=submit]');
  const disconnect = $('hubDisconnect');
  const states = { disabled: '未连接', connecting: '连接中', approval_pending: '等待 Hub 机主批准',
    online: '在线', offline: '离线，正在重新连接', managed_elsewhere: '由另一已配对入口管理',
    local_authorization_revoked: '本机授权已失效', device_not_paired: 'Hub 配对已失效',
    hub_identity_changed: 'Hub 身份已变更', unsupported_protocol_version: 'Hub 协议版本不兼容',
    connection_replaced: '同一设备已通过另一实例连接 Hub' };
  const errors = { hub_wss_required: '请输入有效的 HTTPS 或 WSS 地址', invalid_hub_pairing: '请检查 Hub 地址和登记窗口',
    hub_disconnect_before_pairing: '请先断开现有 Hub', hub_local_authorization_required: '此入口没有管理权限' };
  const current = () => connection.isConnected && sheetKind === 'hub-settings' && currentComputer()?.key === computer.key;
  let busy = false;
  const update = async action => {
    if (busy || !current()) return;
    busy = true;
    submit.disabled = disconnect.disabled = true;
    try {
      const res = action ? await post('/api/hub', action, { computer }) : await api('/api/hub', { computer });
      const data = await res.json();
      if (!current()) return;
      if (!res.ok) throw Error(errors[data.error] || '无法连接电脑上的 Hub 设置');
      const managing = data.state !== 'managed_elsewhere';
      const active = managing && data.state !== 'disabled';
      connection.textContent = (states[data.state] || '无法读取状态') + (active && data.url ? ' · ' + data.url : '')
        + (active ? ' · 入站：' + (data.inbound || 'off') + ' · Agent 跨机控制：' + (data.can_control_peers ? '允许' : '关闭') : '')
        + (data.state === 'approval_pending' && data.binding_fingerprint ? ' · ' + data.binding_fingerprint : '');
      form.hidden = !managing || active;
      $('hubPairedActions').hidden = !active;
      if (!active && data.url && !form.elements.url.value) form.elements.url.value = data.url;
      $('hubDeviceList').innerHTML = (data.devices || []).map(row => {
        const access = row.local ? '本机' : row.peer_access === 'control' ? '可控制'
          : row.peer_access === 'read' ? '可只读' : row.file_transfer ? '传输能力可用（仍需 Hub 授权）' : '未授权';
        const label = row.online ? '在线 · ' + access : '离线';
        return `<div class="opt"><span class="lbl">${esc(row.name)}</span><span class="tag">${label}</span></div>`;
      }).join('');
    } catch (error) {
      if (current()) connection.textContent = error instanceof TypeError ? '无法读取电脑上的 Hub 设置' : error.message;
    } finally {
      busy = false;
      submit.disabled = disconnect.disabled = false;
    }
  };
  form.onsubmit = event => {
    event.preventDefault();
    void update({ action: 'authorize', url: form.elements.url.value.trim() });
  };
  disconnect.onclick = () => void update({ action: 'disconnect' });
  const poll = async () => {
    await update();
    if (current()) setTimeout(poll, 3000);
  };
  void poll();
}

function showTaskDiagnostics() {
  if (store.get('developer-mode') !== '1') return;
  const computer = currentComputer();
  const last = computer && store.get('task-diagnostics-last:' + computer.id + ':' + computer.device);
  openSheet('task-diagnostics', `<h3>${I18N.tr('任务诊断')}</h3>
    <form id="taskDiagnosticsForm" class="terminalSizeForm">
      <label class="lbl">${I18N.tr('查询方式')}
        <select name="kind"><option value="task_id">task_id</option><option value="operation_id"${last ? ' selected' : ''}>operation_id</option></select>
      </label>
      <label class="lbl">${I18N.tr('诊断编号')}
        <input name="id" type="text" value="${esc(last || '')}" required maxlength="36" spellcheck="false" autocomplete="off">
      </label>
      <button class="opt" type="submit">${I18N.tr('读取轨迹')}</button>
      <p class="hint" id="taskDiagnosticsStatus" role="status"></p>
      <pre id="taskDiagnosticsResult" class="ovRaw" style="white-space:pre-wrap;overflow-wrap:anywhere" hidden></pre>
    </form>
    <button class="opt" id="taskDiagnosticsBack">${I18N.tr('返回菜单')}</button>`);
  const form = $('taskDiagnosticsForm'), status = $('taskDiagnosticsStatus'), output = $('taskDiagnosticsResult');
  $('taskDiagnosticsBack').onclick = showMainMenu;
  form.onsubmit = async event => {
    event.preventDefault();
    if (!computer?.relay) { status.textContent = I18N.tr('请先连接电脑'); return; }
    const id = form.elements.id.value.trim();
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
      status.textContent = I18N.tr('请输入有效的 UUID');
      return;
    }
    form.querySelector('[type=submit]').disabled = true;
    status.textContent = I18N.tr('正在读取轨迹…');
    output.hidden = true;
    output.textContent = '';
    try {
      const query = new URLSearchParams({ [form.elements.kind.value]: id });
      const response = await api('/api/task-diagnostics?' + query, { computer });
      if (!response.ok) throw new Error('无法读取任务诊断');
      const value = await response.json();
      if (!form.isConnected || currentComputer()?.id !== computer.id || currentComputer()?.device !== computer.device) return;
      if (!value.traces?.length) { status.textContent = I18N.tr('没有可用的诊断记录'); return; }
      output.textContent = JSON.stringify(value, null, 2);
      output.hidden = false;
      status.textContent = '';
    } catch {
      if (form.isConnected) status.textContent = I18N.tr('无法读取任务诊断');
    } finally {
      if (form.isConnected) form.querySelector('[type=submit]').disabled = false;
    }
  };
}
