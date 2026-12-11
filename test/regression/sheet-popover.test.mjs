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
  const background = { tagName: 'MAIN', inert: false };
  const alreadyInert = { tagName: 'ASIDE', inert: true };
  document.body = { classList: wide ? classes('wide') : classes(), children: [background, alreadyInert] };
  const attributes = new Map();
  const stops = [];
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
    setAttribute(name, value) { attributes.set(name, value); },
    querySelector: () => null,
    querySelectorAll: () => stops,
    removeAttribute(name) { attributes.delete(name); },
    focus() { document.activeElement = this; }, contains: element => element === sheet || stops.includes(element),
  };
  const buttons = { askOk: {}, askNo: {}, askAlternate: {} };
  const computer = { key: 'A', device: 'device-A' };
  const ctx = vm.createContext({
    window, document, I18N: { tr: value => value }, $: id => id === 'sheet' ? sheet : id === 'shade' ? shade : buttons[id],
    esc: String, currentComputer: () => computer, connGen: 1, viewSel: 'session-A', mode: 'chat', selectedConversation: { serial: 1 },
    cancelAnimationFrame() {}, clearTimeout() {}, finishPending() {},
    projectEntry: null, pendingProjectReveal: null, menuRefreshFrame: 0, menuPending: null,
    menuRequest: 0, menuSheetKind: '', deviceListTimer: 0, agentActionTarget: null, docsPending: null,
  });
  vm.runInContext(source, ctx);
  return { ...ctx, ctx, buttons, computer, sheet, shade, attributes, background, alreadyInert, stops, register: vm.runInContext('registerSheetLifecycle', ctx) };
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

test('modal traps Tab, restores prior focus, and cleans up once per surface exit', () => {
  const { openSheet, closeSheet, document, sheet, stops, attributes, background, alreadyInert, register } = fixture();
  const control = () => ({
    isConnected: true, getClientRects: () => [1], closest: () => null,
    focus() { document.activeElement = this; },
  });
  const trigger = control(), first = control(), last = control();
  const transitions = [];
  register('settings', { leave: (_, next) => transitions.push(next) });
  trigger.focus();
  openSheet('settings', '80');
  assert.equal(attributes.get('role'), 'dialog');
  assert.equal(attributes.get('aria-modal'), 'true');
  assert.equal(background.inert, true);
  assert.equal(document.activeElement, sheet);
  stops.push(first, last);
  const key = (name, shiftKey = false) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: name, shiftKey });
    document.dispatchEvent(event);
    assert.ok(event.defaultPrevented);
  };
  key('Tab');
  assert.equal(document.activeElement, first);
  key('Tab', true);
  assert.equal(document.activeElement, last);
  stops.length = 0;
  openSheet('settings', '120');
  assert.deepEqual(transitions, []);
  key('Escape');
  closeSheet();
  assert.deepEqual(transitions, [null]);
  assert.equal(document.activeElement, trigger);
  assert.equal(background.inert, false);
  assert.equal(alreadyInert.inert, true);
  assert.equal(sheet.inert, true);
});

test('popover is non-modal and closes when keyboard focus leaves without stealing it', () => {
  const { openSheet, document, sheet, attributes, background } = fixture();
  const outside = { isConnected: true, focus() { document.activeElement = outside; } };
  openSheet('menu', '80', { anchor: { x: 50, y: 50 }, placement: 'popover' });
  assert.equal(attributes.has('aria-modal'), false);
  assert.equal(background.inert, false);
  outside.focus();
  class FocusEvent extends Event { get target() { return outside; } }
  document.dispatchEvent(new FocusEvent('focusin'));
  assert.equal(sheet.classList.contains('open'), false);
  assert.equal(document.activeElement, outside);
});


test('scoped confirmation cannot act after selection, device, or navigation changes', async () => {
  const { ask, ctx, document, sheet, buttons, computer } = fixture();
  let result = ask('test', 'OK', true);
  buttons.askOk.onclick();
  assert.equal(await result, true);
  for (const change of [
    () => { ctx.viewSel = 'session-B'; },
    () => { computer.device = 'device-B'; },
    () => { ctx.selectedConversation.serial++; },
    () => { ctx.connGen++; },
    () => { ctx.mode = 'terminal'; },
  ]) {
    result = ask('test', 'OK', true);
    change();
    document.dispatchEvent(new Event('composer-state'));
    assert.equal(sheet.classList.contains('open'), false);
    buttons.askOk.onclick();
    assert.equal(await result, false);
  }
  result = ask('test', 'OK', true);
  ctx.viewSel = 'without-event';
  buttons.askOk.onclick();
  assert.equal(await result, false, 'click-time scope check also handles silent changes');
  result = ask('local preference', 'OK');
  ctx.viewSel = 'another-session';
  buttons.askOk.onclick();
  assert.equal(await result, true, 'target-independent dialogs retain their behavior');
});
