import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../app/js/sheet-menus.js', import.meta.url), 'utf8');
function fixture() {
  const renders = [], warnings = [];
  let computer = { key: 'direct:A', id: 'A' };
  const context = vm.createContext({
    currentComputer: () => computer, currentApp: 'devin', APP_VERSION: 'v599', connGen: 1, ws: {},
    viewSel: 'devin|backend|same-id', selectedConversation: { serial: 1 },
    sheetEpoch: 1, sheetKind: 'menu', menuSheetKind: 'model',
    registerSheetLifecycle() {}, finishPending() {}, lruPut: (cache, key, value) => cache.set(key, value),
    status: message => warnings.push(message), saveDraft() {},
  });
  const api = vm.runInContext(source + `
    showMenu = (kind, items) => renders.push({kind, items});
    showSettings = sections => renders.push(sections);
    showParams = message => renders.push(message);
    ({ menuCacheKey, menuCache, receiveMenu, receiveSettingSheet, trackSettingsCommand,
      captureSettingOwner, ownsSettingReply, retireBackgroundSettingReply })`,
  Object.assign(context, { renders }));
  const send = (t, kind) => {
    const message = { t, kind };
    assert.equal(api.trackSettingsCommand(message), true);
    return message;
  };
  const model = (request, value) => api.receiveMenu({
    t: 'menu', kind: request.kind, requestId: request.requestId, sel: context.viewSel, items: [value],
  });
  return { api, context, send, model, renders, warnings, selectComputer: () => { computer = { key: 'hub:B', id: 'B' }; } };
}

test('model menus cache and render by computer, transport selection and connection generation', () => {
  const { api, context, send, model, renders, selectComputer } = fixture();
  const a = send('openMenu', 'model'), aKey = api.menuCacheKey('model');
  model(a, 'model-A');
  assert.equal(api.menuCache.get(aKey).items[0], 'model-A');

  const old = send('openMenu', 'model');
  selectComputer();
  const bKey = api.menuCacheKey('model');
  assert.notEqual(aKey, bKey);
  assert.equal(api.menuCache.has(bKey), false);
  model(old, 'stale-A');
  assert.equal(renders.length, 1);
  model(send('openMenu', 'model'), 'model-B');
  assert.equal(api.menuCache.get(bKey).items[0], 'model-B');

  context.viewSel = 'devin|actual-desktop-window|same-id';
  assert.notEqual(api.menuCacheKey('model'), bKey);
  const desktop = send('openMenu', 'model');
  context.connGen++;
  context.ws = {};
  model(desktop, 'stale-before-reconnect');
  assert.equal(renders.length, 2);
  assert.equal(api.menuCache.has(api.menuCacheKey('model')), false);
});

test('old menu picks and replies are invalid even after returning to the same selection', () => {
  const { api, context, send, model, renders } = fixture();
  const owner = api.captureSettingOwner(), read = send('openMenu', 'model');
  context.selectedConversation.serial += 2;
  assert.equal(api.ownsSettingReply(owner), false);
  model(read, 'old-menu');
  const current = send('openMenu', 'model');
  context.sheetEpoch += 2;
  model(current, 'closed-menu');
  assert.deepEqual(renders, []);
});

test('legacy settings and parameters are only consumed by their originating surface', () => {
  const { api, context, send, renders } = fixture();
  send('settings');
  const oldSocket = context.ws;
  context.viewSel = 'devin|backend|other-id';
  assert.equal(api.trackSettingsCommand({ t: 'settings' }), false, 'cannot distinguish two untagged replies on one socket');
  api.receiveSettingSheet({ t: 'settings', sections: ['wrong binding'] });
  assert.deepEqual(renders, []);
  send('settings');
  api.receiveSettingSheet({ t: 'settings', sections: ['right binding'] });
  assert.deepEqual(renders, [['right binding']]);

  send('params');
  api.retireBackgroundSettingReply(oldSocket, { t: 'params' });
  context.connGen++;
  send('params');
  context.sheetEpoch++;
  api.receiveSettingSheet({ t: 'params', sections: ['old sheet'] });
  assert.deepEqual(renders, [['right binding']]);
});
