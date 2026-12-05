import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const read = name => fs.readFile(new URL('../../app/' + name, import.meta.url), 'utf8');
const [core, gate, notify, overview, sheets, relay, css, overviewCss, icon] = await Promise.all(
  ['js/core.js','js/gate.js','js/notify.js','js/overview.js','js/sheet-agents.js','js/relay-events.js','css/chat.css','css/overview.css','logo-agy.svg'].map(read));
const block = (text, from, to) => text.slice(text.indexOf(from), text.indexOf(to));
const project = '/synthetic/desktop-project';
const shell = () => {
  const entry = { id: 'pc', name: 'Fixture', c: { key: 'pc' } };
  const metadata = new Map();
  const link = { metadata, binding: null };
  const fixture = {
    metadata, link, I18N: { tr: value => value }, ovList: [entry],
    ovSt: new Map([[entry.id, { data: { windows: [] } }]]), linkForComputerKey: () => link,
    currentComputer: () => ({ ...entry.c, id: 'pc', windowId: 'desktop', threadId: '' }),
    currentApp: 'agy', authed: true, windowReady: true, selectedConversation: {}, openSheet(_kind, html) { fixture.html = html; },
  };
  const ctx = vm.createContext(fixture);
  vm.runInContext(block(core, 'const localRuntimeApps', 'const store')
    + '\n' + core.match(/^const esc = .*$/m)[0] + '\n'
    + block(overview, 'const ovAg =', 'const ovLogo')
    + block(overview, 'const ovTarget =', 'const ovNativeKey')
    + block(gate, 'function agentAvailabilityNote(', 'function connLaunchNote(')
    + block(sheets, 'function showComputerActions(', 'function agentButton(')
    + block(notify, 'function winTargetReady(', 'function finishWinBinding('), ctx);
  return { fixture, run: source => vm.runInContext(source, ctx) };
};

function targets(html) {
  return Array.from(html.matchAll(/data-computer-target="([^"]+)"/g),
    ([, attr]) => JSON.parse(attr.replaceAll('&quot;', '"').replaceAll('&amp;', '&')));
}

test('Antigravity phone picker uses one official mark and keeps both project routes', () => {
  const { fixture, run } = shell();
  fixture.metadata.set('windows', { list: [{ app:'agy', id:'agy' }] });
  fixture.ovSt.get('pc').data.windows.push(
    { app:'agy', win:'agy', windowId:'/synthetic/cli' },
    { app:'agy', win:'agy', windowId:'desktop', workspace:project, project:'Desktop project', transportLabel:'Desktop', projectAddressed:true });
  run("showComputerActions('pc', 'agy')");
  assert.match(fixture.html, /class="paramBtn isReady cur" data-computer-app="agy"/);
  assert.match(fixture.html, /选择 Agent/);
  const tab = fixture.html.match(/data-computer-app="agy"[^>]+>([\s\S]+?)<\/button>/)[1];
  assert.equal(tab.match(/<img/g).length, 1);
  assert.doesNotMatch(tab, /on-dark|on-light/);
  assert.match(tab, /logo-agy\.svg\?v=583/);
  assert.match(css, /data-logo="agy".*logo-agy\.svg\?v=583/);
  assert.match(overviewCss, /minmax\(128px, 1fr\)/);
  assert.match(icon, /viewBox="0 0 180 180"/);
  assert.deepEqual(targets(fixture.html), [
    { computer:'pc', win:'agy', windowId:'/synthetic/cli' },
    { computer:'pc', win:'agy', windowId:'desktop', threadId:'', project:{ root:project } },
  ]);
  assert.match(relay, /querySelector\('\[data-computer-app\]\[aria-pressed="true"\]'\)/);
  assert.equal(run(`winTargetReady({ computer:'pc', win:'agy', windowId:'desktop', project:{ root:${JSON.stringify(project)} } })`), false);
  fixture.link.binding = { projectRoot: project };
  assert.equal(run(`winTargetReady({ computer:'pc', win:'agy', windowId:'desktop', project:{ root:${JSON.stringify(project)} } })`), true);
});

test('Agent picker suppresses idle window noise and preserves actionable setup and connection errors', () => {
  const { fixture, run } = shell();
  const setAgent = (app, reason) => fixture.metadata.set('agentCatalog', { agents: [{ app, reason }] });
  setAgent('devin', 'Devin 窗口未打开');
  run("showComputerActions('pc', 'devin')");
  assert.doesNotMatch(fixture.html, /窗口未打开|请先打开此 Agent/);
  setAgent('devin', '真实连接失败');
  run("showComputerActions('pc', 'devin')");
  assert.match(fixture.html, /真实连接失败/);
  setAgent('agy', 'agy_authentication_failed');
  run("showComputerActions('pc', 'agy')");
  assert.match(fixture.html, /请在电脑上登录 Antigravity CLI/);
  setAgent('agy', 'agy_cli_unavailable');
  run("showComputerActions('pc', 'agy')");
  assert.match(fixture.html, /请在电脑上安装 Antigravity CLI/);
});
