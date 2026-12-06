import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../app/js/sheet-core.js', import.meta.url), 'utf8');

function fixture(wide = true) {
  const classes = (...names) => {
    const values = new Set(names);
    return { contains: name => values.has(name), add: name => values.add(name), remove: name => values.delete(name) };
  };
  const shade = { classList: classes(), dataset: {} };
  const window = new EventTarget(), document = new EventTarget();
  document.body = { classList: wide ? classes('wide') : classes() };
  document.documentElement = { clientWidth: 800, clientHeight: 600 };
  const props = new Map();
  const sheet = {
    classList: classes(), dataset: {}, style: {
      setProperty: (key, value) => props.set(key, value), removeProperty: key => props.delete(key),
    },
    get offsetWidth() { return Math.min(280, parseFloat(props.get('--popover-width')) || 280); },
    get offsetHeight() { return Math.min(this.scrollHeight + 2, parseFloat(props.get('--popover-height') ?? 'Infinity')); },
    get clientHeight() { return this.offsetHeight - 2; },
    set innerHTML(content) { this.scrollHeight = Number(content); },
    querySelector: () => null, removeAttribute() {},
    focus() { document.activeElement = this; }, contains: element => element === sheet,
  };
  const ctx = vm.createContext({
    window, document, $: id => id === 'sheet' ? sheet : shade,
    cancelAnimationFrame() {}, clearTimeout() {}, finishPending() {},
    projectEntry: null, pendingProjectReveal: null, menuRefreshFrame: 0, menuPending: null,
    menuRequest: 0, menuSheetKind: '', deviceListTimer: 0, agentActionTarget: null, docsPending: null,
  });
  vm.runInContext(source, ctx);
  return { ...ctx, sheet, shade };
}

test('anchored sheet flips at the right and bottom edges and caps overflowing content', () => {
  const { openSheet, sheet, shade } = fixture();
  openSheet('windows', '800', { anchor: { x: 782, y: 564 }, placement: 'popover' });
  assert.equal(sheet.dataset.placement, 'popover');
  assert.equal(shade.dataset.placement, 'popover');
  assert.equal(sheet.style.left, '502px');
  assert.equal(sheet.style.top, '12px');
  assert.equal(sheet.style.transformOrigin, '280px bottom');
  assert.equal(sheet.offsetHeight, 546);
});

test('one short sheet keeps its anchor when async rows arrive and clears it on a long sheet', () => {
  const { openSheet, sheet, shade } = fixture();
  openSheet('agent-actions', '80', { anchor: { x: 30, y: 400 }, placement: 'popover' });
  assert.equal(sheet.style.top, '406px');
  openSheet('agent-actions', '240');
  assert.equal(sheet.style.top, '152px');
  openSheet('main', '500');
  assert.equal(sheet.dataset.placement, undefined);
  assert.equal(shade.dataset.placement, undefined);
  assert.equal(sheet.style.top, '');
});

test('resize, outside click and Escape dismiss a popover, and Escape restores the trigger', () => {
  const { openSheet, sheet, shade, window, document } = fixture();
  let focused = false;
  const anchor = {
    isConnected: true, focus() { focused = true; },
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 50, bottom: 50, width: 40, height: 40 }),
  };
  const open = () => openSheet('windows', '80', { anchor, placement: 'popover' });
  open();
  window.dispatchEvent(new Event('resize'));
  assert.ok(!sheet.classList.contains('open'));
  open();
  shade.onclick();
  assert.ok(!sheet.classList.contains('open'));
  open();
  const escape = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
  document.dispatchEvent(escape);
  assert.ok(escape.defaultPrevented && focused);
  assert.ok(!sheet.classList.contains('open'));
});

test('narrow or unanchored menus and hidden triggers use the existing sheet', () => {
  const anchor = { x: 50, y: 50 };
  const phone = fixture(false);
  phone.openSheet('ov-scope', '80', { anchor, placement: 'popover' });
  assert.equal(phone.sheet.dataset.placement, undefined);
  assert.ok(phone.sheet.classList.contains('open'));
  const wide = fixture();
  wide.openSheet('menu', '80', { placement: 'popover' });
  wide.window.dispatchEvent(new Event('resize'));
  assert.ok(wide.sheet.classList.contains('open'));
  wide.openSheet('menu', '80', {
    placement: 'popover', anchor: { isConnected: true, getBoundingClientRect: () => ({ width: 0, height: 0 }) },
  });
  assert.equal(wide.sheet.dataset.placement, undefined);
});
