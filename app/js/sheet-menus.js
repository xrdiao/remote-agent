/* Session settings, project selection and changes */

let menuRefreshFrame = 0;
let menuPending = null, menuPickRequest = 0, modelSwitchRequest = null;
let projectEntry = null;
function finishModelPick(m) {
  if (!modelSwitchRequest || m.requestId !== modelSwitchRequest.requestId) return;
  modelSwitchRequest = null;
  if (m.sel !== viewSel) return;
  if (m.kind === 'fast') {
    $('sheet').querySelectorAll('[data-fast], [data-speed-id]').forEach(button => { button.disabled = false; button.removeAttribute('aria-busy'); button.querySelector('[data-fast-pending]')?.remove(); });
    return;
  }
  if (m.kind === 'permission' && (currentApp === 'codex' || isApiApp(currentApp))) {
    menuCache.delete(menuCacheKey('permission'));
    if (m.ok && currentApp === 'codex' && lastChat?.thread === viewSel.split('|').at(-1))
      queueChatRender({ ...lastChat, permission: m.label }, false, viewSel);
    if (m.ok) status(`已切换到 ${m.label}`);
    return;
  }
  menuCache.delete(menuCacheKey('model')); menuCache.delete(menuCacheKey('effort'));
  if (m.ok) status(`已切换到 ${m.label}`);
}

function codexAutoRetryEnabled() { return store.get('codex-auto-retry') === '1'; }
function codexAutoRetryCount() {
  const n = Number(store.get('codex-auto-retry-count'));
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 1;
}
function showCodexRetryMenu() {
  const enabled = codexAutoRetryEnabled(), count = codexAutoRetryCount(), backend = currentComputer()?.windowId === 'backend';
  openSheet('codex-retry', `<h3>Codex 自动重试</h3>`
    + `<button class="opt" data-act="codexRetryToggle" role="switch" aria-checked="${enabled}"><span class="lbl">${backend ? '自动重试' : '自动点击 Retry'}<span class="sub">${backend ? '模型容量不足且原生重试结束后，继续当前会话' : '模型容量不足时自动点击电脑端 Retry'}</span></span><span class="switch${enabled ? ' on' : ''}" aria-hidden="true"></span></button>`
    + `<label class="opt"><span class="lbl">${backend ? '每次最多重试次数' : '每次最多点击次数'}<span class="sub">${backend ? '限制连续容量错误的自动重试次数；离开对话页后停止' : '只限制同一条容量提示的自动点击次数'}</span></span><input id="codexRetryCount" type="number" min="1" max="5" step="1" value="${count}" ${enabled ? '' : 'disabled'}></label>`
    + `<p class="hint">默认关闭；达到次数后保留${backend ? '手动重试' : ' Retry '}按钮，由你决定是否继续。</p><button class="opt" data-act="codexRetryBack">← 返回菜单</button>`);
  $('codexRetryCount').onchange = () => {
    const n = Math.max(1, Math.min(5, Math.round(Number($('codexRetryCount').value) || 1)));
    store.set('codex-auto-retry-count', String(n));
    $('codexRetryCount').value = n;
    syncCodexAutoRetry(lastChat, chatStale);
  };
}
function toggleCodexAutoRetry() {
  store.set('codex-auto-retry', codexAutoRetryEnabled() ? null : '1');
  syncCodexAutoRetry(lastChat, chatStale);
  showCodexRetryMenu();
}

function openSettings() {
  status('正在读取设置…');
  send({ t: 'settings' });
}

