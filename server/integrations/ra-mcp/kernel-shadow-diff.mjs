import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../../lib/auth.mjs';
import { connectKernel } from '../../kernel/ipc.mjs';
import { readComputerId } from '../../kernel/shadow-ledger.mjs';
import taskSchema from '../../../schemas/kernel/task.json' with { type: 'json' };
import { presentResult } from './result-view.mjs';

const mappedStates = taskSchema['x-legacy-task-state-map'];

function fields(kernel, relay) {
  const comparisons = {
    legacy_state: [kernel.legacy.state, relay.state],
    state: [kernel.state, mappedStates[relay.state]],
    phase: [kernel.legacy.phase, relay.phase],
    app: [kernel.app, relay.app],
    project_path: [kernel.project_path, relay.project],
    archived: [Boolean(kernel.archived), Boolean(relay.archived)],
    owner: [kernel.owner ?? 'relay', relay.owner ?? 'relay'],
    updated_at: [kernel.updated_at, relay.updated ?? relay.created ?? 0],
  };
  if (kernel.native_ref) {
    comparisons.thread_id = [kernel.native_ref.thread_id, relay.thread_id];
    comparisons.transport = [kernel.native_ref.transport, relay.transport];
  }
  return Object.fromEntries(Object.entries(comparisons).filter(([, [sh, ra]]) => sh !== ra)
    .map(([field, [shadow, relayValue]]) => [field, { shadow, relay: relayValue }]));
}

export async function kernelShadowDiff({ deviceId, principalId, projectPath, socketPath }) {
  const computerId = await readComputerId();
  if (!computerId) throw Error('computer_identity_unavailable');
  const kernel = await connectKernel({ socketPath });
  const differences = [], expected = [];
  let issues = {}, operationCount = 0, bindingCount = 0;
  const shadow = new Map(), listed = new Map();
  const authority = { principal_id: principalId, device_id: deviceId, computer_id: computerId,
    action: 'event_read', authorization_ref: 'local-shadow-diagnostic' };

  try {
    const filters = { authority, ...(projectPath && { project_path: projectPath }) };
    let page, token;
    do {
      page = await kernel.request('event_read', { ...filters, ...(token && { snapshot_token: token }) });
      if (!page.cursor_reset || page.has_more && !page.next_snapshot_token) throw Error('invalid_shadow_snapshot');
      for (const task of page.snapshot.tasks) shadow.set(task.task_id, task);
      operationCount += page.snapshot.operations.length;
      bindingCount += page.snapshot.request_bindings.length;
      issues = page.snapshot.shadow_issues;
      token = page.next_snapshot_token;
    } while (token);

    // Use the relay's exact stored Task and list projections. The ordinary
    // get_task transport may perform native observations and persist evidence.
    const taskPath = process.env.RA_MCP_TASKS_DIR || path.join(DATA_DIR, 'ra-mcp-tasks-v1');
    if (fs.statSync(taskPath, { throwIfNoEntry: false })?.isDirectory()) {
      const { getStoredTask, listTasks } = await import('./tasks.mjs');
      const device = { id: deviceId };
      let cursor = null;
      do {
        const page = listTasks(device, { order: 'attention', limit: 100, ...(cursor && { cursor }),
          ...(projectPath && { project_path: projectPath, project_match: 'directory' }) });
        for (const error of page.invalid_records || []) {
          if (!differences.some(row => row.source === 'list_tasks' && row.record === error.record))
            differences.push({ source: 'list_tasks', reason: error.reason, record: error.record });
        }
        for (const row of page.tasks) {
          const task = presentResult('get_task', row, true);
          listed.set(task.task_id, { ...task, owner: row.owner });
        }
        cursor = page.next_cursor;
      } while (cursor);
      for (const [id, task] of shadow) {
        try {
          const row = getStoredTask(device, id);
          const stored = { ...presentResult('get_task', row, true), owner: row.owner };
          const delta = fields(task, stored);
          if (Object.keys(delta).length) differences.push({ task_id: id, source: 'get_task', fields: delta });
        } catch (error) {
          differences.push({ task_id: id, source: 'get_task', reason: error.code || error.message });
        }
        const relay = listed.get(id);
        if (relay) {
          const delta = fields(task, relay);
          if (Object.keys(delta).length) differences.push({ task_id: id, source: 'list_tasks', fields: delta });
        } else if (task.archived) expected.push({ task_id: id, reason: 'archived_unknown_is_get_only' });
        else differences.push({ task_id: id, source: 'list_tasks', reason: 'missing_from_relay' });
      }
    }
    for (const id of listed.keys()) {
      if (!shadow.has(id)) differences.push({ task_id: id, source: 'event_read', reason: 'missing_from_shadow' });
    }
    return { boot_generation: kernel.hello.boot_generation, device_id: deviceId,
      counts: { shadow_tasks: shadow.size, relay_list_tasks: listed.size, shadow_operations: operationCount,
        shadow_request_bindings: bindingCount },
      differences, expected, shadow_issues: issues };
  } finally { kernel.close(); }
}
