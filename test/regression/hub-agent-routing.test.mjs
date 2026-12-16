import { enrollFixture, enrollmentApplicant, fixtureEntryKey } from './fixtures/hub-enrollment.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { listenHubAdmin, hubAdminRequest } from '../../server/hub/admin-ipc.mjs';
import { hubDigest, hubKeyPair, hubPacket, validPeerInvocation } from '../../server/hub/protocol.mjs';
import { publicResult, toolPayload, wireToolName } from '../../lib/mcp-tool-result.mjs';
import { openHubStore } from '../../server/hub/storage.mjs';
import { createHubRouter } from '../../server/hub/router.mjs';
import { evaluateAccess } from '../../server/hub/access.mjs';

const target = 'bbbbbbbbbbbbbbbb';
const source = 'aaaaaaaaaaaaaaaa';

test('Hub instance ownership precedes startup and survives a process crash', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const initialized = openHubStore(dir, { initialize: true });
  assert.throws(() => openHubStore(dir), /hub_admin_already_running/);
  await initialized.close();
  const port = async () => {
    const reservation = net.createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const result = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    return result;
  };
  const start = async () => {
    const listen = await port();
    const child = spawn(process.execPath, ['server/hub/main.mjs', 'serve'], {
      env: { ...process.env, RA_HUB_DATA_DIR: dir, RA_HUB_ISSUER: 'https://127.0.0.1:' + listen, RA_HUB_PORT: String(listen) },
      stdio: ['ignore','pipe','pipe'],
    });
    const exited = once(child,'exit');
    let error = '';
    child.stderr.on('data', chunk => error += String(chunk));
    const ready = once(child.stdout,'data', { signal: AbortSignal.timeout(5000) }).then(([value]) => String(value));
    void ready.catch(() => {});
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
    return { child, exited, ready, error: () => error };
  };
  const first = await start(), second = await start();
  const active = await Promise.race([first.ready.then(() => first), second.ready.then(() => second)]);
  const rejected = active === first ? second : first;
  assert.deepEqual(await rejected.exited,[1,null]);
  assert.match(rejected.error(), /hub_admin_already_running/);
  assert.equal((await hubAdminRequest(dir,{ command:'status' })).nodes,0);
  active.child.kill('SIGKILL');
  assert.deepEqual(await active.exited,[null,'SIGKILL']);
  const recovered = await start();
  assert.match(await recovered.ready,/listening/);
  assert.equal((await hubAdminRequest(dir,{ command:'status' })).nodes,0);
  recovered.child.kill();
  await recovered.exited;
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.homedir(), 'hub-v2-'));
  const store = openHubStore(dir, { initialize: true });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const enroll = (id,preset) => enrollFixture(store,'node',id,preset,{key:hubKeyPair().publicKey,label:id});
  return { dir, store, enroll };
}

test('unified access reports exact reasons in order and applies hot updates', async t => {
  const { store, enroll } = fixture(t);
  await enroll(source, { alias: 'origin', peer_targets: ['tag:gpu'] });
  await enroll(target, { alias: 'worker', tags: ['gpu'] });
  const principal = { role: 'node_agent', scope: 'read' };
  const check = (online = true) => evaluateAccess(principal, { ...store.computer(target), online }, 'control', store.computer(source));
  assert.equal(evaluateAccess(principal, undefined, 'control'), 'unknown_target');
  assert.equal(check(false), 'target_offline');
  assert.equal(check(), 'node_peer_control_disabled');
  await store.setNode(source, { can_control_peers: true });
  await store.setNode(target, { tags: [] });
  assert.equal(check(), 'principal_target_not_allowed');
  await store.setNode(target, { tags: ['gpu'] });
  assert.equal(check(), 'node_inbound_disabled');
  await store.setNode(target, { inbound: 'read' });
  assert.equal(check(), 'node_inbound_read_only');
  await store.setNode(target, { inbound: 'control' });
  assert.equal(check(), 'principal_scope_read_only');
  principal.scope = 'control';
  assert.equal(check(), undefined);
});

test('enrollment requires a window, owner approval, key binding and PKCE redemption', async t => {
  const {store}=fixture(t);
  const applicant=enrollmentApplicant({key:hubKeyPair().publicKey,label:'isolated worker'});
  const {code_verifier,...identity}=applicant;
  assert.equal((await store.enrollment.request('node',target,identity)).state,'denied');
  assert.deepEqual(await store.pending(),[]);
  const principal=await enrollFixture(store,'agent','agent-client',{scope:'control'},{label:'Agent',scope:'ra:read ra:control'});
  await assert.rejects(()=>store.enrollment.open(store.principal(principal.id),'node'),/pairing_not_allowed/);
  await store.setPrincipal(principal.id,{can_initiate_pairing:true});
  await store.enrollment.open(store.principal(principal.id),'node',{alias:'worker',inbound:'read'},target);
  const req=await store.enrollment.request('node',target,identity);
  assert.equal(req.state,'pending');
  assert.equal(store.computer(target),undefined);
  assert.equal((await store.enrollment.request('node',source,identity)).state,'denied');
  assert.equal((await store.enrollment.request('node',target,identity)).id,req.id);
  await store.decide(req.id,true);
  assert.equal(store.computer(target),undefined,'approval alone does not enroll a key');
  const approved=await store.enrollment.status(req.id,'node',target,identity);
  const input={...identity,request_id:req.id,code:approved.code,code_verifier};
  await assert.rejects(()=>store.enrollment.redeem('node',target,{...input,code_verifier:'x'.repeat(43)}),/invalid_grant/);
  await assert.rejects(()=>store.enrollment.redeem('node',target,{...input,key:hubKeyPair().publicKey}),/invalid_grant/);
  assert.equal((await store.enrollment.redeem('node',target,input)).device,target);
  assert.equal((await store.enrollment.redeem('node',target,input)).device,target,'response loss recovers original grant');
  assert.equal(store.resolve('worker').id,target);
});

test('durable receipt fences survive retention and restart while snapshot routes remain bounded', async t => {
  const { dir, store } = fixture(t);
  const original = (await store.reserve(target, 'client', 'create_file', undefined, 'first', { path: 'a' }, true)).row;
  const operation = randomUUID();
  assert(await store.bindOperation(original, operation, 'task-original'));
  const db = new DatabaseSync(path.join(dir, 'hub.sqlite'));
  t.after(() => db.close());
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
  assert.deepEqual(tables, ['agent_mailboxes','agent_messages','authorization_requests','enrollment_windows','hub_control_requests','hub_event_offsets','hub_event_retention','hub_events','hub_meta','hub_schedules','hub_subscriptions','hub_ticket_routes','nodes','principals','receipts','sqlite_sequence','task_index']);
  const insert = db.prepare(`INSERT INTO receipts(computer_id,principal_id,action,request_digest,intent_digest,created_at,expires_at)
    VALUES(?,?,?,?,?,?,?)`);
  const now = Date.now();
  db.prepare('UPDATE receipts SET created_at=?,last_access_at=?,expires_at=? WHERE id=?').run(now-2000,now-2000,now-1,original.id);
  db.exec('BEGIN');
  for (let index = 0; index < 50001; index++) insert.run(target, 'fixture', 'run_command', 'old-' + index, 'fixture', now - 1000, now + 10000);
  insert.run(target, 'fixture', 'run_command', 'expired', 'fixture', now - 8000, now - 1000);
  db.exec('COMMIT');
  assert.equal((await store.findOperation(target,'client','create_file',operation)).op,operation);
  assert((await store.reserve(target, 'client', 'create_file', undefined, 'later', { path: 'b' }, true)).fresh);
  assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get().n, 50004);
  assert.equal(db.prepare("SELECT count(*) AS n FROM receipts WHERE request_digest='expired'").get().n, 1);
  assert.equal((await store.reserve(target, 'client', 'create_file', undefined, 'first', { path: 'a' }, true)).row.op, operation);
  await assert.rejects(() => store.reserve(target, 'client', 'create_file', undefined, 'first', { path: 'different' }, true), /operation_id_conflict/);
  await assert.rejects(() => store.reserve(source, 'client', 'create_file', undefined, 'first', { path: 'a' }, true), /operation_id_conflict/);
  assert.deepEqual(await store.routeReceipt('client','create_file',undefined,'first'),[{computer_id:target}]);
  assert.equal(db.prepare('SELECT last_access_at FROM receipts WHERE id=?').get(original.id).last_access_at,now-2000,'receipt lookup does not write SQLite');
  assert.deepEqual((await store.taskTargets('task-original')).map(row => row.computer_id), [target]);
  assert(await store.indexSnapshotTasks(['snapshot-task'], source));
  assert.deepEqual((await store.taskTargets('snapshot-task')).map(row => row.computer_id), [source]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get().n, 50004);
  assert.equal(db.prepare("SELECT count(*) AS n FROM receipts WHERE action='__task_snapshot__'").get().n, 0);
  assert.equal((await store.findOperation(target,'client','create_file',operation)).op,operation);
  assert.equal(db.prepare('SELECT count(*) AS n FROM task_index').get().n, 1);
  const insertTask = db.prepare('INSERT INTO task_index VALUES(?,?,?,?)');
  db.exec('BEGIN');
  for (let i = 0; i < 50001; i++) insertTask.run('old-task-' + i, source, now - 1000, now + 10000);
  insertTask.run('expired-task', source, now - 1000, now - 1);
  db.exec('COMMIT');
  await store.pruneTaskIndex();
  assert.equal(db.prepare('SELECT count(*) AS n FROM task_index').get().n, 50000);
  assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get().n, 50004);
  assert.deepEqual(await store.taskTargets('expired-task'), []);
  assert.deepEqual((await store.taskTargets('snapshot-task')).map(row => row.computer_id), [source]);
  const principal=await enrollFixture(store,'agent','principal-client',{scope:'control',targets:['worker']},{label:'scoped agent',scope:'ra:read ra:control'});
  assert.equal(principal.state, 'approved');
  assert.equal(store.principal(principal.id).scope, 'control');
  assert.deepEqual((await store.setPrincipal(principal.id, { scope: 'read', targets: ['tag:lab'], can_initiate_pairing: true })).targets,
    ['tag:lab']);
});

