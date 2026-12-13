import assert from 'node:assert/strict';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { installRustFusionJournal, localFusionCoreCommands } from '../../server/core/fusion-store.mjs';

test('local isolation uses the original authority and Core receipt without forwarding observation options', async () => {
  const root = await mkdtemp(path.join(process.env.RA_MCP_TEST_ROOT ?? os.tmpdir(), 'fusion-isolation-contract-'));
  const calls = [];
  const undo = await installRustFusionJournal({
    async request(method, args) {
      if (method === 'document_snapshot') return { pointers: {}, documents: [], issues: [] };
      calls.push({ method, args });
      if (method === 'get_task') return { task: { task_id: 'core-task', output: 'output' } };
      if (method === 'operation_status') return { operation: { name: 'submit_task', id: 'original', state: 'ACKNOWLEDGED' } };
      return { operation: { operation_id: 'original', task_id: 'core-task', legacy: { state: 'ACKNOWLEDGED' } } };
    },
  });
  try {
    const project = { root, id: root, host: '' };
    const externalAuthority = { device_id: 'owner', principal_id: 'client', computer_id: 'relay', authorization_ref: 'mcp-oauth' };
    const run = { deviceId: 'owner', externalAuthority, project, projectScoped: true };
    const command = localFusionCoreCommands(run, project, (auth, action, fresh) =>
      auth === externalAuthority && action === 'fusion_submit' && fresh === true);
    const args = { app: 'codex', project_path: root, exact_project: true,
      session_policy: 'new', isolation: 'worktree', client_request_id: 'fusion-worker:attempt' };
    await assert.rejects(command('other', 'submit_task', args), /durable_dispatch_not_authorized/);
    await assert.rejects(command('relay', 'submit_task', { ...args, isolation: 'current' }), /invalid_task_isolation_scope/);
    await assert.rejects(command('relay', 'submit_task', { ...args, native_scope: { access: 'write', paths: ['file'] } }), /invalid_task_isolation_scope/);
    assert.equal(calls.length, 0);
    assert.equal((await command('relay', 'submit_task', args)).task_id, 'core-task');
    assert.deepEqual(calls[0].args.authority, { ...externalAuthority, action: 'submit_task', workspace_scope: root });
    const recovered = await command('relay', 'operation_status', {
      action: 'submit_task', client_request_id: args.client_request_id, detail: true,
    });
    assert.equal(recovered.operation_id, 'original');
    assert.equal(calls[1].args.client_request_id, args.client_request_id);
    assert.equal(calls[1].args.detail, undefined);
    assert.deepEqual(await command('relay', 'read_task_output', { task_id: 'core-task' }), { task_id: 'core-task', output: 'output' });
    assert.equal(calls[2].args.observe, false);
  } finally {
    undo();
    await rm(root, { recursive: true, force: true });
  }
});
