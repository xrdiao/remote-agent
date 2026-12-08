import { agentFlag } from './fixtures/pwa-driver-flags.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import test from 'node:test';
import vm from 'node:vm';

await import('../../server/overview.mjs');
const { Session } = await import('../../server/session.mjs');
const { resolveRoute } = await import('../../server/routes.mjs');
const { dispatchAgentControl } = await import('../../server/agent/control.mjs');
const { methods: menus } = await import('../../server/agent/menus.mjs');
const { bindingMethods } = await import('../../server/session/navigation.mjs');
const { cdpRead } = await import('../../server/cdp.mjs');
const { navigation } = await import('../../server/drivers/cursor/ui.mjs');
const { devinAcpChat } = await import('../../server/drivers/devin/acp/ui.mjs');
const { grokUi } = await import('../../server/drivers/cursor/acp/ui.mjs');
const { claudeAccountUsage } = await import('../../server/drivers/claude/transcript.mjs');

const source = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
function view(app, nativeTransport = '') {
  const sent = [];
  return { app, nativeTransport, cdp: null, editorCdp: null, sel: 1, threadId: 'fixture', windowId: 'backend',
    connectionView: { matchesDelivery: () => true }, sent, emit: m => sent.push(m), liveRead: () => false,
    selectionKey() { return [this.app, this.windowId, this.threadId].join('|'); },
    withFocus() { assert.fail('backend route requested desktop focus'); },
  };
}

test('Devin and Grok ACP PWA ancillary reads stay on the selected backend and return typed empty responses', async () => {
  for (const app of ['devin', 'cursor']) {
    const s = view(app, 'backend');
    s.dispatch = Session.prototype.dispatch;
    s.nativeProject = homedir();
    const sel = s.selectionKey();
    for (const t of ['attachments', 'changes', 'usage', 'mentionQuery']) {
      assert.equal(resolveRoute(s, t).native, true, t);
      await Session.prototype.handleSelected.call(s, { t, sel, q: 'file', seq: 8 });
    }
    assert.deepEqual(s.sent[0], { t: 'attachments', sel, list: [] });
    assert.equal(s.sent[1].sel, sel);
    assert.deepEqual(s.sent[1].files, []);
    assert.deepEqual(s.sent[3].accountQuota.buckets, []);
    assert.equal(s.sent[3].accountQuota.state, 'not_configured');
    assert.deepEqual(s.sent[4], { t: 'mentions', sel, q: 'file', seq: 8, rows: [] });
    assert.equal(dispatchAgentControl(s, { t: 'fixture' }, { run: () => 'selected' }), 'selected');
    assert.equal(await dispatchAgentControl(s, { t: 'usage', sel: 'stale' }), undefined);
    assert.equal(await dispatchAgentControl(s, { t: 'mentionQuery', sel: 'stale' }), undefined);
    assert.equal(s.sent.length, 5);
  }
});

test('ACP assistants deliver Markdown text under the original native message ID', () => {
  for (const toChat of [devinAcpChat, grokUi.chat]) {
    const history = { config: {}, rows: [{ role: 'assistant', nativeId: 'native-reply', blocks: [
      { type: 'text', text: 'First ' }, { type: 'text', text: '**answer**' },
    ] }] };
    assert.deepEqual(toChat({ threadId: 'fixture' }, history, undefined, [], 80).items, [
      { k: 'assistant', i: 'native-reply', order: 0, t: 'First **answer**', bodyFormat: 'markdown' },
    ]);
  }
});

test('Cursor local thread without a window opens the desktop project and explicit Grok remains backend', async () => {
  const root = homedir();
  const s = { ...view('devin', 'backend'), useProject: (...args) => args };
  const local = { id: 'cursor', project: { root }, threadId: 'editor-thread' };
  assert.deepEqual(await bindingMethods.attach.call(s, local, []),
    [root, false, 'editor-thread', '', '', { desktopApp: 'cursor' }]);
  assert.deepEqual(await bindingMethods.attach.call(s, { id: 'cursor', project: { root }, newSession: true }, []),
    [root, true, '', '', '', { desktopApp: 'cursor' }]);
  assert.equal(navigation.explicitBackendAttach({ id: 'cursor', projectSwitch: true }), undefined);
  const explicit = { id: 'cursor', windowId: 'backend', projectSwitch: true };
  assert.equal(navigation.explicitBackendAttach(explicit), explicit);
});