test('ordinary tasks separate host triggers from executable Hub pull subscriptions', async t => {
  const { store, enroll } = fixture(t);
  await enroll(target, { alias: 'worker', inbound: 'control' });
  const principal = await enrollFixture(store, 'agent', 'task-route', { scope: 'control' },
    { label: 'Task observer', scope: 'ra:read ra:control' });
  const access = { device: { id: principal.id }, scope: 'ra:read ra:control', client: 'task-route' };
  const task_id = randomUUID(), operation_id = randomUUID();
  const peer = {
    busy: () => false,
    capabilities: { ra_read: ['operation_status'], ra_control: ['submit_task'], canonical_write: true },
    async request(frame) {
      if (frame.type === 'canonical_write') return { canonical_input: 'a'.repeat(64) };
      return { result: hubPacket({ operation: 'submit_task', operation_id, task_id, state: 'ACKNOWLEDGED' }) };
    },
  };
  const router = createHubRouter(store, id => id === target ? peer : undefined);
  const call = async (name, args) => toolPayload(publicResult(await router.dispatch(access, wireToolName(name), args,
    { authorized: () => true })));
  const task = await call('rd_control', { action: 'submit_task', target: 'worker', params: {
    app: 'codex', project_path: '/workspace', prompt: 'Check work', client_request_id: 'job' } });
  assert.equal(task.task_id, task_id, JSON.stringify(task));
  const watch = task.terminal_subscription;
  assert.equal(watch.name, 'rd_control');
  assert.equal(watch.arguments.target, target);
  assert.equal(watch.arguments.params.target, undefined);
  assert.deepEqual(task.host_subscription.triggers, ['task.completed','task.failed','task.cancelled'].map(event =>
    ({ event, params: { target, task_id, replay: 'retained' } })));
  await router.events.push(target, 'task_event', { task_id, name: 'task.queued', state: 'queued' });
  await router.events.push(target, 'task_event', { task_id, name: 'task.completed', state: 'completed' });
  const subscription = await call(watch.name, watch.arguments);
  assert.ok(subscription.id, JSON.stringify(subscription));
  const event = await call('rd_read', { action: 'pull_events', params: { id: subscription.id } });
  assert.deepEqual(event.events.map(e => e.data.name), ['task.completed']);
  assert.deepEqual(event.next_call, { name: 'rd_read', arguments: { action: 'get_task', target, params: { task_id } } });
  const restored = await call('rd_read', { action: 'operation_status', params: { operation_id } });
  assert.deepEqual(restored.terminal_subscription, watch);
});

test('Fusion submit receipts route their suggested observation to the original node', async t => {
  const { store, enroll } = fixture(t);
  await enroll(target, { alias: 'worker', inbound: 'control' });
  const principal = await enrollFixture(store, 'agent', 'fusion-route-client', { scope: 'control' },
    { label: 'Fusion observer', scope: 'ra:read ra:control' });
  const access = { device: { id: principal.id }, scope: 'ra:read ra:control', client: 'fusion-route-client' };
  const work_id = randomUUID(), run_id = randomUUID(), operation_id = randomUUID();
  const ready = { name: 'ra_read', arguments: { action: 'fusion_status', params: { work_id, wait_ms: 35000 } } };
  let observedWait;
  const peer = {
    busy: () => false,
    capabilities: { ra_read: ['fusion_status', 'operation_status'], ra_control: ['fusion_submit'], canonical_write: true },
    async request(frame) {
      if (frame.type === 'canonical_write') return { canonical_input: 'a'.repeat(64) };
      if (frame.type === 'receipt') assert.equal(frame.operation_id, operation_id);
      else if (frame.arguments.action === 'fusion_status') {
        observedWait = frame.arguments.params.wait_ms;
        return { result: hubPacket({ works: [{ id: work_id, status: 'completed' }] }) };
      } else assert.equal(frame.arguments.action, 'fusion_submit');
      const id = frame.arguments?.params?.client_request_id === 'fusion-indexed-continue' ? randomUUID() : operation_id;
      return { result: hubPacket({ operation: 'fusion_submit', operation_id: id, state: 'SUCCEEDED', result: { work_id, run_id, next_call: ready } }) };
    },
  };
  const router = createHubRouter(store, id => id === target ? peer : undefined);
  const call = (name, args) => router.dispatch(access, name, args, { authorized: () => true }).then(toolPayload);
  const sent = await call('ra_control', { action: 'fusion_submit', target: 'worker',
    params: { project_path: '/workspace', prompt: 'Produce a report', client_request_id: 'fusion-route-receipt' } });
  assert.equal(sent.operation_id, operation_id);
  assert.equal(sent.callback_available, 'unknown');
  assert.equal(sent.callback_reason, 'host_subscription_unconfirmed');
  assert.deepEqual(sent.host_subscription, { tool: 'subscribe_to_events', run_in_current_thread: true,
    triggers: [{ event: 'fusion.main_terminal', params: { target, task_id: work_id, run_id, replay: 'retained' } }] });
  const watch = sent.main_terminal_subscription;
  assert.equal(watch.arguments.target, target);
  assert.equal(watch.arguments.params.target, undefined);
  const sub = await call(watch.name, watch.arguments);
  assert.ok(sub.id, JSON.stringify(sub));
  assert.equal((await call(watch.name, watch.arguments)).id, sub.id);
  await router.events.push(target, 'task_event', { task_id: work_id, run_id:randomUUID(), name:'fusion.main_terminal', state:'completed' });
  await router.events.push(target, 'task_event', { task_id: work_id, run_id, name: 'fusion.main_terminal', state: 'completed' });
  const page = await call(sub.next_call.name, { ...sub.next_call.arguments, params: { id: sub.id, wait_ms: 15 } });
  assert.deepEqual(page.events.map(e => e.data.run_id), [run_id]);
  assert.deepEqual(page.next_call.arguments, { action: 'fusion_status', target, params: { work_id, run_id } });
  const restored = await call('ra_read', { action: 'operation_status', params: { operation_id } });
  assert.deepEqual(restored.main_terminal_subscription, sent.main_terminal_subscription);
  const next = sent.result.next_call;
  assert.deepEqual(next.arguments, { ...ready.arguments, target, params: { work_id, wait_ms: 25000 } });
  assert.deepEqual(await call(next.name, next.arguments), { works: [{ id: work_id, status: 'completed' }] });
  assert.equal(observedWait, 25000);
  const continued = await call('ra_control', { action: 'fusion_submit',
    params: { work_id, prompt: 'Review the existing report', client_request_id: 'fusion-indexed-continue' } });
  assert.equal(continued.result?.work_id, work_id, JSON.stringify(continued));
  await call('ra_read', { action: 'fusion_status', target, params: { work_id, wait_ms: 35000 } });
  assert.equal(observedWait, 25000);
});

