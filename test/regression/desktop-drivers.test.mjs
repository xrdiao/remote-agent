import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import test from 'node:test';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
await import('../../server/session.mjs');
const { getAgent, getFusionProvider } = await import('../../server/agents/registry.mjs');
const { agentDefinitions } = await import('../../server/agents/definitions.mjs');
const { cursorDriver, cursorTask, fusionGrok } = await import('../../server/drivers/cursor/index.mjs');
const { devinDriver, devinTask, fusionDevinAcp } = await import('../../server/drivers/devin/index.mjs');
const { createNativeTaskDriver } = await import('../../server/drivers/shared/native-task-driver.mjs');
const { assertDriverReceipt } = await import('../../server/drivers/contract.mjs');
const { createNativeTaskRoutes } = await import('../../server/core/native-apps.mjs');
const { publicErrorCode } = await import('../../server/integrations/ra-mcp/errors.mjs');

for (const [app, driver, task, Provider] of [
  ['cursor', cursorDriver, cursorTask, fusionGrok],
  ['devin', devinDriver, devinTask, fusionDevinAcp],
]) {
  test(app + ' exposes one driver to the task registry and its selected Fusion provider', async () => {
    const registered = getAgent(app);
    assert.equal(registered.task.send, task.send);
    assert.equal(registered.ui.discover, driver.runtime.discover);
    assert.equal(getFusionProvider(app), Provider);
    assert.equal(getFusionProvider(app, 'window'), null);
    for (const group of ['runtime', 'session', 'submission', 'control', 'settings', 'events'])
      assert(Object.isFrozen(driver[group]));
    const { driver: fixture } = createNativeTaskDriver(agentDefinitions[app], {
      ...task,
      send: async (binding, args) => ({ binding, outcome: 'submitted', nativeRequestId: args.operation_id,
        ...(args.when === 'queue' ? { nativeQueueId: 'native-queue' } : { nativeMessageId: 'native-message' }) }),
      steer: async (binding, args) => ({ binding, outcome: 'unknown', nativeRequestId: args.operation_id }),
    }, async () => []);
    const binding = { bindingVersion: 1, app, transportId: agentDefinitions[app].task.createTransport, threadId: 'native-thread' };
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
