import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL(`../../app/${name}`, import.meta.url), 'utf8');
const history = read('js/history.js'), core = read('js/core.js'), chat = read('js/chat.js');
const slice = (source, from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));

function questionView(app) {
  const classes = new Set();
  let html = '', card;
  const bar = {
    set innerHTML(value) { html = value; card = value ? { open: /<details class="qnCard" open>/.test(value) } : null; },
    get innerHTML() { return html; },
    classList: {
      toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name),
    },
    contains: () => false, querySelector: selector => selector === '.qnCard' ? card : null,
    querySelectorAll: () => [], setAttribute() {},
  };
  const context = { $: () => bar, document: { body: { classList: { contains: () => false } } }, esc: String,
    currentApp: app, agentNames: { agy: 'Antigravity', cursor: 'Cursor', devin: 'Devin', codex: 'Codex' },
    viewSel: `${app}|window|thread`, questionCompose: null, chatStale: false,
    selectedConversation: { navigation: null }, lastChat: null, currentComputer: () => ({ id: 'computer' }),
    setQuestionCompose() {}, updateComposeCompact() {}, PRIMARY: /allow/i,
    openCodeQuestionSubmissions: new Map(), restoreOpenCodeAnswers() {}, CSS: { escape: String } };
  const api = vm.runInNewContext([
    slice(history, 'let qnSig =', 'function sendQuestion('),
    slice(history, 'function chatQuestionState(', "$('qnBar').onclick ="),
    slice(chat, 'function openCodeQuestionHtml(', 'function openCodeQuestionAnswers('),
    slice(chat, 'function buttonsHtml(', 'function paintItemActions('),
    '({ chatQuestionState, renderQuestions })',
  ].join('\n'), context);
  return { ...api, bar, context, paint(chat, stale = false) {
    context.lastChat = chat;
    context.chatStale = stale;
    api.renderQuestions(api.chatQuestionState(chat, stale, app));
  } };
}

test('Cursor still displays an exact native question when its composer is read-only', () => {
  const view = questionView('cursor');
  const list = [{ id: 'color', text: 'Which color?', options: [{ id: 'blue', label: 'Blue' }] }];
  const chat = { readonly: true, waiting: 'q:', questions: { id: 'tool-a', list } };
  view.paint(chat);
  assert.equal(view.bar.classList.contains('show'), true);
  assert.match(view.bar.innerHTML, /<details class="qnCard" open>.*Which color\?.*data-qi="0" data-oi="0"/);
  view.bar.querySelector('.qnCard').open = false;
  view.paint({ ...chat, questions: { id: 'tool-b', list } });
  assert.equal(view.bar.querySelector('.qnCard').open, true);
  view.paint(chat, true);
  assert.equal(view.bar.classList.contains('show'), false);
  view.paint({ ...chat, questions: { list } });
  assert.equal(view.bar.classList.contains('show'), false);
});

test('Codex and Devin use the native request owner and keep the user-selected fold', () => {
  const request = { id: 'async:fixture', text: 'Confirm inputs', buttons: [{ label: 'Skip' }, { label: 'Send' }], fields: [] };
  const chat = { readonly: true, waiting: 'q:', questions: { codex: true, requests: [request] } };
  for (const app of ['codex', 'devin']) {
    const view = questionView(app);
    const own = { ...chat, questions: { ...chat.questions, ...(app === 'devin' && { src: 'devin' }) } };
    view.paint(own);
    assert.equal(view.bar.classList.contains('show'), true);
    assert.match(view.bar.innerHTML, /Confirm inputs.*data-request="async:fixture"/);
    view.bar.querySelector('.qnCard').open = false;
    view.paint(own);
    assert.equal(view.bar.querySelector('.qnCard').open, false);
    view.paint({ ...own, questions: { ...own.questions, src: 'other' } });
    assert.equal(view.bar.classList.contains('show'), false);
  }
});

