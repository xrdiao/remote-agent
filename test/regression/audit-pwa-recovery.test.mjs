import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL('../../app/' + name, import.meta.url), 'utf8');
function fragment(name, from, to) {
  const source = read('js/' + name + '.js');
  const start = source.indexOf(from), end = source.indexOf(to, start + 1);
  assert(start >= 0 && end > start);
  return source.slice(start, end);
}

test('textarea-normalized mixed files retain separators outside edits', () => {
  const project = vm.runInNewContext(fragment('files', 'function projectEditorText(', 'function refreshEditorDraft(') + '\nprojectEditorText');
  const source = '\ufefffirst\r\nsecond\nthird\rlast';
  const base = '\ufefffirst\nsecond\nthird\nlast';
  assert.equal(project(source, base, base, '\r\n'), source);
  assert.equal(project(source, base, base.replace('second', 'changed'), '\r\n'), '\ufefffirst\r\nchanged\nthird\rlast');
  assert.equal(project(source, base, base.replace('second', 'insert\nsecond'), '\r\n'), '\ufefffirst\r\ninsert\nsecond\nthird\rlast');
  assert.equal(project('plain', 'plain', 'plain\nadded', '\r\n'), 'plain\r\nadded');
});

function notificationHarness({ queued = '', native = '', authenticated = false } = {}) {
  const sent = [], modeChanges = [], messages = [];
  let computers = [{ id: 'current', key: 'c', win: 'codex' }, { id: 'second', key: 'd', win: 'codex' }];
  let key = 'c';
  const socket = { readyState: 1 };
  const link = { authed: true, expectedId: 'current', socket, metadata: new Map(), computer: computers[0] };
  const context = vm.createContext({
    window: { AgentRemoteApp: { takeOpenWin() { const once = native; native = ''; return once; } } },
    location: { origin: 'https://fixture.test' }, URL, URLSearchParams,
    currentComputer: () => computers.find(c => c.key === key), loadComputers: () => computers,
    saveComputers: list => { computers = list; }, useComputer: index => { key = computers[index].key; context.authed = false; },
    store: { set() {} }, ovConversationOpened() {}, status: msg => messages.push(msg), closeSheet() {},
    setMode: (mode, restore) => { modeChanges.push({ mode, restore }); context.mode = mode; },
    winTargetReady: () => false, selectedConversation: {}, connGen: 1, pendingNotice: queued,
    mode: 'terminal', currentApp: 'codex', authed: authenticated, ws: socket,
    conn: {}, draftEpoch: '', draftRevision: 0, draftAckRevision: 0, requestedComputerAuth: '', sheetKind: null,
    document: { dispatchEvent() {} }, Event, legacyAgentLibrary: () => [],
    ungate() {}, connHostOk() {}, startComputerUpdates() {}, resumeTerminal: () => sent.push({ t: 'resumeTerminal' }),
    send: message => { sent.push(message); return true; },
  });
  const navigation = fragment('notify', 'function noticeTarget(', 'let winBinding =');
  const resume = read('js/connection-resume.js').split('function receiveForegroundAuthorization(')[1];
  const core = read('js/core.js');
  const catalog = read('js/agent-catalog.js') + '\n' + core.slice(core.indexOf('const agentNames'), core.indexOf('const store'));
  vm.runInContext(catalog + '\n' + navigation + '\nfunction receiveForegroundAuthorization(' + resume, context);
  const authorize = () => context.receiveForegroundAuthorization(link, { id: link.expectedId, ok: true, resumed: true,
    mode: 'terminal', selection: { id: 'codex', threadId: 'previous' } });
  return { context, authorize, sent, modeChanges, messages, link };
}

const target = (computer = 'current') => JSON.stringify({ computer, win: 'codex', windowId: 'backend', threadId: 'requested' });

test('cold Web and native notification targets win over reopening the last terminal', () => {
  for (const flags of [{ queued: target() }, { native: target() }]) {
    const h = notificationHarness(flags);
    h.authorize();
    assert.deepEqual(h.modeChanges, [{ mode: 'chat', restore: false }]);
    assert.equal(h.sent.find(packet => packet.t === 'attach').threadId, 'requested');
    assert(!h.sent.some(packet => packet.t === 'resumeTerminal'));
    assert.equal(h.context.pendingNotice, '');
    assert.equal(h.context.openPendingNotice(), false);
  }
  const normal = notificationHarness();
  normal.authorize();
  assert(normal.sent.some(packet => packet.t === 'resumeTerminal'));
  assert(!normal.sent.some(packet => packet.t === 'attach'));
});

test('a warm terminal notice switches mode and a second-computer target survives selection', () => {
  const same = notificationHarness({ authenticated: true });
  assert.equal(same.context.openWin(target()), true);
  assert.equal(same.sent[0].threadId, 'requested');
  assert.deepEqual(same.modeChanges, [{ mode: 'chat', restore: false }]);
  const second = notificationHarness({ authenticated: true });
  assert.equal(second.context.openWin(target('second')), true);
  assert.equal(second.sent.length, 0);
  assert.equal(second.context.pendingNotice, target('second'));
  second.link.expectedId = 'second';
  second.authorize();
  assert.equal(second.sent.find(packet => packet.t === 'attach').threadId, 'requested');
  assert.equal(second.context.pendingNotice, '');
  const missing = notificationHarness({ authenticated: true });
  assert.equal(missing.context.openWin(target('unpaired')), false);
  assert.equal(missing.sent.length, 0);
  assert.equal(missing.messages.length, 1);
});

