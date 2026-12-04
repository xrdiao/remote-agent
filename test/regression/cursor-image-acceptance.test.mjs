import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import vm from 'node:vm';
import test from 'node:test';
import suite from '../../scripts/browser-tests/blocks/composer.mjs';

test('Cursor image acceptance requires the original pure image and its own terminal reply', async () => {
  const sample = suite.find(row => row.id === 'composer.image-only');
  const thread = { app: 'cursor', thread: 'fixture-thread' };
  const sent = [];
  const user = { i: 'native-pure-image', k: 'human', t: '', images: ['image'] };
  const assistant = { k: 'assistant', t: 'FIXTURE-IMAGE-DONE' };
  const context = {
    marker: 'FIXTURE', directory: homedir(), options: { generationTimeout: 165000 },
    target: async (...args) => { assert.deepEqual(args, ['cursor', 'image-only', true]); return thread; },
    open: async target => assert.equal(target, thread),
    draft: async text => assert.equal(text, ''),
    send: async (target, text, options) => {
      assert.equal(target, thread);
      sent.push(text);
      if (text) {
        assert.match(text, /Do not use any tools/);
        assert.match(text, /one image with no text, reply only FIXTURE-IMAGE-DONE/);
        return;
      }
      assert.deepEqual(options, { complete: false });
      return { ids: [user.i], draftLength: 0 };
    },
    equal: assert.equal,
    check: assert.ok,
    b: {
      files: async (_selector, files) => assert.equal(files.length, 1),
      read: async () => true,
      async wait(predicate, label, timeout) {
        if (!label.startsWith('同一条')) return true;
        assert.equal(timeout, 165000);
        const evaluate = (items, busy = false) => vm.runInNewContext(predicate, {
          lastChat: { thread: thread.thread, items, busy },
        });
        assert.equal(evaluate([user, assistant], true), null);
        assert.equal(evaluate([assistant, user]), false);
        assert.equal(evaluate([user, { k: 'human', i: 'other' }, assistant]), false);
        assert.equal(evaluate([user, assistant]), true);
      },
    },
  };
  assert.deepEqual(await sample.run(context, 'cursor'), { ids: [user.i], draftLength: 0 });
  assert.equal(sent.length, 2);
  assert.equal(sent[1], '');
});
