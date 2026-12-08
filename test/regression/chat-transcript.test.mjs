import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { chatItems, transcriptRows } from '../../server/drivers/claude/transcript.mjs';

const source = fs.readFileSync(new URL('../../app/js/chat-transcript.js', import.meta.url), 'utf8');
const chat = fs.readFileSync(new URL('../../app/js/chat.js', import.meta.url), 'utf8');
const catalog = fs.readFileSync(new URL('../../app/js/agent-catalog.js', import.meta.url), 'utf8');
const core = fs.readFileSync(new URL('../../app/js/core.js', import.meta.url), 'utf8');
const ui = catalog + '\n' + core.slice(core.indexOf('const agentNames'), core.indexOf('const store'));
const testable = source.slice(0, source.indexOf("$('chatSearchToggle').onclick"))
  + chat.slice(chat.indexOf('function cleanShellCommand('), chat.indexOf('function renderTool('));
function fakeRow(item, protectedDom = false) {
  const classes = new Set();
  return {
    dataset: { i: item.i },
    querySelector: () => protectedDom ? {} : null,
    classList: {
      contains: name => classes.has(name),
      remove: name => classes.delete(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    },
    setAttribute() {},
  };
}
function model() {
  return vm.runInNewContext(testable + '\n({ chatTranscript, decorateTranscript, transcriptAction, transcriptToolStatus, cleanShellCommand })', {
    $: () => ({ hidden: true }), document: { createElement: () => fakeRow({}) }, I18N: { tr: label => label },
  });
}
const tool = (i, data = {}) => ({ i, src: 'codex', k: 'tool', kind: 'read', t: 'Read ' + i, ...data });

test('only adjacent completed tools of the same read or search kind fold', () => {
  const { chatTranscript, decorateTranscript } = model();
  const items = [tool('a'), tool('b'), tool('c', { kind: 'search' }), tool('d', { kind: 'search' }),
    tool('e', { kind: 'command', cmd: 'cat test' }), tool('f')];
  const rows = items.map(it => fakeRow(it));
  const output = decorateTranscript(items, items, rows, false);
  assert.deepEqual(Array.from(output, row => row.dataset.toolGroup ? row.textContent : row.dataset.i),
    ['读取 · 2', 'a', 'b', '搜索 · 2', 'c', 'd', 'e', 'f']);
  assert.deepEqual(rows.map(row => row.classList.contains('tool-group-folded')), [true, true, true, true, false, false]);
  const key = output[0].dataset.toolGroup;
  chatTranscript.expanded.add(key);
  assert.equal(decorateTranscript(items, items, rows, false)[0], output[0]);
  assert.equal(rows[0].classList.contains('tool-group-folded'), false);
  assert.equal(rows[1].classList.contains('tool-group-folded'), false);
});
test('a hidden or unrecognised row breaks native tool continuity', () => {
  const { decorateTranscript } = model();
  const left = tool('left'), right = tool('right'), write = tool('write', { kind: 'edit' });
  const retained = [left, right];
  const rows = retained.map(it => fakeRow(it));
  assert.equal(decorateTranscript([left, write, right], retained, rows, false).length, 2);
});
test('active tools, outputs containing media, and actionable records never collapse', () => {
  const { decorateTranscript } = model();
  for (const attributes of [{ live: true }, { status: 'running' }, { cmd: 'cat f' }, { done: false }, { status: 'error' },
      { images: ['x'] }, { b: ['Allow'] }, { kind: 'edit' }, { childId: 'child' }, { h: '<p>Assistant text</p>' }]) {
    const items = [tool('a', attributes), tool('b', { done: true })], rows = items.map(it => fakeRow(it));
    assert.equal(decorateTranscript(items, items, rows, true).length, 2, JSON.stringify(attributes));
  }
  const items = [tool('a'), tool('b')];
  assert.equal(decorateTranscript(items, items, [fakeRow(items[0], true), fakeRow(items[1])], false).length, 2);
});
test('filters preserve streamed text, all thinking, attachments, approvals and child content in place', () => {
  const { chatTranscript, decorateTranscript } = model();
  chatTranscript.filter = 'mine';
  const items = [{ i: 'human', k: 'human' }, { i: 'reply', k: 'assistant' }, { i: 'thought', k: 'thinking' },
    tool('approval', { b: ['Allow'] }), tool('image'), tool('normal')];
  const rows = items.map(it => fakeRow(it, it.i === 'image'));
  const output = decorateTranscript(items, items, rows, true);
  assert.deepEqual(Array.from(output), rows);
  assert.deepEqual(rows.map(row => row.classList.contains('transcript-filtered')), [false, false, false, false, false, true]);
  chatTranscript.filter = 'all';
  decorateTranscript(items, items, rows, false);
  assert.ok(rows.every(row => !row.classList.contains('transcript-filtered')));
});
test('search temporarily exposes folded matches and restores previous disclosure state on close', () => {
  const { chatTranscript, decorateTranscript } = model();
  const items = [tool('a'), tool('b')], rows = items.map(it => fakeRow(it));
  assert.equal(decorateTranscript(items, items, rows, false).length, 3);
  chatTranscript.query = 'Read';
  assert.equal(decorateTranscript(items, items, rows, false).length, 2);
  assert.ok(rows.every(row => !row.classList.contains('tool-group-folded')));
  chatTranscript.query = '';
  assert.equal(decorateTranscript(items, items, rows, false).length, 3);
  assert.ok(rows.every(row => row.classList.contains('tool-group-folded')));
});

test('Codex compact MCP reads, controls and Bash completions share a summary while inProgress output stays open', () => {
  const { decorateTranscript, transcriptToolStatus, transcriptAction, cleanShellCommand } = model();
  const items = [
    tool('read', { kind: 'command', t: 'codex_apps · ra_nuc1.ra_read', status: 'completed', lazy: true, details: false }),
    tool('control', { kind: 'other', toolServer: 'codex_apps', tool: 'ra_nuc1.ra_control', status: 'completed', output: 'synthetic result' }),
    tool('command', { kind: 'command', t: '/usr/bin/bash -lc \'git status --short --branch\'', exitCode: 0, done: false }),
    tool('active', { kind: 'command', t: '/usr/bin/bash -lc npm run check', status: 'inProgress', lazy: true, details: true }),
  ];
  const rows = items.map(item => fakeRow(item));
  const rendered = decorateTranscript(items, items, rows, true);
  assert.equal(rendered.length, 5);
  assert.match(rendered[0].innerHTML, /已完成 3 步操作/);
  assert.match(rendered[0].innerHTML, /远程读取 1.*远程控制 1.*命令 1/);
  assert.deepEqual(rows.map(row => row.classList.contains('tool-group-folded')), [true, true, true, false]);
  assert.equal(transcriptAction(items[1]).title, 'ra_nuc1 · 执行控制指令');
  assert.equal(transcriptToolStatus(items[3]), 'live');
  assert.equal(cleanShellCommand(items[2].t), 'git status --short --branch');
});

test('Claude active question and approval rows survive every transcript filter and interrupt tool grouping', () => {
  const { chatTranscript, decorateTranscript } = model();
  const nativeTool = (id, extra) => tool(id, { src: 'claude', kind: 'command', done: true, ...extra });
  const items = [nativeTool('one'), nativeTool('two'),
    { i: 'question:ask', k: 'opencodeQuestion', keep: true, requestID: 'ask' },
    nativeTool('three'), nativeTool('four'),
    nativeTool('permission:allow', { keep: true, b: ['Allow once'], actions: ['once'] }), nativeTool('five')];
  const rows = items.map(item => fakeRow(item));
  for (const filter of ['all', 'mine', 'changes', 'tools']) {
    chatTranscript.filter = filter;
    assert.deepEqual(Array.from(decorateTranscript(items, items, rows, true)), rows);
    for (const index of [2, 5]) {
      assert.equal(rows[index].classList.contains('transcript-filtered'), false);
      assert.equal(rows[index].classList.contains('tool-group-folded'), false);
    }
  }
});

test('Claude native tool summaries retain their action and left rail when lazy details arrive', () => {
  const blocks = [
    { id: 'read', name: 'Read', input: { file_path: 'a.txt' } },
    { id: 'bash', name: 'Bash', input: { command: 'printf FIXTURE' } },
    { id: 'edit', name: 'Edit', input: { file_path: 'a.txt', old_string: 'a', new_string: 'b' } },
    { id: 'mcp', name: 'mcp__remote__ra_read', input: { action: 'list_agents' } },
  ];
  const rows = transcriptRows([
    { type: 'assistant', uuid: 'tools', message: { content: blocks.map(block => ({ type: 'tool_use', ...block })) } },
    { type: 'user', uuid: 'results', message: { content: blocks.map(block => ({ type: 'tool_result', tool_use_id: block.id, content: 'native output' })) } },
  ]);
  const renderTool = vm.runInNewContext(ui + '\n' + testable + chat.slice(chat.indexOf('function renderTool('), chat.indexOf('function patchToolRow(')) + '\nrenderTool', {
    esc: String, I18N: { tr: label => label },
  });
  const expected = ['read', 'cmd', 'edit', 'mcp'];
  for (const tools of [new Set(), new Set(blocks.map(block => block.id))]) {
    const { items } = chatItems(rows, { tools });
    assert.equal(items.find(item => item.i === 'mcp').execution, true);
    const elements = items.map(item => {
      const el = fakeRow(item);
      renderTool(el, item);
      return el;
    });
    assert.deepEqual(elements.map(el => el.dataset.toolKind), expected);
    assert.ok(elements.every(el => el.innerHTML.includes('data-lazy="1"')));
    assert.equal(elements[0].innerHTML.includes('native output'), tools.size > 0);
    if (tools.size) assert.match(elements[2].innerHTML, /\+1.*-1/);
  }
});

test('Claude forks from the completed native message and checks that the conversation is still selected', async () => {
  const rows = transcriptRows([{ type: 'assistant', uuid: 'native-boundary', message: { content: 'done', stop_reason: 'end_turn' } }]);
  const item = chatItems(rows).items[0];
  assert.equal(item.forkMessageId, 'native-boundary');
  const sent = [];
  let click;
  const items = { addEventListener(_event, handler) { click = handler; } };
  const context = { currentApp: 'claude', viewSel: 'claude|fixture|thread', lastChat: { thread: 'thread' },
    $: id => id === 'items' ? items : {}, ask: async () => true, send: message => sent.push(message),
    esc: String, replyImageRefs() {}, codexReplyHtml: value => value.t, dressMessage() {}, appendChatImages() {},
    paintItemActions() {}, addImageCopyButtons() {}, document: { createElement() {
      return { dataset: {}, querySelector: () => null, insertAdjacentHTML(_where, html) { this.innerHTML += html; } };
    } },
  };
  const renderItem = vm.runInNewContext(ui + chat.slice(0, chat.indexOf('const openCodeQuestionSubmissions'))
    + chat.slice(chat.indexOf('function renderItem('), chat.indexOf('const nearBottom')) + '\nrenderItem', context);
  assert.match(renderItem(item).innerHTML, /data-claude-fork="native-boundary">从此轮分叉/);
  assert.doesNotMatch(renderItem(item, true).innerHTML, /data-claude-fork/);
  assert.doesNotMatch(renderItem({ ...item, live: true }).innerHTML, /data-claude-fork/);
  const event = { target: { closest: () => ({ dataset: { claudeFork: item.forkMessageId } }) } };
  await click(event);
  assert.deepEqual(sent.map(message => [message.t, message.action, message.id, message.sel, message.upToMessageId]),
    [['sessionManage', 'fork', 'thread', 'claude|fixture|thread', 'native-boundary']]);
  context.ask = async () => { context.viewSel = 'claude|fixture|other'; return true; };
  await click(event);
  assert.equal(sent.length, 1);
});
