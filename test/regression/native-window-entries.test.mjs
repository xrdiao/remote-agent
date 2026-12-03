import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import test from 'node:test';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { resolveRoute } from '../../server/routes.mjs';
import { getAgent, getFusionProvider } from '../../server/agents/registry.mjs';
import { methods as chat } from '../../server/agent/chat.mjs';
import { methods as menus } from '../../server/agent/menus.mjs';
import { AgentContext } from '../../server/agent/context.mjs';
import { FOCUS_COMPOSER } from '../../server/agent/primitives.mjs';
import { PAGE_FACTORY } from '../../server/page/build.mjs';
import { FusionAgent } from '../../server/fusion/agent.mjs';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
const text = 'fixture message';
const switchModel = 'second-model';
const initialModel = 'first-model';

function pwaFixture(app) {
  const threadId = app + '-fixture-thread';
  const events = [], human = [], calls = [];
  let busy = false, model = initialModel, draft = '';
  const helpers = {
    attachmentRows: () => [],
    agentState: () => ({ busy }),
    composerDraft: () => draft,
    setComposerDraft(value) { draft = value; return true; },
    extract: () => ({ thread: threadId, items: human, model }),
    nativeSessionInfo(nativeApp, id, kind) {
      assert.deepEqual([nativeApp, id], [app, threadId]);
      if (kind === 'receipt') return { thread: id, draft, human, queued: [] };
      assert.equal(kind, 'context');
    },
    nativeSessionAction(nativeApp, id, action, payload) {
      assert.deepEqual([nativeApp, id], [app, threadId]);
      calls.push([action, payload]);
      switch (action) {
        case 'send':
          assert.equal(app, 'cursor');
          assert.equal(payload.requireActive, true);
          assert.equal(payload.text, text);
          break;
        case 'submitPrompt':
          assert.equal(app, 'devin');
          assert.equal(payload.now, false);
          assert.equal(draft, text);
          break;
        case 'stop':
          assert(busy);
          busy = false;
          return true;
        case 'terminalPermission':
          assert.equal(app, 'cursor');
          assert.equal(payload.item, 'fixture-tool');
          assert.equal(payload.actionId, 'fixture-approval:accept');
          return true;
        case 'question':
          assert.equal(app, 'devin');
          assert.equal(payload.id, 'devin-permission:fixture-request');
          assert.equal(payload.n, 0);
          return true;
        case 'model':
          assert.equal(payload, switchModel);
          model = payload;
          return true;
        default: assert.fail('unexpected native action ' + action);
      }
      human.push({ k: 'human', i: 'native-message', t: text });
      busy = true;
      return app === 'devin' ? { submission: {
        branch: 'shared_acp', handler: 'onSubmit', draft_ready_at: Date.now(), handler_called_at: Date.now(),
      } } : true;
    },
    modelItemsFast: () => [initialModel, switchModel].map(label => ({ label, checked: label === model })),
    agentModelName: () => model,
    fastInfo: () => null,
    fusionConfig: () => null,
    pickDevinModel(label) {
      assert.equal(label, switchModel);
      calls.push(['model', label]);
      model = label;
      return true;
    },
    closeModelMenu: () => false,
    menuOpen: () => false,
  };
  const cdp = { wsUrl: 'ws://fixture/' + app, async evaluate(expression) {
    if (expression === FOCUS_COMPOSER) return true;
    const call = expression.replace(PAGE_FACTORY, 'fixturePage');
    assert(call.length < 3000, 'fixture must replace the page and exercise the real helper invocation');
    return vm.runInNewContext(call, { fixturePage: () => helpers });
  } };
  const s = Object.assign({}, chat, menus, getAgent(app).ui.methods, {
    app, threadId, cdp, editorCdp: cdp, mode: 'chat', sel: 1, windowId: 'fixture-window', deviceId: 'pwa-fixture',
    clickButton: AgentContext.prototype.clickButton,
    selectionKey() { return [this.app, this.windowId, this.threadId].join('|'); },
    emit(row) { events.push(row); },
    async assertSelectedThread() {},
    async syncAttachments() {},
    async pollChat() {},
    async waitModel(label) { assert.equal(model, label); },
    async refreshModelChat() {},
    async typeText(value) { draft = value; },
  });
  const message = (t, values) => resolveRoute(s, t).run(s, { t, sel: s.selectionKey(), requestId: t, ...values });
  return { s, message, events, calls, setBusy(value) { busy = value; } };
}

