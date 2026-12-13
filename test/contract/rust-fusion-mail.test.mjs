import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createFixture } from './rust-fixture.mjs';

test('Fusion group notifications are queued as pointers and read by the bound member', { timeout: 15000 }, async t => {
  const deliveries = [];
  const authorize = () => true;
  const fixture = await createFixture({ transport: 'stdio', async driverRequest({ method, params }) {
    if (method !== 'driver_mail_wake') throw Error('Unexpected native call: ' + method);
    const { projectFusionMailWake } = await import('../../server/fusion/mail-wake.mjs');
    const result = await projectFusionMailWake(params, id => assert.equal(id, authority.device_id), authorize);
    deliveries.push(result);
    return result;
  } });
  t.after(() => fixture.close());
  const { listDevices, computerId } = await import('../../lib/auth.mjs');
  const { installRustFusionJournal } = await import('../../server/core/fusion-store.mjs');
  const { newFusionRun, fusionProject, fusionState } = await import('../../server/fusion/state.mjs');
  const { fusionRuntime } = await import('../../server/fusion/runner.mjs');
  const { communicate, mainCollaborationActor } = await import('../../server/fusion/collaboration.mjs');
  const authority = { device_id: listDevices()[0].id, principal_id: 'mcp', authorization_ref: 'fixture',
    computer_id: computerId(), action: 'fusion_submit' };
  const detach = await installRustFusionJournal({ request: fixture.call });
  t.after(detach);
  fusionState.initialize();
  fusionRuntime.authorizeDispatch = authorize;
  const project = fusionProject(fixture.project);
  const binding = { id: randomUUID(), threadId: randomUUID(), role: 'main', app: 'opencode', windowId: '', project };
  const work = { id: randomUUID(), status: 'running', project, plans: [], deliveries: [] };
  const native = { threadId: binding.threadId, turnId: randomUUID() };
  const main = { id: randomUUID(), kind: 'main', workId: work.id, bindingId: binding.id, native,
    app: binding.app, created: Date.now(), status: 'running' };
  const initial = newFusionRun(authority.device_id, project, { app: binding.app });
  initial.main.bindingId = binding.id;
  const run = fusionState.create({ ...initial, works: [work], bindings: [binding], attempts: [main],
    status: 'running', externalAuthority: authority, projectScoped: true });
  await fusionState.flush();
  t.after(() => fusionRuntime.runners.get(run)?.dispose());
  const send = await fixture.call('mail_send', { to: 'work:' + work.id, kind: 'question',
    body: 'fixture-private-message', client_request_id: 'group:send' });
  assert.equal(send.result.delivered, 1);
  for (let i = 0; i < 50 && !deliveries.length; i++) await sleep(100);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].queued, true);
  const notification = run.events.find(row => row.data.mailWake);
  assert.equal(notification.data.to, 'main');
  assert.equal(notification.deliveredTo, '');
  assert(!JSON.stringify(notification).includes('fixture-private-message'));
  const actor = mainCollaborationActor(run, native, work.id);
  const input = { op: 'mail_read', client_request_id: 'group:read' };
  await assert.rejects(communicate(run, actor, input, null, () => false), /durable_dispatch_not_authorized/);
  const read = await communicate(run, actor, input, null, authorize);
  assert.equal(read.result.body, 'fixture-private-message');
  assert.deepEqual(await communicate(run, actor, input, null, authorize), read);
  assert.equal(run.attempts.length, 1);
  console.log(JSON.stringify({ send, deliveries, notification, read }));
});
