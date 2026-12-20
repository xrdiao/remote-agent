/* Task receipts and human decisions use the same paired command API as the desktop. */
const ovTaskPages = new Map();
const ovTaskDecisions = new Map();
// A failed task is settled and still needs attention. Keep filtering,
// badges, polling and the empty-state indicator on the same projection.
const ovTaskStates = {
  QUEUED: { label: '排队', group: 'run' },
  STARTING: { label: '正在启动…', group: 'run' },
  CREATED: { label: '待启动', group: 'run' },
  SUBMITTING: { label: '提交中', group: 'run' },
  ACKNOWLEDGED: { label: '已接收', group: 'run' },
  RUNNING: { label: '运行中', group: 'run' },
  WAITING: { label: '待处理', group: 'wait' },
  UNKNOWN: { label: '结果待确认', group: 'wait' },
  FAILED: { label: '执行失败', group: 'wait', settled: true },
  COMPLETED: { label: '已完成', settled: true },
  CANCELLED: { label: '已停止', settled: true },
};
function ovTaskState(state) {
  return Object.hasOwn(ovTaskStates, state) ? ovTaskStates[state] : { label: state || '待处理', group: 'wait' };
}
const ovTaskReasons = { gate_pending: '等待人工决策', native_permission: '等待原生审批', native_question: '等待原生回复',
  native_wait_unverified: '原生等待原因待确认', native_outcome_unconfirmed: '原生结果待确认',
  native_cancel_confirmation_pending: '等待原生确认停止', native_cancel_confirmation_timeout: '原生停止结果待确认',
  native_session_isolated: '原生会话已隔离', native_queue: '位于原生队列',
  start_required: '等待启动', automatic_dispatch_pending: '等待调度',
  dispatch_capacity_full: '等待空闲执行席位', session_busy_or_waiting: '等待会话空闲' };
let ovTaskSheet = null;

function ovTaskComputer(target) {
  return target.viaHub ? mobileHubRows.find(row => row.id === target.computer && row.hubOnline)
    : loadComputers().find(row => row.id === target.computer);
}
async function ovTaskCommand(computer, action, params) {
  const result = await requestRelayCommand(computer, action, params, { httpOnly: true });
  if (result?.error && (typeof result.error === 'object' || !result.state && !result.task_id))
    throw Error(result.error.message || result.error.code || result.error);
  if (!result) throw Error('读取结果失败');
  return result;
}
function ovTaskReason(task) {
  const reason = task.waiting_reason;
  return [...new Set([reason, task.recovery?.reason].filter(Boolean).map(value => I18N.tr(ovTaskReasons[value] || value)))]
    .join(' · ') || task.native_error || task.error || '';
}
function ovTaskLabel(task) {
  const goal = task.goal_preview || task.prompt_preview;
  return goal || [agentNames[task.app] || task.app, task.project?.split(/[\\/]/).filter(Boolean).at(-1)].filter(Boolean).join(' · ')
    || I18N.tr('任务详情');
}
function ovTaskHref(computer, target) {
  return JSON.stringify({ computer: computer.id, ...(computer.hub && { viaHub: true }), ...target });
}
function ovTaskToast(computer, target, label) {
  if (document.visibilityState !== 'visible' || document.body.classList.contains('conv') || !ovTaskComputer({ computer, ...target })) return;
  const toast = ovToast(`<button type="button" class="ra-control">${esc(I18N.tr(label))}</button>`);
  toast.querySelector('button').onclick = () => {
    toast.remove();
    openWin(JSON.stringify({ computer, ...target }));
  };
}

