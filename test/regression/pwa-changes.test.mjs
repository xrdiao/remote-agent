import { agentFlag } from './fixtures/pwa-driver-flags.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../app/js/sheet-menus.js', import.meta.url), 'utf8');
const changesSheet = source.slice(source.indexOf('let changeFiles ='), source.indexOf('function showParams('));

test('the composer shows only a file icon and count, and opens session changes on click', () => {
  const history = fs.readFileSync(new URL('../../app/js/history.js', import.meta.url), 'utf8');
  const elements = { changeNotice: { hidden: true }, queueBar: { classList: { toggle() {} } }, pickDiff: {} };
  const sent = [];
  const context = vm.createContext({
    agentFlag, $: id => elements[id], queuedMessages: () => ({ count: 0 }), currentApp: 'codex',
    chatStale: false, lastChat: { changes: { add: 10, del: 2 } }, sheetKind: null, I18N: { lang: 'zh' },
    hiddenChangeNotices: new Set(), changeNoticeKey: () => 'thread', noteChatLayoutChange() {},
    esc: String, status() {}, send: message => sent.push(message), Event,
    document: { body: { classList: { contains: () => false } }, dispatchEvent() {} },
  });
  const render = vm.runInContext([
    source.slice(source.indexOf('function fileEntryIcon('), source.indexOf('function showDocs(')),
    history.slice(history.indexOf('function renderQueue('), history.indexOf('let queueEditRequest')),
    history.slice(history.indexOf('function requestSessionChanges('), history.indexOf("$('sessionQuick').onclick")),
    'renderQueue',
  ].join('\n'), context);

  render(false, [], [], false, 3);
  const { changeNotice } = elements;
  assert.equal(changeNotice.hidden, false);
  assert.match(changeNotice.innerHTML, /aria-label="改动 3 个文件"><svg[^]*<\/svg><span>3<\/span><\/button>$/);
  assert.doesNotMatch(changeNotice.innerHTML, /\+10|−2|查看 Diff/);
  changeNotice.onclick({ target: { closest: selector => selector === '[data-changes]' } });
  assert.deepEqual(sent.map(message => message.t), ['changes']);

  render(false, [], [], false, 0);
  assert.equal(changeNotice.hidden, true);
  render(false, [], [], true, 3);
  assert.equal(changeNotice.hidden, true);
  context.chatStale = true;
  render(false, [], [], false, 3);
  assert.equal(changeNotice.hidden, true);
});

function renderChanges(files, historical = true) {
  let markup;
  const { showChanges, openedFiles } = vm.runInNewContext(changesSheet + '\n({ showChanges, openedFiles: () => changeFiles })', {
    status() {}, finishPending() {}, esc: String,
    openSheet: (_kind, html) => { markup = html; },
  });
  showChanges({ historical, actions: [], files });
  return { markup, openedFiles: openedFiles() };
}

test('historical changes without line counts still show the file and omit stats', () => {
  const { markup } = renderChanges([{ name: 'patch.txt', diff: '@@ -1 +1 @@\n-old\n+new' }, { name: 'binary.png', add: null, del: undefined }]);
  assert.match(markup, /会话修改记录（2）/);
  assert.match(markup, /data-chopen="patch\.txt"/);
  assert.match(markup, /data-chopen="binary\.png"/);
  assert.doesNotMatch(markup, /undefined|null|class="(?:add|del|sub)"/);
});

test('change stats display numeric zero, native signed counts and partial data', () => {
  const { markup } = renderChanges([
    { name: 'counts.txt', add: 0, del: 14 },
    { name: 'signed.txt', add: '+3', del: '−0' },
    { name: 'partial.txt', add: '未获取', del: 2 },
  ]);
  assert.match(markup, /data-chopen="counts\.txt"[^<]*<span class="lbl">counts\.txt<span class="sub"><span class="add">\+0<\/span> <span class="del">-14<\/span>/);
  assert.match(markup, /data-chopen="signed\.txt"[^<]*<span class="lbl">signed\.txt<span class="sub"><span class="add">\+3<\/span> <span class="del">-0<\/span>/);
  assert.match(markup, /data-chopen="partial\.txt"[^<]*<span class="lbl">partial\.txt<span class="sub"><span class="del">-2<\/span>/);
  assert.doesNotMatch(markup, /未获取|undefined/);
});

test('session history combines exact paths, sums known counts and retains all diffs in order', () => {
  const first = '@@ -1 +1 @@\n-old\n+middle', next = '@@ -1 +1 @@\n-middle\n+new';
  const { markup, openedFiles } = renderChanges([
    { name: 'src/file.txt', add: 2, del: 0, diff: first },
    { name: 'other/file.txt', add: 7, del: 1 },
    { name: 'src/file.txt', add: '+3', del: '-4', diff: next },
    { name: 'src/file.txt', add: null },
  ]);
  assert.match(markup, /会话修改记录（2）/);
  assert.equal(markup.match(/data-chopen="src\/file\.txt"/g)?.length, 1);
  assert.match(markup, /src\/file\.txt<span class="sub"><span class="add">\+5<\/span> <span class="del">-4<\/span>/);
  assert.deepEqual(Array.from(openedFiles, row => row.name), ['src/file.txt', 'other/file.txt']);
  assert.equal(openedFiles[0].diff, `${first}\n${next}`);
});

test('native keep and undo retain the original row indexes', () => {
  const files = [{ name: 'duplicate.txt' }, { name: 'duplicate.txt' }];
  const { markup, openedFiles } = renderChanges(files, false);
  assert.equal(openedFiles, files);
  assert.equal(markup.match(/data-chopen="duplicate\.txt"/g)?.length, 2);
  assert.match(markup, /data-ch="0".*data-act2="keep".*data-ch="1".*data-act2="undo"/);
});
