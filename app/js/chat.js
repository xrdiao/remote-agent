/* ---------- chat view ---------- */
const list = $('list'), itemsEl = $('items');
const cache = new Map();
const openCodeTools = new Set();
$('cachedMore').onclick = () => loadOlderMessages();
itemsEl.addEventListener('click', async e => {
  const branch = e.target.closest('[data-claude-fork]');
  if (branch && agentFlag(currentApp, 'chat', 'openForkedThread')) {
    const sel = viewSel, id = lastChat?.thread;
    if (id && await ask('从这轮的原生消息分叉会话？', '分叉') && sel === viewSel && lastChat?.thread === id)
      send({ t: 'sessionManage', action: 'fork', id, sel, upToMessageId: branch.dataset.claudeFork });
    return;
  }
  const copy = e.target.closest('[data-copy-message]');
  if (copy) { await copyText(copy.closest('.msg').copyText, copy, false); return; }
  const fold = e.target.closest('[data-fold]');
  if (fold) {
    const turn = fold.dataset.fold, fromEnd = fold.classList.contains('endFold');
    scFold(turn);
    if (fromEnd) requestAnimationFrame(() => itemsEl.querySelector(`[data-i="${CSS.escape(turn)}"]`)?.scrollIntoView({ block: 'center' }));
    return;
  }
  const rv = e.target.closest('[data-revert]');
  if (rv) {
    if (!await ask('回退到这条消息？之后的对话和文件改动会被撤销。', '回退')) return;
    send({ t: 'revert', i: rv.dataset.revert });
    return;
  }
  const tr = e.target.closest('[data-ttoggle]');
  if (tr && !e.target.closest('[data-file]')) {
    noteChatLayoutChange();
    const box = tr.closest('.toolrow');
    box.classList.add('anim');
    box.classList.toggle('open');
    const children = box.querySelector(':scope > .taskChildren');
    if (children) children.hidden = !box.classList.contains('open');
    if (agentFlag(currentApp, 'chat', 'lazyToolDetails') && tr.dataset.lazy) {
      const open = box.classList.contains('open');
      if (open) openCodeTools.add(box.dataset.i);
      else openCodeTools.delete(box.dataset.i);
      send({ t: 'toolDetails', sel: viewSel, i: box.dataset.i, open });
    }
    const chev = tr.querySelector('.chev');
    if (chev) chev.textContent = box.classList.contains('open') ? '▾' : '▸';
    const hit = box.dataset.readOnly ? null : cache.get(box.dataset.i);
    if (hit && box.classList.contains('open')) { hit.refresh = true; hit.key = null; queueChatRender(); }
    if (isFollowingBottom()) requestChatScroll();
    return;
  }
  const b = e.target.closest('[data-think]');
  if (!b) return;
  const box = b.closest('.thinking');
  const body = box?.querySelector('.thb');
  const next = !box.classList.contains('open');
  noteChatLayoutChange();
  thinkingPref.set(viewSel + '|' + b.dataset.think, next);
  box.classList.toggle('open', next);
  b.querySelector('.tha').textContent = next ? '收起' : '展开';
  if (body) body.hidden = !next;
  const hit = box.dataset.readOnly ? null : cache.get(box.dataset.i);
  if (hit && next) { hit.refresh = true; hit.key = null; queueChatRender(); }
  // Devin thoughts beyond the payload budget arrive title-only; fetch the body on first open.
  if (next && !box.dataset.readOnly && b.dataset.more && !thoughtFull.has(b.dataset.think)) {
    requestThought(b.dataset.think);
  }
});
/* Native interactions share controls, draft ownership and submission feedback. */
const nativeCardStates = new Map();
let nativeFormInstance = 0;
const nativeChoiceGroup = (instance, field) => `ra-native-${instance}-${field}`;
const nativeCardKey = (scope, id) => JSON.stringify([...scope, id]);
const nativeCardHtml = (id, body, responseState, readOnly = false) => `<section class="qnRequest native-interaction" data-native-card="${esc(id)}"${responseState ? ` data-native-response="${esc(responseState)}"` : ''}><fieldset data-native-controls aria-label="${I18N.tr('原生交互')}"${readOnly ? ' data-native-readonly disabled' : ''}>${body}</fieldset><div class="qnHint" data-native-status role="status"></div></section>`;
function nativeCardInputs(card) { return [...card.querySelectorAll('input, select, textarea')]; }
function nativeInputKey(input) {
  const choice = input.type === 'radio' || input.type === 'checkbox';
  const field = input.dataset.nativeField ?? input.dataset.field ?? input.dataset.opencodeCustom ?? input.dataset.qi;
  return JSON.stringify([input.type, field, input.dataset.oi, choice ? input.value : null]);
}
function nativeCardState(card) {
  const key = card.nativeKey;
  if (!nativeCardStates.has(key)) nativeCardStates.set(key, {});
  return nativeCardStates.get(key);
}
function readNativeInput(input) {
  if (input.type === 'radio' || input.type === 'checkbox') return input.checked;
  if (input.multiple) return [...input.selectedOptions].map(option => option.value);
  return input.value;
}
function writeNativeInput(input, value) {
  if (input.type === 'radio' || input.type === 'checkbox') input.checked = value;
  else if (input.multiple) [...input.options].forEach(option => { option.selected = value.includes(option.value); });
  else if (input.tagName !== 'SELECT' || [...input.options].some(option => option.value === value)) input.value = value;
}
function captureNativeCard(card, input) {
  const state = nativeCardState(card);
  state.draft ||= new Map();
  for (const field of nativeCardInputs(card)) {
    if (field === input || input.type === 'radio' && field.type === 'radio' && field.dataset.nativeField === input.dataset.nativeField)
      state.draft.set(nativeInputKey(field), readNativeInput(field));
  }
  for (const mirror of document.querySelectorAll('[data-native-card]'))
    if (mirror !== card && mirror.nativeKey === card.nativeKey) restoreNativeCard(mirror, state);
}
function restoreNativeCard(card, state) {
  for (const input of nativeCardInputs(card)) {
    const key = nativeInputKey(input);
    if (state?.draft?.has(key)) writeNativeInput(input, state.draft.get(key));
  }
  paintNativeCardStatus(card, state);
}
function nativeCardLocked(state) { return ['pending', 'sent', 'unknown'].includes(state?.status); }
function paintNativeCardStatus(card, state) {
  const feedback = card.querySelector('[data-native-status]');
  const controls = card.querySelector('[data-native-controls]');
  if (card.dataset.nativeResponse === 'submitted') state = { status: 'sent', message: I18N.tr('已提交，等待原生确认') };
  if (card.dataset.nativeResponse === 'unknown') state = { status: 'unknown', message: I18N.tr('回答结果未确认，请核对原生问题') };
  controls.disabled = controls.hasAttribute('data-native-readonly') || nativeCardLocked(state);
  controls.setAttribute('aria-busy', String(state?.status === 'pending'));
  feedback.dataset.status = state?.status || '';
  feedback.textContent = state?.message || '';
}
function bindNativeCards(root, scope, focus) {
  for (const card of root.querySelectorAll('[data-native-card]')) {
    const key = card.nativeKey = nativeCardKey(scope, card.dataset.nativeCard);
    restoreNativeCard(card, nativeCardStates.get(key));
    card.oninput = card.onchange = event => {
      const input = event.target;
      if (!input.matches('input, select, textarea') || input.hasAttribute('data-list-option')) return;
      if (input.type === 'radio' && input.hasAttribute('data-question-option') && input.checked) {
        const custom = input.closest('[data-field]').querySelector('[data-question-custom]');
        if (custom?.value) {
          custom.value = '';
          captureNativeCard(card, custom);
          if (root === $('qnBar')) syncQuestionComposerFromCard(custom);
        }
      }
      captureNativeCard(card, input);
      if (root === $('qnBar')) syncQuestionComposerFromCard(input);
    };
    card.addEventListener('compositionstart', beginNativeQuestionComposition);
    card.addEventListener('compositionend', endNativeQuestionComposition);
    card.onkeydown = event => {
      if (event.key !== 'Enter' || !questionEnterAllowed(event, card.questionComposing) || !event.target.matches('input:not([type=radio]):not([type=checkbox])')) return;
      const submit = event.target.closest('.qnFree')?.querySelector('[data-question-enter]')
        || card.querySelector('[data-question-role="submit"]');
      if (submit) {
        event.preventDefault();
        if (!submit.matches(':disabled')) submit.click();
      }
    };
    const details = card.querySelector('.qnDetails');
    if (details) {
      const state = nativeCardStates.get(key);
      if (state?.expanded != null) details.open = state.expanded;
      details.ontoggle = () => { if (details.isConnected) nativeCardState(card).expanded = details.open; };
    }
    if (focus?.key === key && !nativeCardLocked(nativeCardStates.get(key))) {
      const input = nativeCardInputs(card).find(field => nativeInputKey(field) === focus.field);
      if (input) {
        input.focus({ preventScroll: true });
        if (focus.start != null) input.setSelectionRange(focus.start, focus.end, focus.direction);
      }
    }
  }
}
function beginNativeQuestionComposition() {
  clearTimeout(this.questionCompositionTimer);
  this.questionComposing = true;
}
function endNativeQuestionComposition() {
  // Keep the guard through the final key event when compositionend comes first.
  this.questionCompositionTimer = setTimeout(() => { this.questionComposing = false; }, 0);
}
function questionEnterAllowed(event, composing) {
  return !event.shiftKey && !event.isComposing && !composing && event.keyCode !== 229;
}
function nativeCardFocus(root) {
  const input = document.activeElement;
  if (!input || !root.contains(input) || !input.matches('input, select, textarea')) return null;
  const card = input.closest('[data-native-card]');
  if (!card?.nativeKey) return null;
  return { key: card.nativeKey, field: nativeInputKey(input), start: input.selectionStart,
    end: input.selectionEnd, direction: input.selectionDirection };
}
function nativeCardFeedback(key, status, message) {
  const state = nativeCardStates.get(key) || {};
  Object.assign(state, { status, message: I18N.tr(message) });
  nativeCardStates.set(key, state);
  for (const card of document.querySelectorAll('[data-native-card]'))
    if (card.nativeKey === key) paintNativeCardStatus(card, state);
  if (typeof questionCompose !== 'undefined' && questionCompose?.key === key) updateComposerSendAvailability();
}
function syncNativeCards(scope, active) {
  const prefix = JSON.stringify(scope).slice(0, -1) + ',';
  for (const key of nativeCardStates.keys())
    if (key.startsWith(prefix) && !active.has(key)) nativeCardStates.delete(key);
}
function nativeActionHtml(label, attributes, { disabled = false, primary = false, type = 'button' } = {}) {
  return `<button type="${type}" class="msg-action${primary ? ' primary' : ''}" ${attributes}${disabled ? ' disabled' : ''}>${esc(label)}</button>`;
}
function nativePermissionKey(item) {
  if (!item.b?.length || item.actions?.length !== item.b.length) return '';
  if (item.approvalId) return 'approval-item:' + item.approvalId;
  return item.i?.startsWith('permission:') ? item.i : '';
}
function permissionCardHtml(id, title, detail, actions) {
  return nativeCardHtml(id, `<div class="qnQ ovRaw">${esc(title)}</div>`
    + (detail ? `<div class="qnHint ovRaw">${esc(detail)}</div>` : '') + `<div class="btns qnAct">${actions}</div>`);
}
const questionRoleLabels = { submit: '提交', skip: '跳过', decline: '拒绝', cancel: '取消' };
const legacyQuestionRoles = { Send: 'submit', Submit: 'submit', accept: 'submit', Skip: 'skip',
  decline: 'decline', reject: 'decline', cancel: 'cancel', 发送: 'submit', 提交: 'submit', 跳过: 'skip', 拒绝: 'decline', 取消: 'cancel' };

