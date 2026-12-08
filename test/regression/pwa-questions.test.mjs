import { agentFlag } from './fixtures/pwa-driver-flags.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { acpQuestionCards, receiveAcpElicitation } from '../../server/drivers/shared/acp-elicitation.mjs';
import { openCodeQuestionCard } from '../../server/drivers/opencode/questions.mjs';

const read = name => fs.readFileSync(new URL(`../../app/${name}`, import.meta.url), 'utf8');
const history = read('js/history.js'), core = read('js/core.js'), chat = read('js/chat.js'), fusion = read('js/fusion.js');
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
    addEventListener() {}, contains: () => false, querySelector: selector => selector === '.qnCard' ? card : null,
    querySelectorAll: () => [], setAttribute() {},
  };
  const context = { agentFlag, $: () => bar, document: { body: { classList: { contains: () => false } }, querySelectorAll: () => [] },
    esc: value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]),
    I18N: { tr: value => value },
    currentApp: app, agentNames: { agy: 'Antigravity', cursor: 'Cursor', devin: 'Devin', codex: 'Codex' },
    viewSel: `${app}|window|thread`, questionCompose: null, chatStale: false,
    selectedConversation: { navigation: null }, lastChat: null, currentComputer: () => ({ id: 'computer' }),
    setQuestionCompose() {}, updateComposeCompact() {}, PRIMARY: /allow/i,
    list: { addEventListener() {} }, desktopOperations: { remove() {} }, crypto, CSS: { escape: String } };
  const api = vm.runInNewContext([
    slice(chat, '/* Native interactions', 'const thoughtFull'),
    slice(chat, 'function buttonsHtml(', 'function paintItemActions('),
    slice(history, '// Only the active selection', '// Small stroke icons'),
    slice(fusion, 'function fusionNativeScope(', "document.addEventListener('submit', event => {\n  const form = event.target.closest('[data-fusion-native-card]"),
    '({ chatQuestionState, renderQuestions, fusionNativeHtml, fusionNativeScope, nativeCardKey, questionScope, nativeRequestContract, readQuestionField, questionEnterAllowed, syncNativeCards, nativeCardStates, settleFusionNative, finishQuestion, questionSubmissions })',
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

test('ACP frames project explicit action roles, optional choices and typed schema fields into PWA', () => {
  const client = { generation: 1 };
  const turn = { client, binding: { threadId: 'thread' }, requestId: 'request', pending: new Map() };
  const schema = { type: 'object', required: ['secret'], properties: {
    scope: { type: 'string', title: 'Scope', description: 'Description', oneOf: [{ const: 'tests', title: 'Tests', description: 'Keep coverage' }] },
    secret: { type: 'string', format: 'password', minLength: 3, pattern: '^.+$' },
    count: { type: 'integer', minimum: 0, maximum: 10 },
    enabled: { type: 'boolean', default: false },
  } };
  const receive = (id, params) => receiveAcpElicitation(client, { id, method: 'elicitation/create',
    params: { sessionId: 'thread', message: 'Scope', ...params } }, () => turn, () => {});
  receive(41, { requestedSchema: schema });
  receive(42, { mode: 'url' });
  for (const app of ['agy', 'cursor', 'devin']) {
    const view = questionView(app), qs = acpQuestionCards(turn, app);
    const [request, unsupported] = qs.requests;
    assert.deepEqual(request.buttons.map(({ role, action }) => [role, action]), [
      ['submit', 'accept'], ['decline', 'decline'], ['cancel', 'cancel'],
    ]);
    assert.equal(request.fields[0].required, false);
    assert.equal(request.fields[1].required, true);
    assert.equal(unsupported.buttons[0].disabled, true);
    view.paint({ waiting: 'q:', questions: qs });
    const html = view.bar.innerHTML;
    assert.equal((html.match(/>Scope</g) || []).length, 1);
    assert.match(html, /Scope.*Description.*value="tests".*Tests.*Keep coverage.*不选择/);
    assert.match(html, /data-required="true".*data-minlength="3".*type="password"/);
    assert.match(html, /type="number".*min="0".*max="10".*value="false" checked/);
    assert.doesNotMatch(html, /<select|data-question-custom|data-question-role="skip"/);
    assert.match(html, /data-action="0" data-question-role="submit".*提交.*拒绝.*取消/);
  }
});

test('legacy async action labels preserve the original wire index and do not invent skip', () => {
  const { nativeRequestContract } = questionView('codex');
  const [legacy, modern] = [
    { id: 'async-message:one', fields: [{ label: 'Scope', type: 'text' }], buttons: [{ label: 'Skip' }, { label: 'Send' }, { label: 'Send' }] },
    { id: 'async:two', kind: 'question', fields: [{ label: 'Scope', required: true }], buttons: [{ n: 17, role: 'submit', label: 'Submit' }] },
  ].map(nativeRequestContract);
  assert.deepEqual(JSON.parse(JSON.stringify(legacy.actions.map(({ n, role }) => [n, role]))), [[2, 'submit']]);
  assert.equal(legacy.fields[0].options[0].legacyAction, 0);
  assert.equal(legacy.fields[0].options[1].legacyAction, 1);
  assert.equal(modern.actions[0].n, 17);
});

test('pending permissions and question forms can coexist in the local question bar', () => {
  const view = questionView('devin');
  view.paint({ waiting: 'q:', questions: { codex: true, src: 'devin', requests: [
    { id: 'acp-question:fixture', kind: 'question', text: 'Choose scope', fields: [], buttons: [{ label: 'Accept' }] },
  ] }, items: [{ i: 'permission:fixture', src: 'devin', t: 'Shell command', b: ['Once', 'Reject'], actions: ['once', 'reject'] }] });
  assert.match(view.bar.innerHTML, /data-native-card="request:acp-question:fixture".*Choose scope.*data-native-card="permission:fixture".*Shell command/s);
});

test('Cursor desktop approvals use the same card while retaining the native tool and action IDs', () => {
  const view = questionView('cursor');
  view.paint({ readonly: true, items: [{ i: 'tool-item', src: 'cursor', cmd: 'Read status', approvalId: 'tool-call',
    b: ['Run', 'Skip'], actions: ['tool-call:accept', 'tool-call:reject'] }] });
  assert.match(view.bar.innerHTML, /data-native-card="approval-item:tool-call".*Read status.*data-item="tool-item".*data-action-id="tool-call:accept"/s);
  view.paint({ items: [{ i: 'tool-item', src: 'cursor', t: 'Read status' }] });
  assert.equal(view.bar.classList.contains('show'), false);
});

test('legacy desktop choice and paging acknowledgements leave the form usable', () => {
  const view = questionView('devin');
  const key = view.nativeCardKey(view.questionScope(), 'list:legacy');
  for (const part of ['option', 'prev', 'next']) {
    view.nativeCardStates.set(key, { status: 'pending' });
    view.questionSubmissions.set(part, { key, message: { t: 'question', part } });
    view.finishQuestion({ requestId: part, ok: true });
    assert.equal(view.nativeCardStates.get(key).status, 'updated');
  }
});

test('Fusion uses the same questionnaire controls for local and remote native requests', () => {
  const view = questionView('opencode');
  const questions = [{ header: 'Checks', question: 'Which checks?', custom: false, options: [{ label: 'Tests' }] },
    { question: 'Additional checks?', multiple: true, options: [{ label: 'Lint', description: '<example>' }] }];
  const local = view.fusionNativeHtml({ openCodeQuestions: [{ requestID: 'same', questions }] });
  const peer = view.fusionNativeHtml({ remoteWaiting: { kind: 'question', id: 'same', questions, detail: 'truncated JSON' } });
  for (const html of [local, peer]) {
    assert.match(html, /data-opencode-question="same".*type="radio".*type="checkbox".*&lt;example&gt;.*data-opencode-custom/s);
    assert.equal(html.match(/data-opencode-custom/g)?.length, 1);
  }
  assert.match(local, /name="reject"/);
  assert.doesNotMatch(peer, /name="reject"|textarea|remoteAnswers/);
  const legacy = detail => view.fusionNativeHtml({ remoteWaiting: { kind: 'question', id: 'same', detail } });
  assert.match(legacy(JSON.stringify(questions)), /type="radio".*type="checkbox"/s);
  assert.match(legacy('[{"question":'), /未收到完整的远端问题/);
});

test('native card state is isolated by conversation, Fusion run, binding and native turn', () => {
  const view = questionView('opencode');
  const attempt = { attemptId: 'attempt', bindingId: 'binding', native: { threadId: 'thread', turnId: 'turn' } };
  const scope = view.fusionNativeScope({ computer: 'computer', id: 'run' }, attempt);
  const id = 'form:request', key = view.nativeCardKey(scope, id);
  const others = [
    view.nativeCardKey(view.questionScope(), id),
    view.nativeCardKey(view.fusionNativeScope({ computer: 'computer', id: 'other-run' }, attempt), id),
    view.nativeCardKey(view.fusionNativeScope({ computer: 'computer', id: 'run' }, { ...attempt, bindingId: 'other-binding' }), id),
    view.nativeCardKey(view.fusionNativeScope({ computer: 'computer', id: 'run' }, { ...attempt, native: { ...attempt.native, turnId: 'other-turn' } }), id),
  ];
  for (const candidate of [key, ...others]) view.nativeCardStates.set(candidate, { draft: new Map([[0, { value: candidate }]]), status: 'pending' });
  view.settleFusionNative({ nativeKey: key }, { ok: false, message: 'Try again' });
  assert.equal(view.nativeCardStates.get(key).status, 'error');
  assert.equal(view.nativeCardStates.get(key).draft.get(0).value, key);
  view.settleFusionNative({ nativeKey: key }, { unknown: true });
  assert.equal(view.nativeCardStates.get(key).status, 'unknown');
  for (const other of others) assert.equal(view.nativeCardStates.get(other).status, 'pending');
  view.settleFusionNative({ nativeKey: key }, { ok: true });
  assert.equal(view.nativeCardStates.get(key).status, 'sent');
  assert.equal(view.nativeCardStates.get(key).draft.get(0).value, key);
  view.syncNativeCards(['computer', 'fusion', 'run'], new Set([key]));
  assert.equal(view.nativeCardStates.has(others[0]), true);
  assert.equal(view.nativeCardStates.has(others[1]), true);
  assert.equal(view.nativeCardStates.has(others[2]), false);
  assert.equal(view.nativeCardStates.has(others[3]), false);
  view.syncNativeCards(scope, new Set());
  assert.equal(view.nativeCardStates.has(key), false);
});

test('shared question fields fold a custom answer into its original field and ignore IME Enter', () => {
  const view = questionView('opencode');
  const field = (multiple, chosen, custom) => ({ dataset: { multiple, field: '7' },
    querySelectorAll: () => chosen.map(value => ({ value, dataset: {} })),
    querySelector: selector => selector === '[data-question-custom]' && custom != null ? { value: custom } : null });
  assert.equal(view.readQuestionField(field('false', ['Old'], ' Custom ')).value, 'Custom');
  assert.equal(JSON.stringify(view.readQuestionField(field('true', ['Tests', 'Lint'], 'Tests')).value), '["Tests","Lint"]');
  assert.equal(view.readQuestionField(field('false', [], '')).value, '');
  assert.equal(view.readQuestionField(field('false', ['One'], null)).n, 7);
  assert.equal(view.questionEnterAllowed({ isComposing: true }, false), false);
  assert.equal(view.questionEnterAllowed({ keyCode: 229 }, false), false);
  assert.equal(view.questionEnterAllowed({}, true), false);
  assert.equal(view.questionEnterAllowed({ shiftKey: true }, false), false);
  assert.equal(view.questionEnterAllowed({}, false), true);
});

test('OpenCode native projection keeps closed choices, descriptions and rejection', () => {
  const view = questionView('opencode');
  const card = openCodeQuestionCard({ id: 'current', questions: [{ question: 'Scope', header: 'Scope', custom: false,
    options: [{ label: 'Tests', description: 'Run checks' }] }] });
  assert.equal(card.fields[0].required, true);
  assert.equal(card.fields[0].allowCustom, false);
  assert.equal(card.fields[0].options[0].value, 'Tests');
  view.paint({ waiting: 'question', items: [card], questions: { src: 'opencode', ids: ['current'] } });
  assert.match(view.bar.innerHTML, />Scope<.*Run checks.*拒绝/);
  assert.equal((view.bar.innerHTML.match(/>Scope</g) || []).length, 1);
  assert.doesNotMatch(view.bar.innerHTML, /data-question-custom/);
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