for (const app of ['cursor', 'devin']) {
  test('PWA ' + app + ' send returns the exact native user-message receipt', async () => {
    const { message, events, calls } = pwaFixture(app);
    await message('send', { text, when: 'idle' });
    assert.deepEqual(calls.map(row => row[0]), [app === 'cursor' ? 'send' : 'submitPrompt']);
    assert.deepEqual(events.filter(row => row.t === 'sent').map(row => [row.requestId, row.messageId, row.queued]),
      [['send', 'native-message', false]]);
    if (app === 'devin') {
      const trace = events.find(row => row.t === 'sent').native_submit_observation;
      assert.equal(trace.handler, 'onSubmit');
      assert.equal(trace.native_message_id, 'native-message');
    }
  });
  test('PWA ' + app + ' stop is bound to the selected thread and ignores stale selection', async () => {
    const { message, events, calls, setBusy } = pwaFixture(app);
    setBusy(true);
    await message('stop', { sel: 'stale' });
    assert.equal(calls.length, 0);
    assert.equal(await message('stop'), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'stop');
    assert.equal(events.at(-1).ok, true);
  });
  test('PWA ' + app + ' permission goes to the native request for the selected conversation', async () => {
    const { message, calls } = pwaFixture(app);
    if (app === 'cursor') {
      const click = { item: 'fixture-tool', actionId: 'fixture-approval:accept', label: 'Run' };
      await assert.rejects(message('click', { ...click, sel: 'stale' }), /会话已切换/);
      assert.equal(calls.length, 0);
      await message('click', click);
      assert.equal(calls[0][0], 'terminalPermission');
    } else {
      await message('codexRequest', { id: 'devin-permission:fixture-request', n: 0 });
      assert.equal(calls[0][0], 'question');
    }
    assert.equal(calls.length, 1);
  });
  test('PWA ' + app + ' model menu reads back the new selected native choice', async () => {
    const { message, calls, events } = pwaFixture(app);
    await message('openMenu', { kind: 'model' });
    assert.equal(events.at(-1).items.find(row => row.checked).label, initialModel);
    await message('pickMenu', { kind: 'model', label: switchModel });
    await message('openMenu', { kind: 'model' });
    assert.equal(events.at(-1).items.find(row => row.checked).label, switchModel);
    assert.deepEqual(calls, [['model', switchModel]]);
  });
}

function fusionWindow(app) {
  const provider = getFusionProvider(app, 'window'), threadId = app + '-worker';
  const context = { app, native: { app, threadId, turnId: 'turn-1' } };
  const calls = [];
  let model = initialModel, effort = 'low';
  const agent = new FusionAgent({ providerFor: actual => {
    assert.equal(actual, context);
    return provider;
  } });
  agent.call = (actual, expression) => {
    assert.equal(actual, context);
    return vm.runInNewContext(expression, {
      nativeSessionInfo(nativeApp, id, field) {
        assert.deepEqual([nativeApp, id, field], [app, threadId, 'settings']);
        return { model, effort };
      },
      nativeSessionAction(nativeApp, id, action, value) {
        assert.deepEqual([nativeApp, id], [app, threadId]);
        if (action === 'model') model = value;
        if (action === 'effort') effort = value;
        calls.push([action, JSON.parse(JSON.stringify(value))]);
        return true;
      },
      codexRequestAction(id, n, fields) {
        calls.push(['codexRequest', { id, n, fields: Array.from(fields) }]);
        return true;
      },
    });
  };
  return { provider, context, agent, calls };
}

for (const app of ['codex', 'cursor', 'devin']) {
  test('Fusion ' + app + ' window provider passes the attempt, cancellation and approval to the bound renderer', async () => {
    const { provider, context, agent, calls } = fusionWindow(app);
    const request = { requestId: randomUUID(), text };
    const stop = { threadId: context.native.threadId, turnId: 'turn-1', messageId: 'original-message' };
    const approve = app === 'cursor' ? { kind: 'button', actionId: 'tool:accept' }
      : { kind: 'codexRequest', id: app === 'devin' ? 'devin-permission:request-0' : 'approval:request-0', n: 0, fields: [] };
    await provider.submit(agent, context, request, () => assert.equal(calls.length, 0));
    await provider.stop(agent, context, stop);
    await provider.interaction(agent, context, approve);
    await assert.throws(() => provider.interaction(agent, context, { kind: 'unsupported' }), /后台接口/);
    const approvalCall = app === 'cursor' ? ['permission', approve.actionId]
      : app === 'devin' ? ['question', approve] : ['codexRequest', { id: approve.id, n: 0, fields: [] }];
    assert.deepEqual(calls, [['send', request], ['stop', stop], approvalCall]);
    agent.dispose();
  });
  test('Fusion ' + app + ' window settings configure exact selected values and read them back', async () => {
    const { context, agent, calls } = fusionWindow(app);
    const assignment = { app, model: switchModel, effort: 'high' };
    assert.deepEqual(await agent.configure(context, assignment), { model: switchModel, effort: 'high' });
    const expected = [['model', switchModel], ['effort', 'high']];
    assert.deepEqual(calls, expected);
    await agent.configure(context, assignment);
    assert.deepEqual(calls, expected, 'an already matching model and effort require no write');
    agent.dispose();
  });
}