const MENU_TITLE = { effort: '选择思考强度', fast: '选择速度', mode: '选择模式', model: '选择模型', history: '历史对话', permission: '权限', 'codex-run': '执行位置', 'codex-chat': '会话操作', 'fusion-lead': 'Fusion Lead', 'fusion-effort': 'Fusion Effort', 'fusion-sidekick': 'Fusion Sidekick' };
const PERM_LABEL = {
  'Ask for approval': ['每次询问', '改外部文件和上网前都会询问'],
  'Approve for me': ['代为批准', '只在可能不安全时询问'],
  'Full access': ['完全访问', '可以访问网络和这台电脑上的文件'],
};
function modelPricingHtml(pricing, details = false) {
  if (!pricing) return '';
  const lines = [];
  if (pricing.tag && !Number.isFinite(pricing.creditMultiplier)) lines.push(`${/^\$+$/.test(pricing.tag) ? '相对成本' : '计费方式'}：${pricing.tag}`);
  if (Number.isFinite(pricing.creditMultiplier)) lines.push(`积分倍率：×${pricing.creditMultiplier}`);
  for (const c of pricing.costs || []) {
    if (!Number.isFinite(c.value)) continue;
    const label = ({ Input: '输入', 'Cached input': '缓存输入', Output: '输出' })[c.label] || c.label;
    const value = c.unit ? String(parseFloat(c.value.toFixed(3))) + ' ' + c.label : '$' + parseFloat(c.value.toFixed(2));
    lines.push(`${label}：${c.fuzzy ? '约 ' : ''}${value}${c.denominator ? ' / ' + c.denominator : ''}`);
  }
  if (details) lines.push(...new Set((pricing.costs || []).map(c => c.info).filter(Boolean)));
  return lines.length ? `<span class="modelPricing">${lines.map(line => `<span class="sub">${esc(line)}</span>`).join('')}</span>` : '';
}
function sortedEfforts(items) {
  const ranks = { none: 0, minimal: 1, light: 2, low: 3, medium: 4, high: 5, xhigh: 6, 'extra high': 6, max: 7, ultra: 8, persistent: 9, '无': 0, '低': 3, '中': 4, '高': 5, '很高': 6, '最大': 7, '最高': 8 };
  const rank = it => ranks[String(it.label).trim().toLowerCase()] ?? 100;
  return [...items].sort((a, b) => rank(a) - rank(b));
}
function fusionBlock(fusion) {
  if (!fusion) return '';
  const row = (part, title, value) => `<button class="opt" data-fusion="${part}"><span class="lbl">${title}<span class="sub">${esc(value || '')}</span></span></button>`;
  return `<div class="pSec">Fusion</div>${row('lead', 'Lead', fusion.lead)}${row('effort', 'Lead 思考强度', fusion.effort)}${row('sidekick', 'Sidekick', fusion.sidekick)}`
    + (fusion.fastSupported ? `<button class="opt" data-fusion="fast"><span class="lbl">Fast Mode</span><span class="switch ${fusion.fast ? 'on' : ''}"></span></button>` : '')
    + '<div class="hint">Lead 负责规划和关键判断，Sidekick 负责具体执行。</div>'
    + (fusion.pricing ? `<div class="pSec">当前配置成本</div><div class="hint" data-fusion-cost>${modelPricingHtml(fusion.pricing, true)}</div>` : '');
}
// Devin's permission modes: the desktop's own description, plus a Chinese one when the app is in Chinese.
const MODE_ZH = { Code: '写代码、改文件，正常提问', Smart: '模型判断安全的操作自动批准', Ask: '只回答问题，不改代码', Plan: '先做方案，再动手', 'Bypass Permissions': '自动批准所有工具调用（不再询问）' };
const modeDesc = it => (I18N.lang === 'zh' && MODE_ZH[it.label]) || it.desc;
const menuCachePrefix = () => `${currentApp === 'codex' ? `${currentComputer()?.key || ''}|${connGen}|` : ''}${currentApp}|${viewSel}|`;
const menuCacheKey = kind => `${menuCachePrefix()}${kind}`;
function requestMenu(kind, loadingMsg) {
  cancelAnimationFrame(menuRefreshFrame);
  if (kind === 'model' || kind === 'effort') {
    const state = capabilityState(kind);
    if (!state.available) return showMenuError(kind, state.reason);
  }
  const cached = currentApp === 'codex' && ['permission', 'fast'].includes(kind) ? null : menuCache.get(menuCacheKey(kind));
  if (cached) {
    const localNavigation = currentApp === 'codex' && sheetKind === 'menu'
      && ['model', 'effort'].includes(menuSheetKind) && ['model', 'effort'].includes(kind) && menuSheetKind !== kind;
    menuRequest++;
    if (currentApp === 'codex') menuPending = null;
    showMenu(kind, cached.items, cached.max, cached.fusion, cached.fast, cached.model, !localNavigation, cached.pricing);
    if (!localNavigation) menuRefreshFrame = requestAnimationFrame(() => send({ t: 'openMenu', kind }));
  } else {
    status(loadingMsg);
    menuSheetKind = kind;
    openSheet('menu', `<h3>${MENU_TITLE[kind] || ''}</h3><p class="hint" role="status">${esc(I18N.tr(loadingMsg))}</p>`);
    if (!send({ t: 'openMenu', kind })) closeSheet();
  }
}
function showMenuError(kind, message) {
  menuPending = null;
  menuSheetKind = kind;
  openSheet('menu', `<h3>${MENU_TITLE[kind] || ''}</h3><p class="hint" role="alert">${esc(I18N.tr(message))}</p>`);
  status(message, false);
}
function showMenu(kind, items, max, fusion, fast, model, refreshing, pricing) {
  finishPending(['读取思考强度…', '读取权限…', '读取模式列表…', '读取模型列表…', '读取历史对话…', '读取速度…', '设置中…']);
  menuSheetKind = kind;
  const picking = /^fusion-(lead|effort|sidekick)$/.test(String(kind || ''));
  if (kind === 'effort' || kind === 'fusion-effort') items = sortedEfforts(items || []);
  if (!items?.length && !fusion && kind !== 'effort') return showMenuError(kind, appMessage('菜单是空的，可能 {app} 版本不同'));
  status('');
  const maxRow = typeof max === 'boolean'
    ? `<button class="opt" data-max><span class="lbl">MAX Mode<span class="sub">更大上下文、更贵</span></span><span class="switch ${max ? 'on' : ''}"></span></button>` : '';
  const part = picking ? kind.slice(7) : '';
  const rows = (items || []).map(it => {
    const perm = kind === 'permission' ? PERM_LABEL[it.label] : null;
    const speedOption = currentApp === 'codex' && kind === 'fast';
    const detail = speedOption ? it.description : it.desc && modeDesc(it);
    const effort = kind === 'effort' ? { low: '低', medium: '中', high: '高', xhigh: '很高', ultra: '最高', max: '最大', 'extra high': '很高' }[it.label.toLowerCase()] : '';
    const shown = perm ? `${esc(perm[0])}<span class="sub">${esc(perm[1])}</span>` : effort ? `${esc(effort)} · ${esc(it.label)}` : esc(it.label);
    const pick = picking
      ? `<button class="opt ${it.checked ? 'cur' : ''}" data-fusion-pick="${esc(part)}" data-label="${esc(it.label)}"><span class="lbl">${esc(it.label)}${modelPricingHtml(it.pricing, it.checked)}</span></button>`
      : `<button class="opt ${it.checked ? 'cur' : ''}" data-kind="${kind}" data-label="${esc(it.label)}"${it.disabled ? ' disabled' : ''}${speedOption ? ` data-speed-id="${esc(it.id ?? '')}"` : ''}${['codex', 'claude'].includes(currentApp) && kind === 'model' ? ` data-model-id="${esc(it.id)}"` : ''}><span class="lbl">${shown}${detail ? `<span class="sub">${esc(detail)}</span>` : ''}${modelPricingHtml(it.pricing, it.checked)}</span>${it.label === 'Bypass Permissions' ? '<span class="tag" style="color:var(--status-wait)">⚠</span>' : ''}</button>`;
    return it.params ? `<div class="optRow">${pick}<button class="paramBtn" data-params="${esc(it.id)}" data-plabel="${esc(it.label)}">参数</button></div>` : pick;
  }).join('');
  const agentRow = '';
  const speed = currentApp === 'codex' ? fast?.items : null;
  const selectedSpeed = speed?.find(row => row.checked)?.label;
  const fastRow = supportsCapability('fast') && fast && !fusion && kind !== 'fast'
    ? speed ? `<button class="opt" data-speed-open><span class="lbl">速度${selectedSpeed ? `<span class="sub">${esc(selectedSpeed)}</span>` : ''}</span></button>`
      : `<button class="opt" ${fast.disabled && !fast.on ? 'disabled' : ''} data-fast="${fast.on ? 'off' : 'on'}" data-fast-menu="${kind}"><span class="lbl">Fast 模式${fast.description ? `<span class="sub">${esc(fast.description)}</span>` : ''}</span><span class="switch ${fast.on ? 'on' : ''}"></span></button>`
    : '';
  const effortState = capabilityState('effort');
  const effortEntry = kind === 'model' && !fusion && supportsCapability('effort') ? `<button class="opt" data-effort-open ${effortState.available ? '' : 'disabled'}><span class="lbl">思考强度<span class="sub">${esc(effortState.reason || lastChat?.effort || '')}</span></span></button>` : '';
  const navigation = picking ? '<button class="opt" data-model-back>← 返回模型配置</button>'
    : kind === 'fast' ? '<button class="opt" data-model-back>← 返回模型列表</button>'
    : kind === 'effort' ? `<button class="opt" data-model-back>← 返回模型列表</button><p>${esc(model || lastChat?.model || '')}</p>${!items?.length ? '<p class="hint">这个模型没有可选的思考强度。</p>' : ''}` : '';
  const done = kind === 'effort' && currentApp !== 'cursor' ? '<button class="opt" data-model-done>完成</button>' : '';
  const priceSummary = kind === 'effort' && pricing && !items?.length ? `<div class="hint">${modelPricingHtml(pricing, true)}</div>` : '';
  openSheet('menu', `<h3>${MENU_TITLE[kind] || ''}${refreshing ? ' <span class="hint">更新中…</span>' : ''}</h3>` + navigation + agentRow + (picking ? '' : fusionBlock(fusion)) + effortEntry + fastRow + maxRow + rows + priceSummary + done);
}

