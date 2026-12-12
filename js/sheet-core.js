/* Shared sheet lifecycle and confirmation */

let sheetKind = null;
let sheetAnchor = null, sheetTrigger = null, sheetIdentity = '', sheetEpoch = 0;
const sheetLifecycles = new Map(), sheetBackground = new Set();
const sheetFocusable = 'button:not(:disabled), a[href], input:not(:disabled):not([type=hidden]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]';

function registerSheetLifecycle(kind, hooks) {
  if (!sheetLifecycles.has(kind)) sheetLifecycles.set(kind, []);
  sheetLifecycles.get(kind).push(hooks);
}
function sheetLifecycle(phase, from, to) {
  for (const kind of ['*', from]) for (const hooks of sheetLifecycles.get(kind) || []) hooks[phase]?.(from, to);
}
function sheetBackgroundInert(modal) {
  if (modal) {
    for (const element of document.body.children) {
      if (element.id === 'sheet' || element.id === 'shade' || element.inert
          || ['SCRIPT', 'STYLE', 'LINK', 'TEMPLATE'].includes(element.tagName)) continue;
      element.inert = true;
      sheetBackground.add(element);
    }
  } else {
    for (const element of sheetBackground) element.inert = false;
    sheetBackground.clear();
  }
}
function uiControlState(root, identify, read = null) {
  const controls = new Map();
  for (const element of root.querySelectorAll('button, a, input, select, textarea, details, summary, [tabindex]')) {
    const key = identify(element);
    if (key == null) continue;
    const focused = element === document.activeElement;
    const value = read?.(element);
    if (focused || value !== undefined || element.tagName === 'DETAILS') controls.set(key, {
      focused, value, open: element.tagName === 'DETAILS' ? element.open : undefined,
      start: element.selectionStart, end: element.selectionEnd, direction: element.selectionDirection,
    });
  }
  return controls;
}
function restoreUiControls(root, controls, identify, write = null) {
  let focused = false;
  for (const element of root.querySelectorAll('button, a, input, select, textarea, details, summary, [tabindex]')) {
    const state = controls.get(identify(element));
    if (!state) continue;
    if (state.open !== undefined) element.open = state.open;
    if (state.value !== undefined) write?.(element, state.value);
    if (state.focused && !element.disabled && element.getClientRects().length) {
      element.focus({ preventScroll: true });
      if (state.start != null) element.setSelectionRange(state.start, state.end, state.direction);
      focused = true;
    }
  }
  return focused;
}
function sheetControlKey(element) {
  return element.dataset.uiKey || (element.id ? '#' + element.id : null);
}

function readSheetAnchor(anchor) {
  if (!anchor) return null;
  if (typeof anchor.getBoundingClientRect === 'function') {
    const { left, right, top, bottom, width, height } = anchor.getBoundingClientRect();
    if (!anchor.isConnected || !(width > 0 && height > 0) || ![left, right, top, bottom].every(Number.isFinite)) return null;
    return { left, right, top, bottom, element: anchor };
  }
  const { x, y } = anchor;
  return Number.isFinite(x) && Number.isFinite(y) ? { left: x, right: x, top: y, bottom: y } : null;
}

function positionSheetPopover(sheet, anchor) {
  const margin = 12, gap = 6;
  const viewport = window.visualViewport;
  const left = (viewport?.offsetLeft ?? 0) + margin;
  const top = (viewport?.offsetTop ?? 0) + margin;
  const right = left + (viewport?.width ?? document.documentElement.clientWidth) - 2 * margin;
  const bottom = top + (viewport?.height ?? document.documentElement.clientHeight) - 2 * margin;
  const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
  sheet.style.setProperty('--popover-width', Math.max(0, right - left) + 'px');
  const width = sheet.offsetWidth;
  const below = clamp(anchor.bottom + gap, top, bottom);
  const above = clamp(anchor.top - gap, top, bottom);
  const height = sheet.scrollHeight + sheet.offsetHeight - sheet.clientHeight;
  const flip = height > bottom - below && above - top > bottom - below;
  const x = clamp(anchor.left + width <= right ? anchor.left : anchor.right - width, left, right - width);
  sheet.style.setProperty('--popover-height', Math.max(0, flip ? above - top : bottom - below) + 'px');
  sheet.style.left = x + 'px';
  sheet.style.top = (flip ? above - sheet.offsetHeight : below) + 'px';
  sheet.style.transformOrigin = clamp((anchor.left + anchor.right) / 2 - x, 0, width) + (flip ? 'px bottom' : 'px top');
}

