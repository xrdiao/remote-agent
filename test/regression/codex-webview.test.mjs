import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { codexViewIds, codexSidebarSockets } from '../../server/drivers/codex/window/discovery.mjs';

const base = 'http://codex-cdp.invalid';
const socket = id => `ws://codex-cdp.invalid/devtools/page/${id}`;
const workbench = id => ({ id, type: 'page', title: `${id} - Visual Studio Code`,
  url: 'vscode-file://vscode-app/workbench.html', webSocketDebuggerUrl: socket(id) });
const sidebar = (id, purpose = 'webviewView') =>
  `vscode-webview://webview/index.html?id=${id}&extensionId=openai.chatgpt&purpose=${purpose}`;
const iframe = (targetId, url) => ({ targetId, type: 'iframe', url });

function mockCdp(t, inventory, { frames = {}, targetInfos = [], locations = {} } = {}) {
  const commands = [], sockets = [];
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, `${base}/json/list`);
    return { json: async () => inventory };
  });
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;

    constructor(url) {
      this.url = url;
      sockets.push(url);
      queueMicrotask(() => this.onopen());
    }

    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      const target = new URL(this.url).pathname.split('/').at(-1);
      commands.push([target, method]);
      let result;
      if (method === 'Target.getTargets') {
        assert(Object.hasOwn(frames, target));
        result = { targetInfos };
      } else {
        assert.equal(method, 'Runtime.evaluate');
        const context = Object.hasOwn(frames, target)
          ? { document: {
            querySelector: () => frames[target].map(src => ({ src })).find(({ src }) =>
              src.includes('extensionId=openai.chatgpt') && src.includes('purpose=webviewView')),
            querySelectorAll: () => frames[target].map(src => ({ src })),
          } }
          : { location: { href: locations[target] } };
        result = { result: { value: runInNewContext(params.expression, context) } };
      }
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ id, result }) }));
    }

    close() {
      this.readyState = 3;
      this.onclose();
    }
  };
  t.after(() => {
    globalThis.WebSocket = originalSocket;
    codexViewIds.clear();
  });
  return { commands, sockets };
}

test('discovers a sidebar iframe omitted from /json/list by matching its workbench', async t => {
  const a = workbench('window-a'), b = workbench('window-b');
  const { commands, sockets } = mockCdp(t, [a, b], {
    frames: { 'window-a': [sidebar('settings', 'webviewPanel'), sidebar('view-a')], 'window-b': [] },
    targetInfos: [iframe('view-target-b', sidebar('view-b')), iframe('view-target-a', sidebar('view-a'))],
    locations: { 'view-target-a': sidebar('view-a') },
  });

  assert.deepEqual(await codexSidebarSockets(base), [socket('view-target-a')]);
  assert.deepEqual(sockets, [a.webSocketDebuggerUrl, socket('view-target-a'), b.webSocketDebuggerUrl]);
  assert.deepEqual(commands, [[a.id, 'Runtime.evaluate'], [a.id, 'Target.getTargets'], ['view-target-a', 'Runtime.evaluate'], [b.id, 'Runtime.evaluate']]);
});

test('rejects a sidebar target that changed between discovery and attachment', async t => {
  const a = workbench('window-a');
  mockCdp(t, [a], {
    frames: { 'window-a': [sidebar('view-a')] },
    targetInfos: [iframe('view-target-a', sidebar('view-a'))],
    locations: { 'view-target-a': sidebar('view-b') },
  });

  assert.deepEqual(await codexSidebarSockets(base), []);
  assert.equal(codexViewIds.has(a.id), false);
});

test('reuses the verified CDP sidebar when its socket is still listed', async t => {
  const a = workbench('window-a');
  const listed = { url: sidebar('view-a'), webSocketDebuggerUrl: socket('view-target-a') };
  const { commands } = mockCdp(t, [a, listed], { frames: { 'window-a': [listed.url] } });

  assert.deepEqual(await codexSidebarSockets(base), [listed.webSocketDebuggerUrl]);
  assert.deepEqual(await codexSidebarSockets(base), [listed.webSocketDebuggerUrl]);
  assert.deepEqual(commands, [[a.id, 'Runtime.evaluate']]);
});

test('an editor that is not running offers no sidebar sockets', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('connection refused'); });
  assert.deepEqual(await codexSidebarSockets(base), []);
});
