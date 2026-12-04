import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { taskAgentIds } from '../../server/agents/definitions.mjs';
import { checkLateReceipt } from '../../server/integrations/ra-mcp/late-receipts.mjs';
import { rendererTiming, timing } from '../../server/task-timing.mjs';

test('timing defaults, bounded overrides and existing environment names', () => {
  assert.equal(timing('cancel_confirmation'), 10000);
  assert.equal(timing('dispatch_observation'), 30000);
  assert.equal(timing('desktop_prompt_ack'), 5000);
  process.env.RA_TASK_TIMING = '{"cancel_confirmation":8000,"desktop_prompt_ack":0,"read_poll":[2,5],"devin_composer_ready":2500}';
  process.env.RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS = '9000';
  try {
    assert.equal(timing('cancel_confirmation'), 9000);
    assert.equal(timing('desktop_prompt_ack'), 5000);
    assert.deepEqual(timing('read_poll'), [2, 5]);
    assert.equal(rendererTiming().devin_composer_ready, 2500);
    delete process.env.RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS;
    assert.equal(timing('cancel_confirmation'), 8000);
    process.env.RA_TASK_TIMING = '{ invalid';
    assert.equal(timing('cancel_confirmation'), 10000);
    assert.throws(() => timing('typo'), /Unknown task timing/);
  } finally {
    delete process.env.RA_TASK_TIMING;
    delete process.env.RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS;
  }
});

test('slow receipt policy measures all app and action lanes without redispatch', async () => {
  process.env.RA_TASK_TIMING = '{"late_receipt_delays":[5,10],"late_receipt_deadline":1000}';
  const observations = [];
  const base = 15;
  try {
    await Promise.all(taskAgentIds.flatMap(app =>
      ['send', 'cancel', 'approve'].flatMap(action => [2, 5, 10].map(async factor => {
        const id = [app, action, factor].join('/');
        const writes = [id];
        const initial = { id, state: 'UNKNOWN' };
        const native = { receipt: null };
        const result = Promise.withResolvers();
        checkLateReceipt(() => {
          if (native.receipt?.id !== id) return false;
          result.resolve(native.receipt);
          return true;
        });
        await delay(base * factor);
        const settledState = action === 'send' ? 'COMPLETED' : action === 'cancel' ? 'CANCELLED' : 'RUNNING';
        native.receipt = { id, state: settledState };
        const abort = new AbortController();
        try {
          const observed = await Promise.race([result.promise, delay(1100, null, { signal: abort.signal })]);
          assert.deepEqual(observed, { id, state: settledState });
          assert.deepEqual(writes, [id]);
          observations.push({ app, action, factor, initial: initial.state, final: observed.state });
        } finally { abort.abort(); }
      }))));
    assert.equal(observations.length, taskAgentIds.length * 3 * 3);
    assert.deepEqual(observations.filter(row => ['UNKNOWN', 'FAILED'].includes(row.final)), []);
    console.log('Slow synthetic policy matrix:', JSON.stringify(observations));
  } finally { delete process.env.RA_TASK_TIMING; }
});

test('UNKNOWN source counts are per paired device and legacy rows have a bounded label', async () => {
  const { randomUUID } = await import('node:crypto');
  const { mkdtemp } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { createTaskStore } = await import('../../server/integrations/ra-mcp/task-store.mjs');
  const { describeUnknown } = await import('../../server/integrations/ra-mcp/task-unknown.mjs');
  const directory = await mkdtemp(join(process.env.RA_MCP_TEST_ROOT, 'timing-store-'));
  const store = createTaskStore(directory, { attentionFor() {}, resolveScope() {} });
  const row = { task_id: randomUUID(), app: 'claude', device: 'paired-one', state: 'UNKNOWN',
    prompt: 'private prompt', project: directory, note: 'native_cancel_confirmation_timeout' };
  store.write({ ...row, unknown_origin: describeUnknown(row, true) }, true);
  store.write({ ...row, task_id: randomUUID(), app: 'codex' }, true);
  store.write({ ...row, task_id: randomUUID(), device: 'paired-two' }, true);
  const report = store.unknownSources('paired-one');
  assert.equal(report.total, 2);
  assert.deepEqual(report.sources.map(({ app, phase, window, count }) => [app, phase, window, count]),
    [['claude', 'cancel', 'cancel_confirmation', 1], ['codex', 'legacy', null, 1]]);
  assert.equal(store.unknownSources('paired-one', { app: 'claude' }).total, 1);
  assert.equal(store.unknownSources('paired-two').total, 1);
  assert(!JSON.stringify(report).includes(row.prompt));
  store.write({ ...row, state: 'CANCELLED' }, false);
  assert.equal(store.unknownSources('paired-one').total, 1);
});
