/* Transcript controls project the existing message nodes in place. */
const chatTranscript = { scope: '', filter: 'all', query: '', active: null, hits: [], frame: 0, groups: new Map(), expanded: new Set() };
const transcriptContent = 'img, video, audio, canvas, object, iframe, .chatMediaGallery, .generatedImage, .taskChildren, .btns, form, [data-chat-image]';
const transcriptReadKinds = new Map([['read', '读取'], ['search', '搜索'], ['explore', '浏览']]);

function transcriptMatchesFilter(item, filter) {
  if (filter === 'mine') return item.k === 'human';
  if (filter === 'changes') return item.kind === 'edit' || Boolean(item.diff?.length);
  if (filter === 'tools') return item.k === 'tool' || item.k === 'tasks';
  return true;
}

function paintTranscriptFilterCounts(items) {
  for (const button of $('chatSearch').querySelectorAll('[data-chat-filter]')) {
    const filter = button.dataset.chatFilter;
    const count = items.reduce((total, it) => total + Number(transcriptMatchesFilter(it, filter)), 0);
    const label = `${button.dataset.label} (${count})`;
    if (button.textContent !== label) button.textContent = label;
  }
}

function transcriptProtected(item, row, busy) {
  return item.live || item.k === 'tool' && transcriptToolStatus(item) === 'live' || item.k === 'thinking' || item.k === 'assistant' && busy
    || item.k === 'opencodeQuestion' || item.k === 'notice' || item.keep || item.childId
    || item.b?.length || item.actions?.length || item.agents?.length || item.children?.length
    || item.images?.length || item.imageSources?.length || item.attachments?.length
    || row.classList.contains('fs-native-row') || row.querySelector(transcriptContent);
}

function transcriptEsc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function transcriptToolStatus(item) {
  const status = String(item.status || '').replace(/[-_ ]/g, '').toLowerCase();
  if (['inprogress', 'running', 'started', 'executing'].includes(status) || item.live) return 'live';
  if (item.error || item.exitCode != null && item.exitCode !== 0) return 'failed';
  if (status) return ['complete', 'completed', 'done', 'success', 'succeeded', 'finished'].includes(status) ? 'done' : 'other';
  return item.done === true || item.exitCode === 0 ? 'done' : item.done === false ? 'live' : '';
}

function transcriptAction(item) {
  const raw = String(item.t || item.cmd || '').trim();
  const native = item.tool;
  const legacy = raw.match(/^(?:(?:codex_apps|mcp)\s*[·.:/]\s*|MCP\s+)([\w-]+)\.([\w-]+)/i);
  if (native || legacy) {
    const [prefix, name] = (native || legacy[2]).split(/\.(?=[^.]+$)/);
    const fn = name || prefix;
    const server = name ? prefix : legacy?.[1] || item.toolServer;
    const badge = /^(?:r[ad]_)?(?:read|list|get|status|observe|screenshot|describe)(?:_|$)/i.test(fn) ? '远程读取'
      : /^(?:r[ad]_)?(?:control|act|send|save|create|open|close|submit|start|cancel|approve|retry)(?:_|$)/i.test(fn) ? '远程控制' : 'MCP';
    const label = /^r[ad]_read$/.test(fn) ? I18N.tr('读取状态') : /^r[ad]_control$/.test(fn) ? I18N.tr('执行控制指令') : fn;
    return { kind: 'mcp', badge, title: [server, label].filter(Boolean).join(' · ') };
  }
  if (item.kind === 'edit' || item.diff?.length || item.add != null || item.del != null)
    return { kind: 'edit', badge: '改文件', title: item.f || raw };
  if (transcriptReadKinds.has(item.kind)) return { kind: 'read', badge: transcriptReadKinds.get(item.kind), title: raw };
  if (item.kind === 'command' || item.cmd && !(item.lazy && item.kind === 'other')
      || /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)\s+-[a-z]*c\s/i.test(raw))
    return { kind: 'cmd', badge: '命令', title: raw };
  return { kind: 'other', badge: '工具', title: raw };
}

