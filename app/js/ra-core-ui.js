/* RA Core coordinates explicit, origin-bound requests from the overview. */
const RaCoreUI = (() => {
  const tr = I18N.tr;
  const path = '/api/ra-core/';
  const cacheTtl = 20000;
  const workRefreshMs = 5000;
  const digest = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
  const actions = {
    'list-files': '列出工作区文件', 'read-file': '读取文件', 'create-file': '创建文件', 'save-file': '保存文件',
    'open-terminal': '打开终端', 'read-terminal': '读取终端', 'send-terminal': '向终端发送输入',
    'interrupt-terminal': '中断终端', 'close-terminal': '关闭终端',
  };
  const labels = {
    ready: '可用', unavailable: '不可用', unverified: '待核验', unregistered: '未登记',
    online: '在线', offline: '离线', loading: '连接中', auth: '需要重新授权', old: '中继版本过旧', foreign: '其他网页入口',
    active: '已激活', expired: '已过期', exhausted: '用量已用完', revoked: '已撤销', stale: '绑定已变更',
    RESERVED: '已登记操作', STARTED: '正在执行', SUCCEEDED: '已完成', FAILED: '执行失败', UNKNOWN: '结果待核对',
  };
  const errors = {
    unauthorized: '设备授权不可用，请检查配对或二次验证。',
    pairing_unavailable: '设备配对已失效。',
    unsupported: '当前中继未提供 RA Core。',
    request_failed: '读取失败，请检查中继连接后刷新。',
    journal_unavailable: '操作日志不可用，请检查中继状态。',
    ra_core_unavailable: 'RA Core 暂时不可用。',
    origin_unavailable: '原会话未就绪，或该会话的记录已不可用。',
    origin_stale: '原会话已切换，请在对应卡片重新打开。',
    binding_stale: '远端工作区绑定已变更，请检查电脑互控中的登记。',
    peer_untrusted: '目标指纹未核验，请检查电脑互控中的登记。',
    peer_denied: '目标电脑拒绝请求，请检查工作区授权和指纹。',
    peer_unverified: '未收到目标的可验证回执，请检查 B 的连接和工作区授权。',
    peer_outcome_unknown: '未收到可验证的操作回执，请在工作页核对结果。',
    peer_rejected: '目标电脑拒绝执行，请检查工作区是否可用。',
    activation_exists: '这个工作区已有有效激活，请刷新后检查。',
    activation_required: '当前操作需要有效激活。',
    activation_unavailable: '激活已失效，请刷新后检查授权状态。',
    action_not_activated: '激活已失效，请刷新后检查授权状态。',
    activation_exhausted: '用量已用完',
    invalid_workspace_path: '请输入工作区内的相对路径，不允许上级目录、绝对路径或空路径。',
    invalid_workspace_text: '输入内容无效或超过操作大小限制。',
  };
  const snapshots = new Map();
  let view = null;
  const actionLabel = id => tr(actions[id] || id);
  const errorText = error => {
    const code = error?.code || error;
    return errors[code] ? tr(errors[code]) : /^[a-z][a-z0-9_]+$/.test(code || '')
      ? tr('请求失败') + ' · ' + code : tr(errors.request_failed);
  };
  const stateBadge = state => `<span class="ra-label" data-state="${esc(state)}">${esc(tr(labels[state] || '状态待确认'))}</span>`;
  const message = (text, error = false) => `<p class="ra-status${error ? ' ra-error' : ''}" role="status">${esc(text)}</p>`;
  const nodeName = (id, entries = ovList) => entries.find(row => row.id === id)?.name || id;
  const appName = app => OV_AGENT[app] || app;
  const displayTime = at => at ? new Date(at).toLocaleString() : '';
  const ref = row => `${appName(row.app)} · ${row.threadId}`;
  const fail = code => Object.assign(new Error(code), { code });
  const ownOrigin = (owner, origin) => digest(origin?.id) && origin.computerId === owner.id && origin.deviceId === owner.device;
  const selectedOrigin = (origins, app, threadId) => {
    const rows = origins.filter(row => row.app === app && row.threadId === threadId);
    return rows.length === 1 ? rows[0] : null;
  };

  function source(entry) {
    const link = entry?.c && !entry.foreign && linkForComputerKey(entry.c.key);
    if (!link?.authed || link.socket?.readyState !== 1 || !link.relay || navigator.onLine === false) return null;
    const owner = loadComputers().find(row => row.id === entry.id && row.key === entry.c.key && row.token === link.computer.token);
    return owner?.device ? { owner: { ...owner, relay: link.relay }, link } : null;
  }

  async function get(owner, route, signal) {
    const target = path + route, headers = await entryHeaders(owner, 'GET', target);
    signal.throwIfAborted();
    const response = await fetch(owner.relay + target, { headers, cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw fail(response.status === 401 ? 'unauthorized' : response.status === 404 ? 'unsupported' : body.error || 'request_failed');
    return body;
  }

  async function snapshot(owner, signal, originId = '') {
    const data = await get(owner, 'snapshot' + (originId ? '?' + new URLSearchParams({ originId }) : ''), signal);
    if (data.version !== 1 || !Array.isArray(data.nodes) || !data.nodes.some(node => node.kind === 'local' && node.id === owner.id)
      || !Array.isArray(data.origins) || !Array.isArray(data.activations)) throw fail('invalid_snapshot');
    return { ...data, origins: data.origins.filter(row => ownOrigin(owner, row)),
      activations: data.activations.filter(row => row.originId === originId) };
  }

  function originHistory(owner, found) {
    const key = `ra-core-work-origins:${owner.id}:${owner.device}`;
    let rows;
    try { rows = JSON.parse(store.get(key) || '[]'); } catch {}
    rows = Array.isArray(rows) ? rows.filter(row => ownOrigin(owner, row)) : [];
    if (found) {
      const { id, app, threadId, computerId, deviceId } = found;
      rows = [{ id, app, threadId, computerId, deviceId }, ...rows.filter(row => row.id !== id)].slice(0, 100);
      store.set(key, JSON.stringify(rows));
    }
    return rows;
  }

  async function loadView(state, force = false) {
    const { owner, controller, binding, level } = state;
    if (!owner) return;
    state.loading = true;
    state.error = '';
    const cacheKey = `${owner.id}|${owner.device}|${owner.relay}`;
    try {
      const cached = snapshots.get(cacheKey);
      const recent = !force && cached?.socket === state.socket && cached.binding === binding.key && Date.now() - cached.at < cacheTtl;
      const data = recent ? cached.data : await snapshot(owner, controller.signal);
      if (view !== state || controller.signal.aborted) return;
      if (!recent) {
        snapshots.set(cacheKey, { socket: state.socket, binding: binding.key, at: Date.now(), data });
        if (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value);
      }
      const current = selectedOrigin(data.origins, binding.app, binding.thread);
      if (level === 'fusion') {
        state.data = data;
        state.origins = [...new Map([...data.origins, ...originHistory(owner)].map(row => [row.id, row])).values()];
        const next = state.origins.find(row => row.id === state.originId)
          || current || state.origins[0];
        if (next) loadWork(state, next.id);
      } else {
        let scoped = data, accessOrigin = null;
        if (current) {
          try {
            scoped = await snapshot(owner, controller.signal, current.id);
            if (selectedOrigin(scoped.origins, binding.app, binding.thread)?.id !== current.id) throw fail('origin_stale');
            accessOrigin = current;
          } catch (error) {
            if (error.code !== 'origin_unavailable') throw error;
          }
        }
        if (view !== state || controller.signal.aborted) return;
        state.data = scoped;
        state.accessOrigin = accessOrigin;
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        snapshots.delete(cacheKey);
        state.data = state.accessOrigin = null;
        state.error = errorText(error);
      }
    } finally {
      state.loading = false;
      if (view === state && !controller.signal.aborted) ovRender();
    }
  }

  async function loadWork(state, originId, polling = false) {
    clearTimeout(state.workTimer);
    state.workController?.abort();
    const controller = state.workController = new AbortController();
    const signal = AbortSignal.any([state.controller.signal, controller.signal]);
    state.originId = originId;
    if (!polling) {
      state.operations = [];
      state.workError = '';
      state.workLoading = true;
    }
    try {
      const rows = await get(state.owner, 'work?' + new URLSearchParams({ originId }), signal);
      if (signal.aborted || view !== state) return;
      state.operations = rows.operations.filter(row => row.origin?.id === originId && ownOrigin(state.owner, row.origin));
      state.workError = '';
      if (state.operations.length) originHistory(state.owner, state.operations[0].origin);
    } catch (error) {
      if (!signal.aborted) state.workError = errorText(error);
    } finally {
      if (view === state && !signal.aborted) {
        state.workLoading = false;
        if (state.operations?.some(row => row.state === 'RESERVED' || row.state === 'STARTED')) {
          state.workTimer = setTimeout(() => loadWork(state, originId, true), workRefreshMs);
        }
        ovRender();
      }
    }
  }

  function sync(nav, entries) {
    const visible = document.visibilityState === 'visible' && !document.body.classList.contains('conv');
    const level = visible && ['devices', 'fusion'].includes(nav.level) ? nav.level : '';
    const id = level ? nav.comp || currentComputer()?.id : '';
    const entry = id && entries.find(row => row.id === id);
    const connection = level ? source(entry) : null;
    const binding = connection?.link.binding;
    const current = connection && currentComputer();
    const foregroundReady = current && current.id === id && windowReady && !selectedConversation.navigation && lastChat?.thread === current.threadId;
    const parkedReady = connection && computerBindingReady(connection.link);
    const app = foregroundReady ? currentApp : parkedReady ? binding.app : '';
    const thread = foregroundReady ? current.threadId : parkedReady ? binding.threadId : '';
    const key = JSON.stringify([level, id, connection?.owner.device, connection?.owner.relay, app, thread]);
    const socket = connection?.link.socket;
    if (view?.key === key && view.socket === socket) return;
    const previous = view;
    previous?.controller?.abort();
    clearTimeout(previous?.workTimer);
    view = level ? { key, socket, id, level, owner: connection?.owner, binding: { app, thread, key: JSON.stringify([app, thread]) },
      controller: new AbortController(), loading: !!connection,
      originId: previous && previous.id === id ? previous.originId : '' } : { key, socket };
    if (connection) {
      const state = view;
      queueMicrotask(() => { if (view === state) loadView(state); });
    }
  }

  function refresh() {
    if (!view?.owner || view.loading) return;
    loadView(view, true);
    ovRender();
  }

  function selectOrigin(id) {
    if (!view?.origins?.some(row => row.id === id)) return;
    loadWork(view, id);
    ovRender();
  }

  function summary(row) {
    const data = row.result || {};
    return [Number.isSafeInteger(data.entryCount) ? `${tr('目录条目')} ${data.entryCount}` : '',
      Number.isSafeInteger(data.size) ? `${data.size} B` : '', data.truncated ? tr('结果已截断') : '',
      data.sent ? tr('输入已提交') : '', data.closed ? tr('终端已关闭') : '',
      data.exited && !data.closed ? tr('终端已退出') : '',
      Number.isSafeInteger(data.exitCode) ? `${tr('退出码')} ${data.exitCode}` : ''].filter(Boolean).join(' · ');
  }

  function rowCard(row) {
    const { html } = globalThis.RaBridge?.overviewViews;
    const state = labels[row.state] ? row.state : 'UNKNOWN';
    const note = row.error ? errorText(row.error) : summary(row);
    return html`<article key=${row.id} class="ra-card ra-receipt-row" data-ov-node=${'ra-operation:' + row.id}>
      <div class="ra-receipt-main"><strong>${actionLabel(row.action)}</strong><span class="ra-label" data-state=${state}>${tr(labels[state])}</span>
        <p class="ovRaw">${nodeName(row.origin.computerId)} → ${nodeName(row.nodeId)} · ${row.workspaceId}</p>
        <p>${displayTime(row.finishedAt ?? row.startedAt ?? row.reservedAt)}</p>
        ${note && html`<p class=${'ra-status' + (row.error ? ' ra-error' : '')} role="status">${note}</p>`}
      </div>
      <button type="button" class="ra-control" data-ov="ra-operation" data-id=${row.id} aria-haspopup="dialog">${tr('查看回执')}</button>
    </article>`;
  }

  function heading(id, label) {
    const { html } = globalThis.RaBridge?.overviewViews;
    return html`<div class="ra-section-head"><h2 id=${id}>${tr(label)}</h2>
      <button type="button" class="ra-control" data-ov="ra-refresh" data-ra-refresh="" disabled=${view?.loading || !view?.owner}>${tr('刷新')}</button>
    </div>`;
  }

  function viewStatus() {
    if (view?.loading) return message(tr('正在读取中继状态…'));
    if (view?.error) return message(view.error, true);
    if (!view?.owner) return message(tr('请选择已连接并通过配对验证的电脑。'));
    return '';
  }

  const viewState = () => view?.loading ? 'loading' : view?.error ? 'error' : view?.data ? 'ready' : 'unavailable';

  function work() {
    const { html, Markup } = globalThis.RaBridge?.overviewViews;
    const origins = view?.origins || [], operations = view?.operations || [];
    const status = viewStatus();
    const picker = origins.length > 0 && html`<label class="ra-origin">${tr('原会话')}<select data-ra-origin="" value=${view.originId || ''}>
      ${origins.map(row => html`<option key=${row.id} value=${row.id}>${ref(row)}</option>`)}
    </select></label>`;
    const records = view?.workLoading ? 'loading' : view?.workError ? 'error' : 'ready';
    return html`<section key="ra-work" class="ra-section" data-ra-work=${viewState()} data-ra-records=${records} data-ra-source=${view?.id || ''}
      aria-labelledby="ra-work-title">
      ${heading('ra-work-title', '关联跨设备操作')}
      ${status && html`<${Markup} as="div" content=${status}/>`}${picker}
      ${view?.workLoading && html`<p class="ra-status" role="status">${tr('正在读取操作记录…')}</p>`}
      ${view?.workError && html`<p class="ra-status ra-error" role="status">${view.workError}</p>`}
      ${operations.length ? html`<div class="ra-grid ra-receipts">${operations.map(rowCard)}</div>`
        : !status && !view?.workLoading && !view?.workError && html`<p class="ra-status" role="status">
          ${tr(origins.length ? '这个会话暂无关联操作。' : '暂无可读取的原会话。打开概览中的会话卡片以查看跨设备操作。')}
        </p>`}
    </section>`;
  }

  function capabilityInfo(row, blocked) {
    const app = row.id?.startsWith('agent:') ? row.id.slice(6) : '';
    const name = app ? appName(app) : tr(({ files: '文件', terminal: '终端', phone: '手机' })[row.id] || row.id);
    const state = blocked ? 'unavailable' : ['ready', 'unavailable', 'unverified'].includes(row.availability) ? row.availability : 'unverified';
    return { app, name, state };
  }

  function capabilities(rows = [], blocked = false) {
    return rows.length ? `<ul class="ra-list">${rows.map(row => {
      const { name, state } = capabilityInfo(row, blocked);
      return `<li data-ra-capability="${esc(row.id)}"><span>${esc(name)}</span>${stateBadge(state)}</li>`;
    }).join('')}</ul>` : '';
  }

  function activationInfo(row) {
    if (!row) return tr('远端授权待核验');
    const state = row.state === 'active' && row.expiresAt <= Date.now() ? 'expired' : row.state;
    return [tr(labels[state] || '状态待确认'), `${tr('授权核验')} ${displayTime(row.grantVerifiedAt)}`,
      `${tr('到期')} ${displayTime(row.expiresAt)}`, `${tr('用量')} ${row.uses}/${row.maxUses}`].join(' · ');
  }

  function deviceInfo(id, entries = ovList) {
    const entry = entries.find(row => row.id === id), node = view?.data?.nodes.find(row => row.id === id);
    const link = entry?.c && linkForComputerKey(entry.c.key);
    let state = entry ? ovComputerStatus(entry) : 'unverified';
    if (entry?.foreign) state = 'foreign';
    else if (state === 'loading' && link?.authed && link.socket?.readyState === 1) state = 'online';
    const availability = state === 'online' ? 'ready' : ['offline', 'auth', 'old'].includes(state) ? 'unavailable' : 'unverified';
    const overview = ovSt.get(id)?.data;
    const os = overview?.os;
    const platform = ({ linux: 'Linux', win32: 'Windows', darwin: 'macOS' })[os] || os;
    return { id, entry, node, state, availability, platform, overview, name: nodeName(id, entries) };
  }

  function deviceWorkspaces({ id, node }) {
    const workspaces = node?.workspaces || [];
    if (!workspaces.length) {
      return view?.data && id !== view.id ? `<p data-ra-registration="unregistered">${tr('远端工作区')} · ${stateBadge('unregistered')}</p>` : '';
    }
    return workspaces.map(workspace => {
      const activation = view.data.activations.find(row => row.nodeId === id && row.workspaceId === workspace.id);
      const registered = workspace.state === 'registered';
      return `<div class="ra-workspace" data-ra-workspace="${esc(workspace.id)}" data-ra-registration="${registered ? 'registered' : 'unavailable'}">
        <p>${tr('远端工作区')} · ${tr(registered ? '已登记' : '不可用')}</p>
        <p class="ovRaw">${esc(workspace.id)}</p>
        ${capabilities(workspace.capabilities, !registered)}${message(activationInfo(activation))}
        ${activation?.actions.length ? message(activation.actions.map(actionLabel).join(' · ')) : ''}</div>`;
    }).join('');
  }

  function deviceChips(device) {
    const { html } = globalThis.RaBridge?.overviewViews;
    const rows = device.node.capabilities || [];
    const sessions = device.overview?.sessions || [];
    return rows.length > 0 && html`<ul class="ra-list ra-device-capabilities">
      ${rows.map(row => {
        const { app, name, state } = capabilityInfo(row, device.availability === 'unavailable');
        const modes = app && device.state === 'online' && [...new Set(sessions
          .filter(session => session.app === app && !session.dormant)
          .map(session => ovTransportStatus(session.transport)).filter(Boolean))].join(' · ');
        return html`<li key=${row.id} data-ra-capability=${row.id}><span>${name}</span>
          <span class="ra-label" data-state=${state}>${modes || tr(labels[state])}</span></li>`;
      })}
    </ul>`;
  }

  function deviceCard(device, sourceCard = false) {
    const { html, Markup } = globalThis.RaBridge?.overviewViews;
    const { id, node, name, state, availability, platform, entry } = device;
    const workspace = deviceWorkspaces(device);
    const retry = state === 'auth' ? ['auth', '重新授权'] : state === 'offline' && entry?.c ? ['retry', '重新连接'] : null;
    const control = (event, label, dialog = true, cls = 'ra-control') => html`
      <button type="button" class=${cls} data-ov=${event} data-id=${id} aria-haspopup=${dialog ? 'dialog' : null}>${label}</button>`;
    return html`<article key=${id} class=${'ra-card ra-device-card' + (sourceCard ? ' ra-device-source' : '')}
      data-ov-node=${'ra-node:' + id} data-ra-node=${id} data-ra-connection=${availability}>
      <div class="ra-device-head"><div><strong class="ovRaw">${name}</strong>
        ${platform && html`<p class="ovRaw">${platform}</p>`}</div>
        <span class="ra-label" data-state=${state}>${tr(labels[state] || '状态待确认')}</span>
      </div>
      ${node?.kind === 'local' && deviceChips(device)}
      ${node?.workspaces?.length ? html`<details class="ra-device-workspaces">
        <summary>${tr('远端工作区')} · ${node.workspaces.length}${state === 'online' && node.kind === 'peer' ? ' · ' + ovT('跨机已连') : ''}</summary>
        <${Markup} as="div" content=${workspace}/>
      </details>` : workspace && html`<${Markup} as="div" content=${workspace}/>`}
      <div class="ra-controls">

        ${sourceCard && control('ra-phone', tr('手机控制'), true, 'ra-control ra-primary')}
        ${retry && control(retry[0], tr(retry[1]), false)}
        ${control('ra-device-detail', tr('查看详情'))}
        ${node?.workspaces?.length > 0 && control('ra-device-scope', tr('Scope / Armed'))}
        ${sourceCard && control('ra-graph', ovT('图形视图 ↗'), false, 'ra-control ra-graph-jump')}
      </div>
    </article>`;
  }

  function devices(entries) {
    const { html, Markup } = globalThis.RaBridge?.overviewViews;
    const scope = view?.id, sourceDevice = scope && deviceInfo(scope, entries);
    const ids = new Set((view?.data?.nodes || []).map(node => node.id));
    for (const entry of entries) if (!ovS.comp || entry.id === scope) ids.add(entry.id);
    if (scope) ids.add(scope);
    const otherDevices = [...ids].filter(id => id !== scope).map(id => deviceInfo(id, entries));
    const paired = otherDevices.filter(device => device.entry?.c), other = otherDevices.filter(device => !device.entry?.c);
    const status = viewStatus();
    const group = (rows, label) => rows.length > 0 && html`
      <h3 class="ra-device-group">${tr(label)}</h3>
      <div class="ra-grid ra-device-grid">${rows.map(device => deviceCard(device))}</div>`;
    return html`<section key="ra-devices" class="ra-section" data-ra-devices=${viewState()} data-ra-source=${scope || ''} aria-labelledby="ra-devices-title">
      ${heading('ra-devices-title', '发起电脑')}
      ${sourceDevice && (sourceDevice.entry || sourceDevice.node) && deviceCard(sourceDevice, true)}
      ${status && html`<${Markup} as="div" content=${status}/>`}
      ${group(paired, '已配对电脑')}${group(other, '其他电脑')}
    </section>`;
  }

  const detailButton = (action, label) => `<button type="button" class="ra-control" data-ra-device-action="${action}">${esc(tr(label))}</button>`;

  function devicePage(kind, title, back, content) {
    openSheet(kind, `<section class="ra-device-page" data-ra-device-page aria-labelledby="ra-device-page-title">
      <header class="ra-detail-head">${detailButton('back', '返回')}<h3 id="ra-device-page-title">${esc(title)}</h3></header>
      ${content}</section>`);
    const page = $('sheet').querySelector('[data-ra-device-page]');
    page.querySelector('[data-ra-device-action="back"]').onclick = back;
    return page;
  }

  function deviceDetail(id) {
    const device = deviceInfo(id);
    const { entry, node, name, platform, state, availability } = device;
    if (!entry && !node) return;
    const canManage = entry?.c && !entry.foreign;
    const canUse = canManage && availability === 'ready';
    const caps = node?.capabilities || [];
    const canOpen = key => canUse && caps.some(cap => cap.id === key && cap.availability !== 'unavailable');
    const page = devicePage('ra-device-detail', name, closeSheet, `<article class="ra-card">
      <div class="ra-device-head"><strong>${esc(tr('连接状态'))}</strong>${stateBadge(state)}</div>
      <ul class="ra-list">
        ${detailField('电脑 ID', id)}
        ${platform ? detailField('系统', platform) : ''}
      </ul>
      <div class="ra-controls">
        ${canManage ? detailButton('diagnose', '连接诊断') : ''}
        ${canManage && state === 'auth' ? detailButton('authorize', '重新授权') : ''}
        ${canManage && state === 'offline' ? detailButton('reconnect', '重新连接') : ''}
        ${canOpen('files') ? detailButton('files', '本机文件') : ''}
        ${canOpen('terminal') ? detailButton('terminal', '本机终端') : ''}
      </div>
      </article>
      ${caps.length ? `<article class="ra-card"><strong>${esc(tr('本机能力'))}</strong>
        ${capabilities(caps, availability === 'unavailable')}</article>` : ''}
      <article class="ra-card"><strong>${esc(tr('工作区与权限'))}</strong>
        ${node?.knownIncomingGrants > 0 ? message(`${tr('本机发出的授权')} · ${node.knownIncomingGrants}`) : ''}
        ${deviceWorkspaces(device)}
        <div class="ra-controls">${detailButton('scope', '查看 Scope / Armed')}</div></article>`);
    page.addEventListener('click', event => {
      switch (event.target.closest('[data-ra-device-action]')?.dataset.raDeviceAction) {
        case 'diagnose': showConnectionDetails(id); return checkComputerConnection(id);
        case 'authorize': closeSheet(); return authorizeComputer(id);
        case 'reconnect': closeSheet(); return reconnectComputer(id);
        case 'files': return openComputerFiles(id);
        case 'terminal': closeSheet(); return openComputerTerminal(id);
        case 'scope': return deviceScope(device);
      }
    });
  }

  function deviceScope(device) {
    const { id, name } = device;
    if (!device.entry && !device.node) return;
    const sourceId = view?.id;
    const isSource = sourceId === id;
    const canManage = ovList.some(entry => entry.id === sourceId && entry.c && !entry.foreign);
    const nativePhone = isSource && canManage && typeof window.AgentRemoteApp?.openPhoneControl === 'function';
    const targets = isSource
      ? (view?.data?.nodes || []).filter(node => node.workspaces?.length)
      : [];
    const workspaces = isSource ? targets.map(node => `<div class="ra-scope-workspace"><h4 class="ovRaw">${esc(nodeName(node.id))}</h4>
      ${deviceWorkspaces({ id: node.id, node })}</div>`).join('') : deviceWorkspaces(device);
    const page = devicePage('ra-device-scope', tr('Scope / Armed'), () => deviceDetail(id), `
      <article class="ra-card"><strong>${esc(tr('电脑工作区权限'))}</strong>
        <p class="ovRaw">${esc(name)}</p>
        ${viewStatus()}
        ${view?.accessOrigin ? message(`${tr('激活所属会话')} · ${ref(view.accessOrigin)}`) : ''}
        ${workspaces || (view?.data ? message(tr('暂无已登记的远端工作区。')) : '')}
        </article>
      ${isSource ? `<article class="ra-card"><strong>${esc(tr('手机限时远控（Armed）'))}</strong>
        ${message(tr('请在被控 Android 手机查看限时远控状态和到期时间。'))}
        <div class="ra-controls">
          ${canManage ? detailButton('phone', '手机控制') : ''}
          ${nativePhone ? detailButton('native-phone', '在此手机查看') : ''}
        </div>
        <p class="ra-status" data-ra-phone-status role="status"></p></article>` : ''}`);
    page.addEventListener('click', event => {
      switch (event.target.closest('[data-ra-device-action]')?.dataset.raDeviceAction) {
        case 'phone': return showPhoneControl(sourceId);
        case 'native-phone':
          try {
            openPhoneHost(pairedComputerRelay(device.entry.c));
          } catch (error) {
            page.querySelector('[data-ra-phone-status]').textContent = error.message;
          }
      }
    });
  }

  const copyButton = label => `<button type="button" class="ra-control" data-ra-copy>${esc(tr(label))}</button>`;

  function detailField(label, value, copyLabel = '') {
    return `<li><span>${esc(tr(label))}</span><span class="ra-detail-value">
      <span class="ovRaw"${copyLabel ? ' data-ra-copy-value' : ''}>${esc(value)}</span>${copyLabel ? copyButton(copyLabel) : ''}</span></li>`;
  }

  function receiptOutput(kind, title, text) {
    return typeof text === 'string' ? `<section class="ra-receipt-output">
      <div class="ra-section-head"><h4>${esc(tr(title))}</h4></div>
      <pre class="ra-output" data-ra-result="${kind}" data-ra-copy-value>${esc(text)}</pre>${copyButton('复制输出')}</section>` : '';
  }

  function receipt(row, result) {
    const resultSummary = summary(row);
    const duration = row.startedAt != null && row.finishedAt != null ? row.finishedAt - row.startedAt : -1;
    return `<div class="ra-details ra-receipt"><p>${stateBadge(labels[row.state] ? row.state : 'UNKNOWN')}</p>
      <ul class="ra-list">
        ${detailField('原会话', ref(row.origin))}
        ${row.origin.projectId ? detailField('原项目', row.origin.projectId) : ''}
        ${detailField('发起电脑', nodeName(row.origin.computerId))}
        ${detailField('目标电脑', nodeName(row.nodeId))}
        ${detailField('工作区', row.workspaceId)}
        ${detailField('操作 ID', row.id, '复制 ID')}
        ${detailField('激活 ID', row.activationId)}
        ${row.reservedAt != null ? detailField('登记时间', displayTime(row.reservedAt)) : ''}
        ${row.startedAt != null ? detailField('开始时间', displayTime(row.startedAt)) : ''}
        ${row.finishedAt != null ? detailField('结束时间', displayTime(row.finishedAt)) : ''}
        ${duration >= 0 ? detailField('执行耗时', fmtDuration(duration)) : ''}
        ${row.useNumber != null && row.useLimit != null ? detailField('授权用量', `${row.useNumber}/${row.useLimit}`) : ''}
        ${row.peerStatus != null ? detailField('目标响应', `HTTP ${row.peerStatus}`) : ''}
        ${(row.artifacts || []).map(artifact =>
          detailField(artifact.kind === 'directory' ? '目录引用' : '文件引用', artifact.id)).join('')}
      </ul>
      ${row.error ? message(errorText(row.error), true) : ''}
      ${resultSummary ? message(resultSummary) : ''}
      ${receiptOutput('text', '文件预览', result?.text)}
      ${receiptOutput('terminal', '终端输出', result?.output)}
      ${result?.entries?.length ? `<ul class="ra-list ra-file-list">${result.entries.map(row =>
        detailField(({ directory: '目录', file: '文件', symlink: '符号链接', other: '其他' })[row.type] || row.type, row.name)).join('')}</ul>` : ''}
      </div>`;
  }

  function operation(id) {
    const row = view?.operations?.find(value => value.id === id);
    if (row) openSheet('ra-core-receipt', `<h3>${esc(actionLabel(row.action))}</h3>${receipt(row)}
      ${message(tr('日志保留操作摘要和引用。完整参数与正文请在执行时查看。'))}`);
  }

  $('sheet').addEventListener('click', event => {
    const control = event.target.closest('[data-ra-copy]');
    if (control) copyText(control.parentElement.querySelector('[data-ra-copy-value]').textContent, control, false);
  });

  function readSnapshot() {
    if (!view) return null;
    const { id, level, loading, error, data, originId, operations, workLoading, workError } = view;
    return JSON.parse(JSON.stringify({ id, level, loading, error, data, originId, operations, workLoading, workError }));
  }

  return { sync, work, devices, deviceDetail, deviceScope: id => deviceScope(deviceInfo(id)), refresh, selectOrigin, operation, readSnapshot };
})();