// Older relays used ID prefixes and exposed native choices as buttons.
function nativeRequestContract(request) {
  const kind = request.kind ?? (/^(approval:|devin-permission:)/.test(request.id) ? 'approval' : 'question');
  const legacyAsync = !request.buttons?.some(button => button.role) && /^(async:|async-message:)/.test(request.id);
  const choices = [];
  const actions = (request.buttons || []).flatMap((button, n) => {
    const index = button.n ?? n;
    const legacyLabel = button.action ?? button.label;
    const knownRole = Object.hasOwn(legacyQuestionRoles, legacyLabel) ? legacyQuestionRoles[legacyLabel] : undefined;
    const role = button.role ?? (kind !== 'question' ? undefined : legacyAsync
      ? legacyAsyncQuestionRole(request, button.label, n) : knownRole);
    if (legacyAsync && !role) {
      choices.push({ label: button.label, value: button.label, description: button.description, legacyAction: index });
      return [];
    }
    return [{ ...button, n: index, role }];
  });
  const fields = [];
  for (const [n, field] of (request.fields || []).entries()) {
    if (legacyAsync && field.label === '其他回答' && fields.at(-1)?.options && fields.at(-1).legacyCustomN == null && !field.options) {
      Object.assign(fields.at(-1), { allowCustom: true, legacyCustomN: n });
      continue;
    }
    fields.push({ ...field, n: field.n ?? n,
      required: field.required ?? legacyAsync,
      ...(legacyAsync && n === 0 && request.fields.length === 1 && choices.length && {
        options: choices, allowCustom: !field.options,
      }),
    });
  }
  return { kind, fields, actions, submitOnly: request.submitOnly ?? (legacyAsync || request.id.startsWith('devin-elicitation:')) };
}