function transcriptGroupKind(item, busy) {
  if (item.k !== 'tool' || item.keep || item.h || item.b?.length || item.actions?.length || item.agents?.length
      || item.childId || item.children?.length || item.images?.length || item.imageSources?.length || item.attachments?.length) return '';
  const status = transcriptToolStatus(item);
  const category = transcriptAction(item).kind;
  if ((category === 'cmd' || category === 'mcp') && status === 'done') return 'steps';
  if (category === 'read' && (status === 'done' || !status && !busy)) return item.kind;
  return '';
}

function transcriptGroupButton(group, key, slice, kind, open) {
  let button = group.get(key);
  if (!button) {
    button = document.createElement('button');
    button.type = 'button';
    button.className = 'tool-group-toggle';
    button.dataset.toolGroup = key;
  }
  if (button.getAttribute?.('aria-expanded') !== String(open)) button.setAttribute('aria-expanded', String(open));
  if (transcriptReadKinds.has(kind)) {
    button.classList.toggle('tg-rich', false);
    const label = I18N.tr(transcriptReadKinds.get(kind)) + ' \u00b7 ' + slice.length;
    if (button.textContent !== label) button.textContent = label;
    return button;
  }
  button.classList.toggle('tg-rich', true);
  const counts = new Map();
  for (const it of slice) {
    const { kind: tone, badge: label } = transcriptAction(it);
    const prev = counts.get(label) || { tone, label, n: 0 };
    prev.n++;
    counts.set(label, prev);
  }
  const pills = [...counts.values()].map(c => `<span class="tg-pill" data-k="${c.tone}">${transcriptEsc(I18N.tr(c.label))} ${c.n}</span>`).join('');
  const title = I18N.lang === 'en' ? `Completed ${slice.length} steps` : `已完成 ${slice.length} 步操作`;
  const toggle = I18N.tr(open ? '收起明细' : '展开明细');
  const markup = `<span class="tg-head"><span class="tg-ok" aria-hidden="true">✓</span><span class="tg-title">${transcriptEsc(title)}</span></span><span class="tg-disclosure">${transcriptEsc(toggle)}</span><span class="tg-pills">${pills}</span>`;
  if (button._transcriptMarkup !== markup) {
    button.innerHTML = markup;
    button._transcriptMarkup = markup;
  }
  return button;
}

function decorateTranscript(source, items, rows, busy) {
  const { filter, query, groups, expanded } = chatTranscript;
  const out = [], used = new Map();
  if (!$('chatSearch').hidden) paintTranscriptFilterCounts(source);
  let positions;
  const eligible = items.map((it, i) => {
    const row = rows[i];
    const kind = query ? '' : transcriptGroupKind(it, busy);
    const excluded = !transcriptMatchesFilter(it, filter);
    const protectedRow = (excluded || kind) && transcriptProtected(it, row, busy);
    const filtered = excluded && !protectedRow;
    row.classList.toggle('transcript-filtered', filtered);
    return filtered || protectedRow ? '' : kind;
  });
  for (let start = 0; start < rows.length;) {
    const first = items[start], kind = eligible[start];
    let end = start + 1;
    if (kind) {
      positions ??= new Map(source.map((it, i) => [it, i]));
      while (end < rows.length && eligible[end] === kind && items[end].src === first.src
        && positions.get(items[end]) === positions.get(first) + end - start) end++;
    }
    let folded = false;
    const minFold = kind === 'steps' ? 3 : 2;
    if (kind && end - start >= minFold) {
      const key = JSON.stringify([first.src, kind, first.i]), open = expanded.has(key);
      const button = transcriptGroupButton(groups, key, items.slice(start, end), kind, open);
      used.set(key, button);
      out.push(button);
      folded = !open;
    }
    // Even remove() on an absent class rewrites the DOM attribute in Chromium.
    // Apply each row's final state once, including when a group dissolves.
    for (let i = start; i < end; i++) {
      rows[i].classList.toggle('tool-group-folded', folded);
      out.push(rows[i]);
    }
    start = end;
  }
  chatTranscript.groups = used;
  return out;
}

const transcriptScopeFor = (computer, selection, thread) => JSON.stringify([computer || '', selection, thread || '']);
function setTranscriptScope(chat) {
  const scope = chat ? transcriptScopeFor(currentComputer()?.id, viewSel, chat.thread) : '';
  if (chatTranscript.scope === scope) return;
  chatTranscript.scope = scope;
  chatTranscript.groups.clear();
  chatTranscript.expanded.clear();
  showTranscriptSearch(false);
}

