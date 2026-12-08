import { rendererPrelude } from '../../server/page/build.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

const candidate = pathToFileURL(process.env.CANDIDATE + '/');
const { ADAPTERS } = await import(new URL('server/agents/registry.mjs', candidate));
const { AgentContext } = await import(new URL('server/agent/context.mjs', candidate));
const { samePath } = await import(new URL('lib/platform.mjs', candidate));
const adapter = ADAPTERS.devin;
const threadId = 'acp/devin-cli/fixture';
const workspace = path.join(process.env.HOME, 'workspace');
const project = path.join(workspace, 'project');
const searchRoot = pathToFileURL(workspace).href;

function pageHelper(file, name, globals) {
  const parts = file === 'session-actions' ? ['devin', 'shared'] : ['devin'];
  const source = rendererPrelude + '\n' + parts.map(app => fs.readFileSync(new URL(`server/drivers/${app}/page/${file}.js`, candidate), 'utf8')).join('\n');
  return vm.runInNewContext(`${source}\n${name}`, globals);
}

function setup(options, { roots = [searchRoot], switchThread = false } = {}) {
  const clicks = [], events = [];
  let draft = '', active = threadId;
  const nativeOptions = options.map(([label, sub], index) => ({
    innerText: sub ? `${label}\n${sub}` : label,
    getBoundingClientRect: () => ({ x: 20 * index, y: 0, width: 20, height: 20 }),
    getAttribute: () => null,
  }));
  const listbox = { getBoundingClientRect: () => ({ height: 80 }), querySelector: () => nativeOptions[0],
    querySelectorAll: () => nativeOptions };
  const mentionRows = pageHelper('devin', 'mentionRows', {
    document: { querySelectorAll: () => [listbox] }, vis: () => true, ITEM_SEL: '[data-message]',
  });
  const nativeSessionInfo = pageHelper('session-actions', 'nativeSessionInfo', {
    devinClient: () => ({}), devinLegacy: () => true, devinCliSession: id => id === threadId,
    devinSessionRecord: () => ({ providerId: 'devin-cli', cwd: project }),
    activeThread: () => active,
    devinLegacySubmitControl: () => ({ values: [{ api: { getWorkspaceFolderPaths: () => roots } }] }),
    samePath,
  });

  const context = new AgentContext({ emit: event => events.push(event) });
  Object.assign(context, { app: 'devin', windowId: 'fixture', threadId, selectedThread: threadId, mentionSeq: 1 });
  context.cdp = {
    async evaluate(expression) {
      const suffix = '\n})().';
      const call = expression.slice(expression.lastIndexOf(suffix) + suffix.length);
      if (call === 'activeThread()') return active;
      if (call === 'composerState()') return draft;
      if (call === 'mentionRows()') {
        if (switchThread) active = 'acp/devin-cli/other';
        return mentionRows();
      }
      if (call.startsWith("nativeSessionInfo('devin', ")) {
        assert.equal(call, `nativeSessionInfo('devin', "${threadId}", 'fileReferenceScope')`);
        return nativeSessionInfo('devin', threadId, 'fileReferenceScope');
      }
      assert.fail(`Unexpected CDP call ${call}`);
    },
    async send(method, { text }) {
      assert.equal(method, 'Input.insertText');
      draft += text;
    },
  };
  Object.assign(context, {
    async withComposerQuery(_query, run) {
      const before = draft;
      try { return await run(before); }
      finally { draft = before; }
    },
    async tapCss(x) { clicks.push(x); },
    async key(key) {
      if (key === 'Backspace') draft = draft.slice(0, -1);
      else assert.equal(key, 'Escape');
    },
  });
  return { context, clicks, events, draft: () => draft };
}

test('Devin file query keeps candidates inside the session project or with unknown paths', async () => {
  const { context, events, draft } = setup([
    ['inside.txt', 'project/src'], ['outside.txt', 'project-other/src'], ['unknown.txt', ''],
    ['absolute.txt', path.join(project, 'src')], ['external.txt', path.join(workspace, 'project-other')],
  ]);
  await adapter.mentionQuery.call(context, 'file:', '', 1, '@', { text: '@file:', start: 0, caret: 6 });
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [{ t: 'mentions', sel: context.selectionKey(), seq: 1,
    q: 'file:', cat: '', prefix: '', root: false, rows: [
      { label: 'inside.txt', sub: 'project/src' }, { label: 'unknown.txt', sub: '' },
      { label: 'absolute.txt', sub: path.join(project, 'src') },
    ] }]);
  assert.equal(draft(), '');
});

test('Devin inserts one native file chip when the folder changed or exact candidates repeat', async () => {
  for (const sub of ['previous', 'current']) {
    const { context, clicks } = setup([
      ['note.txt', 'current'], ['note.txt', 'current'],
    ], { roots: [pathToFileURL(project).href] });
    assert.equal(await context.insertMention({ q: 'file:note.txt', label: 'note.txt', sub }), true);
    assert.deepEqual(clicks, [10]);
  }
});

test('Devin rechecks an outside file on insertion and undoes the temporary query', async () => {
  const { context, clicks, draft } = setup([
    ['note.txt', 'project-other/src'], ['note.txt', 'project/src'],
  ]);
  await assert.rejects(context.insertMention(
    { q: 'file:note.txt', label: 'note.txt', sub: 'project-other/src' }), /文件不在当前会话项目内/);
  assert.deepEqual(clicks, []);
  assert.equal(draft(), '');
});

test('Devin keeps plain text when the file candidate disappears', async () => {
  const { context, clicks, draft } = setup([['other.txt', 'project/src']]);
  await adapter.typeDraft.call(context, 'Read @note.txt next', [
    { token: '@note.txt', q: 'file:note.txt', label: 'note.txt', sub: 'project/src' },
  ]);
  assert.deepEqual(clicks, []);
  assert.equal(draft(), 'Read @note.txt next');
});

test('Devin does not click a file candidate after the native thread switches', async () => {
  const { context, clicks } = setup([['note.txt', 'project/src']], { switchThread: true });
  await assert.rejects(context.insertMention(
    { q: 'file:note.txt', label: 'note.txt', sub: 'project/src' }), /当前窗口已不在所选会话/);
  assert.deepEqual(clicks, []);
});
