import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { buildOverviewGraph } from '../../app/js/overview-graph.js';
import { mobilePath } from '../../server/hub/mobile-protocol.mjs';

const read = name => fs.readFileSync(new URL('../../' + name, import.meta.url), 'utf8');

const directComputer = { id: 'aaaaaaaaaaaaaaaa', key: 'direct', device: 'direct-device', token: 'direct-token' };
const hub = { id: 'A'.repeat(32), url: 'https://hub.test' };
const hubComputer = { id: 'bbbbbbbbbbbbbbbb', key: 'hub:fixture', hub, relay: hub.url + '/c/bbbbbbbbbbbbbbbb' };
const noop = () => {};

function browser(globals = {}) {
  const values = new Map(), nodes = new Map();
  const element = () => ({ addEventListener: noop, setAttribute: noop, querySelectorAll: () => [], querySelector: () => ({ hidden: false }), contains: () => false, elements: { kind: { value: 'node' } }, isConnected: true });
  const context = vm.createContext({
    registerSheetLifecycle() {},
    readUiPreference:key=>{try{return JSON.parse(values.get(key)??'{}');}catch{return {}; }},
    URL, URLSearchParams, AbortController, AbortSignal, TextEncoder, atob, performance, setTimeout, clearTimeout,
    addEventListener: noop,
    window: { addEventListener: noop }, navigator: { userAgent: '', onLine: true },
    document: { addEventListener: noop, visibilityState: 'visible', createElement: element, body: {
      append: noop, classList: { contains: () => false },
    } },
    location: new URL('https://pwa.test/'), sessionStorage: { getItem: () => null },
    store: { get: key => values.get(key) ?? null, set: (key, value) => values.set(key, value) },
    $: id => {
      if (!nodes.has(id)) nodes.set(id, element());
      return nodes.get(id);
    },
    directComputer, hubComputer, hub, sheetKind: '',
    ...globals,
  });
  return {
    context, values, nodes,
    run: code => vm.runInContext(code, context),
    load: (...files) => files.forEach(file => vm.runInContext(read('app/js/' + file + '.js'), context, { filename: file + '.js' })),
  };
}

test('Hub directory shares each computer ID with direct connections and projects Hub only into graph', () => {
  const mobile = read('app/js/hub-mobile.js');
  const direct = { id: 'aaaaaaaaaaaaaaaa', key: 'direct', relay: 'https://direct.test' };
  const viaHub = { id: 'bbbbbbbbbbbbbbbb', hub: { id: 'hub1' }, key: 'proxy', name: 'B' };
  const context = vm.createContext({ store: { get: () => null }, direct, viaHub });
  vm.runInContext(mobile, context);
  const merged = vm.runInContext('mergeHubComputers([direct], [viaHub, { ...direct, key: "shadow" }, viaHub])', context);
  assert.deepEqual(Array.from(merged, row => row.key), ['direct', 'proxy']);
  assert(merged.every(row => /^[a-f0-9]{16}$/.test(row.id)));
  const model = buildOverviewGraph([{ ...direct, name: 'A', online: true, direct: true }], [], '', {
    id: 'hub1', name: 'Hub', url: 'https://hub.test', computers: [{ id: direct.id, name: 'A' }, viaHub],
    peerGrants: [{ source: direct.id, target: viaHub.id, scope: 'ra:read' }],
  });
  assert.equal(model.active, 0);
  assert.equal(model.nodes.filter(row => row.kind === 'hub').length, 1);
  assert.equal(model.nodes.filter(row => row.kind === 'computer').length, 2);
  const node = model.nodes.find(row => row.kind === 'hub');
  assert.equal(model.links.filter(edge => edge.source === node.id).length, 2);
  const grant = model.links.find(edge => edge.grant);
  assert.equal(grant.grant, 'ra:read');
  assert.equal(model.nodes.find(n => n.id === grant.source).comp, direct.id);
  assert.equal(model.nodes.find(n => n.id === grant.target).comp, viaHub.id);
  assert.equal(buildOverviewGraph([], []).nodes.length, 0);
});