function ovRefreshTasks(entry, force = false, hubOnly = false) {
  const view = ovTaskSheet;
  if (force && view?.computer.id === entry.id) void ovReadTaskSheet(view);
  const hub = mobileHubRows.find(row => row.id === entry.id && row.hubOnline);
  const routes = hubOnly ? [hub] : [...new Map([entry.c, hub].filter(Boolean).map(row => [row.key, row])).values()];
  for (const computer of routes) ovRefreshTaskPage(entry, computer, force);
}
function ovRefreshTaskPage(entry, computer, force) {
  if (document.visibilityState !== 'visible') return;
  if (!computer?.relay || entry.foreign && !computer.hub || !currentComputerRoute(computer)
      || !computer.hub && !ovSt.get(entry.id)?.data?.overviewEvents && linkForComputerKey(computer.key)?.socket?.commandApi !== 1) return;
  let page = ovTaskPages.get(computer.key);
  if (!page || !sameComputerRoute(page.computer, computer)) ovTaskPages.set(computer.key, page = { computer });
  if (page.flight) { page.trailing ||= force; return; }
  if (!force && Date.now() - (page.at || 0) < 30000) return;
  const previous = JSON.stringify([page.rows, page.error]);
  page.flight = ovTaskCommand(computer, 'list_tasks', { order: 'attention', limit: 8, detail: true, include_capacity: false }).then(value => {
    if (!Array.isArray(value.tasks)) throw Error('任务列表不可用');
    page.rows = value.tasks;
    page.error = '';
  }).catch(error => { page.error = error.message; }).finally(() => {
    page.flight = null;
    page.at = Date.now();
    if (ovTaskPages.get(computer.key) !== page || !currentComputerRoute(computer)) return;
    if (previous !== JSON.stringify([page.rows, page.error])) ovDirty();
    if (page.trailing) { page.trailing = false; ovRefreshTaskPage(entry, computer, true); }
  });
}

function ovTaskEntries() {
  const entries = ovList.filter(entry => !ovS.comp || ovS.comp === entry.id);
  const found = new Set();
  return entries.flatMap(entry => {
    const pending = ovSt.get(entry.id)?.data?.pendingGates;
    const gates = (pending?.gates || []).map(gate => ({ computer: entry.c, gate, group: 'wait' }));
    const rows = [...ovTaskPages.values()].filter(page => page.computer.id === entry.id && currentComputerRoute(page.computer))
      .flatMap(page => (page.rows || []).filter(task => {
        const id = entry.id + '/' + task.task_id;
        if (found.has(id)) return false;
        found.add(id);
        return true;
      }).map(task => ({ computer: page.computer, task, group: ovTaskState(task.state).group, stale: Boolean(page.error) })));
    return [...gates, ...rows];
  }).filter(row => row.computer);
}

function ovTaskBoard(rows) {
  const { html, SectionHeading } = globalThis.RaBridge.overviewViews;
  const visible = rows.filter(({ group }) => ovS.status === 'total' || group === ovS.status);
  if (!visible.length) return [];
  visible.sort((left, right) => Number(right.group === 'wait') - Number(left.group === 'wait'));
  return [html`<${SectionHeading} key="rd-tasks" label=${I18N.tr('RD 任务')}/>`,
    ...visible.map(({ computer, gate, task, group, stale }) => {
      const target = ovTaskHref(computer, gate ? { gateId: gate.gate_id } : { taskId: task.task_id });
      const waiting = group === 'wait';
      const description = gate?.question || ovTaskLabel(task);
      const context = [computer.name, gate ? I18N.tr('等待人工决策') : ovTaskReason(task), stale && I18N.tr('状态待确认')].filter(Boolean).join(' · ');
      return html`<button key=${target} type="button" class=${'ov-tile ov-compact ' + (waiting ? 'ov-st-wait' : '')}
        data-ov="task-notice" data-t=${target}>
        <span class="ov-state"><span class="ov-badge">${I18N.tr(gate ? '待回复' : ovTaskState(task.state).label)}</span></span>
        <span class="ov-title ovRaw">${description}</span><span class="ov-context ovRaw">${context}</span></button>`;
    })];
}
function ovTaskIssues(computers) {
  const { html } = globalThis.RaBridge.overviewViews;
  return computers.flatMap(entry => {
    const pending = ovSt.get(entry.id)?.data?.pendingGates;
    const taskError = [...ovTaskPages.values()].some(page => page.computer.id === entry.id && page.error && currentComputerRoute(page.computer));
    const label = taskError ? '任务同步失败' : pending?.unavailable ? '待回复事项读取失败' : '';
    return label ? [html`<button key=${'task-error:' + entry.id} type="button" class="ov-inactive-toggle"
      data-ov="task-refresh" data-id=${entry.id}><span>${entry.name} · ${I18N.tr(label)}</span><span>${I18N.tr('刷新')}</span></button>`] : [];
  });
}