function showTranscriptSearch(open) {
  const panel = $('chatSearch'), input = $('chatQuery'), wasOpen = !panel.hidden;
  if (wasOpen !== open) noteChatLayoutChange();
  panel.hidden = !open;
  $('chatSearchToggle').setAttribute('aria-expanded', String(open));
  if (open) {
    paintTranscriptFilterCounts(SC.key ? [...SC.items.values()].slice(-SC.show) : lastChat?.items || []);
    input.focus({ preventScroll: true });
    return;
  }
  chatTranscript.query = input.value = '';
  chatTranscript.active = null;
  setTranscriptFilter('all');
  paintTranscriptMatches();
}

function setTranscriptFilter(filter) {
  chatTranscript.filter = filter;
  for (const button of $('chatSearch').querySelectorAll('[data-chat-filter]'))
    button.setAttribute('aria-pressed', String(button.dataset.chatFilter === filter));
}

function changeTranscriptFilter(filter) {
  setTranscriptFilter(filter);
  chatTranscript.active = null;
  if (lastChat) renderChat(lastChat, chatStale);
}

function redrawTranscriptSearch() {
  const query = $('chatQuery').value.trim();
  if (chatTranscript.query === query) return;
  const groupVisibilityChanged = Boolean(query) !== Boolean(chatTranscript.query);
  chatTranscript.query = query;
  chatTranscript.active = null;
  if (lastChat && groupVisibilityChanged) renderChat(lastChat, chatStale);
  else paintTranscriptMatches();
}

function transcriptTextBlocks(row) {
  const blocks = [];
  let previousKey;
  const walker = document.createTreeWalker(row, globalThis.NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const parent = node.parentElement;
    if (!node.data || parent.closest('[hidden], button, .messageMeta, .katex-mathml, .btns')
        || parent.closest('.tcmd, .tdiff, .taskChildren') && parent.closest('.toolrow:not(.open)')) continue;
    const details = parent.closest('details:not([open])');
    if (details && parent.closest('summary')?.parentElement !== details) continue;
    const key = parent.closest('p, li, pre, td, th, blockquote, .bubble, .dl, .trow, h1, h2, h3, h4') || row;
    // Keep segments apart across block boundaries while joining inline markup in
    // the same paragraph, including keyword matches across emphasis and links.
    if (key === previousKey) blocks.at(-1).push(node);
    else { blocks.push([node]); previousKey = key; }
  }
  return blocks;
}

function transcriptMatches(pattern) {
  const hits = [];
  for (const row of itemsEl.querySelectorAll(':scope > .msg:not(.transcript-filtered, .tool-group-folded)')) {
    let number = 0;
    for (const nodes of transcriptTextBlocks(row)) {
      const records = [];
      let text = '';
      for (const node of nodes) {
        records.push({ node, start: text.length });
        text += node.data;
      }
      let first = 0, last = 0;
      for (const match of text.matchAll(pattern)) {
        const end = match.index + match[0].length;
        while (first + 1 < records.length && records[first + 1].start <= match.index) first++;
        last = Math.max(first, last);
        while (last + 1 < records.length && records[last + 1].start < end) last++;
        const range = document.createRange();
        range.setStart(records[first].node, match.index - records[first].start);
        range.setEnd(records[last].node, end - records[last].start);
        hits.push({ row, range, key: JSON.stringify([row.dataset.i, number++]) });
      }
    }
  }
  return hits;
}

function drawTranscriptHighlights() {
  const { query, hits, active } = chatTranscript, registry = globalThis.CSS?.highlights;
  const current = hits.findIndex(hit => hit.key === active);
  const match = hits[current];
  if (registry && globalThis.Highlight) {
    registry.delete('ra-transcript');
    registry.delete('ra-transcript-active');
    if (hits.length) {
      const matches = new globalThis.Highlight();
      for (const { range } of hits) matches.add(range);
      registry.set('ra-transcript', matches);
    }
    if (match) registry.set('ra-transcript-active', new globalThis.Highlight(match.range));
  } else {
    for (const el of itemsEl.querySelectorAll('.transcript-match')) el.classList.remove('transcript-match');
    for (const { row } of hits) row.classList.add('transcript-match');
  }
  for (const el of itemsEl.querySelectorAll('.transcript-current')) el.classList.remove('transcript-current');
  match?.row.classList.add('transcript-current');
  $('chatMatchCount').textContent = query ? `${current + 1} / ${hits.length}` : '';
  $('chatMatchPrev').disabled = $('chatMatchNext').disabled = !hits.length;
}

