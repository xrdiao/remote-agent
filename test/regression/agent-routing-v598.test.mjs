import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fusionProject } from '../../server/fusion/state.mjs';
import { agentDefinitions, publicAgentCatalog } from '../../server/agents/definitions.mjs';
import { resolveAgentCapabilities } from '../../server/agents/capabilities.mjs';
import { createNativeTaskRoutes } from '../../server/integrations/ra-mcp/native-apps.mjs';
import { createGrokTask, withGrokTask } from '../../server/drivers/cursor/acp/task.mjs';
import { createDevinAcpTask, withDevinAcpTask } from '../../server/drivers/devin/acp/task.mjs';
import { prepareTaskInput } from '../../server/integrations/ra-mcp/tools.mjs';
import { evidence, taskBinding } from '../../server/integrations/ra-mcp/task-adapter.mjs';

const root = await fs.mkdtemp(path.join(homedir(), 'route-probe-'));
const device = { id: 'batch2-paired' }, auth = { scope: 'ra:control' };
const readApp = file => fs.readFile(new URL('../../app/js/' + file, import.meta.url), 'utf8');

for (const [app, transport, prefix, wrap, create, ready] of [
  ['cursor', 'cursor:acp', 'acp/grok/', withGrokTask, createGrokTask, 'grok_acp_executable_unavailable'],
  ['devin', 'devin:acp', 'acp/devin-cli/', withDevinAcpTask, createDevinAcpTask, 'devin_acp_executable_unavailable'],
]) {
  test(app + ' selects ACP for default creation and exact automatic reuse while Desktop is closed', async () => {
    const definition = agentDefinitions[app], thread = prefix + 'existing', fresh = prefix + 'created';
    const model = { value: 'native-model' };
    let count = 0, busy = false, available = true, known = true;
    const runtime = { active: new Map(), fresh: new Map(), routingConfig: () => known ? { model } : undefined };
    const native = create({ runtime, allows: () => true, allowWorkspace: () => true, queue: { list: () => [] }, driver: {
      runtime: { async probe() { return { available, reason: ready }; } },
      session: {
        async listSessions() {
          if (!available) throw Object.assign(Error(ready), { code: ready, kind: 'temporarily_unavailable' });
          return [{ id: thread, cwd: root, held: false, busy, updatedAt: 2 }];
        },
        async createSession(binding) {
          count++;
          const exact = { ...binding, threadId: fresh };
          return { binding: exact, outcome: 'submitted', proof: evidence('creation', exact) };
        },
      },
    } });
    const task = wrap(definition, {
      async listSessions() { assert.fail('ordinary routing attempted the desktop directory'); },
      async planCreate(input, context) {
        return { binding: taskBinding(definition, context.device, input) };
      },
    }, native);
    const routes = createNativeTaskRoutes(() => ({ [app]: { definition, task } }));
    const query = { app, project: fusionProject(root), model: 'native-model', when: 'idle' };
    const select = async () => routes.reusableNativeSessions(device, query, auth, () => true);
    assert.deepEqual(await select(), { thread_id: thread, window_id: 'backend', transport, sessionRoute: 'reused',
      reason: 'exact_tuple_idle', settings: { model: 'native-model' } });
    assert.equal(count, 0);
    known = false;
    assert.equal((await select()).reason, 'tuple_unconfirmed');
    known = true;
    if (app === 'cursor') runtime.active.set(thread, { config: { model }, pending: new Map() });
    else busy = true;
    assert.equal((await select()).reason, 'target_busy');
    const created = await routes.createNativeTaskSession(device, { app, project: root }, auth);
    assert.deepEqual(created, { window_id: 'backend', thread_id: fresh, transport });
    assert.equal(count, 1);
    available = false;
    assert.deepEqual(await select(), { reason: 'native_transport_unavailable', native_reason: ready });
  });
}

test('public transport resolves a backend thread without a window sentinel, and rejects a mismatched window', () => {
  const args = { app: 'cursor', project_path: root, prompt: 'synthetic' };
  assert.equal(prepareTaskInput({ ...args, transport: 'cursor:acp' }).forced, false);
  const binding = prepareTaskInput({ ...args, transport: 'cursor:acp', thread_id: 'acp/grok/fixture' });
  assert.equal(binding.args.window_id, 'backend');
  assert.equal(binding.explicit, true);
  assert.throws(() => prepareTaskInput({ ...args, transport: 'cursor:acp', window_id: 'cursor:existing-window' }), /binding_mismatch/);
  assert.equal(prepareTaskInput({ ...args, window_id: 'backend' }).forced, true);
});

test('public browser catalog matches server definitions, and unknown capability differs from unavailable', async () => {
  const source = await readApp('agent-catalog.js');
  const generated = vm.runInNewContext(source + '\nJSON.stringify(publicAgentCatalog)');
  assert.equal(generated, JSON.stringify(publicAgentCatalog));
  const rows = resolveAgentCapabilities({ queue: true, steer: true, read: true, cancel: true }, {
    transport: { steer: false }, session: { cancel: { available: false, supported: true, reason: 'native_turn_busy' } },
  });
  assert.deepEqual(rows.queue, { supported: true, available: null, status: 'unobserved', reason: 'native_interface_not_observed' });
  assert.equal(rows.steer.status, 'unsupported');
  assert.equal(rows.cancel.reason, 'native_turn_busy');
  assert.equal(rows.cancel.available, false);
});

test('Composer descriptors align labels with native queue and steer, including scoped late changes', async () => {
  const source = await readApp('composer.js');
  const start = source.indexOf('function devinActionState');
  const end = source.indexOf('const codexComposerTurn', start);
  const view = vm.createContext({
    agentUi: Object.fromEntries(publicAgentCatalog.map(agent => [agent.app, agent])),
    mode: 'chat', chatBusy: true, chatStale: false, viewSel: 'devin|local|original',
    currentApp: 'devin', questionCompose: null, supportsCapability: name => name === 'queue',
    lastChat: { thread: 'original', devinActions: { queue: { available: true }, queueNow: { available: true } } },
  });
  const actions = () => JSON.parse(vm.runInContext(source.slice(start, end) + '\nJSON.stringify(composerActions())', view));
  assert.equal(actions().primary.when, 'queue');
  assert.equal(actions().secondary.label, '立即发送');
  view.viewSel = 'devin|local|different';
  assert.equal(actions().secondary, null);
  assert(actions().primary.reason);
  view.currentApp = 'codex';
  view.lastChat = { codex: { follow: 'steer' } };
  assert.equal(actions().primary.when, 'now');
  assert.equal(actions().secondary.when, 'queue');
  view.currentApp = 'claude';
  view.lastChat = { claudeCanAppend: true };
  assert.equal(actions().primary.when, 'queue');
  assert.equal(actions().secondary.when, 'now');
  view.questionCompose = { sel: view.viewSel };
  assert.equal(actions().secondary, null);
});