function openOverviewNotice(target) {
  const computer = ovTaskComputer(target);
  if (!computer?.relay || computer.hub && !computer.hubOnline) {
    status(I18N.tr('通知来源电脑未连接'), false);
    return false;
  }
  const decisionKey = JSON.stringify([computer.key, computer.device, target.gateId, target.taskId]);
  const view = { computer, target, decisionKey };
  clearInterval(ovTaskSheet?.timer);
  openSheet('overview-task', `<h3>${esc(I18N.tr(target.gateId ? '人工决策' : '任务详情'))}</h3>
    <p class="ra-status" data-rd-task-status role="status">${esc(I18N.tr('正在读取…'))}</p>
    <div data-rd-task-body></div><button type="button" class="ra-control" data-rd-task-refresh>${esc(I18N.tr('刷新'))}</button>`,
    { identity: target.gateId || target.taskId });
  ovTaskSheet = view;
  view.status = $('sheet').querySelector('[data-rd-task-status]');
  view.body = $('sheet').querySelector('[data-rd-task-body]');
  view.timer = setInterval(() => {
    if (!view.settled && document.visibilityState === 'visible') void ovReadTaskSheet(view);
  }, 5000);
  void ovReadTaskSheet(view);
  return true;
}

function ovTaskButton(name, label, value = '') {
  return `<button type="button" class="ra-control" data-rd-task-action="${name}" value="${esc(value)}">${esc(I18N.tr(label))}</button>`;
}
const ovTaskText = value => value ? `<p class="ovRaw">${esc(value)}</p>` : '';
function ovTaskQuestion(question, index) {
  const options = (question.options || []).map((option, i) =>
    `<label><input name="q${index}" type="${question.allowMultiple ? 'checkbox' : 'radio'}" value="${esc(option)}"> ${esc(option)}
      ${ovTaskText(question.optionDescriptions?.[i])}</label>`).join('');
  const input = question.allowCustom !== false ? `<input type="${question.isSecret ? 'password' : 'text'}" name="custom${index}"
    aria-label="${esc(I18N.tr('输入回复…'))}" maxlength="800">` : '';
  return `<fieldset><legend>${esc(question.question)}</legend>${options}${input}</fieldset>`;
}
function ovRenderTaskSheet(view, row) {
  const { target, computer, body } = view;
  if (target.gateId) {
    const options = Array.isArray(row.options) ? row.options : [];
    const answer = row.status === 'resolved' ? ovTaskText(row.answer)
      : computer.hubReadOnly ? ''
      : options.length ? options.map(value => ovTaskButton('answer', value, value)).join('')
      : `<textarea maxlength="2000" data-rd-gate-answer aria-label="${esc(I18N.tr('输入回复…'))}"></textarea>${ovTaskButton('answer', '回复')}`;
    body.innerHTML = ovTaskText(row.question) + answer;
    return;
  }
  const native = ovRecs().find(item => item.comp === computer.id && item.app === row.app
    && item.threadId === row.thread_id && (!row.window_id || item.windowId === row.window_id)
    && (!row.project || item.workspace === row.project));
  view.session = native;
  const pending = row.state === 'WAITING' && !row.archived && !computer.hubReadOnly && row.pending;
  let controls = '';
  if (pending?.kind === 'permission') controls = ovTaskText(pending.command || pending.scope || pending.permission)
    + ovTaskButton('allow', pending.grantScope === 'turn' ? '允许本轮' : '仅允许一次') + ovTaskButton('deny', '拒绝');
  if (pending?.kind === 'question' && Array.isArray(pending.questions) && pending.questions.length)
    controls = `<form data-rd-task-questions>${pending.questions.map(ovTaskQuestion).join('')}</form>${ovTaskButton('question', '回复')}`;
  body.innerHTML = ovTaskText(ovTaskLabel(row)) + ovTaskText(row.project) + ovTaskText(ovTaskReason(row)) + controls
    + (native ? ovTaskButton('session', '打开对话') : '')
    + '<div data-rd-task-output></div>';
}

