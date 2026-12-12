const fusionSession = { run: null, role: '', tab: '', requested: '', discovery: new Set(), tools: new Set(), chats: new Map() };
const fusionMessageKinds = { info: '信息', help: '求助', proposal: '提议' };
const fusionActionNames = { dispatch: '派发', continue_task: '续接', communicate: '通信', deliver: '交付' };
const fusionWakeSections = {
  '协作消息（info / help / proposal）': 'messages', '任务结果': 'results', '其他事件': 'events', '可交付工作项': 'delivery', '当前工作项与任务': 'works',
};
const fusionSessionDoc = window.markdownit({ html: false, breaks: true });
fusionSessionDoc.disable('image');

function fusionJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}
function fusionInjected(text) {
  if (typeof text !== 'string') return null;
  const newline = text.indexOf('\n');
  const heading = newline < 0 ? text : text.slice(0, newline);
  if (heading.startsWith('Fusion teammate messages.')) {
    const rows = fusionJson(text.slice(newline + 1));
    return { type: 'messages', rows: Array.isArray(rows) ? rows.filter(row => row?.from && row?.to && typeof row.text === 'string') : [] };
  }
  if (heading === '本次新事件') {
    const data = {};
    const lines = text.split('\n');
    for (let i = 1; i < lines.length; i++) {
      const key = fusionWakeSections[lines[i]];
      if (!Object.hasOwn(fusionWakeSections, lines[i])) continue;
      const rows = fusionJson(lines[++i]);
      if (Array.isArray(rows)) data[key] = rows.filter(row => row && (key === 'delivery' ? typeof row === 'string' : typeof row === 'object'));
    }
    return { type: 'wake', data };
  }
  if (/^(你是 Fusion Worker[。.]|同一任务续接[，。.,]|同一原生会话中的新任务[。.])/.test(heading)) {
    const data = text.split('\n').filter(line => line.startsWith('{')).map(fusionJson).find(row => row?.taskId && row?.attemptId);
    return { type: 'task', heading, data };
  }
  if (heading === '用户目标与授权资源') {
    const data = fusionJson(text.slice(newline + 1));
    if (data?.workId && data.requestId && typeof data.goal === 'string') return { type: 'goal', data };
  }
  return null;
}
function fusionSessionClock(at) {
  if (!Number.isFinite(at)) return '';
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}
const fusionBrief = (value, length = 44) => {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > length ? text.slice(0, length - 1) + '…' : text;
};
const fusionRunning = status => ['running', 'queued', 'preparing', 'submitting', 'stopping'].includes(status);
const fusionNeutralStatus = status => ['awaiting_review', 'accepted', 'reported'].includes(status) ? '已回报' : fusionStatus(status);
const fusionRoleLink = (id, label, css = '') => '<button type="button" class="' + css + '" data-fs-role="' + esc(id) + '">' + esc(label) + '</button>';
const fusionRaw = raw => '<details class="fs-raw"><summary aria-label="查看原文" title="查看原文">&lt;/&gt;</summary><div><button type="button" data-fs-copy>复制原文</button><pre>' + esc(raw) + '</pre></div></details>';