function openSheet(kind, content, options = {}) {
  const previous = sheetKind;
  const identity = options.identity ?? kind;
  const sameSurface = previous === kind && sheetIdentity === identity;
  if (!sameSurface) {
    sheetEpoch++;
    sheetLifecycle('leave', previous, kind);
  }
  sheetLifecycle('render', previous, kind);
  const sheet = $('sheet');
  const shade = $('shade');
  const wasPopover = sheet.dataset.placement === 'popover';
  if (!document.body.classList.contains('wide') || options.placement === 'sheet') sheetAnchor = null;
  else if (options.placement === 'popover') sheetAnchor = readSheetAnchor(options.anchor);
  else if (sheetKind !== kind) sheetAnchor = null;
  const freshContent = !sheet.classList.contains('open') || !sameSurface;
  if (!previous) {
    const trigger = options.anchor?.isConnected ? options.anchor : sheetAnchor?.element || document.activeElement;
    sheetTrigger = trigger !== document.body && !sheet.contains(trigger) ? trigger : null;
  } else if (options.anchor && sheetAnchor?.element) sheetTrigger = sheetAnchor.element;
  const ownedFocus = sheet.contains(document.activeElement);
  const identify = options.controlKey || sheetControlKey;
  const controls = !freshContent && uiControlState(sheet, identify, options.readControl);
  const navScroll = sameSurface ? sheet.querySelector('[data-ui-hscroll]')?.scrollLeft : 0;
  const swap = !wasPopover && !sheetAnchor && sheet.classList.contains('open') && sheetKind && sheetKind !== kind
    && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const h0 = swap ? sheet.offsetHeight : 0;
  sheetKind = kind;
  sheetIdentity = identity;
  sheet.dataset.kind = kind;
  if (sheetAnchor) {
    if (!wasPopover) sheet.classList.remove('open');
    sheet.dataset.placement = shade.dataset.placement = 'popover';
  } else if (wasPopover) {
    delete sheet.dataset.placement;
    delete shade.dataset.placement;
    sheet.style.removeProperty('--popover-width');
    sheet.style.removeProperty('--popover-height');
    sheet.style.left = sheet.style.top = sheet.style.transformOrigin = '';
  }
  if (Array.isArray(content)) sheet.replaceChildren(...content);
  else sheet.innerHTML = content;
  const nav = sheet.querySelector('[data-ui-hscroll]');
  if (nav) nav.scrollLeft = navScroll || 0;
  const heading = sheet.querySelector('h3');
  sheet.setAttribute('role', 'dialog');
  if (heading) {
    heading.id ||= 'sheet-title';
    sheet.setAttribute('aria-labelledby', heading.id);
    sheet.removeAttribute('aria-label');
  } else {
    sheet.removeAttribute('aria-labelledby');
    sheet.setAttribute('aria-label', I18N.tr('操作面板'));
  }
  if (sheetAnchor) sheet.removeAttribute('aria-modal');
  else sheet.setAttribute('aria-modal', 'true');
  sheet.inert = false;
  sheet.tabIndex = -1;
  if (sheetAnchor) positionSheetPopover(sheet, sheetAnchor);
  if (swap) {
    // Kind changed while open: grow to the new height and fade the fresh content in.
    const h1 = sheet.offsetHeight;
    const easing = 'cubic-bezier(.2,.8,.2,1)';
    if (h1 !== h0) {
      sheet.style.overflow = 'hidden';
      const grow = sheet.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: 220, easing });
      const restore = () => { sheet.style.overflow = ''; };
      if (grow.finished) grow.finished.then(restore, restore); else { grow.onfinish = restore; grow.oncancel = restore; }
    }
    for (const child of sheet.children)
      child.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 180, easing });
  }
  shade.classList.add('open');
  sheet.classList.add('open');
  // Reusing the same sheet DOM retained the previous menu's scrollTop.
  // A freshly opened menu could place its first action behind the sticky header.
  if (freshContent || kind === 'agents') sheet.scrollTop = 0;
  sheetBackgroundInert(!sheetAnchor);
  if ((!controls || !restoreUiControls(sheet, controls, identify, options.writeControl)) && (freshContent || ownedFocus))
    sheet.focus({ preventScroll: true });
}
function closeSheet({ restoreFocus = true } = {}) {
  if (!sheetKind) return;
  const previous = sheetKind;
  const sheet = $('sheet'), shade = $('shade'), trigger = sheetTrigger;
  sheetEpoch++;
  sheetKind = null;
  sheetIdentity = '';
  sheetAnchor = sheetTrigger = null;
  shade.classList.remove('open');
  sheet.classList.remove('open');
  sheet.inert = true;
  sheet.removeAttribute('aria-modal');
  sheetBackgroundInert(false);
  sheetLifecycle('leave', previous, null);
  if (restoreFocus && !sheetKind && trigger?.isConnected && !trigger.disabled)
    trigger.focus({ preventScroll: true });
}