function legacyAsyncQuestionRole(request, label, n) {
  const role = label === 'Send' ? 'submit' : label === 'Skip' && request.id.startsWith('async:') ? 'skip' : undefined;
  // Old async rows had no action IDs. Protocol actions followed any same-label choices.
  return role && request.buttons.findLastIndex(button => button.label === label) === n ? role : undefined;
}
function questionOptionHtml({ label, value, description }, type, attrs, checked, legacyAction) {
  return '<label class="native-question-option ovRaw"><input type="' + type + '" ' + attrs
    + ' value="' + esc(value) + '"' + (checked ? ' checked' : '')
    + (legacyAction != null ? ' data-legacy-action="' + legacyAction + '"' : '') + '>'
    + '<span>' + esc(label) + (description ? '<small>' + esc(description) + '</small>' : '') + '</span></label>';
}
function questionFieldset(field, attrs, body) {
  return '<fieldset class="question-field" ' + attrs + '><legend class="ovRaw">' + esc(field.label || I18N.tr('回答'))
    + '</legend>' + (field.description ? '<div class="qnHint ovRaw">' + esc(field.description) + '</div>' : '') + body + '</fieldset>';
}
function questionFieldHtml(field, instance, { openCode = false, remote = false, requestId } = {}) {
  const { n, multiple, required, allowCustom, type } = field;
  const attrs = 'data-field="' + n + '" data-multiple="' + !!multiple + '" data-required="' + !!required + '" data-question-type="' + esc(type || 'text') + '"'
    + (requestId ? ' data-request="' + esc(requestId) + '"' : '') + (openCode ? ' data-opencode-answer' : '')
    + (field.legacyCustomN != null ? ' data-legacy-custom-n="' + field.legacyCustomN + '"' : '')
    + ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern', 'format']
      .flatMap(key => field[key] == null ? [] : [' data-' + key.toLowerCase() + '="' + esc(field[key]) + '"']).join('');
  const fieldName = 'data-native-field="' + n + '"';
  const options = field.options?.length || openCode ? field.options || [] : (type === 'boolean' ? [{ value: 'true', label: '是' }, { value: 'false', label: '否' }] : null);
  const customValue = options && !multiple && allowCustom && !options.some(option => String(option.value) === String(field.value)) ? field.value : '';
  let controls;
  if (options) {
    const choices = options.filter(option => option.value !== '');
    if (!required && !multiple) choices.push({ value: '', label: I18N.tr('不选择') });
    const name = 'name="' + nativeChoiceGroup(instance, n) + '" ' + fieldName + ' data-question-option';
    controls = choices.map(option => questionOptionHtml(option, multiple ? 'checkbox' : 'radio', name,
      multiple ? (Array.isArray(field.value) ? field.value : []).some(value => String(value) === String(option.value))
        : String(customValue ? '' : field.value ?? '') === String(option.value), option.legacyAction)).join('');
    if (allowCustom) {
      const label = I18N.tr('其他回答');
      controls += '<div class="qnFree"><input ' + fieldName + ' data-question-custom' + (openCode ? ' data-opencode-custom="' + n + '"' : '')
        + ' placeholder="' + esc(label) + '" aria-label="' + esc(label) + '" value="' + esc(customValue ?? '') + '"'
        + (remote ? ' maxlength="256"' : '') + ' enterkeyhint="done"></div>';
    }
  } else {
    const inputType = type === 'password' ? 'password' : ['integer', 'number'].includes(type) ? 'number'
      : field.format === 'email' ? 'email' : field.format === 'date' ? 'date' : 'text';
    controls = '<div class="qnFree"><input ' + fieldName + ' data-question-value type="' + inputType
      + '" aria-label="' + esc(field.label || I18N.tr('回答')) + '" value="' + esc(field.value ?? '') + '"'
      + (required ? ' aria-required="true"' : '') + (inputType === 'number' ? ' step="' + (type === 'integer' ? '1' : 'any') + '"' : '')
      + (field.minimum != null ? ' min="' + esc(field.minimum) + '"' : '') + (field.maximum != null ? ' max="' + esc(field.maximum) + '"' : '')
      + (type === 'password' ? ' autocomplete="off"' : '') + ' enterkeyhint="done"></div>';
  }
  return questionFieldset(field, attrs, controls);
}
function questionActionHtml(button, attrs, { type = 'button' } = {}) {
  const { role } = button;
  return nativeActionHtml(I18N.tr(questionRoleLabels[role] || button.label || button.action || role),
    attrs + (role ? ' data-question-role="' + esc(role) + '"' : '') + (button.selected == null ? '' : ' aria-pressed="' + !!button.selected + '"'),
    { primary: role === 'submit' || PRIMARY.test(button.label || ''), disabled: button.disabled, type });
}
function nativeRequestHtml(request, actionAttrs, { expanded = false, composer = false } = {}) {
  const { kind, fields, actions } = nativeRequestContract(request);
  const instance = ++nativeFormInstance;
  const labels = new Set(fields.map(field => field.label?.trim()));
  const text = String(request.text || '');
  const questionText = fields.map(field => field.label).join('\n');
  const [heading, ...lines] = (kind === 'question' && text.trim() === questionText.trim() ? '' : text).split('\n').map(line => line.trim())
    .filter(line => line && (kind !== 'question' || !labels.has(line)));
  const remaining = lines.join('\n');
  const shortcut = composer && questionComposerField(request)
    ? nativeActionHtml(I18N.tr('在输入框回答'), 'data-question-compose="' + esc(request.id) + '"') : '';
  return nativeCardHtml('request:' + request.id, (heading ? '<div class="qnQ ovRaw">' + esc(heading) + '</div>' : '')
    + (remaining ? '<details class="qnDetails" data-question="' + esc(request.id) + '"' + (expanded ? ' open' : '') + '><summary>'
      + I18N.tr('展开问题详情') + '</summary>' + esc(remaining) + '</details>' : '')
    + fields.map(field => questionFieldHtml(field, instance, { requestId: request.id })).join('') + shortcut
    + '<div class="btns qnAct">' + actions.map(button => questionActionHtml(button, actionAttrs(button.n))).join('') + '</div>',
    request.responseState);
}
function readQuestionField(field) {
  const multiple = field.dataset.multiple === 'true';
  const checked = [...field.querySelectorAll('[data-question-option]:checked')];
  const custom = field.querySelector('[data-question-custom]')?.value.trim();
  const input = field.querySelector('[data-question-value]');
  const n = Number(field.dataset.field);
  const value = input ? input.value : multiple
    ? [...new Set([...checked.map(option => option.value), ...(custom ? [custom] : [])])] : custom || checked[0]?.value || '';
  return { n, value, custom, legacyAction: !custom ? checked[0]?.dataset.legacyAction : undefined, badInput: input?.validity.badInput };
}
function validateQuestionField(field, { value, badInput }) {
  const { required, questionType, minlength, maxlength, minimum, maximum, minitems, maxitems, pattern, format } = field.dataset;
  const label = field.querySelector('legend').textContent;
  const missing = value === '' || Array.isArray(value) && !value.length;
  if (badInput) return label + ' 的数值格式不正确';
  if (missing) return required === 'true' ? '请完成必填项：' + label : '';
  if (Array.isArray(value)) {
    if (value.length < (minitems ?? 0) || value.length > (maxitems ?? Infinity)) return label + ' 的选项数量不符合要求';
  } else if (['number', 'integer'].includes(questionType)) {
    const number = Number(value);
    if (!value.trim() || !(questionType === 'integer' ? Number.isInteger(number) : Number.isFinite(number)))
      return label + ' 的数值格式不正确';
    if (number < (minimum ?? -Infinity) || number > (maximum ?? Infinity)) return label + ' 的数值超出允许范围';
  } else {
    if ([...value].length < (minlength ?? 0) || [...value].length > (maxlength ?? Infinity)) return label + ' 的文本长度不符合要求';
    if (pattern != null && !new RegExp(pattern, 'u').test(value) || format === 'email' && !/^[^\s@]+@[^\s@]+$/u.test(value))
      return label + ' 的文本格式不符合要求';
  }
  return '';
}
function questionRequestFields(card) {
  const answers = [];
  for (const field of card.querySelectorAll('.question-field[data-field]')) {
    const answer = readQuestionField(field);
    const error = validateQuestionField(field, answer);
    if (error) {
      nativeCardFeedback(card.nativeKey, 'error', error);
      (field.querySelector('[data-question-value], [data-question-option], [data-question-custom]'))?.focus();
      return null;
    }
    answers.push(answer);
  }
  return answers;
}
function questionRequestAction(card, request, n) {
  const action = nativeRequestContract(request).actions.find(button => button.n === n);
  if (!action || action.disabled || card.questionComposing || ['submitted', 'unknown'].includes(card.dataset.nativeResponse)
      || nativeCardLocked(nativeCardStates.get(card.nativeKey))) return null;
  const fields = action.role === 'submit' ? questionRequestFields(card) : [];
  if (!fields) return null;
  const legacyAction = fields.find(field => field.legacyAction != null)?.legacyAction;
  return {
    id: request.id, n: legacyAction == null ? n : Number(legacyAction),
    fields: fields.flatMap(({ n, value, custom }) => {
      const index = card.querySelector('.question-field[data-field="' + n + '"]')?.dataset.legacyCustomN;
      return index == null ? [{ n, value }] : [{ n, value: custom ? '' : value }, { n: Number(index), value: custom || '' }];
    }),
    ...(request.clientRequestId && { clientRequestId: request.clientRequestId }),
  };
}
function questionComposerField(request) {
  const { kind, fields, actions } = nativeRequestContract(request);
  const [field] = fields;
  return kind === 'question' && fields.length === 1 && field.type === 'text' && (!field.options?.length || field.allowCustom)
    && !['submitted', 'unknown'].includes(request.responseState) && actions.some(button => button.role === 'submit' && !button.disabled) ? field : null;
}
function listQuestionHtml(qs, actionAttrs, { pager = !!qs.devin } = {}) {
  const page = qs.pager, instance = ++nativeFormInstance;
  const button = (role, part = role, disabled = false, extra = '') => questionActionHtml({ role, label: role, disabled }, actionAttrs(part) + extra);
  return nativeCardHtml(listQuestionKey(qs),
    (pager && page && (page.total > 1 || qs.canPrev || qs.canNext) ? '<div class="qnPg">' + button('‹', 'prev', !qs.canPrev) + button('›', 'next', !qs.canNext) + '</div>' : '')
    + qs.list.map((question, qi) => questionFieldset({ label: question.text, description: question.description }, 'data-list-field',
      question.options.map((option, oi) => {
        const attrs = actionAttrs('option', qi, oi, option.free);
        return option.free
          ? '<div class="qnFree"><input data-qi="' + qi + '" data-oi="' + oi + '" placeholder="其他回答" aria-label="其他回答" value="' + esc(option.value ?? '') + '" enterkeyhint="done">'
            + nativeActionHtml(I18N.tr('填入'), attrs + ' data-question-enter') + '</div>'
          : questionOptionHtml({ label: option.label, value: option.value ?? option.id ?? oi, description: option.description ?? option.desc },
            question.multi ? 'checkbox' : 'radio', attrs + ' data-list-option name="' + nativeChoiceGroup(instance, qi) + '" data-native-field="' + qi + '"', option.sel);
      }).join('') + (qs.canText && qi === 0
        ? '<div class="qnFree"><input data-qtext placeholder="其他回答" aria-label="其他回答" enterkeyhint="done">'
          + button('回答', 'text', false, ' data-question-enter') + '</div>' : ''))).join('')
    + '<div class="btns qnAct">' + (qs.canSkip ? button('skip') : '') + ((qs.hasSubmit ?? !qs.devin) ? button('submit', 'submit', !qs.canSubmit) : '') + '</div>');
}
function listQuestionAction(control) {
  const card = control.closest('[data-native-card]');
  const { part, qi, oi } = control.dataset;
  const field = part === 'text' || control.hasAttribute('data-question-enter') ? control.previousElementSibling : null;
  if (card.questionComposing || (field && !field.value.trim())) return null;
  return { part, qi: Number(qi), oi: Number(oi), ...(field && { text: field.value }) };
}
function listQuestionKey(qs) {
  return 'list:' + JSON.stringify(qs.id ? [qs.id] : [qs.textKey || '', qs.pager?.cur ?? 0, qs.list.map(question => question.text)]);
}
function openCodeQuestionHtml(it, { remote = false, readOnly = false } = {}) {
  const id = remote ? 'remoteQuestion:' : 'form:';
  const instance = ++nativeFormInstance;
  const fields = it.fields ?? (it.questions || []).map(question => ({
    label: question.question, description: question.header === question.question ? '' : question.header,
    required: true, multiple: question.multiple, allowCustom: question.custom !== false,
    options: (question.options || []).map(entry => typeof entry === 'string' ? { label: entry, value: entry }
      : { ...entry, value: entry.value ?? entry.label }),
  }));
  const buttons = it.buttons ?? [{ role: 'submit' }, ...(!remote ? [{ role: 'decline' }] : [])];
  return nativeCardHtml(id + it.requestID, '<form data-opencode-question="' + esc(it.requestID) + '" novalidate'
    + (remote ? ' data-remote-question' : '') + (readOnly ? ' data-question-readonly' : '') + '>'
    + (it.text ? '<div class="qnQ ovRaw">' + esc(it.text) + '</div>' : '')
    + fields.map((field, n) => questionFieldHtml({ ...field, n: field.n ?? n }, instance, { remote, openCode: true })).join('')
    + (readOnly ? '' : '<div class="btns qnAct">' + buttons.map(button =>
      questionActionHtml(button, button.role === 'decline' ? 'name="reject" value="1"' : '', { type: 'submit' })).join('') + '</div>')
    + '</form>', it.responseState, readOnly);
}
function openCodeQuestionAction(event, form) {
  if (form.hasAttribute('data-question-readonly')) return null;
  const card = form.closest('[data-native-card]');
  if (card.questionComposing || ['submitted', 'unknown'].includes(card.dataset.nativeResponse)
      || nativeCardLocked(nativeCardStates.get(card.nativeKey))) return null;
  const role = event.submitter?.dataset.questionRole || 'submit';
  if (!form.querySelector('[data-question-role="' + role + '"]:not(:disabled)')) return null;
  const reject = role === 'decline';
  const fields = reject ? [] : questionRequestFields(card);
  if (!fields) return null;
  const answers = fields.map(({ value }) => Array.isArray(value) ? value : value === '' ? [] : [value]);
  return { id: form.dataset.opencodeQuestion, reject, answers };
}

