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

function showHubSettings() {
  openSheet('hub-manager', `<div class="mainMenuHeader"><h3>自建 Hub</h3>
    <button id="hubAdminRefresh" class="menuHeaderAction" type="button" aria-label="刷新">↻</button></div>
    <p class="hint" id="hubAdminState" role="status"></p><div id="hubAdminContent"></div>`);
  const output = $('hubAdminState'), content = $('hubAdminContent');
  const current = () => sheetKind === 'hub-manager' && output.isConnected;
  let busy = false, issued = '', source = '', target = '';
  const run = async callback => {
    if (busy) return;
    busy = true;
    try {
      output.textContent = '正在处理…';
      await callback();
      if (current()) render();
    } catch (error) {
      if (current()) output.textContent = ({
        hub_admin_authentication_required: '机主授权已失效，请断开后重新配对',
        invalid_admin_invitation: '配对码无效、已使用或已过期',
      })[error.message] || error.message;
    } finally { busy = false; }
  };
  function render() {
    const hub = mobileHub, state = mobileHubStatus;
    const direct = currentComputer();
    const adapter = direct && !direct.hub
      ? '<button class="opt" type="button" id="hubOpenAdapter"><span class="lbl">这台电脑的 Hub 接入</span><span class="tag">›</span></button>' : '';
    output.textContent = hub ? mobileHubError || (state ? '已连接 · ' : '正在连接 · ') + hub.url : '';
    if (!hub) {
      content.innerHTML = `<form id="hubAdminPair" class="terminalSizeForm">
        <label>Hub URL<input name="url" type="url" placeholder="https://hub.example.com" required></label>
        <label>机主配对码<input name="code" type="password" autocomplete="off" required></label>
        <button class="primary" type="submit">连接 Hub</button></form>` + adapter;
      $('hubAdminPair').onsubmit = event => {
        event.preventDefault();
        const form = event.currentTarget;
        void run(async () => {
          await pairMobileHub(form.elements.url.value, form.elements.code.value);
          if (!direct && loadComputers().length) {
            saveComputers(loadDirectComputers(), loadComputers()[0].key);
            void boot();
          } else ovPoll();
        });
      };
    } else {
      const devices = state?.devices || [];
      const optionList = (chosen, skip) => devices.filter(row => row.computer_id !== skip)
        .map(row => `<option value="${esc(row.computer_id)}" ${row.computer_id === chosen ? 'selected' : ''}>${esc(row.name)}</option>`).join('');
      source = devices.some(row => row.computer_id === source) ? source : devices[0]?.computer_id || '';
      target = target !== source && devices.some(row => row.computer_id === target) ? target
        : devices.find(row => row.computer_id !== source)?.computer_id || '';
      const scope = state?.peer_grants?.find(row => row.source === source && row.target === target)?.scope;
      const revoke = (kind, id) => `<button class="danger" type="button" data-hub-revoke="${kind}" data-hub-id="${esc(id)}">撤销</button>`;
      const section = (title, rows, empty) => `<h4 class="pSec">${title}</h4>${rows || `<p class="hint">${empty}</p>`}`;
      content.innerHTML = `${section('电脑', devices.map(row => {
        const capability = row.pwa === 'enabled' ? '可控制' : row.pwa === 'unsupported' ? '需更新中继' : '操控未开启';
        return `<div class="opt hub-management-row"><span class="lbl">${esc(row.name)}<span class="sub">${esc(row.computer_id)}</span></span>
          <span class="tag">${row.online ? '在线 · ' + capability : '离线'}</span>${revoke('device', row.computer_id)}</div>`;
      }).join(''), '暂无登记电脑')}
      <div class="askBtns hub-management-actions"><button type="button" data-hub-code="device">生成电脑配对码</button>
        <button type="button" data-hub-code="oauth">生成 OAuth 配对码</button></div>
      ${issued ? `<label class="hub-admin-code">3 分钟内有效<input readonly value="${esc(issued)}"></label>` : ''}
      ${section('待审批', (state?.pending || []).map(row => `<div class="opt hub-management-row">
        <span class="lbl">${esc(row.label)}<span class="sub">${esc(row.kind)} · ${esc(row.confirmation)} ${esc(row.scope)}</span></span>
        <button type="button" data-hub-decide="yes" data-hub-id="${esc(row.id)}">批准</button>
        <button type="button" data-hub-decide="no" data-hub-id="${esc(row.id)}">拒绝</button></div>`).join(''), '没有待审批申请')}
      ${section('OAuth 客户端', (state?.clients || []).map(row => `<div class="opt hub-management-row">
        <span class="lbl">${esc(row.client || row.id)}<span class="sub">${esc(row.scope)}</span></span>${revoke('oauth', row.id)}</div>`).join(''), '暂无客户端')}
      ${devices.length > 1 ? `<h4 class="pSec">电脑互控</h4><form id="hubAdminGrant" class="hub-grant-form">
        <label>来源<select name="source">${optionList(source)}</select></label>
        <label>目标<select name="target">${optionList(target, source)}</select></label>
        <label>权限<select name="scope"><option value="">无</option><option value="ra:read" ${scope === 'ra:read' ? 'selected' : ''}>只读</option>
          <option value="ra:read ra:control" ${scope === 'ra:read ra:control' ? 'selected' : ''}>可控</option></select></label>
        <button type="submit">保存授权</button></form>` : ''}
      <button class="opt danger" type="button" id="hubAdminDisconnect"><span class="lbl">断开手机与 Hub</span></button>${adapter}`;
      const grant = $('hubAdminGrant');
      if (grant) {
        grant.elements.source.onchange = () => { source = grant.elements.source.value; render(); };
        grant.elements.target.onchange = () => { target = grant.elements.target.value; render(); };
        grant.onsubmit = event => {
          event.preventDefault();
          const scope = grant.elements.scope.value;
          void mutate(scope ? 'peer-grant' : 'peer-revoke', scope ? { source, target, scope } : { source, target });
        };
      }
      $('hubAdminDisconnect').onclick = () => void run(disconnectMobileHub);
      for (const button of content.querySelectorAll('[data-hub-code], [data-hub-decide], [data-hub-revoke]')) {
        button.onclick = () => {
          const { hubCode, hubDecide, hubRevoke, hubId } = button.dataset;
          if (hubCode) void run(async () => { issued = (await mobileHubRequest(hub, 'code', { kind: hubCode })).code; });
          else if (hubDecide) void mutate('decide', { id: hubId, approve: hubDecide === 'yes' });
          else void mutate('revoke', { id: hubId, kind: hubRevoke });
        };
      }
    }
    if ($('hubOpenAdapter')) $('hubOpenAdapter').onclick = showComputerHubSettings;
  }
  function mutate(action, data) {
    return run(async () => {
      await mobileHubRequest(mobileHub, action, data);
      await refreshMobileHub(true);
      ovPoll();
    });
  }
  $('hubAdminRefresh').onclick = () => void run(() => refreshMobileHub(true));
  render();
  if (mobileHub) void run(() => refreshMobileHub(true));
}

