import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { AgyRuntime } from '../../server/drivers/agy/state.mjs';
import { agyBinding } from '../../server/drivers/agy/driver.mjs';
import { GrokAcpRuntime, grokBinding } from '../../server/drivers/cursor/acp/state.mjs';
import { DevinAcpRuntime, devinAcpBinding, devinThread } from '../../server/drivers/devin/acp/state.mjs';
import { backgroundCodex } from '../../server/drivers/codex/fusion/app-server.mjs';
import { codexBackend } from '../../server/drivers/codex/app-server/state.mjs';
import { AGENT_REGISTRY, getFusionProvider } from '../../server/agents/registry.mjs';
import { taskTransports } from '../../server/agents/definitions.mjs';

const cwd = os.homedir();
assert.equal(cwd, process.env.RA_MCP_TEST_ROOT);
const actor = 'audit-native';
const prompt = [{ type: 'text', text: 'Isolated fixture prompt' }];

function useSession(client, runtime) {
  const loaded = { client, config: {}, rows: [], tools: new Map() };
  runtime.access = async (_binding, action) => action(loaded, client);
  runtime.release = async () => {};
}
async function withACP(app, stopReason) {
  const requestId = randomUUID(), id = randomUUID();
  const request = async (method, params) => {
    assert.equal(method, 'session/prompt');
    assert.deepEqual(params.prompt, prompt);
    return { stopReason, _meta: { sessionId: id, promptId: 'audit-native-result', 'cognition.ai/userMessageId': requestId } };
  };
  let runtime, binding;
  const client = { request, call: request, info: {} };
  if (app === 'agy') {
    runtime = new AgyRuntime();
    binding = agyBinding(actor, cwd, id);
    runtime.load = async () => ({ client, rows: [] });
  } else if (app === 'cursor') {
    runtime = new GrokAcpRuntime();
    binding = grokBinding(actor, cwd, 'acp/grok/' + id);
    useSession(client, runtime);
  } else {
    runtime = new DevinAcpRuntime();
    binding = devinAcpBinding(actor, cwd, devinThread(id));
    useSession(client, runtime);
  }
  const turn = await runtime.start(binding, { requestId, content: prompt });
  await turn.completion.promise;
  return { state: turn.state, reason: turn.reason, accepted: turn.accepted, active: runtime.active.size };
}
for (const [reason, expected] of [
  ['end_turn', 'completed'], ['cancelled', 'cancelled'], ['refusal', 'failed'],
  ['max_tokens', 'failed'], ['max_turn_requests', 'failed'],
]) {
  test('the three ACP runtimes map ' + reason + ' consistently and release the active turn', async t => {
    const outcomes = {};
    for (const app of ['cursor', 'devin', 'agy']) outcomes[app] = await withACP(app, reason);
    t.diagnostic(JSON.stringify({ nativeStopReason: reason, outcomes }));
    for (const value of Object.values(outcomes)) {
      assert.equal(value.reason, reason);
      assert.equal(value.accepted, true);
      assert.equal(value.active, 0);
    }
    assert.deepEqual(Object.values(outcomes).map(row => row.state), [expected, expected, expected]);
  });
}

test('Codex Fusion exposes an exact native interrupted terminal as stopped', async t => {
  const ids = { threadId: 'audit-codex-thread', id: 'audit-codex-message', turnId: 'audit-codex-turn' };
  codexBackend.threads.set(ids.threadId, { id: ids.threadId, cwd,
    turns: [{ id: ids.turnId, status: 'interrupted', completedAt: 1730000000, items: [{ type: 'userMessage', id: ids.id }] }] });
  try {
    const observed = await backgroundCodex.readTurn(null, { native: { threadId: ids.threadId } },
      { id: ids.id, generationId: ids.turnId });
    t.diagnostic(JSON.stringify({ nativeStatus: 'interrupted', observed }));
    assert.equal(observed.id, ids.id);
    assert.equal(observed.turnId, ids.turnId);
    assert.equal(observed.ended, true);
    assert.equal(observed.completed, false);
    assert.equal(observed.stopped, true);
    delete codexBackend.threads.get(ids.threadId).turns[0].completedAt;
    const cold = await backgroundCodex.readTurn(null, { native: { threadId: ids.threadId } },
      { id: ids.id, generationId: ids.turnId });
    assert.equal(cold.stopped, false);
    assert.equal(cold.ended, false);
  } finally { codexBackend.threads.delete(ids.threadId); }
});

test('all six executors register a task adapter and the intended native Fusion transport', t => {
  const expected = {
    codex: ['codex:app-server', ['codex:app-server'], true],
    claude: ['claude:agent-sdk', ['claude:agent-sdk'], true],
    cursor: ['cursor:acp', ['cursor:acp'], true],
    devin: ['devin:acp', ['devin:acp'], true],
    opencode: ['opencode:api', ['opencode:api'], false],
    agy: ['agy:acp', ['agy:acp', 'agy:desktop'], true],
  };
  const actual = {};
  for (const app of Object.keys(expected)) {
    const agent = AGENT_REGISTRY[app], provider = getFusionProvider(app);
    actual[app] = [agent.definition.task.createTransport, taskTransports(agent.definition.task).map(route => route.transportId),
      provider.controller];
    assert.equal(Object.isFrozen(agent.task), true);
    assert.equal(provider.worker, true);
    assert.equal(provider.transport, expected[app][0]);
  }
  t.diagnostic(JSON.stringify(actual));
  assert.deepEqual(actual, expected);
});