function submitNativeCommand(submissions, key, command, reference, pendingText, onUnsent, requestId = crypto.randomUUID()) {
  const operationId = crypto.randomUUID();
  submissions.set(requestId, { ...reference, key, operationId });
  nativeCardFeedback(key, 'pending', pendingText);
  try {
    if (send({ ...command, requestId, operationId })) return;
  } catch {}
  onUnsent({ requestId, ok: false, error: '连接已断开，操作未发送' });
}
function takeNativeSubmission(submissions, message, fields = []) {
  const pending = submissions.get(message.requestId);
  if (!pending || fields.some(field => message[field] != null && message[field] !== pending[field])) return null;
  submissions.delete(message.requestId);
  desktopOperations.remove(pending.operationId);
  return pending;
}

const openCodeQuestionSubmissions = new Map();
function finishOpenCodeQuestion(message) {
  const pending = takeNativeSubmission(openCodeQuestionSubmissions, message, ['id']);
  if (pending && nativeCardStates.has(pending.key)) nativeCardFeedback(pending.key, message.unknown ? 'unknown' : message.ok ? 'sent' : 'error',
    message.error || (message.unknown ? '回答结果未确认，请核对原生问题' : message.ok ? '已提交，等待原生确认' : '回答提交失败'));
}
function submitOpenCodeQuestion(e) {
  const form = e.target.closest('[data-opencode-question]');
  if (!form || form.closest('[data-fusion-native-card]')) return;
  e.preventDefault();
  const id = form.dataset.opencodeQuestion, card = form.closest('[data-native-card]');
  if (chatStale || !authed || !windowReady || selectedConversation.navigation || card.nativeKey !== nativeCardKey(questionScope(), 'form:' + id)
      || !qnState?.nativeItems?.some(item => item.requestID === id))
    return status('当前会话尚未就绪', false);
  const action = openCodeQuestionAction(e, form);
  if (!action) return;
  submitNativeCommand(openCodeQuestionSubmissions, card.nativeKey, { t: 'opencodeQuestion', ...action }, { id },
    '正在提交回答…', message => finishOpenCodeQuestion({ ...message, error: '连接已断开，回答未发送' }));
}
$('qnBar').addEventListener('submit', submitOpenCodeQuestion);
const thoughtFull = new Map();
function setThought(id, text) {
  thoughtFull.set(id, text);
  const hit = cache.get(id);
  if (hit) {
    hit.key = null;
    if (thinkingPref.get(viewSel + '|' + id) === true) hit.refresh = true;
    queueChatRender();
  }
}
function requestThought(id) {
  if (thoughtFull.has(id)) return;
  if (send({ t: 'thought', i: id }) === false) return status('连接已断开，思考未加载，请重试', false);
  setThought(id, undefined);
}
const thoughtObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.target.isConnected) { thoughtObserver.unobserve(entry.target); continue; }
    if (!entry.isIntersecting || !entry.target.classList.contains('open')) continue;
    thoughtObserver.unobserve(entry.target);
    requestThought(entry.target.querySelector('[data-think]').dataset.think);
  }
}, { root: list, rootMargin: '100px' });
function onThought(m) {
  setThought(m.i, m.text ?? null);
}

