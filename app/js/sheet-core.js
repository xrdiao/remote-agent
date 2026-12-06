/* Shared sheet lifecycle and confirmation */

let sheetKind = null;
let sheetAnchor = null;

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
  if (sheetKind === 'phone-control' && kind !== 'phone-control') closePhoneControl();
  if (!['agents', 'agent-actions', 'projects', 'project-trust', 'computer-files'].includes(kind)) projectEntry = null;
  if (kind !== 'ask') askDone?.(false);
  if (kind !== 'agents') pendingProjectReveal = null;
  if (sheetKind === 'devices' && kind !== 'devices') deviceInviteGeneration++;
  cancelDocs();
  if (kind !== 'menu') { cancelAnimationFrame(menuRefreshFrame); menuPending = null; }
  if (kind !== 'devices') clearTimeout(deviceListTimer);
  const leavingVoice = sheetKind === 'local-voice' && kind !== 'local-voice';
  const sheet = $('sheet');
  const shade = $('shade');
  const wasPopover = sheet.dataset.placement === 'popover';
  if (!document.body.classList.contains('wide') || options.placement === 'sheet') sheetAnchor = null;
  else if (options.placement === 'popover') sheetAnchor = readSheetAnchor(options.anchor);
  else if (sheetKind !== kind) sheetAnchor = null;
  const freshContent = !sheet.classList.contains('open') || sheetKind !== kind;
  const navScroll = sheetKind === kind ? sheet.querySelector('.codexSettingsNav')?.scrollLeft : 0;
  const swap = !wasPopover && !sheetAnchor && sheet.classList.contains('open') && sheetKind && sheetKind !== kind
    && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const h0 = swap ? sheet.offsetHeight : 0;
  sheetKind = kind;
  if (kind !== 'windows') delete sheet._winSig;
  sheet.dataset.kind = kind;
  if (sheetAnchor) {
    if (!wasPopover) sheet.classList.remove('open');
    sheet.dataset.placement = shade.dataset.placement = 'popover';
    sheet.tabIndex = -1;
  } else if (wasPopover) {
    delete sheet.dataset.placement;
    delete shade.dataset.placement;
    sheet.style.removeProperty('--popover-width');
    sheet.style.removeProperty('--popover-height');
    sheet.style.left = sheet.style.top = sheet.style.transformOrigin = '';
    sheet.removeAttribute('tabindex');
  }
  const focusPopover = sheetAnchor && (freshContent || !wasPopover || sheet.contains(document.activeElement));
  if (Array.isArray(content)) sheet.replaceChildren(...content);
  else sheet.innerHTML = content;
  const nav = sheet.querySelector('.codexSettingsNav');
  if (nav) nav.scrollLeft = navScroll || 0;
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
  if (focusPopover) sheet.focus({ preventScroll: true });
  if (leavingVoice) scheduleVoiceWarmup();
}
function closeSheet() {
  if (sheetKind === 'phone-control') closePhoneControl();
  projectEntry = null;
  askDone?.(false);
  agentActionTarget = null;
  pendingProjectReveal = null;
  cancelDocs();
  cancelAnimationFrame(menuRefreshFrame);
  clearTimeout(deviceListTimer);
  const leavingVoice = sheetKind === 'local-voice';
  if (sheetKind === 'settings') send({ t: 'closeDesktopSettings' });
  if (sheetKind === 'devices') { deviceRemoval = []; deviceInviteGeneration++; }
  menuRequest++;
  menuPending = null;
  if (sheetKind === 'codex-settings') { codexSettingsRequest++; status(''); }
  sheetAnchor = null;
  sheetKind = null; menuSheetKind = '';
  delete $('sheet')._winSig;
  $('shade').classList.remove('open');
  $('sheet').classList.remove('open');
  if (leavingVoice) scheduleVoiceWarmup();
}

$('shade').onclick = () => { closeSheet(); };
function dismissSheetPopover() {
  if (sheetAnchor) closeSheet();
}
window.addEventListener('resize', dismissSheetPopover);
window.visualViewport?.addEventListener('resize', dismissSheetPopover);
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !sheetAnchor) return;
  const { element } = sheetAnchor;
  event.preventDefault();
  event.stopPropagation();
  closeSheet();
  if (element?.isConnected) element.focus({ preventScroll: true });
}, { capture: true });

// Confirmation for anything that interrupts the Agent or throws work away; resolves false if dismissed.
let askDone = null;
const confirmationScope = () => [currentComputer()?.id || '', viewSel, mode].join('|');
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

function cancelDocs() {
  docsPending = null;
  finishPending(['正在读取项目文件…']);
}
