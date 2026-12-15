
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { openHubStore } from '../../server/hub/storage.mjs';
import { createHubRouter } from '../../server/hub/router.mjs';
import { hubDigest, hubKeyPair } from '../../server/hub/protocol.mjs';
import { publicResult, toolPayload, wireToolName } from '../../lib/mcp-tool-result.mjs';
import { enrollFixture } from './fixtures/hub-enrollment.mjs';
import { ChannelInbox, publishChannelNotice, registerChannelMailbox } from '../../server/channels/runtime.mjs';
import { ConversationGateway } from '../../server/channels/gateway.mjs';

const scope = 'ra:read ra:control', computer = 'bbbbbbbbbbbbbbbb';
const readable = new Set(['list_channel_routes', 'pull_channel_notices', 'read_inbox', 'list_agent_sessions','pull_events']);
async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-channel-test-'));
  let store = openHubStore(dir, { initialize: true });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { publicKey } = hubKeyPair();
  await enrollFixture(store, 'node', computer, { alias: 'channel-test', inbound: 'control' },
    { key: publicKey, label: 'Channel fixture' });
  let router = createHubRouter(store, () => undefined);
  const client = async name => {
    const principal = await enrollFixture(store, 'agent', name, { scope: 'control', targets: [computer] }, {label:name, scope});
    const access = { device: { id: principal.id }, scope, client: name };
    const call = (action, params, target) => router.dispatch(access, readable.has(action) ? 'ra_read' : 'ra_control',
      { action, params, ...(target && { target }) }, { authorized: () => true }).then(toolPayload);
    const invoke = ({ name, arguments: args }, grant = scope) => router.dispatch({ ...access, scope: grant },
      wireToolName(name), args, { authorized: () => true }).then(packet => toolPayload(publicResult(packet)));
    return { call, invoke, id: principal.id, register: () => registerChannelMailbox({ call, channelId: name, computerId: computer,
      platform: 'fixture', name, sessionKey: randomBytes(32).toString('hex') }) };
  };
  return { client, key: hubDigest(publicKey), store: () => store, router: () => router,
    async reopen() { await store.close(); store = openHubStore(dir); router = createHubRouter(store, () => undefined); } };
}

test('independent identities use the original mailbox and transport acknowledgement', async t => {
  const f = await setup(t);
  const source = await f.client('producer'), recipient = await f.client('recipient');
  const sender = await source.register(), mailbox = await recipient.register();
  const sent = [];
  let cursor = 0, accept = false;
  const inbox = new ChannelInbox({ call: recipient.call, mailbox, recipient: 'wx', channelId: 'weixin',
    loadCursor: async () => cursor, saveCursor: async value => { cursor = value; },
    send: async row => { sent.push(row); return { accepted: accept }; } });
  const notice = await publishChannelNotice({ call: source.call, sender, recipient: mailbox.agent_id,
    sourceId: 'result-1', text: '另一个 Agent 完成了实验' });
  assert.equal(notice.state, 'stored');
  assert.equal((await recipient.call('read_inbox', sender)).error, 'agent_session_not_found');
  await assert.rejects(inbox.drain(), /channel_delivery_not_accepted/);
  assert.equal(cursor, 0);
  accept = true;
  await inbox.drain();
  assert.equal(sent.at(-1).text, '另一个 Agent 完成了实验');
  const out = await source.call('read_inbox', { ...sender, direction: 'outbox' });
  assert.ok(out.messages[0].delivered_at);
  assert.equal(out.messages[0].read_at, null);
  assert.equal((await inbox.drain()).delivered, 0);
});

test('route discovery follows an executable recovery call, filters by current authority and exposes no destination', async t => {
  const f = await setup(t), author = await f.client('author'), other = await f.client('other'), dest = await f.client('channel');
  const mailbox = await dest.register();
  const route = (id, more) => f.store().administer({ kind: 'local-cli' }, 'set-channel-route',
    { id, source_principal: author.id, computer_id: computer, recipient: mailbox.agent_id,
      kinds: ['external'], share_result: true, ...more });
  await route('zeta');
  await route('alpha');
  await route('hidden', { share_result: false });
  await route('unrelated', { source_principal: other.id });
  await route('tasks', { kinds: ['task'], project_path: '/private' });

  const publish = { name: 'rd_control', arguments: { action: 'publish_channel_notice',
    params: { route_id: 'typo', text: 'isolated notice', client_request_id: 'publish' } } };
  const error = await author.invoke(publish);
  assert.equal(error.error, 'channel_route_not_found');
  assert.deepEqual(error.next_call, { name: 'rd_read', arguments: { action: 'list_channel_routes', params: {} } });
  const list = error.next_call;
  for (const route_id of [undefined, 'bad route']) {
    const params = { text: 'isolated notice', client_request_id: 'missing-route', ...(route_id && { route_id }) };
    assert.deepEqual((await author.call('publish_channel_notice', params)).next_call?.arguments, list.arguments);
  }
  const row = route_id => ({ route_id, computer_id: computer });
  assert.deepEqual(await author.invoke(list), { routes: [row('alpha'), row('zeta')] });
  assert.deepEqual(await other.invoke(list), { routes: [row('unrelated')] });
  assert.deepEqual((await author.invoke(list, 'ra:read')).routes, []);
  assert.deepEqual((await author.call('list_channel_routes', {}, computer)).fields, ['target']);
  const first = await author.call('list_channel_routes', { limit: 1 });
  assert.deepEqual(first.routes, [row('alpha')]);
  assert.equal(first.next_call.name, 'ra_read');
  await f.reopen();
  assert.deepEqual(await author.invoke(first.next_call), { routes: [row('zeta')] });
  publish.arguments.params.route_id = first.routes[0].route_id;
  const receipt = await author.invoke(publish);
  assert.equal(receipt.state, 'stored');
  assert.deepEqual(await author.invoke(publish), receipt);
  const feed = await dest.call('pull_channel_notices', mailbox);
  assert.equal(feed.notices.length, 1);
  assert.match(feed.notices[0].text, /isolated notice/);

  await f.store().setPrincipal(dest.id, { targets: [] });
  const empty = await author.invoke(list);
  assert.deepEqual(empty.routes, []);
  assert.match(empty.hint, /Hub owner/);
  publish.arguments.params.client_request_id = 'revoked';
  const denied = await author.invoke(publish);
  assert.equal(denied.error, 'channel_route_scope_denied');
  assert.deepEqual(denied.next_call, list);
});

