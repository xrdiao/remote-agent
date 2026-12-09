/* ---------- composer ---------- */
const text = $('text');
let questionCompose = null;
const drafts = new Map(), draftMentions = new Map();
const dirtyDrafts = new Set();
const inputHistory = new Map(), chatInputCache = new Map(), sentInputCache = new Map();
let inputRecall = null;
function endInputRecall() {
  if (inputRecall) inputRecall.history.delete(inputRecall.key);
  inputRecall = null;
}
function chatInputKey(chat = lastChat) { return [currentComputer()?.id || '', viewSel, 'chat', chat?.thread || ''].join('|'); }
function rememberInputHistory(chat) {
  if (!chat) return;
  const key = chatInputKey(chat), rows = new Map(chatInputCache.get(key) || []);
  const sent = sentInputCache.get([currentComputer()?.id || '', currentApp, chat.thread || ''].join('|')) || [];
  const originals = new Map(sent.flatMap(row => row.ids.map(id => [id, row.text])));
  for (const it of chat.items || []) if (it.k === 'human' && it.t?.trim()) {
    const original = [it.i, ...(it.nativeIds || [])].find(id => originals.has(id));
    rows.delete(it.i); rows.set(it.i, original === undefined ? it.t : originals.get(original));
  }
  chatInputCache.set(key, [...rows].slice(-10));
}
const draftVersions = new Map();
let inputRevision = 0;
let draftEpoch = '';
let draftRevision = 0, draftAckRevision = 0, pendingDesktopDraft = null;
let activeDraft = '';
document.addEventListener('composer-state', updateComposerSendAvailability, true);
updateComposerSendAvailability();
function draftKey() { return [currentComputer()?.id || '', mode === 'terminal' ? currentTerminalId : viewSel, mode, ...(questionCompose?.sel === viewSel && mode === 'chat' ? [questionCompose.key] : [])].join('|'); }
function saveDraft() { if (activeDraft) { drafts.set(activeDraft, text.value); draftMentions.set(activeDraft, MN.mentions.slice()); } }
function restoreDraft() {
  endInputRecall(); clearTimeout(draftPushTimer); activeDraft = draftKey();
  pendingDesktopDraft = null;
  text.value = drafts.get(activeDraft) || ''; MN.mentions = draftMentions.get(activeDraft)?.slice() || [];
  draftRevision++; queueDraftSync();
  MN.value = text.value; mentionHide(); autosize();
}
function recordDraftEdit() {
  inputRevision++; draftRevision++; pendingDesktopDraft = null;
  dirtyDrafts.add(activeDraft);
  draftVersions.set(activeDraft, (draftVersions.get(activeDraft) || 0) + 1);
  autosize(); saveDraft();
  if (mode === 'terminal') updateTerminalControls();
}
function queueDraftSync() {
  clearTimeout(draftPushTimer);
  draftPushTimer = setTimeout(() => {
    if (!windowReady || questionCompose || composing || mode !== 'chat' || currentApp === 'fusion' || MN.mentions.length) return;
    send({ t: 'draft', ...(dirtyDrafts.has(activeDraft) ? { text: text.value } : {}), draftEpoch, revision: draftRevision });
  }, 400);
}
function receiveDraft(m) {
  if (mode !== 'chat' || questionCompose || m.sel !== viewSel || m.revision !== draftRevision) return;
  if (m.t === 'draftAck' && !m.ok && m.requestedEpoch === draftEpoch && m.draftEpoch !== draftEpoch) {
    draftEpoch = m.draftEpoch;
    draftRevision++;
    pendingDesktopDraft = null;
    queueDraftSync();
    return;
  }
  if (m.draftEpoch !== draftEpoch) return;
  if (m.t === 'draftAck') {
    if (m.ok && m.read) { draftAckRevision = m.revision; receiveDraft({ ...m, t: 'draft' }); }
    else if (m.ok && text.value === m.text) { draftAckRevision = m.revision; mirroredDraft = m.text; dirtyDrafts.delete(activeDraft); }
    return;
  }
  if ([...pendingSends.values()].some(sent => sent.draft === activeDraft && sent.revision !== inputRevision)) return;
  if (draftAckRevision !== draftRevision || MN.mentions.length) return;
  if (composing) { pendingDesktopDraft = m; return; }
  pendingDesktopDraft = null;
  if (text.value !== m.text) {
    const selection = [text.selectionStart, text.selectionEnd, text.selectionDirection];
    text.value = m.text;
    text.setSelectionRange(...selection); MN.value = m.text; autosize(); saveDraft();
  }
  mirroredDraft = m.text;
}
function autosize() {
  const oldHeight = text.offsetHeight;
  const field = text.parentElement, fieldHeight = field.style.height;
  // Measure without temporarily shrinking the composer and clamping the chat's scrollTop.
  field.style.height = field.offsetHeight + 'px';
  text.style.height = 'auto'; text.style.height = text.scrollHeight + 'px';
  field.style.height = fieldHeight;
  updateMathPrev(); updateComposeCompact();
  if (mode === 'chat' && text.offsetHeight !== oldHeight) noteChatLayoutChange();
  if (questionCompose?.sel === viewSel && document.body.classList.contains('kb')) fitViewport();
  document.dispatchEvent(new Event('composer-state'));
}
function recallInput(direction, input = text) {
  if (mode !== 'chat') return;
  const chat = input === text ? lastChat : chatBySel.get(chatCacheKey(viewSel));
  const key = chatInputKey(chat ?? null);
  let state = inputHistory.get(key);
  if (!state) {
    if (direction > 0) return;
    rememberInputHistory(chat);
    const rows = (chatInputCache.get(key) || []).map(([, value]) => value);
    if (!rows.length) return status('当前会话暂无已发送内容');
    state = { rows, index: rows.length, draft: input.value, mentions: MN.mentions.slice(), selection: [input.selectionStart, input.selectionEnd, input.selectionDirection] };
    inputHistory.set(key, state);
  }
  state.index = Math.max(0, Math.min(state.rows.length, state.index + direction));
  const atDraft = state.index === state.rows.length;
  input.value = atDraft ? state.draft : state.rows[state.index];
  MN.mentions = atDraft ? state.mentions.slice() : [];
  MN.value = input.value;
  if (atDraft) input.setSelectionRange(...state.selection);
  else input.setSelectionRange(input.value.length, input.value.length);
  // The synthetic input saves the recalled text without ending history browsing.
  inputRecall = null;
  mentionHide(input); input.dispatchEvent(new Event('input', { bubbles: true }));
  if (atDraft) inputHistory.delete(key);
  else inputRecall = { history: inputHistory, key };
}
$('inputPrev').onclick = () => recallInput(-1);
$('inputNext').onclick = () => recallInput(1);
let draftPushTimer = 0;
function editComposerInput(input, event) {
  endInputRecall();
  if (input !== text) {
    text.value = input.value;
    text.setSelectionRange(input.selectionStart, input.selectionEnd, input.selectionDirection);
  }
  syncMentions(input.value, event, input);
  recordDraftEdit();
  if (questionCompose) syncQuestionCardFromComposer();
  queueDraftSync();
  mentionUpdate(input);
}
// ---- "@" mentions (Devin): the relay drives Devin's own typeahead, so a mention ends up as a real chip ----
// Typing "@" (or "@file:ser") asks for the list; tapping a row puts "@label" into the text. When the message is
// sent, the relay types the text and, at each "@label", lets Devin's typeahead insert the chip.
const MN = { seq: 0, timer: 0, q: null, root: false, mentions: [], used: '', value: '', command: null };
let mentionInput = text;
function composerInput() { return ovToolInput() || text; }
function composerMentionBox(input) { return input === text ? $('mentionBox') : input.closest('.ov-card').querySelector('.ov-mentions'); }
function insertComposerText(value, input = composerInput(), start = input.selectionStart, end = input.selectionEnd) {
  input.setRangeText(value, start, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}
function mentionToken(input = composerInput()) {
  if (questionCompose || mode !== 'chat') return null;
  const caret = input.selectionStart ?? input.value.length;
  const value = input.value, head = value.slice(0, caret);
  const end = (() => { let i = caret; while (i < value.length && !/[\s@]/.test(value[i])) i++; return i; })();
  const service = usesServiceEntry(currentApp);
  if (service) {
    const m = /^\s*\/([^\s/@]*)$/.exec(head);
    if (m) return { start: caret - m[1].length - 1, caret, end, q: m[1], trigger: '/' };
  }
  if (!supportsCapability('fileReferences', agentFlag(currentApp, 'composer', 'localReferenceFallback'))) return null;
  if (agentFlag(currentApp, 'composer', 'nativeMentionContext')) {
    const m = /(^|\s)([@/])([^\s@]*)$/.exec(head);
    return m ? { start: caret - m[3].length - 1, caret, end, q: m[3], trigger: m[2] } : null;
  }
  const m = /(^|\s)@([^\s@]*)$/.exec(head);
  return m ? { start: caret - m[2].length - 1, caret, end, q: m[2], trigger: '@' } : null;
}
function mentionHide(input = text) {
  clearTimeout(MN.timer);
  MN.q = null;
  MN.parent = null;
  MN.command = null;
  MN.seq++;
  composerMentionBox(input).hidden = true;
  updateComposeCompact();
}
function mentionAsk(o, input = composerInput()) {
  if (input !== composerInput()) return;
  clearTimeout(MN.timer);
  mentionInput = input;
  MN.seq++;
  const token = mentionToken(input);
  MN.request = { sel: viewSel, revision: inputRevision, value: input.value, caret: input.selectionStart, seq: MN.seq };
  send({ t: 'mentionQuery', seq: MN.seq, trigger: token?.trigger || '@',
    text: input.value, start: token?.start ?? input.selectionStart, caret: input.selectionStart, ...o });
  const box = composerMentionBox(input);
  if (box.hidden) { box.innerHTML = '<div class="mnHint">加载中…</div>'; box.hidden = false; updateComposeCompact(); }
}
function mentionUpdate(input = composerInput()) {
  mentionInput = input;
  if (MN.command && !mentionRequestMatches(MN.command, input)) MN.command = null;
  const t = mentionToken(input);
  if (!t) return mentionHide(input);
  const queryKey = `${t.trigger || '@'}${t.q}|${t.start}|${t.caret}|${inputRevision}`;
  if (queryKey === MN.q) return;
  clearTimeout(MN.timer);
  MN.q = queryKey;
  MN.seq++;
  MN.timer = setTimeout(() => mentionAsk({ q: t.q }, input), agentFlag(currentApp, 'composer', 'nativeMentionContext') ? 150 : 220);
  if (agentFlag(currentApp, 'composer', 'nativeMentionContext') && !composerMentionBox(input).hidden) {
    const hint = composerMentionBox(input).querySelector('.mnHint');
    if (hint) hint.textContent = '搜索中…';
    else composerMentionBox(input).insertAdjacentHTML('afterbegin', '<div class="mnHint">搜索中…</div>');
  }
  if (composerMentionBox(input).hidden) { composerMentionBox(input).innerHTML = '<div class="mnHint">加载中…</div>'; composerMentionBox(input).hidden = false; updateComposeCompact(); }
}
$('mentionBox').addEventListener('pointerdown', e => { if (e.pointerType === 'mouse') e.preventDefault(); });
document.addEventListener('pointerdown', e => {
  if (!composerMentionBox(mentionInput)?.hidden && !e.target.closest('#mentionBox, #text, .ov-mentions, [data-ov-input]')) mentionHide(mentionInput);
}, { passive: true });
function onMentions(m) {
  const input = mentionInput;
  if (input !== composerInput()) return;
  if (m.sel !== viewSel || m.seq !== MN.seq) return;
  if (!mentionRequestMatches(MN.request, input)) return;
  const command = MN.command?.input === input && mentionRequestMatches(MN.command, input) ? MN.command : null;
  const t = mentionToken(input) || command?.token;
  if (!m.submenu && !t) return mentionHide(input);
  MN.parent = m.parent || null;
  const box = composerMentionBox(input);
  if (m.prefix) {
    // A category was chosen: the token becomes "@terminal:" and the list below is what that category offers.
    input.setRangeText(m.prefix, t.start, t.end, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    MN.q = m.prefix.slice(1);
    MN.used = MN.q;
  } else MN.used = m.q;
  MN.root = !!m.root;
  box.innerHTML = m.rows.length
    ? m.rows.map((r, i) => `<button class="mnRow${m.root ? ' cat' : ''}" data-mi="${i}"><b>${esc(r.label)}</b>${r.sub ? `<small>${esc(r.sub)}</small>` : ''}</button>`).join('')
    : '<div class="mnHint">没有匹配的结果</div>';
  box.hidden = false;
  box._rows = m.rows;
  box._request = MN.request;
  updateComposeCompact();
  if (command) {
    MN.command = null;
    if (!submitComposerCommand(input)) sendComposer();
  }
}
function mentionRequestMatches(request, input) {
  return request?.sel === viewSel && request.revision === inputRevision
    && request.value === input.value && request.caret === input.selectionStart;
}
function openClaudeGoal() {
  const selection = viewSel;
  openSheet('claude-goal', '<h3>Goal</h3>' + (lastChat?.nativeGoal?.condition
    ? `<p>${esc(lastChat.nativeGoal.condition)}</p>` : '')
    + '<textarea id="claudeGoalText" placeholder="目标"></textarea>'
    + '<button class="opt" id="claudeGoalRead">读取原生状态</button>'
    + '<button class="opt" id="claudeGoalSet">设置并执行</button>'
    + '<button class="opt" id="claudeGoalClear">清除</button>');
  function request(command) {
    if (selection !== viewSel || !agentFlag(currentApp, 'composer', 'refreshAfterRestore') || chatBusy || pendingComposerSend()
        || desktopAttachments.length || !composerUploadsReady()) return status('请等待当前 Claude 会话空闲并清空附件', false);
    closeSheet();
    submitComposerReceipt(command, 'idle', { goal: true });
  }
  $('claudeGoalRead').onclick = () => request('/goal');
  $('claudeGoalSet').onclick = () => {
    const objective = $('claudeGoalText').value.trim();
    if (objective) request('/goal ' + objective);
  };
  $('claudeGoalClear').onclick = () => request('/goal clear');
}
function submitGoalCommand(input) {
  if (mode !== 'chat' || !agentFlag(currentApp, 'composer', 'nativeMentionContext') || MN.mentions.length) return false;
  const goal = /^\s*\/goal(?:\s+([\s\S]+))?\s*$/i.exec(input.value);
  if (!goal) return false;
  mentionHide(input);
  openCodexGoal(goal[1]?.trim());
  return true;
}
function submitComposerCommand(input = text) {
  if (mode !== 'chat' || !agentFlag(currentApp, 'composer', 'nativeMentionContext') || MN.mentions.length) return false;
  if (submitGoalCommand(input)) return true;
  const match = /^\s*\/([^\s/]+)\s*$/.exec(input.value);
  if (!match) return false;
  const token = { start: 0, end: input.value.length, q: match[1], trigger: '/' };
  const box = composerMentionBox(input);
  if (mentionRequestMatches(box._request, input)) {
    const rows = box._rows.filter(row => row.section === 'commands');
    if (!rows.length) return false;
    if (rows.length === 1) selectComposerMention(rows[0], input, token);
    else { box.hidden = false; updateComposeCompact(); }
  } else {
    MN.command = { input, token, sel: viewSel, revision: inputRevision, value: input.value, caret: input.selectionStart };
    if (!mentionRequestMatches(MN.request, input) || MN.request.seq !== MN.seq)
      mentionAsk({ q: token.q, trigger: '/', start: 0, caret: input.value.length }, input);
  }
  return true;
}
function pickMention(e, input = composerInput()) {
  const b = e.target.closest('[data-mi]');
  const r = b && composerMentionBox(input)._rows?.[Number(b.dataset.mi)];
  return selectComposerMention(r, input);
}
function selectComposerMention(r, input, t = mentionToken(input)) {
  if (!r || (!t && !MN.parent)) return;
  if (usesServiceEntry(currentApp) && (t?.trigger === '/' || supportsCapability('fileReferences', agentFlag(currentApp, 'composer', 'serviceFileReferenceFallback')) && t?.trigger === '@')) {
    insertComposerText(r.label + (input.value[t.end] === ' ' ? '' : ' '), input, t.start, t.end);
    if (r.path) {
      MN.mentions.push({ token: r.label, label: r.label, path: r.path, at: t.start });
      MN.value = input.value;
    }
    mentionHide(input);
    return;
  }
  if (MN.root) return mentionAsk({ cat: r.label }, input);
  if (agentFlag(currentApp, 'composer', 'nativeCommandPicker') && r.section === 'commands' && r.key === 'goal') {
    if (t) {
      input.setRangeText('', t.start, t.end, 'end');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    mentionHide(input);
    return openCodexGoal();
  }
  if (agentFlag(currentApp, 'composer', 'nativeCommandPicker') && (r.key === 'context-action:pick-local-files' || (r.section === 'context-actions' && r.label === 'Files and folders'))) {
    return openCodexFilePicker(t, input);
  }
  const command = agentFlag(currentApp, 'composer', 'nativeCommandPicker') && (MN.parent || r.section === 'commands' || r.section === 'context-actions' || r.section === 'plugins' || r.section === 'apps');
  if (command) {
    if (t) input.setRangeText('', t.start, t.end, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const parent = MN.parent;
    mentionHide(input);
    MN.request = { sel: viewSel, revision: inputRevision, value: input.value, caret: input.selectionStart };
    send({
      t: 'codexPick', key: r.key, label: r.label, section: r.section || '',
      seq: MN.seq, text: input.value, start: input.selectionStart, caret: input.selectionStart,
      q: MN.used || '', parentKey: parent?.key || '', parentLabel: parent?.label || '', parentQ: parent?.q || MN.used || '',
    });

    return;
  }
  if (!t) return;
  const trigger = t.trigger || '@';
  const token = `${trigger}${r.label}`;
  input.setRangeText(token + (/\s/.test(input.value[t.end] || '') ? '' : ' '), t.start, t.end, 'end');
  // From a category ("@file:") the relay must type the file's name too, or Devin only lists its default entries.
  const q = MN.used.endsWith(':') && !r.label.startsWith(MN.used) ? MN.used + r.label : (MN.used || r.label.split(' ')[0]);
  MN.mentions.push({ token, q, label: r.label, sub: r.sub || '', key: r.key || '', section: r.section || '', trigger, at: t.start });
  MN.value = input.value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  mentionHide(input);
  input.focus();
}
$('mentionBox').addEventListener('click', e => pickMention(e, text));
// Mentions still present in the text, in the order they appear.
const mentionsFor = v => { const ms = takeMentions(v); return ms.length ? { mentions: ms } : {}; };
function matchedMentions(v) {
  const used = new Set(), list = [];
  for (const mention of MN.mentions) {
    let at = Number.isInteger(mention.at) && v.slice(mention.at, mention.at + mention.token.length) === mention.token ? mention.at : -1;
    if (at < 0 || used.has(at)) {
      at = v.indexOf(mention.token);
      while (at >= 0 && used.has(at)) at = v.indexOf(mention.token, at + 1);
    }
    if (at < 0 || used.has(at)) continue;
    used.add(at); list.push({ ...mention, at });
  }
  return list.sort((a, b) => a.at - b.at);
}
function takeMentions(v) { return matchedMentions(v).map(({ at, ...mention }) => mention); }
function syncMentions(v, event = null, input = text) {
  const old = MN.value, delta = v.length - old.length;
  if (old !== v && old) {
    let from = 0, oldEnd = old.length, newEnd = v.length;
    while (from < oldEnd && from < newEnd && old[from] === v[from]) from++;
    while (oldEnd > from && newEnd > from && old[oldEnd - 1] === v[newEnd - 1]) { oldEnd--; newEnd--; }
    if (event?.inputType?.startsWith('delete') && Number.isInteger(input.selectionStart)) {
      from = Math.min(input.selectionStart, old.length);
      oldEnd = Math.min(old.length, from + old.length - v.length);
    }
    MN.mentions = MN.mentions.filter(mention => {
      const end = mention.at + mention.token.length;
      if (end <= from) return true;
      if (mention.at >= oldEnd) { mention.at += delta; return true; }
      return false;
    });
  }
  MN.mentions = matchedMentions(v); MN.value = v;
}
function mirrorComposerSelection(input) {
  if (input !== text) text.setSelectionRange(input.selectionStart, input.selectionEnd, input.selectionDirection);
}
document.addEventListener('selectionchange', () => {
  const input = composerInput();
  if (document.activeElement === input) { mirrorComposerSelection(input); mentionUpdate(input); }
});
let chatBusy = false;
function devinActionState(name) {
  const profile = agentUi[currentApp]?.composer?.actionProfile;
  return profile && !chatStale && lastChat?.thread === viewSel.split('|').at(-1) ? lastChat[profile]?.[name] : null;
}

function composerActions() {
  const actions = { primary: { label: '发送', when: '' }, secondary: null };
  if (mode !== 'chat' || !chatBusy || questionCompose?.sel === viewSel) return actions;
  const policy = agentUi[currentApp]?.composer || {};
  const queue = { label: '排队', when: 'queue', confirm: '改为排队，等当前任务结束后再发送？' };
  const append = { label: '立即追加', when: 'now', confirm: '立即追加到当前任务？' };
  const profile = lastChat?.[policy.actionProfile];
  if (policy.actionProfile) {
    const canQueue = profile ? devinActionState('queue')?.available : supportsCapability('queue');
    const canSteer = profile ? devinActionState('steer')?.available : supportsCapability('steer');
    if (canQueue) {
      actions.primary = queue;
      if (canSteer) actions.secondary = append;
      else if (!(profile?.runtime === 'legacy-acp' && profile.provider === 'devin-cli') && devinActionState('queueNow')?.available)
        actions.secondary = { label: '立即发送', when: 'now', confirm: '现在发送这条消息？' };
    } else if (profile && canSteer) actions.primary = append;
    else actions.primary.reason = devinActionState('queue')?.reason || '正在核对当前会话的排队和追加能力，草稿已保留';
    return actions;
  }
  const follow = lastChat?.[policy.nativeFollow]?.follow;
  if (follow === 'queue' || follow === 'steer') {
    actions.primary = follow === 'queue' ? queue : append;
    actions.secondary = follow === 'queue' ? append : { ...queue, label: '改为排队' };
  } else {
    if ((lastChat?.raQueue || policy.queueOnBusy) && supportsCapability('queue')) actions.primary = queue;
    if (policy.append && lastChat?.[policy.append] && !chatStale)
      actions.secondary = { ...append, confirm: '请求原生追加？Claude 可能在下一轮处理。' };
  }
  return actions;
}
const codexComposerTurn = () => agentFlag(currentApp, 'composer', 'bindActiveTurn') && !chatStale && lastChat?.busy
  && lastChat.thread === viewSel.split('|').at(-1) ? lastChat.run?.id : undefined;
$('stop').onclick = async () => {
  const devinCancel = agentFlag(currentApp, 'composer', 'scopeCancellation') && devinActionState('cancel');
  // Stop stays available as in v538 unless the native profile explicitly reports it unavailable.
  if (devinCancel && !devinCancel.available) return status(devinCancel.reason || '当前 Devin 会话暂不能停止', false);
  const source = SourceRef.current('stop'), originalMode = mode;
  const devinTurnId = agentFlag(currentApp, 'composer', 'scopeCancellation') ? lastChat?.devinActions?.turnId : null;
  const expectedCodexTurnId = viewSel.split('|')[1] === 'backend' ? codexComposerTurn() : undefined;
  const codexTurnId = lastChat?.queued?.length ? expectedCodexTurnId : undefined;
  const question = codexTurnId ? '停止 Codex？\n仅停止本轮后，下一条排队消息将继续运行。'
    : '停止 Agent？\n它这一轮正在做的事会中断。';
  const choice = await ask(question,
    codexTurnId ? '停止并暂停队列' : '停止', true, codexTurnId ? '仅停止本轮' : '');
  if (!choice || mode !== originalMode || !source.isCurrent()) return;
  if (devinTurnId != null && lastChat?.devinActions?.turnId !== devinTurnId)
    return status('Devin 原生轮次已变化，请核对后再停止', false);
  const exact = choice === 'alternate';
  if (expectedCodexTurnId && codexComposerTurn() !== expectedCodexTurnId)
    return status('Codex 原生轮次已变化，请核对后再停止', false);
  if (send({ t: 'stop', sel: source.selection, ...(devinTurnId != null && { devinTurnId }),
    ...(expectedCodexTurnId && { expectedCodexTurnId }), ...(exact && { codexTurnId }) }) === false) return;
  status('正在停止…');
};
function updateSendMode() {
  for (const id of ['add', 'img', 'uploadDoc']) $(id).hidden = false;
  if (typeof updateVoiceButton === 'function') updateVoiceButton();
  const answering = mode === 'chat' && questionCompose?.sel === viewSel;
  const { primary, secondary } = composerActions();
  const label = answering ? '提交回答' : primary.label;
  if ($('send').textContent !== label) $('send').textContent = label;
  $('send').setAttribute('aria-label', I18N.tr(mode === 'terminal' ? '发送到终端' : label));
  $('sendNow').hidden = !secondary;
  if (secondary) $('sendNow').textContent = secondary.label;
  $('stop').title = devinActionState('cancel')?.reason || '停止生成';
  document.body.classList.toggle('sendSplit', !$('sendNow').hidden);
  updateComposeCompact();
  document.dispatchEvent(new Event('composer-state'));
}

/* One presentation controller owns explicit/question folding and landscape idle folding. */
let composeCompactTimer = 0, composerEngaged = false, composerPointerPending = false;
const composerCollapsed = { chat: false, terminal: false };
const portraitComposer = () => (mode === 'chat' || mode === 'terminal') && !document.body.classList.contains('land');
function questionComposerFocused() {
  const focused = document.activeElement;
  return focused?.matches('#qnBar input, #qnBar textarea, #qnBar select') && !focused.disabled;
}
function micHeld() { return $('mic')?.classList.contains('on') || (typeof voiceSession !== 'undefined' && !!voiceSession); }
function micPressing() { return $('mic')?.classList.contains('on') || (typeof voiceSession !== 'undefined' && !!voiceSession?.held); }
function composeIdleWanted() {
  const focused = document.activeElement;
  return (mode === 'chat' || mode === 'terminal') && focused !== text && !composerEngaged && !composing
    && (mode === 'terminal' ? $('termPasswordBox').hidden
      : !questionComposerFocused() && $('mentionBox').hidden && $('fusionWelcome').hidden
        && !document.getElementById('imageEditor')?.open && !micHeld());
}
function endComposerEditing() {
  composerEngaged = false;
  const focused = document.activeElement;
  if (focused === text || focused?.matches('#qnBar input, #qnBar textarea, #qnBar select, #termPassword')) focused.blur();
  updateComposeCompact();
}
function composerLayoutBusy() {
  return mode === 'chat' && (chatTouching || chatMomentum || chatScrolling || turnNavPointer?.dragging) || $('sheet').classList.contains('open');
}
// Only where vertical room is scarce, judged by the window's actual shape rather than the reported
// orientation (foldables disagree on what "portrait" means): a tall phone window keeps its tools,
// while foldable cover screens (~1.3–1.5 tall:wide), landscape phones, tablets and unfolded inners collapse.
const composeCompactAllowed = () => window.innerHeight / window.innerWidth < 1.6;
window.addEventListener('resize', () => updateComposeCompact());
function composeCompactWanted() {
  // Both callers have already checked composeIdleWanted().
  return composeCompactAllowed() && !text.value.trim() && (mode !== 'chat' || !$('attachments').children.length);
}
function setComposerPresentation(idle, compact) {
  const oldCompact = document.body.classList.contains('composeCompact');
  if (oldCompact === compact && document.body.classList.contains('composeIdle') === idle) return;
  const stick = mode === 'chat' && isFollowingBottom();
  const foot = document.querySelector('footer');
  const h0 = foot.offsetHeight;
  if (mode === 'chat' && idle && !stick && !atBottom()) {
    const style = getComputedStyle(text);
    const idleHeight = Math.max(parseFloat(style.minHeight), parseFloat(style.fontSize) * 2.9 + 12);
    const reduction = compact ? h0 : Math.max(0, text.offsetHeight - idleHeight);
    if (list.scrollHeight - list.scrollTop - list.clientHeight < reduction) return;
  }
  if (mode === 'chat') noteChatLayoutChange();
  document.body.classList.toggle('composeIdle', idle);
  document.body.classList.toggle('composeCompact', compact);
  const fold = $('composerFold');
  const label = I18N.tr(compact ? '展开输入框' : '收起输入框');
  fold.setAttribute('aria-expanded', String(!compact));
  fold.setAttribute('aria-label', label);
  fold.title = label;
  if (!idle) autosize();
  const h1 = foot.offsetHeight;
  if (stick) requestChatScroll();
  if (h0 !== h1 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    foot.animate([{ height: h0 + 'px', overflow: 'hidden' }, { height: h1 + 'px' }], { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
}
function setComposeCompact(on) { setComposerPresentation(on, on); }
function setComposerFold(on) {
  composerPointerPending = false;
  composerCollapsed[mode] = on;
  endComposerEditing();
  composerEngaged = true;
  updateComposeCompact();
}
$('composerFold').onclick = () => setComposerFold(!document.body.classList.contains('composeCompact'));
function updateComposeCompact() {
  if ((mode === 'chat' || mode === 'terminal') && (composerCollapsed[mode] || mode === 'chat' && questionComposerFocused())) {
    clearTimeout(composeCompactTimer); composeCompactTimer = 0;
    setComposerPresentation(false, true);
    return;
  }
  // Explicit/question folding is immediate and does not use the idle delay.
  if (document.body.classList.contains('composeCompact') && !document.body.classList.contains('composeIdle')) {
    if ((mode === 'chat' || mode === 'terminal') && composerPointerPending) return;
    clearTimeout(composeCompactTimer); composeCompactTimer = 0;
    setComposerPresentation(false, false);
  }
  if (composeIdleWanted()) {
    if (composerLayoutBusy()) return;
    const compact = !portraitComposer() && composeCompactWanted();
    if (document.body.classList.contains('composeIdle') && (!compact || document.body.classList.contains('composeCompact'))) {
      clearTimeout(composeCompactTimer); composeCompactTimer = 0;
      setComposerPresentation(true, compact);
      return;
    }
    if (composeCompactTimer) return;
    composeCompactTimer = setTimeout(() => {
      composeCompactTimer = 0;
      if (composeIdleWanted() && !composerLayoutBusy()) setComposerPresentation(true, !portraitComposer() && composeCompactWanted());
    }, 1500);
  } else {
    clearTimeout(composeCompactTimer); composeCompactTimer = 0;
    if (!micPressing()) setComposerPresentation(false, false);
  }
}
// Capture-phase so it runs before controls that re-appear under the same tap.
// Landscape keeps click-to-open folding; the next tap can focus the revealed field.
document.querySelector('.composerBox').addEventListener('click', e => {
  if (portraitComposer()) return;
  if (document.body.classList.contains('composeCompact')) {
    if (e.target.closest('button')) {
      composerCollapsed[mode] = true;
      return;
    }
    e.preventDefault(); e.stopPropagation();
    composerPointerPending = false;
    composerCollapsed[mode] = false;
    clearTimeout(composeCompactTimer); composeCompactTimer = 0;
    composerEngaged = true;
    setComposeCompact(false);
    return;
  }
}, true);
// A tap on the composer's own controls is still "using the composer": keep it engaged so the
// 1.5 s grace can't collapse it mid-interaction (file picker, attach/model sheet open).
// Tapping elsewhere disengages. While compact, don't re-evaluate here — expanding at
// pointerdown would move controls under the finger; the click handler above handles it.
document.addEventListener('pointerdown', e => {
  composerPointerPending = !!e.target.closest('footer, #qnBar');
  if (e.target.closest('#sheet, #shade, #imageEditor')) return;
  const inside = !!e.target.closest('footer') && !e.target.closest('#send, #sendNow');
  if (inside === composerEngaged) return;
  composerEngaged = inside;
  if (!document.body.classList.contains('composeCompact') && !e.target.closest('button')) updateComposeCompact();
}, true);
document.addEventListener('pointercancel', () => {
  if (!composerPointerPending) return;
  composerPointerPending = false;
  updateComposeCompact();
});
for (const event of ['pointerup', 'keyup']) $('mic').addEventListener(event, () => queueMicrotask(updateComposeCompact));
document.addEventListener('focusin', e => {
  if (mode === 'terminal' && e.target.id === 'termPassword') {
    composerCollapsed.terminal = false;
    composerEngaged = true;
    updateComposeCompact();
  }
  else if (e.target.matches('#qnBar input, #qnBar textarea, #qnBar select')) updateComposeCompact();
});
document.addEventListener('focusout', e => {
  if (e.target.matches('#qnBar input, #qnBar textarea, #qnBar select, #termPassword')) queueMicrotask(updateComposeCompact);
});
document.addEventListener('click', e => {
  composerPointerPending = false;
  if (e.target.closest('footer')) {
    if (!e.target.closest('#mic')) queueMicrotask(updateComposeCompact);
    return;
  }
  if (e.target.closest('#sheet, #shade, #imageEditor, #qnBar input, #qnBar textarea, #qnBar select')) return;
  if (mode === 'chat' && e.target.closest('[data-question-compose]')) return;
  endComposerEditing();
});
function submitComposerReceipt(v, when, extra = {}) {
  const activeCodexTurnId = codexComposerTurn();
  const expectedCodexTurnId = extra.expectedCodexTurnId ?? activeCodexTurnId;
  if (agentFlag(currentApp, 'composer', 'bindActiveTurn') && when === 'now' && activeCodexTurnId && expectedCodexTurnId !== activeCodexTurnId)
    return status('Codex 原生轮次已变化，草稿已保留', false);
  const receipt = sendReceipt(v);
  if (!receipt) return;
  if (mode === 'chat') { status('正在发送…'); pushEcho(receipt.requestId, v, when === 'queue' || (!when && chatBusy) ? 'queue' : 'chat'); }
  if (send({ t: 'send', text: v, submit: true, ...receipt, ...(when ? { when } : {}), ...mentionsFor(v), ...extra,
    ...(when === 'now' && expectedCodexTurnId && { expectedCodexTurnId }) }) === false) failPendingSend(receipt.requestId);
  if (mode === 'chat') jumpToLatest();
}
function composerUploadsReady() {
  if (pendingImageUploads()) { status('图片尚未上传完成；失败图片请重试或删除', false); return false; }
  if (pendingDocumentUploads()) { status('请等文件上传完成再发送', false); return false; }
  return true;
}
function sendComposer() {
  if ($('send').disabled) return;
  if (mode === 'terminal') return sendTerminalInput();
  cancelVoice();
  if (mode === 'chat' && questionCompose?.sel === viewSel) return submitQuestionCompose();
  if (mode === 'chat' && !composerUploadsReady()) return;
  const v = text.value;
  if (!v.trim() && !$('attachments').children.length) return;
  if (submitComposerCommand()) return;
  saveDraft();
  const { primary } = composerActions();
  if (primary.reason) return status(primary.reason, false);
  submitComposerReceipt(v, primary.when);
}
async function sendComposerNow() {
  if ($('sendNow').disabled) return;
  cancelVoice();
  if (!composerUploadsReady()) return;
  const v = text.value;
  if (!v.trim() && !$('attachments').children.length) return;
  if (submitGoalCommand(text)) return;
  saveDraft();
  const source = SourceRef.current('send'), originalMode = mode;
  const revision = inputRevision;
  const { secondary } = composerActions();
  if (!secondary) return;
  const expectedCodexTurnId = codexComposerTurn();
  if (!await ask(secondary.confirm, secondary.label, true)) return;
  if (mode !== originalMode || !source.isCurrent() || revision !== inputRevision || text.value !== v || !windowReady || !composerUploadsReady()) return;
  const after = composerActions().secondary;
  if (after?.when !== secondary.when || after?.label !== secondary.label
      || expectedCodexTurnId && codexComposerTurn() !== expectedCodexTurnId)
    return status('原生会话状态已变化，草稿已保留', false);
  submitComposerReceipt(v, secondary.when, secondary.when === 'now' && expectedCodexTurnId ? { expectedCodexTurnId } : {});
}
$('send').onclick = sendComposer;
$('sendNow').onclick = sendComposerNow;
$('insertNewline').addEventListener('pointerdown', e => e.preventDefault());
$('insertNewline').onclick = () => {
  insertComposerText('\n', text);
};
// Enter sends. Shift+Enter keeps a newline. Ignore Enter that is confirming an IME candidate.
// beforeinput's line-break event often has no shiftKey, so remember it from keydown.
let composing = false;
let shiftEnter = false;
function submitOnEnter(e) {
  if (shiftEnter || !questionEnterAllowed(e, composing)) return;
  e.preventDefault();
  sendComposer();
}
const composerInputHandlers = {
  input: e => editComposerInput(e.target, e),
  select: e => { mirrorComposerSelection(e.target); mentionUpdate(e.target); },
  focus: e => {
    mirrorComposerSelection(e.target);
    updateComposeCompact(); fitViewport();
    setTimeout(fitViewport, 60); setTimeout(fitViewport, 320);
  },
  blur: () => {
    if (pendingDesktopDraft) receiveDraft(pendingDesktopDraft);
    setTimeout(fitViewport, 60); updateComposeCompact();
  },
  compositionstart: () => { endInputRecall(); composing = true; updateComposeCompact(); },
  compositionend: e => {
    const input = e.target;
    setTimeout(() => {
      composing = false;
      if (input === composerInput() && input.value !== text.value) editComposerInput(input);
      updateComposeCompact(); queueDraftSync();
    }, 0);
  },
  keydown: e => {
    const input = e.target;
    if (mode === 'terminal' && e.key === 'Tab' && !e.isComposing && !composing) { e.preventDefault(); completeTerminalInput(); return; }
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) endInputRecall();
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (!e.altKey || e.isComposing || composing || e.keyCode === 229 || !composerMentionBox(input).hidden) return;
      if (e.ctrlKey || e.metaKey || e.shiftKey || input.selectionStart !== input.selectionEnd) return endInputRecall();
      if (mode !== 'chat' && mode !== 'terminal') return;
      e.preventDefault();
      const direction = e.key === 'ArrowUp' ? -1 : 1;
      if (mode === 'terminal') recallTerminalInput(direction);
      else recallInput(direction, input);
      return;
    }
    if (e.key !== 'Enter') return;
    shiftEnter = e.shiftKey; submitOnEnter(e);
  },
  keyup: e => { if (e.key === 'Enter') shiftEnter = false; },
  beforeinput: e => { if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') submitOnEnter(e); },
};
function composerInputEvent(e) {
  if (e.target !== text && e.target !== ovToolInput()) return;
  composerInputHandlers[e.type === 'focusin' ? 'focus' : e.type === 'focusout' ? 'blur' : e.type](e);
}
for (const event of Object.keys(composerInputHandlers)) text.addEventListener(event, composerInputEvent);