test('a missing desktop debug listener launches the project with the configured port and reports launch failure', async () => {
  const file = source('server/agent/projects.mjs');
  const start = file.indexOf('  async useProject('), end = file.indexOf('\n  },', start);
  const root = homedir(), launches = [];
  const methods = vm.runInNewContext('({' + file.slice(start, end + '\n  },'.length) + '})', {
    cdpRead: { getStore: () => undefined }, safeHomePath: () => ({ real: root }),
    AGENT_REGISTRY: { cursor: { navigation: {} } }, agentDefinitions: {}, EDITORS: [{ app: 'cursor', url: 'http://localhost:9190' }],
    fetch: async () => { throw Error('debug listener down'); },
    orderedProjectWindows: (_app, pages) => pages,
    openFolder: async (...args) => { launches.push(args); throw Error('unsupported startup argument'); },
    AbortSignal, URL, awaitCdpRead: async () => {}, setTimeout: resolve => { resolve(); },
  });
  await assert.rejects(methods.useProject.call(view('devin'), root, false, 'editor-thread', '', '', { desktopApp: 'cursor' }),
    /项目窗口启动失败.*unsupported startup argument.*端口 9190/);
  assert.deepEqual(launches, [[root, 'cursor', true, true]]);
});

test('windowless usage accepts live delivery and drops aborted or replaced selections', async () => {
  const s = view('agy', 'acp');
  await menus.fetchUsage.call(s, { manual: false });
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].t, 'usage');
  await cdpRead.run(AbortSignal.abort(), () => menus.fetchUsage.call(s, { manual: false }));
  s.connectionView.matchesDelivery = () => false;
  await menus.fetchUsage.call(s, { manual: false });
  assert.equal(s.sent.length, 1);
  for (const nativeTransport of ['', 'agy:desktop']) {
    const selected = view('agy', nativeTransport);
    await dispatchAgentControl(selected, { t: 'usage' });
    const account = selected.sent.find(row => row.accountQuota)?.accountQuota;
    assert.ok(account);
    assert.deepEqual(account.buckets, []);
  }
  const opencode = view('opencode');
  await dispatchAgentControl(opencode, { t: 'usage', automatic: true });
  assert.deepEqual(opencode.sent.find(row => row.accountQuota).accountQuota.buckets, []);
});

test('Claude maps SDK utilization and its reset, leaving percentages absent with status alone', () => {
  const read = claudeAccountUsage({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0,
    resetsAt: 1796400000, observedAt: 1796390000000 });
  assert.equal(read.limits[0].pct, 0);
  assert.equal(read.limits[0].basis, 'used');
  assert.notEqual(read.limits[0].reset, '');
  assert.equal(read.updated, 1796390000000);
  assert.equal(claudeAccountUsage({ status: 'allowed' }).missing, true);
});

test('Cursor desktop usage keeps independent reset times and normalizes ARIA ranges', () => {
  const file = source('server/drivers/shared/page/settings.js');
  const settings = file.slice(file.indexOf('  const usageLabels'), file.indexOf('\n\n\n  // Full xterm'));
  const attr = (properties, parentElement) => ({
    getAttribute: key => properties[key] ?? null, hasAttribute: key => key in properties, parentElement,
  });
  const nav = attr({ 'aria-label': '套餐与用量' });
  const bar = (name, min, now, max, text) => attr({ 'aria-label': name, 'aria-valuemin': min, 'aria-valuenow': now, 'aria-valuemax': max },
    { ...attr({}), innerText: text, querySelectorAll: () => [1] });
  const bars = [bar('5 小时', 10, 60, 110, '50% remaining\nResets Tuesday'), bar('每周', 0, 0, 100, '已用 0%\n星期五重置')];
  const panel = { innerText: 'CURRENT PLAN\nPro\nResets Tuesday\n星期五重置',
    querySelectorAll: selector => selector.startsWith('button') ? [nav] : selector === '[role=progressbar]' ? bars : [] };
  const usage = vm.runInNewContext(settings + '\n({ target: usageNavTarget(), data: readUsage() })',
    { settingsPanel: () => panel, vis: () => true, center: e => e === nav, cellText: () => '', fullText: e => e.innerText || '' });
  assert.equal(usage.target, true);
  assert.deepEqual(JSON.parse(JSON.stringify(usage.data.limits)), [
    { label: '5 小时', kind: 'limit', basis: 'remaining', pct: 50, reset: 'Resets Tuesday' },
    { label: '每周', kind: 'limit', basis: 'used', pct: 0, reset: '星期五重置' },
  ]);
});

test('Devin desktop keeps native zero and reset, skips unknown quotas and refreshes only when requested', async () => {
  const file = source('server/drivers/devin/page/composer.js');
  const code = file.slice(0, file.indexOf('  const DEVIN_MODES'));
  let listener, calls = 0, planStatus = { dailyQuotaRemainingPercent: 0, dailyQuotaResetAtUnix: 1796400000 };
  const api = {
    auth: {
      onDidChangeUserStatus(fn) { listener = fn; return () => { listener = null; }; },
      getUserStatusBinaryBase64: () => 'AA==',
    },
    executeCommand: async () => { calls++; listener(); },
  };
  const read = vm.runInNewContext(code + '\nreadDevinUsage', {
    atob, doc: { getElementById: () => null },
    devinAccountServices: () => ({ api, UserStatus: { fromBinary: () => ({ planStatus }) } }),
  });
  const cached = await read();
  assert.equal(cached.cached, true);
  assert.equal(cached.limits.length, 1);
  assert.equal(cached.limits[0].pct, 0);
  assert.notEqual(cached.limits[0].reset, '');
  assert.equal(calls, 0);
  assert.ok((await read(true)).updated > 0);
  assert.equal(calls, 1);
  planStatus = {};
  assert.equal((await read()).missing, true);
});