function ovRenderTaskOutput(view, result) {
  const output = result?.output || result?.progress;
  view.body.querySelector('[data-rd-task-output]').innerHTML = view.files.map(file => ovTaskButton('file', file.split(/[\\/]/).at(-1), file)).join('')
    + (output ? `<pre class="ra-output ovRaw">${esc(output)}</pre>` : '');
}

async function ovReadTaskSheet(view) {
  if (ovTaskSheet !== view || view.reading || view.writing) return;
  const { target } = view, live = ovTaskComputer(target);
  if (sameComputerOwner(live, view.computer)) view.computer = live;
  const { computer } = view;
  const read = view.reading = {};
  const current = () => ovTaskSheet === view && view.reading === read;
  try {
    const args = target.gateId ? { gate_id: target.gateId } : { task_id: target.taskId, detail: true };
    const cached = view.output;
    const [row, output] = await Promise.all([
      ovTaskCommand(computer, target.gateId ? 'gate_status' : 'get_task', args),
      target.taskId && !target.gateId ? ovTaskCommand(computer, 'read_task_output', cached?.version ? { ...args, if_version:cached.version } : args).catch(() => null) : null,
    ]);
    if (!current()) return;
    if (target.gateId ? row.gate_id !== target.gateId : row.task_id !== target.taskId) throw Error('读取的任务与通知不匹配');
    const received = output?.unchanged && cached?.version === output.version ? cached : output;
    const result = received?.task_id === row.task_id && received?.state === row.state ? received : null;
    view.settled = target.gateId ? row.status === 'resolved'
      : !!result && !!ovTaskState(row.state).settled;
    view.output = result;
    view.files = Array.isArray(result?.result_files) ? result.result_files.filter(file => typeof file === 'string') : [];
    const key = JSON.stringify([computer.hubReadOnly, row.state, row.status, row.question, row.options, row.answer, row.pending, row.archived, ovTaskReason(row), ovTaskLabel(row), row.project]);
    const pending = target.gateId ? row.status === 'pending' && target.gateId : row.state === 'WAITING' && row.pending?.id;
    let decision = ovTaskDecisions.get(view.decisionKey);
    if (!pending) view.feedback = '';
    if (decision && decision.occurrence !== pending) {
      ovTaskDecisions.delete(view.decisionKey);
      decision = null;
      view.feedback = '';
    }
    view.status.textContent = view.feedback || I18N.tr(target.gateId ? row.status === 'resolved' ? '已回复' : '待回复' : ovTaskState(row.state).label);
    view.row = row;
    // Progress updates must not replace a partially answered form.
    const changed = key !== view.signature;
    if (changed) { ovRenderTaskSheet(view, row); view.signature = key; }
    if (!target.gateId && (changed || result !== cached)) ovRenderTaskOutput(view, result);
    if (decision) {
      const { action, client_request_id } = decision;
      const receipt = await ovTaskCommand(computer, 'operation_status', { action, client_request_id }).catch(() => null);
      if (!current()) return;
      if (receipt?.state === 'FAILED') {
        if (ovTaskDecisions.get(view.decisionKey) === decision) ovTaskDecisions.delete(view.decisionKey);
        decision = null;
        view.status.textContent = I18N.tr(receipt.error || '操作失败');
      } else view.status.textContent = I18N.tr('处理结果待确认');
    }
    for (const button of view.body.querySelectorAll('[data-rd-task-action]:not([data-rd-task-action="file"]):not([data-rd-task-action="session"])'))
      button.disabled = !!decision;
    if (target.resultPath && !view.fileOpened && view.files.includes(target.resultPath)) {
      view.fileOpened = true;
      return ovOpenTaskFile(view, target.resultPath);
    }
  } catch (error) {
    if (current()) { view.settled = false; view.status.textContent = I18N.tr(error.message); }
  } finally { if (current()) view.reading = null; }
}

