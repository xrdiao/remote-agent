/* Shared sheet lifecycle and confirmation */

let sheetKind = null;

function openSheet(kind, content) {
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
  const freshContent = !sheet.classList.contains('open') || sheetKind !== kind;
  const navScroll = sheetKind === kind ? sheet.querySelector('.codexSettingsNav')?.scrollLeft : 0;
  const swap = sheet.classList.contains('open') && sheetKind && sheetKind !== kind
    && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const h0 = swap ? sheet.offsetHeight : 0;
  sheetKind = kind;
  if (kind !== 'windows') delete sheet._winSig;
  sheet.dataset.kind = kind;
  if (Array.isArray(content)) sheet.replaceChildren(...content);
  else sheet.innerHTML = content;
  const nav = sheet.querySelector('.codexSettingsNav');
  if (nav) nav.scrollLeft = navScroll || 0;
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
  $('shade').classList.add('open');
  sheet.classList.add('open');
  // Reusing the same sheet DOM retained the previous menu's scrollTop.
  // A freshly opened menu could place its first action behind the sticky header.
  if (freshContent || kind === 'agents') sheet.scrollTop = 0;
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
  if (sheetKind === 'codex-settings') { codexSettingsRequest++; send({ t: 'closeCodexSettings' }); status(''); }
  sheetKind = null; menuSheetKind = '';
  delete $('sheet')._winSig;
  $('shade').classList.remove('open');
  $('sheet').classList.remove('open');
  if (leavingVoice) scheduleVoiceWarmup();
}

$('shade').onclick = () => { closeSheet(); };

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
