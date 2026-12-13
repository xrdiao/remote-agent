const fusionWorkspaces = new Map();
let fusionObservation = null;
const fusionStatus = value => I18N.tr(({
  ready: '等待目标', planning: '主控拆分', executing: 'Worker 执行', verifying: '主控核对', delivered: '已交付',
  running: '运行中', waiting: '等待结果', awaiting_input: '需要输入', awaiting_user: '需要输入',
  queued: '排队中', preparing: '准备中', submitting: '提交中', unknown: '结果待核对',
  awaiting_review: '已回报', accepted: '已验收', needs_work: '待补做', blocked: '执行阻塞',
  failed: '执行失败', stopping: '正在停止', stopped: '已停止', cancelled: '已取消',
  recovering: '核对执行', completed: '已完成',
})[value] || value || '');

function sendFusionRead(computer, message) {
  const entry = ovList.find(value => value.id === computer);
  if (entry?.c?.hubReadOnly) return false;
  const link = entry?.c && linkForComputerKey(entry.c.key);
  if (!link?.authed || link.socket.readyState !== 1) return false;
  link.send({ ...message, computer });
  return true;
}
function refreshFusionWorkspace() {
  for (const entry of ovList) {
    if (ovS.comp && entry.id !== ovS.comp) continue;
    const current = fusionWorkspaces.get(entry.id);
    if (!current || current.error || current.partial) sendFusionRead(entry.id, { t: 'fusionWorkspace', requestId: crypto.randomUUID() });
  }
}
// The HTTP overview carries only recent summaries. An authenticated workspace
// snapshot replaces it (including an explicitly empty result) until reconnect.
function fusionRunsFor(entry) {
  const workspace = fusionWorkspaces.get(entry.id);
  if (workspace && !workspace.error && !entry.c?.hubReadOnly) return workspace.runs;
  return (ovSt.get(entry.id)?.data?.fusion || []).filter(run => !run.removedAt).map(run => {
    if (run.overview?.state) return run;
    const state = ['awaiting_user', 'awaiting_input'].includes(run.status) ? 'wait'
      : ['blocked', 'failed', 'stopped'].includes(run.status) ? 'err'
      : run.works?.total && run.works.done === run.works.total ? 'done'
      : run.tasks?.running || ['running', 'recovering', 'stopping'].includes(run.status) ? 'run' : 'idle';
    return { ...run, overview: { state } };
  });
}
function fusionAttentionCount() {
  return ovList.filter(entry => !ovS.comp || entry.id === ovS.comp).reduce((total, entry) =>
    total + fusionRunsFor(entry).filter(run => run.overview.state === 'wait').length, 0);
}
function fusionWorkbenchTarget(entry, run) {
  return run.main?.target || { computer: entry.id, win: 'fusion', windowId: 'fusion', threadId: run.id };
}
function fusionWorkbenchTile(entry, run) {
  const { html, Markup } = globalThis.RaBridge.overviewViews;
  const offline = ovComputerStatus(entry) !== 'online';
  const disabled = offline || !!entry.c?.hubReadOnly;
  const state = run.overview.state;
  const label = offline ? I18N.tr('未连接') : state === 'done' ? fusionStatus('delivered') : fusionStatus(run.status);
  const target = fusionWorkbenchTarget(entry, run);
  const progress = run.tasks?.total ? run.tasks : run.works;
  const context = [entry.name, run.project?.name, OV_AGENT[run.main?.app]].filter(Boolean).join(' · ');
  return html`<article key=${run.id} class="fusion-workbench-item">
    <button type="button" class=${'ov-tile ov-session ov-compact fusion-workbench ov-st-' + state}
      style=${'--p:' + (progress?.total ? progress.done / progress.total * 100 : 0) + '%'}
      data-ov="open" data-t=${JSON.stringify(target)} disabled=${disabled}>
      <span class="ov-card-surface" aria-hidden="true"></span>
      <${Markup} class="ov-logo" content=${ovAg('fusion')}/>
      <span class="ov-state"><span class="ov-badge">${label}</span></span>
      <span class="ov-title ovRaw">${run.title}</span>
      <span class="ov-context ovRaw" title=${context}>${context}</span>
      ${run.overview.current && html`<span class="fusion-workbench-current ovRaw">${run.overview.current.text}</span>`}
      <span class="ov-foot">${ovSeg(run.overview.counts || {})}<span class="ov-num">${progress?.done || 0}<small>/${progress?.total || 0}</small></span></span>
    </button>
    <button type="button" class="fusion-workbench-details" data-fusion-observe=${run.id}
      data-computer=${entry.id} aria-haspopup="dialog" disabled=${disabled}>${I18N.tr('任务与进度')} ›</button>
  </article>`;
}
function fusionBoard() {
  const { html } = globalThis.RaBridge.overviewViews;
  const computers = ovList.filter(entry => !ovS.comp || entry.id === ovS.comp);
  return html`<section key="fusion-board" class="fusion-board ra-section">
    <div class="ra-section-head"><h2>${I18N.tr('自主编排')}</h2></div>
    ${computers.map(entry => {
      const workspace = fusionWorkspaces.get(entry.id), runs = fusionRunsFor(entry);
      const group = 'fusion:' + entry.id;
      const open = (ovComputerStatus(entry) === 'online') !== ovExpanded.has(group);
      return html`<section key=${entry.id} class="ov-computer">
        <div class="ov-computer-row"><button type="button" class="ov-computer-toggle" data-ov="group" data-id=${group} aria-expanded=${open}>
          <span class="lbl"><strong class="ovRaw">${entry.name}</strong><small>${runs.length} ${I18N.tr('个工作台')}</small></span>
        </button></div>
        ${open && html`<div class="ov-board fusion-grid">${runs.length ? runs.map(run => fusionWorkbenchTile(entry, run))
          : html`<p class="hint">${I18N.tr(workspace?.error || (workspace || entry.c?.hubReadOnly ? '暂无工作台' : '正在读取工作台…'))}</p>`}</div>`}
      </section>`;
    })}
    ${!computers.length && html`<p class="hint">${I18N.tr('还没有配对的电脑')}</p>`}
  </section>`;
}
function fusionObservationHtml(run) {
  const workflow = run.workflow;
  const tasks = workflow.tasks.reduce((byWork, task) => {
    if (!byWork.has(task.work_id)) byWork.set(task.work_id, []);
    byWork.get(task.work_id).push(task);
    return byWork;
  }, new Map());
  const collaboration = mode => I18N.tr(({ live: '运行中协作', next_turn_inbox: '续接收件箱' })[mode] || '');
  const nativeAgents = workflow.native_agents || [];
  const nativeMode = workflow.native_collaboration?.mode;
  const title = (name, level = 4) => `<h${level}>${I18N.tr(name)}</h${level}>`;
  return `<div class="fusion-observer-view"><h3>${esc(run.title)}</h3>
    <p class="hint ovRaw">${esc(run.project.root)} · ${I18N.tr('主 Agent')} ${esc(OV_AGENT[run.main.app] || run.main.app)}
      ${nativeMode ? ` · ${I18N.tr('原生协作')} ${esc(nativeMode)}` : ''}</p>
    ${run.blockedReason ? `<p class="hint ovRaw">${esc(run.blockedReason)}</p>` : ''}
    ${workflow.works.map(work => `<section class="fusion-observer-work" data-fusion-work="${esc(work.id)}">
      <div class="fusion-observer-heading"><h4>${esc(work.title)}</h4><span class="tag">${esc(fusionStatus(work.phase))}</span></div>
      ${work.goal && work.goal !== work.title ? `<p>${esc(work.goal)}</p>` : ''}
      ${(tasks.get(work.id) || []).map(task => `<div class="fusion-observer-task">
        <div><strong>${esc(task.goal)}</strong><small>${esc([I18N.tr('Worker'), OV_AGENT[task.app] || task.app, collaboration(task.worker_collaboration), fusionStatus(task.status)].filter(Boolean).join(' · '))}</small></div>
        ${task.error ? `<p>${esc(task.error)}</p>` : task.result ? `<p>${esc(task.result)}${task.result_truncated ? '…' : ''}</p>` : ''}
      </div>`).join('')}
      ${nativeAgents.filter(group => group.work_ids.includes(work.id)).map(group => `
        <div class="fusion-observer-task"><div><strong>${I18N.tr('原生子 Agent')}</strong>
          <small>${esc(OV_AGENT[group.app] || group.app)}</small></div>
          ${group.status === 'unknown' ? `<p>${esc(fusionStatus('unknown'))}</p>` : group.agents.map(agent =>
            `<p><code>${esc(agent.path || agent.agent_type || agent.thread_id || agent.task_id)}</code> · ${esc(fusionStatus(agent.status))}</p>`).join('')}
        </div>`).join('')}
      ${(workflow.messages || []).filter(message => message.workId === work.id).map(message => {
        const actor = id => id === 'main' ? I18N.tr('主 Agent')
          : (tasks.get(work.id) || []).find(task => task.worker_id === id)?.goal || id;
        return `<div class="fusion-observer-task"><div><strong>${esc(actor(message.from))} → ${esc(actor(message.to))}</strong>
          <small>${I18N.tr(message.state === 'received' ? '已接收' : '待接收')}</small></div>
          ${message.text ? `<p>${esc(message.text)}</p>` : ''}
          ${(message.references || []).map(ref => `<p><code>${esc(ref)}</code></p>`).join('')}</div>`;
      }).join('')}
      ${work.delivery ? `<div class="fusion-observer-delivery">${title(work.phase === 'delivered' ? '交付' : '上次交付', 5)}<p>${esc(work.delivery.summary)}</p></div>` : ''}
    </section>`).join('') || `<p class="hint">${I18N.tr('等待 Agent 提交目标')}</p>`}
    ${workflow.attention.length ? `<section>${title('等待处理')}${workflow.attention.map(row =>
      `<p class="hint">${esc(row.text || I18N.tr(row.kind === 'native' ? '原生交互待处理' : '需要输入'))}</p>`).join('')}</section>` : ''}
  </div>`;
}
function releaseFusionView() {
  if (!fusionObservation) return;
  const { computer, runId } = fusionObservation;
  fusionObservation = null;
  sendFusionRead(computer, { t: 'fusionRead', runId, view: 'close' });
}
function showFusionObservation(computer, runId) {
  releaseFusionView();
  openSheet('fusion-observer', `<h3>Fusion</h3><p role="status" class="hint">${I18N.tr('正在读取工作台…')}</p>`);
  const requestId = crypto.randomUUID();
  fusionObservation = { computer, runId, requestId };
  if (!sendFusionRead(computer, { t: 'fusionRead', runId, requestId }))
    $('sheet').querySelector('[role=status]').textContent = I18N.tr('电脑尚未连接');
}
function paintFusionObservation(run) {
  const node = $('fusionWelcome');
  node.hidden = currentApp !== 'fusion';
  if (!node.hidden) node.innerHTML = run?.workflow ? fusionObservationHtml(run)
    : `<h3>Fusion</h3><p class="hint">${I18N.tr('暂无工作台')}</p>`;
}
function receiveFusion(message, link) {
  const computer = link.computer.id;
  const selected = sheetKind === 'fusion-observer' && fusionObservation?.computer === computer ? fusionObservation : null;
  if (message.t === 'auth') {
    if (link.authed) fusionWorkspaces.delete(computer);
    if (link.authed && !link.computer.hubReadOnly)
      sendFusionRead(computer, { t: 'fusionWorkspace', requestId: crypto.randomUUID() });
    if (link.authed && selected) sendFusionRead(computer, {
      t: 'fusionRead', runId: selected.runId, requestId: selected.requestId,
    });
    return false;
  }
  if (!['fusionWorkspace', 'fusionUpdate', 'fusionState', 'fusionError'].includes(message.t)) return false;
  if (!link.authed || link.computer.hubReadOnly || message.computer !== computer) return true;
  if (message.t === 'fusionWorkspace') fusionWorkspaces.set(computer, { runs: message.runs || [] });
  if (message.t === 'fusionUpdate') {
    const run = message.run, entry = ovList.find(row => row.id === computer);
    if (!entry || !run) return true;
    const snapshot = fusionWorkspaces.get(computer);
    const workspace = snapshot && !snapshot.error ? snapshot : { runs: fusionRunsFor(entry), partial: true };
    fusionWorkspaces.set(computer, workspace);
    workspace.runs = [...(run.removedAt ? [] : [run]), ...workspace.runs.filter(row => row.id !== run.id)]
      .sort((a, b) => b.updated - a.updated);
    if (run.removedAt && selected?.runId === run.id) closeSheet();
  }
  if (message.t === 'fusionError' && !message.runId) fusionWorkspaces.set(computer, { runs: [], error: message.message });
  if (selected && message.runId === selected.runId && (!message.requestId || message.requestId === selected.requestId)) {
    if (message.t === 'fusionState' && message.run?.workflow)
      openSheet('fusion-observer', fusionObservationHtml(message.run));
    if (message.t === 'fusionError')
      openSheet('fusion-observer', `<h3>Fusion</h3><p role="status" class="hint">${esc(message.message)}</p>`);
  }
  updateFusionSession(message);
  if (['fusionWorkspace', 'fusionUpdate', 'fusionError'].includes(message.t)) document.dispatchEvent(new Event('ra-ui:fusion'));
  return true;
}
document.addEventListener('click', event => {
  const button = event.target.closest('[data-fusion-observe]');
  if (button && !button.disabled) showFusionObservation(button.dataset.computer, button.dataset.fusionObserve);
});

document.addEventListener('DOMContentLoaded', () => registerSheetLifecycle('fusion-observer', { leave: releaseFusionView }));