test('usage panel spells out unsupported accounts and renders zero correctly', () => {
  const host = new Map();
  const node = key => {
    if (!host.has(key)) host.set(key, { textContent: '', title: '', querySelectorAll: () => [], setAttribute() {},
      parentElement: { style: { setProperty() {} }, dataset: {} } });
    return host.get(key);
  };
  const events = [], sheets = [], usage = source('app/js/sheet-usage.js');
  const code = usage.slice(0, usage.indexOf('function closePerfPanel()'));
  let supportsUsage = true;
  const ui = vm.runInNewContext(code + '\n({renderQuota, showUsageDetails, renderContext, renderPerfChip})', {
    agentFlag, $: node, esc: String, quotaCache: new Map(), quotaKey: () => 'fixture', lastChat: null,
    currentComputer: () => ({ id: 'fixture' }), viewSel: 'agy|backend|fixture', document: { dispatchEvent() {}, addEventListener() {} },
    I18N: { tr: s => s }, Event, openSheet: (_kind, html) => sheets.push(html),
    closeSheet() {}, status() {}, send: m => events.push(m), supportsCapability: key => key === 'usage' && supportsUsage,
    performance: { now: () => 100 }, clearTimeout, setTimeout: () => 1,
  });
  ui.renderQuota({ quota: [], limits: [], missing: true, detail: 'No account quota from native source' });
  ui.showUsageDetails();
  assert.match(sheets.at(-1), /No account quota from native source/);
  node('refreshUsage').onclick();
  assert.equal(events[0].t, 'usage');
  supportsUsage = false;
  ui.showUsageDetails();
  assert.doesNotMatch(sheets.at(-1), /id="refreshUsage"/);
  ui.renderQuota({ quota: [], limits: [{ label: '5 小时额度', basis: 'used', pct: 100 }] });
  assert.match(node('quotaMeters').innerHTML, /data-n="0"/);
  ui.renderContext({ source: 'fixture', used: 12, limit: 100, pct: 12, updated: 100 });
  ui.showUsageDetails();
  assert.match(sheets.at(-1), /12 \/ 100 tokens/);
  assert.match(node('meterCtx').title, /上次调用/);
  ui.renderPerfChip({ source: 'fixture', runId: 'call', unit: 'tokens', rate: 10 });
  assert.equal(node('perfChip').title, '本次平均');
  ui.renderPerfChip({ source: 'fixture', runId: 'turn', usageId: 'turn', unit: 'tokens', rate: 10 });
  assert.equal(node('perfChip').title, '轮次平均');
});

test('chat width rules constrain action buttons, text, images and tables and idle hue uses a single token', () => {
  const chat = source('app/css/chat.css'), tokens = source('app/css/tokens.css'), overview = source('app/css/overview.css');
  assert.match(chat, /#items \{ min-width: 0; max-width: 100%;/);
  assert.match(chat, /#items :where\(button\) \{ max-width: 100%; white-space: normal; overflow-wrap: anywhere;/);
  assert.match(chat, /\.thinking \.thbtn \{[^}]+align-items: flex-start;[^}]+white-space: normal;/);
  assert.match(chat, /\.thinking \.tht \{[^}]+overflow-wrap: anywhere;/);
  assert.match(chat, /\.thinking \.tha \{ flex: none; white-space: nowrap;/);
  assert.match(chat, /\.codebox \{[^}]+max-width: 100%;/);
  assert.match(chat, /markdown\) (?:img|table) \{[^}]+max-width: 100%;/g);
  const script = source('app/js/chat.js');
  const actionHtml = vm.runInNewContext(
    script.slice(script.indexOf('function nativeActionHtml('), script.indexOf('function nativePermissionKey('))
      + script.slice(script.indexOf('function buttonsHtml('), script.indexOf('function paintItemActions('))
      + "\nbuttonsHtml(['Run fixture'], 'fixture-item', ['once'])",
    { esc: String, PRIMARY: /^run/i },
  );
  assert.match(actionHtml, /class="msg-action primary" data-item="fixture-item"/);
  assert.match(tokens, /:root \{[\s\S]+--status-idle: #8DBBE3;/);
  assert.match(tokens, /:root\[data-theme="light"\] \{[\s\S]+--status-idle: #3973A3;/);
  assert.match(overview, /\.ov-st-idle \{ --sc: var\(--status-idle\)/);
  assert.match(overview, /\.fusion-tone-idle \{ --fusion-state: var\(--status-idle\)/);
  assert.doesNotMatch(overview, /--ov-idle-edge/);
  assert.match(source('app/js/overview.js'), /\['idle', '空闲', 'var\(--status-idle\)'/);
});
