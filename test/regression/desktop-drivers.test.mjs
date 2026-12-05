import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import test from 'node:test';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
await import('../../server/session.mjs');
const { getAgent, getFusionProvider } = await import('../../server/agents/registry.mjs');
const { agentDefinitions } = await import('../../server/agents/definitions.mjs');
const { cursorDriver, cursorTask, CursorWindowProvider } = await import('../../server/drivers/cursor/index.mjs');
const { devinDriver, devinTask, fusionDevinAcp } = await import('../../server/drivers/devin/index.mjs');
const { cursorComposer } = await import('../../server/drivers/cursor/composer.mjs');
const { createDesktopDriver } = await import('../../server/drivers/shared/desktop-driver.mjs');
const { assertDriverReceipt } = await import('../../server/drivers/contract.mjs');
const { createNativeTaskRoutes } = await import('../../server/integrations/ra-mcp/native-apps.mjs');
const { publicErrorCode } = await import('../../server/integrations/ra-mcp/errors.mjs');

test('Cursor archive fails explicitly before looking up a native window', async () => {
  const definition = agentDefinitions.cursor;
  const { controlNativeSession } = createNativeTaskRoutes(() => ({
    cursor: { definition, task: cursorTask },
  }));
  assert.equal(definition.task.capabilities.archiveSession, false);
  await assert.rejects(controlNativeSession({ id: 'paired' }, {
    app: 'cursor', action: 'manage_session', session_action: 'archive',
    thread_id: 'isolated-thread', window_id: 'cursor:closed-test-window',
  }, { scope: 'ra:control' }, { snapshot: () => assert.fail('unsupported action queried the desktop') }),
  error => error.outcomeUnknown === false && publicErrorCode(error) === 'native_session_archive_unsupported');
});

for (const [app, driver, task, Provider] of [
  ['cursor', cursorDriver, cursorTask, CursorWindowProvider],
  ['devin', devinDriver, devinTask, fusionDevinAcp],
]) {
  test(app + ' exposes one driver to the task registry and its selected Fusion provider', async () => {
    const registered = getAgent(app);
    assert.equal(registered.task.send, task.send);
    assert.equal(registered.ui.discover, driver.runtime.discover);
    if (app === 'cursor') assert(getFusionProvider(app, 'window') instanceof Provider);
    else {
      assert.equal(getFusionProvider(app), Provider);
      assert.equal(getFusionProvider(app, 'window'), null);
    }
    for (const group of ['runtime', 'session', 'submission', 'control', 'settings', 'events'])
      assert(Object.isFrozen(driver[group]));
    const { driver: fixture } = createDesktopDriver(agentDefinitions[app], {
      ...task,
      send: async (binding, args) => ({ binding, outcome: 'submitted', nativeRequestId: args.operation_id,
        ...(args.when === 'queue' ? { nativeQueueId: 'native-queue' } : { nativeMessageId: 'native-message' }) }),
      steer: async (binding, args) => ({ binding, outcome: 'unknown', nativeRequestId: args.operation_id }),
    }, async () => []);
    const binding = { bindingVersion: 1, app, transportId: app + ':cdp', threadId: 'native-thread' };
    const send = mode => fixture.submission.send(binding, { mode, operation_id: 'original-operation' }, {});
    const start = assertDriverReceipt(await send('start'));
    assert.deepEqual(start.proof.exactIds, { threadId: binding.threadId,
      nativeRequestId: 'original-operation', nativeMessageId: 'native-message' });
    const steer = assertDriverReceipt(await send('steer'));
    assert.equal(steer.outcome, 'unknown');
    assert.equal(steer.proof, undefined);
    assert.equal(steer.ids.nativeRequestId, 'original-operation');
    assert.equal((await send('queue')).proof.exactIds.nativeQueueId, 'native-queue');
    await assert.rejects(send('invalid'), { code: 'native_send_mode_unsupported' });
  });
}