function buttonsHtml(labels, item, actions = []) {
  return labels.map((label, n) => nativeActionHtml(label,
    `data-item="${esc(item)}" data-n="${n}" data-action-id="${esc(actions[n] || '')}" data-action-label="${esc(label)}"`,
    { primary: PRIMARY.test(label) })).join('');
}

function paintItemActions(el, it) {
  for (const [name, html] of [
    ['agentActions', (it.agents || []).map(a => `<button class="msg-action" data-codex-agent="${esc(a.id)}">查看 ${esc(a.title)}</button>`).join('')],
    ['itemActions', it.k !== 'human' && it.b?.length && !nativePermissionKey(it) ? buttonsHtml(it.b, it.btnItem || it.i, it.actions) : ''],
  ]) {
    let buttons = el.querySelector(':scope > .' + name);
    if (html) {
      if (!buttons) { buttons = document.createElement('div'); buttons.className = 'btns ' + name; el.append(buttons); }
      if (buttons.innerHTML !== html) buttons.innerHTML = html;
    } else buttons?.remove();
  }
  if (it.k === 'thinking' || it.k === 'notice') el.classList.toggle('live', !!it.live);
}

function thinkingTitle(raw) {
  const line = (raw || '').split('\n')[0].trim();
  if (/^thinking$/i.test(line)) return '思考中';
  if (/^thoughts$/i.test(line)) return '思考';
  const m = /^thought(?: for)?\s+(.+)$/i.exec(line);
  if (m) return `思考了 ${m[1]}`;
  return line || '思考';
}
const SVG = 'width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"';
const ICON = {
  brain: `<svg class="brain" ${SVG}><path d="M6 2a2.5 2.5 0 0 0-2.5 2.5c0 .4.1.8.3 1.1A2.8 2.8 0 0 0 2.5 8c0 1 .5 1.9 1.4 2.4A2.6 2.6 0 0 0 6 14.2c.9.3 1.9-.2 2-1.2V3.2C8 2.5 7.1 2 6 2Z"/><path d="M10 2a2.5 2.5 0 0 1 2.5 2.5c0 .4-.1.8-.3 1.1A2.8 2.8 0 0 1 13.5 8c0 1-.5 1.9-1.4 2.4a2.6 2.6 0 0 1-2.1 3.8c-.9.3-1.9-.2-2-1.2V3.2C8 2.5 8.9 2 10 2Z"/></svg>`,
  search: `<svg class="ticon" ${SVG}><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/></svg>`,
  read: `<svg class="ticon" ${SVG}><path d="M4 1.5h5L12 4.5V14.5H4z"/><path d="M9 1.5v3h3"/><path d="M6 8h4M6 10.5h4"/></svg>`,
  explore: `<svg class="ticon" ${SVG}><path d="M1.5 3.5h4l1.8 2h7.2v8h-13z"/></svg>`,
  command: `<svg class="ticon" ${SVG}><path d="M3 4l4 4-4 4"/><path d="M8.5 12.5H13"/></svg>`,
  edit: `<svg class="ticon" ${SVG}><path d="M9.5 2.5 13.5 6.5 6 14l-4.2.8L2.5 11z"/></svg>`,
  other: `<svg class="ticon" ${SVG}><circle cx="8" cy="8" r="2.5"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2"/></svg>`,
};
const TOOL_LABEL = { search: 'Searched', explore: 'Explored', read: 'Read', command: 'Command', edit: 'Edited' };
const thinkingPref = new Map();
function thinkingWantOpen(it) {
  const key = viewSel + '|' + it.i;
  if (thinkingPref.has(key)) return thinkingPref.get(key);
  return true;
}
function readThinkingScroll(box) {
  const state = box._thinkingScroll, top = box.scrollTop;
  if (!box.hidden) {
    if (top < state.top) state.follow = false;
    else if (top > state.top && box.scrollHeight - box.clientHeight - top <= 1) state.follow = true;
  }
  state.top = top;
}
function paintThinking(el, it) {
  const open = thinkingWantOpen(it);
  el.classList.toggle('live', !!it.live);
  el.classList.toggle('open', open);
  let rest = (it.t || '').split('\n').slice(1).join('\n');
  const full = thoughtFull.get(it.i);
  if (!rest && typeof full === 'string') rest = full;
  const more = !!it.more && !rest;
  let btn = el.querySelector('.thbtn');
  let box = el.querySelector('.thb');
  if (!btn || !box) {
    el.innerHTML = `<button type="button" class="thbtn" data-think="">${agentFlag(it.src, 'chat', 'thinkingIcon') ? ICON.brain : ''}<span class="tht"></span><span class="tha"></span></button><div class="thb"></div>`;
    btn = el.querySelector('.thbtn');
    box = el.querySelector('.thb');
    box._thinkingScroll = { follow: true, top: box.scrollTop };
    box.addEventListener('scroll', () => readThinkingScroll(box), { passive: true });
  }
  btn.dataset.think = rest || more ? it.i : '';
  btn.dataset.more = more ? '1' : '';
  btn.querySelector('.tht').textContent = thinkingTitle(it.t);
  btn.querySelector('.tha').textContent = rest || more ? (open ? '收起' : '展开') : '';
  readThinkingScroll(box);
  const follow = box._thinkingScroll.follow;
  const loading = more && thoughtFull.has(it.i) && full === undefined;
  const body = loading ? '加载中…' : more && full === null ? '内容未保存' : rest;
  box.classList.toggle('loading', loading);
  box.classList.toggle('markdown', agentFlag(currentApp, 'chat', 'markdown'));
  if (agentFlag(currentApp, 'chat', 'nativeFileChangePanel')) {
    const html = codexReplyHtml({ t: body });
    if (box._thinkingHtml !== html) {
      box.innerHTML = html;
      box._thinkingHtml = html;
      dressMessage(box);
    }
  } else if (box.textContent !== body) box.textContent = body;
  box.hidden = !open;
  if (open && more && !thoughtFull.has(it.i)) thoughtObserver.observe(el);
  if (open && it.live && follow) box.scrollTop = box.scrollHeight;
  // Scroll events arrive later; record our own positioning without changing follow state.
  box._thinkingScroll.top = box.scrollTop;
}

// Rich tool rows (Devin transcript): icon + bold label + optional chips / duration /
// expandable command or diff. Tap the row to expand; file chips open the file viewer.
function cleanShellCommand(raw) {
  const s = String(raw || '').trim();
  const stripped = s.replace(/^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)\s+-[a-z]*c\s+(?:--\s+)?/i, '').trim();
  if ((stripped.startsWith('"') && stripped.endsWith('"')) || (stripped.startsWith("'") && stripped.endsWith("'"))) {
    return stripped.slice(1, -1).trim();
  }
  return stripped || s;
}