test('terminal remains subscribed while suppressing notifications only when chat is shown', () => {
  const sent = [];
  const socket = {};
  const context = vm.createContext({
    mode: 'terminal', ws: socket, authed: true,
    document: { visibilityState: 'visible', body: { classList: { contains: name => name === 'conv' } } },
    ovComposerReady: () => false, send: packet => sent.push(packet),
  });
  vm.runInContext(fragment('overview', 'function conversationVisible(', 'function ovShowConversation(')
    + fragment('connection-resume', 'function ovVisible(', 'function startComputerUpdates('), context);
  context.ovVisible();
  context.mode = 'chat';
  context.ovVisible();
  context.document.visibilityState = 'hidden';
  context.ovVisible();
  assert.deepEqual(sent.map(({ v, watching, background }) => ({ v, watching, background })), [
    { v: true, watching: false, background: false },
    { v: true, watching: true, background: false },
    { v: false, watching: false, background: true },
  ]);
});

test('terminal requires one receipt per draft and keeps unknown sends bound across a new subscription', () => {
  const sent = [], pendingSends = new Map(), draftVersions = new Map([['draft', 1]]);
  const context = vm.createContext({
    currentComputer: () => ({ id: 'computer' }), activeDraft: 'draft', currentTerminalId: 'pty',
    terminalSubscription: 'original', text: { value: 'echo output' }, draftVersions, pendingSends,
    terminalAvailable: () => true, saveDraft() {},
    sendReceipt(value, terminal) {
      const requestId = String(sent.length + 1);
      pendingSends.set(requestId, { terminal, computer: 'computer', draft: 'draft', text: value, version: draftVersions.get('draft') });
      return { requestId };
    },
    send: message => { sent.push(message); return true; },
    failPendingSend(id) { pendingSends.delete(id); },
    confirmSent(message) { if (!message.pending) pendingSends.delete(message.requestId); },
    terminalInputHistory: new Map(),
  });
  vm.runInContext(fragment('terminal', 'function pendingTerminalSend(', 'function completeTerminalInput(')
   + fragment('terminal', 'function receiveTerminalReceipt(', 'function releaseClosedTerminal('), context);
  const transmit = () => context.sendTerminalInput();
  const receipt = (t, subscription, unknown) => context.receiveTerminalReceipt({ t, id: 'pty', requestId: '1', subscription, unknown }, 'computer');
  transmit();
  transmit();
  assert.equal(sent.length, 1);
  context.terminalSubscription = 'reconnected';
  receipt('termError', 'original', true);
  receipt('termSent', 'reconnected');
  transmit();
  assert.equal(sent.length, 1);
  receipt('termError', 'original', false);
  transmit();
  assert.equal(sent.length, 2);
  context.receiveTerminalReceipt({ t: 'termSent', id: 'pty', requestId: '2', subscription: 'reconnected' }, 'computer');
  draftVersions.set('draft', 2);
  transmit();
  assert.equal(sent.length, 3);
});

test('only a complete matching install can change the cached navigation shell', async () => {
  const origin = 'https://pwa.test';
  const urls = value => new URL(value, origin + '/').href;
  const entries = new Map(), handlers = new Map();
  const installedVersion = /const APP_VERSION = 'v(\d+)'/.exec(read('js/core.js'))?.[1];
  assert(installedVersion, 'core declares the current app version');
  const upgradeVersion = String(Number(installedVersion) + 1);
  const entryHtml = version => '<script src="js/core.js?v=' + version + '"></script>';
  let version = installedVersion, indexVersion = '', online = true;
  const fetch = async request => {
    if (!online) throw Error('disconnected');
    const path = new URL(request.url).pathname;
    if (path === '/' || path === '/index.html')
      return new Response(entryHtml(path === '/index.html' && indexVersion || version));
    return new Response('asset ' + path);
  };
  const cache = {
    async match(key) { return entries.get(typeof key === 'string' ? urls(key) : key.url)?.clone(); },
    async put(key, value) { entries.set(typeof key === 'string' ? urls(key) : key.url, value); },
    async addAll(requests) {
      const responses = await Promise.all(requests.map(async request => [request.url, await fetch(request)]));
      for (const [key, response] of responses) entries.set(key, response);
    },
  };
  const worker = {
    registration: { scope: origin + '/' },
    addEventListener(type, fn) { handlers.set(type, fn); },
    async skipWaiting() {},
  };
  class WorkerRequest extends Request {
    constructor(value, options) { super(urls(value), options); }
  }
  const scope = vm.createContext({ self: worker, location: { origin }, URL, Request: WorkerRequest, fetch,
    importScripts(file) {
      if (file.startsWith('js/agent-catalog.js?')) vm.runInContext(read('js/agent-catalog.js'), scope);
    },
    caches: { async open() { return cache; } } });
  vm.runInContext(read('sw.js'), scope);
  const install = () => {
    let task;
    handlers.get('install')({ waitUntil(value) { task = value; } });
    return task;
  };
  const loadEntry = async entry => {
    let response;
    handlers.get('fetch')({ request: new WorkerRequest(entry), respondWith(value) { response = value; }, waitUntil() {} });
    return (await response).text();
  };

  indexVersion = upgradeVersion;
  await assert.rejects(install(), /App shell version mismatch/);
  assert.equal(entries.size, 0);
  indexVersion = '';
  await install();
  version = upgradeVersion;
  assert.equal(await loadEntry('/'), entryHtml(upgradeVersion));
  online = false;
  assert.equal(await loadEntry('/'), entryHtml(installedVersion));
  assert.equal(await loadEntry('/index.html'), entryHtml(installedVersion));
});
