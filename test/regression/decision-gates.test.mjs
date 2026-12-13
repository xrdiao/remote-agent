import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { FusionScheduler } from '../../server/fusion/scheduler.mjs';
import { dispatchChannelNotice } from '../../server/hub/channel-notices.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';

test('a gated worker leaves capacity available until the answer', async () => {
  const scheduler = new FusionScheduler();
  const events = [];
  let pending = true;
  const job = { ready: () => true, runId: 'gated',
    gated: async () => pending, claim: () => { events.push('claim'); return true; },
    execute: () => events.push('run') };
  const resumed = scheduler.submit(job);
  await scheduler.submit({ ready: () => true, runId: 'free', execute: () => events.push('free') });
  assert.deepEqual(events, ['free']);
  pending = false;
  await sleep(550);
  await resumed;
  assert.deepEqual(events, ['free', 'claim', 'run']);
});

test('only escalated gates enter a matching notification route, with explicit result sharing', async () => {
  const route = { recipient: 'inbox', source_principal: 'owner', source_key: 'key',
    computer_id: 'computer', kinds: ['task'], share_result: true };
  const rows = ['gate.created', 'gate.requires_human', 'gate.resolved'].map((name, i) => ({
    event_id: String(i), event_seq: i + 1, type: 'task_event', source_key: 'key',
    computer_id: 'computer', data: { name, hub_event_owner: 'owner', task_id: 'task', channel_result: 'Continue?' },
  }));
  const store = { channelRecipient: () => true, channelRoutes: () => [{ route, start_cursor: 0 }],
    computer: () => ({}), principal: id => ({ id }) };
  const pull = async () => toolPayload(await dispatchChannelNotice({
    actor: { id: 'recipient' }, action: 'pull_channel_notices', authorized: () => true,
    store, params: { agent_id: 'inbox', session_key: 'session' }, nodeAccess: () => false,
    events: { replay: (cursor, filter) => ({ cursor: 3, events: rows.filter(filter) }) },
  })).notices;
  const matched = await pull();
  assert.equal(matched.length, 1);
  assert.match(matched[0].text, /Continue\?/);
  route.share_result = false;
  assert.doesNotMatch((await pull())[0].text, /Continue\?/);
  route.source_principal = 'other';
  assert.deepEqual(await pull(), []);
});