test('long poll wakes for authorized events and hides events after a policy change', async t => {
  const { store, enroll } = fixture(t);
  await enroll(target, { alias: 'worker', inbound: 'control' });
  const enrolled=await enrollFixture(store,'agent','client',{scope:'control'},{label:'agent',scope:'ra:read ra:control'});
  const { id } = enrolled;
  assert.equal(store.principal(id).scope, 'control');
  const router = createHubRouter(store, computer => computer === target ? {} : undefined);
  const access = { device: { id }, scope: 'ra:read ra:control', client: 'client' };
  const call = (name, action, params, target) => router.dispatch(access, name, { action, params, target }, { authorized: () => true }).then(toolPayload);
  const subscribe = { op: 'subscribe', client_request_id: 'sub-longpoll' };
  const misplaced = await call('ra_control', 'update_event_subscription', { ...subscribe, target: 'worker' });
  assert.equal(misplaced.error, 'invalid_args');
  assert.deepEqual(misplaced.next_call, { name: 'ra_control', arguments: {
    action: 'update_event_subscription', target: 'worker', params: subscribe,
  } });
  assert.deepEqual((await call('ra_read', 'list_event_subscriptions', {})).subscriptions, []);
  const sub = await call('ra_control', 'update_event_subscription', subscribe, 'worker');
  assert.equal(sub.callback_available, false);
  assert.equal(sub.callback_reason, 'pull_only');
  assert.deepEqual(sub.next_call.arguments, { action: 'pull_events', params: { id: sub.id, wait_ms: 25000 } });
  const task_id = randomUUID();
  const job = (await store.reserve(target, id, 'submit_task', undefined, 'job-request', {}, true)).row;
  await store.bindOperation(job, randomUUID(), task_id);
  const pull = call('ra_read', 'pull_events', { id: sub.id, wait_ms: 1000 });
  const sequence = await router.events.push(target, 'task_event', { task_id, name: 'task.completed', state: 'completed' });
  const pulled = await pull;
  assert.equal(pulled.events[0].event_seq, sequence);
  assert.deepEqual(pulled.next_call.arguments, { action: 'get_task', target, params: { task_id } });
  const quiet = await call('ra_read', 'pull_events', { id: sub.id, cursor: sequence });
  assert.deepEqual(quiet.next_call.arguments.params, { id: sub.id, cursor: sequence, wait_ms: 25000 });
  await router.events.push(target, 'task_event', { task_id: 'secret', state: 'COMPLETED' });
  assert.deepEqual((await call('ra_read', 'pull_events', { id: sub.id, cursor: sequence })).events, []);
  await store.setNode(target, { inbound: 'off' });
  await router.events.push(target, 'task_event', { task_id, state: 'FAILED' });
  assert.deepEqual((await call('ra_read', 'pull_events', { id: sub.id, cursor: sequence })).events, []);
  const mismatch = await router.dispatch(access, 'ra_read', { action: 'create_file', params: {} }, { authorized: () => true });
  assert.equal(toolPayload(mismatch).correct_tool, 'ra_control');
  assert.deepEqual(toolPayload(mismatch).next_call, { name: 'ra_read', arguments: { action: 'describe', params: { action: 'create_file' } } });
});

test('node details project outbound targets through the caller and delegated visibility', async t => {
  const { store, enroll } = fixture(t);
  const hidden = 'cccccccccccccccc';
  const allowed = 'dddddddddddddddd';
  await enroll(source, { alias: 'origin', inbound: 'control', can_control_peers: true,
    peer_targets: ['worker', 'visible-peer', hidden] });
  await enroll(target, { alias: 'worker', inbound: 'control', can_control_peers: true,
    peer_targets: [hidden, 'hidden-peer', 'tag:hidden', 'tag:shared'] });
  await enroll(hidden, { alias: 'hidden-peer', inbound: 'control', tags: ['hidden', 'shared'] });
  await enroll(allowed, { alias: 'visible-peer', inbound: 'control', tags: ['shared'] });
  const scope = 'ra:read ra:control';
  const principal = await enrollFixture(store, 'agent', 'node-visibility-agent', {
    scope: 'control', targets: ['origin', 'worker', 'visible-peer'],
  }, { label: 'node-visibility-agent', scope });
  const router = createHubRouter(store, id => id === allowed ? undefined : { capabilities: {} });
  const call = (params, target) => router.dispatch({ device: { id: principal.id }, scope }, 'ra_read',
    { action: 'list_nodes', params, ...(target && { target }) }, { authorized: () => true }).then(toolPayload);
  for (const output of [await call({ detail: true }), await call({}, 'worker'), await call({ targets: ['worker'] })]) {
    assert.deepEqual(output.nodes.find(row => row.computer_id === target).peer_targets, [allowed]);
    assert.doesNotMatch(JSON.stringify(output), /cccccccccccccccc|hidden-peer|tag:hidden/);
  }
  const identity = { kind: 'principal', id: principal.id, client: store.grant(principal.id).client, scope };
  const peer = await router.dispatchPeer({ id: source, key: store.computer(source).public }, {
    computer_id: target, tool: 'ra_read', action: 'list_nodes', params: { detail: true },
    delegation: router.authority.issue(identity, source, scope), task_scope: scope,
  }, () => true).then(toolPayload);
  assert.deepEqual(peer.nodes[0].peer_targets, [allowed]);
  assert.doesNotMatch(JSON.stringify(peer), /cccccccccccccccc|hidden-peer|tag:hidden/);
  assert.deepEqual(router.nodeViews(store.cli, true, [store.computer(target)])[0].peer_targets,
    [hidden, 'hidden-peer', 'tag:hidden', 'tag:shared']);
});

test('cluster capability and task queries preserve per-node readiness and caller scope', async t => {
  const { store, enroll } = fixture(t);
  await enroll(source, { alias: 'origin', inbound: 'control' });
  await enroll(target, { alias: 'worker', inbound: 'control' });
  const scope = 'ra:read ra:control';
  const principal = await enrollFixture(store, 'agent', 'cluster-read-agent', {
    scope: 'control', targets: ['*'],
  }, { label: 'cluster-read-agent', scope });
  const peer = {
    busy: () => false,
    snapshot: { observed_at: Date.now(), agents: [{ app: 'opencode', ready: true }] },
    build: { package_version: '1.0.0', source: 'server_source_snapshot', sha256: 'a'.repeat(64),
      release_commit: 'b'.repeat(40) },
    capabilities: { ra_read: ['list_tasks', 'list_app_capabilities', 'list_sessions', 'read_session'], ra_control: [] },
    async request(frame) {
      if (frame.arguments.action === 'list_sessions') return { result:hubPacket({ sessions:[
        { app:'codex', thread_id:'thread-1', window_id:'backend', workspace:'/workspace', session_id:'wrong' },
      ] }) };
      if (frame.arguments.action === 'read_session') return { result:hubPacket({ thread_id:frame.arguments.params.thread_id }) };
      return { result: hubPacket(frame.arguments.action === 'list_tasks'
        ? { matched: 0, complete: true, tasks: [], capacity: [{ app: 'codex', limit: 3, remaining_slots: 3 }] }
        : { computer_id: source, alias: 'wrong', online: false, apps: { codex: { available: false } }, partial: false }) };
    },
  };
  const router = createHubRouter(store, id => id === target ? peer : undefined);
  const call = (action, params, target) => router.dispatch({ device: { id: principal.id }, scope }, 'ra_read',
    { action, params, ...(target && { target }) }, { authorized: () => true }).then(toolPayload);
  const brief = await call('list_nodes', {});
  assert.equal(brief.hub_build, undefined);
  assert.equal(brief.nodes.find(row => row.computer_id === target).build, undefined);
  const nodes = await call('list_nodes', {detail:true});
  assert.match(nodes.hub_build.sha256, /^[a-f0-9]{64}$/);
  assert.equal(nodes.nodes.find(row => row.computer_id === target).build.release_commit, 'b'.repeat(40));
  assert.equal(nodes.nodes.find(row => row.computer_id === source).build, undefined);
  const sessionList = await call('list_sessions', { app:'codex' });
  const { session_id } = sessionList.nodes.find(row => row.computer_id === target).sessions[0];
  const history = await call('read_session', { session_id });
  assert.equal(history.thread_id, 'thread-1', JSON.stringify(history));
  const catalog = await call('list_app_capabilities', { app: 'codex' });
  assert.equal(catalog.nodes.find(row => row.computer_id === target).apps.codex.available, false);
  assert.equal(catalog.nodes.find(row => row.computer_id === source).state, 'target_offline');
  assert.equal(catalog.partial, true);
  const rows = await call('list_tasks', { app: 'codex' });
  const worker = rows.nodes.find(row => row.computer_id === target);
  assert.equal(worker.scope, 'caller_only');
  assert.deepEqual(worker.capacity, [{ app: 'codex', ready: false, limit: 3, remaining_slots: null }]);
  peer.snapshot.agents = [{app:'codex',ready:true,can_create_task:false}];
  const blocked = await call('list_tasks', {app:'codex'});
  assert.equal(blocked.nodes.find(row=>row.computer_id===target).capacity[0].remaining_slots, 0);
  assert.equal((await call('list_tasks', {}, 'worker')).scope, 'caller_only');
  assert.equal((await call('list_app_capabilities', { app: 'codex', include_models: true })).error, 'target_required');
});