function showComputerHubSettings() {
  const computer = currentComputer();
  if (!computer || computer.hub) return;
  openSheet('hub-settings', `<h3>这台电脑的 Hub 接入</h3><p class="hint" id="hubConnectionState" role="status">正在读取…</p>
    <form id="hubPairForm" class="terminalSizeForm" hidden>
      <label>Hub URL<input name="url" type="url" placeholder="https://hub.example.com" required></label>
      <label>一次性配对码<input name="code" type="password" autocomplete="off" required></label>
      <label><input name="control" type="checkbox">允许控制 Agent、文件和终端</label>
      <button type="submit">连接并申请配对</button>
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
  const errors = { hub_wss_required: '请输入有效的 HTTPS 或 WSS 地址', invalid_hub_pairing: '请检查一次性配对码',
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
        + (data.state === 'approval_pending' && data.binding_fingerprint ? ' · ' + data.binding_fingerprint : '');
      form.hidden = !managing || active;
      $('hubPairedActions').hidden = !active;
      if (form.hidden) form.elements.code.value = '';
      if (!active && data.url && !form.elements.url.value) form.elements.url.value = data.url;
      $('hubDeviceList').innerHTML = (data.devices || []).map(row => {
        const access = row.local ? '本机' : row.peer_access === 'control' ? '可控制' : row.peer_access === 'read' ? '可只读'
          : data.control && row.file_transfer ? '仅传输' : '未授权';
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
    const { url, code, control } = form.elements;
    void update({ action: 'pair', url: url.value.trim(), code: code.value.trim(), control: control.checked });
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