test('OpenCode question forms and ACP approvals stay visible in the question bar', () => {
  const opencode = questionView('opencode');
  const form = { k: 'opencodeQuestion', i: 'question:one', requestID: 'one', questions: [{ header: 'Scope', question: 'Choose', options: [{ label: 'Tests' }] }] };
  opencode.paint({ questions: { src: 'opencode', ids: ['one'] }, waiting: 'question', items: [form, { ...form, requestID: 'old' }] });
  assert.equal(opencode.bar.classList.contains('show'), true);
  assert.match(opencode.bar.innerHTML, /data-opencode-question="one"/);
  assert.doesNotMatch(opencode.bar.innerHTML, /data-opencode-question="old"/);

  for (const app of ['agy', 'cursor', 'devin']) {
    const view = questionView(app);
    const items = [{ i: 'permission:permit', src: app, t: 'Shell command', b: ['允许一次', '拒绝'], actions: ['once', 'reject'] }];
    view.paint({ waiting: 'approval', items });
    assert.equal(view.bar.classList.contains('show'), true);
    assert.match(view.bar.innerHTML, /Shell command.*data-item="permission:permit".*data-action-id="once"/);
    view.paint({ items });
    assert.equal(view.bar.classList.contains('show'), false);
  }
});

test('Claude and OpenCode show only their current question form, including multiple choices and custom input', () => {
  const form = { k: 'opencodeQuestion', i: 'question:current', requestID: 'current',
    questions: [{ header: 'Scope', question: 'Choose', multiple: true, options: [{ label: 'Tests' }, { label: 'Lint' }] }] };
  for (const app of ['claude', 'opencode']) {
    const view = questionView(app);
    view.paint({ waiting: 'question', questions: { src: app, ids: ['current'] }, items: [form, { ...form, requestID: 'old' }] });
    assert.match(view.bar.innerHTML, /data-opencode-question="current".*type="checkbox".*data-opencode-custom/s);
    assert.doesNotMatch(view.bar.innerHTML, /data-opencode-question="old"/);
    view.paint({ items: [form] });
    assert.equal(view.bar.classList.contains('show'), false);
  }
});

test('ACP elicitation and Codex async messages reuse a question card with answer inputs', () => {
  for (const [app, id] of [['agy', 'acp-question:one'], ['cursor', 'acp-question:two'], ['devin', 'acp-question:three'], ['codex', 'async-message:one']]) {
    const view = questionView(app);
    const request = { id, kind: 'question', text: 'Choose scope', submitOnly: true,
      fields: [{ type: 'text', label: 'Custom answer', value: '' }], buttons: [{ label: 'Tests' }, { label: 'Send' }] };
    view.paint({ waiting: 'q:', questions: { codex: true, src: app, requests: [request] } });
    assert.match(view.bar.innerHTML, /<details class="qnCard" open>.*Choose scope.*Custom answer.*data-action="0".*Tests/);
    assert.equal(view.bar.classList.contains('show'), true);
    view.paint({ waiting: '', questions: null });
    assert.equal(view.bar.classList.contains('show'), false);
  }
});

test('keyboard layout keeps a positive question height even when Diff and the footer consume the measured room', () => {
  const properties = new Map(), rect = (top, bottom) => ({ getBoundingClientRect: () => ({ top, bottom }) });
  const window = { visualViewport: { offsetTop: 0, height: 110 }, innerHeight: 230 };
  vm.runInNewContext(slice(core, 'function fitViewport(', "window.addEventListener('resize', fitViewport)") + '\nfitViewport()', {
    window, recordViewportTrace() {},
    document: { activeElement: { tagName: 'TEXTAREA' }, querySelector: () => rect(0, 52),
      body: { classList: { contains: () => false, toggle() {} }, style: { setProperty: (name, value) => properties.set(name, value),
        getPropertyValue: name => properties.get(name), removeProperty: name => properties.delete(name) } } },
    $: id => id === 'text' ? { closest: () => rect(56, 230), offsetHeight: 44 } : { clientHeight: 0, offsetHeight: 0 },
  });
  assert.equal(properties.get('--question-max-height'), '78px');
});