test('a Hub notification records its selection before saving computers and preserves it after a directory refresh', () => {
  const opened = [];
  const ui = browser({ suspendComputerConnections: noop, resumeComputerConnections: noop, dropComputerSocket: noop,
    ovConversationOpened: (mark, target) => opened.push([mark, target.computer]) });
  ui.values.set('computers', JSON.stringify([directComputer]));
  ui.load('hub-mobile', 'net', 'notify');
  ui.run(`projectMobileHub(hub, { devices: [{ computer_id: hubComputer.id, online: true, pwa: 'enabled' }] });
    saveComputers(loadComputers(), mobileHubRows[0].key);
    rememberNotice(JSON.stringify({ computer: hubComputer.id, win: 'cursor', windowId: 'window', threadId: 'thread' }));
    projectMobileHub(hub, { devices: [{ computer_id: hubComputer.id, online: true, pwa: 'enabled' }] });`);
  const selected = ui.run('currentComputer()');
  assert.deepEqual([selected.win, selected.windowId, selected.threadId], ['cursor', 'window', 'thread']);
  assert.equal(ui.values.get('window'), 'cursor');
  assert.deepEqual(JSON.parse(ui.values.get('computers')), [directComputer]);
  assert.deepEqual(opened, [[true, hubComputer.id]]);
});

test('Hub websocket authorization closes stop retries and direct sockets keep their existing close behavior', async () => {
  const retries = [];
  const ui = browser({
    WebSocket: class {}, ws: null, authed: false, computerResumeReady: Promise.resolve(), chatPreviewReady: Promise.resolve(),
    computerResumes: new Map(), ovStOf: () => ({}), ovRender: noop, clearComputerRetry: noop,
    saveComputerResume: noop, waitFileSave: noop, disconnectPendingSends: noop,
    loadComputers: () => [hubComputer, directComputer], autoRetry: computer => retries.push(computer.id),
  });
  ui.load('computer-connection');
  for (const [computer, code, phase, previous] of [
    ['hubComputer', 4401, 'auth'], ['hubComputer', 4403, 'auth', 'identity'], ['hubComputer', 1006, 'offline'],
    ['directComputer', 4403, 'offline'], ['directComputer', 4001, 'auth'],
  ]) {
    const link = await ui.run(`openComputerSocket(${computer}, 'https://relay.test')`);
    const before = retries.length;
    if (previous) link.phase = previous;
    link.socket.readyState = 3;
    link.socket.onclose({ code });
    assert.equal(link.phase, phase, computer + ' ' + code);
    assert.equal(retries.length - before, phase === 'offline' ? 1 : 0);
    link.socket.close = noop;
  }
});

test('Hub diagnosis checks its public health response, and direct diagnosis still checks publication and relay', async () => {
  const calls = [];
  let healthy = true;
  const ui = browser({ fetch: async (url, init) => {
    calls.push([url.origin, url.pathname, init.credentials]);
    return { ok: true, json: async () => url.pathname === '/healthz' ? { ok: healthy } : { self: true } };
  }, state: {} });
  ui.load('hub-mobile', 'net');
  assert.match(await ui.run('diagnoseConnection(hubComputer, state)'), /Hub 服务可达/);
  assert.deepEqual(calls.splice(0), [[hub.url, '/healthz', 'omit']]);
  assert.deepEqual(Array.from(ui.context.state.checks, check => [check.key, check.st]), [['net', 'ok'], ['hub', 'ok']]);
  healthy = false;
  assert.match(await ui.run('diagnoseConnection(hubComputer, state)'), /Hub 健康检查未通过/);
  calls.length = 0;
  assert.match(await ui.run("diagnoseConnection({ relay: 'https://relay.test' }, state)"), /两个网址现在都正常/);
  assert.deepEqual(calls.map(call => call.slice(0, 2)), [['https://pwa.test', '/url.json'], ['https://relay.test', '/url.json']]);
});