function fusionTaskLabel(task) {
  if (!task) return '';
  for (const value of [task.shortId, task.slug, task.task_id, task.id, task.goal]) {
    if (typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,30}$/i.test(value)) return value;
  }
  return task.id ? String(task.id).slice(0, 8) : '';
}
function fusionPlainText(markdown) {
  const node = document.createElement('template');
  node.innerHTML = fusionSessionDoc.render(String(markdown || ''));
  return [...node.content.childNodes].map(child => child.textContent).join(' ').replace(/[*`]/g, '');
}
function fusionReferenceFile(ref) {
  const source = typeof ref === 'string' ? ref : ref?.path || ref?.file;
  if (typeof source !== 'string' || /^(?:message|attempt|work|event):/i.test(source)) return '';
  const file = source.trim().replace(/[:#]L?\d+(?:-L?\d+)?$/, '').split(/[\\/]/).at(-1);
  return file && /^[^<>:*?"|\s]+\.[\w-]{1,16}$/u.test(file) ? file : '';
}
function fusionCardHead(label, route, at, hasRaw) {
  return '<div class="fs-card-head' + (hasRaw ? ' fs-card-has-raw' : '') + '"><span class="fs-badge">' + label
    + '</span><div class="fs-route">' + route + '</div><time>' + esc(fusionSessionClock(at)) + '</time></div>';
}
function fusionSessionMessage(row, roles, raw = JSON.stringify(row, null, 2)) {
  const kind = Object.hasOwn(fusionMessageKinds, row.kind) ? row.kind : 'info';
  const author = roles.get(row.from);
  const authoredTask = author?.tasks.find(task => row.taskId && task.id === row.taskId || row.attemptId && task.attempt_id === row.attemptId);
  const sender = row.from === 'main' ? '主控' : fusionTaskLabel(authoredTask || { goal: row.taskGoal }) || author?.label || '子 Agent';
  const recipient = roles.get(row.to)?.label || (row.to === 'main' ? '主控' : '子 Agent');
  const route = (author ? fusionRoleLink(row.from, sender) : esc(sender)) + ' → ' + esc(recipient);
  const files = [...new Set((Array.isArray(row.references) ? row.references : []).map(fusionReferenceFile).filter(Boolean))];
  return '<article class="fs-card fs-message fs-' + kind + '">'
    + fusionCardHead(fusionMessageKinds[kind], route, row.at, true)
    + '<div class="fs-md">' + fusionSessionDoc.render(row.text || '') + '</div>'
    + '<button type="button" class="fs-more" aria-expanded="false" data-fs-more hidden>展开全文</button>'
    + (files.length ? '<div class="fs-refs">' + files.map(file => '<code>' + esc(file) + '</code>').join('') + '</div>' : '')
    + fusionRaw(raw) + '</article>';
}
function fusionSessionWorkerCard(data, raw = '', label = '子 Agent 任务') {
  const access = ({ read: '只读', write: '读写' })[data?.access];
  const meta = [access, Array.isArray(data?.teammates) ? data.teammates.length + ' 位队友' : ''].filter(Boolean);
  return '<article class="fs-task"><div class="fs-task-head"><strong>' + esc(label) + '</strong>' + (raw ? fusionRaw(raw) : '') + '</div>'
    + (data?.goal ? '<div class="fs-md">' + fusionSessionDoc.render(data.goal) + '</div>' : '')
    + (meta.length ? '<div class="fs-refs">' + meta.map(item => '<span>' + esc(item) + '</span>').join('') + '</div>' : '')
    + '</article>';
}
function fusionWakeCard(data, roles, raw) {
  const messages = data.messages || [], results = data.results || [], events = data.events || [];
  const tasks = (data.works || []).flatMap(work => Array.isArray(work.tasks) ? work.tasks.filter(Boolean) : []);
  const counts = Object.entries(fusionMessageKinds).flatMap(([kind, label]) => {
    const n = messages.filter(row => (row.kind || 'info') === kind).length;
    return n ? [n + ' 条' + label] : [];
  });
  if (results.length) counts.push(results.length + ' 项回报');
  if (events.length) counts.push(events.length + ' 项事件');
  if (data.delivery?.length) counts.push(data.delivery.length + ' 项可交付');
  const active = tasks.filter(task => fusionRunning(task.status)).length;
  const detail = results.map(row => '<p>' + esc(row.goal || row.taskGoal || '任务回报') + ' · ' + esc(fusionNeutralStatus(row.outcome || row.status)) + '</p>').join('')
    + events.map(row => '<p>' + esc(fusionBrief(row.text || row.type || row.kind || '协作事件', 120)) + '</p>').join('')
    + (data.delivery?.length ? '<p>' + data.delivery.length + ' 项可交付</p>' : '')
    + tasks.map(task => '<p>' + esc(fusionBrief(task.goal)) + ' · ' + esc(fusionNeutralStatus(task.status)) + '</p>').join('');
  return '<details class="fs-wake"><summary>⚡ 唤醒主控'
    + esc(counts.length ? ' · ' + counts.join('、') : '') + esc(active ? ' · ' + active + ' 个子 Agent 运行中' : '')
    + '</summary><div class="fs-wake-body">' + messages.map(row => fusionSessionMessage(row, roles)).join('') + detail + fusionRaw(raw) + '</div></details>';
}
function fusionNativeAction(item) {
  if (item.k !== 'tool' || !(item.tool === 'ra_fusion' || item.t === 'ra-fusion · ra_fusion')) return null;
  const args = item.arguments && typeof item.arguments === 'object' ? item.arguments : fusionJson(item.arguments || item.cmd);
  const result = fusionJson(item.output);
  const data = result?.structuredContent || result?.content?.find?.(row => row.type === 'text' && fusionJson(row.text));
  const payload = data?.text ? fusionJson(data.text) : data || result;
  const action = args?.action || payload?.action || (
    payload?.batchId && Array.isArray(payload.tasks) ? 'dispatch'
      : payload?.assignmentId && payload.taskId && payload.attemptId ? 'continue_task'
      : Array.isArray(payload?.inbox) && payload.work?.id ? 'communicate'
      : payload?.status === 'completed' && Array.isArray(payload.accepted) ? 'deliver' : ''
  );
  if (!Object.hasOwn(fusionActionNames, action)) return null;
  const rows = payload?.tasks || args?.tasks;
  const tasks = Array.isArray(rows) ? rows.filter(Boolean).map((row, i) => ({ ...args?.tasks?.[i], ...row }))
    : action === 'continue_task' ? [{ ...args, ...payload }] : [];
  return { action, tasks, at: item.sentAt || item.at || item.order, messageId: payload?.message?.id,
    text: args?.summary, workId: payload?.workId || args?.workId, raw: item.output || JSON.stringify(args, null, 2) };
}
function fusionActionCard(entry, roles) {
  const delivery = entry.action === 'deliver';
  const label = (delivery ? '✓ ' : '↗ ') + fusionActionNames[entry.action];
  const goals = [];
  const targets = (entry.tasks || []).map(task => {
    const owner = roles.get(task.workerId || task.worker_id) || [...roles.values()].find(row =>
      row.tasks.some(known => known.id === (task.taskId || task.id) || task.goal && known.goal === task.goal));
    const known = owner?.tasks.find(row => row.id === (task.taskId || task.id));
    const goal = task.goal || known?.goal;
    const name = fusionTaskLabel(known || { id: task.taskId || task.id, goal }) || owner?.label || '';
    if (goal && goal !== name) goals.push(goal);
    const app = task.app || task.execution?.app || known?.app;
    const title = name + (name && app ? '（' + (OV_AGENT[app] || app) + '）' : '');
    return title && (owner ? fusionRoleLink(owner.id, title) : esc(title));
  }).filter(Boolean);
  const route = targets.length ? '→ ' + targets.join('、') : esc(entry.title || (delivery ? '工作项' : '主控'));
  const content = entry.text || goals.join('\n\n');
  return '<article class="fs-card fs-action ' + (delivery ? 'fs-delivery' : 'fs-dispatch') + '">'
    + fusionCardHead(label, route, entry.at, Boolean(entry.raw))
    + (content ? '<div class="fs-md">' + fusionSessionDoc.render(content) + '</div>' : '')
    + (entry.raw ? fusionRaw(entry.raw) : '') + '</article>';
}
function fusionSessionItem(item, variant) {
  const roles = fusionSession.roles;
  if (!roles) return null;
  if (variant?.type === 'action') return fusionActionCard(variant, roles);
  const parsed = variant;
  if (!parsed) return null;
  if (parsed.type === 'messages' && parsed.rows.length) return parsed.rows.map(row => fusionSessionMessage(row, roles, item.t)).join('');
  if (parsed.type === 'wake' && Object.keys(parsed.data).length) return fusionWakeCard(parsed.data, roles, item.t);
  if (parsed.type === 'task' && parsed.data) {
    const name = parsed.heading.startsWith('同一任务') ? '续接任务' : parsed.heading.startsWith('同一原生') ? '新任务' : '子 Agent 任务';
    const known = fusionSession.taskInputs?.get(parsed.data.taskId);
    const inbox = Array.isArray(parsed.data.inbox) ? parsed.data.inbox.filter(row => row?.from && row?.to && typeof row.text === 'string') : [];
    return fusionSessionWorkerCard({ ...known, ...parsed.data }, item.t, name)
      + inbox.map(row => fusionSessionMessage(row, roles)).join('');
  }
  if (parsed.type === 'goal') return null;
  return '<div class="fs-fallback"><span>Fusion 系统消息</span>' + fusionRaw(item.t) + '<pre>' + esc(item.t) + '</pre></div>';
}
function fusionRoleData(run, supplemental = []) {
  const roles = new Map([['main', { id: 'main', label: '主控', tasks: [], state: run.overview?.state || 'idle' }]]);
  const tasks = new Map((run.workflow?.tasks || []).map(task => [task.id, task]));
  for (const task of supplemental) if (!tasks.has(task.id)) tasks.set(task.id, task);
  const attention = run.workflow?.attention || [], messages = run.workflow?.messages || [];
  for (const task of tasks.values()) {
    const id = task.worker_id || task.id;
    const role = roles.get(id) || { id, tasks: [] };
    role.tasks.push(task);
    const label = fusionTaskLabel(task);
    if (!role.label || label && label !== String(task.id).slice(0, 8)) role.label = label || '子 Agent';
    roles.set(id, role);
  }
  for (const role of roles.values()) {
    const tasks = role.tasks;
    const task = tasks.at(-1);
    role.messages = messages.filter(row => row.from === role.id || row.to === role.id);
    const pendingHelp = role.messages.some(row => row.kind === 'help' && row.state === 'queued' && (role.id === 'main' ? row.to === 'main' : row.from === role.id));
    const needsAction = attention.find(row => role.id === 'main' ? !row.taskId : tasks.some(task => task.id === row.taskId));
    if (task) role.state = needsAction || pendingHelp ? 'wait' : ['failed', 'unknown', 'blocked', 'stopped', 'cancelled'].includes(task.status) ? 'err'
      : fusionRunning(task.status) ? 'run' : 'idle';
    else if (needsAction || pendingHelp) role.state = 'wait';
    const lastMessage = role.messages.filter(row => row.from === role.id).at(-1);
    role.progress = fusionBrief(fusionPlainText(needsAction?.text || task?.error || task?.result || lastMessage?.text || (role.id === 'main' ? run.overview?.current?.text : '')), 180);
    role.status = role.state === 'wait' ? (needsAction ? '等待确认' : pendingHelp ? '求助待接收' : '等待输入')
      : task ? fusionNeutralStatus(task.status) : ({ run: '运行中', err: '异常', done: '已完成', idle: '空闲' })[role.state] || '空闲';
    const duration = task?.duration_ms;
    role.duration = Number.isFinite(duration) ? Math.round(duration / 1000) + ' 秒' : '';
  }
  return roles;
}

function fusionShellRun(chat) {
  if (!chat?.thread) return null;
  const computer = currentComputer()?.id;
  if (!computer) return null;
  if (chat.fusionRun?.workflow) return { run: chat.fusionRun, role: '' };
  const workspace = fusionWorkspaces.get(computer);
  const previous = fusionSession.run;
  const runs = workspace?.runs || [];
  const main = runs.find(run => run.main?.target?.threadId === chat.thread && run.main.target.win === currentApp);
  if (main) return { run: main, role: 'main' };
  const items = chat.items || [];
  const marker = items.find(item => item.k === 'human' && /^(用户目标与授权资源\n|本次新事件\n|你是 Fusion Worker[。.]|同一任务续接[，。.,]|同一原生会话中的新任务[。.])/.test(item.t || ''));
  if (!marker) return null;
  const data = fusionInjected(marker.t)?.data;
  for (const detail of fusionSession.chats.values()) {
    if (detail.computer !== computer) continue;
    const task = detail.workflow?.tasks.find(task => task.id === data?.taskId && (!data.self?.workerId || task.worker_id === data.self.workerId));
    if (task && task.app === currentApp) return { run: detail, role: task.worker_id || task.id };
  }
  if (previous?.computer === computer && fusionSession.thread === chat.thread) return { run: previous, role: fusionSession.role };
  if (!workspace && !fusionSession.discovery.has(computer) && sendFusionRead(computer, { t: 'fusionWorkspace', requestId: crypto.randomUUID() })) fusionSession.discovery.add(computer);
  return null;
}
function fusionSessionTimeline(run, roles, actions, extraMessages) {
  const messages = new Map((run.workflow?.messages || []).map(row => [row.id, row]));
  for (const row of extraMessages) if (row.id && !messages.has(row.id)) messages.set(row.id, row);
  const entries = [...messages.values()].map(row => ({ at: row.at, tone: row.kind || 'info', html: fusionSessionMessage(row, roles) }));
  for (const entry of actions) {
    if (entry.action !== 'communicate' && entry.action !== 'deliver')
      entries.push({ at: entry.at, tone: 'dispatch', html: fusionActionCard(entry, roles) });
  }
  for (const work of run.workflow?.works || []) if (work.delivery) {
    const at = work.delivery.at || actions.find(action => action.action === 'deliver' && action.workId === work.id)?.at;
    entries.push({ at: at || Infinity, tone: 'delivery', html: fusionActionCard({ action: 'deliver', title: work.title, text: work.delivery.summary, at, raw: JSON.stringify(work.delivery, null, 2) }, roles) });
  }
  entries.sort((left, right) => (left.at || 0) - (right.at || 0));
  return entries.length ? '<ol class="fs-timeline">' + entries.map(row => '<li class="fs-' + esc(['dispatch', 'delivery'].includes(row.tone) || Object.hasOwn(fusionMessageKinds, row.tone) ? row.tone : 'info')
    + '">' + row.html + '</li>').join('') + '</ol>' : '<p class="fs-hint">暂无协作记录</p>';
}
// Each node selects the same role as the tab and the full status row below.
function fusionRoleMap(roles) {
  const workers = [...roles.values()].filter(role => role.id !== 'main');
  if (!workers.length) return '';
  const node = role => {
    const app = role.tasks.at(-1)?.app;
    const name = app && OV_AGENT[app];
    const icon = name && typeof ovAg === 'function' ? ovAg(app)
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="12" cy="5" r="3.5"/><circle cx="5" cy="18" r="3.5"/><circle cx="19" cy="18" r="3.5"/><path d="m10 8-4 7m8-7 4 7"/></svg>';
    const title = [role.label, name, role.status].filter(Boolean).join(' · ');
    return `<button type="button" class="fs-node fs-state-${esc(role.state)}" data-fs-role="${esc(role.id)}" title="${esc(title)}" aria-label="${esc(title)}">
      <i class="fs-dot"></i>${icon}<span class="fs-node-label">${esc(name || role.label)}</span></button>`;
  };
  const links = workers.map((_, i) => {
    const x = 300 * (i + .5) / workers.length;
    return `<path d="M150 0 C150 25 ${x} 14 ${x} 42"/>`;
  });
  return `<div class="fs-map-scroll"><div class="fs-map" style="--fs-size:${workers.length}">
    ${node(roles.get('main'))}<svg viewBox="0 0 300 42" fill="none" preserveAspectRatio="none" aria-hidden="true">${links.join('')}</svg>
    <div class="fs-leaves">${workers.map(node).join('')}</div>
  </div></div>`;
}
function fusionSessionOverview(run, roles, actions, messages) {
  return '<section aria-label="协作总览">' + fusionRoleMap(roles) + '<h3>角色状态</h3><div class="fs-roles">'
    + [...roles.values()].map(role => '<button type="button" class="fs-role fs-state-' + role.state + '" data-fs-role="' + esc(role.id) + '">'
      + '<span class="fs-role-head"><strong><i class="fs-dot"></i><span>' + esc(role.label) + '</span></strong><small>' + esc([role.status, role.duration, role.messages.length + '条'].filter(Boolean).join(' · ')) + '</small></span>'
      + (role.progress ? '<span class="fs-role-summary">' + esc(role.progress) + '</span>' : '') + '</button>').join('')
    + '</div><h3>沟通时间线</h3>' + fusionSessionTimeline(run, roles, actions, messages) + '</section>';
}
function fusionProjectedPane(run, roles, role) {
  if (role.id === 'main') {
    const mainLink = run.main?.target ? '<button type="button" data-fs-native>打开主控原生会话</button>' : '';
    return '<div class="fs-hint">当前显示工作台记录。' + mainLink + '</div>'
      + (run.workflow?.works || []).map(work => work.goal ? '<article class="fs-task"><strong>' + esc(work.title || '工作目标') + '</strong><div class="fs-goal">'
        + fusionSessionDoc.render(work.goal) + '</div></article>' : '').join('')
      + role.messages.map(row => fusionSessionMessage(row, roles)).join('');
  }
  const teammates = [...roles.values()].filter(other => other.id !== 'main' && other.id !== role.id);
  const tasks = role.tasks.map(task => fusionSessionWorkerCard({ ...task, teammates })
    + (task.result ? '<div class="fs-md fs-result">' + fusionSessionDoc.render(task.result) + '</div>' : '')
    + (task.error ? '<p class="fs-hint" role="status">' + esc(task.error) + '</p>' : ''));
  const attention = (run.workflow?.attention || []).filter(row => role.tasks.some(task => task.id === row.taskId));
  return '<div class="fs-hint">当前显示工作台中的任务、消息和回报。</div>' + tasks.join('')
    + attention.map(row => '<p class="fs-hint" role="status">' + esc(row.text || '原生交互待处理') + '</p>').join('')
    + role.messages.map(row => fusionSessionMessage(row, roles)).join('');
}
function setFusionMarkup(node, html) {
  if (node.fusionHtml === html) return;
  node.fusionHtml = html;
  node.innerHTML = html;
}
function measureFusionMessages(root) {
  for (const button of root.querySelectorAll('.fs-more')) {
    const body = button.previousElementSibling;
    if (button.getAttribute('aria-expanded') === 'true') continue;
    const style = getComputedStyle(body);
    const height = (parseFloat(style.lineHeight) || 21) * 4;
    button.hidden = body.scrollHeight <= height + 1;
  }
}
function stopFusionSessionRead() {
  const { run, requested } = fusionSession;
  if (requested && run && (fusionObservation?.runId !== run.id || fusionObservation.computer !== run.computer))
    sendFusionRead(run.computer, { t: 'fusionRead', runId: run.id, view: 'close' });
  fusionSession.requested = '';
}
function paintFusionSession(chat) {
  const binding = fusionShellRun(chat);
  const list = $('list');
  let tabs = $('fusionSessionTabs'), panel = $('fusionSessionPanel');
  if (!binding) {
    if (!tabs) return;
    stopFusionSessionRead();
    tabs.hidden = panel.hidden = true;
    list.classList.remove('fs-active', 'fs-projected');
    Object.assign(fusionSession, { run: null, role: '', tab: '', requested: '', thread: '', roles: null });
    return;
  }
  if (!tabs) {
    tabs = document.createElement('nav');
    tabs.id = 'fusionSessionTabs';
    tabs.className = 'fusion-role-bar';
    tabs.setAttribute('aria-label', 'Fusion 角色');
    panel = document.createElement('div');
    panel.id = 'fusionSessionPanel';
    list.prepend(tabs);
    $('items').before(panel);
    new ResizeObserver(() => { if (!tabs.hidden) measureFusionMessages(list); }).observe(list);
  }
  let { run, role } = binding;
  const key = run.computer + ':' + run.id;
  const detail = fusionSession.chats.get(key);
  if (detail && (!run.workflow || detail.revision > run.revision)) run = detail;
  if (fusionSession.run?.id !== run.id || fusionSession.run?.computer !== run.computer) stopFusionSessionRead();
  if (fusionSession.run?.id !== run.id || fusionSession.thread !== chat.thread || fusionSession.role !== role) {
    fusionSession.tab = role || 'overview';
    fusionSession.tools.clear();
  }
  Object.assign(fusionSession, { run, role, thread: chat.thread });
  if (role && (!fusionSession.requested || fusionSession.requested !== key)) {
    if (sendFusionRead(run.computer, { t: 'fusionRead', runId: run.id, requestId: crypto.randomUUID() })) fusionSession.requested = key;
  }
  const supplement = [], extraMessages = [], actions = [];
  const taskInputs = new Map();
  for (const item of chat.items) {
    if (item.k === 'human') {
      const parsed = fusionInjected(item.t);
      if (parsed?.type === 'messages') extraMessages.push(...parsed.rows);
      if (parsed?.type === 'wake') {
        extraMessages.push(...(parsed.data.messages || []));
        for (const work of parsed.data.works || []) for (const task of Array.isArray(work.tasks) ? work.tasks : []) {
          if (task?.taskId) supplement.push({ ...task, id: task.taskId, worker_id: task.workerId });
        }
      }
      if (parsed?.type === 'task' && parsed.data) {
        const task = parsed.data;
        const known = taskInputs.get(task.taskId);
        taskInputs.set(task.taskId, { goal: task.goal || known?.goal || run.workflow?.tasks.find(row => row.id === task.taskId)?.goal,
          access: task.access || known?.access });
        supplement.push({ ...task, id: task.taskId, worker_id: task.self?.workerId });
      }
    }
    if (role !== 'main' || item.k !== 'tool') continue;
    const action = fusionNativeAction(item);
    if (action) {
      const message = run.workflow?.messages?.find(row => row.id === action.messageId);
      actions.push(message ? { ...action, tasks: [{ workerId: message.to }], text: fusionBrief(message.text, 80) } : action);
    }
    else if (item.tool === 'ra_fusion' && item.lazy && !item.details && !fusionSession.tools.has(item.i) && fusionSession.tools.size < 24 && !chatStale && viewSel) {
      if (send({ t: 'toolDetails', sel: viewSel, i: item.i, open: true })) fusionSession.tools.add(item.i);
    }
  }
  fusionSession.taskInputs = taskInputs;
  const roles = fusionSession.roles = fusionRoleData(run, supplement);
  if (fusionSession.tab !== 'overview' && !roles.has(fusionSession.tab)) fusionSession.tab = role && roles.has(role) ? role : 'overview';
  const tab = fusionSession.tab;
  const projected = tab !== role;
  list.classList.add('fs-active');
  list.classList.toggle('fs-projected', projected);
  tabs.hidden = false;
  panel.hidden = !projected;
  $('fusionWelcome').hidden = true;
  const left = tabs.scrollLeft;
  const tabId = document.activeElement?.closest('#fusionSessionTabs [data-fs-role]')?.dataset.fsRole;
  setFusionMarkup(tabs, [[ 'overview', '协作总览', '' ], ...[...roles.values()].map(row => [row.id, row.label, row.state])]
    .map(([id, label, state]) => '<button type="button" class="fs-pill fs-state-' + state + '" data-fs-role="' + esc(id) + '" aria-pressed="' + (id === tab) + '" title="' + esc([label, roles.get(id)?.status].filter(Boolean).join(' · ')) + '">'
      + (state ? '<i class="fs-dot"></i>' : '') + '<span class="label">' + esc(label) + '</span></button>').join(''));
  tabs.scrollLeft = left;
  if (tabId && !tabs.contains(document.activeElement)) [...tabs.children].find(button => button.dataset.fsRole === tabId)?.focus({ preventScroll: true });
  if (projected) {
    setFusionMarkup(panel, tab === 'overview' ? fusionSessionOverview(run, roles, actions, extraMessages) : fusionProjectedPane(run, roles, roles.get(tab)));
    measureFusionMessages(panel);
  }
}
function fusionSessionVariant(item) {
  if (!fusionSession.role) return null;
  if (item.k === 'human') return fusionInjected(item.t);
  if (fusionSession.role !== 'main') return null;
  const action = fusionNativeAction(item);
  if (!action) return null;
  const message = fusionSession.run.workflow?.messages?.find(row => row.id === action.messageId);
  return { ...action, type: 'action', ...(message && { tasks: [{ workerId: message.to }], text: fusionBrief(message.text, 80) }) };
}
function updateFusionSession(message) {
  if (message.t === 'fusionState' && message.run?.workflow) {
    const key = message.computer + ':' + message.run.id;
    fusionSession.chats.delete(key);
    fusionSession.chats.set(key, message.run);
    if (fusionSession.chats.size > 12) fusionSession.chats.delete(fusionSession.chats.keys().next().value);
  }
  const active = fusionSession.run;
  if (!lastChat || currentComputer()?.id !== message.computer) return;
  if ((active && active.id === (message.run?.id || message.runId)) || (message.t === 'fusionWorkspace' && fusionSession.discovery.has(message.computer)))
    renderChat(lastChat, chatStale);
}
$('list').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || !fusionSession.run) return;
  if (button.hasAttribute('data-fs-copy')) {
    const pre = button.nextElementSibling;
    if (pre) copyText(pre.textContent, button, false);
  } else if (button.hasAttribute('data-fs-more')) {
    const expanded = button.getAttribute('aria-expanded') === 'true';
    button.setAttribute('aria-expanded', String(!expanded));
    button.textContent = expanded ? '展开全文' : '收起全文';
    button.previousElementSibling.classList.toggle('fs-expanded', !expanded);
  } else if (button.hasAttribute('data-fs-native') && fusionSession.run.main?.target) {
    openWin(JSON.stringify(fusionSession.run.main.target));
  } else if (button.dataset.fsRole) {
    const tab = button.dataset.fsRole;
    if (fusionSession.tab === tab || tab !== 'overview' && !fusionSession.roles.has(tab)) return;
    fusionSession.tab = tab;
    renderChat(lastChat, chatStale, false, false);
    $('list').scrollTop = 0;
    const target = [...$('fusionSessionTabs').children].find(child => child.dataset.fsRole === tab);
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    target?.focus({ preventScroll: true });
  }
});
