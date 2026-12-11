import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { resolveHubWorkerTarget, executeHubWorker, verifiedHubTask } from '../../server/fusion/hub-worker.mjs';
import { fusionProject } from '../../server/fusion/state.mjs';
import { windowsProjectPath } from '../../lib/platform/windows.mjs';

const target = '0123456789abcdef';
const host = 'ra-hub:' + target;

test('remote Worker project identity comes from the selected Windows target', async () => {
  const actions = [];
  const route = { target: 'windows-lab', app: 'codex', workspace: 'd:/jupyter/project', mode: 'core' };
  const call = async (id, action, params) => {
    actions.push({ id, action, params });
    if (action === 'list_nodes') return { nodes: [{ computer_id: target, online: true, effective_access: 'control' }] };
    assert.equal(id, target);
    const valid = windowsProjectPath(params.project_path);
    return valid ? { workspace: { root: 'D:\\Jupyter\\Project', platform: 'windows' },
      apps: { codex: { scoped_execution: false, service_available: true, can_create_task: true } } }
      : { error: 'invalid_task_project' };
  };
  const selected = await resolveHubWorkerTarget(route, call, undefined, 'core');
  assert.equal(actions[1].params.project_path, route.workspace, 'source sends the target spelling without rewriting it');
  assert.equal(selected.project.root, 'D:\\Jupyter\\Project');
  const task = randomUUID();
  assert.equal(verifiedHubTask({ app: 'codex', project: 'D:/Jupyter/Project', task_id: task },
    selected.project, 'codex', task).task_id, task);
  assert.throws(() => verifiedHubTask({ app: 'codex', project: 'D:/jupyter/Project', task_id: task },
    selected.project, 'codex', task), /identity_mismatch/);
  assert.equal(fusionProject('D:/jupyter/project', host).platform, 'win32');
  await assert.rejects(resolveHubWorkerTarget({ ...route, mode: 'scoped' }, call), /native_task_scope_unsupported/);
  await assert.rejects(resolveHubWorkerTarget(route, call), /fusion_hub_worker_target_required/);
  for (const workspace of ['//foreign/share', 'D:relative', '\\\\?\\D:\\project', 'D:/parent/../project']) {
    await assert.rejects(resolveHubWorkerTarget({ ...route, workspace }, call, undefined, 'core'), /invalid_task_project/);
  }
  const before = actions.length;
  await assert.rejects(resolveHubWorkerTarget({ ...route, mode: 'scoped' }, call, undefined, 'scoped', []), /not_authorized/);
  assert.equal(actions.length, before + 1, 'an ungranted target never runs a native probe');
});

test('failed and unconfirmed submissions preserve their original evidence and recovery path', async () => {
  const operation_id = randomUUID();
  const project = fusionProject('/target/project', host, 'linux');
  const calls = [];
  const run = (call, recovering = false) => executeHubWorker({
    call: async (_target, action, params) => { calls.push({ action, params }); return call(action); },
    project, app: 'opencode', attemptId: 'stable', prompt: 'fixture', access: 'read', paths: ['proof'],
    onSubmitting() {}, recovering,
  });
  const rejected = { operation: 'submit_task', state: 'FAILED', error: 'invalid_native_task_scope', operation_id };
  const failed = await run(() => rejected);
  assert.deepEqual(failed.operationReceipt, rejected);
  assert.equal(failed.completed, false);
  assert.deepEqual(calls.map(row => row.action), ['submit_task']);
  calls.length = 0;
  const unknown = { operation: 'submit_task', state: 'UNKNOWN', operation_id };
  await assert.rejects(run(() => unknown), /operation_receipt_unconfirmed/);
  assert.deepEqual(calls.map(row => row.action), ['submit_task', 'operation_status']);
  calls.length = 0;
  await assert.rejects(run(() => unknown, true), /operation_receipt_unconfirmed/);
  assert.deepEqual(calls.map(row => row.action), ['operation_status']);
  assert.equal(calls[0].params.client_request_id, 'fusion-worker:stable');
  calls.length = 0;
  const storageUnavailable = await run(action => {
    if (action === 'submit_task') throw Error('hub_journal_unavailable');
    return rejected;
  });
  assert.deepEqual(storageUnavailable.operationReceipt, rejected);
  assert.deepEqual(calls.map(row => row.action), ['submit_task', 'operation_status']);
  calls.length = 0;
  const unapplied = await run(() => ({ state: 'FAILED', error: 'write_not_dispatched', preflight_rejected: true }));
  assert.equal(unapplied.error, 'write_not_dispatched');
  assert.deepEqual(calls.map(row => row.action), ['submit_task']);
});