function renderTool(el, it) {
  const meta = transcriptAction(it);
  const live = transcriptToolStatus(it) === 'live';
  const title = meta.kind === 'cmd' ? cleanShellCommand(it.cmd || meta.title) : meta.title;
  el.dataset.toolKind = meta.kind;
  el.classList.toggle('tool-live', live);
  const badgeHtml = `<span class="tbadge">${esc(I18N.tr(live ? '运行中' : meta.badge))}</span>`;
  const metrics = it.d ? `<span class="dur">${esc(it.d)}</span>`
    : Number.isInteger(it.exitCode) ? `<span class="tool-exit" data-ok="${it.exitCode === 0}">${it.exitCode === 0 ? '✓' : '!'} ${it.exitCode}</span>` : '';
  const fileRef = (f, r) => f + (r ? ':' + ((String(r).match(/\d+/) || [''])[0]) : '');
  const chips = (it.chips || []).map((c, index) => {
    const isFile = it.f && (c === it.f || c.startsWith(it.f + ' ') || c.startsWith(it.f + '#'));
    const path = it.chipFiles?.[index] || (isFile ? fileRef(it.f, it.r) : '');
    return `<code class="chip"${path ? ` data-file="${esc(path)}"` : ''}>${esc(c)}${isFile && it.r ? ' ' + esc(it.r) : ''}</code>`;
  }).join('');
  if (it.lazy && !it.details) {
    el.innerHTML = `<div class="trow toggle" data-ttoggle data-lazy="1">${badgeHtml}<span class="tl">${esc(title)}</span>${metrics}<span class="chev">▸</span></div>`;
    return;
  }
  if (['cmd', 'mcp'].includes(meta.kind) || it.lazy && it.kind !== 'edit') {
    const cmd = it.cmd ? cleanShellCommand(it.cmd) : '';
    const output = it.output || '';
    el.innerHTML = `<div class="trow toggle" data-ttoggle${it.lazy ? ' data-lazy="1"' : ''}>${badgeHtml}<span class="tl">${esc(title)}</span>${metrics}${it.lazy || cmd || output ? '<span class="chev">▸</span>' : ''}</div>`
      + (cmd ? `<pre class="tcmd">${esc(cmd)}</pre>` : '')
      + (output ? `<pre class="tcmd">${esc(output)}</pre>` : '');
    return;
  }
  if (it.kind === 'edit') {
    const stats = agentFlag(it.src, 'chat', 'commandOutputDetails') && it.add == null && it.del == null ? ''
      : agentFlag(it.src, 'chat', 'explainMissingDiffCounts') && (it.add == null || it.del == null) ? '<span class="stat">差异行数未获取</span>'
      : agentFlag(it.src, 'chat', 'explainMissingDiffCounts') && it.add === 0 && it.del === 0 ? '<span class="stat">无文本行变化</span>'
        : `<span class="stat add">+${it.add || 0}</span><span class="stat del">-${it.del || 0}</span>`;
    const diff = (it.diff || []).map(([ty, text]) => `<div class="dl ${ty === '+' ? 'di' : ty === '-' ? 'dd' : ty === '…' ? 'dm' : ''}">${esc(ty === '…' ? text : ty + ' ' + text)}</div>`).join('');
    el.innerHTML = `<div class="trow toggle" data-ttoggle${it.lazy ? ' data-lazy="1"' : ''}>${badgeHtml}<code class="chip" data-file="${esc(it.f || '')}">${esc(it.f || '')}</code>`
      + stats + '<span class="chev">▾</span></div>'
      + (diff || !agentFlag(it.src, 'chat', 'commandOutputDetails') ? `<div class="tdiff">${diff}</div>` : '')
      + (agentFlag(it.src, 'chat', 'commandOutputDetails') && it.output ? `<pre class="tcmd">${esc(it.output)}</pre>` : '');
    return;
  }
  const label = TOOL_LABEL[it.kind] || ((it.t || '').match(/^\S+/) || [''])[0];
  const rest = (it.t || '').replace(/^\S+\s*/, '');
  el.innerHTML = `<div class="trow">${badgeHtml}<span class="tl">${esc(meta.kind === 'mcp' ? meta.title : label)}</span>${meta.kind === 'mcp' ? '' : `<span class="tsub">${esc(rest)}</span>`}</div>`
    + (chips ? `<div class="chips">${chips}</div>` : '');
}

// A running command's output grows line by line. Patch the existing row in place so the row's open state,
// the output box's own scroll position and the expand animation are not reset on every new line.
function patchToolRow(el, fresh) {
  if (el.children.length !== fresh.children.length) return false;
  const kids = [...el.children], next = [...fresh.children];
  if (kids.some((k, n) => k.tagName !== next[n].tagName || k.className !== next[n].className
    || (!k.matches('pre.tcmd, .trow') && k.outerHTML !== next[n].outerHTML))) return false;
  const open = el.classList.contains('open');
  kids.forEach((k, n) => {
    const f = next[n];
    if (k.matches('.trow')) {
      const chev = f.querySelector('.chev');
      if (chev) chev.textContent = open ? '▾' : '▸';
      if (k.innerHTML !== f.innerHTML) k.innerHTML = f.innerHTML;
    } else if (k.textContent !== f.textContent) {
      const follow = k.scrollHeight - k.scrollTop - k.clientHeight < 24;
      k.textContent = f.textContent;
      if (follow) k.scrollTop = k.scrollHeight;
    }
  });
  el.classList.toggle('tool-live', fresh.classList.contains('tool-live'));
  el.dataset.toolKind = fresh.dataset.toolKind;
  return true;
}

