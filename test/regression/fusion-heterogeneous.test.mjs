import assert from 'node:assert/strict';
import test from 'node:test';
import { validateExecution } from '../../server/fusion/cost.mjs';
import { selectFusionController } from '../../server/fusion/mcp-host.mjs';
import { fusionWorkerCollaboration } from '../../server/fusion/provider-contract.mjs';
import { FusionRunner } from '../../server/fusion/runner.mjs';
import { fusionNativeReceipt } from '../../server/fusion/state.mjs';

const providers = new Map([
  ['first', { controller: true, worker: false }],
  ['second', { controller: true, worker: true }],
  ['worker-only', { controller: false, worker: true }],
]);
const ready = (...apps) => async () => apps.map(app => ({ app, ...providers.get(app), connected: true }));

test('Fusion selects a bound or ready controller and honors explicit app, preference and supported settings', async () => {
  const run = (app, bindingId = app + '-binding') => ({ main: { app, bindingId } });
  const noDiscovery = () => assert.fail('explicit app needs no discovery');
  const settings = async () => {};
  assert.equal(await selectFusionController({ app: 'second', preferred_app: 'first' }, [run('first')], providers, noDiscovery), 'second');
  assert.equal(await selectFusionController({}, [run('second'), run('first')], providers, ready('first', 'second'), settings), 'second');
  assert.equal(await selectFusionController({ preferred_app: 'first' }, [run('second'), run('first')], providers, ready('first', 'second'), settings), 'first');
  assert.equal(await selectFusionController({ preferred_app: 'first' }, [run('first', ''), run('second')], providers, ready('first', 'second'), settings), 'second');
  assert.equal(await selectFusionController({ preferred_app: 'first' }, [run('first')], providers,
    ready('second'), settings), 'second');
  assert.equal(await selectFusionController({}, [], providers, ready('second', 'worker-only'), settings), 'second');
  const context = { project_path: '/analysis' };
  assert.equal(await selectFusionController(context, [], providers, ready('first', 'second'), settings),
    await selectFusionController(context, [], providers, ready('second', 'first'), settings));
  const checks = [];
  assert.equal(await selectFusionController({ preferred_app: 'first', model: 'required' }, [], providers,
    ready('first', 'second'), async app => {
      checks.push(app);
      if (app === 'first') throw Error('model unavailable');
    }), 'second');
  assert.deepEqual(checks, ['first', 'second']);
  await assert.rejects(selectFusionController({ model: 'missing' }, [], providers, ready('first'), async () => {
    throw Error('model unavailable');
  }), error => error.message === 'fusion_controller_unavailable'
    && error.feedback.expected.controllers[0].reason === 'model unavailable');
  await assert.rejects(selectFusionController({ app: 'worker-only' }, [], providers, noDiscovery),
    /fusion_controller_unsupported/);
  const main = { app: 'first', model: 'fixture', effort: '' };
  const state = { capabilities: [{ app: 'first', available: true, models: [{ model: 'fixture', efforts: [] }] }] };
  assert.deepEqual(validateExecution(state, main, providers, 'controller'), main);
});

test('one heterogeneous batch refreshes only missing local Worker model catalogs', async () => {
  const fetched = [];
  const state = { capabilities: [{ app: 'second', available: true }] };
  const runner = { run: state, commit: fn => fn(state), agent: {
    capabilities: async (run, app, role) => {
      assert.equal(run, state);
      assert.deepEqual(role, { worker: true });
      fetched.push(app);
      return { app, available: true };
    },
  } };
  await FusionRunner.prototype.refreshWorkerModels.call(runner, [
    { execution: { app: 'second' } },
    { execution: { app: 'worker-only' } },
    { execution: { app: 'worker-only' } },
    { target: 'configured-peer', execution: { app: 'remote' } },
  ]);
  assert.deepEqual(fetched, ['worker-only']);
  assert.deepEqual(state.capabilities.map(row => row.app), ['worker-only', 'second']);
});

test('Worker collaboration reports the launched tool channel and ordinary Hub tasks use the continuation inbox', () => {
  const live = { worker: true, workerTools() {} };
  assert.equal(fusionWorkerCollaboration({}, {}, live), 'pending');
  assert.equal(fusionWorkerCollaboration({}, { acceptedAt: 10 }, live), 'unknown');
  assert.equal(fusionWorkerCollaboration({}, { workerCollaboration: 'live' }, live), 'live');
  assert.equal(fusionWorkerCollaboration({}, { workerCollaboration: 'next_turn_inbox' }, live), 'next_turn_inbox');
  assert.equal(fusionWorkerCollaboration({ workerProject: { host: 'ra-hub:node' } }, {}, live), 'next_turn_inbox');
});

test('old tool effects and new native tool receipts share the same reader', () => {
  const receipt = { bindingId: 'binding', transport: 'mcp', value: null };
  assert.equal(fusionNativeReceipt({ codexReceipt: receipt }), receipt);
  assert.equal(fusionNativeReceipt({ nativeReceipt: receipt }), receipt);
});