function paintTranscriptMatches() {
  const state = chatTranscript;
  if (state.frame) cancelAnimationFrame(state.frame);
  state.frame = 0;
  if (!state.query) {
    if (state.hits.length) { state.hits = []; drawTranscriptHighlights(); }
    $('chatMatchCount').textContent = '';
    $('chatMatchPrev').disabled = $('chatMatchNext').disabled = true;
    return;
  }
  state.frame = requestAnimationFrame(() => {
    state.frame = 0;
    const escaped = state.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    state.hits = transcriptMatches(new RegExp(escaped, 'giu'));
    if (!state.hits.some(hit => hit.key === state.active)) state.active = state.hits[0]?.key ?? null;
    drawTranscriptHighlights();
  });
}

function jumpTranscriptMatch(step) {
  const state = chatTranscript, { hits } = state;
  if (!hits.length) return;
  const current = hits.findIndex(hit => hit.key === state.active);
  const match = hits[(current < 0 ? (step > 0 ? 0 : hits.length - 1) : (current + step + hits.length) % hits.length)];
  state.active = match.key;
  drawTranscriptHighlights();
  stopChatMotion(() => {
    if (match.row.isConnected) {
      const rect = match.range.getBoundingClientRect();
      const top = rect.height ? rect.top : match.row.getBoundingClientRect().top;
      setChatScrollTop(list.scrollTop + top - list.getBoundingClientRect().top - list.clientHeight / 3);
    }
    setScrollMode('freeScroll');
    lastScrollTop = list.scrollTop;
  });
}

$('chatSearchToggle').onclick = () => {
  const open = $('chatSearch').hidden;
  showTranscriptSearch(open);
  if (!open && lastChat) renderChat(lastChat, chatStale);
};
$('chatSearchClose').onclick = () => {
  showTranscriptSearch(false);
  if (lastChat) renderChat(lastChat, chatStale);
  $('chatSearchToggle').focus({ preventScroll: true });
};
$('chatQuery').oninput = redrawTranscriptSearch;
$('chatSearch').addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape') { event.preventDefault(); $('chatSearchClose').click(); }
  else if (event.target === $('chatQuery') && event.key === 'Enter') { event.preventDefault(); jumpTranscriptMatch(event.shiftKey ? -1 : 1); }
});
$('chatMatchPrev').onclick = () => jumpTranscriptMatch(-1);
$('chatMatchNext').onclick = () => jumpTranscriptMatch(1);
$('chatSearch').addEventListener('click', event => {
  const button = event.target.closest('[data-chat-filter]');
  if (button) changeTranscriptFilter(button.dataset.chatFilter);
});
itemsEl.addEventListener('click', event => {
  const button = event.target.closest('[data-tool-group]');
  if (button && lastChat) {
    const key = button.dataset.toolGroup, open = chatTranscript.expanded;
    if (open.has(key)) open.delete(key); else open.add(key);
    renderChat(lastChat, chatStale);
  } else if (chatTranscript.query) paintTranscriptMatches();
});

for (const id of ['chatSearch', 'chatSearchToggle', 'chatQuery', 'chatMatchPrev', 'chatMatchNext', 'chatSearchClose']) {
  const el = $(id);
  for (const attr of ['title', 'aria-label', 'placeholder'])
    if (el.hasAttribute(attr)) el.setAttribute(attr, I18N.tr(el.getAttribute(attr)));
}
for (const button of $('chatSearch').querySelectorAll('[data-chat-filter]')) button.dataset.label = button.textContent = I18N.tr(button.textContent);
const transcriptFilters = $('chatSearch').querySelector('.chat-filter-chips');
transcriptFilters.setAttribute('aria-label', I18N.tr(transcriptFilters.getAttribute('aria-label')));