// Devin's todo list ("N / M tasks done"): progress bar + checklist; the same markup feeds the Tasks sheet.
const taskOpen = new Set();
const TASK_ICON = { done: '✓', in_progress: '◐', pending: '○' };
function tasksHtml(it) {
  const pct = it.total ? Math.round(it.done / it.total * 100) : 0;
  const list = (it.items || []).map(x => `<li class="${esc(x.status)}"><span class="ti">${TASK_ICON[x.status] || '○'}</span><span class="tt">${esc(x.t)}</span></li>`).join('');
  return `<div class="tprog"><i style="width:${pct}%"></i></div>` + (list ? `<ul class="tlist">${list}</ul>` : '');
}
let codexRetryConfig = '';
function cancelCodexAutoRetry() { codexRetryConfig = ''; }
function syncCodexAutoRetry(chat, stale = false, sel = viewSel) {
  if (stale || !windowReady || !agentFlag(currentApp, 'chat', 'nativeFileChangePanel') || sel !== viewSel) return;
  const settings = { t: 'codexRetry', sel, enabled: codexAutoRetryEnabled(), count: codexAutoRetryCount() };
  const signature = JSON.stringify(settings);
  if (signature !== codexRetryConfig && send(settings)) codexRetryConfig = signature;
}
function appendChatImages(el, item, refs) {
  const shown = new Set();
  const imageKey = source => chatImageId(source) || codexMarkdown.normalizeLink(source);
  if (item.k === 'assistant') {
    for (const marker of el.querySelectorAll('[data-chat-image-ref]')) {
      const { chatImageRef, chatImageAlt } = marker.dataset;
      marker.outerHTML = replyImageHtml(chatImageRef, chatImageAlt, refs);
    }
    for (const img of el.querySelectorAll('img')) {
      const ref = img.dataset.chatImage ? 'chat-image:' + img.dataset.chatImage : img.getAttribute('src');
      if (!ref) continue;
      const key = imageKey(replyImageSource(ref, refs));
      if (shown.has(key)) img.remove();
      else shown.add(key);
    }
    for (const chip of el.querySelectorAll('code[data-file]')) {
      const match = refs.get(codexMarkdown.normalizeLink(chip.dataset.file));
      if (!match || !markdownFile(match.file)) continue;
      chip.dataset.file = match.file;
      const id = chatImageId(match.source);
      if (shown.has(id)) continue;
      shown.add(id);
      chip.insertAdjacentHTML('beforebegin', chatImageHtml(match.source, chip.textContent));
    }
  }
  const human = item.k === 'human', gallery = [];
  for (const ref of item.images || []) {
    const source = replyImageSource(ref, refs);
    const image = chatImageHtml(source, '', !human);
    if (!image) continue;
    const key = imageKey(source);
    if (!human && shown.has(key)) continue;
    shown.add(key);
    const href = chatImageId(source) ? '' : ` href="${esc(source)}"`;
    gallery.push(`<a${human ? ' class="sentImage"' : ''}${href} target="_blank" rel="noopener">${image}</a>`);
  }
  if (gallery.length) el.insertAdjacentHTML('beforeend', `<div class="chatMediaGallery">${gallery.join('')}</div>`);
}
function renderItem(it, readOnly = false) {
  if (readOnly) it = { ...it, lazy: false, b: [], actions: [], agents: [] };
  const el = document.createElement('div');
  const imageRefs = replyImageRefs(it);
  el.className = 'msg ' + it.k;
  el.dataset.i = it.i;
  if (readOnly) el.dataset.readOnly = '1';
  if (it.k === 'notice') {
    el.innerHTML = `<span>${esc(it.t || '')}</span>`;
    el.classList.toggle('capacity', it.kind === 'capacity');
    el.setAttribute('role', 'status');
    el.classList.toggle('live', !!it.live);
    paintItemActions(el, it);
    return el;
  }
  if (it.k === 'tasks') { el.innerHTML = `<details class="tcard" data-task="${esc(it.i)}" ${taskOpen.has(it.i) ? 'open' : ''}><summary class="tprog-head">${I18N.tr('任务')} ${it.done}/${it.total}</summary>${tasksHtml(it)}</details>`; return el; }
  if (it.k === 'human') {
    const mh = agentFlag(it.src, 'chat', 'mathUserText') ? mathHtml(it.t || '') : null;
    el.copyText = it.t || '';
    const stamp = it.sentAt ? new Date(it.sentAt) : null;
    const time = stamp ? `<time datetime="${stamp.toISOString()}" title="${esc(stamp.toLocaleString())}">${esc(stamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }))}</time>` : '';
    el.innerHTML = `<div class="humanContent"><div class="bubble">${mh?.any ? mh.html : esc(it.t || '')}</div><div class="messageMeta">${time}<button data-copy-message>复制</button></div></div>`;
    if (mh?.any) typesetMath(el);
    if (agentFlag(it.src, 'chat', 'inlineRunDetails') && !readOnly) el.insertAdjacentHTML('beforeend', `<div class="rv"><button class="foldBtn" data-fold="${esc(it.i)}" title="折叠这一轮">▾</button><span class="turnSum"></span><button class="revertBtn" data-revert="${esc(it.i)}">回到这里</button></div>`);
  }
  // it.h comes from the whitelist sanitizer in server/page/common.js (clean): plain tags only, text escaped.
  else if (it.k === 'assistant') { el.copyText = it.t || ''; el.innerHTML = agentFlag(currentApp, 'chat', 'markdown') || it.bodyFormat === 'markdown' || !it.h && usesServiceEntry(currentApp) ? codexReplyHtml(it, imageRefs) : it.h || ''; dressMessage(el);
    if (agentFlag(currentApp, 'chat', 'forkFromMessage') && it.forkMessageId && !it.live && !readOnly)
      el.insertAdjacentHTML('beforeend', `<button class="msg-action" data-claude-fork="${esc(it.forkMessageId)}">从此轮分叉</button>`);
  }
  else if (it.k === 'opencodeQuestion') el.innerHTML = openCodeQuestionHtml(it, { readOnly: true });
  else if (it.k === 'thinking') {
    const lines = String(it.t || '').split('\n');
    el.copyText = lines.length > 1 ? lines.slice(1).join('\n') : (it.t || '');
    paintThinking(el, it);
  }
  else if (it.k === 'tool') {
    el.copyText = it.t || '';
    if (it.kind && (executionAppIds.includes(it.src)
      && (!agentFlag(it.src, 'chat', 'pruneEmptyToolDetails') || it.kind === 'command' || it.kind === 'edit' && it.diff?.length))) {
      renderTool(el, it); el.classList.add('toolrow');
      if (transcriptToolStatus(it) === 'live' || (it.lazy ? openCodeTools.has(it.i) : it.kind !== 'command' || it.keep)) el.classList.add('open');
    }
    else {
      el.innerHTML = `<div class="txt">${esc(it.t || '')}</div>`;
      if (it.f) el.dataset.file = it.f;
    }
  }
  else el.textContent = it.t || '';
  if (it.agents?.length) el.insertAdjacentHTML('beforeend', '<div class="btns agentActions"></div>');
  appendChatImages(el, it, imageRefs);
  if (el.querySelector('[data-chat-image], .sentImage img')) {
    el.chatImagesReady = loadChatImages(el).then(() => {
      if (it.k !== 'human') return;
      const images = [...el.querySelectorAll('.sentImage img')];
      if (images.length && images.every(img => img.complete && img.naturalWidth)) {
        const bubble = el.querySelector('.bubble');
        bubble.textContent = (it.t || '').replace(/(?:\n)?\[图片 \d+\](?=\n\[附件 \d+\]$|$)/, '');
        bubble.hidden = !bubble.textContent.trim();
      }
    });
  }
  if (it.children?.length) {
    const children = document.createElement('div');
    children.className = 'taskChildren';
    children.hidden = it.lazy && !openCodeTools.has(it.i);
    for (const child of it.children) {
      const details = document.createElement('details');
      details.className = 'tcard'; details.dataset.task = child.id; details.open = taskOpen.has(child.id);
      const summary = document.createElement('summary'); summary.className = 'tprog-head'; summary.textContent = '子 Agent · ' + child.title;
      details.append(summary, ...child.items.map(item => renderItem(item, true))); children.append(details);
    }
    el.append(children);
  }
  paintItemActions(el, it);
  if (it.k !== 'human') addImageCopyButtons(el);
  return el;
}

const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 120;
// Following the chat means the user is at the very end (or never left it); "close to the end" is still reading.
const BOTTOM_EPSILON = 2;
const atBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight <= BOTTOM_EPSILON;
const followingChat = () => isFollowingBottom();

// Older relays may update the composer without a setting receipt.

let switchWatch = null;
let switchTimer = 0;
function clearSwitchWatch() {
  switchWatch = null;
  clearTimeout(switchTimer);
}
function beginSwitch(kind) {
  switchWatch = {
    kind,
    model: lastChat?.model || '',
    mode: lastChat?.mode || '',
    sig: JSON.stringify((lastChat?.items || []).map(i => i.i)),
  };
  clearTimeout(switchTimer);
  switchTimer = setTimeout(() => {
    if (!switchWatch) return;
    switchWatch = null;
    const cur = $('msg').textContent;
    if (cur === '切换中…' || cur === 'Switching…') status('已切换');
  }, 6000);
  status('切换中…');
}
function noteSwitch(chat) {
  const w = switchWatch;
  if (!w || !chat) return;
  const cur = $('msg').textContent;
  if (cur !== '切换中…' && cur !== 'Switching…') return clearSwitchWatch();
  const changed = w.kind === 'model' ? (chat.model || '') !== w.model
    : w.kind === 'mode' ? (chat.mode || '') !== w.mode
    : JSON.stringify((chat.items || []).map(i => i.i)) !== w.sig;
  if (!changed) return;
  clearSwitchWatch();
  status(w.kind === 'model' && chat.model ? `已切换到 ${chat.model}` : '已切换');
}