function phoneCursor({ promoted = true } = {}) {
  const thread = 'cursor-window-thread', read = { app: 'cursor', threadId: thread, cwd: homedir(), roots: [{ root: homedir() }] };
  const queueId = 'native-queue', generationId = 'live-run', turnId = 'live-message', messageId = 'steer-message';
  const text = 'fixture follow-up', requestId = 'fixture-original-request', sendNativeReceipt = {};
  const writes = [];
  const cdp = {
    async evaluate(expression) {
      if (expression.endsWith(", 'context')")) return read;
      const command = expression.slice(expression.lastIndexOf('\n})') + 3);
      const writing = command.match(/nativeSessionAction\('cursor', "[^"]+", '(send|queueSteer)', (\{.*\})\)$/);
      if (writing) {
        const [, action, wire] = writing;
        const input = JSON.parse(wire);
        writes.push([action, input]);
        assert.equal(input.requestId, requestId);
        assert.equal(input.text, text);
        if (action === 'send') {
          assert.equal(input.when, 'queue');
          assert.equal(input.steerGenerationId, generationId);
          return { queueId };
        }
        assert.deepEqual([input.id, input.runId, input.turnId], [queueId, generationId, turnId]);
        if (input.phase === 'hover') return promoted ? { hover: { x: 1, y: 2 } }
          : { stillQueued: true, reason: 'native_steer_control_unavailable' };
        if (input.phase === 'ready') return { ready: true };
        return { threadId: thread, queueId, messageId, generationId, messageRequestId: generationId,
          delivery: { kind: 'promoting_to_steer', injectionId: queueId, messageId, expectedRunId: generationId } };
      }
      const projected = expression.slice(expression.lastIndexOf('\n  return (async () => {'));
      if (projected.includes('let turnId;')) return { generationId, turnId };
      if (projected.includes('queueConsumed:')) return { threadId: thread, messageId, user: text,
        requestId: generationId, queueConsumed: true, isSteer: true };
      assert.fail('Unexpected CDP call: ' + expression.slice(-300));
    },
    async send(method, args) {
      assert.deepEqual([method, args], ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 2 }]);
    },
  };
  const session = {
    cdp, sel: 0, app: 'cursor', windowId: 'window', threadId: thread, sendNativeReceipt,
    selectionKey: () => 'cursor|window|' + thread,
    async assertSelectedThread() {},
    async submitPromptKey(_key, _queued, submit, _target, options) {
      assert.equal(options.requireUniqueEvidence, true);
      const result = await submit();
      sendNativeReceipt.queueId = result.queueId;
      return true;
    },
  };
  return { writes, sendNativeReceipt,
    send: () => cursorComposer.submitPrompt.call(session, false, true, 'now', true, [], { requestId }, [], text, { cdp, thread }) };
}

test('Cursor PWA enqueues once and only acknowledges the proven insert in the original turn', async () => {
  const { writes, sendNativeReceipt, send } = phoneCursor();
  assert.equal(await send(), false);
  assert.deepEqual(writes.map(([action, body]) => [action, body.phase]), [
    ['send', undefined], ['queueSteer', 'hover'], ['queueSteer', 'ready'], ['queueSteer', undefined],
  ]);
  assert.deepEqual(sendNativeReceipt, { messageId: 'steer-message', pending: false });
});

test('Cursor PWA leaves the original queue item pending when its native Steer control cannot be verified', async () => {
  const { writes, sendNativeReceipt, send } = phoneCursor({ promoted: false });
  assert.equal(await send(), true);
  assert.deepEqual(writes.map(([action, body]) => [action, body.phase]), [['send', undefined], ['queueSteer', 'hover']]);
  assert.equal(sendNativeReceipt.queueId, 'native-queue');
  assert.equal(sendNativeReceipt.pending, true);
  assert.equal(sendNativeReceipt.messageId, undefined);
});