test('Hub returns usable gate, lease and operation references on the first reply', async t => {
  const { store, enroll } = fixture(t);
  await enroll(target, { alias: 'receiver', inbound: 'control' });
  const scope = 'ra:read ra:control';
  const principal = await enrollFixture(store, 'agent', 'route-client', { scope:'control' }, { label:'routing', scope });
  const access = { device:{ id:principal.id }, scope, client:'route-client' };
  const gate_id = randomUUID(), lease_id = randomUUID();
  const peer = {
    busy: () => false,
    capabilities: { ra_read:['gate_status'], ra_control:['gate_create','gate_resolve','lease_file','release_file'], canonical_write:true },
    async request(frame) {
      if (frame.type === 'canonical_write') return { canonical_input:'a'.repeat(64) };
      const { action } = frame.arguments;
      if (action === 'gate_status') return { result:hubPacket({ gate_id, status:'pending' }) };
      return { result:hubPacket({ operation:action, operation_id:randomUUID(), state:'SUCCEEDED', computer_id:source,
        result:action.startsWith('gate_') ? { gate_id } : { lease_id } }) };
    },
  };
  const router = createHubRouter(store, id => id === target ? peer : undefined);
  const call = (action, params, target) => router.dispatch(access, action === 'gate_status' ? 'ra_read' : 'ra_control',
    { action, params, ...(target && { target }) }, { authorized:() => true }).then(toolPayload);
  const gate = await call('gate_create', { task_id:randomUUID(), question:'Which?', options:['A','B'], client_request_id:'ask' }, 'receiver');
  assert.equal(gate.computer_id, target, JSON.stringify(gate));
  assert.equal((await call('gate_status', { gate_id })).status, 'pending');
  assert.equal((await call('gate_resolve', { gate_id, answer:'B', client_request_id:'answer' })).state, 'SUCCEEDED');
  const lock = await call('lease_file', { project_path:os.homedir(), path:'note.txt', client_request_id:'lock' }, 'receiver');
  assert.equal(lock.result?.lease_id, lease_id, JSON.stringify(lock));
  assert.equal((await call('release_file', { lease_id, client_request_id:'unlock' })).state, 'SUCCEEDED');
});

test('peer_invoke intersects original principal, source-node policy, task scope and target inbound policy', async t => {
  const { store, enroll } = fixture(t);
  await enroll(source, { alias: 'origin', inbound: 'control', can_control_peers: true, peer_targets: ['worker'] });
  await enroll(target, { alias: 'worker', inbound: 'control' });
  const agent = async (label, scope, targets) => {
    return (await enrollFixture(store,'agent',label,{scope,targets},{label,scope:scope==='control'?'ra:read ra:control':'ra:read'})).id;
  };
  const readonly = await agent('readonly-agent', 'read', ['*']);
  const scopedOut = await agent('scoped-agent', 'control', ['origin']);
  const controller = await agent('controller-agent', 'control', ['*']);
  let release;
  let delayed = false;
  const peer = {
    busy: () => false,
    peerInvocation: true,
    capabilities: { ra_read: ['list_files'], ra_control: ['run_command'], canonical_write: true },
    async request(frame) {
      if (frame.type === 'canonical_write') return { canonical_input: 'a'.repeat(64) };
      if (delayed) return new Promise(resolve => { release = resolve; });
      return { result: hubPacket({ operation: 'run_command', operation_id: randomUUID(), state: 'SUCCEEDED', result: { exit_code: 0 } }) };
    },
  };
  const router = createHubRouter(store, id => id === target ? peer : undefined);
  const sourcePeer = { id: source, key: store.computer(source).public };
  const grant = id => router.authority.issue({kind:'principal',id,client:store.grant(id).client,scope:'ra:read ra:control'},source,'ra:read ra:control');
  const call = (principal_id, task_scope = 'ra:read ra:control') => router.dispatchPeer(sourcePeer, {
    computer_id: target, tool: 'ra_control', action: 'run_command',
    params: { cwd: '.', command: 'true', client_request_id: 'fusion-worker-write' },
    delegation:grant(principal_id), task_scope,
  }, () => true).then(toolPayload);

  assert.equal((await call(readonly)).error, 'authentication_required');
  assert.equal((await call(scopedOut)).error, 'principal_target_not_allowed');
  assert.equal((await call(controller, 'ra:read')).error, 'scope_required');
  const missing = await router.dispatchPeer(sourcePeer, { computer_id: target, tool: 'ra_control', action: 'run_command',
    delegation: grant(controller), params: { cwd: '.', command: 'true', client_request_id: 'missing-scope' } }, () => true);
  assert.equal(toolPayload(missing).error, 'scope_required');
  const noPrincipal = await router.dispatchPeer(sourcePeer, { computer_id: target, tool: 'ra_control', action: 'run_command',
    params: { cwd: '.', command: 'true', client_request_id: 'missing-both' } }, () => true);
  assert.equal(toolPayload(noPrincipal).error, 'scope_required');

  await store.setNode(source, { can_control_peers: false });
  assert.equal((await call(controller)).error, 'node_peer_control_disabled');
  await store.setNode(source, { can_control_peers: true, peer_targets: [] });
  assert.equal((await call(controller)).error, 'principal_target_not_allowed');
  await store.setNode(source, { peer_targets: ['worker'] });
  await store.setNode(target, { inbound: 'read' });
  assert.equal((await call(controller)).error, 'node_inbound_read_only');
  await store.setNode(target, { inbound: 'control' });

  const accepted = await call(controller);
  assert.equal(accepted.state, 'SUCCEEDED', JSON.stringify(accepted));
  assert.equal(peer.peerInvocation, true);

  delayed = true;
  const pending = call(controller);
  while (!release) await new Promise(resolve => setTimeout(resolve, 1));
  await store.setPrincipal(controller, { scope: 'read' });
  release({ result: hubPacket({ operation: 'run_command', operation_id: randomUUID(), state: 'SUCCEEDED' }) });
  const revoked = await pending;
  assert.equal(revoked.error, 'principal_scope_read_only');
  assert.equal(revoked.operation_id, undefined);
  assert.equal(revoked.next_call, undefined);
});