let lastChat = null, mirroredDraft = '';
const submittedMessages = [], messageTimes = new Map(), generationClocks = new Map();
const generationKey = chat => messageScope() + '|' + (chat?.thread || '');
let activeGeneration = '';
function withMessageTimes(chat) {
  if (!chat) return chat;
  const scope = messageScope();
  const matches = (it, m) => receiptMatchesHuman(it, m);
  const applies = m => m.scope === scope && (!m.thread || m.thread === chat.thread);
  const itemKey = it => generationKey(chat) + '|' + it.i;
  for (let index = 0; index < submittedMessages.length;) {
    const receipt = submittedMessages[index];
    if (!applies(receipt)) { index++; continue; }
    const candidates = chat.items.filter(it => matches(it, receipt) && !messageTimes.has(itemKey(it)));
    const waiting = submittedMessages.filter(m => applies(m) && m.text === receipt.text).length;
    const item = candidates.at(-Math.min(waiting, candidates.length));
    if (!item) { index++; continue; }
    messageTimes.set(itemKey(item), item.sentAt || receipt.sentAt);
    const echo = pendingEchoes.find(row => row.requestId === receipt.requestId);
    if (echo) echo.messageId = item.i;
    submittedMessages.splice(index, 1);
  }
  return { ...chat, items: chat.items.map(it => {
    if (it.k !== 'human') return it;
    const sentAt = it.sentAt || messageTimes.get(itemKey(it));
    return sentAt ? { ...it, sentAt } : it;
  }) };
}
function paintGenerationTime() {
  const clock = generationClocks.get(activeGeneration);
  const el = $('elapsed');
  el.hidden = mode !== 'chat' || activeGeneration !== generationKey(lastChat) || !clock?.start;
  if (el.hidden) return;
  const seconds = Math.max(1, Math.floor(((clock.end || Date.now()) - clock.start) / 1000));
  const parts = [Math.floor(seconds / 60), seconds % 60];
  if (seconds >= 3600) parts.splice(0, 1, Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60);
  el.textContent = I18N.tr('耗时') + ' ' + parts.map(n => String(n).padStart(2, '0')).join(':');
}
function updateGenerationTime(chat, stale) {
  const key = generationKey(chat);
  if (key !== activeGeneration && generationClocks.get(activeGeneration)?.start && !generationClocks.get(activeGeneration).end) generationClocks.delete(activeGeneration);
  activeGeneration = key;
  if (chat && !stale) {
    const previous = generationClocks.get(activeGeneration);
    let clock = previous || { start: null, end: null };
    if (chat.generation?.start && (!chat.busy || !chat.generation.end)) clock = { ...chat.generation };
    else if (previous && chat.busy && !previous.busy) clock = { start: Date.now(), end: null };
    if (!chat.busy && clock.start && !clock.end) clock = { ...clock, end: previous?.start === clock.start && previous.end || Date.now() };
    generationClocks.set(activeGeneration, { ...clock, busy: !!chat.busy });
  }
}
setInterval(() => {
  paintGenerationTime();
  if (mode === 'chat' && document.visibilityState === 'visible') renderPerfChip(lastChat?.performance);
}, 1000);
const chatBySel = new Map();
const lruPut = (map, key, val, max) => { map.delete(key); map.set(key, val); while (map.size > max) map.delete(map.keys().next().value); };
let menuSheetKind = '', chatStale = false;
let currentProject = '', currentTerminal = '', currentTerminalId = '';
function modelEffortLabel(model, effort) {
  return effort && effort !== 'Effort' && !model.toLowerCase().includes(effort.toLowerCase())
    ? effort.replace(/^([a-z])/, c => c.toUpperCase()) : '';
}
function updateTitle() {
  document.body.dataset.app = currentApp || '';
  document.body.toggleAttribute('data-wrap-native-questions', agentFlag(currentApp, 'chat', 'nativeTextQuestion'));
  const first = lastChat?.items?.find(it => it.k === 'user');
  const conversation = mode === 'terminal' ? currentTerminal : (lastChat?.title || first?.t || '');
  if (mode === 'terminal') {
    $('titleText').textContent = I18N.tr('RA 终端');
    $('titlePlan').hidden = true;
    $('titleProject').textContent = [currentComputer()?.name, terminalCwd || currentTerminal].filter(Boolean).join(' · ');
    $('title').title = [currentComputer()?.name, terminalCwd, currentTerminal].filter(Boolean).join(' · ');
    paintRail();
    return;
  }
  $('titleText').textContent = currentAppName || '连接中…';
  const plan = appPlans[currentApp] || '';
  $('titlePlan').textContent = plan;
  $('titlePlan').hidden = !plan;
  $('titleProject').textContent = cleanWindowTitle(currentProject).replace(/\s+-\s+Devin(?:\s+-.*)?$/, '') || conversation.split('\n')[0].slice(0, 40);
  $('title').title = [cleanWindowTitle(currentProject), conversation].filter(Boolean).join(' · ');
  if (activeFusionController || currentApp === 'fusion') {
    const run = currentFusionRun();
    $('titleText').textContent = run?.title || 'Fusion';
    $('titleProject').textContent = run ? [OV_AGENT[run.main.app],
      I18N.tr(({ economy: '省钱', balanced: '均衡', performance: '性能' })[run.tier])].filter(Boolean).join(' · ') : '';
    $('title').title = run ? `${run.project.root} · ${ovCompName(run.computer)} · ${run.title}` : 'Fusion';
  }
  paintRail();
}
// Devin sessions: each session has its own rows, thought bodies, tasks, questions and queue. When the desktop
// shows another session, drop everything cached for the old one so the two never mix in one scroll.
let curSessKey = null;
function paintSessions(chat) {
  const s = chat?.session || null, bar = $('sessBar');
  const key = s?.key ? scKeyFor(s.key) : null;
  const changed = key !== curSessKey;
  if (changed) {
    cancelChatMotion();
    curSessKey = key;
    thoughtObserver.disconnect();
    cache.clear();
    thoughtFull.clear();
    qnSig = '';
    latestTasks = null;
    scSwitch(s?.key || null);
    itemsEl.replaceChildren();
  }
  const tabs = s?.tabs || [];
  for (const t of tabs) if (t.id) scSetTitle(scKeyFor(t.id), t.title);
  if (key) scSetTitle(key, s.title);
  bar.hidden = !s || !tabs.length;
  const chipsHtml = tabs.map(t => `<span class="sessTab ${t.active ? 'on' : ''}"><button class="sessChip ${t.active ? 'on' : ''}" data-sess="${esc(t.id)}" title="${esc(t.title)}">${esc(t.title)}</button>${tabs.length > 1 ? `<button class="sessX" data-sessx="${esc(t.id)}" title="关闭会话标签" aria-label="关闭会话标签">✕</button>` : ''}</span>`).join('');
  if (bar._sig !== chipsHtml) {
    bar._sig = chipsHtml;
    bar.innerHTML = chipsHtml;
    bar.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  return changed;
}
$('sessBar').onclick = async e => {
  const x = e.target.closest('[data-sessx]');
  if (x) {
    if (!await ask(`关闭会话标签「${x.closest('.sessTab').querySelector('.sessChip').title}」？\n会话本身不会删除，之后还能从「会话」里重新打开。`, '关闭')) return;
    status('正在关闭会话标签…');
    return send({ t: 'closeTab', id: x.dataset.sessx });
  }
  const b = e.target.closest('[data-sess]');
  if (!b || b.classList.contains('on')) return;
  status('正在切换会话…');
  send({ t: 'openAgent', id: `tab:${b.dataset.sess}` });
};
