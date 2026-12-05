import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import test from 'node:test';
import { createCodexDriver } from '../../server/drivers/codex/driver.mjs';
import { assertDriverReceipt, DRIVER_CONTRACT_VERSION, TaskAdapterError } from '../../server/drivers/contract.mjs';
import { submitCodexNative, cancelCodexNative, answerCodexNative, updateCodexNativeSettings } from '../../server/drivers/codex/operations.mjs';
import { failDesktopTask } from '../../server/drivers/shared/desktop-task-errors.mjs';
import vm from 'node:vm';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
// Bootstrap the shared entry facade as the relay does before opening the registry.
await import('../../server/session.mjs');
const { codexDriver, codexTask, backgroundCodex } = await import('../../server/drivers/codex/index.mjs');
const { getAgent, getFusionProvider } = await import('../../server/agents/registry.mjs');
const binding = { app: 'codex', transportId: 'codex:app-server', bindingVersion: 1, threadId: 'thread-fixture',
  deviceId: 'fixture', windowId: 'backend', projectPath: homedir() };
const operationId = 'request-fixture';

test('Codex registry supplies both transports, the grouped driver and the existing ledger', () => {
  assert.equal(getAgent('codex').task.send, codexTask.send);
  assert.equal(getFusionProvider('codex', 'backend'), backgroundCodex);
  assert.equal(getFusionProvider('codex'), backgroundCodex);
  assert.equal(getFusionProvider('codex', 'window'), null);
  assert.equal(typeof getAgent('codex').ui.native.window.composer.submitPrompt, 'function');
  assert.equal(codexDriver.contractVersion, DRIVER_CONTRACT_VERSION);
  for (const section of ['runtime', 'session', 'submission', 'control', 'settings', 'events', 'ledger'])
    assert(Object.isFrozen(codexDriver[section]));
  assert.equal(codexDriver.ledger.requiresCommit({ window_id: 'backend' }), true);
  assert.equal(codexDriver.ledger.requiresCommit({ window_id: 'page-1' }), false);
});

test('Codex maps start, steer and queue to the same task path and retains the original IDs without retry', async () => {
  const received = [];
  const driver = createCodexDriver({
    ...codexTask,
    async send(target, args, context) {
      received.push({ ...args, context });
      return { binding: target, outcome: args.when === 'now' ? 'unknown' : 'submitted',
        nativeRequestId: operationId, nativeTurnId: args.when === 'idle' ? 'turn-1' : undefined,
        nativeQueueId: args.when === 'queue' ? 'queue-1' : undefined };
    },
  });
  const context = { operationId };
  const send = mode => driver.submission.send(binding, { mode, operation_id: operationId, message: 'one prompt' }, context);
  const start = assertDriverReceipt(await send('start'));
  assert.deepEqual(start.proof.exactIds, { threadId: binding.threadId, nativeRequestId: operationId, nativeTurnId: 'turn-1' });
  const steer = assertDriverReceipt(await send('steer'));
  assert.equal(steer.outcome, 'unknown');
  assert.equal(steer.proof, undefined);
  assert.equal(steer.ids.nativeRequestId, operationId);
  const queue = assertDriverReceipt(await send('queue'));
  assert.equal(queue.proof.exactIds.nativeQueueId, 'queue-1');
  await assert.rejects(send('invalid'), { code: 'native_send_mode_unsupported' });
  assert.deepEqual(received.map(({ when }) => when), ['idle', 'now', 'queue']);
  assert(received.every(row => row.operation_id === operationId && row.context === context));
});

test('Codex keeps native control outcomes and zero-valued request IDs in driver receipts', async () => {
  const driver = createCodexDriver({
    ...codexTask,
    async cancel() { return { binding, outcome: 'rejected', reason: 'native_cancel_turn_changed' }; },
    async approve() { return { binding, outcome: 'unknown', nativeRequestId: 0 }; },
    async answerQuestion() { return { binding, outcome: 'confirmed', nativeRequestId: 0 }; },
  });
  assert.equal((await driver.control.cancel(binding)).outcome, 'not_submitted');
  const approval = assertDriverReceipt(await driver.control.approve(binding));
  assert.equal(approval.outcome, 'unknown');
  assert.deepEqual(approval.ids, { nativeRequestId: '0' });
  const answer = assertDriverReceipt(await driver.control.answerQuestion(binding));
  assert.equal(answer.proof.exactIds.nativeRequestId, '0');
  assert.equal(answer.nativeResult.nativeRequestId, 0);
});

test('Codex operation gates preserve the bound window payload and call the App Server once', async () => {
  const writes = [];
  const state = { send: (...args) => writes.push(args) };
  const request = { requestId: operationId, text: 'keep "quotes" and \\newlines\n' };
  const call = source => vm.runInNewContext(source, {
    nativeSessionAction(app, id, action, data) { writes.push(JSON.stringify([app, id, action, data])); },
  });
  await submitCodexNative({ state, backend: [binding.threadId, [{ type: 'text', text: request.text }], 'idle', operationId] });
  const args = ['idle', true, operationId, binding.threadId];
  await submitCodexNative({ composer: { args, cdp: { evaluate: expression => {
    assert(expression.endsWith('.submitCodexMessage(' + args.map(value => JSON.stringify(value)).join(', ') + ')'));
    writes.push(JSON.stringify(['codex', binding.threadId, 'mounted-composer', request]));
  } } } });
  await cancelCodexNative({ call, id: binding.threadId, value: { turnId: 'original-turn' } });
  await answerCodexNative({ call, id: binding.threadId, kind: 'permission', value: { requestId: 0 } });
  await updateCodexNativeSettings({ call, id: binding.threadId, action: 'effort', value: 'low' });
  assert.deepEqual(writes.slice(1).map(value => JSON.parse(value)), [
    ['codex', binding.threadId, 'mounted-composer', request],
    ['codex', binding.threadId, 'stop', { turnId: 'original-turn' }],
    ['codex', binding.threadId, 'permission', { requestId: 0 }],
    ['codex', binding.threadId, 'effort', 'low'],
  ]);
  assert.deepEqual(writes[0], [binding.threadId, [{ type: 'text', text: request.text }], 'idle', operationId]);
});

test('Codex desktop guards emit typed errors at the failing operation', () => {
  for (const [kind, code] of [
    ['binding_mismatch', 'native_project_context_mismatch'],
    ['unsupported', 'native_operation_unsupported'],
    ['temporarily_unavailable', 'native_cdp_unavailable'],
    ['definitely_not_applied', 'native_task_approval_initialization_blocked'],
  ]) {
    assert.throws(() => failDesktopTask(code),
      error => error instanceof TaskAdapterError && error.kind === kind && error.code === code && !error.outcomeUnknown);
  }
});