$('shade').onclick = () => { closeSheet(); };
function dismissSheetPopover() {
  if (sheetAnchor) closeSheet();
}
window.addEventListener('resize', dismissSheetPopover);
window.visualViewport?.addEventListener('resize', dismissSheetPopover);
document.addEventListener('keydown', event => {
  if (!sheetKind || event.defaultPrevented || event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeSheet();
    return;
  }
  if (event.key !== 'Tab' || sheetAnchor) return;
  const sheet = $('sheet');
  const stops = [...sheet.querySelectorAll(sheetFocusable)].filter(element => element.getClientRects().length && !element.closest('[inert]'));
  const first = stops[0], last = stops.at(-1), active = document.activeElement;
  if (!first || !stops.includes(active) || active === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last || sheet : first || sheet).focus({ preventScroll: true });
  }
}, { capture: true });
document.addEventListener('focusin', event => {
  if (sheetKind && sheetAnchor && !$('sheet').contains(event.target)) closeSheet({ restoreFocus: false });
});

// Confirmation for anything that interrupts the Agent or throws work away; resolves false if dismissed.
let askDone = null;
registerSheetLifecycle('phone-control', { leave: () => closePhoneControl() });
registerSheetLifecycle('ask', { leave: () => askDone?.(false) });
const confirmationScope = () => {
  const computer = currentComputer();
  return JSON.stringify([computer?.key, computer?.device, connGen, viewSel, mode, selectedConversation.serial]);
};
function ask(question, ok = '确定', scoped = false, alternate = '') {
  askDone?.(false);
  const owner = scoped ? confirmationScope() : '';
  return new Promise(resolve => {
    const changed = () => { if (owner !== confirmationScope()) closeSheet(); };
    askDone = v => {
      if (scoped) document.removeEventListener('composer-state', changed);
      askDone = null;
      resolve(!scoped || owner === confirmationScope() ? v : false);
    };
    if (scoped) document.addEventListener('composer-state', changed);
    openSheet('ask', `<h3 class="askQ">${esc(question)}</h3><div class="askBtns">`
      + '<button id="askNo">取消</button>'
      + (alternate ? `<button id="askAlternate">${esc(alternate)}</button>` : '')
      + `<button id="askOk" class="danger">${esc(ok)}</button></div>`);
    if (alternate) $('askAlternate').onclick = () => { askDone?.('alternate'); closeSheet(); };
    $('askOk').onclick = () => { askDone?.(true); closeSheet(); };
    $('askNo').onclick = () => { closeSheet(); };
  });
}
// Buttons on Cursor's own cards that stop, reject or discard work.
const RISKY = /^(stop|reject|deny|undo|discard|revert|cancel|delete|remove|停止|拒绝|撤销|丢弃|取消|删除)/i;