function ovOpenTaskFile(view, file) {
  if (!currentComputerRoute(view.computer) || !view.files.includes(file)) return;
  const computer = loadComputers().find(row => row.id === view.computer.id);
  if (!computer?.relay) return;
  closeSheet();
  return openFile(file, '', false, computer);
}

async function ovWriteTaskSheet(view, action, params) {
  if (view.writing || ovTaskDecisions.has(view.decisionKey)) return;
  // A pending refresh must neither swallow a tap nor overwrite the write receipt.
  view.reading = null;
  const { computer, target } = view;
  if (!currentComputerRoute(computer) || computer.hubReadOnly) {
    view.status.textContent = I18N.tr(computer.hubReadOnly ? '该 Hub 节点仅允许查看' : '电脑授权或连接已变化');
    return;
  }
  const client_request_id = 'pwa:' + crypto.randomUUID();
  const decision = { action, client_request_id, occurrence: params.gate_id || params.request_id };
  ovTaskDecisions.set(view.decisionKey, decision);
  const clear = () => { if (ovTaskDecisions.get(view.decisionKey) === decision) ovTaskDecisions.delete(view.decisionKey); };
  view.writing = true;
  view.feedback = '';
  view.status.textContent = I18N.tr('处理中…');
  try {
    const result = await ovTaskCommand(computer, action, { ...params, client_request_id });
    if (result.state === 'FAILED') {
      clear();
      view.feedback = I18N.tr(result.error || '操作失败');
    }
  } catch (error) {
    try {
      const receipt = await ovTaskCommand(computer, 'operation_status', { action, client_request_id });
      if (!['COMPLETED', 'SUCCEEDED'].includes(receipt.state)) {
        if (receipt.state === 'FAILED') clear();
        view.feedback = I18N.tr(error.message);
      }
    } catch {
      view.feedback = I18N.tr('处理结果待确认');
    }
  } finally {
    const entry = ovList.find(row => row.id === target.computer);
    if (entry) { ovFetch(entry, true); ovRefreshTasks(entry, true); }
    view.writing = false;
    if (ovTaskSheet === view) await ovReadTaskSheet(view);
  }
}

registerSheetLifecycle('overview-task', { leave() { clearInterval(ovTaskSheet?.timer); ovTaskSheet = null; } });
$('sheet').addEventListener('click', event => {
  const view = ovTaskSheet, button = event.target.closest('[data-rd-task-action], [data-rd-task-refresh]');
  if (!view || !button) return;
  const action = button.dataset.rdTaskAction;
  if (!action) return ovReadTaskSheet(view);
  if (action === 'file') return ovOpenTaskFile(view, button.value);
  if (action === 'session' && view.session) {
    closeSheet();
    return ovOpenSession(view.session.key, ovTarget(view.session));
  }
  if (action === 'answer' && view.row?.status === 'pending') {
    const answer = button.value || view.body.querySelector('[data-rd-gate-answer]')?.value.trim();
    if (answer) return ovWriteTaskSheet(view, 'gate_resolve', { gate_id: view.target.gateId, answer });
  }
  const pending = view.row?.pending;
  if (view.row?.state !== 'WAITING' || !pending?.id) return;
  const params = { task_id: view.target.taskId, request_id: pending.id, kind: pending.kind };
  if (pending.kind === 'permission' && ['allow', 'deny'].includes(action))
    return ovWriteTaskSheet(view, 'approve_task', { ...params, decision: action === 'allow' ? 'once' : 'reject' });
  if (action === 'question' && pending.kind === 'question') {
    const form = new FormData(view.body.querySelector('form'));
    const answers = pending.questions.map((question, index) => {
      const selected = form.getAll('q' + index), custom = form.get('custom' + index)?.trim();
      return custom ? question.allowMultiple ? [...selected, custom] : [custom] : selected;
    });
    if (answers.every(answer => answer.length)) return ovWriteTaskSheet(view, 'approve_task', { ...params, answers_json: JSON.stringify(answers) });
    view.status.textContent = I18N.tr('请回答所有问题');
  }
});