test('forwarding errors include actionable hints and stable recovery or node discovery calls', async t => {
  const { store, enroll } = fixture(t);
  await enroll(target, { alias: 'worker', inbound: 'control' });
  const principal=await enrollFixture(store,'agent','error-contract-client',{scope:'control',targets:['*']},{label:'error contract',scope:'ra:read ra:control'});
  const access = { device: { id: principal.id }, scope: 'ra:read ra:control', client: 'error-contract-client' };
  const setParams = { app: 'codex', thread_id: 'thread', project_path: '/workspace', kind: 'fast',
    value: 'Standard', client_request_id: 'same-write-id' };
  const dispatch = connection => createHubRouter(store, connection).dispatch;
  const call = (router, action, params, tool = 'ra_control') =>
    router(access, tool, { action, params, target: 'worker' }, { authorized: () => true }).then(toolPayload);
  const peer = { busy: () => true, capabilities: { ra_read: ['list_files'], ra_control: ['set_session_setting', 'run_command'], canonical_write: false },
    request: async () => null };

  const busy = await call(dispatch(id => id === target ? peer : undefined), 'set_session_setting', setParams);
  assert.equal(busy.error, 'device_busy');
  assert(busy.hint);
  assert.deepEqual([busy.next_call.name, busy.next_call.arguments.action, busy.next_call.arguments.target],
    ['ra_read', 'list_nodes', target]);

  let connections = 0;
  const offline = await call(dispatch(id => id === target && ++connections === 1 ? { ...peer, busy: () => false } : undefined),
    'set_session_setting', setParams);
  assert.equal(offline.error, 'device_offline');
  assert(offline.hint && offline.next_call.arguments.target === target);

  const refresh = await call(dispatch(id => id === target ? { ...peer, busy: () => false } : undefined),
    'set_session_setting', setParams);
  assert.equal(refresh.error, 'target_contract_refresh_required');
  assert(refresh.hint && refresh.next_call.arguments.target === target);

  const disconnected = await call(dispatch(id => id === target ? { ...peer, busy: () => false,
    capabilities: { ra_read: ['list_files'], ra_control: ['run_command'] } } : undefined),
    'list_files', { path: '.' }, 'ra_read');
  assert.equal(disconnected.error, 'device_disconnected');
  assert(disconnected.hint && disconnected.next_call.arguments.target === target);
  const unresponsivePeer = { ...peer, busy: () => false, request: async () => undefined,
    capabilities: { ra_read: ['operation_status'], ra_control: ['run_command'], canonical_write: true } };
  const unconfirmed = await call(dispatch(id => id === target ? unresponsivePeer : undefined),
    'run_command', { cwd: '.', command: 'true', client_request_id: 'unanswered-preflight' });
  assert.equal(unconfirmed.error, 'preflight_unconfirmed');
  assert.equal(unconfirmed.preflight_rejected, true);
  assert.equal(unconfirmed.diagnostic.stage, 'canonical_preflight');
  assert.deepEqual(unconfirmed.next_call.arguments, { action: 'operation_status', target,
    params: { action: 'run_command', client_request_id: 'unanswered-preflight' } });

  const originalReserve = store.reserve;
  const journalPeer = { ...peer, busy: () => false,
    capabilities: { ra_read: ['list_files'], ra_control: ['run_command'], canonical_write: true },
    async request(frame) { return frame.type === 'canonical_write' ? { canonical_input: 'a'.repeat(64) }
      : { result: hubPacket({ operation: 'run_command', operation_id: randomUUID(), state: 'SUCCEEDED' }) }; } };
  store.reserve = () => { throw Error('simulated journal outage'); };
  try {
    const journal = await call(dispatch(id => id === target ? journalPeer : undefined),
      'run_command', { cwd: '.', command: 'true', client_request_id: 'journal-write-id' });
    assert.equal(journal.error, 'hub_journal_unavailable');
    assert(journal.hint);
    assert.deepEqual(journal.next_call.arguments.params,
      { action: 'run_command', client_request_id: 'journal-write-id' });
    assert.equal(journal.next_call.arguments.target, target);
  } finally { store.reserve = originalReserve; }
  const originalIndex = store.indexSnapshotTasks;
  let indexed = 0;
  store.indexSnapshotTasks = () => { indexed++; throw Error('hub_storage_busy'); };
  const indexPeer = { ...journalPeer, async request(frame) {
    if (frame.type === 'canonical_write') return { canonical_input: 'a'.repeat(64) };
    return { result: hubPacket({ operation: 'run_command', operation_id: randomUUID(), state: 'SUCCEEDED', task_id: 'confirmed-task' }) };
  } };
  const routed = dispatch(id => id === target ? indexPeer : undefined);
  try {
    const result = await call(routed, 'run_command', { cwd: '.', command: 'true', client_request_id: 'index-outage' });
    assert.equal(result.state, 'SUCCEEDED');
    assert.equal(indexed, 1);
    assert.equal((await store.findOperation(target, principal.id, 'run_command', undefined, 'index-outage')).op,
      result.operation_id);
  } finally { store.indexSnapshotTasks = originalIndex; }
});

test('targeted node views expose the measured RTT as integer milliseconds', async t => {
  const { store, enroll } = fixture(t);
  await enroll(target, { alias: 'worker', inbound: 'control' });
  const peer = { latency: 27, busy: () => false, capabilities: { ra_read: [], ra_control: [] } };
  const router = createHubRouter(store, id => id === target ? peer : undefined);
  const row = router.nodeViews(store.cli, true).find(node => node.computer_id === target);
  assert.equal(row.latency_ms, 27);
  assert(Number.isInteger(row.latency_ms));
  assert(validPeerInvocation({ computer_id: target, tool: 'ra_read', action: 'list_files',
    params: { path: '.' }, delegation: 'a'.repeat(64), task_scope: 'ra:read' }));
  assert.equal(validPeerInvocation({ computer_id: target, tool: 'ra_read', action: 'list_files',
    principal_id: 'a'.repeat(32), task_scope: 'admin' }), false);
});

test('stale IPC socket recovers after a crash and active/non-socket paths are not removed', async t => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), 'hub-ipc-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true, maxRetries:6, retryDelay:50 }));
  const file = path.join(dir, 'hub-admin.sock');
  const child = spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(process.argv[1],()=>console.log("ready"))', file],
    { stdio:['ignore','pipe','inherit'] });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  await once(child.stdout, 'data', { signal:AbortSignal.timeout(3000) });
  child.kill('SIGKILL');
  await exited;
  assert(fs.lstatSync(file).isSocket());
  const stop = await listenHubAdmin(dir, request => ({ ok: request.command }));
  try {
    assert.equal((await hubAdminRequest(dir, { command:'status' })).ok, 'status');
    const before = fs.statSync(file).ino;
    await assert.rejects(listenHubAdmin(dir, () => {}), /hub_admin_already_running/);
    assert.equal(fs.statSync(file).ino, before);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal((await hubAdminRequest(dir, { command:'status' })).ok, 'status');
  } finally { await stop(); }
  fs.writeFileSync(file, 'keep');
  await assert.rejects(listenHubAdmin(dir, () => {}), /hub_admin_path_not_socket/);
  assert.equal(fs.readFileSync(file,'utf8'), 'keep');
});

test('expired authorization IDs cannot alias later OAuth clients', async t =>{
  const {dir,store}=fixture(t);
  const a=enrollmentApplicant({label:'A',scope:'ra:read'});
  const b=enrollmentApplicant({label:'B',scope:'ra:read ra:control'});
  await store.enrollment.open(store.cli,'agent',{scope:'read'},'client-a');
  const old=await store.enrollment.request('agent','client-a',a);
  const db=new DatabaseSync(path.join(dir,'hub.sqlite'));
  try { db.prepare('UPDATE authorization_requests SET expires_at=0 WHERE id=?').run(old.id); } finally {db.close();}
  await store.enrollment.open(store.cli,'agent',{scope:'control'},'client-b');
  const next=await store.enrollment.request('agent','client-b',b);
  assert.notEqual(old.id,next.id);
  await store.decide(next.id,true);
  await assert.rejects(()=>store.enrollment.status(old.id,'agent','client-a',a),/hub_request_expired/);
  await assert.rejects(()=>store.enrollment.status(next.id,'agent','client-a',a),/hub_request_expired/);
  const grant=await store.enrollment.status(next.id,'agent','client-b',b);
  assert.equal(store.grant(grant.device).client,'client-b');
});
 
