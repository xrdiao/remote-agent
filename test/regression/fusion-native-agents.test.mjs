import assert from 'node:assert/strict';
import test from 'node:test';
import { codexTurnNativeAgents } from '../../server/drivers/codex/app-server/state.mjs';
import { fusionNativeAgentObservations } from '../../server/fusion/presenter.mjs';

// Fields selected from lihe's Codex app-server readback on 2026-12-12.
// This fixture exercises projection only. It does not feed native notifications.
const thread = { id: '01a2695a-11a6-76d2-823d-32c17ffbe4fa' };
const turnId = '01a2695a-1a3b-70c1-a1a5-8ca241f6fa39';
const childId = '01a2695a-2ff6-7350-a7c2-09b5974d296b';
const started = { type: 'subAgentActivity', id: 'call_f25bc967922848e581fe45aae33e3286',
  kind: 'started', agentThreadId: childId, agentPath: '/root/alpha' };
const completed = { ...started, id: 'subagent-completed-01a2695a-3009-7562-8b8a-ea684576ad9a', kind: 'completed' };
const wait = { type: 'collabAgentToolCall', id: 'call_6c5417a7e61d460a8a9c6cad12208829', tool: 'wait',
  senderThreadId: thread.id, receiverThreadIds: [], agentsStates: {} };

test('Codex V2 projects native execution evidence within one turn', () => {
  const read = items => codexTurnNativeAgents(thread, { id: turnId, status: 'completed', items });
  assert.deepEqual(read([started]), [{ thread_id: childId, path: '/root/alpha', item_id: started.id,
    activity: 'started', status: 'unknown' }]);
  assert.deepEqual(read([started, completed, wait]), [{ thread_id: childId, path: '/root/alpha', item_id: completed.id,
    activity: 'completed', status: 'completed' }]);
  assert.deepEqual(read([{ ...started, kind: 'interacted' }, wait]), []);
});

test('Fusion keeps native observations scoped to a bound main turn and separate from Workers', async () => {
  const tasks = [{ id: 'worker-task', workId: 'a', workerId: 'worker', status: 'running' }];
  const main = (workId, id, nativeThread = thread.id) => ({ kind: 'main', bindingId: 'main', workId,
    native: { threadId: nativeThread, turnId: id } });
  const run = { tasks, bindings: [{ id: 'main', app: 'codex', windowId: 'backend', role: 'main', threadId: thread.id }],
    commands: [], events: [], attempts: [{ ...main('a', turnId), workExecutions: [{ workId: 'b' }] }, main('b', 'unrelated-turn'),
      main('a', 'unverified-turn'), main('a', 'wrong-thread-turn', 'other-thread'),
      { kind: 'worker', taskId: 'worker-task', workId: 'a', native: { threadId: 'worker', turnId: 'worker-turn' } }] };
  const before = structuredClone(run);
  const agents = codexTurnNativeAgents(thread, { id: turnId, items: [started, completed] });
  const observed = await fusionNativeAgentObservations(run, new Set(['a']), { cachedOnly: true, providers: app => ({ windowId: 'backend',
    observeNativeAgents(binding, turns, options) {
      assert.equal(app, 'codex');
      assert.equal(binding.threadId, thread.id);
      assert.deepEqual(turns, ['unverified-turn', turnId]);
      assert.deepEqual(options, { cachedOnly: true });
      return new Map([[turnId, agents]]);
    } }) });
  assert.deepEqual(observed, [
    { app: 'codex', thread_id: thread.id, turn_id: 'unverified-turn', work_ids: ['a'], status: 'unknown', agents: [] },
    { app: 'codex', thread_id: thread.id, turn_id: turnId, work_ids: ['a', 'b'], status: 'observed', agents },
  ]);
  assert.deepEqual(run, before);
});

test('Claude native child evidence uses the current parent tool and separates an old task run', async () => {
  const { observeClaudeNativeAgentFrame } = await import('../../server/drivers/claude/state.mjs');
  const agents = new Map(), tools = new Set();
  const started = { type: 'system', subtype: 'task_started', task_id: 'child',
    tool_use_id: 'tool-child', run_id: '02', task_type: 'local_agent', subagent_type: 'Explore' };
  const finished = { type: 'system', subtype: 'task_notification', task_id: 'child', run_id: '02', status: 'completed' };
  assert.equal(observeClaudeNativeAgentFrame(agents, tools, started, false), false);
  observeClaudeNativeAgentFrame(agents, tools, {
    type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: 'tool-child' }] },
  }, true);
  assert.equal(observeClaudeNativeAgentFrame(agents, tools, { ...started, task_type: 'local_bash' }, false), false);
  assert.equal(observeClaudeNativeAgentFrame(agents, tools, started, false), true);
  assert.equal(agents.get('child').status, 'running');
  assert.equal(observeClaudeNativeAgentFrame(agents, tools, { ...finished, run_id: '01' }, false), false);
  assert.equal(observeClaudeNativeAgentFrame(agents, tools, finished, false), true);
  assert.equal(agents.get('child').status, 'completed');
});