test('Hub management stays separate from direct node enrollment, and Select All skips Hub computers', () => {
  let selected = hubComputer, html = '';
  const ui = browser({
    currentComputer: () => selected, loadComputers: () => [directComputer, hubComputer],
    loadDirectComputers: () => [directComputer], bindAgentManagementSheetEvents: noop,
    showComputers: noop, showViewportTrace: noop, ovIsOverview: () => true, notifyOn: false,
    activeFusionController: null, currentApp: '', currentAppName: '', lastChat: null, agentNames: {},
    supportsCapability: () => false, I18N: { tr: s => s }, esc: String, themeName: () => 'auto',
    nativeNotify: () => false, APP_VERSION: 'v588', CONN_HOST_SVG: '', openSheet: (_kind, text) => { html = text; },
  });
  ui.load('agent-catalog');
  const core = read('app/js/core.js');
  ui.run(core.slice(core.indexOf('const agentUi'), core.indexOf('const store')));
  ui.load('sheet-devices', 'sheet-main-menu');
  ui.run('bindAutostartSwitch = () => {}; showMainMenu()');
  assert.match(html, /data-act="hubSettings"/);
  assert.doesNotMatch(html, /data-act="(?:logout|devices|computerHubSettings)"/);
  selected = directComputer;
  ui.run('showMainMenu()');
  assert.match(html, /data-act="logout"/);
  assert.match(html, /data-act="devices"/);
  assert.match(html, /data-act="computerHubSettings"/);
  assert.match(html, /data-act="hubSettings"/);
  ui.run("prepareListManagement('computers'); handleListAction('all')");
  assert.deepEqual(Array.from(ui.run('listManagement.selected')), [directComputer.key]);
});

test('Hub settings distinguish older relays from computers with control turned off', () => {
  const ui = browser({ currentComputer: () => hubComputer, esc: String, mobileHub: hub, mobileHubError: '',
    mobileHubEvents: [], mobileHubStatus: { devices: [{ computer_id: directComputer.id, name: 'Old relay', online: true, pwa: 'unsupported', file_transfer: true }] },
    refreshMobileHub: () => Promise.resolve(), openSheet: noop, sheetKind: 'hub-manager' });
  ui.load('sheet-devices');
  ui.nodes.set('hubAdminGrant', null);
  ui.run('showHubSettings()');
  assert.match(ui.nodes.get('hubAdminContent').innerHTML, /在线 · 需更新中继/);
  assert.match(ui.nodes.get('hubAdminContent').innerHTML, new RegExp('data-hub-revoke="node" data-hub-id="' + directComputer.id + '"'));
  ui.run("mobileHubStatus.devices[0].pwa = 'disabled'; showHubSettings()");
  assert.match(ui.nodes.get('hubAdminContent').innerHTML, /在线 · 操控未开启/);
});

test('cross-computer transfer stays on direct routes, including saved resumptions', () => {
  const other = { id: 'cccccccccccccccc', key: 'second-direct', device: 'second-device' };
  const ui = browser({ loadComputers: () => [directComputer, other, hubComputer], fmtSize: String });
  ui.load('transfer');
  assert.deepEqual(Array.from(ui.run('transferPeerComputers()'), row => row.key), [directComputer.key, other.key]);
  ui.run("transferComputer = directComputer; transferSelection.set('file', {}); renderTransferPeer()");
  assert.equal(ui.nodes.get('transferPeer').hidden, false);
  const record = { id: 'saved', target: hubComputer.id, sourceDevice: directComputer.device, targetDevice: 'old-device', offset: 0 };
  ui.values.set('transfer-peer-records', JSON.stringify({ [directComputer.id]: record, [hubComputer.id]: record }));
  ui.run('renderTransferPeer()');
  assert.equal(ui.nodes.get('transferPeer').hidden, true);
  ui.run('transferComputer = hubComputer; renderTransferPeer()');
  assert.equal(ui.run('currentTransferPeer()'), undefined);
  assert.equal(ui.nodes.get('transferPeer').hidden, true);
  assert.equal(mobilePath('GET', '/api/hub'), false);
  assert.equal(mobilePath('GET', '/api/transfer/peer?id=saved'), false);
  assert.equal(mobilePath('POST', '/api/transfer/peer'), false);
  assert.equal(mobilePath('POST', '/api/transfer/peer-source'), false);
  assert.equal(mobilePath('POST', '/api/transfer/upload'), true);
});