test('Hub native descriptions and subscription mutations have coherent replay and idempotency contracts', async t => {
  const {store,enroll}=fixture(t);
  await enroll(target,{alias:'worker',inbound:'control'});
  const {id}=await enrollFixture(store,'agent','events-client',{scope:'control'},{label:'Events',scope:'ra:read ra:control'});
  const router=createHubRouter(store,computer=>computer===target?{}:undefined);
  const access={device:{id},scope:'ra:read ra:control',client:'events-client'};
  const invoke=(tool,action,params={},target)=>router.dispatch(access,tool,{action,params,...(target&&{target})},{authorized:()=>true}).then(toolPayload);
  for (const action of ['list_nodes','hub_manage','transfer_file','submit_schedule','schedule_status','manage_schedule','list_event_subscriptions','pull_events','update_event_subscription']) {
    const summary=await invoke('ra_read','describe',{action});
    const detail=await invoke('ra_read','describe',{action,detail:true});
    assert(Array.isArray(summary.required)&&Array.isArray(summary.optional)&&summary.examples.length);
    assert.deepEqual(detail.inputSchema.required,summary.required);
    assert.equal(detail.inputSchema.additionalProperties,false);
    if(action==='transfer_file') {
      assert.equal(detail.inputSchema.properties.create_parents.type, 'boolean');
      assert.equal(detail.inputSchema.properties.create_parents.default, true);
      assert(summary.optional.includes('create_parents'));
      assert('expected_sha256' in detail.inputSchema.properties);
      assert('source_computer_id' in detail.inputSchema.properties);
      assert(!('from_target' in detail.inputSchema.properties));
      assert.equal((await invoke('ra_control','transfer_file',{from_target:'worker',to_target:'worker',create_parents:true})).error,'invalid_args');
    }
  }
  const old=await router.events.push(target,'node_snapshot',{online:true});
  const update=(params,target)=>invoke('ra_control','update_event_subscription',params,target);
  const sub=await update({op:'subscribe',client_request_id:'sub'},'worker');
  assert.equal(sub.cursor,old);
  assert.deepEqual(await update({op:'subscribe',replay:'from_now',client_request_id:'sub'},target),sub);
  assert.equal((await update({op:'subscribe',replay:'retained',client_request_id:'sub'},'worker')).error,'operation_id_conflict');
  assert.deepEqual((await invoke('ra_read','pull_events',{id:sub.id})).events,[]);
  const retained=await update({op:'subscribe',replay:'retained',client_request_id:'retained'},'worker');
  assert.equal((await invoke('ra_read','pull_events',{id:retained.id})).events[0].event_seq,old);
  const next=await router.events.push(target,'node_snapshot',{online:true});
  const pulled=await invoke('ra_read','pull_events',{id:sub.id});
  const event=pulled.events[0];
  assert.equal(event.event_seq,next);
  const ack=await update({op:'ack',id:sub.id,event_id:event.event_id,client_request_id:'ack'});
  assert.equal(ack.cursor,next);
  assert.deepEqual(await update({op:'ack',id:sub.id,cursor:String(next),client_request_id:'ack'}),ack);
  assert.deepEqual((await invoke('ra_read','pull_events',{id:sub.id})).events,[]);
  const remove={op:'unsubscribe',id:sub.id,client_request_id:'remove'};
  const removed=await update(remove);
  assert.deepEqual(await update(remove),removed);
  assert.equal((await invoke('ra_read','pull_events',{id:sub.id})).error,'subscription_not_found');
});