let changeFiles = [];
function changeLineCount(value) {
  if (typeof value === 'string') {
    const digits = /^[+−-]?(\d+)$/.exec(value.trim())?.[1];
    value = digits === undefined ? null : Number(digits);
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function mergeHistoricalChanges(files) {
  const byPath = new Map();
  for (const file of files) {
    let row = byPath.get(file.name);
    if (!row) byPath.set(file.name, row = { name: file.name, add: null, del: null, diffs: [] });
    for (const key of ['add', 'del']) {
      const count = changeLineCount(file[key]);
      if (count != null) row[key] = (row[key] ?? 0) + count;
    }
    if (file.diff) row.diffs.push(file.diff);
  }
  return Array.from(byPath.values(), ({ diffs, ...row }) => ({ ...row, diff: diffs.join('\n') }));
}
function changeFileStats(file) {
  const add = changeLineCount(file.add), del = changeLineCount(file.del);
  if (add == null && del == null) return '';
  return `<span class="sub">${add != null ? `<span class="add">+${add}</span>` : ''}${add != null && del != null ? ' ' : ''}${del != null ? `<span class="del">-${del}</span>` : ''}</span>`;
}
function showChanges(m) {
  changeFiles = m.historical ? mergeHistoricalChanges(m.files) : m.files;
  finishPending(['正在撤销…', '正在保留…', '处理中…']);
  status('');
  if (!changeFiles.length && m.devin && m.count) {
    return openSheet('changes', `<h3>Agent 改动的文件（${m.count}）</h3><div class="hint">这个界面里读不到逐个文件的改动。切到 Agent 界面可以看到完整列表。</div>`);
  }
  if (!changeFiles.length) { if (sheetKind === 'changes') closeSheet(); return status('没有待处理的改动'); }
  openSheet('changes', `<h3>${m.historical ? '会话修改记录' : 'Agent 改动的文件'}（${changeFiles.length}）</h3>`
    + (m.actions.length ? `<div class="pRow" style="margin-bottom:10px">${m.actions.map(a => `<button data-chbar="${esc(a)}">${esc(a)}</button>`).join('')}</div>` : '')
    + changeFiles.map((f, i) => `<div class="optRow"><button class="opt" data-chopen="${esc(f.name)}"><span class="lbl">${esc(f.name)}${changeFileStats(f)}</span></button>`
      + (m.codex || m.historical ? '' : `<button class="paramBtn" data-ch="${i}" data-name="${esc(f.name)}" data-act2="keep">保留</button>`)
      + (m.codex || m.historical ? '' : `<button class="paramBtn" data-ch="${i}" data-name="${esc(f.name)}" data-act2="undo">撤销</button>`) + '</div>').join('')
    + `<div class="hint">${m.historical ? '点文件名查看当前内容。这里显示会话中的修改记录。' : m.codex ? '点文件名查看内容。操作范围与 Codex 原生按钮一致。' : '点文件名查看内容。「保留」接受这个文件的改动，「撤销」把它恢复成改动前的样子。'}</div>`);
}

function showParams(m) {
  finishPending(['读取模型参数…', '设置中…']);
  status('');
  openSheet('params', `<h3>${esc(m.label || '模型')} 参数</h3>` + m.sections.map(s => `<div class="pSec">${esc(s.title)}</div><div class="pRow">`
    + (/effort|reasoning|thinking|思考|推理/i.test(s.title) ? sortedEfforts(s.items) : s.items).map(it => `<button class="${it.checked ? 'on' : ''} ${it.toggle ? 'tg' : ''}" data-model="${esc(m.model)}" data-plabel="${esc(m.label)}" data-section="${esc(s.title)}" data-value="${esc(it.label)}">${esc(it.label)}${it.toggle ? (it.checked ? '：开' : '：关') : ''}</button>`).join('')
    + '</div>').join('') + `<div class="hint">${esc(appMessage('改动会直接应用到电脑上 {app} 的这个模型。'))}</div>`);
}

function showComputerFiles() {
  const state = computerFiles, dir = state.directory;
  const field = document.activeElement?.id === 'computerFilePath' ? document.activeElement : null;
  const selection = field && [field.selectionStart, field.selectionEnd];
  const entries = state.message || state.error ? [] : state.roots ? state.roots.map(p => ({ name: p.name, path: p.path, directory: true, selectable: true })) : dir?.entries || [];
  const rows = computerFileEntries(state, entries).map(e => `<button class="opt editorEntry${e.directory ? ' editorFolder' : ''}" data-computer-path="${esc(e.path)}" data-computer-directory="${!!e.directory}" ${e.selectable ? '' : 'disabled'}>${fileEntryIcon(e.directory)}<span class="lbl ovRaw">${esc(e.name)}</span>${e.directory ? '<span class="editorEntryArrow" aria-hidden="true">›</span>' : `<span class="sub">${e.selectable ? fmtSize(e.size) : state.project ? I18N.tr('仅可选择文件夹') : I18N.tr('不可读取')}</span>`}</button>`).join('');
  const owner = state.project?.owner;
  const context = owner ? ` · Fusion · ${OV_AGENT[owner.app]}` : '';
  const choosing = !!state.project?.choose;
  const ready = state.project && dir && !state.message && !state.error && state.path === dir.path;
  let actions = '';
  if (choosing) {
    if (ready && dir.path) actions = `<button class="opt" data-computer-project="select">${I18N.tr('选择此文件夹')}</button>`;
    actions += `<button class="opt" data-computer-project="back">${I18N.tr('返回授权设置')}</button>`;
  } else if (ready) {
    actions = '<button class="opt" data-computer-project="open">打开此文件夹</button><button class="opt" data-computer-project="chat">在此项目新建会话</button><button class="opt" data-computer-project="new">新建项目并创建会话</button>';
  }
  openSheet('computer-files', `<h3>${I18N.tr(state.project ? '选择文件夹' : '打开文件')}</h3><p class="hint ovRaw">${esc(state.computer.name + context)}</p><form id="computerFilePathForm" class="computerFilePath"><input id="computerFilePath" class="ovRaw" aria-label="${I18N.tr('文件路径')}" placeholder="${I18N.tr('输入路径')}" value="${esc(state.path)}" autocomplete="off" autocapitalize="off" spellcheck="false"><button type="button" data-computer-complete title="Tab">${I18N.tr('补全')} ⇥</button><button type="submit">${I18N.tr('前往')}</button></form><div id="computerFileCompletions"></div><div class="computerFileNav"><button type="button" data-computer-path="${esc(dir?.parent ?? '')}" data-computer-directory="true" ${dir?.parent == null ? 'disabled' : ''}>${I18N.tr('返回上一级')}</button><button type="button" data-computer-root>${I18N.tr('根目录')}</button></div><label class="opt computerFileHidden"><span class="lbl">${I18N.tr('不显示隐藏文件和文件夹')}</span><input id="computerFileHideHidden" type="checkbox" role="switch"${state.hideHidden ? ' checked' : ''}><span class="switch${state.hideHidden ? ' on' : ''}" aria-hidden="true"></span></label>${actions ? `<div class="computerFileActions">${actions}</div>` : ''}<p id="computerFileStatus" class="hint${state.error ? ' err' : ''}" role="status">${esc(I18N.tr(state.message))}</p>${rows || (!state.message ? `<div class="hint">${I18N.tr('此目录暂无可显示的文件')}</div>` : '')}`);
  $('sheet').scrollTop = state.scroll;
  if (selection) { $('computerFilePath').focus(); $('computerFilePath').setSelectionRange(...selection); }
  else if (state.focusPath) { $('computerFilePath').focus(); state.focusPath = false; }
}

function fileEntryIcon(folder) {
  return `<svg class="editorEntryIcon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${folder ? '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3Z"/>' : '<path d="M6 3h8l4 4v14H6Z"/><path d="M14 3v5h4M9 12h6M9 16h6"/>'}</svg>`;
}
function showDocs(m) {
  if (!docsPending || m.requestId !== docsPending.id || docsPending.sel !== viewSel || docsPending.computer !== (currentComputer()?.id || '')) return;
  docsPending = null;
  finishPending(['正在读取项目文件…']);
  return receiveCurrentFiles(m);
}
function projectSheet(kind, html, owner) {
  if (owner) projectEntry = null;
  openSheet(kind, owner ? `<div data-project-context="${esc(JSON.stringify(owner))}">${html}</div>` : html);
}
function projectSheetOwner(element = $('sheet')) {
  const owner = element.closest('[data-project-context]') || element.querySelector('[data-project-context]');
  return owner ? JSON.parse(owner.dataset.projectContext) : null;
}
function sendProjectAction(message, owner) {
  return owner ? fusionProjectAction(message, owner) : send(message);
}
function openProjectPicker() {
  if (projectEntry?.source === 'computer') {
    status('正在读取项目…');
    return send({ t: 'projects' });
  }
  return openComputerFiles(currentComputer().id, { current: true, project: { owner: null } });
}
function openPickedProject(message, owner) {
  if (projectEntry?.source === 'computer') ovShowConversation();
  closeSheet(); status('正在打开项目…');
  return sendProjectAction(message, owner);
}
function showProjectTrust(m, owner = null) {
  projectSheet('project-trust', `<h3>信任此项目？</h3><p class="hint">信任后，Agent 和扩展可运行此项目的代码。只信任你了解来源的项目。</p><p>${esc(m.path)}</p><button class="opt" data-project-trust="yes">信任此项目</button><button class="opt" data-project-trust="no">保持限制模式并返回上次对话</button>`, owner);
}
function showProjects(m, owner = null) {
  if (m.browsing) return openProjectFolders(m.path, owner);
  const context = owner ? `<p class="hint">${esc(ovCompName(owner.computer))} · Fusion · ${esc(OV_AGENT[owner.app])}</p>`
    : projectEntry ? `<p class="hint">${esc(currentComputer().name)} · ${esc(currentAppName)}</p>` : '';
  const rows = (m.recent || []).map(p => `<div class="optRow"><button class="opt" data-open="${esc(p.path)}"><span class="lbl">${esc(p.name)}<span class="sub">${esc(p.path)}</span></span></button><button class="opt computerProjectNew" data-project-chat="${esc(p.path)}">${I18N.tr('新建会话')}</button></div>`).join('');
  projectSheet('projects', `<h3>打开项目</h3>${context}<div class="projectBrowserTools"><button class="opt" data-project-browse="${esc(m.path)}"><span class="lbl">浏览文件夹</span></button><button class="opt" data-project-path="${esc(m.path)}"><span class="lbl">输入文件夹路径</span></button></div>${rows || '<div class="hint">还没有最近打开的本地项目。</div>'}`, owner);
}
function showCodexSettings(m) {
  const button = c => `<button class="paramBtn ${c.on || c.current ? 'cur' : ''}" data-codex-setting="${esc(c.id)}" ${c.disabled ? 'disabled' : ''}>${esc(c.label)}</button>`;
  const nav = `<div class="codexSettingsNav">${(m.nav || []).map(button).join('')}</div>`;
  const choices = m.choices?.length ? `<div class="pSec">选项</div>${m.choices.map(c => `<button class="opt ${c.on ? 'cur' : ''}" data-codex-setting="${esc(c.id)}"><span class="lbl">${esc(c.label)}</span></button>`).join('')}` : '';
  const rows = (m.rows || []).map(row => {
    const sw = row.controls.find(c => c.role === 'switch');
    const detail = row.detail ? `<div class="hint">${esc(row.detail)}</div>` : '';
    if (sw) return `<button class="opt" data-codex-setting="${esc(sw.id)}" ${sw.disabled ? 'disabled' : ''}><span class="lbl">${esc(row.label)}</span><span class="switch ${sw.on ? 'on' : ''}"></span></button>`;
    return `<div class="pSec">${esc(row.label)}</div>${detail}<div class="paramRow">${row.controls.map(button).join('')}</div>`;
  }).join('');
  const instructions = m.instructions ? `<div class="pSec">Codex instructions</div><textarea id="codexInstructions" rows="9" style="width:100%;box-sizing:border-box" ${m.instructions.disabled ? 'disabled' : ''}>${esc(m.instructions.value)}</textarea><button class="opt" data-save-instructions ${m.instructions.disabled ? 'disabled' : ''}>保存指令</button>` : '';
  const fields = (m.fields || []).map(f => `<label class="pSec">${esc(f.label)}</label>${f.type === 'select' ? `<select data-codex-field="${esc(f.id)}" ${f.disabled ? 'disabled' : ''}>${f.options.map(o => `<option value="${esc(o.value)}" ${o.value === f.value ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>` : f.type === 'textarea' ? `<textarea data-codex-field="${esc(f.id)}" ${f.disabled ? 'disabled' : ''}>${esc(f.value)}</textarea>` : `<input data-codex-field="${esc(f.id)}" type="${esc(f.type)}" aria-label="${esc(f.label)}" value="${esc(f.value)}" ${f.disabled ? 'disabled' : ''}>`}`).join('');
  const extras = (m.extra || []).map(button).join('');
  const summary = m.summary ? `<div class="hint">${esc(m.summary)}</div>` : '';
  openSheet('codex-settings', `<h3>Codex 设置</h3>${nav}${choices}${summary}${instructions}${fields}${extras}${rows || (instructions || fields || extras ? '' : '<div class="hint">电脑端此栏目当前也没有可操作的设置项。</div>')}`);
}
function showSettings(sections, nav = [], current = '', choices = []) {
  const action = it => `<button class="opt ${it.on ? 'cur' : ''}" data-setting="${esc(it.id || it.label)}" ${it.disabled ? 'disabled' : ''}><span class="lbl">${esc(it.label)}${it.detail ? `<span class="sub">${esc(it.detail)}</span>` : ''}</span>${it.on !== undefined ? `<span class="switch ${it.on ? 'on' : ''}"></span>` : it.value ? `<span class="tag">${esc(it.value)}</span>` : ''}</button>`;
  const body = sections.map(s => `<div class="pSec">${esc(s.title)}</div>${s.summary ? `<div class="hint">${esc(s.summary)}</div>` : ''}` + s.items.map(it => {
    if (it.type) return `<label class="pSec">${esc(it.label)}</label>${it.type === 'select' ? `<select data-setting-field="${esc(it.id)}" ${it.disabled ? 'disabled' : ''}>${it.options.map(o=>`<option value="${esc(o.value)}" ${o.value===it.value?'selected':''}>${esc(o.label)}</option>`).join('')}</select>` : it.type === 'textarea' ? `<textarea data-setting-field="${esc(it.id)}" ${it.disabled ? 'disabled' : ''}>${esc(it.value)}</textarea>` : `<input type="${esc(it.type)}" data-setting-field="${esc(it.id)}" value="${esc(it.value)}" ${it.disabled ? 'disabled' : ''}>`}`;
    if (it.toggle === false) return `<div class="opt static"><span class="lbl">${esc(it.label)}<span class="sub">${esc(it.detail || '')}</span></span></div>`;
    return action(it);
  }).join('')).join('');
  const navigation = nav.length ? `<div class="codexSettingsNav">${nav.map(name => `<button class="paramBtn ${name === current ? 'cur' : ''}" data-settings-nav="${esc(name)}">${esc(name)}</button>`).join('')}</div>` : '';
  openSheet('settings', `<h3>${currentAppName ? currentAppName + ' 设置' : '设置'}</h3>${navigation}${choices.length ? '<div class="pSec">选项</div>' + choices.map(action).join('') : ''}${body || '<div class="hint">没有读到设置。</div>'}`);
}
