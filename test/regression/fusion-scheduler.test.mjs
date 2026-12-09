import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { saveConfig } from '../../lib/auth.mjs';
import { coordinateDispatchSeat, registerDispatchActivity, registerDispatchWaiters,
  onDispatchQueueChanged, dispatchQueueChanged } from '../../server/core/driver.mjs';
import { FusionScheduler } from '../../server/fusion/scheduler.mjs';
import { assertScopedFusionProject } from '../../server/fusion/control.mjs';
import { fusionProject } from '../../server/fusion/state.mjs';

test('independent jobs in one project fill remaining app seats and skip blocked predecessors', async t => {
  saveConfig({ dispatchConcurrency: 3 });
  const app = 'codex';
  const scheduler = new FusionScheduler();
  const holders = new Map([['main', { id: 'main', app, reserved: true }]]);
  const detachActivity = registerDispatchActivity('fusion', () => holders.values());
  const detachWaiters = registerDispatchWaiters('fusion', value => scheduler.dispatchWaiters(value));
  const detachSignal = onDispatchQueueChanged(value => scheduler.drain(value));
  t.after(() => { detachActivity(); detachWaiters(); detachSignal(); });
  let enabled = false;
  const releases = new Map(), started = [];
  function submit(id, order, ready = () => true) {
    return scheduler.submit({
      runId: 'one-workbench', attemptId: id, lane: 'worker', app,
      dispatch: { app, id, project: 'one-project', order }, ready,
      claim: () => coordinateDispatchSeat({ app, id, source: 'fusion' }, () => {
        holders.set(id, { id, app, reserved: true });
      }).admitted,
      execute: () => {
        started.push(id);
        return new Promise(resolve => releases.set(id, () => {
          holders.delete(id);
          dispatchQueueChanged(app);
          resolve();
        }));
      },
    });
  }
  const dependent = submit('depends', 1, () => enabled);
  const second = submit('beta', 2);
  const first = submit('alpha', 2);
  await setImmediate();
  assert.deepEqual(started, ['alpha', 'beta']);
  releases.get('alpha')();
  await first;
  await setImmediate();
  assert.deepEqual(started, ['alpha', 'beta']);
  enabled = true;
  dispatchQueueChanged(app);
  await setImmediate();
  assert.deepEqual(started, ['alpha', 'beta', 'depends']);
  releases.get('beta')();
  releases.get('depends')();
  await Promise.all([second, dependent]);
});

test('Fusion project authority covers new output paths in the project and rejects a symlink escape',
  { skip: process.platform === 'win32' }, () => {
    const { RA_MCP_TEST_ROOT: root } = process.env;
    const project = path.join(root, 'project');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(project);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(project, 'escape'));
    const authorized = fusionProject(project);
    assert.doesNotThrow(() => assertScopedFusionProject(authorized, ['new/result.txt']));
    assert.throws(() => assertScopedFusionProject(authorized, ['escape/result.txt']), { message: 'workspace_escape' });
  });