test('existing v2 databases migrate snapshot routes without invalidating principal IDs or write receipts', async t => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), 'hub-migration-'));
  let store = openHubStore(dir, { initialize: true });
  t.after(async () => { await store?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const principal=await enrollFixture(store,'agent','existing-client',{scope:'control'},{label:'existing',scope:'ra:read ra:control'});
  const operation = randomUUID();
  const original = (await store.reserve(target, principal.id, 'create_file', undefined, 'original', { path: 'x' }, true)).row;
  assert(await store.bindOperation(original, operation, 'real-task'));
  await store.close(); store = null;
  const db = new DatabaseSync(path.join(dir, 'hub.sqlite'));
  try {
    const now = Date.now();
    const legacy = db.prepare("INSERT INTO receipts(computer_id,principal_id,action,request_digest,intent_digest,created_at,expires_at,task_id) VALUES(?,?,'__task_snapshot__',?,?,?,?,?)");
    legacy.run(source, 'snapshot', 'old-snapshot', 'intent', now-1000, now+10000, 'snapshot-task');
    legacy.run(source, 'snapshot', 'expired-snapshot', 'intent', now-2000, now-1000, 'expired-task');
    db.exec("DROP TABLE task_index; CREATE TABLE pairing_sessions(pin_digest TEXT PRIMARY KEY, state TEXT); INSERT INTO pairing_sessions VALUES('legacy','pending');");
  } finally { db.close(); }
  store = openHubStore(dir);
  const migrated = store.principals()[0];
  assert.equal(migrated.id,principal.id);
  assert.equal(store.grant(migrated.id).client, 'existing-client');
  assert.equal((await store.findOperation(target, migrated.id, 'create_file', operation)).op, operation);
  assert.deepEqual((await store.taskTargets('real-task')).map(row => row.computer_id), [target]);
  assert.deepEqual((await store.taskTargets('snapshot-task')).map(row => row.computer_id), [source]);
  assert.deepEqual(await store.taskTargets('expired-task'), []);
  const after = new DatabaseSync(path.join(dir, 'hub.sqlite'));
  try {
    assert.equal(after.prepare('SELECT count(*) AS n FROM receipts').get().n, 1);
    assert.equal(after.prepare('SELECT count(*) AS n FROM task_index').get().n, 1);
    assert.equal(after.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='pairing_sessions'").get().n,0);
  } finally { after.close(); }
});

test('Hub v3 persists subscriptions, original-owner events and control request identities across restart', async t => {
  const dir=fs.mkdtempSync(path.join(os.homedir(),'hub-v3-events-'));
  let store=openHubStore(dir,{initialize:true});
  t.after(async () => { await store?.close();fs.rmSync(dir,{recursive:true,force:true});});
  const keys=hubKeyPair();
  await enrollFixture(store,'node',target,{alias:'worker',inbound:'control'},{key:keys.publicKey,label:'worker'});
  const owner=await enrollFixture(store,'agent','event-client',{scope:'control',can_initiate_pairing:true},{label:'events',scope:'ra:read ra:control'});
  const actor={device:{id:owner.id},client:'event-client',scope:'ra:read ra:control'};
  let router=createHubRouter(store,()=>({}));
  const invoke=(tool,action,params,target)=>router.dispatch(actor,tool,{action,params,target},{authorized:()=>true}).then(toolPayload);
  const update=(params,target)=>invoke('ra_control','update_event_subscription',params,target);
  const sub=await update({op:'subscribe',client_request_id:'persistent-sub'},'worker');
  const epoch=router.events.epoch;
  const enrollment={op:'open_enrollment',kind:'node',subject:'new-node',preset:{alias:'future'},client_request_id:'persistent-enrollment'};
  const opened=await invoke('ra_control','hub_manage',enrollment);
  assert.ok(opened.id);
  const rows=[{source_id:'evt_one',type:'task_event',data:{task_id:'not-yet-indexed',hub_event_owner:owner.id,state:'completed'}},
    {source_id:'evt_two',type:'task_event',data:{task_id:'another-task',hub_event_owner:'other-owner',state:'completed'}}];
  const nodeKey=hubDigest(store.computer(target).public);
  assert.equal(await router.events.ingest(target,nodeKey,0,2,rows),2);
  const cursor= await router.events.cursor;
  await store.close();store=openHubStore(dir);
  router=createHubRouter(store,()=>({}));
  assert.equal(router.events.epoch,epoch);
  assert.equal(await router.events.offset(target,nodeKey),2);
  assert.equal(await router.events.ingest(target,nodeKey,0,2,rows),2);
  assert.equal(await router.events.cursor,cursor);
  assert.deepEqual(await update({op:'subscribe',client_request_id:'persistent-sub'},'worker'),sub);
  assert.deepEqual(await invoke('ra_control','hub_manage',enrollment),opened);
  assert.equal((await invoke('ra_control','hub_manage',{...enrollment,subject:'other-node'})).error,'operation_id_conflict');
  const pulled=await invoke('ra_read','pull_events',{id:sub.id});
  assert.equal(pulled.events.length,1);
  assert.equal(pulled.events[0].data.task_id,'not-yet-indexed');
  const ack=await update({op:'ack',id:sub.id,cursor:pulled.cursor,client_request_id:'persistent-ack'});
  await store.close();store=openHubStore(dir);
  router=createHubRouter(store,()=>({}));
  assert.deepEqual(await update({op:'ack',id:sub.id,cursor:pulled.cursor,client_request_id:'persistent-ack'}),ack);
  assert.deepEqual((await invoke('ra_read','pull_events',{id:sub.id})).events,[]);
  assert.equal(await store.revoke('node',target),true);
  assert.deepEqual((await invoke('ra_read','pull_events',{id:sub.id,cursor:0})).events,[]);
  const replacement = hubKeyPair().publicKey;
  await enrollFixture(store,'node',target,{alias:'worker',inbound:'control'},{key:replacement,label:'replacement'});
  assert.deepEqual((await invoke('ra_read','pull_events',{id:sub.id,cursor:0})).events,[]);
  assert.equal(await store.revoke('node',target),true);
  await enrollFixture(store,'node',target,{alias:'worker',inbound:'control'},{key:keys.publicKey,label:'worker restored'});
  assert.deepEqual((await invoke('ra_read','pull_events',{id:sub.id,cursor:0})).events,pulled.events);
  assert.equal(await store.revoke('agent',owner.id),true);
  assert.equal(await store.controlState.subscription(sub.id),undefined);
});

test('Hub routes an indexed Fusion work and provides an exact native terminal subscription', async t => {
  const { store, enroll } = fixture(t);
  await enroll(target, { alias: 'worker', inbound: 'control' });
  const principal = await enrollFixture(store, 'agent', 'fusion-route-client', { scope: 'control' },
    { label: 'Fusion reader', scope: 'ra:read ra:control' });
  const access = { device: { id: principal.id }, scope: 'ra:read ra:control', client: 'fusion-route-client' };
  const workId = randomUUID(), runId = randomUUID();
  const peer = { busy: () => false, capabilities: { ra_read: ['fusion_status'], ra_control: [] },
    async request(frame) {
      assert.equal(frame.arguments.action, 'fusion_status');
      assert.equal(frame.arguments.params.work_id, workId);
      return { result: hubPacket({ run_id: runId, status: 'waiting', run_status: 'waiting',
        work_status: 'completed', work_phase: 'delivered', works: [{ id: workId, status: 'completed', phase: 'delivered' }] }) };
    } };
  const router = createHubRouter(store, id => id === target ? peer : undefined);
  const params = { work_id: workId };
  const call = () => router.dispatch(access, 'ra_read', { action: 'fusion_status', params }, { authorized: () => true }).then(toolPayload);
  assert.equal((await call()).error, 'target_required');
  await store.indexSnapshotTasks([workId], target);
  const value = await call();
  assert.equal(value.work_status, 'completed');
  assert.equal(value.run_status, 'waiting');
  assert.deepEqual(value.host_subscription.triggers, [{ event: 'fusion.main_terminal',
    params: { target, task_id: workId, run_id: runId, replay: 'retained' } }]);
  assert.equal(value.main_terminal_subscription.arguments.target, target);
  assert.equal(value.main_terminal_subscription.arguments.params.task_id, workId);
  await store.setNode(target, { inbound: 'off' });
  const denied = await call();
  assert.equal(denied.error, 'node_inbound_disabled');
  assert.equal(denied.works, undefined);
});

test('Hub follows Fusion discovery to a run and its listed work without a prefilled index', async t => {
  const { store, enroll } = fixture(t);
  await enroll(target, { alias: 'worker', inbound: 'control' });
  const principal = await enrollFixture(store, 'agent', 'discovery-client', { scope: 'control' },
    { label: 'Discovery', scope: 'ra:read ra:control' });
  const access = { device: { id: principal.id }, scope: 'ra:read ra:control', client: 'discovery-client' };
  const run_id = randomUUID(), first = randomUUID(), second = randomUUID();
  const works = [first, second].map(id => ({ id, status: 'completed', phase: 'delivered' }));
  const peer = { busy: () => false, capabilities: { ra_read: ['fusion_status'], ra_control: [] },
    async request({ arguments: { params } }) {
      if (!params.run_id && !params.work_id) return { result: hubPacket({ runs: [{ run_id }] }) };
      return { result: hubPacket({ run_id, status: 'waiting',
        works: params.work_id ? works.filter(work => work.id === params.work_id) : works }) };
    } };
  const router = createHubRouter(store, id => id === target ? peer : undefined);
  const read = (params, node) => router.dispatch(access, 'ra_read',
    { action: 'fusion_status', params, ...(node && { target: node }) }, { authorized: () => true }).then(toolPayload);
  const listed = await read({}, 'worker');
  assert.equal(listed.runs[0].run_id, run_id);
  const run = await read({ run_id: listed.runs[0].run_id });
  assert.deepEqual(run.works, works, JSON.stringify(run));
  for (const { id } of run.works) {
    const found = await read({ work_id: id });
    assert.equal(found.works?.[0].id, id, JSON.stringify(found));
    assert.equal(found.main_terminal_subscription.arguments.params.task_id, id);
  }
  assert.equal((await read({ work_id: randomUUID() })).error, 'target_required');
});

test('Hub routes feedback to its authorized maintainer and preserves cross-node operation evidence', async t => {
  const { store, enroll } = fixture(t);
  await enroll(source, { alias: 'work-node', inbound: 'control' });
  await enroll(target, { alias: 'maintainer', inbound: 'control' });
  const principal = await enrollFixture(store, 'agent', 'feedback-client', { scope: 'control' },
    { label: 'Feedback reporter', scope: 'ra:read ra:control' });
  const access = { device: { id: principal.id }, scope: 'ra:read ra:control', client: 'feedback-client' };
  const failedId = randomUUID(), feedbackId = randomUUID();
  const build = 'b'.repeat(64);
  const sourcePeer = {
    build: { sha256: build }, busy: () => false,
    capabilities: { ra_read: [], ra_control: ['run_command'], canonical_write: true },
    request: async frame => frame.type === 'canonical_write' ? { canonical_input: 'a'.repeat(64) }
      : { result: hubPacket({ operation: 'run_command', operation_id: failedId, state: 'FAILED', error: 'invalid_command' }) },
  };
  let captured;
  const maintenancePeer = {
    busy: () => false, capabilities: { ra_read: [], ra_control: ['feedback'], feedback_maintainer: true },
    async request(_frame, actor) {
      captured = actor.feedback_context;
      return { result: hubPacket({ operation: 'feedback', operation_id: feedbackId, state: 'SUCCEEDED',
        feedback_subscription: { name: 'ra_control', arguments: { action: 'update_event_subscription', target: 'relay-local',
          params: { op: 'subscribe', task_id: feedbackId, replay: 'retained', client_request_id: 'subscribe-feedback:' + feedbackId } } },
        host_subscription: { triggers: [{ event: 'feedback.resolved', params: { target: 'relay-local' } }] },
        result: { feedback_id: feedbackId } }) };
    },
  };
  const peers = { [source]: sourcePeer, [target]: maintenancePeer };
  const router = createHubRouter(store, id => peers[id]);
  const call = (name, action, params, target) =>
    router.dispatch(access, name, { action, params, target }, { authorized: () => true }).then(toolPayload);
  const failed = await call('ra_control', 'run_command', { cwd: '.', command: 'true', client_request_id: 'work-command' }, 'work-node');
  assert.equal(failed.operation_id, failedId);
  const params = { description: 'The last command produced a confusing validation error.', client_request_id: 'friction' };
  const sent = await call('ra_control', 'feedback', params);
  assert.equal(sent.result?.feedback_id, feedbackId, JSON.stringify(sent));
  const follow = toolPayload(publicResult(hubPacket(sent))).feedback_subscription;
  assert.equal(follow.name, 'rd_control');
  assert.equal(follow.arguments.target, target);
  assert.equal(sent.host_subscription.triggers[0].params.target, target);
  const subscribed = toolPayload(await router.dispatch(access, wireToolName(follow.name), follow.arguments, { authorized: () => true }));
  assert.ok(subscribed.id, JSON.stringify(subscribed));
  assert.deepEqual(captured.map(({ at, ...entry }) => entry), [{
    action: 'run_command', operation_id: failedId, state: 'FAILED', error: 'invalid_command', computer_id: source, build,
  }]);
  assert.deepEqual((await call('ra_read', 'list_nodes', {})).nodes.filter(n => n.feedback_maintainer).map(n => n.computer_id), [target]);
  sourcePeer.capabilities.feedback_maintainer = true;
  const ambiguous = await call('ra_control', 'feedback', { ...params, client_request_id: 'choose-report' });
  assert.equal(ambiguous.error, 'ambiguous_target');
  assert.equal(ambiguous.candidates.length, 2);
  delete sourcePeer.capabilities.feedback_maintainer;
  delete maintenancePeer.capabilities.feedback_maintainer;
  const offline = await call('ra_control', 'feedback', { ...params, client_request_id: 'new-report' });
  assert.equal(offline.error, 'feedback_maintainer_unavailable');
  assert.match(offline.hint, /storage only/);
  assert.equal((await call('ra_control', 'feedback', params)).operation_id, feedbackId);
});

test('idle mail groups resolve the authorized alias before reserving the original write', async t => {
  const { store, enroll } = fixture(t);
  await enroll(target, { alias: 'worker', inbound: 'control' });
  const principal = await enrollFixture(store, 'agent', 'group-mail-client', { scope: 'control' },
    { label: 'Mail sender', scope: 'ra:read ra:control' });
  const access = { device: { id: principal.id }, scope: 'ra:read ra:control', client: 'group-mail-client' };
  const frames = [], operation_id = randomUUID();
  const peer = {
    busy: () => false,
    capabilities: { ra_read: ['operation_status'], ra_control: ['mail_send'], canonical_write: true },
    async request(frame) {
      frames.push(frame.type);
      assert.equal(frame.arguments.params.to, 'node:' + target + '@idle');
      return { result: hubPacket({ operation: 'mail_send', operation_id, state: 'SUCCEEDED', result: { delivered: 2 } }) };
    },
  };
  const router = createHubRouter(store, id => id === target ? peer : undefined);
  const call = to => router.dispatch(access, 'ra_control', { action: 'mail_send',
    params: { to, kind: 'note', body: 'idle test', client_request_id: 'idle-group' } }, { authorized: () => true }).then(toolPayload);
  assert.equal((await call('node:unknown@idle')).error, 'target_mismatch');
  assert.deepEqual(frames, []);
  const sent = await call('node:worker@idle');
  assert.equal(sent.operation_id, operation_id, JSON.stringify(sent));
  assert.equal(sent.result.delivered, 2);
  assert.deepEqual(frames, ['call']);
});

test('cold selection probes only controllable nodes before app filtering, including delegated calls', async t => {
  const { store, enroll } = fixture(t);
  await enroll(source, { alias: 'origin', inbound: 'read', can_control_peers: true, peer_targets: ['worker'] });
  await enroll(target, { alias: 'worker', inbound: 'control' });
  const scope = 'ra:read ra:control';
  const agent = await enrollFixture(store,'agent','directory-agent',{scope:'control',targets:['*']},{label:'directory-agent',scope});
  const access = { device: { id: agent.id }, scope };
  const calls = [];
  let failed = false, focus;
  const peer = id => ({ busy: () => false, peerInvocation:true, capabilities:{ra_read:['get_host_resources'],ra_control:[]},
    async request(frame) {
      focus = frame.arguments.params.model;
      calls.push([id,frame.arguments.action,frame.arguments.params.detail]);
      return {result: hubPacket(failed ? {error:'probe_failed'} : {agents:[
        { app:'opencode', ready:true, can_create_task:true, dispatchable:true, remaining_slots:2, limit:3,
          recent_inference:[{state:'succeeded',model:'p/m',at:Date.now()}] },
      ]})};
    } });
  const clients = new Map([source,target].map(id=>[id,peer(id)]));
  const router = createHubRouter(store, id => clients.get(id));
  const query = {dispatchable:true, app:'opencode'};
  const call = (params, target) => router.dispatch(access,'ra_read',{action:'list_nodes',params,target},
    {authorized:()=>true}).then(toolPayload);
  const discovery = await call(query);
  assert.deepEqual(discovery.nodes.map(n=>n.computer_id),[target]);
  assert.equal(discovery.nodes[0].applications[0].available,2);
  assert.deepEqual(calls,[[target,'get_host_resources',false]]);
  const delegate = () => router.dispatchPeer({id:source,key:store.computer(source).public},{
    tool:'ra_read',action:'list_nodes',params:query,task_scope:scope,
    delegation:router.authority.issue({kind:'principal',id:agent.id,client:store.grant(agent.id).client,scope},source,scope),
  },()=>true).then(toolPayload);
  assert.equal((await delegate()).error,'authentication_required');
  await store.setNode(source, {inbound:'control'});
  const delegated = await delegate();
  assert.equal(delegated.nodes?.[0]?.computer_id,target,JSON.stringify(delegated));
  await store.setNode(source, {inbound:'read'});
  clients.get(target).snapshot = { observed_at: Date.now(), agents: [{app:'codex',ready:true}] };
  assert.equal((await call(query)).nodes.length,0);
  assert.equal(calls.length,2);
  const fresh = await call({...query, fresh:true},target);
  assert.equal(fresh.nodes[0].applications[0].physical_slots,2);
  assert.deepEqual(calls[2],[target,'get_host_resources',false]);
  clients.get(target).snapshot.active_tasks = 1;
  const verified = await call({ ...query, model:'p/m' });
  assert.equal(verified.nodes[0].applications[0].inference.model,'p/m');
  assert.equal(focus,'p/m');
  assert.equal(verified.nodes[0].active_tasks,undefined);
  assert.deepEqual(calls.slice(3),[[target,'get_host_resources',false]]);
  assert.deepEqual((await call({ ...query, model:'p/other' })).nodes,[]);
  failed=true;
  clients.get(target).snapshot.observed_at -= 130000;
  const partial = await call(query);
  assert.deepEqual(partial.nodes,[]);
  assert.equal(partial.partial,true);
  assert.equal(partial.issues[0].computer_id,target);
});

test('read failures identify the node and use only recent authorized resource observations', async t => {
  const { store, enroll } = fixture(t);
  await enroll(target, { alias:'worker', inbound:'read' });
  const scope = 'ra:read ra:control';
  const agent = await enrollFixture(store,'agent','read-client',{scope:'control',targets:['*']},{label:'read-client',scope});
  const access = { device:{id:agent.id}, scope };
  const peer = { busy:()=>false, capabilities:{ra_read:['get_host_resources','list_devices','fusion_status','mail_peek'],ra_control:[]},
    snapshot:{observed_at:Date.now(),agents:[{app:'codex',available:2,can_create_task:true}]},
    async request({arguments:{action}}) {
      if (action === 'get_host_resources') return null;
      if (action === 'mail_peek') return {result:hubPacket({error:'kernel_unavailable'})};
      return {error:action === 'list_devices' ? 'invalid_invocation' : 'invocation_expired'};
    } };
  const router = createHubRouter(store, id=>id===target ? peer : undefined);
  const call = action => router.dispatch(access,'ra_read',{action,target,params:{}},{authorized:()=>true}).then(toolPayload);
  const resources = await call('get_host_resources');
  assert.equal(resources.error,'timeout');
  assert.equal(resources.partial,true);
  assert.equal(resources.snapshot.applications[0].available,0);
  assert.equal(resources.snapshot.applications[0].can_create_task,false);
  peer.snapshot.observed_at -= 121000;
  assert.equal((await call('get_host_resources')).snapshot,undefined);
  for (const action of ['list_devices','fusion_status','mail_peek']) {
    const res = await call(action);
    assert.equal(res.effective_access,'read');
    assert.equal(res.computer_id,target);
    assert.equal(res.next_call.arguments.target,target);
    assert.match(res.hint,action === 'mail_peek' ? /kernel/ : /clock/);
  }
});

test('Hub owner writes metadata and policy by target with idempotent replay', async t => {
  const dir = fs.mkdtempSync(path.join(os.homedir(),'hub-manage-'));
  const store = openHubStore(dir,{initialize:true});
  t.after(async () => { await store.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  await enrollFixture(store,'node',target,{alias:'worker',inbound:'read'},{key:hubKeyPair().publicKey,label:'worker'});
  const key = fixtureEntryKey().publicKey.export({type:'spki',format:'der'}).toString('base64url');
  const owner = await enrollFixture(store,'owner',hubDigest(key),{},{key,origin:'https://manage.fixture.invalid',label:'Owner'});
  const router = createHubRouter(store,()=>({}));
  const actor = {device:{id:owner.id},client:'management',scope:'ra:read ra:control'};
  const write = params => router.dispatch(actor,'ra_control',{action:'hub_manage',target,params},{authorized:()=>true}).then(toolPayload);
  const change = {op:'set_node',alias:'spare',tags:['test'],client_request_id:'rename'};
  const receipt = await write(change);
  assert.deepEqual(receipt,{computer_id:target,alias:'spare'});
  assert.deepEqual(await write(change),receipt);
  assert.equal((await write({...change,alias:'other'})).error,'operation_id_conflict');
  assert.deepEqual(store.computer(target).tags,['test']);
  assert.equal((await write({op:'request_policy',inbound:'control',client_request_id:'policy'})).computer_id,target);
  assert.equal(store.computer(target).inbound,'control');
});
