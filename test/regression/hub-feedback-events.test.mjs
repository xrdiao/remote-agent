import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHubFeedbackEvents } from '../../server/hub/feedback-events.mjs';
import { hubDigest } from '../../server/hub/protocol.mjs';
import { createWebhookDelivery } from '../../server/integrations/ra-mcp/webhook.mjs';

test('Hub native webhook targets the Work maintainer and the original reporter separately', async t => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ra-feedback-hook-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const journal = [], deliveries = [];
  const node = { public: 'node-key', root: '/relay' }, target = 'a'.repeat(16);
  const reporter = 'reporter', maintainer = 'work-maintainer', other = 'other-user';
  const reportId = 'example-report', project = '/relay/ra-dev';
  let listener, oldest = 1, deliveryAttempts = 0;
  const router = {
    async dispatch(access, name, envelope) {
      assert.equal(name, 'ra_read');
      if (envelope.action === 'get_task') {
        const task_id = envelope.params.task_id;
        const result = access.device.id === reporter && task_id === 'ordinary'
          ? { task_id, state: 'RUNNING', app: 'codex' } : { error: 'task_not_found' };
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
      assert.equal(envelope.action, 'fusion_status');
      assert.equal(envelope.target, target);
      const { run_id, work_id } = envelope.params;
      const data = access.device.id === maintainer && run_id === 'fusion-run' && work_id === 'fusion-work'
        ? { run_id, works: [{ id: work_id }] } : { error: 'fusion_not_found' };
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    },
    events: {
      get oldest() { return oldest; },
      subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
      async replay(cursor, filter, limit) {
        const events = journal.filter(item => item.event_seq >= oldest && item.event_seq > cursor && filter(item)).slice(0, limit);
        return { events, cursor: events.at(-1)?.event_seq ?? cursor };
      },
    },
    nodeAccess(_actor, known, _required, { sourceKey }) {
      if (known !== node || sourceKey && sourceKey !== hubDigest(node.public)) return 'unknown_target';
    },
  };
  const schedule_id = 'b'.repeat(64);
  const store = {
    async scheduleGet(id) {
      return id === schedule_id ? { owner:reporter,client:'client-'+reporter,jobs:[{target}],
        keys:{[target]:hubDigest(node.public)} } : undefined;
    },
    principal: id => [reporter, maintainer, other].includes(id) ? { id } : undefined,
    computer: id => id === target ? node : undefined,
    async routeReceipt(owner, action, id) {
      return owner === reporter && action === 'feedback' && id === reportId ? [{ computer_id: target }] : [];
    },
  };
  const delivery = createWebhookDelivery(async request => {
    assert(request.authorized());
    assert.match(request.headers['webhook-signature'], /^v1,/);
    const body = JSON.parse(request.body.toString());
    if (request.verify) return { status: 200, body: JSON.stringify({ challenge: body.challenge }) };
    if (body.data?.attempt_id === 'queued-across-prune' && ++deliveryAttempts === 1) {
      oldest = journal.length + 1;
      return { status: 503, body: '' };
    }
    deliveries.push({ subscription: request.headers['X-MCP-Subscription-Id'], body });
    return { status: 200, body: '' };
  });
  const auth = { canSubscribe: () => true, canDispatch: owner => owner.device === maintainer };
  const start = () => createHubFeedbackEvents({ auth, store, router, dataDir, delivery });
  let events = start();
  t.after(() => events.close());
  const access = id => ({ device: { id }, client: 'client-' + id, scope: id === maintainer ? 'ra:read ra:control' : 'ra:read' });
  const invoke = (id, method, params) => events.handle(method, params, access(id), () => true);
  const subscribe = (id, name, args, route = 'callback') => invoke(id, 'events/subscribe', { name,
    arguments: { target, ...args }, delivery: { mode: 'webhook', url: 'https://work.example.org/' + route,
      secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64') } });
  const names = (await invoke(maintainer, 'events/list', {})).events.map(row => row.name);
  assert.deepEqual(names.sort(), ['feedback.batch_ready', 'feedback.resolved', 'fusion.main_terminal', 'mailbox.message', 'schedule.status',
    'task.cancelled', 'task.completed', 'task.failed']);
  const outcome = await subscribe(reporter, 'feedback.resolved', { task_id: reportId });
  const work = await subscribe(maintainer, 'feedback.batch_ready', { project_path: project });
  await assert.rejects(subscribe(other, 'feedback.resolved', { task_id: reportId }), /denied/);
  await assert.rejects(subscribe(reporter, 'feedback.batch_ready', { project_path: project }), /denied/);

  const emit = (name, owner, path, extra = {}) => {
    const row = { type: 'task_event', event_seq: journal.length + 1, computer_id: target, source_key: hubDigest(node.public),
      data: { name, task_id: reportId, hub_event_owner: owner, app: 'codex', at: Date.now(), project_path: path, ...extra } };
    journal.push(row);
    listener(row);
    return row;
  };
  const ready = emit('feedback.batch_ready', maintainer, project, { state: 'ready' });
  listener(ready);
  const waitFor = async (count, turns = 30) => {
    for (let i = 0; i < turns && deliveries.length < count; i++) await delay(25);
    assert.equal(deliveries.length, count);
  };
  await waitFor(1);
  assert.equal(deliveries[0].subscription, work.id);
  assert.equal(deliveries[0].body.data.batch_id, reportId);
  emit('feedback.resolved', reporter, '/relay', { state: 'candidate', summary: 'Verified candidate' });
  await waitFor(2);
  assert.equal(deliveries[1].subscription, outcome.id);
  assert.equal(deliveries[1].body.data.summary, 'Verified candidate');

  const terminal = 'fusion.main_terminal';
  const args = { task_id: 'fusion-work', project_path: project, run_id: 'fusion-run', attempt_id: 'matching-attempt' };
  await assert.rejects(subscribe(maintainer, terminal, { task_id: args.task_id }), /Invalid event parameters/);
  await assert.rejects(subscribe(other, terminal, args), error =>
    error.code === -32024 && error.data?.stage === 'fusion_work_lookup'
    && error.data.next_call.arguments.params.work_id === args.task_id);
  const live = await subscribe(maintainer, terminal, args);
  const event = { task_id: args.task_id, run_id: args.run_id, attempt_id: args.attempt_id, state: 'cancelled' };
  emit('task.completed', maintainer, project, event);
  emit(terminal, other, project, event);
  emit(terminal, maintainer, '/relay/wrong-project', event);
  emit(terminal, maintainer, project, { ...event, attempt_id: 'unrelated' });
  const matched = emit(terminal, maintainer, project, event);
  listener(matched);
  await waitFor(3);
  assert.equal(deliveries[2].subscription, live.id);
  assert.deepEqual(deliveries[2].body.data, {
    computer_id: target, source: 'fusion', app: 'codex', task_id: args.task_id, work_id: args.task_id,
    run_id: args.run_id, attempt_id: args.attempt_id, state: 'cancelled',
  });
  const replay = await subscribe(maintainer, terminal, args, 'new-work-thread');
  await waitFor(4);
  assert.equal(deliveries[3].subscription, replay.id);
  assert.equal(deliveries[3].body.eventId, deliveries[2].body.eventId);
  oldest = journal.length + 1;
  await subscribe(reporter, 'feedback.resolved', { task_id: reportId }, 'after-prune');
  await subscribe(maintainer, terminal, args, 'after-prune-main');
  await delay(70);
  assert.equal(deliveries.length, 4, 'a live process no longer replays entries discarded by the journal');
  const newest = emit(terminal, maintainer, project, { ...event, attempt_id: 'new-attempt' });
  const newOnly = await subscribe(maintainer, terminal, { ...args, attempt_id: 'new-attempt' }, 'recent');
  await waitFor(5);
  assert.equal(deliveries[4].subscription, newOnly.id);
  assert.equal(deliveries[4].body.data.attempt_id, newest.data.attempt_id);

  const queued = await subscribe(maintainer, terminal, { ...args, attempt_id: 'queued-across-prune' }, 'queued');
  emit(terminal, maintainer, project, { ...event, attempt_id: 'queued-across-prune' });
  for (let i = 0; i < 30 && !deliveryAttempts; i++) await delay(25);
  assert.equal(deliveryAttempts, 1);
  await subscribe(maintainer, terminal, args, 'after-queued-prune');
  await waitFor(6, 90);
  assert.equal(deliveries[5].subscription, queued.id);

  events.close();
  events = start();
  const task = { task_id: 'ordinary' };
  await assert.rejects(subscribe(other, 'task.completed', task), /denied/);
  await assert.rejects(subscribe(reporter, 'task.completed', { project_path: project }), /Invalid event/);
  const job = await subscribe(reporter, 'task.completed', task);
  assert.equal(job.callback_reason, 'webhook_verified');
  emit('task.completed', other, project, { ...task, state: 'completed' });
  emit('task.completed', reporter, project, { ...task, state: 'failed' });
  const done = emit('task.completed', reporter, project, { ...task, state: 'completed' });
  listener(done);
  await waitFor(7);
  assert.deepEqual(deliveries[6].body.data, { computer_id: target, source: 'mcp',
    app: 'codex', task_id: task.task_id, state: 'completed' });
  await assert.rejects(subscribe(other, 'task.completed', task), /denied/);
  await assert.rejects(subscribe(reporter, 'feedback.resolved', task), /denied/);
  events.close();
  events = start();
  const resumed = await subscribe(reporter, 'task.completed', task, 'another-thread');
  await waitFor(8);
  assert.equal(deliveries[7].subscription, resumed.id);
  assert.equal(deliveries[6].body.eventId, deliveries[7].body.eventId);
  for (const state of ['failed', 'cancelled']) {
    const id = 'retained-' + state;
    const name = 'task.' + state;
    emit(name, reporter, project, { task_id: id, state });
    await delay(20);
    const result = await subscribe(reporter, name, { task_id: id });
    await waitFor(state === 'failed' ? 9 : 10);
    assert.equal(deliveries.at(-1).subscription, result.id);
    assert.equal(deliveries.at(-1).body.data.state, state);
  }
  assert.equal(deliveries[5].body.data.attempt_id, 'queued-across-prune');

  const scheduled = (state, fields = {}) => {
    const seq = journal.length+1;
    const event = {type:'schedule_event',event_id:'scheduler:'+seq,event_seq:seq,
      computer_id:target,source_key:hubDigest(node.public),data:{schedule_id,task_id:schedule_id,
        hub_event_owner:reporter,at:Date.now(),name:'schedule.'+state,state,...fields}};
    journal.push(event);
    listener(event);
    return event;
  };
  const watch = {schedule_id};
  const name = 'schedule.status';
  await assert.rejects(subscribe(other,name,watch), /denied/);
  await assert.rejects(subscribe(reporter,name,{schedule_id:'c'.repeat(64)}), /denied/);
  await assert.rejects(subscribe(reporter,name,{task_id:schedule_id}), /Invalid event/);
  await assert.rejects(events.handle('events/subscribe',{name,arguments:{target,...watch},
    delivery:{mode:'webhook',url:'https://work.example.org/test',secret:'whsec_'+Buffer.alloc(32,1).toString('base64')}},
    {...access(reporter),client:'other-client'},()=>true), /denied/);
  scheduled('blocked');
  const subscription = await subscribe(reporter,name,watch);
  await waitFor(11);
  assert.equal(deliveries.at(-1).subscription,subscription.id);
  assert.deepEqual(deliveries.at(-1).body.data,{computer_id:target,schedule_id,state:'blocked',terminal:false});
  scheduled('failed',{hub_event_owner:other});
  scheduled('completed',{schedule_id:'a'.repeat(64),task_id:'a'.repeat(64)});
  const completed = scheduled('completed');
  listener(completed);
  await waitFor(12);
  assert.deepEqual(deliveries.at(-1).body.data,{computer_id:target,schedule_id,state:'completed',terminal:true});
  events.close();
  events = start();
  await delay(50);
  assert.equal(deliveries.length,12);
});