test('Hub admin GET omits JSON content type and old browser pairing explains unsupported Ed25519', async () => {
  const calls = [];
  const publicKey = 'p'.repeat(59), pin = createHash('sha256').update(publicKey).digest('hex');
  const ui = browser({
    crypto: { getRandomValues: bytes => webcrypto.getRandomValues(bytes), subtle: {
      digest: (...args) => webcrypto.subtle.digest(...args),
      importKey: async () => { throw new DOMException('fixture', 'NotSupportedError'); },
    } },
    authB64: bytes => Buffer.from(bytes).toString('base64url'), entryBodyDigest: async () => 'digest',
    signEntry: async () => 'signature', invite: '123-456',
    fetch: async (url, init) => {
      calls.push([new URL(url).pathname, init]);
      return { ok: true, json: async () => ({ issuer: hub.url, hub_key: publicKey, proof: 's'.repeat(86) }) };
    },
  });
  ui.load('hub-mobile', 'net');
  await ui.run("mobileHubRequest(hub, 'status')");
  await ui.run("mobileHubRequest(hub, 'open-enrollment', { kind: 'node' })");
  assert.equal(calls[0][1].headers['content-type'], undefined);
  assert.equal(calls[1][1].headers['content-type'], 'application/json');
  await assert.rejects(ui.run("authorizeMobileHub(hub.url, 'Fixture')"), /Ed25519.*升级浏览器或系统 WebView/);
  assert.deepEqual(calls.map(call => call[0]), ['/api/hub-window/status', '/api/hub-window/open-enrollment', '/api/hub-window/identity']);
});

