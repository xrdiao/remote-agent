import { DEVIN_COMPOSER_SRC, COMPOSER_TARGET_SRC } from '../page/build.mjs';

// Cursor's chat composer is a ProseMirror contenteditable; selectors ordered from most to least specific.
export const FOCUS_COMPOSER = `(() => {
  // Codex draws its prompt inside a same-origin iframe. Cursor and Devin use this page.
  const doc = document.getElementById('active-frame')?.contentDocument || document;
  ${DEVIN_COMPOSER_SRC}
  revealDevinComposer();
  ${COMPOSER_TARGET_SRC}
  const el = composerTarget(doc);
  if (!el) return null;
  el.focus();
  const range = doc.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = doc.defaultView.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  return true;
})()`;


export const cursorUsage = { data: null, initial: null };
export const appPlans = {};

export async function tapCss(cdp, x, y, button = 'left') {
  const base = { x, y, button, clickCount: 1 };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
}