test('one destination consumes scoped native, Fusion and externally published results across a restart', async t => {
  const f = await setup(t), a = await f.client('native'), b = await f.client('fusion'), dest = await f.client('wechat');
  const other = await f.client('unrelated'), mailbox = await dest.register();
  const route = base => f.store().administer({ kind: 'local-cli' }, 'set-channel-route',
    { computer_id: computer, recipient: mailbox.agent_id, ...base });
  await route({ id: 'native', source_principal: a.id, kinds: ['task','external'], project_path: '/project',
    share_result: true });
  await route({ id: 'fusion', source_principal: b.id, kinds: ['fusion'], task_id: 'work-1', share_result: true });
  const sub = await a.call('update_event_subscription', { op: 'subscribe', replay: 'retained', client_request_id: 'view' });
  const events = [
    { source_id: 'native-1', type: 'task_event', data: { hub_event_owner: a.id, project_path: '/project', task_id: 'task-1',
      name: 'task.completed', state: 'completed', app: 'claude', channel_result: 'Native output' } },
    { source_id: 'native-hidden', type: 'task_event', data: { hub_event_owner: a.id, project_path: '/hidden', task_id: 'task-hidden',
      name: 'task.completed', state: 'completed', channel_result: 'Hidden project' } },
    { source_id: 'fusion-1', type: 'task_event', data: { hub_event_owner: b.id, task_id: 'work-1', run_id: 'run-1',
      name: 'fusion.main_terminal', state: 'completed', channel_result: 'Fusion delivery' } },
    { source_id: 'other', type: 'task_event', data: { hub_event_owner: other.id, project_path: '/project', task_id: 'task-other',
      name: 'task.completed', state: 'completed', channel_result: 'Unrelated private output' } },
  ];
  await f.router().events.ingest(computer, f.key, 0, events.length, events);
  const asset = { path: 'out/plot.png', sha256: 'a'.repeat(64) };
  const publish = { route_id: 'native', text: 'External program result', artifacts: [asset], client_request_id: 'app-result-1' };
  assert.equal((await b.call('publish_channel_notice', publish)).error, 'channel_route_not_found');
  const result = await a.call('publish_channel_notice', publish);
  assert.equal(result.state, 'stored');
  assert.deepEqual(await a.call('publish_channel_notice', publish), result);
  assert.equal((await a.call('pull_channel_notices', mailbox)).error, 'agent_session_not_found');
  const ordinary = await a.call('pull_events', { id: sub.id });
  assert(!JSON.stringify(ordinary).includes('Native output'));
  assert(!JSON.stringify(ordinary).includes('External program result'));
  await f.reopen();
  const feed = await dest.call('pull_channel_notices', { ...mailbox, cursor: 0 });
  assert.deepEqual(feed.notices.map(row => row.kind), ['task','fusion','external']);
  assert.match(feed.notices[0].text, /Native output/);
  assert.match(feed.notices[1].text, /Fusion delivery/);
  assert.match(feed.notices[2].text, /External program result/);
  assert.deepEqual(feed.notices[2].artifacts, [asset]);

  const sent = [], state = { mailboxKey: mailbox.session_key, mailboxId: mailbox.agent_id };
  const gateway = new ConversationGateway({ call: dest.call, channelId: 'wechat',
    binding: { owner: 'wx', target: 'current-chat-only', app: 'codex', project_path: '/fixture', computer_id: computer },
    state, save: async () => {}, send: async row => { sent.push(row); return { accepted: true }; } });
  await gateway.pump();
  assert.equal(state.mailboxId, mailbox.agent_id);
  assert.equal(sent.filter(row => row.kind === 'notice').length, 3);
  assert.deepEqual(sent.find(row => row.kind === 'artifact').artifact, asset);
  await gateway.pump();
  assert.equal(sent.length, 4);

  await f.store().setPrincipal(b.id, { targets: [] });
  assert(!(await dest.call('pull_channel_notices', mailbox)).notices.some(row => row.kind === 'fusion'));
  await route({ id: 'native', remove: true });
  assert(!(await dest.call('pull_channel_notices', mailbox)).notices.some(row => row.kind === 'external'));
});