test('Hub admin entry labels default to browser and platform while remaining editable', () => {
  const android = browser({ navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/123.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv8l', onLine: true } });
  android.load('hub-mobile');
  assert.equal(android.run('defaultMobileHubLabel()'), 'Chrome · Android');
  const ios = browser({ navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile Safari/604.1',
    platform: 'iPhone', onLine: true } });
  ios.load('hub-mobile');
  assert.equal(ios.run('defaultMobileHubLabel()'), 'Safari · iOS');
  const sheet = read('app/js/sheet-devices.js');
  assert.match(sheet, /name="label" maxlength="80"/);
  assert.match(sheet, /form\.elements\.label\.value/);
});

test('transient Hub refresh failures preserve live proxy sockets; only auth failure or user disconnect closes them', async () => {
  let status = 503;
  const ui = browser();
  ui.load('hub-mobile');
  ui.run('var dropped = 0; var closed = 0; dropComputerSocket = () => { dropped++; }');
  ui.context.crypto = { getRandomValues: bytes => bytes };
  ui.context.authB64 = () => 'nonce';
  ui.context.signEntry = async () => 'signature';
  ui.context.entryBodyDigest = async () => 'body-digest';
  ui.context.location = { origin: 'https://pwa.test' };
  ui.context.fetch = async () => ({ ok: false, status, json: async () => ({ error: status === 401 ? 'expired admin' : 'temporary upstream failure' }) });
  ui.run(`
    mobileHub = { id: hub.id, url: hub.url, hubKey: 'fixture' };
    mobileHubStatus = { devices: [{ computer_id: hubComputer.id, online: true }] };
    mobileHubRows = [{ key: hubComputer.key, hubOnline: true }];
    mobileHubSocket = { close() { closed++; } };
  `);
  await ui.run('refreshMobileHub(true).catch(() => null)');
  assert.equal(ui.run('dropped'), 0);
  assert.equal(ui.run('closed'), 0);
  assert.equal(ui.run('mobileHubRows[0].hubOnline'), true);
  assert.equal(ui.run('mobileHubStatus.devices.length'), 1);

  status = 401;
  ui.run('mobileHubRead = null; mobileHubAt = 0');
  await ui.run('refreshMobileHub(true).catch(() => null)');
  assert.equal(ui.run('mobileHubError'), 'expired admin');
  assert.equal(ui.run('dropped'), 1);
  assert.equal(ui.run('closed'), 1);
  assert.equal(ui.run('mobileHubRows[0].hubOnline'), false);
  assert.equal(ui.run('mobileHubStatus'), null);

  ui.context.currentComputer = () => null;
  ui.context.ovPoll = () => {};
  ui.run(`
    mobileHub = { id: hub.id, url: hub.url, hubKey: 'fixture' };
    mobileHubStatus = { devices: [{ computer_id: hubComputer.id, online: true }] };
    mobileHubRows = [{ key: hubComputer.key, hubOnline: true }];
    mobileHubSocket = { close() { closed++; } };
    mobileHubRead = null; mobileHubAt = 0;
  `);
  status = 503;
  await ui.run('disconnectMobileHub().catch(() => null)');
  assert.equal(ui.run('mobileHub'), null);
  assert.equal(ui.run('mobileHubRows.length'), 0);
  assert.equal(ui.run('dropped'), 2);
  assert.equal(ui.run('closed'), 2);
});

test('Hub authorization link opens the owner form without a credential or automatic submission', () => {
  let requests = 0;
  const historyCalls = [];
  const ui = browser({
    esc: String, currentComputer: () => null, openSheet: noop, sheetKind: 'hub-manager',
    location: new URL('https://pwa.test/ra/#hub-authorize=https%3A%2F%2Fhub.test&kind=owner&other=keep'),
    history: { replaceState: (...args) => historyCalls.push(args) },
    fetch: async () => { requests++; throw Error('unexpected pairing request'); },
  });
  ui.load('hub-mobile', 'sheet-devices');
  assert.equal(ui.run('parseMobileHubAuthorization("#hub-authorize=http%3A%2F%2Fhub.test")'), null);
  ui.run('openHubAuthorizationLink()');
  const html = ui.nodes.get('hubAdminContent').innerHTML;
  assert.match(html, /name="url"[^>]*value="https:\/\/hub\.test"/);
  assert.doesNotMatch(html, /name="code"/);
  assert.match(html, /type="submit"\s*>申请 Hub 授权/);
  assert.equal(requests, 0);
  assert.equal(historyCalls[0][2], '/ra/#other=keep');
});

test('Hub node save retains edited values across focus changes and incoming snapshots', async () => {
  const edits = { alias: { value: 'edited-worker' }, tags: { value: 'gpu, lab' },
    inbound: { value: 'read' }, can_control_peers: { checked: true }, peer_targets: { value: 'worker2' } };
  const handlers = new Map(), requests = [];
  const section = { querySelector: selector => edits[selector.match(/"([^"]+)"/)[1]] };
  const button = { tagName: 'BUTTON', dataset: { nodeSave: directComputer.id }, closest: () => section };
  let renders = 0, html;
  const content = {
    isConnected: true, contains: node => node === button,
    get innerHTML() { return html; }, set innerHTML(value) { html = value; renders++; },
    addEventListener: (kind, fn) => handlers.set(kind, fn),
    querySelectorAll: selector => selector === '[data-node-save]' ? [button] : [],
  };
  const ui = browser({
    esc: String, currentComputer: () => hubComputer, openSheet: noop, sheetKind: 'hub-manager',
    mobileHub: hub, mobileHubError: '', mobileHubEvents: [],
    mobileHubStatus: { devices: [{ computer_id: directComputer.id, alias: 'old-worker', online: true, inbound: 'control', can_control_peers: true }], principals: [] },
    refreshMobileHub: async () => {},
    mobileHubRequest: async (_hub, action, body) => { requests.push({ action, body }); },
  });
  ui.nodes.set('hubAdminContent', content);
  ui.load('sheet-devices');
  ui.run('showHubSettings()');
  assert.equal(renders, 1);
  assert.equal(handlers.has('focusout'), false);
  handlers.get('input')();
  ui.context.document.activeElement = button;
  ui.run('hubManagerRender()');
  ui.context.document.activeElement = null;
  ui.run('hubManagerRender()');
  assert.equal(renders, 1);
  button.onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].action, 'set-node');
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].body)), { target: directComputer.id, alias: 'edited-worker', tags: ['gpu', 'lab'], inbound: 'read', can_control_peers: true, peer_targets: ['worker2'] });
  assert.equal(renders, 2);
});

test('read-only Hub nodes remain online and allow display commands only', () => {
  const ui = browser({ dropComputerSocket: noop });
  ui.load('hub-mobile');
  ui.run("projectMobileHub(hub, { devices: [{ computer_id: hubComputer.id, online: true, pwa: 'enabled', inbound: 'read', effective_access: 'read' }] })");
  assert.equal(ui.run('mobileHubRows[0].hubOnline'), true);
  assert.equal(ui.run('mobileHubRows[0].hubReadOnly'), true);
  assert.equal(ui.run("hubDisplayAllowed(mobileHubRows[0], { t: 'ping' })"), true);
  assert.equal(ui.run("hubDisplayAllowed(mobileHubRows[0], { t: 'send' })"), false);
  ui.run("projectMobileHub(hub, { devices: [{ computer_id: hubComputer.id, online: true, pwa: 'enabled', inbound: 'off', effective_access: 'none' }] })");
  assert.equal(ui.run('mobileHubRows[0].hubOnline'), false);
});
